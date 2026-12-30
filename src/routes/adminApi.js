'use strict';

const express = require('express');
const { createRateLimiter, getClientIp } = require('../rateLimit');
const { normalizePhone } = require('../authStore');

function createAdminRouter({ config, authStore, sessionManager, cluster, updater }) {
    const router = express.Router();
    const json = express.json({ limit: '64kb' });
    const adminLoginLimiter = createRateLimiter({ max: 5, windowMs: 15 * 60 * 1000 });

    function requireAdmin(req, res, next) {
        if (authStore.isAdminRequest(req)) return next();
        return res.status(401).json({ ok: false, error: 'admin_unauthorized' });
    }

    router.post('/api/admin/login', json, (req, res) => {
        const ip = getClientIp(req);
        const hit = adminLoginLimiter.peek(ip);
        if (!hit.allowed) {
            res.setHeader('Retry-After', String(hit.retryAfterSec));
            return res.status(429).json({ ok: false, error: `Too many failed attempts. Locked, retry in ${hit.retryAfterSec}s.` });
        }
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!authStore.verifyAdminPassword(password)) {
            adminLoginLimiter.record(ip);
            return res.status(401).json({ ok: false, error: 'Wrong admin password.' });
        }
        adminLoginLimiter.reset(ip);
        authStore.issueAdminCookie(req, res);
        res.json({ ok: true });
    });

    router.post('/api/admin/logout', (req, res) => {
        authStore.revokeAdminCookie(req, res);
        res.json({ ok: true });
    });

    router.get('/api/admin/stats', requireAdmin, async (req, res) => {
        const summary = await cluster.getClusterSummary({ force: true });
        const mem = process.memoryUsage();
        res.json({
            ok: true,
            ...summary,
            local: {
                nodeId: config.nodeId,
                maxSessions: config.maxSessions,
                maintenance: Boolean(config.maintenance),
                activeSessions: sessionManager.activeCount(),
                connectedSessions: sessionManager.connectedCount(),
                totalSessions: sessionManager.totalCount ? sessionManager.totalCount() : sessionManager.activeCount(),
                totalBots: sessionManager.totalCount ? sessionManager.totalCount() : sessionManager.activeCount(),
                usedSessions: sessionManager.occupiedCount ? sessionManager.occupiedCount() : sessionManager.activeCount(),
                freeSlots: Math.max(0, config.maxSessions - (sessionManager.occupiedCount ? sessionManager.occupiedCount() : sessionManager.activeCount())),
                registeredUsers: authStore.listUsers().length,
                rssMB: Math.round(mem.rss / 1024 / 1024),
                heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
                uptimeSec: Math.floor(process.uptime()),
                nodeVersion: process.version,
            },
            sessions: sessionManager.listSessions(),
        });
    });

    router.post('/api/admin/settings', requireAdmin, json, (req, res) => {
        const { maintenance, maxSessions } = req.body || {};
        if (typeof maintenance === 'boolean') {
            config.maintenance = maintenance;
        }
        if (maxSessions != null) {
            const n = Number(maxSessions);
            if (!Number.isFinite(n) || n < 1 || n > 2000) {
                return res.status(400).json({ ok: false, error: 'maxSessions must be between 1 and 2000.' });
            }
            config.maxSessions = Math.floor(n);
        }
        config.saveRuntime();
        res.json({ ok: true, maintenance: config.maintenance, maxSessions: config.maxSessions });
    });

    router.delete('/api/admin/sessions/:phone', requireAdmin, async (req, res) => {
        const phone = normalizePhone(req.params.phone);
        if (!phone) return res.status(400).json({ ok: false, error: 'Invalid phone' });
        const wipeUser = req.query.wipeUser === '1' || req.query.wipeUser === 'true';
        await sessionManager.removeSession(phone, { deleteFiles: true, deleteUser: wipeUser });
        res.json({ ok: true, phone, deleted: true });
    });

    router.get('/api/admin/updates/check', requireAdmin, async (req, res) => {
        if (!updater) return res.status(501).json({ ok: false, error: 'updater_not_configured' });
        try {
            res.json(await updater.checkForUpdates());
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'Update check failed' });
        }
    });

    router.post('/api/admin/updates/apply', requireAdmin, json, async (req, res) => {
        if (!updater) return res.status(501).json({ ok: false, error: 'updater_not_configured' });
        try {
            const scheduleRestart = req.body?.scheduleRestart !== false;
            res.json(await updater.applyUpdate({ scheduleRestart }));
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'Update failed' });
        }
    });

    router.destroyLimiters = () => adminLoginLimiter.destroy();

    return router;
}

module.exports = { createAdminRouter };
