'use strict';

// Sliding-window in-memory rate limiter (IP + phone number protection for public pairing & login).
function createRateLimiter({ max, windowMs, maxKeys = 10000 }) {
    const hits = new Map(); // key -> number[] timestamps

    const sweep = setInterval(() => {
        const cutoff = Date.now() - windowMs;
        for (const [key, list] of hits.entries()) {
            const kept = list.filter((t) => t > cutoff);
            if (kept.length) hits.set(key, kept);
            else hits.delete(key);
        }
    }, Math.min(Math.max(windowMs, 30000), 5 * 60 * 1000));
    sweep.unref?.();

    function peek(rawKey) {
        const key = String(rawKey || 'unknown');
        const now = Date.now();
        const active = (hits.get(key) || []).filter((ts) => ts > now - windowMs);
        if (active.length >= max) {
            return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((active[0] + windowMs - now) / 1000)) };
        }
        return { allowed: true, remaining: Math.max(0, max - active.length), retryAfterSec: 0 };
    }
    function record(rawKey) { return check(rawKey); }
    function reset(rawKey) {
        if (rawKey == null) hits.clear();
        else hits.delete(String(rawKey));
    }
    function check(rawKey) {
        const key = String(rawKey || 'unknown');
        const now = Date.now();
        const cutoff = now - windowMs;
        const prev = hits.get(key) || [];
        const active = prev.filter((t) => t > cutoff);
        if (active.length >= max) {
            hits.set(key, active);
            const retryAfterSec = Math.max(1, Math.ceil((active[0] + windowMs - now) / 1000));
            return { allowed: false, remaining: 0, retryAfterSec };
        }
        active.push(now);
        if (hits.size >= maxKeys && !hits.has(key)) {
            hits.delete(hits.keys().next().value);
        }
        hits.set(key, active);
        return { allowed: true, remaining: Math.max(0, max - active.length), retryAfterSec: 0 };
    }

    function destroy() {
        try { clearInterval(sweep); } catch (_) {}
        hits.clear();
    }

    return { check, peek, record, reset, destroy };
}

function getClientIp(req) {
    // req.ip already honours X-Forwarded-For only when Express trust-proxy is
    // enabled; never trust the raw header directly (spoofable for lockout evasion).
    return req?.ip || req?.socket?.remoteAddress || 'unknown';
}

module.exports = { createRateLimiter, getClientIp };
