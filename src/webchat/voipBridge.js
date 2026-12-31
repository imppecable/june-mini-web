'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pathToFileURL } = require('url');
const { createRequire } = require('module');

// Binary WebSocket frame tags (first byte of every binary /ws/call message).
const VOIP_TAG = Object.freeze({
    remoteAudio: 1,     // Worker -> Browser: 16 kHz mono Int16 LE PCM
    remoteVideo: 2,     // Worker -> Browser: Annex-B H.264 access unit
    mic: 3,             // Browser -> Worker: 16 kHz mono Int16 LE PCM
    camera: 4,          // Browser -> Worker: Annex-B H.264 access unit
    relayToBrowser: 5,  // Worker -> Browser: [5, idLen, ...idUtf8, ...packet]
    relayFromBrowser: 6,// Browser -> Worker: [6, idLen, ...idUtf8, ...packet]
});

let cachedVoipModules = null;
let cachedVoipModulesPromise = null;
let cachedBaileysMod = null;
let cachedBaileysPromise = null;

function resolvePackageEntry(pkgName) {
    const searchBases = [
        __filename,
        path.join(process.cwd(), 'package.json'),
        path.join(__dirname, '..', '..', 'package.json'),
        '/home/container/package.json',
    ];
    for (const base of searchBases) {
        try {
            const req = createRequire(base);
            return req.resolve(pkgName);
        } catch (_) {}
    }
    // Walk ancestors of process.cwd() and __dirname looking for node_modules/<pkgName>
    for (const start of [process.cwd(), __dirname]) {
        let cur = path.resolve(start);
        for (let i = 0; i < 8; i++) {
            const candidate = path.join(cur, 'node_modules', pkgName, 'package.json');
            if (fs.existsSync(candidate)) {
                try {
                    const req = createRequire(path.join(cur, 'package.json'));
                    return req.resolve(pkgName);
                } catch (_) {
                    return path.dirname(candidate);
                }
            }
            const parent = path.dirname(cur);
            if (parent === cur) break;
            cur = parent;
        }
    }
    return null;
}

async function loadBaileysModule() {
    if (cachedBaileysMod) return cachedBaileysMod;
    if (cachedBaileysPromise) return cachedBaileysPromise;
    cachedBaileysPromise = (async () => {
        const entry = resolvePackageEntry('@whiskeysockets/baileys');
        let mod = null;
        if (entry) {
            const fileUrl = fs.statSync(entry).isDirectory()
                ? pathToFileURL(path.join(entry, 'lib', 'index.js')).href
                : pathToFileURL(entry).href;
            mod = await import(fileUrl);
        } else {
            mod = await import('@whiskeysockets/baileys');
        }
        // Also try loading tc-token-utils directly if an older build didn't re-export it on root.
        let tcUtils = null;
        if (typeof mod.readTcToken !== 'function' || typeof mod.issueTcTokenIfNeeded !== 'function') {
            try {
                const pkgDir = entry
                    ? (fs.statSync(entry).isDirectory() ? entry : path.dirname(path.dirname(entry)))
                    : null;
                const tcPath = pkgDir ? path.join(pkgDir, 'lib', 'Utils', 'tc-token-utils.js') : null;
                if (tcPath && fs.existsSync(tcPath)) {
                    tcUtils = await import(pathToFileURL(tcPath).href);
                }
            } catch (_) {}
        }
        cachedBaileysMod = { ...mod, ...(tcUtils || {}) };
        return cachedBaileysMod;
    })().catch((err) => {
        cachedBaileysPromise = null;
        throw err;
    });
    return cachedBaileysPromise;
}

async function loadVoipModules() {
    if (cachedVoipModules) return cachedVoipModules;
    if (cachedVoipModulesPromise) return cachedVoipModulesPromise;
    cachedVoipModulesPromise = (async () => {
        const entry = resolvePackageEntry('baileys-voip');
        if (!entry) return null;
        const voipRoot = fs.statSync(entry).isDirectory()
            ? entry
            : path.dirname(path.dirname(entry));
        const distDir = path.join(voipRoot, 'dist');
        if (!fs.existsSync(path.join(distDir, 'wasm.js'))) return null;

        const imp = (rel) => import(pathToFileURL(path.join(distDir, rel)).href);
        const [
            wasmMod,
            callMod,
            playerMod,
            resourceMod,
            audioMod,
            videoMod,
            videoPlayerMod,
            annexbMod,
            relayNodeMod,
            relayUdpMod,
            relayConnMod,
        ] = await Promise.all([
            imp('wasm.js'),
            imp('call.js'),
            imp('player.js'),
            imp('resource.js'),
            imp('audio.js'),
            imp('video.js'),
            imp('video-player.js'),
            imp('annexb.js'),
            imp('relay/node.js'),
            imp('relay/udp.js').catch(() => null),
            imp('relay/connection.js'),
        ]);

        const wasm = await wasmMod.loadEngine();
        const baileysMod = await loadBaileysModule();

        // Check whether node-datachannel is loadable so we know whether server-side DTLS relay works.
        let hasNodeDatachannel = false;
        try {
            const ndcEntry = resolvePackageEntry('node-datachannel');
            if (ndcEntry) {
                if (fs.statSync(ndcEntry).isDirectory()) {
                    const esmLib = path.join(ndcEntry, 'dist', 'esm', 'lib', 'index.mjs');
                    const esmRoot = path.join(ndcEntry, 'dist', 'esm', 'index.mjs');
                    const target = fs.existsSync(esmLib) ? esmLib : esmRoot;
                    await import(pathToFileURL(target).href).catch(() => import('node-datachannel'));
                } else {
                    await import(pathToFileURL(ndcEntry).href).catch(() => import('node-datachannel'));
                }
                hasNodeDatachannel = true;
            } else {
                await import('node-datachannel');
                hasNodeDatachannel = true;
            }
        } catch (_) {
            hasNodeDatachannel = false;
        }

        cachedVoipModules = {
            wasm,
            wasmMod,
            Call: callMod.Call,
            CallStatus: callMod.CallStatus,
            createAudioPlayer: playerMod.createAudioPlayer,
            AudioResource: resourceMod.AudioResource,
            FRAME_SAMPLES: audioMod.FRAME_SAMPLES || 960,
            SAMPLE_RATE: audioMod.SAMPLE_RATE || 16000,
            createVideoResource: videoMod.createVideoResource,
            VideoStreamType: videoMod.VideoStreamType,
            createVideoPlayer: videoPlayerMod.createVideoPlayer,
            NalUnitType: annexbMod.NalUnitType,
            nalType: annexbMod.nalType,
            splitNalUnits: annexbMod.splitNalUnits,
            createNodeDatachannelDialer: relayNodeMod.createNodeDatachannelDialer,
            createUdpDialer: relayUdpMod?.createUdpDialer || null,
            openRelay: relayConnMod.openRelay,
            baileysMod,
            hasNodeDatachannel,
        };
        return cachedVoipModules;
    })().catch((err) => {
        cachedVoipModulesPromise = null;
        throw err;
    });
    return cachedVoipModulesPromise;
}

const installedCallHandlers = new WeakMap();

/**
 * Inspects a decoded WhatsApp binary node (<ack> or <call>) for a <relay> child
 * and reports whether it carries WebRTC DataChannel credentials (<auth_token>).
 *
 * Returns:
 *   - true  : <relay> carries <auth_token> (Web/Desktop DTLS DataChannel relay)
 *   - false : <relay> carries NO <auth_token> (Android login -> plain UDP relay)
 *   - null  : no <relay> subtree present in this stanza
 */
function detectRelayAuthToken(node) {
    if (!node || typeof node !== 'object') return null;
    const stack = [node];
    let foundRelay = false;
    let hasAuthToken = false;
    while (stack.length) {
        const cur = stack.pop();
        if (!cur || typeof cur !== 'object') continue;
        if (cur.tag === 'relay') {
            foundRelay = true;
            const inner = [cur];
            while (inner.length) {
                const sub = inner.pop();
                if (!sub || typeof sub !== 'object') continue;
                if (sub.tag === 'auth_token' || sub.tag === 'auth_tokens') {
                    hasAuthToken = true;
                }
                if (Array.isArray(sub.content)) {
                    for (const child of sub.content) inner.push(child);
                }
            }
            continue;
        }
        if (Array.isArray(cur.content)) {
            for (const child of cur.content) stack.push(child);
        }
    }
    return foundRelay ? hasAuthToken : null;
}

