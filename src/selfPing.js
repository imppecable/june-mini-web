'use strict';

// Keep a free Render web service awake by pinging its own PUBLIC /health URL.
// Render injects RENDER_EXTERNAL_URL automatically; SELF_PING_URL overrides it
// (use the full public origin, with or without a trailing /health).
function normalizeSelfPingUrl(raw) {
    let value = String(raw || '').trim();
    if (!value) return '';
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    try {
        const u = new URL(value);
        if (!/^https?:$/.test(u.protocol) || !u.hostname) return '';
        let pathname = u.pathname.replace(/\/+$/, '');
        if (!pathname.endsWith('/health')) pathname = `${pathname}/health`;
        return `${u.origin}${pathname}`;
    } catch (_) { return ''; }
}

function createSelfPinger({ url, intervalMs, fetchImpl, log = console.log, label = 'self-ping' } = {}) {
    const target = normalizeSelfPingUrl(url);
    // Render free services sleep after ~15 min idle: ping at most every 14 min.
    const interval = Math.min(14 * 60 * 1000, Math.max(60 * 1000, Number(intervalMs) || 10 * 60 * 1000));
    const doFetch = fetchImpl || global.fetch;
    let timer = null; let firstTimer = null; let stopped = true;
    async function pingOnce() {
        if (!target || typeof doFetch !== 'function') return false;
        try {
            const r = await doFetch(target, { headers: { 'User-Agent': 'JuneMiniSelfPing/1.0', 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15000) });
            try { await r.body?.cancel?.(); } catch (_) {}
            return Boolean(r.ok);
        } catch (_) { return false; }
    }
    function start() {
        if (!target || timer) return false;
        stopped = false;
        log(`[${label}] Self-ping ON: ${target} every ${Math.round(interval / 1000)}s (keeps Render awake)`);
        firstTimer = setTimeout(() => { if (!stopped) pingOnce().catch(() => {}); }, Math.min(30000, interval));
        firstTimer.unref?.();
        timer = setInterval(() => { pingOnce().catch(() => {}); }, interval);
        timer.unref?.();
        return true;
    }
    function stop() { stopped = true; if (firstTimer) clearTimeout(firstTimer); if (timer) clearInterval(timer); firstTimer = null; timer = null; }
    return { start, stop, pingOnce, target, intervalMs: interval, enabled: Boolean(target) };
}
module.exports = { createSelfPinger, normalizeSelfPingUrl };
