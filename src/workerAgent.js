'use strict';

const crypto = require('crypto');

function safeEqual(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Verifies a short-lived HMAC-SHA256 handoff token issued by june-mini-hub for Direct Mode (/sso?token=...).
// Token format: "<phone>:<expMs>:<nonce>.<base64url-hmac>"
function verifySsoToken(token, secret) {
    if (!token || !secret || typeof token !== 'string') return null;
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return null;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
    if (!safeEqual(sig, expected)) return null;
    const [phone, expStr] = payload.split(':');
    const exp = Number(expStr);
    if (!phone || !/^[1-9][0-9]{6,14}$/.test(phone)) return null;
    if (!Number.isFinite(exp) || exp < Date.now()) return null;
    return { phone, exp };
}

function createWorkerAgent({ config, sessionManager, updater, fetchImpl, log = console.log }) {
    const doFetch = fetchImpl || global.fetch;
    let timer = null;
    let stopped = false;

    function buildPayload() {
        const mem = process.memoryUsage();
        const sessList = sessionManager.listSessions();
        const ver = updater?.getVersionSync?.() || null;
        return {
            nodeId: config.nodeId,
            internalUrl: config.internalUrl || config.publicUrl || '',
            directPublicUrl: config.directPublicUrl || '',
            maxSessions: config.maxSessions,
            activeSessions: sessionManager.activeCount(),
            connectedSessions: sessionManager.connectedCount(),
            maintenance: Boolean(config.maintenance),
            gitCommit: ver?.shortCommit || '',
            gitBranch: ver?.branch || '',
            appVersion: ver?.appVersion || '',
            memMB: Math.round(mem.rss / 1024 / 1024),
            heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
            uptimeSec: Math.floor(process.uptime()),
            phones: sessList.map((s) => s.phone),
            sessions: sessList.map((s) => ({
                phone: s.phone,
                name: s.name,
                state: s.state,
                connectedAt: s.connectedAt,
                botSettings: s.botSettings,
            })),
        };
    }

    async function sendHeartbeat() {
        if (stopped || !config.coordinatorUrl) return false;
        try {
            const headers = { 'Content-Type': 'application/json' };
            if (config.clusterSecret) headers['x-cluster-secret'] = config.clusterSecret;
            const r = await doFetch(`${config.coordinatorUrl}/internal/heartbeat`, {
                method: 'POST',
                headers,
                body: JSON.stringify(buildPayload()),
                signal: AbortSignal.timeout(8000),
            });
            return r.ok;
        } catch (err) {
            return false;
        }
    }

    function start() {
        if (!config.coordinatorUrl) return;
        stopped = false;
        sendHeartbeat().then((ok) => {
            if (ok) log(`[worker] Registered with Coordinator (${config.coordinatorUrl}) as ${config.nodeId}`);
            else log(`[worker] Coordinator (${config.coordinatorUrl}) not reachable yet — will retry every ${Math.round(config.heartbeatIntervalMs / 1000)}s`);
        });
        timer = setInterval(() => { sendHeartbeat().catch(() => {}); }, config.heartbeatIntervalMs);
        timer.unref?.();
    }

    function stop() {
        stopped = true;
        if (timer) { clearInterval(timer); timer = null; }
    }

    return { start, stop, sendHeartbeat, buildPayload };
}

module.exports = { createWorkerAgent, verifySsoToken, safeEqual };