/**
 * Returns true when the Baileys socket is connected with an Android UserAgent
 * (e.g. Browsers.android('13')), for which WhatsApp sends plain-UDP <relay>
 * stanzas without <auth_token>.
 */
function isAndroidSession(sock) {
    if (!sock || typeof sock !== 'object') return false;
    const browser = sock?.ws?.config?.browser || sock?.config?.browser;
    if (Array.isArray(browser) && typeof browser[1] === 'string' && /android/i.test(browser[1])) {
        return true;
    }
    return false;
}

/**
 * Isolates a dialer's `events` callbacks behind a gate until the dialer resolves
 * as opened. In baileys-voip's `openRelay`, any pre-open failure or timeout calls
 * `events.onClose(reason)` unconditionally — passing the live WASM `events` directly
 * to a first-choice dialer would abort the WASM call before a fallback dialer runs.
 */
function dialWithIsolatedEvents(dialer, endpoint, events) {
    let live = false;
    const proxyEvents = {
        onPacket(packet) {
            if (live) events?.onPacket?.(packet);
        },
        onClose(reason) {
            if (live) events?.onClose?.(reason);
        },
    };
    return Promise.resolve()
        .then(() => dialer(endpoint, proxyEvents))
        .then((channel) => {
            live = true;
            return channel;
        });
}

function summarizeNodeForLog(node) {
    if (!node || typeof node !== 'object') return 'null';
    const attrs = node.attrs && typeof node.attrs === 'object' ? JSON.stringify(node.attrs) : '{}';
    const children = Array.isArray(node.content)
        ? node.content.map((c) => c?.tag || typeof c).slice(0, 12).join(',')
        : '';
    return `tag=${node.tag || '?'} attrs=${attrs} children=[${children}]`;
}

function formatVoipErrorMessage(err) {
    const raw = String(err?.message || err || 'Call media error');
    if (/carried no relay/i.test(raw)) {
        return 'WhatsApp did not return a media relay for this call — please wait a few seconds and try again.';
    }
    return raw;
}

const OUTGOING_RINGING_TAGS = new Set([
    'preaccept',
    'relaylatency',
    'transport',
    'ringing',
    'enc_rekey',
    'offer_notice',
    'offer_ack',
]);

/**
 * Inspect an incoming WhatsApp <call> or <receipt> binary node for outgoing call
 * ringing confirmation or remote termination reason.
 */
function extractCallSignalFromNode(node) {
    if (!node || typeof node !== 'object') return null;
    const tag = node.tag;
    const attrs = node.attrs && typeof node.attrs === 'object' ? node.attrs : {};
    const children = Array.isArray(node.content) ? node.content : [];

    if (tag === 'receipt') {
        let callId = attrs['call-id'] || null;
        for (const ch of children) {
            if (!ch || typeof ch !== 'object') continue;
            if (ch.attrs?.['call-id']) {
                callId = ch.attrs['call-id'];
                break;
            }
        }
        return {
            kind: 'receipt',
            stanzaId: attrs.id || null,
            callId: callId || null,
            receiptType: attrs.type || '',
            from: attrs.from || null,
        };
    }

    if (tag === 'call') {
        for (const ch of children) {
            if (!ch || typeof ch !== 'object') continue;
            const ctag = String(ch.tag || '').toLowerCase();
            const cid = ch.attrs?.['call-id'] || attrs['call-id'] || null;
            if (OUTGOING_RINGING_TAGS.has(ctag)) {
                return {
                    kind: 'ringing',
                    source: ctag,
                    callId: cid,
                    from: attrs.from || null,
                };
            }
            if (ctag === 'reject' || ctag === 'terminate') {
                return {
                    kind: 'end_reason',
                    source: ctag,
                    callId: cid,
                    reason: String(ch.attrs?.reason || ctag),
                    from: attrs.from || null,
                };
            }
        }
    }
    return null;
}

/**
 * Normalize WhatsApp / baileys-voip call termination reasons into canonical UI codes:
 * 'ended' | 'no_answer' | 'rejected' | 'busy' | 'answered_elsewhere' | 'cancelled' | 'disconnected' | 'missed'
 */
function normalizeCallEndReason({ wasActive = false, direction = 'outgoing', rawReason = '', remoteReason = '' } = {}) {
    if (wasActive) return 'ended';
    const raw = String(rawReason || '').toLowerCase().trim();
    const remote = String(remoteReason || '').toLowerCase().trim();
    const combined = `${remote} ${raw}`.trim();

    if (/busy/.test(combined)) return 'busy';
    if (/reject|declin/.test(combined)) return 'rejected';
    if (/elsewhere|other_device|accepted_elsewhere/.test(combined)) return 'answered_elsewhere';
    if (raw === 'hangup' || raw === 'cancelled' || raw === 'canceled') return 'cancelled';
    if (/media_failed|disconnect|connection_closed/.test(combined)) return 'disconnected';
    if (/timeout|no_answer|unanswered|offer_timeout/.test(combined)) {
        return direction === 'outgoing' ? 'no_answer' : 'missed';
    }
    if (direction === 'outgoing') return 'no_answer';
    return 'missed';
}

/**
 * Custom VoipHost built directly against @whiskeysockets/baileys (JuneX-baileys),
 * avoiding baileys-voip's static import of unscoped `'baileys'`.
 */
