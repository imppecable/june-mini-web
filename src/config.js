'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function boolEnv(name, fallback = false) {
    const raw = process.env[name];
    if (raw == null || raw === '') return fallback;
    return /^(1|true|yes|on)$/i.test(String(raw).trim());
}

function numEnv(name, fallback, min = 0) {
    const n = Number(process.env[name]);
    if (!Number.isFinite(n) || n < min) return fallback;
    return Math.floor(n);
}

// How much memory this process is really allowed to use. A container's cgroup
// limit (KataBump / Pterodactyl / Docker) is what the kernel OOM-killer enforces,
// and it is usually far below the host's total RAM — reading os.totalmem() there
// reports the node's RAM, not the container's, and hides the real ceiling.
function readMemoryLimitBytes() {
    const parse = (raw, divisor) => {
        const n = Number(String(raw || '').trim());
        if (!Number.isFinite(n) || n <= 0) return 0;
        // v1 reports a huge sentinel when unlimited
        if (n > 1e15) return 0;
        return Math.floor(n / divisor);
    };
    try {
        const v2 = parse(fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8'), 1);
        if (v2) return v2;
    } catch (_) {}
    try {
        const v1 = parse(fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8'), 1);
        if (v1) return v1;
    } catch (_) {}
    try {
        return Math.floor(require('os').totalmem());
    } catch (_) {
        return 0;
    }
}

function createConfig(overrides = {}) {
    const dataDir = path.resolve(overrides.dataDir || process.env.DATA_DIR || path.join(process.cwd(), 'data'));
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });

    const runtimeFile = path.join(dataDir, 'runtime.json');
    let saved = {};
    try {
        if (fs.existsSync(runtimeFile)) {
            saved = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')) || {};
        }
    } catch (_) {}

    let cookieSecret = overrides.cookieSecret || process.env.COOKIE_SECRET || saved.cookieSecret || '';
    if (!cookieSecret) {
        cookieSecret = crypto.randomBytes(32).toString('hex');
        saved.cookieSecret = cookieSecret;
        try { fs.writeFileSync(runtimeFile, JSON.stringify(saved, null, 2), { mode: 0o600 }); } catch (_) {}
    }

    let adminPassword = overrides.adminPassword || process.env.ADMIN_PASSWORD || '';
    let generatedAdminPassword = false;
    if (!adminPassword) {
        adminPassword = saved.adminPassword || crypto.randomBytes(16).toString('hex');
        if (!saved.adminPassword) {
            saved.adminPassword = adminPassword;
            generatedAdminPassword = true;
            try { fs.writeFileSync(runtimeFile, JSON.stringify(saved, null, 2), { mode: 0o600 }); } catch (_) {}
        }
    }

    const clusterNodesRaw = overrides.clusterNodes != null
        ? overrides.clusterNodes
        : (process.env.CLUSTER_NODES || '');
    const clusterNodes = Array.isArray(clusterNodesRaw)
        ? clusterNodesRaw.map((u) => String(u).trim().replace(/\/+$/, '')).filter(Boolean)
        : String(clusterNodesRaw).split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);

    // Boxes under 1.5 GB (the usual Pterodactyl/KataBump plan) cannot replay a full
    // WhatsApp history for several sessions at boot — that is what got the worker
    // SIGKILLed (exit 137) while "Restoring 4 saved session(s) in batches of 2".
    const memLimitBytes = overrides.memLimitBytes ?? readMemoryLimitBytes();
    const memLimitMb = Math.round(memLimitBytes / 1024 / 1024);
    const smallBox = overrides.smallBox ?? (memLimitMb > 0 && memLimitMb < 1536);

    const maxSessions = (() => {
        const v = overrides.maxSessions ?? (process.env.MAX_SESSIONS != null && process.env.MAX_SESSIONS !== '' ? numEnv('MAX_SESSIONS', 100, 1) : 100);
        const n = Math.floor(Number(v));
        return Number.isFinite(n) && n >= 1 ? Math.min(2000, n) : 100;
    })();
    // High-density profile activates automatically when a worker is sized for 25+
    // concurrent WhatsApp sessions (or via HIGH_DENSITY=1). Tightens per-session
    // RAM & SQLite caches, staggers boots/reconnects, and sheds idle browser caches
    // without removing any user-facing feature (SQLite keeps full history & avatars).
    const highDensity = overrides.highDensity ?? boolEnv('HIGH_DENSITY', maxSessions >= 25);

    const cfg = {
        port: numEnv('PORT', overrides.port ?? (numEnv('SERVER_PORT', 3000, 1)), 0),
        host: overrides.host || process.env.HOST || '0.0.0.0',
        brandName: overrides.brandName || process.env.BRAND_NAME || 'June Mini Web',
        nodeId: overrides.nodeId || process.env.NODE_ID || 'Node-1',
        publicUrl: String(overrides.publicUrl || process.env.PUBLIC_URL || '').trim().replace(/\/+$/, ''),
        whatsappChannelUrl: String(overrides.whatsappChannelUrl || process.env.WHATSAPP_CHANNEL_URL || '').trim(),
        dataDir,
        sessionsDir: path.join(dataDir, 'sessions'),
        runtimeFile,

        // Capacity is MAX_SESSIONS env, else default 100. A saved runtime
        // value is NEVER used: a once-saved small cap (admin test / old
        // default) persisted in runtime.json and reported freeSlots=0
        // forever even though slots were not full. Admin changes apply
        // until restart; set MAX_SESSIONS on Panel for a permanent cap.
        maxSessions,
        maintenance: overrides.maintenance ?? Boolean(saved.maintenance),
        pairingTtlMs: (overrides.pairingTtlSec ?? numEnv('PAIRING_TTL_SEC', 300, 60)) * 1000,

        pairRateIpMax: overrides.pairRateIpMax ?? numEnv('PAIR_RATE_IP_MAX', 20, 1),
        pairRateIpWindowMs: (overrides.pairRateIpWindowSec ?? numEnv('PAIR_RATE_IP_WINDOW_SEC', 600, 10)) * 1000,
        pairRatePhoneMax: overrides.pairRatePhoneMax ?? numEnv('PAIR_RATE_PHONE_MAX', 10, 1),
        pairRatePhoneWindowMs: (overrides.pairRatePhoneWindowSec ?? numEnv('PAIR_RATE_PHONE_WINDOW_SEC', 600, 10)) * 1000,

        loginRateIpMax: overrides.loginRateIpMax ?? numEnv('LOGIN_RATE_IP_MAX', 10, 1),
        loginRateIpWindowMs: (overrides.loginRateIpWindowSec ?? numEnv('LOGIN_RATE_IP_WINDOW_SEC', 900, 10)) * 1000,

        adminPassword,
        generatedAdminPassword,
        cookieSecret,
        trustProxy: overrides.trustProxy ?? boolEnv('TRUST_PROXY', true),

        memLimitMb,
        smallBox,
        highDensity,
        maxRamChatsPerUser: overrides.maxRamChatsPerUser ?? numEnv('MAX_RAM_CHATS_PER_USER', smallBox ? 50 : (highDensity ? 60 : 120), 10),
        maxRamMsgsPerChat: overrides.maxRamMsgsPerChat ?? numEnv('MAX_RAM_MSGS_PER_CHAT', smallBox ? 60 : (highDensity ? 60 : 150), 20),
        mediaCacheBytesPerUser: (overrides.mediaCacheMbPerUser ?? numEnv('MEDIA_CACHE_MB_PER_USER', (smallBox || highDensity) ? 3 : 6, 1)) * 1024 * 1024,
        sqliteCacheKb: overrides.sqliteCacheKb ?? numEnv('SQLITE_CACHE_KB', smallBox ? 1024 : (highDensity ? 1536 : 2048), 512),
        // One session at a time on a small box; gently staggered batches in high-density mode.
        bootBatchSize: overrides.bootBatchSize ?? numEnv('BOOT_BATCH_SIZE', smallBox ? 1 : 2, 1),
        bootBatchDelayMs: overrides.bootBatchDelayMs ?? numEnv('BOOT_BATCH_DELAY_MS', smallBox ? 4000 : (highDensity ? 2500 : 1500), 100),
        maxConcurrentConnects: overrides.maxConcurrentConnects ?? numEnv('MAX_CONCURRENT_CONNECTS', smallBox ? 2 : (highDensity ? 3 : 6), 1),
        keepAliveIntervalMs: overrides.keepAliveIntervalMs ?? numEnv('WA_KEEPALIVE_MS', highDensity ? 25000 : 20000, 10000),
        idleTrimMs: (overrides.idleTrimMin ?? numEnv('IDLE_TRIM_MIN', (smallBox || highDensity) ? 10 : 20, 1)) * 60 * 1000,
        mbPerSession: overrides.mbPerSession ?? numEnv('MB_PER_SESSION', highDensity ? 55 : 75, 25),
        dbPruneDays: overrides.dbPruneDays ?? numEnv('DB_PRUNE_DAYS', 14, 1),
        rawPruneDays: overrides.rawPruneDays ?? numEnv('RAW_PRUNE_DAYS', 30, 1),
        // Replaying WhatsApp's FULL history at every boot is the single biggest memory
        // spike (thousands of messages + app-state blobs held while indexing). On a small
        // box we skip it: new messages always arrive live, and the chat still pulls older
        // history from the phone on demand (/api/chat/fetch-history) and from SQLite.
        syncFullHistory: overrides.syncFullHistory ?? boolEnv('SYNC_FULL_HISTORY', !smallBox),

        botPrefix: overrides.botPrefix || process.env.BOT_PREFIX || '.',
        defaultBotMode: (overrides.defaultBotMode || process.env.DEFAULT_BOT_MODE || 'private').toLowerCase() === 'public' ? 'public' : 'private',

        clusterNodes,
        clusterSecret: String(overrides.clusterSecret ?? (process.env.CLUSTER_SECRET || '')).trim(),
        coordinatorOnly: overrides.coordinatorOnly ?? boolEnv('COORDINATOR_ONLY', false),

        // Worker -> Render Hub (june-mini-hub) integration
        coordinatorUrl: String(overrides.coordinatorUrl ?? (process.env.COORDINATOR_URL || '')).trim().replace(/\/+$/, ''),
        internalUrl: String(overrides.internalUrl ?? (process.env.WORKER_INTERNAL_URL || process.env.PUBLIC_URL || '')).trim().replace(/\/+$/, ''),
        directPublicUrl: String(overrides.directPublicUrl ?? (process.env.DIRECT_PUBLIC_URL || '')).trim().replace(/\/+$/, ''),
        // Render keep-awake (only when deployed on Render / SELF_PING_URL set).
        selfPingUrl: String(overrides.selfPingUrl ?? (process.env.SELF_PING_URL || process.env.RENDER_EXTERNAL_URL || '')).trim(),
        selfPingEnabled: overrides.selfPingEnabled ?? boolEnv('SELF_PING_ENABLED', Boolean(process.env.SELF_PING_URL || process.env.RENDER_EXTERNAL_URL)),
        selfPingIntervalMs: (overrides.selfPingIntervalSec ?? numEnv('SELF_PING_INTERVAL_SEC', 600, 60)) * 1000,
        heartbeatIntervalMs: (overrides.heartbeatIntervalSec ?? numEnv('HEARTBEAT_INTERVAL_SEC', 30, 5)) * 1000,

        // Remote auto-update settings (works with both git AND zip/Pterodactyl deploys via GitHub API)
        autoUpdate: overrides.autoUpdate ?? boolEnv('AUTO_UPDATE', false),
        autoUpdateIntervalMs: (overrides.autoUpdateIntervalSec ?? numEnv('AUTO_UPDATE_INTERVAL_SEC', 60, 15)) * 1000,
        updateRepo: String(overrides.updateRepo ?? (process.env.UPDATE_REPO || 'imppecable/june-mini-web')).trim() || 'imppecable/june-mini-web',
        githubToken: String(overrides.githubToken ?? (process.env.GITHUB_TOKEN || '')).trim(),
        updateBranch: String(overrides.updateBranch ?? (process.env.UPDATE_BRANCH || 'auto')).trim() || 'auto',
        updateRestartCmd: String(overrides.updateRestartCmd ?? (process.env.UPDATE_RESTART_CMD || '')).trim(),
        updateExitCode: overrides.updateExitCode ?? (
            process.env.UPDATE_EXIT_CODE != null && process.env.UPDATE_EXIT_CODE !== ''
                ? numEnv('UPDATE_EXIT_CODE', 1, 0)
                : (process.env.JUNE_CHILD_WORKER === '1' ? 75 : 1)
        ),
    };

    cfg.isWorkerMode = Boolean(cfg.coordinatorUrl) && !(overrides.standaloneMode ?? boolEnv('STANDALONE_MODE', false));

    cfg.saveRuntime = function saveRuntime() {
        try {
            const payload = {
                cookieSecret: cfg.cookieSecret,
                ...(generatedAdminPassword ? { adminPassword: cfg.adminPassword } : {}),
                maintenance: cfg.maintenance,
            };
            fs.writeFileSync(runtimeFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
        } catch (_) {}
    };

    return cfg;
}

module.exports = { createConfig };
