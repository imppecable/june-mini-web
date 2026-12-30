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
    let autoUpdateTimer = null;
    let stopped = false;
    let startedAt = 0;
    let hubAutoUpdate = Boolean(config.autoUpdate);
    let hubAutoUpdateIntervalMs = Math.max(15000, Number(config.autoUpdateIntervalMs) || 60000);
    let selfCheckBusy = false;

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
            totalSessions: sessionManager.totalCount ? sessionManager.totalCount() : sessionManager.activeCount(),
            usedSessions: sessionManager.occupiedCount ? sessionManager.occupiedCount() : sessionManager.activeCount(),
            freeSlots: Math.max(0, (Number(config.maxSessions) || 0) - (sessionManager.occupiedCount ? sessionManager.occupiedCount() : sessionManager.activeCount())),
            maintenance: Boolean(config.maintenance),
            gitCommit: ver?.shortCommit || '',
            gitBranch: ver?.branch || '',
            appVersion: ver?.appVersion || '',
            memMB: Math.round(mem.rss / 1024 / 1024),
            heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
            memLimitMb: config.memLimitMb || 0,
            smallBox: Boolean(config.smallBox),
            ramSafeSessions: config.memLimitMb > 0 ? Math.max(1, Math.floor((config.memLimitMb - 220) / 90)) : 0,
            uptimeSec: Math.floor(process.uptime()),
            phones: sessList.filter((s) => s.occupiesSlot !== false).map((s) => s.phone),
            sessions: sessList.map((s) => ({
                phone: s.phone,
                name: s.name,
                state: s.state,
                connectedAt: s.connectedAt,
                occupiesSlot: s.occupiesSlot !== false,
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
            if (!r.ok) return false;
            const data = await r.json().catch(() => null);
            if (data && typeof data === 'object') {
                if (typeof data.autoUpdate === 'boolean') {
                    hubAutoUpdate = data.autoUpdate;
                }
                if (Number(data.autoUpdateIntervalSec) >= 15) {
                    hubAutoUpdateIntervalMs = Math.floor(Number(data.autoUpdateIntervalSec)) * 1000;
                }
            }
            return true;
        } catch (err) {
            return false;
        }
    }

    // Autonomous fallback auto-updater on the worker:
    // - When connected to Hub with Auto-Update ON, if Hub hasn't checked this node within
    //   (interval + 15s) (e.g. Hub is redeploying, sleeping on Render, or offline), the worker
    //   automatically checks & applies updates itself once cleanly.
    // - In standalone mode with AUTO_UPDATE=true, checks every autoUpdateIntervalMs.
    async function runSelfAutoUpdateCheck({ force = false, scheduleRestart = true } = {}) {
        if (stopped || selfCheckBusy || !updater) return { skipped: true };
        const enabled = Boolean(hubAutoUpdate || config.autoUpdate);
        if (!enabled) return { skipped: true };

        if (!force) {
            const last = Math.max(startedAt, Number(updater.getLastCheckedAt?.() || 0));
            const graceMs = config.coordinatorUrl ? 15000 : 0;
            if (Date.now() - last < hubAutoUpdateIntervalMs + graceMs) {
                return { skipped: true };
            }
        }

        selfCheckBusy = true;
        try {
            const res = await updater.applyUpdate({ scheduleRestart });
            if (res?.updated) {
                log(`[worker-updater] Autonomous auto-update applied on ${config.nodeId}: ${res.message}`);
            } else if (res && res.ok === false) {
                log(`[worker-updater] Autonomous auto-update check warning on ${config.nodeId}: ${res.message || res.error}`);
            }
            return res;
        } catch (err) {
            log(`[worker-updater] Autonomous auto-update error on ${config.nodeId}: ${err?.message || err}`);
            return { ok: false, error: err?.message || 'error' };
        } finally {
            selfCheckBusy = false;
        }
    }

    function start() {
        stopped = false;
        startedAt = Date.now();
        if (config.coordinatorUrl) {
            sendHeartbeat().then((ok) => {
                if (ok) log(`[worker] Registered with Coordinator (${config.coordinatorUrl}) as ${config.nodeId}`);
                else log(`[worker] Coordinator (${config.coordinatorUrl}) not reachable yet — will retry every ${Math.round(config.heartbeatIntervalMs / 1000)}s`);
            });
            timer = setInterval(() => { sendHeartbeat().catch(() => {}); }, config.heartbeatIntervalMs);
            timer.unref?.();
        }
        if (updater && (config.coordinatorUrl || config.autoUpdate)) {
            const watchdogMs = Math.min(20000, hubAutoUpdateIntervalMs);
            autoUpdateTimer = setInterval(() => {
                runSelfAutoUpdateCheck().catch(() => {});
            }, watchdogMs);
            autoUpdateTimer.unref?.();
        }
    }

    function stop() {
        stopped = true;
        if (timer) { clearInterval(timer); timer = null; }
        if (autoUpdateTimer) { clearInterval(autoUpdateTimer); autoUpdateTimer = null; }
    }

    function getAutoUpdateState() {
        return {
            enabled: Boolean(hubAutoUpdate || config.autoUpdate),
            intervalMs: hubAutoUpdateIntervalMs,
        };
    }

    return { start, stop, sendHeartbeat, buildPayload, runSelfAutoUpdateCheck, getAutoUpdateState };
}

module.exports = { createWorkerAgent, verifySsoToken, safeEqual };