function createJuneVoipHost(sock, baileysMod, dialRelay, hooks = {}) {
    const { onRelayObserved, onCallAckWithoutRelay, onOfferSent } = hooks || {};
    const {
        assertMeId,
        decodeBinaryNode,
        DEF_TAG_PREFIX = 'TAG:',
        encodeBinaryNode,
        encodeSignedDeviceIdentity,
        isHostedLidUser,
        isHostedPnUser,
        isLidUser,
        isPnUser,
        issueTcTokenIfNeeded,
        jidDecode,
        jidEncode,
        jidNormalizedUser,
        readTcToken,
        transferDevice,
    } = baileysMod;

    const { authState, signalRepository, ws } = sock;
    const lidMapping = signalRepository?.lidMapping;

    const userDevices = async (users) => {
        if (!users || !users.length) return [];
        const devices = await sock.getUSyncDevices(users.map((u) => jidNormalizedUser(u)), true, false);
        return [
            ...new Set(
                (devices || [])
                    .map(({ jid }) => jid)
                    .filter((jid) => jid && !isHostedPnUser(jid) && !isHostedLidUser(jid) && jidDecode(jid)?.device !== 99)
            ),
        ];
    };

    const encryptForDevices = async (devices, plaintext, policy = 'skipUnverifiablePrekeys') => {
        const requireAll = policy === 'requireAll';
        if (typeof assertMeId === 'function') assertMeId(authState.creds);
        const ringDevices = [...new Set(devices || [])];
        if (!ringDevices.length) throw new Error('No devices to key');
        await sock.assertSessions(ringDevices);
        const account = authState.creds?.account;
        const dataBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
        const deviceKeys = [];
        let requiresIdentity = false;

        for (const jid of ringDevices) {
            try {
                const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: dataBuf });
                if (type === 'pkmsg') {
                    requiresIdentity = true;
                    if (!account) throw new Error('Missing call device identity');
                }
                deviceKeys.push({ jid, type, ciphertext });
            } catch (err) {
                if (requireAll) throw err;
                sock.onUnexpectedError?.(err instanceof Error ? err : new Error(String(err)), 'encrypting a call key');
            }
        }
        if (!deviceKeys.length) {
            throw new Error(requiresIdentity && !account ? 'Missing call device identity' : 'No devices could be keyed');
        }
        return {
            deviceKeys,
            ringDevices,
            ...(requiresIdentity && account && typeof encodeSignedDeviceIdentity === 'function'
                ? { deviceIdentity: encodeSignedDeviceIdentity(account, true) }
                : {}),
        };
    };

    return {
        ownLid: () => authState?.creds?.me?.lid || sock.user?.lid,
        ownPn: () => authState?.creds?.me?.id || sock.user?.id,
        isConnected: () => {
            if (typeof sock.getStatus === 'function') {
                return sock.getStatus() === 'open' && Boolean(ws?.isOpen);
            }
            return Boolean(ws?.isOpen);
        },
        generateRequestId: () => sock.generateMessageTag(),
        async namespaceAlias(jid) {
            if (!lidMapping) return undefined;
            if (isHostedLidUser(jid)) {
                const lid = jidDecode(jid);
                const pn = lid && (await lidMapping.getPNForLID(jidEncode(lid.user, 'lid')));
                const user = jidDecode(pn || undefined)?.user;
                return user ? transferDevice(jid, jidEncode(user, 'hosted')) : undefined;
            }
            if (isLidUser(jid)) {
                return (await lidMapping.getPNForLID(jid)) ?? undefined;
            }
            const pn = isHostedPnUser(jid) ? jid : jidNormalizedUser(jid);
            const lid = await lidMapping.getLIDForPN(pn);
            return lid ? transferDevice(jid, lid) : undefined;
        },
        async learnIdentity(lid, pn, _offline, hasUsername) {
            if (hasUsername || !lidMapping) return;
            const lidAddress = jidDecode(lid);
            const pnAddress = jidDecode(pn);
            if (
                !lidAddress?.user ||
                !pnAddress?.user ||
                (!isLidUser(lid) && !isHostedLidUser(lid)) ||
                (!isPnUser(jidNormalizedUser(pn)) && !isHostedPnUser(pn))
            ) {
                return;
            }
            const lidUser = jidEncode(lidAddress.user, 'lid');
            const pnUser = jidEncode(pnAddress.user, 's.whatsapp.net');
            await lidMapping.storeLIDPNMappings([{ lid: lidUser, pn: pnUser }]);
            if (typeof signalRepository.migrateSession === 'function') {
                await signalRepository.migrateSession(transferDevice(pn, isHostedPnUser(pn) ? pn : pnUser), lidUser);
            }
        },
        async resolvePeer(jid) {
            const user = jidNormalizedUser(jid);
            if (isLidUser(user)) return user;
            if (!isPnUser(user)) throw new Error('Expected a PN or LID call peer');
            let lid = lidMapping ? await lidMapping.getLIDForPN(user) : null;
            if (!lid && typeof sock.getUSyncDevices === 'function') {
                await sock.getUSyncDevices([user], false, false);
                lid = lidMapping ? await lidMapping.getLIDForPN(user) : null;
            }
            if (!lid) throw new Error('No known LID for the call peer');
            return jidNormalizedUser(lid);
        },
        async prepareKeys(peer, plaintext) {
            const ringDevices = await userDevices([peer]);
            if (!ringDevices.length) throw new Error('No callable devices for the peer');
            return encryptForDevices(ringDevices, plaintext);
        },
        userDevices,
        async groupParticipants(group) {
            const { participants } = await sock.groupMetadata(group);
            return [...new Set((participants || []).map(({ id }) => jidNormalizedUser(id)))];
        },
        encryptForDevices,
        decrypt: (jid, type, ciphertext) => signalRepository.decryptMessage({
            jid,
            type,
            ciphertext: Buffer.isBuffer(ciphertext) ? ciphertext : Buffer.from(ciphertext),
        }),
        readToken: async (jid) => {
            if (typeof readTcToken === 'function') {
                return readTcToken(sock, jid);
            }
            try {
                const map = await authState?.keys?.get?.('tctoken', [jid]);
                const entry = map?.[jid];
                return entry?.token instanceof Uint8Array ? entry.token : (entry?.token ? Buffer.from(entry.token) : undefined);
            } catch (_) {
                return undefined;
            }
        },
        issueToken: async (jid) => {
            if (typeof issueTcTokenIfNeeded === 'function') {
                await issueTcTokenIfNeeded(sock, jid);
            }
        },
        async sendNode(bytes) {
            const decoded = await decodeBinaryNode(Buffer.from(bytes));
            if (decoded?.tag === 'call' && Array.isArray(decoded.content)) {
                for (const ch of decoded.content) {
                    if (ch?.tag === 'offer') {
                        const callId = ch.attrs?.['call-id'] || decoded.attrs?.['call-id'] || null;
                        const stanzaId = decoded.attrs?.id || null;
                        try { onOfferSent?.({ stanzaId, callId, to: decoded.attrs?.to || null }); } catch (_) {}
                        break;
                    }
                }
            }
            await sock.sendNode(decoded);
        },
        watchAck(id) {
            const event = DEF_TAG_PREFIX + id;
            if (ws.listenerCount(event)) throw new Error('Duplicate call request ID');
            let fail = () => {};
            const promise = new Promise((resolve, reject) => {
                const cleanup = () => {
                    ws.off(event, onResponse);
                    sock.ev.off('connection.update', onConnectionUpdate);
                };
                const onResponse = (node) => {
                    if (node.tag !== 'ack' && node.tag !== 'receipt' && node.tag !== 'iq') return;
                    try {
                        const relayAuth = detectRelayAuthToken(node);
                        if (relayAuth !== null) {
                            try { onRelayObserved?.(relayAuth, node); } catch (_) {}
                        } else if (node.tag === 'ack' && node.attrs?.class === 'call') {
                            try { onCallAckWithoutRelay?.(id, node); } catch (_) {}
                        }
                        const encoded = encodeBinaryNode(node);
                        cleanup();
                        resolve(encoded);
                    } catch (err) {
                        cleanup();
                        reject(err);
                    }
                };
                const onConnectionUpdate = ({ connection, lastDisconnect } = {}) => {
                    if (connection === 'close') {
                        fail(lastDisconnect?.error ?? new Error('Socket disconnected'));
                    }
                };
                fail = (error) => {
                    cleanup();
                    reject(error);
                };
                ws.on(event, onResponse);
                sock.ev.on('connection.update', onConnectionUpdate);
            });
            void promise.catch(() => {});
            return { promise, cancel: () => fail(new Error('Call ack cancelled')) };
        },
        dialRelay,
    };
}

function tapCallStanzas(sock, encodeBinaryNode, onNode, onRawNode) {
    const report = (err) =>
        sock.onUnexpectedError?.(err instanceof Error ? err : new Error(String(err)), 'forwarding a call stanza');

    if (typeof sock.setCallStanzaHandler === 'function') {
        const handler = async (node) => {
            try {
                try { onRawNode?.(node); } catch (_) {}
                const decision = await onNode(encodeBinaryNode(node));
                return { ack: decision === 'handled' ? 'handled' : 'baileys' };
            } catch (err) {
                report(err);
                return { ack: 'baileys' };
            }
        };
        sock.setCallStanzaHandler(handler);
        installedCallHandlers.set(sock, handler);
        return () => {
            if (installedCallHandlers.get(sock) !== handler) return;
            installedCallHandlers.delete(sock);
            sock.setCallStanzaHandler?.(undefined);
        };
    }

    const onRaw = (node) => {
        try { onRawNode?.(node); } catch (_) {}
        Promise.resolve(onNode(encodeBinaryNode(node))).catch(report);
    };
    sock.ws?.on?.('CB:call', onRaw);
    return () => {
        sock.ws?.off?.('CB:call', onRaw);
    };
}

/**
 * Per-tenant WhatsApp Web VoIP Call Bridge.
 * Manages:
 *  - baileys-voip WASM engine bound to the tenant's active WhatsApp socket
 *  - Dual relay dialer (node-datachannel on server + transparent browser RTCPeerConnection fallback)
 *  - Live 2-way 16 kHz mono PCM audio & Annex-B H.264 video over /ws/call
 *  - State sync back to June Web UI + webChatStore call cards
 */
