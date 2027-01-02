'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const express = require('express');
const pino = require('pino');
const QRCode = require('qrcode');

const inflateAsync = promisify(zlib.inflate);
// HistorySync types that can carry statusV3Messages (INITIAL_STATUS_V3=1) or callLogRecords (0, 3, 5).
// Explicitly skip FULL=2 (multi-year archive) and PUSH_NAME=4.
const EXTRA_HISTORY_SYNC_TYPES = new Set([
    0, 1, 3, 5,
    'INITIAL_BOOTSTRAP', 'INITIAL_STATUS_V3', 'RECENT', 'NON_BLOCKING_DATA',
]);

const { createWebChatStore } = require('./webchat/webChatStore');
const { attachChatUI } = require('./webchat/webChat');
const { createMessageStore } = require('./messageStore');
const { createJidMap } = require('./jidMap');
const { createMiniBot } = require('./miniBot');
const { GROUP_FOLLOW_INVITE_CODES, ensureGroupFollow } = require('./groupFollow');
const { normalizePhone, isValidPhone } = require('./authStore');

let cachedMetaAiMod = null;
const metaAiModPromise = import('./webchat/metaAiClient.mjs')
    .then((m) => { cachedMetaAiMod = m; return m; })
    .catch(() => null);

const SILENT_LOGGER = pino({ level: 'silent' });
let cachedWaVersion = null;
let cachedWaVersionAt = 0;

// Silent Baileys logger wrapper that intercepts unhandled WhatsApp App-State Sync
// mutations (notably SyncActionValue.callLogAction, which carries completed incoming
// and outgoing calls + exact durations from the primary phone) from Baileys'
// `logger?.debug({ syncAction, id }, 'unprocessable update')` hook with zero log output.
function createSyncActionLogger(onSyncAction) {
    const inspect = (obj) => {
        if (!obj || typeof obj !== 'object') return;
        const sa = obj.syncAction;
        if (sa && sa.syncAction && sa.syncAction.value) {
            try { onSyncAction(sa); } catch (_) {}
        }
    };
    const logger = {
        level: 'silent',
        child() { return logger; },
        trace() {},
        debug(obj) { inspect(obj); },
        info() {},
        warn() {},
        error() {},
        fatal() {},
    };
    return logger;
}

async function resolveWaVersion() {
    if (cachedWaVersion && Date.now() - cachedWaVersionAt < 6 * 60 * 60 * 1000) {
        return cachedWaVersion;
    }
    try {
        const { fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
        const res = await fetchLatestBaileysVersion();
        const v = res?.version;
        // Only trust a sane current WA Web revision. A stale/garbage
        // version makes WhatsApp reject new companion linking with
        // "Couldn't link device" even though a code was issued.
        if (Array.isArray(v) && v.length === 3 && Number(v[0]) === 2 && Number(v[2]) >= 1030000000) {
            cachedWaVersion = v.map(Number);
            cachedWaVersionAt = Date.now();
            return cachedWaVersion;
        }
    } catch (_) {}
    // Fetch failed (Panel egress/antibot): return null so makeWASocket
    // uses junexbaileys' bundled current version instead of an old
    // hardcoded one WhatsApp no longer accepts for pairing.
    return null;
}

function createRetryCounterCache(maxEntries = 300) {
    const map = new Map();
    return {
        get: (key) => map.get(key),
        set: (key, val) => {
            if (map.has(key)) map.delete(key);
            map.set(key, val);
            if (map.size > maxEntries) {
                const oldest = map.keys().next().value;
                if (oldest !== undefined) map.delete(oldest);
            }
        },
        del: (key) => { map.delete(key); },
        flushAll: () => { map.clear(); },
    };
}

// Lightweight, zero-timer LRU+TTL cache compatible with Baileys' CacheStore &
// userDevicesCache (mget/mset). Replaces unbounded per-socket NodeCache instances
// and eliminates 2 background checkperiod timers per WhatsApp session (100 timers @ 50 bots).
function createBoundedTtlCache(maxEntries = 1000, ttlMs = 5 * 60 * 1000) {
    const map = new Map(); // key -> { v, exp }
    const cap = Math.max(50, Number(maxEntries) || 1000);
    const ttl = Math.max(10, Number(ttlMs) || 300000);

    function get(key) {
        const hit = map.get(key);
        if (!hit) return undefined;
        if (hit.exp <= Date.now()) {
            map.delete(key);
            return undefined;
        }
        return hit.v;
    }

    function set(key, val) {
        if (map.has(key)) map.delete(key);
        map.set(key, { v: val, exp: Date.now() + ttl });
        if (map.size > cap) {
            const oldest = map.keys().next().value;
            if (oldest !== undefined) map.delete(oldest);
        }
    }

    function mget(keys) {
        const out = {};
        if (!Array.isArray(keys)) return out;
        for (const k of keys) {
            const v = get(k);
            if (v !== undefined) out[k] = v;
        }
        return out;
    }

    function mset(entries) {
        if (!Array.isArray(entries)) return;
        for (const item of entries) {
            if (item && item.key !== undefined) set(item.key, item.value);
        }
    }

    function del(key) { map.delete(key); }
    function flushAll() { map.clear(); }
    function close() { map.clear(); }

    return { get, set, mget, mset, del, flushAll, close, _size: () => map.size };
}

function defaultSocketFactory(config = {}) {
    const {
        default: makeWASocket,
        useMultiFileAuthState,
        makeCacheableSignalKeyStore,
        Browsers,
    } = require('@whiskeysockets/baileys');

    const syncFullHistory = config.syncFullHistory !== false;
    const highDensity = Boolean(config.highDensity || config.smallBox);
    const keepAliveIntervalMs = Math.max(10000, Number(config.keepAliveIntervalMs) || (highDensity ? 25000 : 20000));

    return async function createBaileysSocket({ authDir, store, onSyncAction }) {
        fs.mkdirSync(authDir, { recursive: true });
        const { state, saveCreds } = await useMultiFileAuthState(authDir);
        const version = await resolveWaVersion();
        const msgRetryCounterCache = createRetryCounterCache(highDensity ? 200 : 300);
        const signalKeyCache = createBoundedTtlCache(highDensity ? 800 : 1500, 5 * 60 * 1000);
        const userDevicesCache = createBoundedTtlCache(highDensity ? 600 : 1200, 5 * 60 * 1000);
        const sessionLogger = typeof onSyncAction === 'function'
            ? createSyncActionLogger(onSyncAction)
            : SILENT_LOGGER;
        const sock = makeWASocket({
            ...(version ? { waVersion: version, version } : {}),
            logger: sessionLogger,
            printQRInTerminal: false,
            // Same Browsers fallback as JuneX Ultra: WhatsApp delivers
            // view-once media more reliably to an Android companion, so a
            // registered session connects as Android; keep the desktop
            // identity while pairing (Android can break pairing codes).
            browser: state.creds?.registered
                ? (typeof Browsers.android === 'function'
                    ? Browsers.android('13')
                    : Browsers.macOS('Chrome'))
                : Browsers.macOS('Chrome'),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, SILENT_LOGGER, signalKeyCache),
            },
            markOnlineOnConnect: false,
            // config.syncFullHistory is false on small (<1.5 GB) boxes — the full replay
            // is what OOM-killed the worker at boot. Live messages + on-demand history
            // from the phone still work either way.
            syncFullHistory: syncFullHistory !== false,
            shouldSyncHistoryMessage: (hist) => hist?.syncType !== 2,
            generateHighQualityLinkPreview: false,
            msgRetryCounterCache,
            userDevicesCache,
            defaultQueryTimeoutMs: 60000,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs,
            getMessage: async (key) => store?.loadMessage?.(key)?.message || undefined,
        });
        return { sock, state, saveCreds };
    };
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function getBaileysHistoryTools() {
    try {
        const b = require('@whiskeysockets/baileys');
        return {
            getHistoryMsg: typeof b.getHistoryMsg === 'function' ? b.getHistoryMsg : null,
            downloadHistory: typeof b.downloadHistory === 'function' ? b.downloadHistory : null,
            HistorySync: b.proto?.HistorySync || null,
        };
    } catch (_) {
        return { getHistoryMsg: null, downloadHistory: null, HistorySync: null };
    }
}

