'use strict';

// Pure-Node RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push Engine
// Zero external dependencies — uses built-in node:crypto and native fetch() (Node 20+).
// Enables true background Android/Desktop push notifications even when Chrome is completely closed.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function b64uEncode(buf) {
    return Buffer.from(buf)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

function b64uDecode(str) {
    const clean = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4));
    return Buffer.from(clean + pad, 'base64');
}

function generateVapidKeys() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubJwk = publicKey.export({ format: 'jwk' });
    const privJwk = privateKey.export({ format: 'jwk' });
    const uncompressedPub = Buffer.concat([
        Buffer.from([0x04]),
        b64uDecode(pubJwk.x),
        b64uDecode(pubJwk.y),
    ]);
    return {
        publicKey: b64uEncode(uncompressedPub),
        privateJwk: privJwk,
        publicJwk: pubJwk,
    };
}

function loadOrCreateVapid(keysPath, log) {
    // Allow explicit env override (shared across multi-node clusters if operator configures it)
    const envPub = String(process.env.VAPID_PUBLIC_KEY || '').trim();
    const envPriv = String(process.env.VAPID_PRIVATE_KEY || '').trim();
    if (envPub && envPriv) {
        try {
            const pubBytes = b64uDecode(envPub);
            if (pubBytes.length === 65 && pubBytes[0] === 0x04) {
                const x = b64uEncode(pubBytes.subarray(1, 33));
                const y = b64uEncode(pubBytes.subarray(33, 65));
                const privateJwk = { kty: 'EC', crv: 'P-256', x, y, d: envPriv };
                const privateKeyObj = crypto.createPrivateKey({ key: privateJwk, format: 'jwk' });
                return { publicKey: envPub, privateKeyObj };
            }
        } catch (err) {
            log?.warn?.(`[webpush] invalid VAPID env keys (${err?.message}); falling back to local keys`);
        }
    }

    try {
        if (keysPath && fs.existsSync(keysPath)) {
            const raw = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
            if (raw?.publicKey && raw?.privateJwk) {
                const privateKeyObj = crypto.createPrivateKey({ key: raw.privateJwk, format: 'jwk' });
                return { publicKey: raw.publicKey, privateKeyObj };
            }
        }
    } catch (_) {}

    const generated = generateVapidKeys();
    const privateKeyObj = crypto.createPrivateKey({ key: generated.privateJwk, format: 'jwk' });
    if (keysPath) {
        try {
            fs.mkdirSync(path.dirname(keysPath), { recursive: true });
            fs.writeFileSync(keysPath, JSON.stringify({
                publicKey: generated.publicKey,
                privateJwk: generated.privateJwk,
                createdAt: Date.now(),
            }, null, 2), { mode: 0o600 });
        } catch (err) {
            log?.warn?.(`[webpush] could not persist VAPID keys: ${err?.message}`);
        }
    }
    return { publicKey: generated.publicKey, privateKeyObj };
}

/** RFC 8292 ES256 VAPID Authorization header (`vapid t=<jwt>, k=<pub>`). */
function buildVapidAuthHeader(endpoint, { publicKey, privateKeyObj, subject }) {
    const origin = new URL(endpoint).origin;
    const header = b64uEncode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const payload = b64uEncode(JSON.stringify({
        aud: origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: subject || 'mailto:admin@june-mini-web.local',
    }));
    const signingInput = `${header}.${payload}`;
    const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
        key: privateKeyObj,
        dsaEncoding: 'ieee-p1363',
    });
    const jwt = `${signingInput}.${b64uEncode(sig)}`;
    return `vapid t=${jwt}, k=${publicKey}`;
}

/** RFC 8291 + RFC 8188 `aes128gcm` Web Push payload encryption. */
function encryptWebPushPayload(plaintext, uaPublicB64u, authSecretB64u) {
    const uaPublic = b64uDecode(uaPublicB64u);
    const authSecret = b64uDecode(authSecretB64u);
    if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
        throw new Error('Invalid client p256dh public key');
    }
    if (authSecret.length !== 16) {
        throw new Error('Invalid client auth secret');
    }

    const serverEcdh = crypto.createECDH('prime256v1');
    serverEcdh.generateKeys();
    const asPublic = serverEcdh.getPublicKey(); // 65 bytes uncompressed
    const ecdhSecret = serverEcdh.computeSecret(uaPublic); // 32 bytes

    // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, IKM=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, L=32)
    const keyInfo = Buffer.concat([
        Buffer.from('WebPush: info\0', 'utf8'),
        uaPublic,
        asPublic,
    ]);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));

    // RFC 8188 Section 2.2-2.3: derive CEK (16 bytes) and Nonce (12 bytes) using random 16-byte salt
    const salt = crypto.randomBytes(16);
    const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
    const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

    // Record delimiter 0x02 marks final record
    const input = Buffer.concat([
        Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8'),
        Buffer.from([0x02]),
    ]);
    const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
    const ciphertext = Buffer.concat([cipher.update(input), cipher.final(), cipher.getAuthTag()]);

    // RFC 8188 header: salt (16) || rs (4, uint32BE) || idlen (1) || keyid (65)
    const rsBuf = Buffer.alloc(4);
    rsBuf.writeUInt32BE(4096, 0);
    return Buffer.concat([salt, rsBuf, Buffer.from([asPublic.length]), asPublic, ciphertext]);
}