function createVoipBridge(opts = {}) {
    const {
        getSock,
        canonicalChat = (j) => String(j || ''),
        displayNameFor = (j) => String(j || ''),
        onIncoming = () => {},
        onCallActive = () => {},
        onCallEnded = () => {},
        onEndedElsewhere = () => {},
        onMissed = () => {},
        onStateChange = () => {},
        voipRuntimeOverride = null,
        log = () => {},
    } = opts;

    const clients = new Set(); // active WebSocket clients on /ws/call
    const ringing = new Map(); // callId -> { id, incoming, peerJid, rawFrom, caller, name, isVideo, isGroup, groupJid, ts }
    const browserRelays = new Map(); // relayId -> { connection, ws }
    let relaySeq = 1;
    // Last observed <relay> transport hint from WhatsApp (<auth_token> present => true, absent => false, unknown => null)
    let lastRelayHasAuthToken = null;

    let mods = null;
    let available = false;
    let unavailableReason = 'Initializing calling engine…';
    let attachedSock = null;
    let engine = null;
    let untap = null;
    let onConnClose = null;
    let onSockCallEv = null;
    let onCallReceipt = null;
    let ingestQueue = Promise.resolve();
    let destroyed = false;

    // Outgoing call offer stanza -> callId tracking for authentic "Calling…" -> "Ringing…" transition
    const pendingOfferByStanzaId = new Map(); // stanzaId -> { callId, peerJid, ts }
    const pendingOfferByCallId = new Map();   // callId -> { stanzaId, peerJid, ts }
    const ringingConfirmedIds = new Map();    // callId -> ts

    function pruneOfferTracking() {
        const cutoff = Date.now() - 90_000;
        for (const [k, v] of pendingOfferByStanzaId) {
            if ((v?.ts || 0) < cutoff) pendingOfferByStanzaId.delete(k);
        }
        for (const [k, v] of pendingOfferByCallId) {
            if ((v?.ts || 0) < cutoff) pendingOfferByCallId.delete(k);
        }
        for (const [k, ts] of ringingConfirmedIds) {
            if ((ts || 0) < cutoff) ringingConfirmedIds.delete(k);
        }
    }

    function clearOfferTrackingForCall(callId) {
        if (!callId) return;
        const entry = pendingOfferByCallId.get(callId);
        if (entry?.stanzaId) pendingOfferByStanzaId.delete(entry.stanzaId);
        pendingOfferByCallId.delete(callId);
        ringingConfirmedIds.delete(callId);
    }

    function isOfferingStatus(st) {
        return !st || st === 'offering' || st === 'calling' || st === mods?.CallStatus?.Offering;
    }

    function promoteOutgoingToRinging(callId, source = 'signal') {
        if (!callId) return false;
        ringingConfirmedIds.set(callId, Date.now());
        if (
            active &&
            active.id === callId &&
            active.direction === 'outgoing' &&
            !active.finalized &&
            isOfferingStatus(active.status)
        ) {
            active.ringingConfirmed = true;
            try { active.call.ringing?.(); } catch (_) {}
            const after = active.call.status;
            active.status = isOfferingStatus(after) ? 'ringing' : (after || 'ringing');
            log(`[voip] Outgoing call ${callId} transitioned to ringing (via ${source})`);
            emitState();
            return true;
        }
        return false;
    }

    // Active call state (1:1 or group)
    let active = null; // { call, id, peerJid, name, direction, isVideo, isGroup, status, startedAt, activeSinceMs, muted, videoEnabled, audioSub, videoSub, remoteAudioStream, remoteVideoStream }
    const accepting = new Set();

    // Live audio capture pipeline (Browser mic -> Worker LiveAudio -> WASM MLow/Opus)
    let audioPlayer = null;
    let videoPlayer = null;
    let videoInput = null;
    let videoInputFull = false;
    let videoFormat = { width: 640, height: 480 };
    const VIDEO_INPUT_MAX = 256 * 1024;
    const micQueue = [];
    let micPending = new Int16Array(0);

    function wsSendJson(ws, obj) {
        if (!ws || ws.readyState !== 1) return;
        try { ws.send(JSON.stringify(obj)); } catch (_) {}
    }

    function broadcastJson(obj) {
        const str = JSON.stringify(obj);
        for (const ws of clients) {
            if (ws.readyState === 1) {
                try { ws.send(str); } catch (_) {}
            }
        }
    }

    function broadcastBinary(tag, payload) {
        if (!clients.size) return;
        const buf = Buffer.isBuffer(payload)
            ? payload
            : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
        const frame = Buffer.allocUnsafe(buf.length + 1);
        frame[0] = tag;
        buf.copy(frame, 1);
        for (const ws of clients) {
            if (ws.readyState !== 1) continue;
            if ((ws.bufferedAmount || 0) > 512 * 1024) continue; // shed stale frames under congestion
            try { ws.send(frame, { binary: true }); } catch (_) {}
        }
    }

    function sendRelayPacketToBrowser(ws, relayId, packet) {
        if (!ws || ws.readyState !== 1) return;
        if ((ws.bufferedAmount || 0) > 512 * 1024) return;
        const idBuf = Buffer.from(String(relayId), 'utf8');
        const pktBuf = Buffer.isBuffer(packet)
            ? packet
            : Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength);
        const frame = Buffer.allocUnsafe(2 + idBuf.length + pktBuf.length);
        frame[0] = VOIP_TAG.relayToBrowser;
        frame[1] = idBuf.length;
        idBuf.copy(frame, 2);
        pktBuf.copy(frame, 2 + idBuf.length);
        try { ws.send(frame, { binary: true }); } catch (_) {}
    }

    function pickRelayBrowserClient() {
        for (const ws of clients) {
            if (ws.readyState === 1 && ws._juneSupportsBrowserRelay) return ws;
        }
        for (const ws of clients) {
            if (ws.readyState === 1) return ws;
        }
        return null;
    }

    function createBrowserWsRelayDialer(openRelayFn, timeoutMs = 5000) {
        return (endpoint, events) => {
            const ws = pickRelayBrowserClient();
            if (!ws) {
                return Promise.reject(new Error('No active browser call WebSocket for relay fallback'));
            }
            const relayId = `r${relaySeq++}`;
            return openRelayFn(
                events,
                { timeoutMs },
                async (connection) => {
                    browserRelays.set(relayId, { connection, ws });
                    wsSendJson(ws, {
                        type: 'relay_dial',
                        relayId,
                        endpoint: {
                            ip: endpoint.ip,
                            port: endpoint.port,
                            iceUfrag: endpoint.iceUfrag,
                            icePwd: endpoint.icePwd,
                        },
                    });
                },
                () => {
                    const entry = browserRelays.get(relayId);
                    if (entry) {
                        browserRelays.delete(relayId);
                        wsSendJson(entry.ws, { type: 'relay_close', relayId });
                    }
                }
            );
        };
    }

    function createSmartRelayDialer(m, sockRef) {
        const udpDialer = typeof m.createUdpDialer === 'function'
            ? m.createUdpDialer({ timeoutMs: 5000 })
            : null;
        const nodeDialer = m.hasNodeDatachannel && typeof m.createNodeDatachannelDialer === 'function'
            ? m.createNodeDatachannelDialer({ timeoutMs: 4500 })
            : null;
        const browserDialer = typeof m.openRelay === 'function'
            ? createBrowserWsRelayDialer(m.openRelay, 5000)
            : null;

        return async (endpoint, events) => {
            const currentSock = sockRef || attachedSock || getSock?.();
            const preferPlainUdp = lastRelayHasAuthToken === false
                || (lastRelayHasAuthToken === null && isAndroidSession(currentSock));

            if (preferPlainUdp && udpDialer) {
                log(`[voip] Dialing relay ${endpoint?.ip}:${endpoint?.port} via plain UDP (Android / no auth_token)`);
                try {
                    return await dialWithIsolatedEvents(udpDialer, endpoint, events);
                } catch (err) {
                    log(`[voip] Plain UDP relay dial failed (${err?.message || err}); trying DataChannel fallback`);
                }
            }

            if (nodeDialer) {
                try {
                    return await dialWithIsolatedEvents(nodeDialer, endpoint, events);
                } catch (err) {
                    if (!browserDialer || !pickRelayBrowserClient()) throw err;
                    log(`[voip] Server node-datachannel relay failed (${err?.message}); falling back to browser RTCPeerConnection relay`);
                }
            }
            if (browserDialer) {
                return dialWithIsolatedEvents(browserDialer, endpoint, events);
            }
            if (udpDialer) {
                log(`[voip] Dialing relay ${endpoint?.ip}:${endpoint?.port} via plain UDP fallback`);
                return dialWithIsolatedEvents(udpDialer, endpoint, events);
            }
            throw new Error('No VoIP relay dialer available (install baileys-voip/node-datachannel or keep June Web call tab open)');
        };
    }

    function ensurePlayers(m) {
        if (audioPlayer) return;
        const FRAME_SAMPLES = m.FRAME_SAMPLES || 960;
        const SAMPLE_RATE = m.SAMPLE_RATE || 16000;

        class LiveMicResource extends m.AudioResource {
            constructor() {
                super(new Readable({ read() {} }), { metadata: undefined });
            }
            get ended() { return false; }
            get readable() { return true; }
            read() {
                const frame = new Int16Array(FRAME_SAMPLES);
                const queued = micQueue.shift();
                if (queued) frame.set(queued);
                this.playbackDuration += (FRAME_SAMPLES * 1000) / SAMPLE_RATE;
                return frame;
            }
        }

        audioPlayer = m.createAudioPlayer({ behaviors: { noSubscriber: 'play' } });
        audioPlayer.play(new LiveMicResource());

        if (typeof m.createVideoPlayer === 'function') {
            videoPlayer = m.createVideoPlayer();
            resetVideoInput(m);
        }
    }

    function resetVideoInput(m) {
        if (!videoPlayer || typeof m?.createVideoResource !== 'function') return;
        try { videoInput?.destroy?.(); } catch (_) {}
        const input = new Readable({ read() {} });
        videoInput = input;
        videoInputFull = false;
        videoPlayer.play(m.createVideoResource(input, { ...videoFormat, fps: 15, inputType: m.VideoStreamType.H264 }));
    }

    function pushMicBytes(buf) {
        const frameSamples = mods?.FRAME_SAMPLES || 960;
        const byteLen = buf.byteLength & ~1;
        if (byteLen < 2) return;
        const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + byteLen));
        const joined = new Int16Array(micPending.length + pcm.length);
        joined.set(micPending);
        joined.set(pcm, micPending.length);
        let i = 0;
        for (; i + frameSamples <= joined.length; i += frameSamples) {
            micQueue.push(joined.slice(i, i + frameSamples));
        }
        micPending = joined.slice(i);
        while (micQueue.length > 10) micQueue.shift();
    }

    function pushCameraBytes(buf) {
        if (!videoInput || !mods) return;
        if (videoInputFull) {
            if (videoInput.readableLength > 0) return;
            const isIdr = typeof mods.splitNalUnits === 'function'
                && mods.splitNalUnits(buf).some((nal) => mods.nalType(nal) === mods.NalUnitType.Idr);
            if (!isIdr) {
                broadcastJson({ type: 'keyframe' });
                return;
            }
            videoInputFull = false;
        } else if (videoInput.readableLength > VIDEO_INPUT_MAX) {
            videoInputFull = true;
            return;
        }
        videoInput.push(Buffer.from(buf));
    }

    function resolveCallerName(peerJid, notifyName) {
        const saved = String(displayNameFor(peerJid) || '').trim();
        const rawUser = String(peerJid || '').split('@')[0].replace(/\D/g, '');
        const savedDigits = saved.replace(/\D/g, '');
        const isSavedJustNumber = !saved || (rawUser && savedDigits === rawUser && /^[+\d\s\-()]+$/.test(saved));
        if (saved && !isSavedJustNumber) return saved;
        const notify = String(notifyName || '').trim();
        if (notify && /[a-zA-Z0-9\p{L}]/u.test(notify)) return notify;
        return saved || notify || String(peerJid || '').split('@')[0];
    }

    function snapshotState() {
        const ringList = [...ringing.values()].map((r) => ({
            id: r.id,
            peerJid: r.peerJid,
            name: resolveCallerName(r.peerJid, r.notify || r.name),
            isVideo: !!r.isVideo,
            isGroup: !!r.isGroup,
            groupJid: r.groupJid || null,
            ts: r.ts,
        }));
        const activeSnap = active
            ? {
                id: active.id,
                peerJid: active.peerJid,
                name: resolveCallerName(active.peerJid, active.notify || active.name),
                direction: active.direction,
                isVideo: !!active.isVideo,
                isGroup: !!active.isGroup,
                status: active.status,
                startedAt: active.startedAt,
                activeSinceMs: active.activeSinceMs || null,
                muted: !!active.muted,
                videoEnabled: !!active.videoEnabled,
                peerVideo: active.peerVideo || 'disabled',
            }
            : null;
        return {
            available,
            reason: available ? null : unavailableReason,
            hasServerRelay: Boolean(mods?.createUdpDialer || mods?.hasNodeDatachannel),
            ringing: ringList,
            active: activeSnap,
        };
    }

    function emitState() {
        const snap = snapshotState();
        broadcastJson({ type: 'voip_state', ...snap });
        try { onStateChange(snap); } catch (_) {}
    }

    function clearMicBuffers() {
        micQueue.length = 0;
        micPending = new Int16Array(0);
    }

    function detachActiveMedia(rec) {
        if (!rec) return;
        try { rec.audioSub?.unsubscribe?.(); } catch (_) {}
        try { rec.videoSub?.unsubscribe?.(); } catch (_) {}
        try { rec.remoteAudioStream?.destroy?.(); } catch (_) {}
        try { rec.remoteVideoStream?.destroy?.(); } catch (_) {}
        clearMicBuffers();
    }

    function bindActiveCall(call, meta) {
        if (active && active.id !== call.id) {
            try { active.call.hangup?.(); } catch (_) {}
            detachActiveMedia(active);
        }
        clearMicBuffers();
        const peerJid = canonicalChat(meta.peerJid || call.peer || '');
        const alreadyRinging = meta.direction === 'outgoing' && ringingConfirmedIds.has(call.id);
        const initialStatus = call.status || (meta.direction === 'outgoing' ? 'offering' : 'connecting');
        const rec = {
            call,
            id: call.id,
            peerJid,
            name: resolveCallerName(peerJid, meta.notify || meta.name),
            notify: meta.notify || null,
            direction: meta.direction,
            isVideo: !!meta.isVideo,
            isGroup: !!meta.isGroup,
            status: alreadyRinging && isOfferingStatus(initialStatus) ? 'ringing' : initialStatus,
            ringingConfirmed: alreadyRinging,
            lastRemoteReason: null,
            startedAt: meta.ts || Date.now(),
            activeSinceMs: null,
            notifiedActive: false,
            muted: false,
            videoEnabled: !!meta.isVideo,
            peerVideo: meta.isVideo ? 'enabled' : 'disabled',
            audioSub: null,
            videoSub: null,
            remoteAudioStream: null,
            remoteVideoStream: null,
            finalized: false,
        };
        if (alreadyRinging) {
            try { call.ringing?.(); } catch (_) {}
        }
        active = rec;

        const markActive = () => {
            if (active !== rec || rec.finalized) return;
            if (!rec.activeSinceMs) rec.activeSinceMs = Date.now();
            attachRemoteStreams();
            if (!rec.notifiedActive) {
                rec.notifiedActive = true;
                try {
                    onCallActive({
                        callId: rec.id,
                        peerJid: rec.peerJid,
                        direction: rec.direction,
                        isVideo: rec.isVideo,
                        isGroup: rec.isGroup,
                        ts: rec.startedAt,
                    });
                } catch (_) {}
            }
        };

        if (audioPlayer && typeof call.subscribe === 'function') {
            rec.audioSub = call.subscribe(audioPlayer);
        }
        if (videoPlayer && typeof call.subscribe === 'function') {
            rec.videoSub = call.subscribe(videoPlayer);
        }

        const attachRemoteStreams = () => {
            if (active !== rec || rec.finalized) return;
            const targetPeer = call.peer || rec.peerJid;
            if (!rec.remoteAudioStream && call.receiver?.subscribe && targetPeer) {
                try {
                    const stream = call.receiver.subscribe(targetPeer);
                    rec.remoteAudioStream = stream;
                    stream.on('data', (chunk) => {
                        if (active === rec) broadcastBinary(VOIP_TAG.remoteAudio, chunk);
                    });
                    stream.on('error', () => {});
                } catch (_) {}
            }
            if ((rec.isVideo || rec.peerVideo === 'enabled') && !rec.remoteVideoStream && call.receiver?.video && targetPeer) {
                try {
                    const vstream = call.receiver.video(targetPeer);
                    rec.remoteVideoStream = vstream;
                    vstream.on('data', (chunk) => {
                        if (active === rec) broadcastBinary(VOIP_TAG.remoteVideo, chunk);
                    });
                    vstream.on('error', () => {});
                } catch (_) {}
            }
        };

        call.on('stateChange', (_oldState, newState) => {
            if (active !== rec) return;
            const nextStatus = typeof newState === 'string' ? newState : newState?.status;
            const resolved = nextStatus || call.status;
            if (rec.ringingConfirmed && isOfferingStatus(resolved)) {
                rec.status = 'ringing';
            } else {
                rec.status = resolved;
                if (resolved === 'ringing' || resolved === mods?.CallStatus?.Ringing) {
                    rec.ringingConfirmed = true;
                }
            }
            if (rec.status === 'active' || rec.status === mods?.CallStatus?.Active) {
                markActive();
            }
            if (rec.status === 'ended' || rec.status === mods?.CallStatus?.Ended) {
                finalizeActiveCall(rec, newState?.reason || newState?.endReason || call.state?.reason || 'ended');
                return;
            }
            emitState();
        });

        call.on('peerVideo', (state) => {
            if (active !== rec) return;
            rec.peerVideo = state || 'disabled';
            if (state === 'enabled' || state === 'running') {
                rec.isVideo = true;
                attachRemoteStreams();
            }
            emitState();
        });

        call.on('videoUpgradeRequest', () => {
            if (active !== rec) return;
            broadcastJson({ type: 'video_upgrade_request', callId: rec.id, peerJid: rec.peerJid });
        });

        call.on('keyframeNeeded', () => {
            if (active === rec) broadcastJson({ type: 'keyframe', callId: rec.id });
        });

        call.on('error', (err) => {
            const rawMsg = err?.message || String(err || 'Call media error');
            log(`[voip] Call ${rec.id} error: ${rawMsg}`);
            broadcastJson({ type: 'voip_error', callId: rec.id, error: formatVoipErrorMessage(err) });
            if (/mediaSetupFailed|relayAllocateFailed|relayAllocateTimedOut|relayReconnectTimedOut/i.test(rawMsg)) {
                setTimeout(() => {
                    if (active === rec && !rec.finalized) {
                        Promise.resolve(rec.call.hangup?.()).catch(() => {}).finally(() => {
                            finalizeActiveCall(rec, 'media_failed');
                        });
                    }
                }, 1500).unref?.();
            }
        });

        if (rec.status === 'active' || rec.status === mods?.CallStatus?.Active) {
            markActive();
        }
        try { call.refresh?.(); } catch (_) {}
        const refreshedStatus = call.status || rec.status;
        rec.status = (rec.ringingConfirmed && isOfferingStatus(refreshedStatus)) ? 'ringing' : refreshedStatus;
        if (rec.status === 'ended' || rec.status === mods?.CallStatus?.Ended) {
            finalizeActiveCall(rec, call.state?.reason || call.state?.endReason || 'ended');
            return rec;
        }
        emitState();
        return rec;
    }

    function finalizeActiveCall(rec, reason) {
        if (!rec || rec.finalized) return;
        rec.finalized = true;
        detachActiveMedia(rec);
        clearOfferTrackingForCall(rec.id);
        const wasActive = Boolean(rec.activeSinceMs);
        const durationSecs = wasActive
            ? Math.max(1, Math.round((Date.now() - rec.activeSinceMs) / 1000))
            : 0;
        const endReason = normalizeCallEndReason({
            wasActive,
            direction: rec.direction,
            rawReason: reason,
            remoteReason: rec.lastRemoteReason,
        });
        if (active === rec) active = null;
        broadcastJson({
            type: 'call_ended',
            callId: rec.id,
            peerJid: rec.peerJid,
            name: rec.name,
            direction: rec.direction,
            isVideo: rec.isVideo,
            isGroup: rec.isGroup,
            wasActive,
            durationSecs,
            reason: endReason,
            ts: Date.now(),
        });
        emitState();
        try {
            onCallEnded({
                callId: rec.id,
                peerJid: rec.peerJid,
                direction: rec.direction,
                isVideo: rec.isVideo,
                isGroup: rec.isGroup,
                durationSecs,
                wasActive,
                reason: endReason,
                ts: rec.startedAt,
            });
        } catch (_) {}
    }

    function handleEngineNotice(notice) {
        if (!notice?.call_id) return;
        const callId = notice.call_id;
        const prev = ringing.get(callId);
        ringing.delete(callId);
        const peerJid = prev?.peerJid || canonicalChat(notice.from || '');
        emitState();
        if (notice.type === 'missed') {
            try { onMissed({ callId, peerJid, reason: notice.reason || 'missed', info: notice }); } catch (_) {}
        } else {
            try {
                onEndedElsewhere({
                    callId,
                    peerJid,
                    outcome: notice.outcome || 'accepted',
                    info: notice,
                });
            } catch (_) {}
        }
    }

    function handleEngineDispatch(wire, noticed) {
        const action = wire?.action;
        if (!action?.call_id) return;
        if (active && active.id === action.call_id && typeof active.call.signal === 'function') {
            const actType = String(action.type || '').toLowerCase();
            if (OUTGOING_RINGING_TAGS.has(actType)) {
                promoteOutgoingToRinging(action.call_id, `dispatch:${actType}`);
            } else if (actType === 'reject' || actType === 'terminate') {
                active.lastRemoteReason = String(action.reason || actType);
            }
            active.call.signal(action);
            return;
        }
        switch (action.type) {
            case 'offer': {
                if (wire.offline) return;
                const callId = action.call_id;
                const rawPeer = action.caller_pn || action.call_creator || wire.from || '';
                const groupJid = action.group_jid || wire.group?.groupJid || null;
                const isGroup = Boolean(action.is_group || groupJid || wire.group);
                const peerJid = isGroup && groupJid ? canonicalChat(groupJid) : canonicalChat(rawPeer);
                const entry = {
                    id: callId,
                    wire,
                    peerJid,
                    rawFrom: wire.from,
                    caller: action.call_creator,
                    notify: wire.notify || null,
                    name: resolveCallerName(peerJid, wire.notify),
                    isVideo: Boolean(action.is_video),
                    isGroup,
                    groupJid,
                    ts: wire.timestamp ? (wire.timestamp > 1e12 ? wire.timestamp : wire.timestamp * 1000) : Date.now(),
                };
                ringing.set(callId, entry);
                emitState();
                try { onIncoming(entry); } catch (_) {}
                return;
            }
            case 'terminate':
            case 'reject': {
                const callId = action.call_id;
                const prev = ringing.get(callId);
                if (ringing.delete(callId) && !noticed.has(callId)) {
                    emitState();
                    const reason = String(action.reason || '').toLowerCase();
                    if (reason.includes('accept')) {
                        try { onEndedElsewhere({ callId, peerJid: prev?.peerJid, outcome: 'accepted', info: wire }); } catch (_) {}
                    } else if (reason.includes('reject')) {
                        try { onEndedElsewhere({ callId, peerJid: prev?.peerJid, outcome: 'rejected', info: wire }); } catch (_) {}
                    } else {
                        try { onMissed({ callId, peerJid: prev?.peerJid, reason: action.reason || 'remote', info: wire }); } catch (_) {}
                    }
                }
                return;
            }
        }
    }

    async function ingestStanza(bytes) {
        if (!engine || destroyed) return 'baileys';
        const ingested = await engine.ingest(bytes);
        const ack = ingested?.ack === 'engine' ? 'handled' : 'baileys';
        if (destroyed) return ack;
        const noticed = new Set();
        for (const notice of ingested?.notices || []) {
            noticed.add(notice.call_id);
            try { handleEngineNotice(notice); } catch (_) {}
        }
        if (ingested?.call) {
            try { handleEngineDispatch(ingested.call, noticed); } catch (_) {}
        }
        for (const ctrl of ingested?.controls || []) {
            try { handleEngineDispatch(ctrl, noticed); } catch (_) {}
        }
        return ack;
    }

    function detachSocket() {
        if (untap) {
            try { untap(); } catch (_) {}
            untap = null;
        }
        if (attachedSock) {
            if (onConnClose) try { attachedSock.ev?.off?.('connection.update', onConnClose); } catch (_) {}
            if (onSockCallEv) try { attachedSock.ev?.off?.('call', onSockCallEv); } catch (_) {}
            if (onCallReceipt) try { attachedSock.ws?.off?.('CB:receipt', onCallReceipt); } catch (_) {}
        }
        onConnClose = null;
        onSockCallEv = null;
        onCallReceipt = null;
        attachedSock = null;
        pendingOfferByStanzaId.clear();
        pendingOfferByCallId.clear();
        ringingConfirmedIds.clear();
        if (active) {
            try { active.call.connectionLost?.(); } catch (_) {}
            finalizeActiveCall(active, 'disconnected');
        }
        ringing.clear();
        try { engine?.disconnect?.(); } catch (_) {}
        engine = null;
    }

    async function attachSocket(sock) {
        if (!sock || destroyed) return false;
        if (attachedSock === sock && engine) return available;
        detachSocket();

        try {
            mods = voipRuntimeOverride
                ? (typeof voipRuntimeOverride === 'function' ? await voipRuntimeOverride() : voipRuntimeOverride)
                : await loadVoipModules();
        } catch (err) {
            available = false;
            unavailableReason = `VoIP engine failed to load: ${err?.message || err}`;
            log(`[voip] ${unavailableReason}`);
            emitState();
            return false;
        }

        if (!mods || !mods.wasm) {
            available = false;
            unavailableReason = 'baileys-voip is not installed on this worker node';
            emitState();
            return false;
        }

        try {
            ensurePlayers(mods);
            lastRelayHasAuthToken = null;
            const observeRelay = (hasAuth) => {
                lastRelayHasAuthToken = hasAuth;
                log(`[voip] Observed <relay> (${hasAuth ? 'has auth_token -> DataChannel' : 'no auth_token -> plain UDP'})`);
            };
            const dialRelay = createSmartRelayDialer(mods, sock);
            const recordOfferSent = ({ stanzaId, callId, to } = {}) => {
                pruneOfferTracking();
                const peerJid = to ? canonicalChat(to) : null;
                const ts = Date.now();
                if (stanzaId && callId) {
                    pendingOfferByStanzaId.set(stanzaId, { callId, peerJid, ts });
                    pendingOfferByCallId.set(callId, { stanzaId, peerJid, ts });
                } else if (stanzaId) {
                    pendingOfferByStanzaId.set(stanzaId, { callId: active?.id || null, peerJid, ts });
                } else if (callId) {
                    pendingOfferByCallId.set(callId, { stanzaId: null, peerJid, ts });
                }
            };
            const host = mods.createHostOverride
                ? mods.createHostOverride(sock, dialRelay)
                : createJuneVoipHost(sock, mods.baileysMod, dialRelay, {
                    onRelayObserved: observeRelay,
                    onCallAckWithoutRelay: (id, node) => {
                        log(`[voip] Call ack ${id} carried no <relay> (${summarizeNodeForLog(node)})`);
                    },
                    onOfferSent: recordOfferSent,
                });

            if (typeof mods.wasmMod?.forwardEngineLogs === 'function') {
                try { mods.wasmMod.forwardEngineLogs(mods.wasm, null); } catch (_) {}
            }
            engine = new mods.wasm.VoipEngine(host);
            attachedSock = sock;

            const encodeFn = mods.baileysMod?.encodeBinaryNode || ((n) => Buffer.from(JSON.stringify(n)));
            untap = tapCallStanzas(sock, encodeFn, (stanzaBytes) => {
                const settled = ingestQueue
                    .then(() => ingestStanza(stanzaBytes), () => ingestStanza(stanzaBytes))
                    .catch((err) => {
                        log(`[voip] Stanza ingest error: ${err?.message || err}`);
                        return 'baileys';
                    });
                ingestQueue = settled;
                return settled;
            }, (rawNode) => {
                const relayAuth = detectRelayAuthToken(rawNode);
                if (relayAuth !== null) observeRelay(relayAuth);
                const sig = extractCallSignalFromNode(rawNode);
                if (!sig) return;
                if (sig.kind === 'ringing') {
                    const targetCallId = sig.callId || (active?.direction === 'outgoing' ? active.id : null);
                    if (targetCallId) promoteOutgoingToRinging(targetCallId, `call:${sig.source}`);
                } else if (sig.kind === 'end_reason') {
                    if (active && (!sig.callId || active.id === sig.callId)) {
                        active.lastRemoteReason = sig.reason;
                    }
                }
            });

            onCallReceipt = (rawNode) => {
                try {
                    const sig = extractCallSignalFromNode(rawNode);
                    if (!sig || sig.kind !== 'receipt') return;
                    // Ignore self-device sender receipts so an offline callee stays on "Calling…"
                    if (String(sig.receiptType || '').toLowerCase() === 'sender') return;
                    let matchedCallId = null;
                    if (sig.stanzaId && pendingOfferByStanzaId.has(sig.stanzaId)) {
                        const tracked = pendingOfferByStanzaId.get(sig.stanzaId);
                        matchedCallId = tracked?.callId || (active?.direction === 'outgoing' ? active.id : null);
                    } else if (sig.callId && (pendingOfferByCallId.has(sig.callId) || (active && active.id === sig.callId))) {
                        matchedCallId = sig.callId;
                    } else if (sig.stanzaId && active && active.direction === 'outgoing' && active.id === sig.stanzaId) {
                        matchedCallId = active.id;
                    } else if (
                        sig.receiptType === 'offer' &&
                        active &&
                        active.direction === 'outgoing' &&
                        isOfferingStatus(active.status)
                    ) {
                        matchedCallId = active.id;
                    }
                    if (matchedCallId) {
                        promoteOutgoingToRinging(matchedCallId, sig.receiptType ? `receipt:${sig.receiptType}` : 'receipt');
                    }
                } catch (_) {}
            };

            onConnClose = ({ connection } = {}) => {
                if (connection !== 'close') return;
                if (active) {
                    try { active.call.connectionLost?.(); } catch (_) {}
                    finalizeActiveCall(active, 'connection_closed');
                }
                ringing.clear();
                try { engine?.disconnect?.(); } catch (_) {}
                emitState();
            };
            onSockCallEv = (events) => {
                for (const ev of events || []) {
                    if (ev?.status === 'ringing' && ev?.id) {
                        promoteOutgoingToRinging(ev.id, 'sock_ev');
                    }
                }
            };
            sock.ev?.on?.('connection.update', onConnClose);
            sock.ev?.on?.('call', onSockCallEv);
            sock.ws?.on?.('CB:receipt', onCallReceipt);

            available = true;
            unavailableReason = null;
            emitState();
            return true;
        } catch (err) {
            available = false;
            unavailableReason = `VoIP initialization error: ${err?.message || err}`;
            log(`[voip] ${unavailableReason}`);
            emitState();
            return false;
        }
    }

    // ─── Public Call Controls (used by both /ws/call and REST /api/call/*) ───
    async function acceptCall(callId, { video = false, fps } = {}) {
        if (!available || !engine) {
            throw new Error(unavailableReason || 'Voice calling engine is not ready on this node');
        }
        const id = callId || [...ringing.keys()][0];
        const entry = id ? ringing.get(id) : null;
        if (!entry || accepting.has(id)) {
            throw new Error('Call is no longer ringing');
        }
        if (video && !entry.isVideo) {
            throw new Error('Cannot accept a voice call with video');
        }
        accepting.add(id);
        try {
            const wasmCall = await engine.accept(id, !!video, fps);
            ringing.delete(id);
            const call = new mods.Call(wasmCall, 'incoming', {
                kind: entry.isGroup ? 'group' : 'direct',
                video: !!video,
            });
            bindActiveCall(call, {
                peerJid: entry.peerJid,
                name: entry.name,
                notify: entry.notify,
                direction: 'incoming',
                isVideo: !!video,
                isGroup: entry.isGroup,
                ts: entry.ts,
            });
            return snapshotState();
        } catch (err) {
            ringing.delete(id);
            emitState();
            throw err;
        } finally {
            accepting.delete(id);
        }
    }

    async function rejectCall(callId) {
        const id = callId || [...ringing.keys()][0];
        if (!id) throw new Error('No ringing call to decline');
        if (accepting.has(id)) throw new Error('Call is currently being accepted');
        const entry = ringing.get(id);
        ringing.delete(id);
        if (engine && available) {
            if (entry) {
                await engine.reject(id);
            } else if (typeof engine.rejectCall === 'function') {
                await engine.rejectCall(id, '', '');
            }
        } else {
            const sock = getSock?.();
            if (sock && typeof sock.rejectCall === 'function' && entry?.rawFrom) {
                await sock.rejectCall(id, entry.rawFrom);
            } else {
                throw new Error(unavailableReason || 'Unable to reject call');
            }
        }
        emitState();
        return snapshotState();
    }

    async function placeCall(jid, { video = false, fps } = {}) {
        if (!available || !engine) {
            throw new Error(unavailableReason || 'Voice calling engine is not ready on this node');
        }
        if (!jid || typeof jid !== 'string') throw new Error('Invalid call recipient');
        if (active) throw new Error('Another call is already in progress');
        const target = canonicalChat(jid);
        lastRelayHasAuthToken = null;
        const wasmCall = await engine.call(target, !!video, fps);
        const call = new mods.Call(wasmCall, 'outgoing', { kind: 'direct', video: !!video });
        bindActiveCall(call, {
            peerJid: target,
            name: displayNameFor(target),
            direction: 'outgoing',
            isVideo: !!video,
            isGroup: false,
            ts: Date.now(),
        });
        return snapshotState();
    }

    async function hangupCall(callId) {
        if (!active) return snapshotState();
        if (callId && active.id !== callId) return snapshotState();
        const rec = active;
        try {
            await rec.call.hangup();
        } finally {
            finalizeActiveCall(rec, 'hangup');
        }
        return snapshotState();
    }

    async function setMuted(muted, callId) {
        if (!active) throw new Error('No active call');
        if (callId && active.id !== callId) throw new Error('Call ID mismatch');
        await active.call.setMuted(Boolean(muted));
        active.muted = Boolean(muted);
        emitState();
        return snapshotState();
    }

    async function startVideo(callId) {
        if (!active) throw new Error('No active call');
        if (callId && active.id !== callId) throw new Error('Call ID mismatch');
        await active.call.startVideo();
        active.videoEnabled = true;
        active.isVideo = true;
        emitState();
        return snapshotState();
    }

    async function stopVideo(callId) {
        if (!active) throw new Error('No active call');
        if (callId && active.id !== callId) throw new Error('Call ID mismatch');
        await active.call.stopVideo();
        active.videoEnabled = false;
        emitState();
        return snapshotState();
    }

    async function acceptVideo(callId) {
        if (!active) throw new Error('No active call');
        if (callId && active.id !== callId) throw new Error('Call ID mismatch');
        await active.call.acceptVideo();
        active.videoEnabled = true;
        active.isVideo = true;
        emitState();
        return snapshotState();
    }

    // ─── Attach an authenticated Browser WebSocket (/ws/call) ────────────────
    function attachWs(ws) {
        clients.add(ws);
        ws._juneSupportsBrowserRelay = false;

        // Send immediate state snapshot so the UI catches any currently ringing/active call.
        wsSendJson(ws, { type: 'voip_state', ...snapshotState() });

        ws.on('message', async (data, isBinary) => {
            if (isBinary || Buffer.isBuffer(data) && data.length > 0 && data[0] >= 1 && data[0] <= 6 && !isLikelyJson(data)) {
                const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
                if (buf.length < 2) return;
                const tag = buf[0];
                if (tag === VOIP_TAG.mic) {
                    pushMicBytes(buf.subarray(1));
                } else if (tag === VOIP_TAG.camera) {
                    pushCameraBytes(buf.subarray(1));
                } else if (tag === VOIP_TAG.relayFromBrowser) {
                    const idLen = buf[1];
                    if (buf.length >= 2 + idLen) {
                        const relayId = buf.subarray(2, 2 + idLen).toString('utf8');
                        const pkt = buf.subarray(2 + idLen);
                        const entry = browserRelays.get(relayId);
                        if (entry) entry.connection.packet(new Uint8Array(pkt.buffer, pkt.byteOffset, pkt.byteLength));
                    }
                }
                return;
            }

            let msg;
            try {
                msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
            } catch (_) {
                return;
            }

            const reply = (payload, err) => {
                if (msg.reqId == null) return;
                wsSendJson(ws, err
                    ? { type: 'reply', reqId: msg.reqId, ok: false, error: err?.message || String(err) }
                    : { type: 'reply', reqId: msg.reqId, ok: true, result: payload }
                );
            };

            try {
                switch (msg.type) {
                    case 'hello':
                        ws._juneSupportsBrowserRelay = Boolean(msg.browserRelay);
                        wsSendJson(ws, { type: 'voip_state', ...snapshotState() });
                        reply(snapshotState());
                        break;
                    case 'ping':
                        wsSendJson(ws, { type: 'pong', ts: Date.now() });
                        break;
                    case 'accept':
                        reply(await acceptCall(msg.callId, { video: !!msg.video }));
                        break;
                    case 'reject':
                        reply(await rejectCall(msg.callId));
                        break;
                    case 'place':
                        reply(await placeCall(msg.jid, { video: !!msg.video }));
                        break;
                    case 'hangup':
                        reply(await hangupCall(msg.callId));
                        break;
                    case 'mute':
                        reply(await setMuted(Boolean(msg.muted), msg.callId));
                        break;
                    case 'start_video':
                        reply(await startVideo(msg.callId));
                        break;
                    case 'stop_video':
                        reply(await stopVideo(msg.callId));
                        break;
                    case 'accept_video':
                        reply(await acceptVideo(msg.callId));
                        break;
                    case 'video_format':
                        if (msg.width > 0 && msg.height > 0 && mods) {
                            videoFormat = { width: Math.min(1280, msg.width | 0), height: Math.min(720, msg.height | 0) };
                            resetVideoInput(mods);
                        }
                        reply({ ok: true });
                        break;
                    case 'keyframe':
                        try { active?.call?.requestKeyframe?.(); } catch (_) {}
                        break;
                    case 'relay_opened': {
                        const entry = browserRelays.get(String(msg.relayId || ''));
                        if (entry && entry.ws === ws) {
                            entry.connection.open(
                                (packet) => sendRelayPacketToBrowser(ws, msg.relayId, packet),
                                () => ws.bufferedAmount || 0
                            );
                        }
                        break;
                    }
                    case 'relay_closed': {
                        const rid = String(msg.relayId || '');
                        const entry = browserRelays.get(rid);
                        if (entry && entry.ws === ws) {
                            browserRelays.delete(rid);
                            if (msg.reason) entry.connection.fail(String(msg.reason));
                            else entry.connection.close();
                        }
                        break;
                    }
                    default:
                        reply(null, new Error(`Unknown call command: ${msg.type}`));
                }
            } catch (err) {
                reply(null, err);
                wsSendJson(ws, { type: 'voip_error', error: err?.message || String(err) });
            }
        });

        const cleanup = () => {
            clients.delete(ws);
            for (const [rid, entry] of browserRelays.entries()) {
                if (entry.ws === ws) {
                    browserRelays.delete(rid);
                    try { entry.connection.fail('Browser call WebSocket disconnected'); } catch (_) {}
                }
            }
        };
        ws.on('close', cleanup);
        ws.on('error', cleanup);
    }

    function isLikelyJson(buf) {
        return buf.length > 0 && (buf[0] === 0x7b || buf[0] === 0x5b); // '{' or '['
    }

    async function destroy() {
        destroyed = true;
        detachSocket();
        try { audioPlayer?.stop?.(true); } catch (_) {}
        try { videoPlayer?.stop?.(true); } catch (_) {}
        try { videoInput?.destroy?.(); } catch (_) {}
        audioPlayer = null;
        videoPlayer = null;
        videoInput = null;
        for (const ws of clients) {
            try { ws.close(); } catch (_) {}
        }
        clients.clear();
        browserRelays.clear();
    }

    return {
        attachSocket,
        detachSocket,
        attachWs,
        snapshotState,
        acceptCall,
        rejectCall,
        placeCall,
        hangupCall,
        setMuted,
        startVideo,
        stopVideo,
        acceptVideo,
        destroy,
        get available() { return available; },
    };
}

module.exports = {
    VOIP_TAG,
    createVoipBridge,
    loadVoipModules,
    createJuneVoipHost,
    detectRelayAuthToken,
    extractCallSignalFromNode,
    normalizeCallEndReason,
    isAndroidSession,
    dialWithIsolatedEvents,
    formatVoipErrorMessage,
};