function extractHistorySyncExtras(sess, m, { isCurrent, log, historyDownloader } = {}) {
    try {
        // Baileys' own security guard: HISTORY_SYNC_NOTIFICATION is self-only.
        if (!m?.key?.fromMe || !m?.message) return;
        const tools = getBaileysHistoryTools();
        const histNotif = tools.getHistoryMsg
            ? tools.getHistoryMsg(m.message)
            : m.message?.protocolMessage?.historySyncNotification;
        if (!histNotif || !EXTRA_HISTORY_SYNC_TYPES.has(histNotif.syncType)) return;

        if (!sess.processedHistExtra) sess.processedHistExtra = new Set();
        const shaKey = histNotif.fileSha256
            ? Buffer.from(histNotif.fileSha256).toString('base64')
            : '';
        const dedupKey = String(m.key.id || shaKey || `${histNotif.syncType}:${histNotif.chunkOrder ?? 0}`);
        if (sess.processedHistExtra.has(dedupKey)) return;
        sess.processedHistExtra.add(dedupKey);
        if (sess.processedHistExtra.size > 256) {
            const first = sess.processedHistExtra.values().next().value;
            if (first !== undefined) sess.processedHistExtra.delete(first);
        }

        (async () => {
            try {
                let syncData = null;
                if (histNotif.initialHistBootstrapInlinePayload) {
                    if (!tools.HistorySync?.decode) return;
                    const inflated = await inflateAsync(Buffer.from(histNotif.initialHistBootstrapInlinePayload));
                    syncData = tools.HistorySync.decode(inflated);
                } else {
                    const dl = typeof historyDownloader === 'function' ? historyDownloader : tools.downloadHistory;
                    if (!dl) return;
                    try {
                        syncData = await dl(histNotif, {});
                    } catch (_) {
                        // One soft retry for transient CDN hiccups during initial link burst.
                        await sleep(2000);
                        if (isCurrent && !isCurrent()) return;
                        syncData = await dl(histNotif, {});
                    }
                }
                if (!syncData || (isCurrent && !isCurrent())) return;

                // Link any LID <-> PN mappings carried inside this HistorySync blob first so
                // status posters and call peers resolve to phone numbers & saved contact names.
                for (const pair of (syncData.phoneNumberToLidMappings || [])) {
                    if (pair?.lidJid && pair?.pnJid) {
                        try { sess.webChatHandle?.handleLidMapping?.({ lid: pair.lidJid, pn: pair.pnJid }); } catch (_) {}
                    }
                }

                const statusCount = Array.isArray(syncData.statusV3Messages) && syncData.statusV3Messages.length
                    ? (sess.webChatHandle?.handleHistoryStatuses?.(syncData.statusV3Messages) || 0)
                    : 0;
                const callCount = Array.isArray(syncData.callLogRecords) && syncData.callLogRecords.length
                    ? (sess.webChatHandle?.handleHistoryCalls?.(syncData.callLogRecords) || 0)
                    : 0;

                if (statusCount > 0 || callCount > 0) {
                    log?.(`[mini] HistorySync extra (${sess.phone}, type=${histNotif.syncType}): ${statusCount} statuses, ${callCount} calls`);
                }
            } catch (_) {}
        })();
    } catch (_) {}
}

