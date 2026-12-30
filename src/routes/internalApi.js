'use strict';

const express = require('express');
const { normalizePhone } = require('../authStore');
const { safeEqual } = require('../workerAgent');

function createInternalRouter({ config, sessionManager, workerAgent, updater }) {
    const router = express.Router();
    const json = express.json({ limit: '64kb' });

    function requireClusterSecret(req, res, next) {
        if (!config.clusterSecret) return res.status(403).json({ ok: false, error: 'CLUSTER_SECRET is not set on this worker' });
        const provided = req.headers['x-cluster-secret'];
        if (typeof provided === 'string' && safeEqual(provided, config.clusterSecret)) {
            return next();
        }
        return res.status(403).json({ ok: false, error: 'CLUSTER_SECRET mismatch between hub and worker' });
    }

    router.get('/internal/health', requireClusterSecret, (req, res) => {
        res.json({ ok: true, ...workerAgent.buildPayload() });
    });

    router.post('/internal/pair', requireClusterSecret, json, async (req, res) => {
        try {
            const result = await sessionManager.startPairingCode(req.body?.phone, req.body?.password || null);
            workerAgent.sendHeartbeat().catch(() => {});
            res.json(result);
        } catch (err) {
            res.status(err?.status || 500).json({ ok: false, error: err?.message || 'Pairing failed' });
        }
    });

    router.get('/internal/pair/:phone', requireClusterSecret, (req, res) => {
        const phone = normalizePhone(req.params.phone);
        const sess = sessionManager.getSession(phone);
        if (!sess) return res.json({ ok: true, phone, status: 'not_found', connected: false });
        res.json({
            ok: true,
            phone,
            status: sess.state,
            connected: sess.state === 'connected',
            name: sess.displayName || '',
            // Current live code: if the pairing socket died and a fresh
            // code was reissued, the hub page must show the NEW code.
            code: sess.state === 'pairing' ? (sess.pairingCode || null) : null,
            expiresInSec: sess.pairExpiresAt ? Math.max(0, Math.ceil((sess.pairExpiresAt - Date.now()) / 1000)) : null,
        });
    });

    router.post('/internal/qr', requireClusterSecret, json, async (req, res) => {
        try {
            const result = await sessionManager.startQrPairing(req.body?.password || null);
            res.json(result);
        } catch (err) {
            res.status(err?.status || 500).json({ ok: false, error: err?.message || 'QR failed' });
        }
    });

    router.get('/internal/qr/:id', requireClusterSecret, (req, res) => {
        const st = sessionManager.getQrStatus(req.params.id);
        if (!st) return res.status(404).json({ ok: false, status: 'expired' });
        if (st.status === 'connected') workerAgent.sendHeartbeat().catch(() => {});
        res.json({ ok: true, ...st });
    });

    router.delete('/internal/sessions/:phone', requireClusterSecret, async (req, res) => {
        const phone = normalizePhone(req.params.phone);
        if (!phone) return res.status(400).json({ ok: false, error: 'Invalid phone' });
        const wipeUser = req.query.wipeUser === '1' || req.query.wipeUser === 'true';
        await sessionManager.removeSession(phone, { deleteFiles: true, deleteUser: wipeUser });
        workerAgent.sendHeartbeat().catch(() => {});
        res.json({ ok: true, phone, deleted: true });
    });

    router.post('/internal/settings', requireClusterSecret, json, (req, res) => {
        const { maintenance, maxSessions } = req.body || {};
        if (typeof maintenance === 'boolean') config.maintenance = maintenance;
        if (maxSessions != null) {
            const n = Number(maxSessions);
            if (Number.isFinite(n) && n >= 1 && n <= 2000) config.maxSessions = Math.floor(n);
        }
        config.saveRuntime();
        workerAgent.sendHeartbeat().catch(() => {});
        res.json({ ok: true, maintenance: config.maintenance, maxSessions: config.maxSessions });
    });

    router.get('/internal/update/check', requireClusterSecret, async (req, res) => {
        if (!updater) {
            return res.status(501).json({ ok: false, error: 'updater_not_configured' });
        }
        try {
            const info = await updater.checkForUpdates();
            res.json(info);
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'Update check failed' });
        }
    });

    router.post('/internal/update/apply', requireClusterSecret, json, async (req, res) => {
        if (!updater) {
            return res.status(501).json({ ok: false, error: 'updater_not_configured' });
        }
        try {
            const scheduleRestart = req.body?.scheduleRestart !== false;
            const result = await updater.applyUpdate({ scheduleRestart });
            res.json(result);
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'Update failed' });
        }
    });

    return router;
}

module.exports = { createInternalRouter };
