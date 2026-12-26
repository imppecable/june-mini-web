'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const { createConfig } = require('./src/config');
const { createAuthStore } = require('./src/authStore');
const { createSessionManager } = require('./src/sessionManager');
const { createClusterManager } = require('./src/cluster');
const { createPublicRouter } = require('./src/routes/publicApi');
const { createAdminRouter } = require('./src/routes/adminApi');

const PUBLIC_PAGES_DIR = path.join(__dirname, 'public');
const WEBCHAT_ASSETS_DIR = path.join(__dirname, 'src', 'webchat', 'public');

function createApp(overrides = {}) {
    const config = createConfig(overrides);
    const log = overrides.log || console.log;
    const authStore = createAuthStore(config);
    const sessionManager = createSessionManager({
        config,
        authStore,
        socketFactory: overrides.socketFactory,
        log,
    });
    const cluster = createClusterManager({
        config,
        sessionManager,
        fetchImpl: overrides.fetchImpl,
    });

    const app = express();
    if (config.trustProxy) app.set('trust proxy', 1);
    app.disable('x-powered-by');

    // Global static June Web assets (mounted ONCE for all 100+ tenants!).
    if (fs.existsSync(WEBCHAT_ASSETS_DIR)) {
        app.use('/webchat-assets', express.static(WEBCHAT_ASSETS_DIR, {
            etag: true,
            maxAge: 0,
            index: false,
            setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
        }));
    }

    // Health check endpoint (Pterodactyl / Render / Uptime monitors).
    app.get('/health', (req, res) => {
        res.json({
            ok: true,
            nodeId: config.nodeId,
            activeSessions: sessionManager.activeCount(),
            connectedSessions: sessionManager.connectedCount(),
            maxSessions: config.maxSessions,
            uptimeSec: Math.floor(process.uptime()),
        });
    });

    // Landing / Pairing Page, Multi-User Login & Owner Admin Dashboard.
    const sendHtml = (file) => (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.sendFile(path.join(PUBLIC_PAGES_DIR, file));
    };
    app.get('/', sendHtml('index.html'));
    app.get('/login', sendHtml('login.html'));
    app.get('/admin', sendHtml('admin.html'));

    // Public Pairing / Hub / Cluster API & Admin API.
    const publicRouter = createPublicRouter({ config, authStore, sessionManager, cluster });
    const adminRouter = createAdminRouter({ config, authStore, sessionManager, cluster });
    app.use(publicRouter);
    app.use(adminRouter);

    // ─── Multi-Tenant June Web Dispatcher (/chat and all /api/* WebChat routes) ───
    // Every authenticated user is strictly isolated to their own attachChatUI Express Router.
    app.use(async (req, res, next) => {
        const isWebChatPath =
            req.path === '/chat' ||
            (req.path.startsWith('/api/') && !req.path.startsWith('/api/hub/') && !req.path.startsWith('/api/admin/'));
        if (!isWebChatPath) return next();

        const userSess = authStore.readUserSession(req);
        if (!userSess) {
            if (req.path.startsWith('/api/')) {
                return res.status(401).json({ ok: false, error: 'unauthorized' });
            }
            return res.redirect('/login');
        }

        try {
            const tenant = await sessionManager.getOrMountWebChat(userSess.phone);
            if (!tenant || !tenant.webChatRouter) {
                if (req.path.startsWith('/api/')) {
                    return res.status(404).json({ ok: false, error: 'session_not_found' });
                }
                return res.redirect('/login');
            }
            return tenant.webChatRouter(req, res, next);
        } catch (err) {
            if (req.path.startsWith('/api/')) {
                return res.status(500).json({ ok: false, error: err?.message || 'tenant_error' });
            }
            return res.status(500).send('Unable to open your June Web session.');
        }
    });

    async function close() {
        publicRouter.destroyLimiters?.();
        adminRouter.destroyLimiters?.();
        await sessionManager.shutdown();
        authStore.destroy();
    }

    return { app, config, authStore, sessionManager, cluster, close };
}

async function startServer(overrides = {}) {
    const ctx = createApp(overrides);
    const server = http.createServer(ctx.app);

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(ctx.config.port, ctx.config.host, resolve);
    });

    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : ctx.config.port;

    if (!overrides.silent) {
        console.log(`\n⚡ ${ctx.config.brandName} (${ctx.config.nodeId}) listening on http://${ctx.config.host}:${port}`);
        console.log(`   • Pairing Page:    http://localhost:${port}/`);
        console.log(`   • June Web Login:  http://localhost:${port}/login`);
        console.log(`   • Admin Dashboard: http://localhost:${port}/admin`);
        console.log(`   • Capacity:        ${ctx.config.maxSessions} max sessions (IP rate limit: ${ctx.config.pairRateIpMax}/${Math.round(ctx.config.pairRateIpWindowMs / 60000)}m)`);
        if (ctx.config.generatedAdminPassword) {
            console.log(`   • Generated ADMIN_PASSWORD: ${ctx.config.adminPassword}  (saved in data/runtime.json — set ADMIN_PASSWORD in .env to override)\n`);
        } else {
            console.log('   • Admin auth:      loaded from ADMIN_PASSWORD\n');
        }
    }

    // Staggered restore of saved sessions runs after HTTP server is live so health checks pass immediately.
    if (overrides.bootSaved !== false) {
        ctx.sessionManager.bootSavedSessions().catch((e) => {
            console.error('[mini] Boot restore error:', e?.message);
        });
    }

    async function stop() {
        await new Promise((resolve) => server.close(() => resolve()));
        await ctx.close();
    }

    return { ...ctx, server, port, stop };
}

if (require.main === module) {
    let instance = null;
    startServer().then((s) => {
        instance = s;
    }).catch((err) => {
        console.error('[mini] Fatal startup error:', err);
        process.exit(1);
    });

    const handleSignal = (sig) => {
        console.log(`\n[mini] Received ${sig} — flushing all SQLite databases and shutting down cleanly...`);
        Promise.resolve(instance?.stop?.())
            .catch(() => {})
            .finally(() => process.exit(0));
    };
    process.on('SIGINT', () => handleSignal('SIGINT'));
    process.on('SIGTERM', () => handleSignal('SIGTERM'));
}

module.exports = { createApp, startServer };