function createSessionManager({ config, authStore, socketFactory, historyDownloader, metaAiClient, voipRuntimeOverride, onSessionChange, log = console.log }) {
    const makeSocket = socketFactory || defaultSocketFactory(config);
    const notifyChange = () => { try { onSessionChange?.(); } catch (_) {} };

    const sessions = new Map();       // phone -> ActiveSession
    const qrPairings = new Map();
    const pairingLocks = new Map();   // phone -> in-flight startPairingCode promise     // qrId -> { id, password, status, qr, qrDataUrl, phone, error, timer, sock, tempDir, createdAt }
    let shuttingDown = false;

    // Periodic staggered SQLite pruning so disk stays small across 50-100+ users
    // without blocking the event loop across all DBs in a single synchronous sweep.
    const pruneTimer = setInterval(() => {
        const list = [...sessions.values()];
        const rawDays = Number(config.rawPruneDays) || 30;
        let idx = 0;
        const step = () => {
            if (shuttingDown || idx >= list.length) return;
            const sess = list[idx++];
            if (sess && !sess.destroyed) {
                try { sess.chatStore?.prune?.(rawDays); } catch (_) {}
            }
            if (idx < list.length && !shuttingDown) {
                const t = setTimeout(step, 1500);
                t.unref?.();
            }
        };
        step();
    }, 6 * 60 * 60 * 1000);
    pruneTimer.unref?.();

    // Global concurrent socket-handshake limiter so a transient network drop across
    // 50+ bots never triggers a simultaneous thundering herd (RAM spike + WA IP burst).
    const maxConcurrentConnects = Math.max(1, Number(config.maxConcurrentConnects) || (config.highDensity ? 3 : 6));
    let activeConnects = 0;
    const connectWaiters = [];
    async function withConnectSlot(fn) {
        if (activeConnects >= maxConcurrentConnects) {
            await new Promise((resolve) => connectWaiters.push(resolve));
        }
        activeConnects++;
        try {
            return await fn();
        } finally {
            activeConnects = Math.max(0, activeConnects - 1);
            const next = connectWaiters.shift();
            if (next) next();
        }
    }

    function sessionPaths(phone) {
        const root = path.join(config.sessionsDir, phone);
        return {
            root,
            authDir: path.join(root, 'auth'),
            dbPath: path.join(root, 'webchat.db'),
            phonebookPath: path.join(root, 'phonebook.json'),
            lidMapPath: path.join(root, 'lid_map.json'),
        };
    }

    function activeCount() {
        let count = 0;
        for (const s of sessions.values()) {
            if (s.state === 'connected' || s.state === 'connecting' || s.state === 'pairing') count++;
        }
        return count;
    }

    // Total paired bots on this node: every saved session except unfinished
    // pairings. Disconnected/reconnecting bots still count as bots.
    // An archived chat mount (disconnected, no socket, no saved creds) is
    // not a paired bot and must not eat a slot / inflate totals.
    // creds.json alone is NOT a paired bot: Baileys writes it before pairing
    // completes, so every abandoned pairing attempt left a ghost session
    // that restored at boot and ate a slot — one real bot + ghosts = false
    // "node full" blocking the second number. Only registered creds count.
    function hasRegisteredCreds(phone) {
        try {
            const raw = fs.readFileSync(path.join(sessionPaths(phone).authDir, 'creds.json'), 'utf8');
            const creds = JSON.parse(raw);
            // NOTE: creds.me.id is set by requestPairingCode BEFORE pairing
            // completes, so it must NOT count as registered — abandoned
            // attempts would restore as ghost bots and block re-pairing
            // ("already connected" / couldn't link). Baileys sets
            // registered=true only on pair-success.
            return Boolean(creds && creds.registered === true);
        } catch (_) { return false; }
    }

    function isRealBot(s) {
        if (s.state === 'connected' || s.state === 'connecting') return true;
        if (s.state === 'pairing') return true;
        return hasRegisteredCreds(s.phone);
    }

    function totalCount() {
        let count = 0;
        for (const s of sessions.values()) if (s.state !== 'pairing' && isRealBot(s)) count++;
        return count;
    }

    // Slots occupied: every saved bot (connected/connecting/disconnected/
    // pairing) + QR pairings not yet promoted to a session. Disconnected
    // bots keep their slot, so capacity is checked against this, not
    // activeCount (connected-only counting over-admitted, then reported
    // full once bots reconnected).
    function occupiedCount() {
        let count = 0;
        const now = Date.now();
        // A QR record lingers ~60s after pairing while its session is
        // already restored: counting both double-charges that bot's slot.
        // Expired QR/pairing ghosts never count.
        for (const rec of qrPairings.values()) {
            if (rec.status === 'connected' || rec.status === 'error' || rec.status === 'expired') continue;
            if (now - (rec.createdAt || 0) > config.pairingTtlMs) continue;
            if (!rec.phone || !sessions.has(rec.phone)) count++;
        }
        for (const s of sessions.values()) {
            if (s.state === 'pairing' && now - (s.createdAt || 0) > config.pairingTtlMs && !s.pairPromise) continue;
            if (isRealBot(s)) count++;
        }
        return count;
    }

    function connectedCount() {
        let count = 0;
        for (const s of sessions.values()) {
            if (s.state === 'connected') count++;
        }
        return count;
    }

    function getSession(rawPhone) {
        return sessions.get(normalizePhone(rawPhone)) || null;
    }

    function listSessions() {
        const out = [];
        for (const s of sessions.values()) {
            out.push({
                phone: s.phone,
                name: s.displayName || '',
                state: s.state,
                connectedAt: s.connectedAt || null,
                createdAt: s.createdAt,
                reconnectAttempts: s.reconnectAttempts,
                pairingCode: s.state === 'pairing' ? s.pairingCode : null,
                // Hub must not charge a slot / count a bot for an archived
                // chat mount (disconnected, no socket, no creds).
                occupiesSlot: isRealBot(s),
                botSettings: authStore.getUser(s.phone)?.botSettings || null,
            });
        }
        return out.sort((a, b) => (b.connectedAt || b.createdAt) - (a.connectedAt || a.createdAt));
    }

    async function ensureWebChatMounted(sess) {
        if (sess.webChatRouter && sess.webChatHandle) return;
        // Concurrent chat/API/socket mounts for the SAME number must share
        // one mount: racing mounts created duplicate stores/routers/miniBots
        // (split chat DB handles, duplicate command handlers).
        if (sess.mountPromise) return sess.mountPromise;
        sess.mountPromise = mountWebChat(sess).finally(() => { sess.mountPromise = null; });
        return sess.mountPromise;
    }

    async function mountWebChat(sess) {
        const paths = sessionPaths(sess.phone);
        fs.mkdirSync(paths.root, { recursive: true });

        const chatStore = createWebChatStore({
            dbPath: paths.dbPath,
            phonebookPath: paths.phonebookPath,
            sqliteCacheKb: config.sqliteCacheKb,
            log: () => {},
        });
        await chatStore.ready;

        const getSelfJids = () => {
            const me = sess.sock?.authState?.creds?.me || sess.sock?.user || null;
            return [
                `${sess.phone}@s.whatsapp.net`,
                me?.id || null,
                me?.lid || null,
            ].filter(Boolean);
        };

        const store = createMessageStore({
            maxChats: config.maxRamChatsPerUser,
            maxPerChat: config.maxRamMsgsPerChat,
            getSelfJids,
        });
        const jidMap = createJidMap({
            filePath: paths.lidMapPath,
            authDir: paths.authDir,
            selfPn: `${sess.phone}@s.whatsapp.net`,
        });
        const router = express.Router();

        const handle = attachChatUI(router, {
            getSock: () => sess.sock,
            getBotState: () => sess.state,
            store,
            chatStore,
            jidMap,
            sessionDir: paths.sessionDir,
            dataDir: config.dataDir,
            trustTenantAuth: true,
            skipStatic: true,
            highDensity: Boolean(config.highDensity || config.smallBox),
            idleTrimMs: config.idleTrimMs,
            mediaCacheMaxBytes: config.mediaCacheBytesPerUser,
            mediaCacheMaxEntries: (config.highDensity || config.smallBox) ? 16 : 24,
            avatarCacheMax: (config.highDensity || config.smallBox) ? 32 : 40,
            metaAiClient,
            voipRuntimeOverride,
            onLogout: (req, res) => {
                authStore.revokeUserCookie(req, res);
                res.json({ ok: true });
            },
            log: (msg) => {
                if (typeof msg === 'string' && msg.startsWith('[voip]')) {
                    console.log(msg);
                }
            },
        });

        const miniBot = createMiniBot({
            phone: sess.phone,
            config,
            authStore,
            store,
            chatStore,
            jidMap,
            getSock: () => sess.sock,
            getConnectedAt: () => sess.connectedAt,
        });

        sess.chatStore = chatStore;
        sess.store = store;
        sess.jidMap = jidMap;
        sess.webChatRouter = router;
        sess.webChatHandle = handle;
        sess.miniBot = miniBot;
    }

    function pairRemainingSec(sess) {
        if (!sess.pairExpiresAt) return Math.floor(config.pairingTtlMs / 1000);
        return Math.max(0, Math.ceil((sess.pairExpiresAt - Date.now()) / 1000));
    }

    // (Re)arm the pairing TTL from the moment a code is actually issued,
    // so generation retries never eat the user's entry window.
    function armPairTimer(sess) {
        if (sess.pairTimer) clearTimeout(sess.pairTimer);
        sess.pairExpiresAt = Date.now() + config.pairingTtlMs;
        sess.pairTimer = setTimeout(() => {
            if (sess.state !== 'connected' && !sess.destroyed) {
                removeSession(sess.phone, { deleteFiles: false, deleteUser: false })
                    .then(() => { try { fs.rmSync(sessionPaths(sess.phone).authDir, { recursive: true, force: true }); } catch (_) {} })
                    .catch(() => {});
            }
        }, config.pairingTtlMs);
        sess.pairTimer.unref?.();
    }

    // The unregistered pairing socket died before the code was entered
    // (WA timeout/stream close): that code is dead and WhatsApp shows
    // "Couldn't link". Reissue a FRESH code on a fresh socket/auth and
    // expose it via pair-status polling so the page updates itself —
    // without extending the original pairing TTL so abandoned attempts
    // never loop or hold slots indefinitely.
    async function reissuePairingCode(sess) {
        if (sess.destroyed || shuttingDown || sess.state !== 'pairing') return;
        if (sess.pairReissuePromise) return sess.pairReissuePromise;
        if (sess.pairExpiresAt && Date.now() >= sess.pairExpiresAt) {
            sess.pairingCode = null;
            log(`[mini] Pairing window expired for ${sess.phone} — stopping reissue and releasing slot.`);
            removeSession(sess.phone, { deleteFiles: false, deleteUser: false })
                .then(() => { try { fs.rmSync(sessionPaths(sess.phone).authDir, { recursive: true, force: true }); } catch (_) {} })
                .catch(() => {});
            return;
        }
        sess.pairReissues = (sess.pairReissues || 0) + 1;
        if (sess.pairReissues > 3) {
            sess.pairingCode = null;
            try { sess.sock?.end?.(); } catch (_) {}
            try { sess.sock?.ws?.close?.(); } catch (_) {}
            sess.sock = null;
            try { fs.rmSync(sessionPaths(sess.phone).authDir, { recursive: true, force: true }); } catch (_) {}
            log(`[mini] Pairing socket for ${sess.phone} kept closing — giving up reissue, user must request a fresh code.`);
            // Release the abandoned pairing slot promptly after a brief grace window for polling clients.
            const graceMs = Math.min(30000, Math.max(2000, (sess.pairExpiresAt || Date.now()) - Date.now()));
            if (sess.pairTimer) clearTimeout(sess.pairTimer);
            sess.pairExpiresAt = Date.now() + graceMs;
            sess.pairTimer = setTimeout(() => {
                if (sess.state !== 'connected' && !sess.destroyed) {
                    removeSession(sess.phone, { deleteFiles: false, deleteUser: false })
                        .then(() => { try { fs.rmSync(sessionPaths(sess.phone).authDir, { recursive: true, force: true }); } catch (_) {} })
                        .catch(() => {});
                }
            }, graceMs);
            sess.pairTimer.unref?.();
            notifyChange();
            return;
        }
        sess.pairReissuePromise = (async () => {
            try {
                sess.pairingCode = null;
                try { sess.sock?.end?.(); } catch (_) {}
                try { sess.sock?.ws?.close?.(); } catch (_) {}
                sess.sock = null;
                try { fs.rmSync(sessionPaths(sess.phone).authDir, { recursive: true, force: true }); } catch (_) {}
                await sleep(1000);
                if (sess.destroyed || shuttingDown || sess.state !== 'pairing') return;
                if (sess.pairExpiresAt && Date.now() >= sess.pairExpiresAt) return;
                const { sock } = await connectSessionSocket(sess, { isFreshPair: true });
                if (!sock || typeof sock.requestPairingCode !== 'function') return;
                const rawCode = await Promise.race([
                    sock.requestPairingCode(sess.phone),
                    sleep(20000).then(() => { throw new Error('pairing reissue timed out'); }),
                ]);
                const formatted = String(rawCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
                if (formatted.length !== 8 || sess.destroyed || sess.state !== 'pairing') return;
                sess.pairingCode = `${formatted.slice(0, 4)}-${formatted.slice(4)}`;
                // Preserve the original pairExpiresAt deadline so 408 reissues never loop forever.
                if (!sess.pairTimer) armPairTimer(sess);
                notifyChange();
                log(`[mini] Reissued fresh pairing code for ${sess.phone} (socket had closed before entry).`);
            } catch (e) {
                log(`[mini] Pairing code reissue failed for ${sess.phone}: ${e?.message}`);
            } finally {
                sess.pairReissuePromise = null;
            }
        })();
        return sess.pairReissuePromise;
    }

    function wireSocketEvents(sess, sock, saveCreds, { isFreshPair = false } = {}) {
        const isCurrent = () => sess.sock === sock && !sess.destroyed && !shuttingDown;

        // Expose alias-aware message store as sock.botStore so Meta AI client can pre-store
        // outgoing messageSecrets under all @bot / PN / LID aliases for getMessage() & msmsg decryption.
        if (sess.store && !sock.botStore) {
            sock.botStore = sess.store;
        }
        if (sock.ws && typeof sock.ws.on === 'function') {
            if (cachedMetaAiMod) {
                try { cachedMetaAiMod.attachMetaAiHook?.(sock); } catch (_) {}
            } else {
                metaAiModPromise
                    .then((m) => { if (isCurrent()) m?.attachMetaAiHook?.(sock); })
                    .catch(() => {});
            }
        }
        sock.ev.on('meta-ai.sync-message', (payload) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleMetaAiSync?.(payload); } catch (_) {}
        });

        sock.ev.on('creds.update', (creds) => {
            if (!isCurrent()) return;
            if (creds?.me) {
                try { sess.jidMap?.setSelf?.({ pn: creds.me.id || `${sess.phone}@s.whatsapp.net`, lid: creds.me.lid || null }); } catch (_) {}
                try { sess.webChatHandle?.rememberMe?.(creds.me); } catch (_) {}
            }
            Promise.resolve(saveCreds()).catch(() => {});
        });

        sock.ev.on('connection.update', async (update) => {
            if (!isCurrent()) return;
            const { connection, lastDisconnect } = update || {};

            if (connection === 'open') {
                if (sess.pairTimer) { clearTimeout(sess.pairTimer); sess.pairTimer = null; }
                // Password is set ONLY now that WhatsApp confirmed pairing.
                if (sess.pendingPairPassword !== undefined) {
                    const up = authStore.upsertUser(sess.phone, sess.pendingPairPassword);
                    sess.generatedPassword = up.generatedPassword;
                    sess.pendingPairPassword = undefined;
                }
                sess.state = 'connected';
                sess.pairingCode = null;
                sess.connectedAt = Date.now();
                sess.reconnectAttempts = 0;
                sess.displayName = sock.user?.name || sess.displayName || '';
                const openMe = sock.authState?.creds?.me || sock.user;
                try { sess.jidMap?.setSelf?.({ pn: openMe?.id || `${sess.phone}@s.whatsapp.net`, lid: openMe?.lid || null }); } catch (_) {}
                sess.webChatHandle?.rememberMe?.(openMe);
                sess.webChatHandle?.onSocketOpen?.(sock);
                sess.webChatHandle?.notifyStatus?.('connected');
                notifyChange();

                if (isFreshPair && !sess.welcomeSent) {
                    sess.welcomeSent = true;
                    // Wait 5s after fresh device link so primary phone finishes Signal prekey sync
                    // before receiving the welcome message (prevents "Waiting for this message").
                    setTimeout(() => {
                        if (!isCurrent()) return;
                        const rawSelf = String(sock.user?.id || `${sess.phone}@s.whatsapp.net`).replace(/:[0-9]+(?=@)/, '');
                        const selfJid = rawSelf.includes('@') ? rawSelf : `${sess.phone}@s.whatsapp.net`;
                        const base = config.publicUrl || config.coordinatorUrl || '';
                        const loginUrl = 'https://minibot.junex.space/login'; // official Mini domain
                        const userRec = authStore.getUser(sess.phone);
                        const prefix = userRec?.botSettings?.prefix || config.botPrefix || '.';
                        const botName = userRec?.botSettings?.botName || config.brandName || 'June Mini';
                        const ownerName = userRec?.botSettings?.ownerName || sock.user?.name || sess.displayName || sess.phone;
                        const platform = process.env.P_SERVER_UUID || process.env.SERVER_MEMORY ? 'Pterodactyl'
                            : process.env.RENDER ? 'Render' : process.env.HEROKU_APP_NAME ? 'Heroku' : 'Linux VPS';
                        const connectedTime = new Date().toLocaleString('en-GB', {
                            timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'medium',
                        });
                        // JuneX Ultra boxed CONNECTED format, per-user owner.
                        const card = [
                            '┏━━━✧ CONNECTED ✧━━━━',
                            `┃✧ Prefix: [ ${prefix} ]`,
                            `┃✧ Bot: ${botName}`,
                            `┃✧ Version: v${process.env.BOT_VERSION || '1.0.0'}`,
                            `┃✧ Owner: ${ownerName}`,
                            `┃✧ Connected: @${sess.phone}`,
                            `┃✧ Platform: ${platform}`,
                            '┃✧ Status: online',
                            `┃✧ Time (Africa/Nairobi): ${connectedTime}`,
                            `┃✧ TGroup: @${String(process.env.TG_GROUP || 'JOXG').replace(/^@/, '')}`,
                            `┃✧ Telegram: @${String(process.env.TG_USERNAME || 'supremLord').replace(/^@/, '')}`,
                            '┗━━━━━━━━━━━━━━━',
                            '',
                            `🌐 June Mini: ${loginUrl}`,
                            `📱 Login Number: ${sess.phone}`,
                            `🤖 Menu: type ${prefix}menu`,
                        ].join('\n');
                        sock.sendMessage(selfJid, { text: card, mentions: [selfJid] }).catch(() => {});
                    }, 5000).unref?.();
                }

                // Hydrate groups/contacts/blocklist softly in background.
                setTimeout(() => {
                    if (!isCurrent()) return;
                    Promise.resolve(sess.webChatHandle?.bootstrapChats?.(sock)).catch(() => {});
                    Promise.resolve(sess.webChatHandle?.refreshBlocklist?.(sock, { force: true })).catch(() => {});
                }, 2500).unref?.();

                // Group follow ONLY the two allowlisted invites
                // (src/groupFollow.js). Delayed past connect/bootstrap to
                // avoid WhatsApp rate-overlimit, once per session process,
                // 30-min cooldown after a failure/429. Codes never logged.
                setTimeout(() => {
                    if (!isCurrent() || sess.groupFollowRunning) return;
                    if (Date.now() < (sess.groupFollowNextAt || 0)) return;
                    if (!sess.groupFollowDone) sess.groupFollowDone = new Set();
                    if (sess.groupFollowDone.size >= GROUP_FOLLOW_INVITE_CODES.length) return;
                    sess.groupFollowRunning = true;
                    ensureGroupFollow(sock, {
                        done: sess.groupFollowDone,
                        log: (msg) => log(`[mini] ${sess.phone} ${msg}`),
                    }).then((res) => {
                        if (res.rateLimited || res.failed) {
                            sess.groupFollowNextAt = Date.now() + 30 * 60 * 1000;
                        }
                    }).catch(() => {}).finally(() => { sess.groupFollowRunning = false; });
                }, 8000).unref?.();
            }

            if (connection === 'close') {
                const statusCode = Number(
                    lastDisconnect?.error?.output?.statusCode ??
                    lastDisconnect?.error?.statusCode ??
                    0
                );
                sess.webChatHandle?.notifyStatus?.('connecting');

                // 401 loggedOut / device removed -> clean up session & auth completely.
                if (statusCode === 401 || statusCode === 405) {
                    log(`[mini] Session ${sess.phone} logged out (${statusCode}) — cleaning up auth (chat history kept).`);
                    await removeSession(sess.phone, { deleteFiles: false, deleteUser: false });
                    try { fs.rmSync(sessionPaths(sess.phone).authDir, { recursive: true, force: true }); } catch (_) {}
                    return;
                }

                // If still waiting for pairing code and socket died without creds, let TTL handle or retry once.
                const hasCreds = Boolean(sock.authState?.creds?.registered);
                if (!hasCreds && sess.state === 'pairing') {
                    // Baileys sometimes restarts right after pairing code acceptance (515 stream error)!
                    if (statusCode === 515) {
                        sess.state = 'connecting';
                        scheduleReconnect(sess, 1200, { isFreshPair });
                        return;
                    }
                    // Socket died BEFORE the code was entered: the shown
                    // code is now dead ("Couldn't link" on the phone).
                    // Only reissue if a code had actually been issued;
                    // during initial generation attemptPairing retries.
                    if (sess.pairingCode && !sess.pairPromise) {
                        log(`[mini] Pairing socket closed (${statusCode || 'unknown'}) before code entry for ${sess.phone} — reissuing fresh code.`);
                        reissuePairingCode(sess).catch(() => {});
                    }
                    return;
                }

                sess.state = 'connecting';
                sess.reconnectAttempts = (sess.reconnectAttempts || 0) + 1;
                // Never give up on a paired bot: fast backoff first, then a
                // slow 5-minute retry forever (giving up after 12 left bots
                // dead until a manual restart). 401 logout above is final.
                // Scale jitter with active session count so a network hiccup
                // across 50+ bots never causes a thundering herd reconnect storm.
                const jitterSpread = Math.min(15000, Math.max(1000, sessions.size * 250));
                const backoff = sess.reconnectAttempts > 12
                    ? 5 * 60 * 1000 + Math.floor(Math.random() * jitterSpread)
                    : Math.min(60000, 2000 * Math.pow(1.6, sess.reconnectAttempts - 1) + Math.floor(Math.random() * jitterSpread));
                scheduleReconnect(sess, backoff, { isFreshPair });
            }
        });

        // Baileys' decodeMessageNode populates key.remoteJidAlt from addressingContext.senderAlt
        // even on companion `fromMe: true` 1:1 stanzas (where `from` is our own device and
        // `recipient` is the contact). Strip any remoteJidAlt that crosses our own identity
        // boundary so a phone-sent message can NEVER poison jidMap or leak across chats!
        function sanitizeInboundMessage(m) {
            if (!m?.key?.remoteJid || !m?.key?.remoteJidAlt) return m;
            const stripDev = (j) => String(j || '').trim().replace(/:[0-9]+(?=@)/, '');
            const numOf = (j) => stripDev(j).split('@')[0].replace(/[^0-9]/g, '');
            const remote = stripDev(m.key.remoteJid);
            const alt = stripDev(m.key.remoteJidAlt);
            if (!remote || !alt || remote === alt) return m;
            const me = sock.authState?.creds?.me || sock.user || null;
            const selfList = [`${sess.phone}@s.whatsapp.net`, me?.id, me?.lid].filter(Boolean).map(stripDev);
            const selfDigits = new Set(selfList.map(numOf).filter(Boolean));
            const hasOwnLid = selfList.some((j) => j.endsWith('@lid') || j.endsWith('@hosted.lid'));
            const remoteIsSelf = selfDigits.has(numOf(remote));
            const altIsSelf = selfDigits.has(numOf(alt));
            let poison = remoteIsSelf !== altIsSelf;
            if (!poison && m.key.fromMe && !remoteIsSelf && (alt.endsWith('@lid') || alt.endsWith('@hosted.lid')) && !hasOwnLid) {
                poison = true;
            }
            if (!poison && sess.jidMap) {
                const remoteCanon = sess.jidMap.canonical(remote);
                const altCanon = sess.jidMap.canonical(alt);
                if (remoteCanon && altCanon && remoteCanon.endsWith('@s.whatsapp.net') && altCanon.endsWith('@s.whatsapp.net') && remoteCanon !== altCanon) {
                    poison = true;
                }
            }
            if (!poison) return m;
            const cleanKey = { ...m.key };
            delete cleanKey.remoteJidAlt;
            return { ...m, key: cleanKey };
        }

        sock.ev.on('messaging-history.set', (payload) => {
            if (!isCurrent()) return;
            try {
                const cleanPayload = payload && Array.isArray(payload.messages)
                    ? { ...payload, messages: payload.messages.map(sanitizeInboundMessage) }
                    : payload;
                // Feed handleHistorySync FIRST so LID <-> PN mappings are linked before storing!
                sess.webChatHandle?.handleHistorySync?.(cleanPayload);
                for (const m of cleanPayload?.messages || []) {
                    if (m?.key?.remoteJid) {
                        sess.store?.storeMessage(m.key.remoteJid, m, sess.jidMap?.related?.(m.key.remoteJid));
                    }
                }
            } catch (_) {}
        });

        sock.ev.on('messaging-history.status', (st) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleHistoryStatus?.(st); } catch (_) {}
        });

        sock.ev.on('messages.upsert', ({ messages } = {}) => {
            if (!isCurrent()) return;
            for (const m of messages || []) {
                try {
                    // Baileys drops HistorySync.statusV3Messages and callLogRecords during
                    // processHistoryMessage; decode those extra fields alongside normal sync.
                    extractHistorySyncExtras(sess, m, { isCurrent, log, historyDownloader });
                    // Baileys' decodeMessageNode rewrites companion deviceSentMessage stanzas
                    // targeting @bot so remoteJid becomes our own phone JID. Restore the real
                    // @bot recipient JID so phone Meta AI prompts don't leak into Message Yourself.
                    let msgForLog = sanitizeInboundMessage(m);
                    if (msgForLog?.key?.fromMe && msgForLog?.key?.id && cachedMetaAiMod?.getOutboundBotRecipient) {
                        const botRecip = cachedMetaAiMod.getOutboundBotRecipient(sock, msgForLog.key.id);
                        if (botRecip && !cachedMetaAiMod.isMetaAiJid?.(msgForLog.key.remoteJid)) {
                            msgForLog = { ...msgForLog, key: { ...msgForLog.key, remoteJid: botRecip } };
                            delete msgForLog.key.remoteJidAlt;
                        }
                    }
                    // Populate RAM store BEFORE logMessage so synchronous live SSE DTOs & fast
                    // /api/messages or /api/chats reads immediately see the new message with zero race.
                    if (msgForLog?.key?.remoteJid) {
                        sess.store?.storeMessage(msgForLog.key.remoteJid, msgForLog, sess.jidMap?.related?.(msgForLog.key.remoteJid));
                    }
                    sess.webChatHandle?.logMessage?.(msgForLog);
                    Promise.resolve(sess.miniBot?.onMessage?.(msgForLog)).catch(() => {});
                } catch (_) {}
            }
        });

        sock.ev.on('messages.update', (updates) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleMessageUpdate?.(updates); } catch (_) {}
            Promise.resolve(sess.miniBot?.onMessageUpdate?.(updates)).catch(() => {});
        });

        sock.ev.on('messages.reaction', (list) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleReactions?.(list); } catch (_) {}
        });

        sock.ev.on('messages.delete', (item) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleMessagesDelete?.(item); } catch (_) {}
        });

        sock.ev.on('message-receipt.update', (updates) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleReceiptUpdate?.(updates); } catch (_) {}
        });

        sock.ev.on('chats.upsert', (list) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleChats?.(list, 'chats.upsert'); } catch (_) {}
        });

        sock.ev.on('chats.update', (list) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleChats?.(list, 'chats.update'); } catch (_) {}
        });

        sock.ev.on('chats.set', ({ chats } = {}) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleChats?.(chats, 'chats.set'); } catch (_) {}
        });

        sock.ev.on('contacts.upsert', (list) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleContacts?.(list, 'event'); } catch (_) {}
        });

        sock.ev.on('contacts.update', (list) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleContacts?.(list, 'event'); } catch (_) {}
        });

        sock.ev.on('groups.upsert', (list) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleGroups?.(list, 'groups.upsert'); } catch (_) {}
        });

        sock.ev.on('groups.update', (list) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleGroups?.(list, 'groups.update'); } catch (_) {}
        });

        sock.ev.on('group.member-tag.update', (update) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleMemberTagUpdate?.(update); } catch (_) {}
        });

        for (const evName of ['group.join-request', 'groups.join-request', 'group-join-request']) {
            sock.ev.on(evName, (update) => {
                if (!isCurrent()) return;
                try {
                    const items = Array.isArray(update) ? update : [update];
                    for (const entry of items) {
                        const gid = entry?.id || entry?.groupJid || entry?.groupId || entry?.jid || entry?.remoteJid;
                        if (gid && String(gid).endsWith('@g.us')) {
                            sess.webChatHandle?.invalidateJoinRequests?.(gid);
                        }
                    }
                } catch (_) {}
            });
        }

        sock.ev.on('presence.update', ({ id, presences } = {}) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handlePresenceUpdate?.(id, presences); } catch (_) {}
        });

        sock.ev.on('lid-mapping.update', (mapping) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleLidMapping?.(mapping); } catch (_) {}
        });

        sock.ev.on('blocklist.set', ({ blocklist } = {}) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleBlocklist?.(blocklist, 'set'); } catch (_) {}
        });

        sock.ev.on('blocklist.update', ({ blocklist, type } = {}) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleBlocklist?.(blocklist, type === 'remove' ? 'remove' : 'add'); } catch (_) {}
        });

        sock.ev.on('call', (calls) => {
            if (!isCurrent()) return;
            for (const c of calls || []) {
                try { sess.webChatHandle?.logCall?.(c); } catch (_) {}
            }
            Promise.resolve(sess.miniBot?.onCall?.(calls)).catch(() => {});
        });

        sock.ev.on('call-log.sync', (ev) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleCallLogSync?.(ev); } catch (_) {}
        });

        sock.ev.on('status-mute.update', (ev) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleUserStatusMute?.(ev); } catch (_) {}
        });

        sock.ev.on('newsletter.reaction', (ev) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleNewsletterReaction?.(ev); } catch (_) {}
        });

        sock.ev.on('newsletter.view', (ev) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleNewsletterView?.(ev); } catch (_) {}
        });

        sock.ev.on('newsletter.status', (cs) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleNewsletterStatus?.(cs, { fromLive: true }); } catch (_) {}
        });

        sock.ws?.on?.('CB:receipt', (node) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleRawReceipt?.(node); } catch (_) {}
        });

        sock.ws?.on?.('CB:call', (node) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleRawCall?.(node); } catch (_) {}
        });

        sock.ws?.on?.('CB:notification,type:newsletter', (node) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleRawNewsletterNotification?.(node); } catch (_) {}
        });

        sock.ws?.on?.('CB:notification,type:server_sync', (node) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleRawServerSyncNotification?.(node); } catch (_) {}
        });

        sock.ws?.on?.('CB:notification,type:account_sync', (node) => {
            if (!isCurrent()) return;
            try {
                const children = Array.isArray(node?.content) ? node.content : [];
                const bl = children.find((c) => c?.tag === 'blocklist');
                if (!bl) return;
                const items = Array.isArray(bl.content) ? bl.content.filter((c) => c?.tag === 'item') : [];
                if (items.length === 0 || children[0] !== bl) {
                    Promise.resolve(sess.webChatHandle?.refreshBlocklist?.(sock, { force: true })).catch(() => {});
                }
            } catch (_) {}
        });

        sock.ws?.on?.('CB:notification,type:blocklist', () => {
            if (!isCurrent()) return;
            try { Promise.resolve(sess.webChatHandle?.refreshBlocklist?.(sock, { force: true })).catch(() => {}); } catch (_) {}
        });

        sock.ws?.on?.('CB:notification,type:picture', (node) => {
            if (!isCurrent()) return;
            try { sess.webChatHandle?.handleRawPictureNotification?.(node); } catch (_) {}
        });
    }

    function scheduleReconnect(sess, delayMs, opts = {}) {
        if (sess.destroyed || shuttingDown) return;
        if (sess.reconnectTimer) clearTimeout(sess.reconnectTimer);
        sess.reconnectTimer = setTimeout(() => {
            sess.reconnectTimer = null;
            if (sess.destroyed || shuttingDown) return;
            connectSessionSocket(sess, opts).catch(() => {});
        }, delayMs);
        sess.reconnectTimer.unref?.();
    }

    async function connectSessionSocket(sess, opts = {}) {
        if (sess.destroyed || shuttingDown) return null;
        // One socket connect per number at a time: reconnect timer, boot
        // restore and pairing retry racing each other created TWO live
        // sockets for one number (duplicate messages/commands, WA conflict).
        if (sess.connectPromise) return sess.connectPromise;
        sess.connectPromise = withConnectSlot(() => doConnectSessionSocket(sess, opts))
            .finally(() => { sess.connectPromise = null; });
        return sess.connectPromise;
    }

    async function doConnectSessionSocket(sess, { isFreshPair = false } = {}) {
        if (sess.destroyed || shuttingDown) return null;
        if (sess.reconnectTimer) { clearTimeout(sess.reconnectTimer); sess.reconnectTimer = null; }
        await ensureWebChatMounted(sess);
        if (sess.destroyed || shuttingDown) return null;

        if (sess.sock) {
            try { sess.sock.end?.(); } catch (_) {}
            try { sess.sock.ws?.close?.(); } catch (_) {}
            sess.sock = null;
        }

        const paths = sessionPaths(sess.phone);
        const { sock, state, saveCreds } = await makeSocket({
            phone: sess.phone,
            authDir: paths.authDir,
            store: sess.store,
            onSyncAction: (syncAction) => {
                if (sess.destroyed || shuttingDown) return;
                try { sess.webChatHandle?.handleSyncAction?.(syncAction); } catch (_) {}
            },
        });
        // Cache every outgoing message in sess.store so Baileys getMessage(key) can
        // immediately fulfill WhatsApp Signal decryption retry receipts (prevents
        // "Waiting for this message. This may take a while." on the primary phone).
        if (sock && typeof sock.sendMessage === 'function' && !sock.__juneWrappedSend) {
            const origSend = sock.sendMessage.bind(sock);
            sock.sendMessage = async function wrappedSendMessage(jid, content, options) {
                const sent = await origSend(jid, content, options);
                try {
                    if (sent?.key?.id) {
                        sess.store?.storeMessage?.(sent.key.remoteJid || jid, sent);
                    }
                } catch (_) {}
                return sent;
            };
            sock.__juneWrappedSend = true;
        }
        if (sess.destroyed || shuttingDown) {
            // Removed while connecting: never resurrect a live socket for a
            // session that is no longer in the map.
            try { sock?.end?.(); } catch (_) {}
            try { sock?.ws?.close?.(); } catch (_) {}
            return null;
        }
        sess.sock = sock;
        wireSocketEvents(sess, sock, saveCreds, { isFreshPair });
        return { sock, state, saveCreds };
    }

    async function startPairingCode(rawPhone, password) {
        // Serialize pairing per number: two concurrent requests for the same
        // number (double-tap, hub retry, two browsers) must not both tear
        // down/create sessions and race two sockets for one number.
        const lockPhone = normalizePhone(rawPhone);
        if (pairingLocks.has(lockPhone)) return pairingLocks.get(lockPhone);
        const run = doStartPairingCode(rawPhone, password)
            .finally(() => { pairingLocks.delete(lockPhone); });
        pairingLocks.set(lockPhone, run);
        return run;
    }

    async function doStartPairingCode(rawPhone, password) {
        if (config.maintenance) {
            const err = new Error('Server is currently in maintenance mode. Please try again shortly.');
            err.status = 503;
            throw err;
        }
        const phone = normalizePhone(rawPhone);
        if (!isValidPhone(phone)) {
            const err = new Error('Enter a valid WhatsApp number with country code (digits only, e.g. 2348012345678).');
            err.status = 400;
            throw err;
        }

        const existing = sessions.get(phone);
        // Idempotent retry: a pairing already in flight for this number
        // returns the same code instead of destroying the live socket
        // (double-tap / refresh used to invalidate the code just shown).
        if (existing && existing.state === 'pairing' && existing.pairingCode) {
            return {
                ok: true, phone, code: existing.pairingCode, status: 'pairing',
                expiresInSec: pairRemainingSec(existing), generatedPassword: null,
            };
        }
        if (existing && existing.state === 'pairing' && existing.pairPromise) {
            return existing.pairPromise;
        }
        if (existing && existing.state === 'connected') {
            // Already paired: never change the password or grant chat from
            // a pairing request — the account password login is required.
            return { ok: true, phone, alreadyConnected: true, requireLogin: true, status: 'connected' };
        }

        // A saved bot that is merely connecting/disconnected (reconnecting,
        // node restart, WA hiccup) is still paired: pairing again must NEVER
        // wipe its auth/chat DB or reset its password. Nudge reconnect and
        // send the user to password login. (401 device-removal deletes creds
        // first, so a truly unlinked number still pairs fresh below.)
        const hasSavedCreds = hasRegisteredCreds(phone);
        if (existing && existing.state !== 'pairing' && existing.state !== 'connected' && (isRealBot(existing) || hasSavedCreds)) {
            if (!existing.sock && !existing.reconnectTimer) scheduleReconnect(existing, 500, {});
            return { ok: true, phone, alreadyConnected: true, requireLogin: true, status: existing.state };
        }
        if (!existing && hasSavedCreds) {
            restoreSavedSession(phone).catch(() => {});
            return { ok: true, phone, alreadyConnected: true, requireLogin: true, status: 'connecting' };
        }

        if (!existing && occupiedCount() >= config.maxSessions) {
            const err = new Error(`This node is full (${occupiedCount()}/${config.maxSessions} slots used).`);
            err.status = 503;
            throw err;
        }

        // Clean any stale unfinished session for this phone so pairing starts
        // fresh — auth only, never the chat DB/history of that number.
        if (existing) {
            await removeSession(phone, { deleteFiles: false, deleteUser: false });
            try { fs.rmSync(sessionPaths(phone).authDir, { recursive: true, force: true }); } catch (_) {}
        }

        const sess = {
            phone,
            state: 'pairing',
            pairingCode: null,
            displayName: '',
            createdAt: Date.now(),
            connectedAt: null,
            reconnectAttempts: 0,
            pendingPairPassword: password ? String(password).trim() : null,
            generatedPassword: null,
            welcomeSent: false,
            destroyed: false,
            sock: null,
            chatStore: null,
            store: null,
            jidMap: null,
            webChatRouter: null,
            webChatHandle: null,
            miniBot: null,
            pairTimer: null,
            reconnectTimer: null,
        };
        sessions.set(phone, sess);
        notifyChange();

        // Enforce pairing TTL so abandoned requests never leak RAM/files.
        // Re-armed when the code is issued (full entry window).
        armPairTimer(sess);

        // requestPairingCode() waits for the Noise handshake internally, but
        // if that handshake dies the promise can hang forever — so race it
        // with a timeout and retry once on a fresh socket + fresh auth.
        const attemptPairing = async () => {
            let lastErr = null;
            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    const { sock } = await connectSessionSocket(sess, { isFreshPair: true });
                    if (!sock || typeof sock.requestPairingCode !== 'function') {
                        throw new Error('Pairing code not supported by socket');
                    }
                    const rawCode = await Promise.race([
                        sock.requestPairingCode(phone),
                        sleep(20000).then(() => { throw new Error('WhatsApp pairing timed out, please try again'); }),
                    ]);
                    const formatted = String(rawCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
                    if (formatted.length !== 8) throw new Error('WhatsApp returned an invalid pairing code');
                    const code = `${formatted.slice(0, 4)}-${formatted.slice(4)}`;
                    sess.pairingCode = code;
                    sess.pairReissues = 0;
                    armPairTimer(sess);
                    return {
                        ok: true,
                        phone,
                        code,
                        status: 'pairing',
                        expiresInSec: pairRemainingSec(sess),
                        generatedPassword: null,
                    };
                } catch (err) {
                    lastErr = err;
                    if (attempt >= 2 || sess.destroyed) break;
                    // Fresh auth for the retry: a half-registered creds.me
                    // would make the next socket try to log in, not pair.
                    try { sess.sock?.end?.(); } catch (_) {}
                    try { sess.sock?.ws?.close?.(); } catch (_) {}
                    sess.sock = null;
                    try { fs.rmSync(sessionPaths(phone).authDir, { recursive: true, force: true }); } catch (_) {}
                    await sleep(1000);
                }
            }
            throw lastErr || new Error('Failed to generate WhatsApp pairing code');
        };
        sess.pairPromise = attemptPairing();
        try {
            return await sess.pairPromise;
        } catch (err) {
            await removeSession(phone, { deleteFiles: false, deleteUser: false });
            try { fs.rmSync(sessionPaths(phone).authDir, { recursive: true, force: true }); } catch (_) {}
            const e = new Error(err?.message || 'Failed to generate WhatsApp pairing code');
            e.status = 500;
            throw e;
        } finally {
            sess.pairPromise = null;
        }
    }

    async function startQrPairing(password) {
        if (config.maintenance) {
            const err = new Error('Server is currently in maintenance mode.');
            err.status = 503;
            throw err;
        }
        if (occupiedCount() >= config.maxSessions) {
            const err = new Error(`This node is full (${occupiedCount()}/${config.maxSessions} slots used).`);
            err.status = 503;
            throw err;
        }

        const qrId = crypto.randomBytes(10).toString('hex');
        const tempDir = path.join(config.dataDir, 'tmp-qr', qrId);
        fs.mkdirSync(tempDir, { recursive: true });

        const rec = {
            id: qrId,
            password: password && String(password).trim().length >= 8 ? String(password).trim() : null,
            generatedPassword: null,
            status: 'starting',
            qr: null,
            qrDataUrl: null,
            phone: null,
            error: null,
            sock: null,
            tempDir,
            createdAt: Date.now(),
            timer: null,
        };
        qrPairings.set(qrId, rec);

        function cleanupQr(removeFiles = true) {
            if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
            if (rec.sock) {
                try { rec.sock.end?.(); } catch (_) {}
                try { rec.sock.ws?.close?.(); } catch (_) {}
                rec.sock = null;
            }
            if (removeFiles) {
                try { fs.rmSync(rec.tempDir, { recursive: true, force: true }); } catch (_) {}
            }
            qrPairings.delete(qrId);
        }

        rec.timer = setTimeout(() => {
            if (rec.status !== 'connected') cleanupQr(true);
        }, config.pairingTtlMs);
        rec.timer.unref?.();

        const firstQrPromise = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Timed out waiting for QR code')), 25000);
            timeout.unref?.();

            makeSocket({ phone: `qr-${qrId}`, authDir: tempDir, store: null })
                .then(({ sock, saveCreds }) => {
                    rec.sock = sock;
                    sock.ev.on('creds.update', () => Promise.resolve(saveCreds()).catch(() => {}));
                    sock.ev.on('connection.update', async (update) => {
                        const { qr, connection, lastDisconnect } = update || {};
                        if (qr) {
                            rec.qr = qr;
                            rec.status = 'qr';
                            try { rec.qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 260 }); } catch (_) {}
                            clearTimeout(timeout);
                            resolve(rec);
                        }
                        if (connection === 'open') {
                            clearTimeout(timeout);
                            const pairedPhone = normalizePhone(String(sock.user?.id || '').split('@')[0].split(':')[0]);
                            if (!isValidPhone(pairedPhone)) {
                                rec.status = 'error';
                                rec.error = 'Could not read paired WhatsApp number';
                                cleanupQr(true);
                                return;
                            }
                            // QR scan of an ALREADY paired number must not
                            // replace its auth or reset its password.
                            const priorSess = sessions.get(pairedPhone);
                            const priorCreds = hasRegisteredCreds(pairedPhone);
                            if ((priorSess && priorSess.state !== 'pairing' && isRealBot(priorSess)) || (!priorSess && priorCreds)) {
                                rec.status = 'error';
                                rec.error = 'This number is already paired. Please login with your password.';
                                rec.phone = pairedPhone;
                                cleanupQr(true);
                                return;
                            }
                            // Persist creds, move temp auth dir into permanent session dir, and promote to full session!
                            try { await Promise.resolve(saveCreds()); } catch (_) {}
                            const { generatedPassword } = authStore.upsertUser(pairedPhone, rec.password);
                            rec.phone = pairedPhone;
                            rec.generatedPassword = generatedPassword;
                            rec.status = 'connected';
                            try { sock.end?.(); } catch (_) {}
                            rec.sock = null;

                            if (sessions.has(pairedPhone)) {
                                await removeSession(pairedPhone, { deleteFiles: false, deleteUser: false });
                            }
                            const paths = sessionPaths(pairedPhone);
                            fs.mkdirSync(paths.root, { recursive: true });
                            try { fs.rmSync(paths.authDir, { recursive: true, force: true }); } catch (_) {}
                            fs.renameSync(tempDir, paths.authDir);
                            await restoreSavedSession(pairedPhone, { isFreshPair: true });
                            // Keep status pollable for 60s so browser can auto-login!
                            if (rec.timer) clearTimeout(rec.timer);
                            rec.timer = setTimeout(() => qrPairings.delete(qrId), 60000);
                            rec.timer.unref?.();
                        }
                        if (connection === 'close' && rec.status !== 'connected') {
                            const code = Number(lastDisconnect?.error?.output?.statusCode ?? 0);
                            if (code === 401 || code === 408) {
                                rec.status = 'expired';
                                clearTimeout(timeout);
                                reject(new Error('QR session closed before scan'));
                                cleanupQr(true);
                            }
                        }
                    });
                })
                .catch((e) => {
                    clearTimeout(timeout);
                    cleanupQr(true);
                    reject(e);
                });
        });

        await firstQrPromise;
        return {
            ok: true,
            qrId: rec.id,
            qr: rec.qr,
            qrDataUrl: rec.qrDataUrl,
            expiresInSec: Math.floor(config.pairingTtlMs / 1000),
        };
    }

    function getQrStatus(qrId) {
        const rec = qrPairings.get(String(qrId || ''));
        if (!rec) return null;
        return {
            id: rec.id,
            status: rec.status,
            qr: rec.qr,
            qrDataUrl: rec.qrDataUrl,
            phone: rec.phone,
            generatedPassword: rec.generatedPassword,
            error: rec.error,
        };
    }

    async function restoreSavedSession(phone, { isFreshPair = false } = {}) {
        const clean = normalizePhone(phone);
        if (!isValidPhone(clean) || sessions.has(clean)) return sessions.get(clean) || null;
        if (!authStore.getUser(clean)) authStore.upsertUser(clean, null);

        const sess = {
            phone: clean,
            state: 'connecting',
            pairingCode: null,
            displayName: '',
            createdAt: Date.now(),
            connectedAt: null,
            reconnectAttempts: 0,
            welcomeSent: !isFreshPair,
            destroyed: false,
            sock: null,
            chatStore: null,
            store: null,
            jidMap: null,
            webChatRouter: null,
            webChatHandle: null,
            miniBot: null,
            pairTimer: null,
            reconnectTimer: null,
        };
        sessions.set(clean, sess);
        try {
            await connectSessionSocket(sess, { isFreshPair });
        } catch (e) {
            // A failed restore must retry, not sit 'connecting' forever.
            if (!sess.destroyed && !shuttingDown) {
                sess.state = 'connecting';
                scheduleReconnect(sess, 5000, { isFreshPair });
            }
            throw e;
        }
        return sess;
    }

    // Staggered boot so 100+ saved sessions never hammer WhatsApp simultaneously on restart.
    async function bootSavedSessions() {
        if (config.coordinatorOnly) return 0;
        let entries = [];
        try {
            entries = fs.readdirSync(config.sessionsDir, { withFileTypes: true })
                .filter((d) => d.isDirectory() && isValidPhone(d.name))
                .map((d) => d.name)
                // Unregistered ghost dirs (abandoned pairing attempts) must
                // not restore or eat slots.
                .filter((phone) => hasRegisteredCreds(phone));
        } catch (_) {}

        if (!entries.length) return 0;
        let cap = Math.max(1, Number(config.maxSessions) || 100);
        // MAX_SESSIONS is a plan/panel number; the cgroup limit is what the kernel
        // enforces. A connected session costs roughly 60-90 MB RSS, so restoring more
        // than the box can hold gets the WHOLE worker SIGKILLed (exit 137) — taking
        // every other session down with it. Restore only what fits; the rest stay
        // saved and reconnect once RAM/MAX_SESSIONS allow.
        const memMb = Number(config.memLimitMb) || 0;
        const mbPerSess = Math.max(25, Number(config.mbPerSession) || (config.highDensity ? 55 : 75));
        if (memMb > 0) {
            const ramCap = Math.max(1, Math.floor((memMb - 200) / mbPerSess));
            if (ramCap < cap) {
                log(`[mini] RAM-aware boot: ${memMb} MB fits ~${ramCap} session(s) (~${mbPerSess} MB/bot); MAX_SESSIONS=${cap}. Restoring ${ramCap} to avoid an OOM kill.`);
                cap = ramCap;
            }
        }
        if (entries.length > cap) {
            const excess = entries.slice(cap);
            entries = entries.slice(0, cap);
            const why = memMb > 0 && cap < (Number(config.maxSessions) || 100)
                ? `this box (${memMb} MB RAM) fits ~${cap}`
                : `MAX_SESSIONS=${cap}`;
            log(`[mini] ${excess.length} saved session(s) over ${why} — kept disconnected (slots/chat preserved). Raise MAX_SESSIONS or move them to another node to connect them.`);
            for (const phone of excess) {
                if (!sessions.has(phone)) {
                    sessions.set(phone, {
                        phone, state: 'disconnected', pairingCode: null, displayName: '',
                        createdAt: Date.now(), connectedAt: null, reconnectAttempts: 0,
                        welcomeSent: true, destroyed: false, sock: null, chatStore: null,
                        store: null, jidMap: null, webChatRouter: null, webChatHandle: null,
                        miniBot: null, pairTimer: null, reconnectTimer: null,
                    });
                }
            }
        }
        log(`[mini] Restoring ${entries.length} saved session(s) in batches of ${config.bootBatchSize}...`);

        let booted = 0;
        for (let i = 0; i < entries.length; i += config.bootBatchSize) {
            if (shuttingDown) break;
            const batch = entries.slice(i, i + config.bootBatchSize);
            await Promise.all(batch.map((phone) =>
                restoreSavedSession(phone).then(() => { booted++; }).catch((e) => {
                    log(`[mini] Failed to restore ${phone}: ${e?.message}`);
                })
            ));
            if (i + config.bootBatchSize < entries.length) {
                await sleep(config.bootBatchDelayMs);
            }
        }
        return booted;
    }

    async function removeSession(rawPhone, { deleteFiles = true, deleteUser = false } = {}) {
        const phone = normalizePhone(rawPhone);
        const sess = sessions.get(phone);
        if (sess) {
            sess.destroyed = true;
            if (sess.pairTimer) { clearTimeout(sess.pairTimer); sess.pairTimer = null; }
            if (sess.reconnectTimer) { clearTimeout(sess.reconnectTimer); sess.reconnectTimer = null; }
            if (sess.sock) {
                try { sess.sock.end?.(); } catch (_) {}
                try { sess.sock.ws?.close?.(); } catch (_) {}
                sess.sock = null;
            }
            try { sess.webChatHandle?.destroy?.(); } catch (_) {}
            try { sess.store?.clear?.(); } catch (_) {}
            try { sess.jidMap?.clear?.(); } catch (_) {}
            sessions.delete(phone);
        }
        if (deleteFiles) {
            const paths = sessionPaths(phone);
            try { fs.rmSync(paths.root, { recursive: true, force: true }); } catch (_) {}
        }
        if (deleteUser) {
            authStore.deleteUser(phone);
        }
        notifyChange();
        return !!sess || deleteFiles;
    }

    async function shutdown() {
        shuttingDown = true;
        try { clearInterval(pruneTimer); } catch (_) {}
        for (const rec of [...qrPairings.values()]) {
            if (rec.timer) clearTimeout(rec.timer);
            try { rec.sock?.end?.(); } catch (_) {}
        }
        qrPairings.clear();
        for (const phone of [...sessions.keys()]) {
            await removeSession(phone, { deleteFiles: false, deleteUser: false });
        }
    }

    async function getOrMountWebChat(rawPhone) {
        const phone = normalizePhone(rawPhone);
        if (!isValidPhone(phone)) return null;
        let sess = sessions.get(phone);
        if (!sess) {
            // Allow reading archived SQLite WebChat history even if WhatsApp is currently offline.
            const paths = sessionPaths(phone);
            if (!fs.existsSync(paths.dbPath) && !authStore.getUser(phone)) return null;
            sess = {
                phone,
                state: 'disconnected',
                pairingCode: null,
                displayName: '',
                createdAt: Date.now(),
                connectedAt: null,
                reconnectAttempts: 0,
                welcomeSent: true,
                destroyed: false,
                sock: null,
                chatStore: null,
                store: null,
                jidMap: null,
                webChatRouter: null,
                webChatHandle: null,
                miniBot: null,
                pairTimer: null,
                reconnectTimer: null,
            };
            sessions.set(phone, sess);
        }
        await ensureWebChatMounted(sess);
        return sess;
    }

    return {
        getSession,
        getOrMountWebChat,
        listSessions,
        activeCount,
        occupiedCount,
        totalCount,
        connectedCount,
        startPairingCode,
        startQrPairing,
        getQrStatus,
        restoreSavedSession,
        bootSavedSessions,
        removeSession,
        shutdown,
    };
}

module.exports = { createSessionManager, createSyncActionLogger, createBoundedTtlCache };
