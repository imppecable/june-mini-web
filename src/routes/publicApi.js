'use strict';

const crypto = require('crypto');
const express = require('express');
const { createRateLimiter, getClientIp } = require('../rateLimit');
const { normalizePhone, isValidPhone } = require('../authStore');

function createPublicRouter({ config, authStore, sessionManager, cluster }) {
    const router = express.Router();
    const json = express.json({ limit: '64kb' });

    const pairIpLimiter = createRateLimiter({
        max: config.pairRateIpMax,
        windowMs: config.pairRateIpWindowMs,
    });
    const pairPhoneLimiter = createRateLimiter({
        max: config.pairRatePhoneMax,
        windowMs: config.pairRatePhoneWindowMs,
    });
    const loginIpLimiter = createRateLimiter({
        max: config.loginRateIpMax,
        windowMs: config.loginRateIpWindowMs,
    });
    const loginAccountLimiter = createRateLimiter({ max: 8, windowMs: 15 * 60 * 1000 });

    // Pending pairing claims: a chat cookie is issued only after WhatsApp
    // confirms pairing AND the requesting browser claims with this token.
    const pendingPair = new Map();
    const pairSweep = setInterval(() => {
        const cutoff = Date.now() - 10 * 60 * 1000;
        for (const [id, rec] of pendingPair.entries()) if (rec.createdAt < cutoff) pendingPair.delete(id);
    }, 60 * 1000);
    pairSweep.unref?.();
    const hashPairToken = (t) => crypto.createHash('sha256').update(String(t || '')).digest('hex');
    function newPairClaim(phone) {
        const pairToken = crypto.randomBytes(24).toString('base64url');
        pendingPair.set(hashPairToken(pairToken), { phone, claimed: false, createdAt: Date.now() });
        return pairToken;
    }

    // Public Hub Status (drives live Active Sessions / Online Nodes / Maintenance overlay)
    router.get('/api/hub/status', async (req, res) => {
        try {
            const summary = await cluster.getClusterSummary();
            const me = authStore.readUserSession(req);
            res.json({
                ok: true,
                ...summary,
                loggedInPhone: me?.phone || null,
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'Status unavailable' });
        }
    });

    // Public Pairing Code endpoint (rate-limited by IP + phone number)
    router.post('/api/hub/pair', json, async (req, res) => {
        try {
            if (config.maintenance) {
                return res.status(503).json({ ok: false, error: 'Server is in maintenance mode. Please check back soon.' });
            }
            const ip = getClientIp(req);
            const ipHit = pairIpLimiter.peek(ip);
            if (!ipHit.allowed) {
                res.setHeader('Retry-After', String(ipHit.retryAfterSec));
                return res.status(429).json({
                    ok: false,
                    error: `Too many pairing attempts from your IP. Try again in ${ipHit.retryAfterSec}s.`,
                    retryAfterSec: ipHit.retryAfterSec,
                });
            }

            const phone = normalizePhone(req.body?.phone || req.body?.number);
            if (!isValidPhone(phone)) {
                return res.status(400).json({
                    ok: false,
                    error: 'Enter your WhatsApp number with country code (digits only, e.g. 2348012345678).',
                });
            }

            const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
            const pwdErr = password ? authStore.validatePasswordStrength(password, phone) : null;
            if (pwdErr) return res.status(400).json({ ok: false, error: pwdErr });

            const phoneHit = pairPhoneLimiter.peek(phone);
            if (!phoneHit.allowed) {
                res.setHeader('Retry-After', String(phoneHit.retryAfterSec));
                return res.status(429).json({
                    ok: false,
                    error: `Too many pairing attempts for this number. Try again in ${phoneHit.retryAfterSec}s.`,
                    retryAfterSec: phoneHit.retryAfterSec,
                });
            }

            // Pick best available node (local or remote cluster worker).
            const existingLocal = !config.coordinatorOnly ? sessionManager.getSession(phone) : null;
            if (existingLocal && existingLocal.state === 'connected') {
                return res.json({
                    ok: true,
                    phone,
                    alreadyConnected: true,
                    requireLogin: true,
                    status: 'connected',
                    nodeId: config.nodeId,
                    webUrl: '/login',
                });
            }

            // Existing local bot (even disconnected) already owns its slot:
            // re-pair locally instead of being told full / sent to another node.
            // A NEW number tries every candidate node in turn — one full or
            // unreachable node must never block pairing another number.
            const candidates = existingLocal
                ? [{ local: true, ...cluster.localStats() }]
                : (typeof cluster.listPairingNodes === 'function'
                    ? await cluster.listPairingNodes()
                    : [await cluster.pickNodeForPairing()].filter(Boolean));
            if (!candidates.length) {
                return res.status(503).json({
                    ok: false,
                    error: 'All server nodes are currently full. Please try again later.',
                });
            }
            let lastErr = null;
            for (const target of candidates) {
                try {
                    if (target.local) {
                        const result = await sessionManager.startPairingCode(phone, password || null);
                        if (!result.alreadyConnected && result.code) { pairIpLimiter.record(ip); pairPhoneLimiter.record(phone); }
                        if (result.alreadyConnected) {
                            return res.json({ ...result, requireLogin: true, nodeId: config.nodeId, webUrl: '/login' });
                        }
                        return res.json({
                            ...result,
                            pairToken: newPairClaim(phone),
                            generatedPassword: null,
                            nodeId: config.nodeId,
                            webUrl: '/login',
                        });
                    }
                    const remote = await cluster.forwardPairCode(target, phone, password || null);
                    if (remote && !remote.alreadyConnected && remote.code) { pairIpLimiter.record(ip); pairPhoneLimiter.record(phone); }
                    return res.json({
                        ...remote,
                        webUrl: `${target.url}/login`,
                    });
                } catch (err) {
                    lastErr = err;
                    if (err?.status === 400 || err?.status === 429) break;
                }
            }
            throw lastErr || new Error('All server nodes are currently full. Please try again later.');
        } catch (err) {
            res.status(err?.status || 500).json({ ok: false, error: err?.message || 'Pairing failed' });
        }
    });

    // Poll Pairing Status by phone number (auto-detects when user accepts code in WhatsApp)
    router.get('/api/hub/pair/:phone', async (req, res) => {
        try {
            const phone = normalizePhone(req.params.phone);
            if (!isValidPhone(phone)) {
                return res.status(400).json({ ok: false, error: 'Invalid phone number' });
            }
            const remoteNodeUrl = typeof req.query?.nodeUrl === 'string' ? req.query.nodeUrl.trim().replace(/\/+$/, '') : '';
            if (remoteNodeUrl && config.clusterNodes.includes(remoteNodeUrl)) {
                const r = await cluster.forwardPairStatus(remoteNodeUrl, phone);
                if (!r) return res.status(404).json({ ok: false, status: 'not_found' });
                return res.json({ ...r, webUrl: `${remoteNodeUrl}/login` });
            }

            const sess = sessionManager.getSession(phone);
            if (!sess) return res.json({ ok: true, phone, status: 'not_found', connected: false, webUrl: '/login' });
            const connected = sess.state === 'connected';
            const pairToken = String(req.headers['x-pair-token'] || req.query?.pairToken || '');
            const rec = pairToken ? pendingPair.get(hashPairToken(pairToken)) : null;
            const claim = rec && rec.phone === phone && Date.now() - rec.createdAt < 10 * 60 * 1000 ? rec : null;
            const me = authStore.readUserSession(req);
            let webUrl = '/login';
            let generatedPassword = null;
            if (connected && claim) {
                claim.claimed = true;
                generatedPassword = sess.generatedPassword || null;
                authStore.issueUserCookie(req, res, phone);
                webUrl = '/chat';
            } else if (connected && me?.phone === phone) {
                webUrl = '/chat';
            }
            return res.json({
                ok: true,
                phone,
                status: sess.state,
                connected,
                code: claim && !connected && sess.state === 'pairing' ? (sess.pairingCode || null) : null,
                expiresInSec: claim && sess.pairExpiresAt ? Math.max(0, Math.ceil((sess.pairExpiresAt - Date.now()) / 1000)) : null,
                requireLogin: connected && webUrl === '/login',
                generatedPassword,
                webUrl,
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'Poll failed' });
        }
    });

    // Public QR Code Pairing (also rate-limited by IP)
    router.post('/api/hub/qr', json, async (req, res) => {
        try {
            if (config.maintenance) {
                return res.status(503).json({ ok: false, error: 'Server is in maintenance mode.' });
            }
            if (config.coordinatorOnly) {
                return res.status(400).json({ ok: false, error: 'Use Pairing Code mode on Coordinator nodes.' });
            }
            const ipHit = pairIpLimiter.check(getClientIp(req));
            if (!ipHit.allowed) {
                res.setHeader('Retry-After', String(ipHit.retryAfterSec));
                return res.status(429).json({
                    ok: false,
                    error: `Too many QR requests from your IP. Try again in ${ipHit.retryAfterSec}s.`,
                    retryAfterSec: ipHit.retryAfterSec,
                });
            }
            const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
            const pwdErr = password ? authStore.validatePasswordStrength(password) : null;
            if (pwdErr) return res.status(400).json({ ok: false, error: pwdErr });
            const result = await sessionManager.startQrPairing(password || null);
            return res.json({ ...result, nodeId: config.nodeId });
        } catch (err) {
            res.status(err?.status || 500).json({ ok: false, error: err?.message || 'QR generation failed' });
        }
    });

    router.get('/api/hub/qr/:id', (req, res) => {
        const st = sessionManager.getQrStatus(req.params.id);
        if (!st) return res.status(404).json({ ok: false, status: 'expired' });
        if (st.status === 'connected' && st.phone) {
            authStore.issueUserCookie(req, res, st.phone);
        }
        return res.json({ ok: true, ...st, webUrl: '/chat' });
    });

    // Multi-User June Web Login (phone + password)
    router.post('/api/hub/login', json, async (req, res) => {
        const ip = getClientIp(req);
        const phone = normalizePhone(req.body?.phone || req.body?.number);
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!isValidPhone(phone) || !password || password.length > 128) {
            return res.status(400).json({ ok: false, error: 'Enter your WhatsApp number and password.' });
        }
        const ipHit = loginIpLimiter.peek(ip);
        const acctHit = loginAccountLimiter.peek(phone);
        const blocked = !ipHit.allowed ? ipHit : (!acctHit.allowed ? acctHit : null);
        if (blocked) {
            res.setHeader('Retry-After', String(blocked.retryAfterSec));
            return res.status(429).json({ ok: false, error: `Too many failed login attempts. Account locked, wait ${blocked.retryAfterSec}s.` });
        }
        const user = authStore.verifyUserCredentials(phone, password);
        if (!user) {
            loginIpLimiter.record(ip); loginAccountLimiter.record(phone);
            return res.status(401).json({ ok: false, error: 'Invalid WhatsApp number or password.' });
        }
        loginAccountLimiter.reset(phone);
        authStore.issueUserCookie(req, res, phone);
        return res.json({ ok: true, phone, webUrl: '/chat' });
    });

    router.post('/api/hub/logout', (req, res) => {
        authStore.revokeUserCookie(req, res);
        res.json({ ok: true });
    });

    // Multi-Account Switcher (standalone mode): list, switch, and remove signed-in WhatsApp accounts
    router.get('/api/hub/accounts', (req, res) => {
        const { activePhone, accounts } = authStore.readAccountSessions(req);
        res.json({
            ok: true,
            activePhone,
            accounts: accounts.map((a) => {
                const sess = sessionManager.getSession(a.phone);
                return {
                    phone: a.phone,
                    name: sess?.displayName || '',
                    active: a.phone === activePhone,
                };
            }),
        });
    });

    router.post('/api/hub/accounts/switch', json, (req, res) => {
        const phone = normalizePhone(req.body?.phone || req.body?.number);
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!isValidPhone(phone)) {
            return res.status(400).json({ ok: false, error: 'Invalid WhatsApp number.' });
        }
        if (!password) {
            return res.status(401).json({ ok: false, error: 'Enter the password for this account.', passwordRequired: true });
        }
        const ip = getClientIp(req);
        const ipHit = loginIpLimiter.peek(ip);
        const acctHit = loginAccountLimiter.peek(phone);
        const blocked = !ipHit.allowed ? ipHit : (!acctHit.allowed ? acctHit : null);
        if (blocked) {
            res.setHeader('Retry-After', String(blocked.retryAfterSec));
            return res.status(429).json({ ok: false, error: `Too many failed login attempts. Account locked, wait ${blocked.retryAfterSec}s.` });
        }
        if (!authStore.verifyUserCredentials(phone, password)) {
            loginIpLimiter.record(ip); loginAccountLimiter.record(phone);
            return res.status(401).json({ ok: false, error: 'Invalid WhatsApp number or password.', passwordRequired: true });
        }
        loginAccountLimiter.reset(phone);
        const switched = authStore.switchUserAccount(req, res, phone) || (authStore.issueUserCookie(req, res, phone), { phone });
        if (!switched) {
            return res.status(401).json({ ok: false, error: 'Sign in with password first.', passwordRequired: true });
        }
        return res.json({ ok: true, phone, webUrl: '/chat' });
    });

    router.post('/api/hub/accounts/remove', json, (req, res) => {
        const phone = normalizePhone(req.body?.phone || req.body?.number);
        if (!isValidPhone(phone)) {
            return res.status(400).json({ ok: false, error: 'Invalid WhatsApp number.' });
        }
        const result = authStore.removeUserAccount(req, res, phone);
        res.json({ ok: true, ...result });
    });

    // ─── Internal Cluster Worker API (used when another Coordinator proxies to this node) ───
    function requireClusterSecret(req, res, next) {
        // Fail closed: no CLUSTER_SECRET, no trusted cluster caller.
        if (!config.clusterSecret) return res.status(403).json({ ok: false, error: 'forbidden' });
        const provided = String(req.headers['x-cluster-secret'] || '');
        const a = crypto.createHash('sha256').update(provided).digest();
        const b = crypto.createHash('sha256').update(String(config.clusterSecret)).digest();
        if (provided && crypto.timingSafeEqual(a, b)) return next();
        return res.status(403).json({ ok: false, error: 'forbidden' });
    }

    router.get('/cluster/health', requireClusterSecret, (req, res) => {
        res.json({ ok: true, ...cluster.localStats() });
    });

    router.post('/cluster/pair', requireClusterSecret, json, async (req, res) => {
        try {
            const result = await sessionManager.startPairingCode(req.body?.phone, req.body?.password || null);
            res.json(result);
        } catch (err) {
            res.status(err?.status || 500).json({ ok: false, error: err?.message || 'Pairing failed' });
        }
    });

    router.get('/cluster/pair/:phone', requireClusterSecret, (req, res) => {
        const phone = normalizePhone(req.params.phone);
        const sess = sessionManager.getSession(phone);
        if (!sess) return res.status(404).json({ ok: false, status: 'not_found' });
        res.json({ ok: true, phone, status: sess.state, connected: sess.state === 'connected', name: sess.displayName || '' });
    });

    router.destroyLimiters = () => {
        try { clearInterval(pairSweep); } catch (_) {}
        pairIpLimiter.destroy();
        pairPhoneLimiter.destroy();
        loginIpLimiter.destroy(); loginAccountLimiter.destroy();
    };

    return router;
}

module.exports = { createPublicRouter };
