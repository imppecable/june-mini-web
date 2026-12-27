'use strict';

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
            const ipHit = pairIpLimiter.check(ip);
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
            if (password && password.length < 4) {
                return res.status(400).json({
                    ok: false,
                    error: 'WebChat password must be at least 4 characters (or leave blank to auto-generate).',
                });
            }

            const phoneHit = pairPhoneLimiter.check(phone);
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
                if (password) authStore.upsertUser(phone, password);
                authStore.issueUserCookie(req, res, phone);
                return res.json({
                    ok: true,
                    phone,
                    alreadyConnected: true,
                    status: 'connected',
                    nodeId: config.nodeId,
                    webUrl: '/chat',
                });
            }

            const target = await cluster.pickNodeForPairing();
            if (!target) {
                return res.status(503).json({
                    ok: false,
                    error: 'All server nodes are currently full. Please try again later.',
                });
            }

            if (target.local) {
                const result = await sessionManager.startPairingCode(phone, password || null);
                // Issue cookie right away so once WhatsApp connects, "Open My June Web" works in 1 tap!
                authStore.issueUserCookie(req, res, phone);
                return res.json({
                    ...result,
                    nodeId: config.nodeId,
                    webUrl: '/chat',
                });
            }

            const remote = await cluster.forwardPairCode(target, phone, password || null);
            return res.json({
                ...remote,
                webUrl: `${target.url}/login`,
            });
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
            if (!sess) return res.json({ ok: true, phone, status: 'not_found' });
            return res.json({
                ok: true,
                phone,
                status: sess.state,
                name: sess.displayName || '',
                connected: sess.state === 'connected',
                webUrl: '/chat',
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
            if (password && password.length < 4) {
                return res.status(400).json({ ok: false, error: 'WebChat password must be at least 4 characters.' });
            }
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
        const ipHit = loginIpLimiter.check(getClientIp(req));
        if (!ipHit.allowed) {
            res.setHeader('Retry-After', String(ipHit.retryAfterSec));
            return res.status(429).json({
                ok: false,
                error: `Too many login attempts. Wait ${ipHit.retryAfterSec}s.`,
            });
        }
        const phone = normalizePhone(req.body?.phone || req.body?.number);
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!isValidPhone(phone) || !password) {
            return res.status(400).json({ ok: false, error: 'Enter your WhatsApp number and password.' });
        }
        const user = authStore.verifyUserCredentials(phone, password);
        if (!user) {
            return res.status(401).json({ ok: false, error: 'Invalid WhatsApp number or password.' });
        }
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
        if (!isValidPhone(phone)) {
            return res.status(400).json({ ok: false, error: 'Invalid WhatsApp number.' });
        }
        const switched = authStore.switchUserAccount(req, res, phone);
        if (!switched) {
            return res.status(401).json({ ok: false, error: 'Account is not signed in on this browser. Sign in with password first.' });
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
        if (!config.clusterSecret) return next();
        if (req.headers['x-cluster-secret'] === config.clusterSecret) return next();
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
        pairIpLimiter.destroy();
        pairPhoneLimiter.destroy();
        loginIpLimiter.destroy();
    };

    return router;
}

module.exports = { createPublicRouter };
