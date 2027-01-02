'use strict';

// Built-in lightweight self-restart supervisor for Pterodactyl / container / bare-node hosts:
// Keeps the container PID 1 alive when the worker applies a remote update (exit code 75) and
// immediately spawns a fresh Node process onto the updated code without stopping the server.
// Set DISABLE_SUPERVISOR=1 if you prefer PM2/systemd to manage restarts directly.
const _isTestEnv =
    process.env.JUNE_NO_AUTOSTART === '1' ||
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.execArgv.includes('--test') ||
    process.argv.some((a) => /\.test\.[cm]?js$/i.test(a));

if (
    require.main === module &&
    !_isTestEnv &&
    process.env.JUNE_CHILD_WORKER !== '1' &&
    process.env.DISABLE_SUPERVISOR !== '1'
) {
    const { spawn } = require('child_process');
    const UPDATE_RESTART_CODE = 75;
    let child = null;
    let shuttingDown = false;

    // V8 sizes its default heap from the HOST's RAM, not our cgroup. On a 512MB-1GB
    // panel container that means it grows past the cap and the kernel SIGKILLs the
    // worker (exit 137 "Out of memory: true") instead of collecting garbage. Pin the
    // heap just under the container limit so V8 GCs — or, at worst, aborts with a
    // readable "heap out of memory" instead of vanishing.
    const heapCapArg = (() => {
        try {
            if (/--max-old-space-size/.test(String(process.env.NODE_OPTIONS || ''))) return null;
            const fsMod = require('fs');
            const read = (f) => {
                try {
                    const raw = fsMod.readFileSync(f, 'utf8').trim();
                    if (!raw || raw === 'max') return 0;
                    const n = Number(raw);
                    return Number.isFinite(n) && n > 0 && n < 1e15 ? n : 0;
                } catch (_) { return 0; }
            };
            const limit = read('/sys/fs/cgroup/memory.max') ||
                read('/sys/fs/cgroup/memory/memory.limit_in_bytes') ||
                (Number(process.env.MEMORY_LIMIT || 0) * 1024 * 1024) || 0;
            if (!limit) return null;
            const heapMb = Math.max(128, Math.min(4096, Math.floor((limit / 1024 / 1024) * 0.6)));
            return `--max-old-space-size=${heapMb}`;
        } catch (_) {
            return null;
        }
    })();
    const childArgs = [...(heapCapArg ? [heapCapArg] : []), __filename, ...process.argv.slice(2)];

    const launch = () => {
        child = spawn(process.execPath, childArgs, {
            stdio: 'inherit',
            env: { ...process.env, JUNE_CHILD_WORKER: '1' },
        });
        child.on('exit', (code, signal) => {
            child = null;
            if (!shuttingDown && code === UPDATE_RESTART_CODE) {
                console.log('\n[supervisor] Update applied — reloading worker onto fresh code...\n');
                setTimeout(launch, 400);
                return;
            }
            if (signal) {
                process.kill(process.pid, signal);
            } else {
                process.exit(code ?? 0);
            }
        });
    };

    const forwardSig = (sig) => {
        shuttingDown = true;
        if (child && !child.killed) {
            try { child.kill(sig); } catch (_) {}
        } else {
            process.exit(0);
        }
    };
    process.on('SIGINT', () => forwardSig('SIGINT'));
    process.on('SIGTERM', () => forwardSig('SIGTERM'));

    launch();
    return;
}

require('dotenv').config();