function createWebPushManager({ storeDir, vapidPath, subject, log, fetchImpl } = {}) {
    const keysPath = vapidPath || (storeDir ? path.join(storeDir, 'vapid-keys.json') : null);
    const subsPath = storeDir ? path.join(storeDir, 'push-subscriptions.json') : null;
    const vapid = loadOrCreateVapid(keysPath, log);
    const vapidSubject = subject || process.env.VAPID_SUBJECT || 'mailto:admin@june-mini-web.local';
    const doFetch = fetchImpl || globalThis.fetch;

    const subscriptions = new Map(); // endpoint -> { endpoint, keys: { p256dh, auth }, prefs, updatedAt }

    // Load persisted subscriptions on boot
    if (subsPath) {
        try {
            if (fs.existsSync(subsPath)) {
                const arr = JSON.parse(fs.readFileSync(subsPath, 'utf8'));
                if (Array.isArray(arr)) {
                    for (const s of arr) {
                        if (s?.endpoint && s?.keys?.p256dh && s?.keys?.auth) {
                            subscriptions.set(s.endpoint, s);
                        }
                    }
                }
            }
        } catch (_) {}
    }

    function persist() {
        if (!subsPath) return;
        try {
            fs.mkdirSync(path.dirname(subsPath), { recursive: true });
            fs.writeFileSync(subsPath, JSON.stringify(Array.from(subscriptions.values()), null, 2), { mode: 0o600 });
        } catch (_) {}
    }

    function subscribe(sub, prefs = null) {
        const endpoint = String(sub?.endpoint || '').trim();
        const p256dh = String(sub?.keys?.p256dh || '').trim();
        const auth = String(sub?.keys?.auth || '').trim();
        if (!endpoint || !/^https?:\/\//i.test(endpoint)) {
            throw new Error('Invalid push subscription endpoint');
        }
        if (b64uDecode(p256dh).length !== 65 || b64uDecode(auth).length !== 16) {
            throw new Error('Invalid push subscription keys');
        }
        // Cap per-tenant devices to 15 (prune oldest)
        if (!subscriptions.has(endpoint) && subscriptions.size >= 15) {
            const oldestKey = subscriptions.keys().next().value;
            if (oldestKey) subscriptions.delete(oldestKey);
        }
        const prev = subscriptions.get(endpoint);
        subscriptions.set(endpoint, {
            endpoint,
            keys: { p256dh, auth },
            prefs: prefs && typeof prefs === 'object' ? prefs : (prev?.prefs || null),
            updatedAt: Date.now(),
        });
        persist();
        return subscriptions.size;
    }

    function unsubscribe(endpoint) {
        const key = String(endpoint || '').trim();
        const removed = key ? subscriptions.delete(key) : false;
        if (removed) persist();
        return removed;
    }

    function updatePrefs(endpoint, prefs) {
        const key = String(endpoint || '').trim();
        const entry = key ? subscriptions.get(key) : null;
        if (!entry || !prefs || typeof prefs !== 'object') return false;
        entry.prefs = prefs;
        entry.updatedAt = Date.now();
        persist();
        return true;
    }

    async function sendOne(sub, payloadObj, { ttl = 300, urgency = 'high', topic = '' } = {}) {
        if (typeof doFetch !== 'function') {
            return { ok: false, status: 0, error: 'fetch unavailable' };
        }
        const body = encryptWebPushPayload(JSON.stringify(payloadObj), sub.keys.p256dh, sub.keys.auth);
        const authHeader = buildVapidAuthHeader(sub.endpoint, {
            publicKey: vapid.publicKey,
            privateKeyObj: vapid.privateKeyObj,
            subject: vapidSubject,
        });
        const headers = {
            'Authorization': authHeader,
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'aes128gcm',
            'Content-Length': String(body.length),
            'TTL': String(Math.max(10, Math.min(86400, Number(ttl) || 300))),
            'Urgency': urgency || 'high',
        };
        if (topic) {
            headers['Topic'] = String(topic).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
        }
        try {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 12000);
            let res;
            try {
                res = await doFetch(sub.endpoint, { method: 'POST', headers, body, signal: ac.signal });
            } finally {
                clearTimeout(timer);
            }
            if (res.status === 404 || res.status === 410) {
                subscriptions.delete(sub.endpoint);
                persist();
                return { ok: false, status: res.status, gone: true };
            }
            return { ok: res.status >= 200 && res.status < 300, status: res.status };
        } catch (err) {
            return { ok: false, status: 0, error: err?.message || String(err) };
        }
    }

    function allowedByPrefs(sub, kind, notify) {
        if (kind === 'dismiss') return true;
        const p = sub?.prefs;
        if (!p || typeof p !== 'object') return true;
        if (kind === 'calls') return p.calls !== false;
        if (kind === 'updates') return Boolean(notify?.subscribed) || p.status !== false;
        if (kind === 'message') {
            const isGroup = Boolean(notify?.isGroup);
            if (isGroup && p.groups === false) return false;
            if (!isGroup && p.messages === false) return false;
            if (notify?.isReaction) {
                if (isGroup && p.groupReactions === false) return false;
                if (!isGroup && p.messageReactions === false) return false;
            }
        }
        return true;
    }

    async function sendNotification(kind, notify, opts = {}) {
        if (!subscriptions.size) return { sent: 0, failed: 0 };
        const targets = Array.from(subscriptions.values());
        let sent = 0;
        let failed = 0;
        await Promise.all(targets.map(async (sub) => {
            if (!opts.force && !allowedByPrefs(sub, kind, notify)) return;
            const hidePreview = sub?.prefs && sub.prefs.preview === false;
            const payload = buildPushPayload(kind, notify, hidePreview);
            if (!payload) return;
            const r = await sendOne(sub, payload, {
                ttl: kind === 'calls' ? 35 : (kind === 'dismiss' ? 120 : 300),
                urgency: ((kind === 'updates' && !notify?.subscribed) || kind === 'dismiss' || payload.silent) ? 'normal' : 'high',
                topic: payload.tag || '',
            });
            if (r.ok) sent++;
            else failed++;
        }));
        return { sent, failed };
    }

    return {
        publicKey: vapid.publicKey,
        subscribe,
        unsubscribe,
        updatePrefs,
        sendOne,
        sendNotification,
        count: () => subscriptions.size,
        listEndpoints: () => Array.from(subscriptions.keys()),
    };
}

