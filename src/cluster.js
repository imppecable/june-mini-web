'use strict';

// Multi-Node Coordinator & Health Aggregator.
// - Standalone Mode (CLUSTER_NODES empty): returns local node stats directly.
// - Cluster Mode (CLUSTER_NODES=https://s1...,https://s2...): polls worker nodes,
//   caches health for 10s, aggregates Active Sessions & Online Nodes, and routes new
//   pairing requests to whichever alive node has the most free slots!
function createClusterManager({ config, sessionManager, fetchImpl }) {
    const doFetch = fetchImpl || global.fetch;
    let cachedRemote = [];
    let cachedAt = 0;

    function localStats() {
        const memMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
        const active = sessionManager.activeCount();
        const connected = sessionManager.connectedCount();
        const total = sessionManager.totalCount ? sessionManager.totalCount() : active;
        const used = sessionManager.occupiedCount ? sessionManager.occupiedCount() : Math.max(total, active);
        return {
            nodeId: config.nodeId,
            url: config.publicUrl || '',
            local: true,
            alive: true,
            maintenance: Boolean(config.maintenance),
            activeSessions: active,
            connectedSessions: connected,
            totalSessions: total,
            totalBots: total,
            maxSessions: config.maxSessions,
            usedSessions: used,
            freeSlots: Math.max(0, config.maxSessions - used),
            memMB,
            uptimeSec: Math.floor(process.uptime()),
        };
    }

    function clusterHeaders() {
        const h = { 'Content-Type': 'application/json' };
        if (config.clusterSecret) h['x-cluster-secret'] = config.clusterSecret;
        return h;
    }

    async function probeRemoteNode(baseUrl) {
        try {
            const r = await doFetch(`${baseUrl}/cluster/health`, {
                headers: clusterHeaders(),
                signal: AbortSignal.timeout(5000),
            });
            if (!r.ok) return { nodeId: baseUrl, url: baseUrl, local: false, alive: false, activeSessions: 0, connectedSessions: 0, totalSessions: 0, totalBots: 0, maxSessions: 0, freeSlots: 0 };
            const d = await r.json();
            const active = Number(d.activeSessions) || 0;
            const max = Math.min(2000, Math.max(1, Math.floor(Number(d.maxSessions)) || 100));
            const used = Math.max(Number(d.usedSessions) || 0, Number(d.totalSessions ?? d.totalBots) || 0, active);
            return {
                nodeId: d.nodeId || baseUrl,
                url: d.url || baseUrl,
                local: false,
                alive: true,
                maintenance: Boolean(d.maintenance),
                activeSessions: active,
                connectedSessions: Number(d.connectedSessions) || 0,
                totalSessions: Math.max(active, Number(d.totalSessions ?? d.totalBots) || 0),
                totalBots: Math.max(active, Number(d.totalSessions ?? d.totalBots) || 0),
                maxSessions: max,
                usedSessions: used,
                freeSlots: Math.max(0, max - used),
                memMB: Number(d.memMB) || 0,
                uptimeSec: Number(d.uptimeSec) || 0,
            };
        } catch (_) {
            return {
                nodeId: baseUrl,
                url: baseUrl,
                local: false,
                alive: false,
                maintenance: false,
                activeSessions: 0,
                connectedSessions: 0,
                totalSessions: 0,
                totalBots: 0,
                maxSessions: 0,
                freeSlots: 0,
            };
        }
    }

    async function getAllNodes({ force = false } = {}) {
        const list = [];
        if (!config.coordinatorOnly) list.push(localStats());
        if (config.clusterNodes.length) {
            if (force || Date.now() - cachedAt > 10000) {
                cachedRemote = await Promise.all(config.clusterNodes.map((u) => probeRemoteNode(u)));
                cachedAt = Date.now();
            }
            list.push(...cachedRemote);
        }
        // Dedupe: same node listed locally + in CLUSTER_NODES counts once.
        const seen = new Set();
        return list.filter((n) => {
            const keys = [n.nodeId, n.url].map((v) => String(v || '').trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean);
            if (!keys.length || keys.some((k) => seen.has(k))) return false;
            keys.forEach((k) => seen.add(k)); return true;
        });
    }

    async function getClusterSummary({ force = false } = {}) {
        const nodes = await getAllNodes({ force });
        const aliveNodes = nodes.filter((n) => n.alive);
        const totalActive = aliveNodes.reduce((s, n) => s + n.activeSessions, 0);
        const totalConnected = aliveNodes.reduce((s, n) => s + n.connectedSessions, 0);
        const totalCapacity = aliveNodes.reduce((s, n) => s + n.maxSessions, 0);
        const totalBots = nodes.reduce((s, n) => s + Math.max(n.activeSessions || 0, Number(n.totalSessions ?? n.totalBots) || 0), 0);
        const totalUsed = aliveNodes.reduce((s, n) => s + Math.max(Number(n.usedSessions) || 0, Number(n.totalSessions ?? n.totalBots) || 0, n.activeSessions || 0), 0);
        return {
            brandName: config.brandName,
            currentNode: config.nodeId,
            maintenance: Boolean(config.maintenance),
            whatsappChannelUrl: config.whatsappChannelUrl || '',
            totalBots,
            totalSessions: totalBots,
            activeSessions: totalActive,
            connectedSessions: totalConnected,
            totalCapacity,
            usedSessions: totalUsed,
            freeSlots: Math.max(0, totalCapacity - totalUsed),
            onlineNodes: aliveNodes.length,
            totalNodes: nodes.length,
            nodes,
        };
    }

    // Fresh probe (no 10s cache) so a just-freed/just-filled node is never
    // judged on stale slots. Full-looking alive nodes stay as last-resort
    // candidates: the worker itself is the source of truth on capacity.
    async function listPairingNodes() {
        const nodes = await getAllNodes({ force: true });
        const alive = nodes
            .filter((n) => n.alive && !n.maintenance && (n.local || n.url))
            .sort((a, b) => b.freeSlots - a.freeSlots);
        const free = alive.filter((n) => n.freeSlots > 0);
        return free.length ? free : alive;
    }

    async function pickNodeForPairing() {
        const eligible = await listPairingNodes();
        return eligible[0] || null;
    }

    async function forwardPairCode(node, phone, password) {
        const r = await doFetch(`${node.url}/cluster/pair`, {
            method: 'POST',
            headers: clusterHeaders(),
            body: JSON.stringify({ phone, password }),
            signal: AbortSignal.timeout(30000),
        });
        const data = await r.json().catch(() => ({ ok: false, error: 'Node returned invalid JSON' }));
        if (!r.ok || !data.ok) {
            const err = new Error(data.error || `Node ${node.nodeId} pairing failed`);
            err.status = r.status || 502;
            throw err;
        }
        return { ...data, nodeId: node.nodeId, nodeUrl: node.url };
    }

    async function forwardPairStatus(nodeUrl, phone) {
        const r = await doFetch(`${nodeUrl}/cluster/pair/${encodeURIComponent(phone)}`, {
            headers: clusterHeaders(),
            signal: AbortSignal.timeout(8000),
        });
        if (!r.ok) return null;
        return r.json().catch(() => null);
    }

    return {
        localStats,
        getAllNodes,
        getClusterSummary,
        listPairingNodes,
        pickNodeForPairing,
        forwardPairCode,
        forwardPairStatus,
    };
}

module.exports = { createClusterManager };