// Silence noisy libsignal lines that otherwise flood multi-session worker logs when
// 25-100+ users run simultaneously: session-open/close chatter on stdout, and the
// "Bad MAC" / "No matching sessions found" stack traces that go to STDERR.
//
// Bad MAC is not a bug — it is a stale Signal session (typical after a session folder
// is copied to another box or duplicated) and it is re-requested automatically. The
// full stack for every occurrence buried pairing codes and real boot errors, so those
// traces are dropped and replaced with one throttled summary line per minute.
// LOG_FILTER=off / DEBUG_SIGNAL=1 brings everything back.
if (!global.__juneMiniLogFilterInstalled && process.env.DEBUG_SIGNAL !== '1') {
    const filterFlag = String(process.env.LOG_FILTER || '').trim().toLowerCase();
    if (!['off', '0', 'false', 'no'].includes(filterFlag)) {
        global.__juneMiniLogFilterInstalled = true;

        const SIGNAL_NOISE_RE = /^(Closing (?:stale )?open session|Closing session:|Closing session\b|Opening session:|SessionEntry\s*\{|Removing old closed session|Migrating session|Decrypted message with closed session|Failed to decrypt message with any known session|Session error)/i;
        const BAD_MAC_RE = /bad mac|no matching sessions found|verifyMAC|doDecryptWhisperMessage|session_cipher|libsignal/i;

        let suppressed = 0;
        let lastSummaryAt = 0;
        const noteSuppressed = () => {
            const now = Date.now();
            if (!suppressed || now - lastSummaryAt < 60 * 1000) return;
            lastSummaryAt = now;
            const n = suppressed;
            suppressed = 0;
            try {
                process.stdout.write(
                    `[mini] libsignal: ${n} undecryptable trace(s) silenced ` +
                    `(stale Signal session — harmless; re-pair that chat only if it stops replying). ` +
                    `LOG_FILTER=off to see them.\n`
                );
            } catch (_) {}
        };

        const asText = (val) => (Buffer.isBuffer(val) ? val.toString('utf8') : String(val || ''));
        const isSignalNoise = (val) => {
            const s = asText(val).trim();
            if (!s) return false;
            if (SIGNAL_NOISE_RE.test(s)) return true;
            if (BAD_MAC_RE.test(s) && /\bat\s|error:/i.test(s)) { noteSuppressed(); return true; }
            return false;
        };
        // console.error passes ("Session error:", Error) as several args — match any of them.
        const isNoiseArgs = (args) => args.some((a) => {
            if (a && typeof a === 'object' && typeof a.stack === 'string') return isSignalNoise(a.stack);
            return isSignalNoise(a);
        });

        const origLog = console.log;
        console.log = function filteredLog(first, ...rest) {
            if (isSignalNoise(first)) return;
            return origLog.call(this, first, ...rest);
        };

        for (const method of ['error', 'warn']) {
            const orig = console[method].bind(console);
            console[method] = function filteredConsole(...args) {
                if (isNoiseArgs(args)) { suppressed++; noteSuppressed(); return; }
                return orig(...args);
            };
        }

        for (const streamName of ['stdout', 'stderr']) {
            const stream = process[streamName];
            const origWrite = stream.write.bind(stream);
            stream.write = function filteredWrite(chunk, encoding, cb) {
                if (isSignalNoise(chunk)) {
                    suppressed++;
                    noteSuppressed();
                    const done = typeof encoding === 'function' ? encoding : cb;
                    if (typeof done === 'function') { try { done(); } catch (_) {} }
                    return true;
                }
                return origWrite(chunk, encoding, cb);
            };
        }

        const summaryTimer = setInterval(noteSuppressed, 60 * 1000);
        summaryTimer.unref?.();
    }
}

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const { createConfig } = require('./src/config');
const { createAuthStore, normalizePhone, isValidPhone } = require('./src/authStore');
const { createSessionManager } = require('./src/sessionManager');
const { createClusterManager } = require('./src/cluster');
const { createWorkerAgent, verifySsoToken, safeEqual } = require('./src/workerAgent');
const { createUpdater } = require('./src/updater');
const { createPublicRouter } = require('./src/routes/publicApi');
const { createAdminRouter } = require('./src/routes/adminApi');
const { createInternalRouter } = require('./src/routes/internalApi');
const { createSelfPinger } = require('./src/selfPing');

const PUBLIC_PAGES_DIR = path.join(__dirname, 'public');
const WEBCHAT_ASSETS_DIR = path.join(__dirname, 'src', 'webchat', 'public');

function createApp(overrides = {}) {
    const config = createConfig(overrides);
    const log = overrides.log || console.log;
    const authStore = createAuthStore(config);

    let workerAgent = null;
    let stopHook = null;
    const sessionManager = createSessionManager({
        config,
        authStore,
        socketFactory: overrides.socketFactory,
        historyDownloader: overrides.historyDownloader,
        metaAiClient: overrides.metaAiClient,
        voipRuntimeOverride: overrides.voipRuntimeOverride,
        onSessionChange: () => workerAgent?.sendHeartbeat?.().catch?.(() => {}),
        log,
    });
    const updater = overrides.updater || createUpdater({
        config,
        rootDir: overrides.updaterRootDir || __dirname,
        execFileImpl: overrides.updaterExecFile,
        fetchImpl: overrides.updaterFetchImpl,
        onBeforeRestart: async () => {
            if (typeof stopHook === 'function') await stopHook();
            else await close();
        },
        onExit: overrides.onUpdateExit,
        log,
    });
    workerAgent = createWorkerAgent({
        config,
        sessionManager,
        updater,
        fetchImpl: overrides.fetchImpl,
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
    app.use((_req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
        next();
    });

    // Global static June Web assets (mounted ONCE for all 100+ tenants!).
    const WORKER_ASSET_VERSION = Date.now().toString(36);
    if (fs.existsSync(WEBCHAT_ASSETS_DIR)) {
        // Chat shell/JS/CSS require a signed-in password session (or the
        // hub's trusted proxy headers); icons/manifest/SW/login stay public.
        app.use('/webchat-assets', (req, res, next) => {
            if (/\.(png|ico|svg|jpe?g|webmanifest)$/i.test(req.path) || req.path === '/sw.js' || req.path === '/login.html') return next();
            if (authStore.readUserSession(req)) return next();
            const hdrPhone = normalizePhone(req.headers['x-tenant-phone']);
            if (hdrPhone && config.clusterSecret && safeEqual(req.headers['x-cluster-secret'], config.clusterSecret)) return next();
            if (/\.html$/i.test(req.path)) return res.redirect(config.isWorkerMode && config.coordinatorUrl ? `${config.coordinatorUrl}/login` : '/login');
            return res.status(401).json({ ok: false, error: 'unauthorized' });
        });
        app.get('/webchat-assets/js/:file', (req, res, next) => {
            const file = String(req.params.file || '');
            if (!/^[a-zA-Z0-9._-]+\.js$/.test(file)) return next();
            const fullPath = path.join(WEBCHAT_ASSETS_DIR, 'js', file);
            fs.readFile(fullPath, 'utf8', (err, code) => {
                if (err) return next();
                const ver = typeof req.query.v === 'string' && /^[a-z0-9_-]{1,32}$/i.test(req.query.v)
                    ? req.query.v
                    : WORKER_ASSET_VERSION;
                const stamped = code.replace(
                    /(from\s+['"]\.\/[^"'?]+\.js)(['"])/g,
                    `$1?v=${ver}$2`
                );
                res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
                return res.send(stamped);
            });
        });
        app.use('/webchat-assets', express.static(WEBCHAT_ASSETS_DIR, {
            etag: true,
            maxAge: 0,
            index: false,
            setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache, must-revalidate'),
        }));
        const ROOT_ICON_FILES = new Map([
            ['/favicon.ico', ['logo.jpg', 'image/jpeg']],
            ['/favicon.svg', ['logo.jpg', 'image/jpeg']],
            ['/favicon-32x32.png', ['logo.jpg', 'image/jpeg']],
            ['/apple-touch-icon.png', ['logo.jpg', 'image/jpeg']],
            ['/icon-192.png', ['logo.jpg', 'image/jpeg']],
            ['/icon-512.png', ['logo.jpg', 'image/jpeg']],
            ['/badge-96.png', ['logo.jpg', 'image/jpeg']],
            ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
        ]);
        for (const [routePath, [fileName, contentType]] of ROOT_ICON_FILES.entries()) {
            const fullPath = fileName === 'logo.jpg' ? path.join(PUBLIC_PAGES_DIR, fileName) : path.join(WEBCHAT_ASSETS_DIR, fileName);
            if (!fs.existsSync(fullPath)) continue;
            app.get(routePath, (_req, res) => {
                res.setHeader('Content-Type', contentType);
                res.setHeader('Cache-Control', 'public, max-age=86400');
                res.sendFile(fullPath);
            });
        }
        const swPath = path.join(WEBCHAT_ASSETS_DIR, 'sw.js');
        if (fs.existsSync(swPath)) {
            app.get('/sw.js', (_req, res) => {
                res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                res.setHeader('Service-Worker-Allowed', '/');
                res.sendFile(swPath);
            });
        }
    }

    // Lightweight health check (Pterodactyl / VPS / Uptime monitors).
    app.get('/health', (req, res) => {
        res.json({
            ok: true,
            role: config.isWorkerMode ? 'worker' : 'standalone',
            nodeId: config.nodeId,
            totalBots: sessionManager.totalCount ? sessionManager.totalCount() : sessionManager.activeCount(),
            totalSessions: sessionManager.totalCount ? sessionManager.totalCount() : sessionManager.activeCount(),
            activeSessions: sessionManager.activeCount(),
            connectedSessions: sessionManager.connectedCount(),
            maxSessions: config.maxSessions,
            usedSessions: sessionManager.occupiedCount ? sessionManager.occupiedCount() : sessionManager.activeCount(),
            freeSlots: Math.max(0, config.maxSessions - (sessionManager.occupiedCount ? sessionManager.occupiedCount() : sessionManager.activeCount())),
            uptimeSec: Math.floor(process.uptime()),
            // Capacity truth: the panel's cgroup limit, the profile it selected, and how
            // many sessions actually fit there (~90 MB each once history is loaded).
            memLimitMb: config.memLimitMb || 0,
            smallBox: Boolean(config.smallBox),
            rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
            ramSafeSessions: config.memLimitMb > 0 ? Math.max(1, Math.floor((config.memLimitMb - 220) / 90)) : 0,
        });
    });

    // Direct Mode SSO handoff from june-mini-hub (Render -> https://s1.yourdomain.com/sso?token=...)
    app.get('/sso', (req, res) => {
        const token = typeof req.query?.token === 'string' ? req.query.token : '';
        const secret = config.clusterSecret || config.cookieSecret;
        const verified = verifySsoToken(token, secret);
        if (!verified) {
            if (config.coordinatorUrl) return res.redirect(`${config.coordinatorUrl}/login`);
            return res.status(401).send('Invalid or expired login link. Please sign in again.');
        }
        if (!authStore.getUser(verified.phone)) {
            authStore.upsertUser(verified.phone, null);
        }
        authStore.issueUserCookie(req, res, verified.phone);
        return res.redirect('/chat');
    });

    // Internal Coordinator <-> Worker API (/internal/*, protected by x-cluster-secret).
    const internalRouter = createInternalRouter({ config, sessionManager, workerAgent, updater });
    app.use(internalRouter);

    // Public pages & hub routes:
    // - In Worker Mode (COORDINATOR_URL set): redirect public visitors to Render Hub and lock down raw /api/hub/*
    // - In Standalone Mode: serve full public pairing, login, and admin UIs directly.
    app.get(['/logo.jpg', '/logo.jpeg', '/favicon.jpg'], (req, res) => { res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Cache-Control', 'public, max-age=86400'); res.sendFile(path.join(PUBLIC_PAGES_DIR, 'logo.jpg')); });
    const publicRouter = createPublicRouter({ config, authStore, sessionManager, cluster });
    const adminRouter = createAdminRouter({ config, authStore, sessionManager, cluster, updater });

    if (config.isWorkerMode) {
        app.get('/', (req, res) => res.redirect(config.coordinatorUrl));
        app.get('/login', (req, res) => res.redirect(`${config.coordinatorUrl}/login`));
        app.get('/admin', (req, res) => res.redirect(`${config.coordinatorUrl}/admin`));
        app.use('/api/hub', (req, res) => {
            res.status(403).json({
                ok: false,
                error: 'Worker node only accepts pairing through the central Coordinator.',
                coordinatorUrl: config.coordinatorUrl,
            });
        });
    } else {
        const sendHtml = (file) => (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            res.sendFile(path.join(PUBLIC_PAGES_DIR, file));
        };
        app.get('/', sendHtml('index.html'));
        app.get('/login', sendHtml('login.html'));
        app.get('/admin', sendHtml('admin.html'));
        app.use(publicRouter);
        app.use(adminRouter);
    }

    // ─── Multi-Tenant June Web Dispatcher (/chat and all /api/* WebChat routes) ───
    // Accepts EITHER:
    //   1) Trusted Proxy headers from june-mini-hub (x-cluster-secret + x-tenant-phone)
    //   2) Direct signed HttpOnly user cookie (Direct Mode after /sso, or Standalone Mode)
    app.use(async (req, res, next) => {
        const isWebChatPath =
            (req.path === '/chat' || req.path === '/chat/') ||
            (req.path.startsWith('/api/') && !req.path.startsWith('/api/hub/') && !req.path.startsWith('/api/admin/'));
        if (!isWebChatPath) return next();

        let tenantPhone = null;

        // 1) Check trusted Coordinator proxy headers
        const hdrPhone = normalizePhone(req.headers['x-tenant-phone']);
        if (hdrPhone && isValidPhone(hdrPhone)) {
            const secretOk = Boolean(config.clusterSecret) && safeEqual(req.headers['x-cluster-secret'], config.clusterSecret);
            if (secretOk) {
                tenantPhone = hdrPhone;
            }
        }

        // 2) Fall back to local signed user cookie (Direct Mode / Standalone Mode)
        if (!tenantPhone) {
            const userSess = authStore.readUserSession(req);
            if (userSess) tenantPhone = userSess.phone;
        }

        if (!tenantPhone) {
            if (req.path.startsWith('/api/')) {
                return res.status(401).json({ ok: false, error: 'unauthorized' });
            }
            return res.redirect(config.isWorkerMode ? `${config.coordinatorUrl}/login` : '/login');
        }

        try {
            const tenant = await sessionManager.getOrMountWebChat(tenantPhone);
            if (!tenant || !tenant.webChatRouter) {
                if (req.path.startsWith('/api/')) {
                    return res.status(404).json({ ok: false, error: 'session_not_found' });
                }
                return res.redirect(config.isWorkerMode ? `${config.coordinatorUrl}/login` : '/login');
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
        workerAgent.stop();
        publicRouter.destroyLimiters?.();
        adminRouter.destroyLimiters?.();
        await sessionManager.shutdown();
        authStore.destroy();
    }

    function setStopHook(fn) { stopHook = fn; }

    return { app, config, authStore, sessionManager, cluster, workerAgent, updater, setStopHook, close };
}

function loadWsModule() {
    const { createRequire } = require('module');
    const bases = [
        __filename,
        path.join(process.cwd(), 'package.json'),
        '/home/container/package.json',
    ];
    for (const base of bases) {
        try {
            const req = createRequire(base);
            return req('ws');
        } catch (_) {}
    }
    try {
        const baileysEntry = require.resolve('@whiskeysockets/baileys');
        return createRequire(baileysEntry)('ws');
    } catch (_) {}
    return null;
}

async function startServer(overrides = {}) {
    const ctx = createApp(overrides);
    const server = http.createServer(ctx.app);

    // Live WebSocket upgrade endpoint (/ws/call) for WhatsApp Web 2-way voice/video calling.
    let callWss = null;
    try {
        const wsMod = loadWsModule();
        if (wsMod && wsMod.WebSocketServer) {
            callWss = new wsMod.WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
        }
    } catch (_) {}

    const upgradeSockets = new Set();

    server.on('upgrade', async (req, socket, head) => {
        upgradeSockets.add(socket);
        socket.once('close', () => upgradeSockets.delete(socket));
        const rejectUpgrade = (code, msg) => {
            try {
                if (!socket.destroyed) {
                    socket.end(`HTTP/1.1 ${code} ${msg}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
                }
            } catch (_) {}
        };
        try {
            const pathname = new URL(req.url || '/', 'http://localhost').pathname;
            if (pathname !== '/ws/call') return rejectUpgrade(404, 'Not Found');
            if (!callWss) return rejectUpgrade(503, 'Service Unavailable');

            let tenantPhone = null;
            const hdrPhone = normalizePhone(req.headers['x-tenant-phone']);
            if (hdrPhone && isValidPhone(hdrPhone)) {
                const secretOk = Boolean(ctx.config.clusterSecret) && safeEqual(req.headers['x-cluster-secret'], ctx.config.clusterSecret);
                if (secretOk) tenantPhone = hdrPhone;
            }
            if (!tenantPhone) {
                const userSess = ctx.authStore.readUserSession(req);
                if (userSess) tenantPhone = userSess.phone;
            }
            if (!tenantPhone) return rejectUpgrade(401, 'Unauthorized');

            const tenant = await ctx.sessionManager.getOrMountWebChat(tenantPhone);
            if (!tenant || !tenant.webChatHandle?.attachCallWs) {
                return rejectUpgrade(404, 'Not Found');
            }
            callWss.handleUpgrade(req, socket, head, (ws) => {
                tenant.webChatHandle.attachCallWs(ws);
            });
        } catch (_) {
            rejectUpgrade(500, 'Internal Server Error');
        }
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(ctx.config.port, ctx.config.host, resolve);
    });

    const selfPinger = createSelfPinger({
        url: ctx.config.selfPingEnabled ? ctx.config.selfPingUrl : '',
        intervalMs: ctx.config.selfPingIntervalMs,
        fetchImpl: overrides.fetchImpl,
        label: 'mini-web',
    });
    selfPinger.start();
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : ctx.config.port;

    if (!overrides.silent) {
        const modeLabel = ctx.config.isWorkerMode ? 'WORKER NODE' : 'STANDALONE';
        console.log(`\n⚡ ${ctx.config.brandName} [${modeLabel} · ${ctx.config.nodeId}] listening on http://${ctx.config.host}:${port}`);
        if (ctx.config.isWorkerMode) {
            console.log(`   • Coordinator Hub:  ${ctx.config.coordinatorUrl}`);
            console.log(`   • Internal URL:     ${ctx.config.internalUrl || '(set WORKER_INTERNAL_URL!)'}`);
            console.log(`   • Routing Mode:     ${ctx.config.directPublicUrl ? `DIRECT (${ctx.config.directPublicUrl})` : 'PROXY via Render Hub'}`);
        } else {
            console.log(`   • Pairing Page:     http://localhost:${port}/`);
            console.log(`   • June Web Login:   http://localhost:${port}/login`);
            console.log(`   • Admin Dashboard:  http://localhost:${port}/admin`);
            if (ctx.config.generatedAdminPassword) {
                console.log('   • ADMIN_PASSWORD not set in env — admin login is locked until you set ADMIN_PASSWORD (value not printed for security).');
            }
        }
        const memMb = ctx.config.memLimitMb || 0;
        const profileTag = ctx.config.smallBox
            ? ' (small box profile)'
            : (ctx.config.highDensity ? ' (high-density 50+ profile)' : '');
        const memLabel = memMb ? `${memMb} MB${profileTag}` : `unknown${profileTag}`;
        console.log(`   • Memory limit:     ${memLabel}`);
        if (ctx.config.smallBox) {
            console.log(`   • Boot profile:     1 session at a time, full-history replay OFF`);
        } else if (ctx.config.highDensity) {
            console.log(`   • Density profile:  SQLite ${ctx.config.sqliteCacheKb} KB/bot, RAM ${ctx.config.maxRamChatsPerUser}×${ctx.config.maxRamMsgsPerChat} msgs, idle trim ${Math.round(ctx.config.idleTrimMs / 60000)}m, max ${ctx.config.maxConcurrentConnects} parallel handshakes`);
        }
        // A connected session costs ~40-55 MB RSS in high-density mode (~60-75 MB normal).
        // Pairing more than this box can hold is what ends in an OOM kill, so say it out loud.
        if (memMb > 0) {
            const mbPerSess = Math.max(25, Number(ctx.config.mbPerSession) || (ctx.config.highDensity ? 55 : 75));
            const safeSessions = Math.max(1, Math.floor((memMb - 220) / mbPerSess));
            if (ctx.config.maxSessions > safeSessions) {
                console.log(`   • Warning:           MAX_SESSIONS=${ctx.config.maxSessions} but ~${safeSessions} fit in ${memMb} MB (~${mbPerSess} MB/bot) — pair more and the box gets OOM-killed.`);
            }
        }
        console.log(`   • Capacity:         ${ctx.config.maxSessions} max sessions\n`);
    }

    if ((ctx.config.isWorkerMode || ctx.config.autoUpdate) && overrides.startHeartbeat !== false) {
        ctx.workerAgent.start();
    }

    if (overrides.bootSaved !== false) {
        ctx.sessionManager.bootSavedSessions().then(() => {
            if (ctx.config.isWorkerMode) ctx.workerAgent.sendHeartbeat().catch(() => {});
        }).catch((e) => {
            console.error('[mini] Boot restore error:', e?.message);
        });
    }

    async function stop() {
        selfPinger.stop();
        const closing = new Promise((resolve) => server.close(() => resolve()));
        for (const s of upgradeSockets) {
            try { s.destroy(); } catch (_) {}
        }
        upgradeSockets.clear();
        server.closeAllConnections?.();
        await closing;
        await ctx.close();
    }
    ctx.setStopHook(stop);

    return { ...ctx, server, port, stop };
}

const isTestRunner =
    process.env.JUNE_NO_AUTOSTART === '1' ||
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.execArgv.includes('--test') ||
    process.argv.some((a) => /\.test\.[cm]?js$/i.test(a));

if (require.main === module || !isTestRunner) {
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