function buildPushPayload(kind, notify, hidePreview = false) {
    if (!notify || typeof notify !== 'object') return null;
    if (kind === 'test') {
        return {
            title: notify.title || 'June Chat',
            body: notify.body || 'Background Web Push is active — works even when your browser is closed!',
            tag: `june-push-test-${Date.now()}`,
            icon: '/icon-192.png',
            badge: '/badge-96.png',
            isCall: false,
            data: { jid: '', tab: '' },
        };
    }
    if (kind === 'calls') {
        if (!notify.incoming || !notify.jid) return null;
        const title = notify.name || String(notify.jid).split('@')[0];
        return {
            title,
            body: notify.isVideo ? 'Incoming video call' : 'Incoming voice call',
            tag: `june-call-${notify.id || notify.jid}`,
            icon: '/icon-192.png',
            badge: '/badge-96.png',
            isCall: true,
            data: { jid: notify.jid, name: title, isGroup: false, tab: '' },
        };
    }
    if (kind === 'updates') {
        if (!notify.sender || notify.hidden) return null;
        const title = notify.name || String(notify.sender).split('@')[0];
        const body = hidePreview ? 'New status update' : (notify.preview || 'Posted a new status update');
        return {
            title: `${title} · Status`,
            body,
            tag: `june-status-${notify.sender}`,
            icon: '/icon-192.png',
            badge: '/badge-96.png',
            isCall: false,
            data: { jid: '', name: title, isGroup: false, tab: 'updates' },
        };
    }
    if (kind === 'dismiss') {
        const jid = String(notify.jid || '');
        const tag = String(notify.tag || (jid ? `june-msg-${jid}` : ''));
        if (!jid && !tag) return null;
        return {
            action: 'dismiss',
            tag,
            data: { jid, tab: String(notify.tab || '') },
        };
    }
    if (kind === 'message') {
        if (!notify.jid || notify.muted || notify.archived || notify.isChannel) return null;
        const title = notify.name || String(notify.jid).split('@')[0];
        const isGroup = Boolean(notify.isGroup);
        const isEdit = Boolean(notify.isEdit);
        let body = notify.isReaction ? 'New reaction' : (isEdit ? 'Edited message' : 'New message');
        if (!hidePreview && notify.preview) {
            body = (isGroup && notify.sender) ? `${notify.sender}: ${notify.preview}` : notify.preview;
        }
        return {
            title,
            body,
            tag: `june-msg-${notify.jid}`,
            icon: '/icon-192.png',
            badge: '/badge-96.png',
            isCall: false,
            isEdit,
            silent: isEdit,
            data: { jid: notify.jid, name: title, isGroup, tab: '' },
        };
    }
    return null;
}

module.exports = {
    createWebPushManager,
    encryptWebPushPayload,
    buildVapidAuthHeader,
    generateVapidKeys,
    b64uEncode,
    b64uDecode,
};
