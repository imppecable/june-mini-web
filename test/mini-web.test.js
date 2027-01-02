'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { startServer } = require('../index');
const { createSyncActionLogger } = require('../src/sessionManager');

function createMockSocketFactory() {
    const sockets = new Map(); // phone -> mockSock

    const factory = async ({ phone, authDir, onSyncAction }) => {
        fs.mkdirSync(authDir, { recursive: true });
        const ev = new EventEmitter();
        const ws = new EventEmitter();
        const sent = [];
        const readCalls = [];
        const interceptLogger = typeof onSyncAction === 'function'
            ? createSyncActionLogger(onSyncAction).child({ class: 'baileys' })
            : null;
        const sock = {
            ev,
            ws,
            user: null,
            authState: { creds: { registered: false } },
            sent,
            readCalls,
            emitSyncAction(syncAction, id = '') {
                interceptLogger?.debug({ syncAction, id }, 'unprocessable update');
            },
            async requestPairingCode(num) {
                return `AB12CD${String(num).slice(-2)}`;
            },
            async sendMessage(jid, content, opts) {
                const msg = {
                    key: { id: `SENT_${sent.length + 1}`, remoteJid: jid, fromMe: true },
                    message: { conversation: content.text || '' },
                    messageTimestamp: Math.floor(Date.now() / 1000),
                };
                sent.push({ jid, content, opts, msg });
                return msg;
            },
            async readMessages(keys) {
                readCalls.push(keys);
            },
            async groupFetchAllParticipating() { return {}; },
            async fetchBlocklist() { return []; },
            end() { sock.ended = true; },
        };
        const saveCreds = async () => {
            fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify({ registered: true, phone }));
        };
        sockets.set(phone, sock);
        return { sock, state: sock.authState, saveCreds };
    };

    return { factory, sockets };
}

function extractCookieHeader(res, prevCookie = '') {
    const jar = new Map();
    for (const part of String(prevCookie || '').split(';')) {
        const idx = part.indexOf('=');
        if (idx > 0) jar.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
        const first = sc.split(';')[0];
        const idx = first.indexOf('=');
        if (idx <= 0) continue;
        const k = first.slice(0, idx).trim();
        const v = first.slice(idx + 1).trim();
        if (!v || /Max-Age=0/i.test(sc)) jar.delete(k);
        else jar.set(k, v);
    }
    return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

async function reqJson(base, urlPath, { method = 'GET', body, cookie = '', headers = {} } = {}) {
    const res = await fetch(`${base}${urlPath}`, {
        method,
        redirect: 'manual',
        headers: {
            ...(body != null ? { 'Content-Type': 'application/json' } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
            ...headers,
        },
        body: body != null ? JSON.stringify(body) : undefined,
    });
    const nextCookie = extractCookieHeader(res, cookie);
    let json = null;
    try { json = await res.json(); } catch (_) {}
    return { status: res.status, headers: res.headers, json, cookie: nextCookie };
}

test('1. Multi-tenant isolation, pairing code flow, login/logout & zero cross-user leakage', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-t1-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: dir,
        adminPassword: 'super-secret-admin',
        maxSessions: 10,
        pairRateIpMax: 20,
        pairRatePhoneMax: 10,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        // Unauthenticated requests are strictly blocked
        const unauthApi = await reqJson(base, '/api/chats');
        assert.equal(unauthApi.status, 401);
        const unauthChat = await reqJson(base, '/chat');
        assert.equal(unauthChat.status, 302);
        assert.equal(unauthChat.headers.get('location'), '/login');

        // Pair User A & User B
        const pairA = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone: '2348011112222', password: 'alpha-password' },
        });
        assert.equal(pairA.status, 200);
        assert.equal(pairA.json.ok, true);
        assert.match(pairA.json.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
        let cookieA = ''; // claimed after WhatsApp confirms pairing

        const pairB = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone: '254712345678', password: 'bravo-password' },
        });
        assert.equal(pairB.status, 200);
        assert.equal(pairB.json.ok, true);
        let cookieB = ''; // claimed after WhatsApp confirms pairing

        // Simulate WhatsApp confirming both connections
        const sockA = mock.sockets.get('2348011112222');
        const sockB = mock.sockets.get('254712345678');
        sockA.user = { id: '2348011112222:1@s.whatsapp.net', name: 'Alice' };
        sockA.authState.creds.registered = true;
        sockA.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${'2348011112222'}`, { headers: { 'x-pair-token': pairA.json.pairToken } }); cookieA = claim.cookie; }

        sockB.user = { id: '254712345678:2@s.whatsapp.net', name: 'Bob' };
        sockB.authState.creds.registered = true;
        sockB.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${'254712345678'}`, { headers: { 'x-pair-token': pairB.json.pairToken } }); cookieB = claim.cookie; }

        // Poll confirms connected
        const pollA = await reqJson(base, '/api/hub/pair/2348011112222');
        assert.equal(pollA.json.connected, true);

        // Inject private messages into each tenant's socket
        const nowSec = Math.floor(Date.now() / 1000);
        sockA.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'A_MSG_1', remoteJid: '2348099990001@s.whatsapp.net', fromMe: false },
                message: { conversation: 'Top secret note for Alice' },
                messageTimestamp: nowSec,
                pushName: 'Alice Friend',
            }],
        });
        sockB.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'B_MSG_1', remoteJid: '254799990002@s.whatsapp.net', fromMe: false },
                message: { conversation: 'Private chat only for Bob' },
                messageTimestamp: nowSec,
                pushName: 'Bob Friend',
            }],
        });

        // User A only sees Alice's chat — NEVER Bob's!
        const chatsA = await reqJson(base, '/api/chats', { cookie: cookieA });
        assert.equal(chatsA.status, 200);
        assert.ok(chatsA.json.chats.some((c) => c.jid === '2348099990001@s.whatsapp.net'));
        assert.equal(chatsA.json.chats.some((c) => c.jid === '254799990002@s.whatsapp.net'), false);

        // User B only sees Bob's chat — NEVER Alice's!
        const chatsB = await reqJson(base, '/api/chats', { cookie: cookieB });
        assert.equal(chatsB.status, 200);
        assert.ok(chatsB.json.chats.some((c) => c.jid === '254799990002@s.whatsapp.net'));
        assert.equal(chatsB.json.chats.some((c) => c.jid === '2348099990001@s.whatsapp.net'), false);

        // Logout User A revokes only User A's cookie; User B remains logged in
        const outA = await reqJson(base, '/api/logout', { method: 'POST', cookie: cookieA });
        assert.equal(outA.status, 200);
        const afterOutA = await reqJson(base, '/api/chats', { cookie: cookieA });
        assert.equal(afterOutA.status, 401);
        const stillB = await reqJson(base, '/api/chats', { cookie: cookieB });
        assert.equal(stillB.status, 200);

        // User A can sign back in via /api/hub/login (phone + password)
        const badLogin = await reqJson(base, '/api/hub/login', {
            method: 'POST',
            body: { phone: '2348011112222', password: 'wrong' },
        });
        assert.equal(badLogin.status, 401);

        const goodLogin = await reqJson(base, '/api/hub/login', {
            method: 'POST',
            body: { phone: '2348011112222', password: 'alpha-password' },
        });
        assert.equal(goodLogin.status, 200);
        const reloggedChatsA = await reqJson(base, '/api/chats', { cookie: goodLogin.cookie });
        assert.equal(reloggedChatsA.status, 200);
        assert.ok(reloggedChatsA.json.chats.some((c) => c.jid === '2348099990001@s.whatsapp.net'));
    } finally {
        await srv.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('2. Public pairing IP rate limiting, MAX_SESSIONS capacity cap & Admin controls', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-t2-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: dir,
        adminPassword: 'admin-pass-123',
        maxSessions: 1,
        pairRateIpMax: 2,
        pairRateIpWindowSec: 60,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        // 1st pairing succeeds (fills the 1 slot)
        const p1 = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            headers: { 'x-forwarded-for': '203.0.113.10' },
            body: { phone: '2348010000001' },
        });
        assert.equal(p1.status, 200);
        assert.ok(p1.json.generatedPassword, 'auto-generates WebChat password when omitted');

        // 2nd pairing from a DIFFERENT IP hits MAX_SESSIONS=1 -> 503
        const capHit = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            headers: { 'x-forwarded-for': '203.0.113.11' },
            body: { phone: '2348010000002' },
        });
        assert.equal(capHit.status, 503);

        // 2nd & 3rd requests from IP 203.0.113.10 hit IP rate limit (max=2) -> 429 with Retry-After
        await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            headers: { 'x-forwarded-for': '203.0.113.10' },
            body: { phone: '2348010000003' },
        });
        const rateHit = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            headers: { 'x-forwarded-for': '203.0.113.10' },
            body: { phone: '2348010000004' },
        });
        assert.equal(rateHit.status, 429);
        assert.ok(Number(rateHit.headers.get('retry-after')) >= 1);

        // Admin auth required
        const noAdmin = await reqJson(base, '/api/admin/stats');
        assert.equal(noAdmin.status, 401);

        const adminLogin = await reqJson(base, '/api/admin/login', {
            method: 'POST',
            body: { password: 'admin-pass-123' },
        });
        assert.equal(adminLogin.status, 200);
        const adminCookie = adminLogin.cookie;

        // Admin enables maintenance mode & raises maxSessions to 5
        const upd = await reqJson(base, '/api/admin/settings', {
            method: 'POST',
            cookie: adminCookie,
            body: { maintenance: true, maxSessions: 5 },
        });
        assert.equal(upd.status, 200);
        assert.equal(upd.json.maintenance, true);
        assert.equal(upd.json.maxSessions, 5);

        // Public status reflects maintenance mode & pairing is blocked with 503
        const hubSt = await reqJson(base, '/api/hub/status');
        assert.equal(hubSt.json.maintenance, true);
        const maintBlocked = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            headers: { 'x-forwarded-for': '203.0.113.99' },
            body: { phone: '2348010000005' },
        });
        assert.equal(maintBlocked.status, 503);

        // Admin deletes session 2348010000001
        const del = await reqJson(base, '/api/admin/sessions/2348010000001?wipeUser=1', {
            method: 'DELETE',
            cookie: adminCookie,
        });
        assert.equal(del.status, 200);

        const statsAfter = await reqJson(base, '/api/admin/stats', { cookie: adminCookie });
        assert.equal(statsAfter.json.local.activeSessions, 0);
    } finally {
        await srv.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('3. QR pairing promotion, Mini-Bot commands (.ping, .menu, .mode, .autostatus, .antidelete) & Multi-Node Cluster routing', async () => {
    const dirNode = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-node-'));
    const dirCoord = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-coord-'));
    const mockNode = createMockSocketFactory();
    const mockCoord = createMockSocketFactory();

    const worker = await startServer({
        port: 0,
        host: '127.0.0.1',
        nodeId: 'Node-S2',
        dataDir: dirNode,
        maxSessions: 50,
        clusterSecret: 'cluster-key-xyz',
        socketFactory: mockNode.factory,
        silent: true,
        bootSaved: false,
    });
    const workerUrl = `http://127.0.0.1:${worker.port}`;

    const coord = await startServer({
        port: 0,
        host: '127.0.0.1',
        nodeId: 'Node-S1',
        dataDir: dirCoord,
        maxSessions: 5,
        clusterNodes: [workerUrl],
        clusterSecret: 'cluster-key-xyz',
        pairRateIpMax: 20,
        socketFactory: mockCoord.factory,
        silent: true,
        bootSaved: false,
    });
    const coordUrl = `http://127.0.0.1:${coord.port}`;

    try {
        // Cluster summary aggregates both S1 (5) and S2 (50) -> 55 capacity, 2 online nodes!
        const st = await reqJson(coordUrl, '/api/hub/status');
        assert.equal(st.status, 200);
        assert.equal(st.json.onlineNodes, 2);
        assert.equal(st.json.totalCapacity, 55);

        // New pairing picks Node-S2 (50 free slots > 5 free slots on Node-S1)!
        const routed = await reqJson(coordUrl, '/api/hub/pair', {
            method: 'POST',
            body: { phone: '2348055551234', password: 'node2-password' },
        });
        assert.equal(routed.status, 200);
        assert.equal(routed.json.nodeId, 'Node-S2');
        assert.ok(mockNode.sockets.has('2348055551234'), 'pairing socket created on remote worker Node-S2');

        // Exercise Mini-Bot commands on Node-S2 session!
        const sock = mockNode.sockets.get('2348055551234');
        sock.user = { id: '2348055551234:1@s.whatsapp.net', name: 'Tester' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });

        const friendJid = '2348090001111@s.whatsapp.net';
        const nowSec = Math.floor(Date.now() / 1000);

        // Non-owner .ping ignored in default private mode
        const beforeNonOwner = sock.sent.length;
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'CMD_NO_1', remoteJid: friendJid, fromMe: false },
                message: { conversation: '.ping' },
                messageTimestamp: nowSec,
            }],
        });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(sock.sent.length, beforeNonOwner, 'private mode ignores non-owner commands');

        // Owner .ping, .up/.uptime, .alive, .menu, .help, .help up, .antidelete, .autostatus on, .mode public all work!
        const { fromSerifBoldItalic } = require('../src/miniBot');
        sock.ev.emit('messages.upsert', {
            messages: [
                { key: { id: 'CMD_1', remoteJid: friendJid, fromMe: true }, message: { conversation: '.ping' }, messageTimestamp: nowSec },
                { key: { id: 'CMD_UP', remoteJid: friendJid, fromMe: true }, message: { conversation: '.up' }, messageTimestamp: nowSec },
                { key: { id: 'CMD_ALIVE', remoteJid: friendJid, fromMe: true }, message: { conversation: '.alive' }, messageTimestamp: nowSec },
                { key: { id: 'CMD_MENU', remoteJid: friendJid, fromMe: true }, message: { conversation: '.menu' }, messageTimestamp: nowSec },
                { key: { id: 'CMD_HELP', remoteJid: friendJid, fromMe: true }, message: { conversation: '.help' }, messageTimestamp: nowSec },
                { key: { id: 'CMD_HELP_UP', remoteJid: friendJid, fromMe: true }, message: { conversation: '.help up' }, messageTimestamp: nowSec },
                { key: { id: 'CMD_PANEL', remoteJid: friendJid, fromMe: true }, message: { conversation: '.antidelete' }, messageTimestamp: nowSec },
                { key: { id: 'CMD_2', remoteJid: friendJid, fromMe: true }, message: { conversation: '.autostatus on' }, messageTimestamp: nowSec + 1 },
                { key: { id: 'CMD_3', remoteJid: friendJid, fromMe: true }, message: { conversation: '.antidelete on' }, messageTimestamp: nowSec + 2 },
                { key: { id: 'CMD_4', remoteJid: friendJid, fromMe: true }, message: { conversation: '.mode public' }, messageTimestamp: nowSec + 3 },
            ],
        });
        await new Promise((r) => setTimeout(r, 100));
        const sentTexts = sock.sent.map((s) => String(s.content.text || s.content.caption || ''));
        const plainTexts = sentTexts.map((t) => fromSerifBoldItalic(t));
        assert.ok(sentTexts.some((t) => /🔹/.test(t) && /𝒔𝒑𝒆𝒆𝒅:/.test(t)), '.ping uses June-X Ultra edit speed style in Bold Italic Serif');
        assert.ok(sentTexts.some((t) => /⏰/.test(t) && /𝑹𝒖𝒏𝒏𝒊𝒏𝒈 𝒐𝒏/.test(t) && /𝑴𝒆𝒎𝒐𝒓𝒚:/.test(t)), '.up / .uptime uses June-X Ultra style in Bold Italic Serif');
        assert.ok(sentTexts.some((t) => /𝑩𝒐𝒕 𝒊𝒔 𝒐𝒏𝒍𝒊𝒏𝒆\./.test(t) && /⏱️/.test(t)), '.alive uses June-X Ultra style in Bold Italic Serif');
        const menuSent = sock.sent.find((s) => String(s.content.caption || s.content.text || '').includes('┏━━❐◈'));
        assert.ok(menuSent && Buffer.isBuffer(menuSent.content.image) && menuSent.content.image.length > 10000, '.menu attaches the June Web banner image');
        assert.ok(String(menuSent.content.caption || '').includes(`┗❐\n${String.fromCharCode(8206).repeat(4001)}\n`), '.menu inserts WhatsApp readmore right below the header box');
        assert.ok(/𝑮𝑬𝑵𝑬𝑹𝑨𝑳-𝑪𝑴𝑫/.test(menuSent.content.caption || '') && /┃◈𝒖𝒑𝒕𝒊𝒎𝒆/.test(menuSent.content.caption || ''), '.menu uses June-X Ultra header + includes uptime');
        assert.ok(plainTexts.some((t) => /Commands \(\d+\)/.test(t) && /\.uptime - /.test(t)), '.help lists all commands in June-X Ultra style');
        assert.ok(plainTexts.some((t) => /\*\.uptime\*/.test(t) && /Aliases:.*\.up/.test(t)), '.help up shows .uptime usage & aliases');
        assert.ok(plainTexts.some((t) => /Anti-Delete: \*❌ OFF\*/.test(t)), '.antidelete shows June-X Ultra status');
        assert.ok(plainTexts.some((t) => /Auto Status View turned ON/i.test(t)), '.autostatus on uses June-X Ultra reply');
        assert.ok(plainTexts.some((t) => /Anti-Delete is \*ON\*/i.test(t)), '.antidelete on uses June-X Ultra reply');
        assert.ok(plainTexts.some((t) => /Bot mode changed to PUBLIC/i.test(t)), '.mode public uses June-X Ultra reply');

        // Auto-status marks incoming status@broadcast read
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'ST_AUTO_1', remoteJid: 'status@broadcast', participant: friendJid, fromMe: false },
                message: { conversation: 'Hello status' },
                messageTimestamp: nowSec + 4,
            }],
        });
        await new Promise((r) => setTimeout(r, 40));
        assert.ok(sock.readCalls.flat().some((k) => k.id === 'ST_AUTO_1'), 'autostatus sent read receipt');

        // Anti-delete recovers deleted message to self-chat
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'DEL_TARGET_1', remoteJid: friendJid, fromMe: false },
                message: { conversation: 'Oops secret message' },
                messageTimestamp: nowSec + 5,
                pushName: 'Friend',
            }],
        });
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'DEL_REV_1', remoteJid: friendJid, fromMe: false },
                message: { protocolMessage: { type: 0, key: { id: 'DEL_TARGET_1', remoteJid: friendJid, fromMe: false } } },
                messageTimestamp: nowSec + 6,
            }],
        });
        await new Promise((r) => setTimeout(r, 60));
        assert.ok(
            sock.sent.some((s) => s.jid === '2348055551234@s.whatsapp.net' && /Oops secret message/.test(s.content.text)),
            'anti-delete forwarded original text to self-chat'
        );

        // QR pairing flow on local Node-S1
        const qrPromise = reqJson(coordUrl, '/api/hub/qr', {
            method: 'POST',
            body: { password: 'qr-user-pass' },
        });
        // Wait a tick for mock socket to be created, then emit QR!
        await new Promise((r) => setTimeout(r, 40));
        const qrKey = [...mockCoord.sockets.keys()].find((k) => k.startsWith('qr-'));
        assert.ok(qrKey, 'QR temporary socket started');
        const qrSock = mockCoord.sockets.get(qrKey);
        qrSock.ev.emit('connection.update', { qr: 'MOCK_WHATSAPP_QR_PAYLOAD_12345' });

        const qrRes = await qrPromise;
        assert.equal(qrRes.status, 200);
        assert.ok(qrRes.json.qrDataUrl.startsWith('data:image/png;base64,'));

        // Simulate user scanning QR
        qrSock.user = { id: '2348066667777:3@s.whatsapp.net', name: 'QR User' };
        qrSock.ev.emit('connection.update', { connection: 'open' });
        await new Promise((r) => setTimeout(r, 80));

        const qrPoll = await reqJson(coordUrl, `/api/hub/qr/${qrRes.json.qrId}`);
        assert.equal(qrPoll.status, 200);
        assert.equal(qrPoll.json.status, 'connected');
        assert.equal(qrPoll.json.phone, '2348066667777');
        assert.ok(qrPoll.cookie.includes('june_mini_session='), 'auto-logged in after QR scan');
    } finally {
        await coord.stop();
        await worker.stop();
        fs.rmSync(dirNode, { recursive: true, force: true });
        fs.rmSync(dirCoord, { recursive: true, force: true });
    }
});

test('4. Persistent LID<->PN seeding, live incoming/outgoing call cards, no stale preview & presence/blocklist parity', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-calls-'));
    const phone = '2349127747465';
    const peerPn = '2347055334594@s.whatsapp.net';
    const peerLid = '199887766554433@lid';

    // Pre-seed Baileys' auth/lid-mapping file to simulate a panel restart with an existing session!
    const authDir = path.join(tmpDir, 'sessions', phone, 'auth');
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify({ registered: true, me: { id: `${phone}:1@s.whatsapp.net`, lid: '111222333444@lid' } }));
    fs.writeFileSync(path.join(authDir, 'lid-mapping-199887766554433_reverse.json'), JSON.stringify('2347055334594'));

    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: tmpDir,
        maxSessions: 10,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: true,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        srv.authStore.upsertUser(phone, 'calltest123');
        const login = await reqJson(base, '/api/hub/login', {
            method: 'POST',
            body: { phone, password: 'calltest123' },
        });
        assert.equal(login.status, 200);
        const cookie = login.cookie;

        const sock = mock.sockets.get(phone);
        assert.ok(sock, 'saved session booted');
        sock.user = { id: `${phone}:1@s.whatsapp.net`, lid: '111222333444@lid', name: 'Israel' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });

        const t1 = Math.floor(Date.now() / 1000) - 600;
        const t2 = Math.floor(Date.now() / 1000) - 300;
        const t3 = Math.floor(Date.now() / 1000) - 60;
        const t4 = Math.floor(Date.now() / 1000);

        // Older message "Pele" + newer message "Call me" under PN
        sock.ev.emit('messages.upsert', {
            messages: [
                { key: { id: 'M_PELE', remoteJid: peerPn, fromMe: false }, message: { conversation: 'Pele' }, messageTimestamp: t1, pushName: 'Brother Tosin' },
                { key: { id: 'M_CALLME', remoteJid: peerPn, fromMe: false }, message: { conversation: 'Call me' }, messageTimestamp: t2, pushName: 'Brother Tosin' },
            ],
        });

        // Outgoing unanswered voice call (green "Voice call · No answer" card!)
        sock.ev.emit('call', [{
            id: 'OUT_CALL_1',
            chatId: peerLid,
            from: `${phone}@s.whatsapp.net`,
            status: 'offer',
            isVideo: false,
            date: new Date(t3 * 1000),
        }]);
        sock.ev.emit('call', [{
            id: 'OUT_CALL_1',
            chatId: peerLid,
            from: `${phone}@s.whatsapp.net`,
            status: 'timeout',
            isVideo: false,
            date: new Date(t3 * 1000),
        }]);

        // Live incoming missed voice call arriving ONLY under @lid (no callerPn!)
        sock.ev.emit('call', [{
            id: 'IN_CALL_2',
            chatId: peerLid,
            from: peerLid,
            status: 'offer',
            isVideo: false,
            date: new Date(t4 * 1000),
        }]);
        // Immediately while ringing, in-chat "Voice call · Ringing" card MUST appear in web!
        const msgsRinging = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peerPn)}`, { cookie });
        const liveCard = (msgsRinging.json.messages || []).find((m) => m.id === 'CALL-IN_CALL_2');
        assert.ok(liveCard && liveCard.callLog, 'live ringing call card appears immediately on offer');
        assert.equal(liveCard.callLog.outcome, 'ringing');
        assert.equal(liveCard.callLog.missed, false);

        sock.ev.emit('call', [{
            id: 'IN_CALL_2',
            chatId: peerLid,
            from: peerLid,
            status: 'terminate',
            isVideo: false,
            date: new Date(t4 * 1000),
        }]);

        // Preview-less chats.update (must NOT revert preview back to stale "Pele"!)
        sock.ev.emit('chats.update', [{ id: peerLid, conversationTimestamp: t4 + 1 }]);

        // Verify presence & blocklist event shapes work cleanly
        sock.ev.emit('presence.update', { id: peerPn, presences: { [peerPn]: { lastKnownPresence: 'available' } } });
        sock.ev.emit('blocklist.set', { blocklist: [] });

        // 1. Inside Brother Tosin's PN chat, BOTH call cards appear!
        const msgs = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peerPn)}`, { cookie });
        assert.equal(msgs.status, 200);
        const callCards = (msgs.json.messages || []).filter((m) => m.callLog);
        assert.equal(callCards.length, 2, 'both outgoing unanswered and incoming missed call cards appear inside PN chat');
        assert.ok(callCards.some((m) => m.callLog.outcome === 'missed' && m.callLog.direction === 'incoming'));
        assert.ok(callCards.some((m) => m.callLog.outcome === 'no answer' && m.callLog.direction === 'outgoing'));

        // 2. Chat list shows ONE merged Brother Tosin row with "📞 Missed voice call" (never stale "Pele"!)
        const chats = await reqJson(base, '/api/chats', { cookie });
        assert.equal(chats.status, 200);
        const tosinRows = (chats.json.chats || []).filter((c) => c.jid === peerPn || c.jid === peerLid);
        assert.equal(tosinRows.length, 1, 'LID and PN merged into a single chat row');
        assert.equal(tosinRows[0].jid, peerPn);
        assert.ok(tosinRows[0].preview.includes('Missed voice call'), `chat preview shows missed call, got: ${tosinRows[0].preview}`);

        // 3. Calls tab lists both calls under peerPn!
        const calls = await reqJson(base, '/api/calls', { cookie });
        assert.equal(calls.status, 200);
        assert.ok((calls.json.calls || []).filter((c) => c.jid === peerPn).length >= 2);

        // 3b. Answered incoming call (ringing -> accepted_elsewhere -> App-State callLogAction 22 min)
        //     AND answered outgoing call placed directly from primary phone (App-State callLogAction 41 sec)!
        const t5 = t4 + 10;
        const t6 = t5 + 1380;
        sock.ev.emit('call', [{
            id: 'IN_ANS_22M',
            chatId: peerLid,
            from: peerLid,
            status: 'offer',
            isVideo: false,
            date: new Date(t5 * 1000),
        }]);
        sock.ws.emit('CB:call', {
            tag: 'call',
            attrs: { from: `${phone}@s.whatsapp.net`, t: String(t5 + 3) },
            content: [{ tag: 'terminate', attrs: { 'call-id': 'IN_ANS_22M', 'call-creator': peerLid, reason: 'accepted_elsewhere' } }],
        });
        sock.ev.emit('call', [{
            id: 'IN_ANS_22M',
            chatId: `${phone}@s.whatsapp.net`,
            from: peerLid,
            status: 'terminate',
            isVideo: false,
            date: new Date((t5 + 3) * 1000),
        }]);
        // Live card immediately stops ringing and shows answered call before hangup:
        const msgsMidCall = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peerPn)}`, { cookie });
        const midCard = (msgsMidCall.json.messages || []).find((m) => m.id === 'CALL-IN_ANS_22M');
        assert.ok(midCard && midCard.callLog, 'answered incoming call card exists immediately on accepted_elsewhere');
        assert.equal(midCard.callLog.outcome, 'answered_elsewhere');
        assert.equal(midCard.callLog.direction, 'incoming');

        // 22 min later, primary phone pushes SyncActionValue.callLogAction with duration: 1320 (22 min):
        sock.emitSyncAction({
            index: ['call_log', peerPn, 'IN_ANS_22M'],
            syncAction: {
                value: {
                    timestamp: (t5 + 1320) * 1000,
                    callLogAction: {
                        callLogRecord: {
                            callId: 'IN_ANS_22M',
                            callCreatorJid: peerPn,
                            isIncoming: true,
                            isVideo: false,
                            callResult: 0, // CONNECTED
                            startTime: t5,
                            duration: 1320,
                        },
                    },
                },
            },
        });

        // Outgoing call placed directly from primary phone (NO live <offer> stanza) -> 41 sec callLogAction:
        sock.emitSyncAction({
            index: ['call_log', 'OUT_ANS_41S'],
            syncAction: {
                value: {
                    timestamp: (t6 + 41) * 1000,
                    callLogAction: {
                        callLogRecord: {
                            callId: 'OUT_ANS_41S',
                            callCreatorJid: `${phone}@s.whatsapp.net`,
                            participants: [{ userJid: peerPn, callResult: 0 }],
                            isIncoming: false,
                            isVideo: false,
                            callResult: 0, // CONNECTED
                            startTime: t6,
                            duration: 41,
                        },
                    },
                },
            },
        });

        const msgsAfterAnswered = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peerPn)}`, { cookie });
        const allCards = (msgsAfterAnswered.json.messages || []).filter((m) => m.callLog);
        assert.equal(allCards.length, 4, 'all 4 calls (2 unanswered + 2 answered with duration) appear without duplicates');
        const card22m = allCards.find((m) => m.id === 'CALL-IN_ANS_22M');
        assert.ok(card22m, 'incoming answered call upgraded in-place');
        assert.equal(card22m.callLog.outcome, 'answered');
        assert.equal(card22m.callLog.direction, 'incoming');
        assert.equal(card22m.callLog.durationSecs, 1320);
        assert.equal(card22m.text, '📞 Voice call · 22 min');

        const card41s = allCards.find((m) => m.id === 'CALL-OUT_ANS_41S');
        assert.ok(card41s, 'outgoing answered call from primary phone appears in chat');
        assert.equal(card41s.fromMe, true);
        assert.equal(card41s.callLog.outcome, 'answered');
        assert.equal(card41s.callLog.direction, 'outgoing');
        assert.equal(card41s.callLog.durationSecs, 41);
        assert.equal(card41s.text, '📞 Voice call · 41 sec');

        // 4. Archive & Unarchive resumed safely: skips synthetic call_* IDs, matches canon remoteJid, omits participant on 1:1 DM
        const modCalls = [];
        sock.chatModify = async (mod, jid) => { modCalls.push({ mod, jid }); };

        const archRes = await reqJson(base, '/api/chat/action', {
            method: 'POST',
            cookie,
            body: { jid: peerPn, action: 'archive' },
        });
        assert.equal(archRes.status, 200);
        assert.equal(archRes.json.ok, true);
        assert.equal(modCalls.length, 1);
        assert.equal(modCalls[0].jid, peerPn);
        assert.equal(modCalls[0].mod.archive, true);
        assert.equal(modCalls[0].mod.lastMessages[0].key.remoteJid, peerPn, 'lastMessages remoteJid matches canon JID');
        assert.ok(!/^call_/i.test(modCalls[0].mod.lastMessages[0].key.id), 'skips synthetic call_* IDs in app-state sync');
        assert.equal(modCalls[0].mod.lastMessages[0].key.participant, undefined, 'no participant on 1:1 DM');

        const chatsAfterArch = await reqJson(base, '/api/chats', { cookie });
        assert.equal((chatsAfterArch.json.chats || []).find((c) => c.jid === peerPn)?.archived, true);

        const unarchRes = await reqJson(base, '/api/chat/action', {
            method: 'POST',
            cookie,
            body: { jid: peerPn, action: 'unarchive' },
        });
        assert.equal(unarchRes.status, 200);
        assert.equal(modCalls[1].mod.archive, false);
        const chatsAfterUnarch = await reqJson(base, '/api/chats', { cookie });
        assert.equal((chatsAfterUnarch.json.chats || []).find((c) => c.jid === peerPn)?.archived, false);

        // 5. Circular video note (ptvMessage) exposes media.ptv=true while regular videoMessage has ptv=false
        const t7 = t6 + 100;
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                {
                    key: { id: 'M_PTV_1', remoteJid: peerPn, fromMe: false },
                    message: { ptvMessage: { mimetype: 'video/mp4', seconds: 6, fileLength: 145000 } },
                    messageTimestamp: t7,
                    pushName: 'Brother Tosin',
                },
                {
                    key: { id: 'M_VID_1', remoteJid: peerPn, fromMe: false },
                    message: { videoMessage: { mimetype: 'video/mp4', seconds: 12, caption: 'Normal clip' } },
                    messageTimestamp: t7 + 1,
                    pushName: 'Brother Tosin',
                },
            ],
        });
        const msgsAfterPtv = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peerPn)}`, { cookie });
        const ptvRow = (msgsAfterPtv.json.messages || []).find((m) => m.id === 'M_PTV_1');
        const vidRow = (msgsAfterPtv.json.messages || []).find((m) => m.id === 'M_VID_1');
        assert.ok(ptvRow && ptvRow.media, 'video note row returned');
        assert.equal(ptvRow.media.kind, 'video');
        assert.equal(ptvRow.media.ptv, true, 'ptvMessage carries media.ptv === true for circular rendering');
        assert.equal(ptvRow.media.seconds, 6);
        assert.ok(vidRow && vidRow.media, 'regular video row returned');
        assert.equal(vidRow.media.ptv, false, 'regular videoMessage carries media.ptv === false');

        // 6. WhatsApp Web 8-function attachment menu backend APIs:
        //    Document (asDocument), Audio, New Sticker (WebP), Contact (vCard), and Event
        const sentBefore = sock.sent.length;
        const fakeB64 = Buffer.from('RIFF....WEBP').toString('base64');

        // 6a. Document forced as document even when mime is image/png
        const docRes = await reqJson(base, '/api/send', {
            method: 'POST',
            cookie,
            body: {
                jid: peerPn,
                text: 'Uncompressed HD file',
                media: { mime: 'image/png', fileName: 'diagram.png', data: fakeB64, kind: 'document', asDocument: true },
            },
        });
        assert.equal(docRes.status, 200);
        const docCall = sock.sent[sentBefore];
        assert.ok(Buffer.isBuffer(docCall.content.document), 'asDocument sends as document buffer');
        assert.equal(docCall.content.fileName, 'diagram.png');
        assert.equal(docCall.content.caption, 'Uncompressed HD file');

        // 6b. Audio attachment (non-PTT)
        const audRes = await reqJson(base, '/api/send', {
            method: 'POST',
            cookie,
            body: {
                jid: peerPn,
                media: { mime: 'audio/mpeg', fileName: 'track.mp3', data: fakeB64, kind: 'audio' },
            },
        });
        assert.equal(audRes.status, 200);
        const audCall = sock.sent[sentBefore + 1];
        assert.ok(Buffer.isBuffer(audCall.content.audio));
        assert.equal(audCall.content.ptt, false);

        // 6c. New sticker (WebP)
        const stkRes = await reqJson(base, '/api/send', {
            method: 'POST',
            cookie,
            body: {
                jid: peerPn,
                media: { mime: 'image/webp', fileName: 'sticker.webp', data: fakeB64, kind: 'sticker' },
            },
        });
        assert.equal(stkRes.status, 200);
        const stkCall = sock.sent[sentBefore + 2];
        assert.ok(Buffer.isBuffer(stkCall.content.sticker), 'sticker kind sends sticker buffer');

        // 6d. Contact sharing (vCard 3.0)
        const conRes = await reqJson(base, '/api/contact', {
            method: 'POST',
            cookie,
            body: {
                jid: peerPn,
                contacts: [{ name: 'Israel Boss', phone: '+2349127747465' }],
            },
        });
        assert.equal(conRes.status, 200);
        const conCall = sock.sent[sentBefore + 3];
        assert.equal(conCall.content.contacts.displayName, 'Israel Boss');
        assert.match(conCall.content.contacts.contacts[0].vcard, /waid=2349127747465/);

        // 6e. Event creation
        const evStart = new Date(Date.now() + 3600 * 1000).toISOString();
        const evRes = await reqJson(base, '/api/event', {
            method: 'POST',
            cookie,
            body: {
                jid: peerPn,
                name: 'Team Standup',
                description: 'Weekly sync',
                startTime: evStart,
                location: 'Lagos HQ',
                call: 'video',
                extraGuestsAllowed: true,
            },
        });
        assert.equal(evRes.status, 200);
        const evCall = sock.sent[sentBefore + 4];
        assert.equal(evCall.content.event.name, 'Team Standup');
        assert.equal(evCall.content.event.location.name, 'Lagos HQ');
        assert.equal(evCall.content.event.call, 'video');
        assert.equal(evCall.content.event.extraGuestsAllowed, true);

        // 6f. Incoming eventMessage & contactMessage expose structured event / contacts DTOs
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                {
                    key: { id: 'M_EV_1', remoteJid: peerPn, fromMe: false },
                    message: {
                        eventMessage: {
                            name: 'Launch Party',
                            description: 'Bring snacks',
                            startTime: Math.floor(Date.now() / 1000) + 7200,
                            location: { name: 'Victoria Island' },
                        },
                    },
                    messageTimestamp: t7 + 10,
                },
                {
                    key: { id: 'M_CON_1', remoteJid: peerPn, fromMe: false },
                    message: {
                        contactMessage: {
                            displayName: 'Efe',
                            vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Efe\nTEL;type=CELL;waid=2348011122233:+2348011122233\nEND:VCARD',
                        },
                    },
                    messageTimestamp: t7 + 11,
                },
            ],
        });
        const msgsAfterCards = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peerPn)}`, { cookie });
        const evRow = (msgsAfterCards.json.messages || []).find((m) => m.id === 'M_EV_1');
        const conRow = (msgsAfterCards.json.messages || []).find((m) => m.id === 'M_CON_1');
        assert.equal(evRow?.event?.name, 'Launch Party');
        assert.equal(evRow?.event?.location, 'Victoria Island');
        assert.equal(conRow?.contacts?.[0]?.name, 'Efe');
        assert.equal(conRow?.contacts?.[0]?.phone, '2348011122233');

        // 7. Delete for me (incoming & outgoing, removes from memory+SQLite & syncs chatModify deleteForMe)
        //    AND Delete for everyone (outgoing, revokes via { delete: key } & marks deleted)
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                {
                    key: { id: 'M_DEL_IN', remoteJid: peerPn, fromMe: false },
                    message: { conversation: 'Incoming to delete for me' },
                    messageTimestamp: t7 + 20,
                },
                {
                    key: { id: 'M_DEL_OUT_ME', remoteJid: peerPn, fromMe: true },
                    message: { conversation: 'Test delete from me' },
                    messageTimestamp: t7 + 21,
                },
                {
                    key: { id: 'M_DEL_OUT_ALL', remoteJid: peerPn, fromMe: true },
                    message: { conversation: 'Test delete for everyone' },
                    messageTimestamp: t7 + 22,
                },
            ],
        });

        // 7a. Delete incoming message for me
        const modBeforeDel = modCalls.length;
        const delInRes = await reqJson(base, '/api/delete', {
            method: 'POST',
            cookie,
            body: { jid: peerPn, msgId: 'M_DEL_IN', everyone: false },
        });
        assert.equal(delInRes.status, 200);
        assert.equal(delInRes.json.mode, 'me');
        assert.ok(modCalls.slice(modBeforeDel).some((c) => c.mod?.deleteForMe?.key?.id === 'M_DEL_IN'), 'deleteForMe synced via chatModify');

        // 7b. Delete own message for me
        const delOutMeRes = await reqJson(base, '/api/delete', {
            method: 'POST',
            cookie,
            body: { jid: peerPn, msgId: 'M_DEL_OUT_ME', everyone: false },
        });
        assert.equal(delOutMeRes.status, 200);
        assert.equal(delOutMeRes.json.mode, 'me');

        // 7c. Delete own message for everyone
        const sentBeforeRevoke = sock.sent.length;
        const delOutAllRes = await reqJson(base, '/api/delete', {
            method: 'POST',
            cookie,
            body: { jid: peerPn, msgId: 'M_DEL_OUT_ALL', everyone: true },
        });
        assert.equal(delOutAllRes.status, 200);
        assert.equal(delOutAllRes.json.mode, 'everyone');
        assert.equal(sock.sent[sentBeforeRevoke]?.content?.delete?.id, 'M_DEL_OUT_ALL', 'sent protocol revoke for everyone');

        const msgsAfterDel = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peerPn)}`, { cookie });
        const afterList = msgsAfterDel.json.messages || [];
        assert.equal(afterList.some((m) => m.id === 'M_DEL_IN'), false, 'incoming deleted-for-me removed completely');
        assert.equal(afterList.some((m) => m.id === 'M_DEL_OUT_ME'), false, 'outgoing deleted-for-me removed completely');
        const revokedRow = afterList.find((m) => m.id === 'M_DEL_OUT_ALL');
        assert.equal(revokedRow?.deleted, true, 'deleted-for-everyone shows deleted stub');
    } finally {
        await srv.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('5. HistorySync statusV3Messages (24h statuses + viewed state) & callLogRecords extraction + no manual sync toggle', async () => {
    const zlib = require('zlib');
    const { proto } = require('@whiskeysockets/baileys');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-hist-'));
    const mock = createMockSocketFactory();
    const phone = '2348158109977';
    const posterALid = '777888999000@lid';
    const posterAPn = '2348011112222@s.whatsapp.net';
    const posterBPn = '2348033334444@s.whatsapp.net';
    const posterCPn = '2348055556666@s.whatsapp.net';

    const nowSec = Math.floor(Date.now() / 1000);

    // CDN-style HistorySync payload returned for syncType = 5 (NON_BLOCKING_DATA)
    const cdnCallsSync = proto.HistorySync.create({
        syncType: proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA,
        callLogRecords: [
            {
                callId: 'HIST_CALL_MISSED',
                callCreatorJid: posterAPn,
                isIncoming: true,
                isVideo: false,
                callResult: proto.CallLogRecord.CallResult.MISSED,
                startTime: nowSec - 900,
                duration: 0,
            },
            {
                callId: 'HIST_CALL_OUT_VID',
                callCreatorJid: `${phone}@s.whatsapp.net`,
                participants: [{ userJid: posterBPn, callResult: proto.CallLogRecord.CallResult.CANCELLED }],
                isIncoming: false,
                isVideo: true,
                callResult: proto.CallLogRecord.CallResult.CANCELLED,
                startTime: nowSec - 600,
                duration: 0,
            },
            {
                callId: 'HIST_CALL_ANSWERED',
                callCreatorJid: posterBPn,
                isIncoming: true,
                isVideo: false,
                callResult: proto.CallLogRecord.CallResult.CONNECTED,
                startTime: nowSec - 300,
                duration: 45,
            },
        ],
    });

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: tmpDir,
        socketFactory: mock.factory,
        historyDownloader: async () => cdnCallsSync,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'status-pass-123' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, lid: '444555666777@lid', name: 'Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }

        // Inline HistorySync payload for syncType = 1 (INITIAL_STATUS_V3)
        const statusSyncBuf = proto.HistorySync.encode({
            syncType: proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3,
            phoneNumberToLidMappings: [{ lidJid: posterALid, pnJid: posterAPn }],
            statusV3Messages: [
                {
                    key: { id: 'ST_A_1', remoteJid: 'status@broadcast', fromMe: false, participant: posterALid },
                    participant: posterALid,
                    pushName: 'Sister Grace',
                    messageTimestamp: nowSec - 3600,
                    statusAlreadyViewed: true,
                    message: { extendedTextMessage: { text: 'Morning prayer!', backgroundArgb: 0xff1f7a5c } },
                },
                {
                    key: { id: 'ST_A_2', remoteJid: 'status@broadcast', fromMe: false },
                    participant: posterALid,
                    pushName: 'Sister Grace',
                    messageTimestamp: nowSec - 1200,
                    statusAlreadyViewed: false,
                    message: { conversation: 'New unviewed update!' },
                },
                {
                    key: { id: 'ST_B_1', remoteJid: 'status@broadcast', fromMe: false, participant: `${posterBPn.split('@')[0]}:4@s.whatsapp.net` },
                    pushName: 'Daniel',
                    messageTimestamp: nowSec - 2400,
                    statusAlreadyViewed: true,
                    message: { conversation: 'Already viewed on phone' },
                },
                {
                    key: { id: 'ST_C_OLD', remoteJid: 'status@broadcast', fromMe: false, participant: posterCPn },
                    pushName: 'Expired',
                    messageTimestamp: nowSec - (72 * 3600),
                    message: { conversation: 'Expired 72h status' },
                },
            ],
        }).finish();
        const inlineCompressed = zlib.deflateSync(Buffer.from(statusSyncBuf));

        // Emit BOTH HistorySync notifications via messages.upsert (just like Baileys does on pairing!)
        sock.ev.emit('messages.upsert', {
            messages: [
                {
                    key: { id: 'HIST_NOTIF_STATUS', remoteJid: `${phone}@s.whatsapp.net`, fromMe: true },
                    message: {
                        protocolMessage: {
                            type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
                            historySyncNotification: {
                                syncType: proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3,
                                initialHistBootstrapInlinePayload: inlineCompressed,
                            },
                        },
                    },
                },
                {
                    key: { id: 'HIST_NOTIF_CALLS', remoteJid: `${phone}@s.whatsapp.net`, fromMe: true },
                    message: {
                        protocolMessage: {
                            type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
                            historySyncNotification: {
                                syncType: proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA,
                                directPath: '/mms/md-msg-hist/fake-calls',
                            },
                        },
                    },
                },
            ],
        });

        // Wait briefly for async inflate + historyDownloader handlers to settle
        await new Promise((r) => setTimeout(r, 150));

        // 1. Updates API returns BOTH 24h posters (with LID->PN canonicalized & viewed counts preserved!), excluding 72h expired status
        const updates = await reqJson(base, '/api/updates', { cookie });
        assert.equal(updates.status, 200);
        const statuses = updates.json.statuses || [];
        assert.equal(statuses.length, 2, `expected 2 active 24h status posters, got ${statuses.length}`);

        const stA = statuses.find((s) => s.sender === posterAPn);
        assert.ok(stA, 'LID status poster canonicalized to PN via phoneNumberToLidMappings');
        assert.equal(stA.count, 2);
        assert.equal(stA.unread, 1, 'status #1 viewed on phone, status #2 unviewed -> unread === 1');

        const stB = statuses.find((s) => s.sender === posterBPn);
        assert.ok(stB, 'device-suffixed status poster normalized cleanly');
        assert.equal(stB.count, 1);
        assert.equal(stB.unread, 0, 'status already viewed on phone -> unread === 0');

        // Status viewer opens at firstUnreadIndex = 1 for Poster A
        const detailA = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(posterAPn)}`, { cookie });
        assert.equal(detailA.status, 200);
        assert.equal(detailA.json.items.length, 2);
        assert.equal(detailA.json.firstUnreadIndex, 1);
        assert.equal(detailA.json.items[0].bgColor, '#1f7a5c');

        // 2. Calls tab populated from HistorySync.callLogRecords
        const callsRes = await reqJson(base, '/api/calls', { cookie });
        assert.equal(callsRes.status, 200);
        const calls = callsRes.json.calls || [];
        assert.equal(calls.length, 3, 'all 3 historical calls imported into Calls tab');
        assert.ok(calls.some((c) => c.jid === posterAPn && c.direction === 'incoming' && c.outcome === 'missed'));
        assert.ok(calls.some((c) => c.jid === posterBPn && c.direction === 'outgoing' && c.outcome === 'no answer' && c.isVideo));
        assert.ok(calls.some((c) => c.jid === posterBPn && c.direction === 'incoming' && c.outcome === 'answered'));

        // In-chat call bubbles created for ALL 1:1 calls (both unanswered AND answered with duration)
        const msgsA = await reqJson(base, `/api/messages?jid=${encodeURIComponent(posterAPn)}`, { cookie });
        assert.equal((msgsA.json.messages || []).filter((m) => m.callLog).length, 1);
        const msgsB = await reqJson(base, `/api/messages?jid=${encodeURIComponent(posterBPn)}`, { cookie });
        const bCards = (msgsB.json.messages || []).filter((m) => m.callLog);
        assert.equal(bCards.length, 2, 'both unanswered outgoing video call and answered incoming voice call get in-chat cards');
        const bUnans = bCards.find((m) => m.callLog.outcome === 'no answer');
        const bAns = bCards.find((m) => m.callLog.outcome === 'answered');
        assert.ok(bUnans && bUnans.callLog.isVideo === true, 'unanswered outgoing video call card present');
        assert.ok(bAns && bAns.callLog.isVideo === false && bAns.callLog.durationSecs === 45, 'answered incoming voice call card preserves 45 sec duration');

        // 3. Manual sync button has been removed from WebChat UI
        const uiHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'index.html'), 'utf8');
        assert.ok(!uiHtml.includes('id="sync-btn"'), 'manual #sync-btn toggle removed from WebChat header');
    } finally {
        await srv.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('6. WhatsApp Channel (@newsletter): plaintext photo/sticker media without mediaKey, quoted channel name, followers & edited posts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-chan-'));
    const mock = createMockSocketFactory();
    const phone = '2348158109977';
    const chanJid = '120363402430393036@newsletter';

    const origFetch = global.fetch;
    // Real JPEG & WEBP magic-byte buffers returned for plaintext Channel CDN URLs
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    const fakeWebp = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: tmpDir,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    global.fetch = async (url, opts) => {
        const s = String(url);
        if (s === 'https://mmg.whatsapp.net/o1/v/t24/f2/photo1.jpg') {
            return new Response(fakeJpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        if (s === 'https://mmg.whatsapp.net/o1/v/t24/f2/sticker1.webp') {
            return new Response(fakeWebp, { status: 200, headers: { 'content-type': 'image/webp' } });
        }
        return origFetch(url, opts);
    };

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'chan-pass-123' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;
        sock.newsletterMetadata = async () => ({
            id: chanJid,
            name: 'J.X.O²',
            subscribers: 1050,
            description: 'Official June-X Channel',
        });
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }

        const nowSec = Math.floor(Date.now() / 1000);
        sock.ev.emit('messages.upsert', {
            messages: [
                // 1. Plaintext channel photo (NO mediaKey!)
                {
                    key: { id: 'CH_IMG_1', remoteJid: chanJid, fromMe: false },
                    messageTimestamp: nowSec - 180,
                    message: {
                        imageMessage: {
                            directPath: '/o1/v/t24/f2/photo1.jpg',
                            mimetype: 'image/jpeg',
                            caption: 'DEEPSEEK UNCENSORED',
                        },
                    },
                },
                // 2. Plaintext channel sticker (NO mediaKey!)
                {
                    key: { id: 'CH_STK_1', remoteJid: chanJid, fromMe: false },
                    messageTimestamp: nowSec - 120,
                    message: {
                        stickerMessage: {
                            directPath: '/o1/v/t24/f2/sticker1.webp',
                            mimetype: 'image/webp',
                        },
                    },
                },
                // 3. Channel quoted reply referencing CH_IMG_1 with raw channel JID participant
                {
                    key: { id: 'CH_REPLY_1', remoteJid: chanJid, fromMe: false },
                    messageTimestamp: nowSec - 60,
                    message: {
                        extendedTextMessage: {
                            text: 'Happy Christmas day to you all',
                            contextInfo: {
                                stanzaId: 'CH_IMG_1',
                                participant: chanJid,
                                quotedMessage: { imageMessage: { caption: 'DEEPSEEK UNCENSORED' } },
                            },
                        },
                    },
                },
                // 4. Edited channel post whose original row wasn't stored yet
                {
                    key: { id: 'CH_EDIT_WRAP', remoteJid: chanJid, fromMe: false },
                    messageTimestamp: nowSec - 30,
                    message: {
                        protocolMessage: {
                            type: 14,
                            key: { id: 'CH_POST_EDITED', remoteJid: chanJid, fromMe: false },
                            editedMessage: {
                                extendedTextMessage: {
                                    text: 'JuneX Apis — Multi-Provider API Hub',
                                },
                            },
                        },
                    },
                },
            ],
        });

        // Verify GET /api/messages returns channel name on quoted reply (NOT raw 120363402430393036!),
        // subscriber count, and the synthesized edited post!
        const msgsRes = await reqJson(base, `/api/messages?jid=${encodeURIComponent(chanJid)}`, { cookie });
        assert.equal(msgsRes.status, 200);
        assert.equal(msgsRes.json.channelInfo?.name, 'J.X.O²');
        assert.equal(msgsRes.json.channelInfo?.subscribers, 1050);

        const msgs = msgsRes.json.messages || [];
        const replyMsg = msgs.find((m) => m.id === 'CH_REPLY_1');
        assert.ok(replyMsg?.quoted, 'quoted reply metadata present');
        assert.equal(replyMsg.quoted.pushName, 'J.X.O²', 'quoted channel name resolves to J.X.O² instead of numeric ID');

        const editedMsg = msgs.find((m) => m.id === 'CH_POST_EDITED');
        assert.ok(editedMsg, 'edited channel post without prior original row is preserved');
        assert.equal(editedMsg.edited, true);
        assert.ok(editedMsg.text.includes('JuneX Apis'));

        // Verify plaintext channel photo & sticker download via /api/media with HTTP 200!
        const photoRes = await origFetch(`${base}/api/media?jid=${encodeURIComponent(chanJid)}&id=CH_IMG_1`, {
            headers: { cookie },
        });
        assert.equal(photoRes.status, 200, 'channel photo without mediaKey serves HTTP 200');
        assert.equal(photoRes.headers.get('content-type'), 'image/jpeg');
        assert.deepEqual(Buffer.from(await photoRes.arrayBuffer()), fakeJpeg);

        const stickerRes = await origFetch(`${base}/api/media?jid=${encodeURIComponent(chanJid)}&id=CH_STK_1`, {
            headers: { cookie },
        });
        assert.equal(stickerRes.status, 200, 'channel sticker without mediaKey serves HTTP 200');
        assert.equal(stickerRes.headers.get('content-type'), 'image/webp');
        assert.deepEqual(Buffer.from(await stickerRes.arrayBuffer()), fakeWebp);
    } finally {
        global.fetch = origFetch;
        await srv.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('7. Channel Owner/Admin posting, Link Previews (protobuf + OG crawl + send), Questions/Replies, WA Web <messages>/<message_updates> IQs & Live Notifications', async () => {
    const dnsPromises = require('dns').promises;
    const { proto: waProto } = require('@whiskeysockets/baileys');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-chan-ux-'));
    const phone = '2348088899900';
    const ownerChanJid = '120363402430393036@newsletter';
    const subChanJid = '120363999999999999@newsletter';

    const origDnsLookup = dnsPromises.lookup;
    const origFetch = global.fetch;
    const fetchedUrls = [];
    const ogJpeg = Buffer.concat([
        Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]),
        Buffer.alloc(32, 0x55),
        Buffer.from([0xFF, 0xD9]),
    ]);

    dnsPromises.lookup = async (host, opts) => {
        if (host === 'preview.junex.example') {
            return opts?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 };
        }
        return origDnsLookup(host, opts);
    };
    global.fetch = async (url, opts) => {
        const s = String(url);
        if (s.startsWith('https://preview.junex.example/')) {
            fetchedUrls.push(s);
            if (s.endsWith('/og.jpg')) {
                return new Response(ogJpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
            }
            const html = `<!doctype html><html><head>
                <meta property="og:title" content="DaveX Prem Obfuscator" />
                <meta property="og:description" content="Fast JS obfuscator &amp; encoder for bot scripts." />
                <meta property="og:image" content="https://preview.junex.example/og.jpg" />
            </head><body>ok</body></html>`;
            return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        if (s.includes('127.0.0.1:9999')) {
            fetchedUrls.push(s);
        }
        return origFetch(url, opts);
    };

    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: tmpDir,
        maxSessions: 10,
        socketFactory: mock.factory,
        silent: true,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'chanux123' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing
        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Channel Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;

        const sentCalls = [];
        const origSend = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, payload, opts) => {
            sentCalls.push({ jid, payload });
            return origSend(jid, payload, opts);
        };

        const reactCalls = [];
        sock.newsletterReactMessage = async (jid, serverId, reaction) => {
            reactCalls.push({ jid, serverId, reaction });
        };

        sock.newsletterMetadata = async (_type, jid) => {
            if (jid === ownerChanJid) {
                return {
                    id: ownerChanJid,
                    thread_metadata: { name: { text: 'J.X.O²' }, subscribers_count: 1620 },
                    viewer_metadata: { role: 'OWNER', mute: 'OFF' },
                };
            }
            return {
                id: subChanJid,
                thread_metadata: { name: { text: 'Read Only News' }, subscribers_count: 500 },
                viewer_metadata: { role: 'SUBSCRIBER', mute: 'OFF' },
            };
        };

        const nowSec = Math.floor(Date.now() / 1000);
        const post1Sec = nowSec - 300;
        const missedPostSec = nowSec - 120;

        // Encode a protobuf <plaintext> payload for a missed edited post with rich Link Preview!
        const fakeThumb = Buffer.concat([
            Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]),
            Buffer.alloc(16, 0x42),
            Buffer.from([0xFF, 0xD9]),
        ]);
        const missedPlaintextBytes = waProto.Message.encode({
            extendedTextMessage: {
                text: 'JUNEX HOSTING — https://host.junex.space',
                matchedText: 'https://host.junex.space',
                canonicalUrl: 'https://host.junex.space',
                title: 'JuneX Hosting | High-Speed Panel',
                description: 'Deploy your bots & web services with instant uptime.',
                jpegThumbnail: fakeThumb,
            },
        }).finish();

        // Mock sock.query to assert exact WhatsApp Web 2-step newsletter IQs:
        // 1) <iq to="s.whatsapp.net" xmlns="newsletter"><messages type="jid" jid="..." count="50"/></iq>
        // 2) <iq to="<jid>" xmlns="newsletter"><message_updates count="50" after="141"/></iq>
        const iqLog = [];
        sock.query = async (node) => {
            iqLog.push(node);
            const child = Array.isArray(node?.content) ? node.content[0] : null;
            if (node?.attrs?.to === 's.whatsapp.net' && child?.tag === 'messages' && child?.attrs?.jid === ownerChanJid) {
                return {
                    tag: 'iq',
                    attrs: { type: 'result', from: 's.whatsapp.net' },
                    content: [{
                        tag: 'messages',
                        attrs: { jid: ownerChanJid },
                        content: [
                            {
                                tag: 'message',
                                attrs: { id: 'SRV_142', server_id: '142', t: String(post1Sec) },
                                content: [
                                    {
                                        tag: 'reactions',
                                        attrs: {},
                                        content: [
                                            { tag: 'reaction', attrs: { code: '❤️', count: '45' } },
                                            { tag: 'reaction', attrs: { code: '💛', count: '32' } },
                                        ],
                                    },
                                ],
                            },
                            {
                                tag: 'message',
                                attrs: { id: 'SRV_143', server_id: '143', t: String(missedPostSec), edit: '3' },
                                content: [
                                    { tag: 'views_count', attrs: { type: 'views', count: '94' } },
                                    { tag: 'plaintext', attrs: {}, content: missedPlaintextBytes },
                                ],
                            },
                        ],
                    }],
                };
            }
            if (node?.attrs?.to === ownerChanJid && child?.tag === 'message_updates' && child?.attrs?.after === '141') {
                return {
                    tag: 'iq',
                    attrs: { type: 'result', from: ownerChanJid },
                    content: [{
                        tag: 'message_updates',
                        attrs: {},
                        content: [{
                            tag: 'messages',
                            attrs: {},
                            content: [{
                                tag: 'message',
                                attrs: { server_id: '142' },
                                content: [{ tag: 'views_count', attrs: { count: '118' } }],
                            }],
                        }],
                    }],
                };
            }
            return { tag: 'iq', attrs: { type: 'result' }, content: [] };
        };

        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }

        // Push 5 messages into the owner channel:
        // 1. Existing post matched by timestamp to server_id 142
        // 2. Question post
        // 3. Question reply
        // 4. Plain link post with NO protobuf linkPreview (should be hydrated via OpenGraph crawl!)
        // 5. Private loopback URL (must be blocked by SSRF guard!)
        sock.ev.emit('messages.upsert', {
            messages: [
                {
                    key: { id: 'HIST_POST_1', remoteJid: ownerChanJid, fromMe: true },
                    messageTimestamp: post1Sec,
                    message: { conversation: 'Welcome to J.X.O² channel!' },
                },
                {
                    key: { id: 'CH_Q_POST', remoteJid: ownerChanJid, fromMe: true },
                    messageTimestamp: nowSec - 60,
                    message: {
                        questionMessage: {
                            message: {
                                extendedTextMessage: {
                                    text: 'Any issues? Reach help wa.me/June_Ultra',
                                    contextInfo: { isQuestion: true },
                                },
                            },
                        },
                    },
                },
                {
                    key: { id: 'CH_Q_REPLY', remoteJid: ownerChanJid, fromMe: true },
                    messageTimestamp: nowSec - 30,
                    message: {
                        questionReplyMessage: {
                            message: {
                                extendedTextMessage: {
                                    text: '🌑',
                                    contextInfo: {
                                        questionReplyQuotedMessage: {
                                            serverQuestionId: 140,
                                            quotedQuestion: { conversation: 'Any issues? Reach help wa.me/June_Ultra' },
                                            quotedResponse: { questionResponseMessage: { text: 'no just chilling' } },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                {
                    key: { id: 'CH_OG_LINK', remoteJid: ownerChanJid, fromMe: true },
                    messageTimestamp: nowSec - 20,
                    message: { conversation: 'Obfuscator updated\n\nhttps://preview.junex.example/app' },
                },
                {
                    key: { id: 'CH_SSRF_LINK', remoteJid: ownerChanJid, fromMe: true },
                    messageTimestamp: nowSec - 10,
                    message: { conversation: 'Internal test http://127.0.0.1:9999/secret' },
                },
            ],
        });

        // 1. Open OWNER channel -> verify exact WA Web 2-step IQs, canPost, views, reactions, OG link preview, SSRF guard & questions
        const ownerRes = await reqJson(base, `/api/messages?jid=${encodeURIComponent(ownerChanJid)}`, { cookie });
        assert.equal(ownerRes.status, 200);
        assert.equal(ownerRes.json.channelInfo?.role, 'OWNER');
        assert.equal(ownerRes.json.channelInfo?.canPost, true);
        assert.equal(ownerRes.json.channelInfo?.subscribers, 1620);

        // Verify BOTH exact WA Web IQs were sent!
        assert.ok(
            iqLog.some((n) => n.attrs?.to === 's.whatsapp.net' && n.content?.[0]?.tag === 'messages' && n.content?.[0]?.attrs?.jid === ownerChanJid),
            'Step 1 IQ sends <messages type="jid"> to s.whatsapp.net'
        );
        assert.ok(
            iqLog.some((n) => n.attrs?.to === ownerChanJid && n.content?.[0]?.tag === 'message_updates' && n.content?.[0]?.attrs?.after === '141'),
            'Step 2 IQ sends <message_updates after="141"> to channel JID'
        );

        const msgs = ownerRes.json.messages || [];
        // Existing post enriched in-place from Step 1 (reactions) + Step 2 (views) without duplicating!
        const p1Matches = msgs.filter((m) => m.id === 'HIST_POST_1' || m.id === 'SRV_142');
        assert.equal(p1Matches.length, 1, 'timestamp-matched channel post is enriched in-place without duplication');
        assert.equal(p1Matches[0].id, 'HIST_POST_1');
        assert.equal(p1Matches[0].serverId, '142');
        assert.equal(p1Matches[0].channelViews, 118);
        assert.deepEqual(
            p1Matches[0].reactions.map((r) => [r.emoji, r.count]),
            [['❤️', 45], ['💛', 32]]
        );

        // Missed edited post hydrated with protobuf Link Preview!
        const pMissed = msgs.find((m) => m.id === 'SRV_143');
        assert.ok(pMissed, 'missed channel post hydrated from WA Web <messages> <plaintext>');
        assert.equal(pMissed.edited, true);
        assert.equal(pMissed.channelViews, 94);
        assert.equal(pMissed.linkPreview?.title, 'JuneX Hosting | High-Speed Panel');
        assert.equal(pMissed.linkPreview?.domain, 'host.junex.space');
        assert.ok(pMissed.linkPreview?.thumbnail?.startsWith('data:image/jpeg;base64,'));

        // Plain-text URL hydrated via OpenGraph crawler!
        const pOg = msgs.find((m) => m.id === 'CH_OG_LINK');
        assert.equal(pOg?.linkPreview?.title, 'DaveX Prem Obfuscator');
        assert.equal(pOg?.linkPreview?.description, 'Fast JS obfuscator & encoder for bot scripts.');
        assert.equal(pOg?.linkPreview?.domain, 'preview.junex.example');
        assert.ok(pOg?.linkPreview?.thumbnail?.startsWith('data:image/jpeg;base64,'));

        // Private loopback URL strictly blocked by SSRF guard!
        const pSsrf = msgs.find((m) => m.id === 'CH_SSRF_LINK');
        assert.equal(pSsrf?.linkPreview, null);
        assert.ok(!fetchedUrls.some((u) => u.includes('127.0.0.1:9999')), 'SSRF guard blocks private loopback fetch');

        // Question post & Question reply parsed cleanly (including targetMsgId jump resolution)!
        const qPost = msgs.find((m) => m.id === 'CH_Q_POST');
        assert.equal(qPost?.question?.kind, 'question');
        const qReply = msgs.find((m) => m.id === 'CH_Q_REPLY');
        assert.equal(qReply?.question?.kind, 'reply');
        assert.equal(qReply?.question?.questionText, 'Any issues? Reach help wa.me/June_Ultra');
        assert.equal(qReply?.question?.responseText, 'no just chilling');
        assert.equal(qReply?.question?.targetMsgId, 'CH_Q_POST', 'Question Reply resolves targetMsgId to jump directly to original Question post');

        // Verify live <responses_count> update on a Question post
        sock.ws.emit('CB:notification,type:newsletter', {
            tag: 'notification',
            attrs: { type: 'newsletter', from: ownerChanJid },
            content: [{
                tag: 'live_updates',
                attrs: {},
                content: [{
                    tag: 'messages',
                    attrs: {},
                    content: [{
                        tag: 'message',
                        attrs: { server_id: 'CH_Q_POST' },
                        content: [{ tag: 'responses_count', attrs: { count: '19' } }],
                    }],
                }],
            }],
        });
        await new Promise((r) => setTimeout(r, 30));
        const afterResp = await reqJson(base, `/api/messages?jid=${encodeURIComponent(ownerChanJid)}`, { cookie });
        assert.equal((afterResp.json.messages || []).find((m) => m.id === 'CH_Q_POST')?.channelResponses, 19);

        // 2. OWNER can POST /api/send with a URL -> native payload.linkPreview attached for WhatsApp recipients!
        const ownerSend = await reqJson(base, '/api/send', {
            method: 'POST',
            cookie,
            body: { jid: ownerChanJid, text: 'Check this out https://preview.junex.example/app' },
        });
        assert.equal(ownerSend.status, 200, 'channel owner can post updates via /api/send');
        const sentLinkCall = sentCalls.find((c) => c.jid === ownerChanJid && c.payload?.text?.includes('preview.junex.example'));
        assert.ok(sentLinkCall, 'owner update sent to channel');
        assert.equal(sentLinkCall.payload?.linkPreview?.title, 'DaveX Prem Obfuscator');
        assert.equal(sentLinkCall.payload?.linkPreview?.['matched-text'], 'https://preview.junex.example/app');

        const subMsgs = await reqJson(base, `/api/messages?jid=${encodeURIComponent(subChanJid)}`, { cookie });
        assert.equal(subMsgs.status, 200);
        assert.equal(subMsgs.json.channelInfo?.role, 'SUBSCRIBER');
        assert.equal(subMsgs.json.channelInfo?.canPost, false);

        const subSend = await reqJson(base, '/api/send', {
            method: 'POST',
            cookie,
            body: { jid: subChanJid, text: 'Should be blocked' },
        });
        assert.equal(subSend.status, 403, 'subscriber cannot post to read-only channel');

        // 3. Reacting to a channel post via POST /api/react uses newsletterReactMessage + updates aggregated counts + GET /api/reactions!
        const reactRes = await reqJson(base, '/api/react', {
            method: 'POST',
            cookie,
            body: { jid: ownerChanJid, msgId: 'HIST_POST_1', emoji: '🔥' },
        });
        assert.equal(reactRes.status, 200);
        assert.equal(reactCalls.length, 1);
        assert.deepEqual(reactCalls[0], { jid: ownerChanJid, serverId: '142', reaction: '🔥' });
        assert.ok(reactRes.json.reactions.some((r) => r.emoji === '🔥' && r.count === 1 && r.byMe === true));

        const rxBreakdown = await reqJson(base, `/api/reactions?jid=${encodeURIComponent(ownerChanJid)}&msgId=HIST_POST_1`, { cookie });
        assert.equal(rxBreakdown.status, 200);
        assert.equal(rxBreakdown.json.isChannel, true);
        assert.equal(rxBreakdown.json.total, 78);

        // 4. Raw <notification type="newsletter"><live_updates><messages><message server_id="..."> updates views & reactions live!
        sock.ws.emit('CB:notification,type:newsletter', {
            tag: 'notification',
            attrs: { type: 'newsletter', from: ownerChanJid },
            content: [{
                tag: 'live_updates',
                attrs: {},
                content: [{
                    tag: 'messages',
                    attrs: {},
                    content: [{
                        tag: 'message',
                        attrs: { server_id: '142' },
                        content: [
                            { tag: 'views_count', attrs: { count: '165' } },
                            {
                                tag: 'reactions',
                                attrs: {},
                                content: [
                                    { tag: 'reaction', attrs: { code: '❤️', count: '62' } },
                                    { tag: 'reaction', attrs: { code: '🔥', count: '14' } },
                                ],
                            },
                        ],
                    }],
                }],
            }],
        });
        await new Promise((r) => setTimeout(r, 40));

        const afterLive = await reqJson(base, `/api/messages?jid=${encodeURIComponent(ownerChanJid)}`, { cookie });
        const updatedP1 = (afterLive.json.messages || []).find((m) => m.id === 'HIST_POST_1');
        assert.equal(updatedP1?.channelViews, 165);
        assert.ok(updatedP1?.reactions?.some((r) => r.emoji === '❤️' && r.count === 62));
        assert.ok(updatedP1?.reactions?.some((r) => r.emoji === '🔥' && r.count === 14 && r.byMe === true));
    } finally {
        dnsPromises.lookup = origDnsLookup;
        global.fetch = origFetch;
        await srv.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('8. Worker Smart Updater: protects /internal/update/*, never restarts without a confirmed update, and no longer shells out to git', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-upd-'));
    const exits = [];
    const execCalls = [];
    // Remote is unreachable: proves the node reports a failed check instead of
    // falling back to a git pull (git mode was removed for the zip loader setup).
    const fakeFetch = async () => {
        throw new Error('network offline');
    };
    const execFileImpl = async (cmd, args) => {
        execCalls.push([cmd, ...(args || [])].join(' '));
        return { stdout: '', stderr: '' };
    };

    const srv = await startServer({
        port: 0,
        dataDir: tmpDir,
        nodeId: 'Test-Worker-Upd',
        clusterSecret: 'super-cluster-key',
        adminPassword: 'worker-admin-password',
        silent: true,
        bootSaved: false,
        startHeartbeat: false,
        updaterExecFile: execFileImpl,
        updaterFetchImpl: fakeFetch,
        onUpdateExit: (code) => exits.push(code),
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        // Unauthorized without x-cluster-secret
        const unauth = await reqJson(base, '/internal/update/check');
        assert.equal(unauth.status, 403);

        // Authorized check: HTTPS GitHub mode only, never git
        const chk = await reqJson(base, '/internal/update/check', {
            headers: { 'x-cluster-secret': 'super-cluster-key' },
        });
        assert.equal(chk.status, 200);
        assert.equal(chk.json.mode, 'github');
        assert.equal(chk.json.hasUpdate, false);
        assert.equal(chk.json.ok, false);
        assert.equal(chk.json.status, 'fetch_failed');

        // Apply must never restart when no update was confirmed
        const app0 = await reqJson(base, '/internal/update/apply', {
            method: 'POST',
            headers: { 'x-cluster-secret': 'super-cluster-key' },
            body: {},
        });
        assert.equal(app0.status, 200);
        assert.equal(app0.json.updated, false);
        assert.equal(app0.json.restarted, false);
        assert.deepEqual(exits, []);

        // The removed git mode must never be invoked
        assert.equal(execCalls.filter((c) => c.startsWith('git ')).length, 0);
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('9. Pure-HTTPS GitHub Updater (NO .git / Pterodactyl zip mode): blob SHA-1 check, 304 ETag no-op, pure-Node tar.gz extract & protected data/.env', async () => {
    const zlib = require('zlib');
    const { gitBlobSha1 } = require('../src/updater');

    const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'june-ptero-root-'));
    const dataDir = path.join(fakeRoot, 'data');
    fs.mkdirSync(path.join(fakeRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'sessions', '2348011112222'), { recursive: true });

    const pkgV1 = Buffer.from(JSON.stringify({ name: 'june-mini-web', version: '1.0.0' }, null, 2));
    const helloV1 = Buffer.from('module.exports = "v1";\n');
    const helloV2 = Buffer.from('module.exports = "v2-updated";\n');
    fs.writeFileSync(path.join(fakeRoot, 'package.json'), pkgV1);
    fs.writeFileSync(path.join(fakeRoot, 'src', 'hello.js'), helloV1);
    fs.writeFileSync(path.join(fakeRoot, '.env'), 'ADMIN_PASSWORD=keep-secret\n');
    fs.writeFileSync(path.join(dataDir, 'sessions', '2348011112222', 'creds.json'), '{"safe":true}');

    // Build a real POSIX ustar .tar.gz archive (including protected .env & data/ paths that MUST be ignored!)
    function buildTarGz(files) {
        const blocks = [];
        for (const { name, content } of files) {
            const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
            const hdr = Buffer.alloc(512, 0);
            hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
            hdr.write('0000644\0', 100, 8, 'utf8');
            hdr.write('0000000\0', 108, 8, 'utf8');
            hdr.write('0000000\0', 116, 8, 'utf8');
            hdr.write(buf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
            hdr.write('00000000000\0', 136, 12, 'utf8');
            hdr.fill(0x20, 148, 156);
            hdr[156] = '0'.charCodeAt(0);
            hdr.write('ustar\0', 257, 6, 'utf8');
            hdr.write('00', 263, 2, 'utf8');
            let sum = 0;
            for (let i = 0; i < 512; i++) sum += hdr[i];
            hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
            blocks.push(hdr);
            blocks.push(buf);
            const rem = buf.length % 512;
            if (rem) blocks.push(Buffer.alloc(512 - rem, 0));
        }
        blocks.push(Buffer.alloc(1024, 0));
        return zlib.gzipSync(Buffer.concat(blocks));
    }

    const remoteState = {
        sha: 'aaaa111111111111111111111111111111111111',
        treeSha: 'tree111',
        etag: '"etag-v1"',
        message: 'Initial zip deploy',
        blobs: [
            { path: 'package.json', type: 'blob', sha: gitBlobSha1(pkgV1) },
            { path: 'src/hello.js', type: 'blob', sha: gitBlobSha1(helloV1) },
        ],
        tarGz: null,
        etag304Hits: 0,
    };

    const fakeFetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/commits/main')) {
            if (opts?.headers?.['If-None-Match'] === remoteState.etag) {
                remoteState.etag304Hits++;
                return { status: 304, ok: false, headers: new Map() };
            }
            return {
                status: 200,
                ok: true,
                headers: new Map([['etag', remoteState.etag]]),
                json: async () => ({
                    sha: remoteState.sha,
                    commit: { message: remoteState.message, tree: { sha: remoteState.treeSha } },
                }),
            };
        }
        if (u.includes('/git/trees/')) {
            return { status: 200, ok: true, json: async () => ({ tree: remoteState.blobs }) };
        }
        if (u.includes('/compare/')) {
            return {
                status: 200,
                ok: true,
                json: async () => ({
                    status: 'ahead',
                    ahead_by: 1,
                    commits: [{ sha: remoteState.sha, commit: { message: remoteState.message } }],
                    files: [{ filename: 'src/hello.js' }],
                }),
            };
        }
        if (u.includes('codeload.github.com')) {
            return {
                status: 200,
                ok: true,
                arrayBuffer: async () => remoteState.tarGz,
            };
        }
        throw new Error('Unexpected fetch URL: ' + u);
    };

    const exits = [];
    const srv = await startServer({
        port: 0,
        dataDir,
        nodeId: 'Ptero-NoGit-1',
        clusterSecret: 'ptero-key',
        silent: true,
        bootSaved: false,
        startHeartbeat: false,
        updaterRootDir: fakeRoot,
        updaterFetchImpl: fakeFetch,
        updateExitCode: 75,
        onUpdateExit: (code) => exits.push(code),
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        // 1) First boot without .git AND without .update-state.json: blob SHA-1 matches -> NO update, NO restart!
        const chk0 = await reqJson(base, '/internal/update/check', {
            headers: { 'x-cluster-secret': 'ptero-key' },
        });
        assert.equal(chk0.status, 200);
        assert.equal(chk0.json.mode, 'github');
        assert.equal(chk0.json.supported, true);
        assert.equal(chk0.json.hasUpdate, false);
        assert.equal(chk0.json.status, 'up_to_date');
        assert.equal(chk0.json.currentCommit, 'aaaa111');

        // Apply while up-to-date hits 304 ETag and does NOT restart
        const app0 = await reqJson(base, '/internal/update/apply', {
            method: 'POST',
            headers: { 'x-cluster-secret': 'ptero-key' },
            body: {},
        });
        assert.equal(app0.json.updated, false);
        assert.equal(app0.json.restarted, false);
        assert.ok(remoteState.etag304Hits >= 1, 'Used conditional ETag 304 Not Modified (zero GitHub quota)');
        assert.equal(exits.length, 0);

        // 2) Push new commit on GitHub with updated src/hello.js (+ malicious .env/data paths that MUST be skipped!)
        remoteState.sha = 'bbbb222222222222222222222222222222222222';
        remoteState.etag = '"etag-v2"';
        remoteState.message = 'Ship v2 media & updater fix';
        remoteState.tarGz = buildTarGz([
            { name: 'june-mini-web-bbbb222/src/hello.js', content: helloV2 },
            { name: 'june-mini-web-bbbb222/.env', content: 'ADMIN_PASSWORD=HACKED\n' },
            { name: 'june-mini-web-bbbb222/data/sessions/2348011112222/creds.json', content: '{"wiped":true}' },
        ]);

        const app1 = await reqJson(base, '/internal/update/apply', {
            method: 'POST',
            headers: { 'x-cluster-secret': 'ptero-key' },
            body: { scheduleRestart: true },
        });
        assert.equal(app1.status, 200);
        assert.equal(app1.json.mode, 'github');
        assert.equal(app1.json.updated, true);
        assert.equal(app1.json.restarted, true);
        assert.equal(app1.json.fromCommit, 'aaaa111');
        assert.equal(app1.json.toCommit, 'bbbb222');

        // Verify src/hello.js updated, while .env & WhatsApp session creds were NEVER touched!
        assert.equal(fs.readFileSync(path.join(fakeRoot, 'src', 'hello.js'), 'utf8'), 'module.exports = "v2-updated";\n');
        assert.equal(fs.readFileSync(path.join(fakeRoot, '.env'), 'utf8'), 'ADMIN_PASSWORD=keep-secret\n');
        assert.equal(fs.readFileSync(path.join(dataDir, 'sessions', '2348011112222', 'creds.json'), 'utf8'), '{"safe":true}');

        // Wait for clean graceful exit with supervisor reload code 75
        await new Promise((r) => setTimeout(r, 950));
        assert.deepEqual(exits, [75], 'Cleanly flushed and signaled supervisor restart code 75');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(fakeRoot, { recursive: true, force: true });
    }
});

test('10. Status ghost-row filtering & LID dedup (exact count) + persistent SQLite channelMeta (canPost)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-10-'));
    const mock = createMockSocketFactory();
    const phone = '2348088899900';
    const wifeyPn = '2348122233344@s.whatsapp.net';
    const wifeyLid = '188776655443322@lid';
    const chanJid = '120363999000111222@newsletter';

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'status-chan-pass' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'June Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;
        sock.newsletterMetadata = async () => ({
            id: chanJid,
            thread_metadata: { name: { text: 'June Official' }, subscribers_count: 9120 },
            viewer_metadata: { role: 'OWNER' },
        });
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 60));

        // Link Wifey's LID <-> PN
        sock.ev.emit('contacts.upsert', [{ id: wifeyPn, lid: wifeyLid, name: 'Wifey' }]);

        const nowSec = Math.floor(Date.now() / 1000);
        // Emit 2 REAL statuses + 1 decryption stub + 1 unsupported protocol frame + 1 LID echo duplicate!
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                {
                    key: { remoteJid: 'status@broadcast', id: 'ST_REAL_1', participant: wifeyPn, fromMe: false },
                    messageTimestamp: nowSec - 600,
                    pushName: 'Wifey',
                    message: { conversation: 'Morning vibes!' },
                },
                {
                    // Duplicate LID echo of ST_REAL_1 within 1 second -> MUST collapse!
                    key: { remoteJid: 'status@broadcast', id: 'ST_DUP_LID_1', participant: wifeyLid, fromMe: false },
                    messageTimestamp: nowSec - 599,
                    pushName: 'Wifey',
                    message: { conversation: 'Morning vibes!' },
                },
                {
                    // CIPHERTEXT decryption stub -> MUST NOT enter status count!
                    key: { remoteJid: 'status@broadcast', id: 'ST_GHOST_STUB', participant: wifeyPn, fromMe: false },
                    messageTimestamp: nowSec - 400,
                    messageStubType: 2,
                },
                {
                    // Unsupported non-content frame -> MUST NOT enter status count!
                    key: { remoteJid: 'status@broadcast', id: 'ST_GHOST_UNSUP', participant: wifeyPn, fromMe: false },
                    messageTimestamp: nowSec - 300,
                    message: { statusNotificationMessage: { type: 1 } },
                },
                {
                    // Second REAL status (image media)
                    key: { remoteJid: 'status@broadcast', id: 'ST_REAL_2', participant: wifeyLid, fromMe: false },
                    messageTimestamp: nowSec - 120,
                    pushName: 'Wifey',
                    message: { imageMessage: { mimetype: 'image/jpeg', caption: 'Dinner time' } },
                },
            ],
        });

        // Also seed a legacy ghost row directly in SQLite (simulating pre-upgrade DB!)
        const inst = srv.sessionManager.getSession(phone);
        inst.chatStore.logMessage({
            chatJid: 'status@broadcast',
            id: 'ST_LEGACY_GHOST',
            ts: (nowSec - 200) * 1000,
            fromMe: false,
            sender: wifeyPn,
            pushName: 'Wifey',
            text: '· Unsupported message ·',
        });

        // Also seed a channel post so /api/updates sees the channel
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: chanJid, id: 'CH_POST_1', fromMe: true },
                messageTimestamp: nowSec - 60,
                message: { conversation: 'Welcome to June Chat!' },
            }],
        });

        // Fetch /api/messages once to populate channelMeta into SQLite
        const m1 = await reqJson(base, `/api/messages?jid=${encodeURIComponent(chanJid)}`, { cookie });
        assert.equal(m1.status, 200);
        assert.equal(m1.json.channelInfo?.canPost, true);
        assert.equal(m1.json.channelInfo?.subscribers, 9120);

        // Verify persisted SQLite channelMeta row exists directly in store
        const dbChan = inst.chatStore.getChannelMeta(chanJid);
        assert.ok(dbChan, 'channelMeta persisted to webchat_channels SQLite table');
        assert.equal(dbChan.canPost, true);
        assert.equal(dbChan.role, 'OWNER');
        assert.equal(dbChan.subscribers, 9120);
        assert.equal(dbChan.name, 'June Official');

        // Verify /api/updates reports EXACTLY 2 statuses for Wifey (not 5 or 6!) + instant canPost on channel
        const upd = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd.status, 200);
        assert.equal(upd.json.statuses.length, 1);
        assert.equal(upd.json.statuses[0].count, 2, 'Ghost stubs, legacy unsupported rows, and LID dupes filtered out');
        assert.equal(upd.json.statuses[0].unread, 2);

        const st = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(wifeyPn)}`, { cookie });
        assert.equal(st.status, 200);
        assert.equal(st.json.items.length, 2, 'Status viewer shows exact 2 real bars matching main WhatsApp');

        const chRow = upd.json.channels.find((c) => c.jid === chanJid);
        assert.ok(chRow);
        assert.equal(chRow.canPost, true, '/api/updates exposes persisted canPost immediately');
        assert.equal(chRow.subscribers, 9120);

        // Verify /api/status returns user real name (meName) + phone number for June Chat header branding
        const stInfo = await reqJson(base, '/api/status', { cookie });
        assert.equal(stInfo.json.meName, 'June Owner');
        assert.equal(stInfo.json.number, phone);
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('Direct-chat header presence (last seen + active web online), Contact About pill & click-to-quote About', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-presence-about-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        nodeId: 'Node-Presence',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const phone = '2348099988776';
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'presence-test-pass' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        const presenceSent = [];
        const subscribedJids = [];
        const israelJid = '2349014311887@s.whatsapp.net';
        const israelLid = '120938475612345@lid';

        sock.sendPresenceUpdate = async (type, toJid) => { presenceSent.push({ type, toJid }); };
        sock.presenceSubscribe = async (jid) => { subscribedJids.push(jid); };
        sock.fetchStatus = async (jid) => [{ id: jid, status: { status: 'Omo', setAt: new Date() } }];
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'impeccable✌️😎' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }

        // Link LID <-> PN for Israel and seed a chat message
        const inst = srv.sessionManager.getSession(phone);
        inst.webChatHandle.handleLidMapping({ lid: israelLid, pn: israelJid });
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: israelJid, id: 'ISR_1', fromMe: false },
                pushName: 'Israel',
                messageTimestamp: Math.floor(Date.now() / 1000) - 120,
                message: { conversation: 'Yo bro' },
            }],
        });

        // Opening Israel's thread announces active web presence, subscribes both PN + LID, and returns Contact About ('Omo')
        const m1 = await reqJson(base, `/api/messages?jid=${encodeURIComponent(israelJid)}`, { cookie });
        assert.equal(m1.status, 200);
        assert.equal(m1.json.about, 'Omo', 'GET /api/messages returns contact About for floating avatar pill');
        await new Promise((r) => setTimeout(r, 30));
        assert.ok(presenceSent.some((p) => p.type === 'available'), 'Announces available presence so WhatsApp delivers last seen');
        assert.ok(subscribedJids.includes(israelJid), 'Subscribes canonical PN JID');
        assert.ok(subscribedJids.includes(israelLid), 'Subscribes related LID JID');

        // Presence update arriving with :device suffix normalizes cleanly (online -> unavailable with lastSeen)
        sock.ev.emit('presence.update', {
            id: israelJid,
            presences: { '2349014311887:14@s.whatsapp.net': { lastKnownPresence: 'available' } },
        });
        const mOnline = await reqJson(base, `/api/messages?jid=${encodeURIComponent(israelJid)}`, { cookie });
        assert.equal(mOnline.json.presence, 'available', 'Normalized :device presence resolves to online');

        const lastSeenSec = Math.floor(Date.now() / 1000) - 600;
        sock.ev.emit('presence.update', {
            id: israelJid,
            presences: { '2349014311887:14@s.whatsapp.net': { lastKnownPresence: 'unavailable', lastSeen: lastSeenSec } },
        });
        const mLastSeen = await reqJson(base, `/api/messages?jid=${encodeURIComponent(israelJid)}`, { cookie });
        assert.equal(mLastSeen.json.presence, null, 'unavailable clears live online presence');
        assert.equal(mLastSeen.json.lastSeen, lastSeenSec * 1000, 'lastSeen timestamp exposed cleanly in ms');

        // Quoting contact's About via POST /api/send forwards Baileys { quoted } stanza cleanly
        const sendRes = await reqJson(base, '/api/send', {
            method: 'POST',
            cookie,
            body: { jid: israelJid, text: 'Ok', quotedAbout: 'Omo' },
        });
        assert.equal(sendRes.status, 200);
        const lastSent = sock.sent[sock.sent.length - 1];
        assert.equal(lastSent.jid, israelJid);
        assert.equal(lastSent.content.text, 'Ok');
        assert.ok(lastSent.opts?.quoted, 'Baileys sendMessage receives quoted About stanza');
        assert.equal(lastSent.opts.quoted.key.remoteJid, israelJid);
        assert.equal(lastSent.opts.quoted.key.fromMe, false);
        assert.ok(String(lastSent.opts.quoted.key.id).startsWith('ABOUT-'));
        assert.equal(lastSent.opts.quoted.message.conversation, 'Omo');

        // Reaction preview parity: own reaction never hijacks chat list preview/timestamp,
        // and incoming sticker reaction formats cleanly as "Reacted 🙏 to a sticker" (no 🩹 emoji)
        const hopeJid = '2348011223344@s.whatsapp.net';
        const baseSec = Math.floor(Date.now() / 1000) - 3600;
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                {
                    key: { remoteJid: hopeJid, id: 'HOPE_STK_1', fromMe: false },
                    pushName: 'Hope',
                    messageTimestamp: baseSec - 600,
                    message: { stickerMessage: { mimetype: 'image/webp' } },
                },
                {
                    key: { remoteJid: hopeJid, id: 'HOPE_TXT_2', fromMe: true },
                    messageTimestamp: baseSec,
                    message: { conversation: 'Good night sweetheart' },
                },
            ],
        });
        // Even if a stale own reaction row was stored in SQLite (pre-fix state), /api/chats must ignore it
        inst.chatStore.setLastReaction(hopeJid, {
            emoji: '🙏',
            fromMe: true,
            sender: 'me',
            msgId: 'HOPE_STK_1',
            targetText: '🩹 Sticker',
            ts: (baseSec + 1800) * 1000,
        });
        const chatsOwnRx = await reqJson(base, '/api/chats', { cookie });
        const hopeRow1 = chatsOwnRx.json.chats.find((c) => c.jid === hopeJid);
        assert.ok(hopeRow1, 'Hope chat present in /api/chats');
        assert.equal(hopeRow1.preview, 'Good night sweetheart', 'Own reaction never overwrites newer chat preview');
        assert.equal(hopeRow1.lastTs, baseSec * 1000, 'Own reaction never bumps chat timestamp');

        // Incoming reaction from Hope on a sticker uses clean natural phrasing without 🩹
        sock.ev.emit('messages.reaction', [{
            key: { remoteJid: hopeJid, id: 'HOPE_STK_1', fromMe: false },
            reaction: {
                text: '🙏',
                key: { remoteJid: hopeJid, fromMe: false, id: 'RX_HOPE_1' },
                senderTimestampMs: (baseSec + 120) * 1000,
            },
            pushName: 'Hope',
        }]);
        const chatsInRx = await reqJson(base, '/api/chats', { cookie });
        const hopeRow2 = chatsInRx.json.chats.find((c) => c.jid === hopeJid);
        assert.equal(hopeRow2.preview, 'Reacted 🙏 to a sticker', 'Incoming sticker reaction uses clean WhatsApp phrasing without 🩹');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('WhatsApp Web Settings APIs: Profile, About, Display Name, Avatar & Privacy controls', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-settings-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        nodeId: 'Node-Settings',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const phone = '2348077766554';
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'settings-test-pass' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        const calls = [];
        let currentAbout = 'Available';
        const blockedJid = '2348022233344@s.whatsapp.net';

        sock.fetchStatus = async (jid) => [{ id: jid, status: { status: currentAbout, setAt: new Date() } }];
        sock.updateProfileStatus = async (st) => { currentAbout = st; calls.push({ fn: 'updateProfileStatus', st }); };
        sock.updateProfileName = async (nm) => { calls.push({ fn: 'updateProfileName', nm }); };
        sock.updateProfilePicture = async (jid, buf) => { calls.push({ fn: 'updateProfilePicture', jid, bytes: buf.length }); };
        sock.removeProfilePicture = async (jid) => { calls.push({ fn: 'removeProfilePicture', jid }); };
        let currentUsername = 'Impeccable01';
        sock.getMyUsername = async () => currentUsername;
        sock.setUsername = async (u) => { currentUsername = u; calls.push({ fn: 'setUsername', u }); };
        sock.deleteUsername = async () => { currentUsername = null; calls.push({ fn: 'deleteUsername' }); };
        sock.checkUsername = async (u) => ({ available: u !== 'taken_name', username: u });
        sock.fetchPrivacySettings = async () => ({
            last: 'contacts',
            online: 'match_last_seen',
            profile: 'all',
            status: 'contacts',
            readreceipts: 'all',
            groupadd: 'contacts',
        });
        sock.updateLastSeenPrivacy = async (v) => { calls.push({ fn: 'updateLastSeenPrivacy', v }); };
        sock.updateReadReceiptsPrivacy = async (v) => { calls.push({ fn: 'updateReadReceiptsPrivacy', v }); };
        sock.updateDefaultDisappearingMode = async (d) => { calls.push({ fn: 'updateDefaultDisappearingMode', d }); };
        sock.fetchBlocklist = async () => [blockedJid];

        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'impeccable✌️😎' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }

        // 1. GET /api/me/profile returns live About, Name, @username, Number, JID
        const prof1 = await reqJson(base, '/api/me/profile', { cookie });
        assert.equal(prof1.status, 200);
        assert.equal(prof1.json.name, 'impeccable✌️😎');
        assert.equal(prof1.json.username, 'Impeccable01');
        assert.equal(prof1.json.about, 'Available');
        assert.equal(prof1.json.jid, `${phone}@s.whatsapp.net`);

        // 1b. Check & update @username + verify /api/status propagates meUsername
        const chkU = await reqJson(base, '/api/me/username/check?u=JuneBoss01', { cookie });
        assert.equal(chkU.status, 200);
        assert.equal(chkU.json.available, true);
        const setU = await reqJson(base, '/api/me/username', { method: 'POST', cookie, body: { username: '@JuneBoss01' } });
        assert.equal(setU.status, 200);
        assert.equal(setU.json.username, 'JuneBoss01');
        assert.ok(calls.some((c) => c.fn === 'setUsername' && c.u === 'JuneBoss01'));
        const stWithU = await reqJson(base, '/api/status', { cookie });
        assert.equal(stWithU.json.meUsername, 'JuneBoss01');
        const rmU = await reqJson(base, '/api/me/username', { method: 'POST', cookie, body: { remove: true } });
        assert.equal(rmU.status, 200);
        assert.equal(rmU.json.username, '');
        assert.ok(calls.some((c) => c.fn === 'deleteUsername'));

        // 1c. Raw USync <username/> Buffer fallback when getMyUsername returns null
        sock.getMyUsername = async () => null;
        sock.query = async () => ({
            tag: 'iq',
            attrs: { type: 'result' },
            content: [{
                tag: 'usync',
                attrs: {},
                content: [{
                    tag: 'list',
                    attrs: {},
                    content: [{
                        tag: 'user',
                        attrs: { jid: `${phone}@s.whatsapp.net` },
                        content: [{ tag: 'username', attrs: {}, content: Buffer.from('Impeccable01', 'utf8') }],
                    }],
                }],
            }],
        });
        const profUsync = await reqJson(base, '/api/me/profile?refresh=1', { cookie });
        assert.equal(profUsync.status, 200);
        assert.equal(profUsync.json.username, 'Impeccable01', 'Raw USync Buffer <username/> fallback resolves @username');

        // 2. POST /api/me/about updates real WhatsApp About & warms cache
        const updAbout = await reqJson(base, '/api/me/about', {
            method: 'POST',
            cookie,
            body: { about: 'Building June Chat 🚀' },
        });
        assert.equal(updAbout.status, 200);
        assert.equal(updAbout.json.about, 'Building June Chat 🚀');
        assert.ok(calls.some((c) => c.fn === 'updateProfileStatus' && c.st === 'Building June Chat 🚀'));
        const prof2 = await reqJson(base, '/api/me/profile', { cookie });
        assert.equal(prof2.json.about, 'Building June Chat 🚀');

        // 3. POST /api/me/name updates Display Name & propagates to /api/status
        const updName = await reqJson(base, '/api/me/name', {
            method: 'POST',
            cookie,
            body: { name: 'June Boss' },
        });
        assert.equal(updName.status, 200);
        assert.equal(updName.json.name, 'June Boss');
        const stAfter = await reqJson(base, '/api/status', { cookie });
        assert.equal(stAfter.json.meName, 'June Boss');

        // 4. POST /api/me/avatar upload + remove
        const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
        const avUp = await reqJson(base, '/api/me/avatar', { method: 'POST', cookie, body: { data: fakeJpg } });
        assert.equal(avUp.status, 200);
        assert.ok(calls.some((c) => c.fn === 'updateProfilePicture' && c.bytes === 6));
        const avRm = await reqJson(base, '/api/me/avatar', { method: 'POST', cookie, body: { remove: true } });
        assert.equal(avRm.status, 200);
        assert.ok(calls.some((c) => c.fn === 'removeProfilePicture'));

        // 5. GET & POST /api/me/privacy (settings + blocked contacts)
        const priv = await reqJson(base, '/api/me/privacy', { cookie });
        assert.equal(priv.status, 200);
        assert.equal(priv.json.settings.last, 'contacts');
        assert.equal(priv.json.settings.online, 'match_last_seen');
        assert.ok(priv.json.blocked.some((b) => b.jid === blockedJid), 'Blocked list returned in Privacy');

        const setLast = await reqJson(base, '/api/me/privacy', { method: 'POST', cookie, body: { setting: 'last', value: 'none' } });
        assert.equal(setLast.status, 200);
        const setRR = await reqJson(base, '/api/me/privacy', { method: 'POST', cookie, body: { setting: 'readreceipts', value: 'none' } });
        assert.equal(setRR.status, 200);
        const setDis = await reqJson(base, '/api/me/privacy', { method: 'POST', cookie, body: { setting: 'disappearing', value: 86400 } });
        assert.equal(setDis.status, 200);
        assert.ok(calls.some((c) => c.fn === 'updateLastSeenPrivacy' && c.v === 'none'));
        assert.ok(calls.some((c) => c.fn === 'updateReadReceiptsPrivacy' && c.v === 'none'));
        assert.ok(calls.some((c) => c.fn === 'updateDefaultDisappearingMode' && c.d === 86400));

        // 6. Standalone Multi-Account Switcher (add second account, list, switch with password, reject unauthorized, remove)
        const phone2 = '2348088899900';
        const pair2 = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            cookie,
            body: { phone: phone2, password: 'second-account-pass' },
        });
        assert.equal(pair2.status, 200);
        let mergedJar = ''; // claimed after WhatsApp confirms pairing
        const sock2 = mock.sockets.get(phone2);
        sock2.user = { id: `${phone2}:1@s.whatsapp.net`, name: 'Second' };
        sock2.authState.creds.registered = true;
        sock2.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone2}`, { cookie, headers: { 'x-pair-token': pair2.json.pairToken } }); mergedJar = claim.cookie; }
        const acctList = await reqJson(base, '/api/hub/accounts', { cookie: mergedJar });
        assert.equal(acctList.status, 200);
        assert.equal(acctList.json.activePhone, phone2);
        assert.equal(acctList.json.accounts.length, 2, 'Both accounts kept in signed vault');

        const swBack = await reqJson(base, '/api/hub/accounts/switch', { method: 'POST', cookie: mergedJar, body: { phone, password: 'settings-test-pass' } });
        assert.equal(swBack.status, 200);
        assert.equal(swBack.json.phone, phone);

        const swUnauth = await reqJson(base, '/api/hub/accounts/switch', { method: 'POST', cookie: swBack.cookie, body: { phone: '2348011199988' } });
        assert.equal(swUnauth.status, 401, 'Unauthenticated phone cannot be switched into');

        const rm2 = await reqJson(base, '/api/hub/accounts/remove', { method: 'POST', cookie: swBack.cookie, body: { phone: phone2 } });
        assert.equal(rm2.status, 200);
        const acctAfter = await reqJson(base, '/api/hub/accounts', { cookie: rm2.cookie });
        assert.equal(acctAfter.json.accounts.length, 1);
        assert.equal(acctAfter.json.accounts[0].phone, phone);
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('13. Canonical Auth June Meta AI: threads CRUD, SSE live streaming, vision & generated image persistence, and vendored metaAiClient crypto helpers', async () => {
    // 1. Verify vendored Canonical Auth Meta AI ESM module & RSA-OAEP + AES-GCM crypto helpers directly
    const realMod = await import('../src/webchat/metaAiClient.mjs');
    assert.equal(typeof realMod.authenticateWhatsAppWebCanonical, 'function');
    assert.equal(typeof realMod.listMetaAiThreads, 'function');
    assert.equal(typeof realMod.createMetaAiThread, 'function');
    assert.equal(typeof realMod.deleteMetaAiThread, 'function');
    assert.equal(typeof realMod.askMetaAi, 'function');
    assert.equal(typeof realMod.attachMetaAiHook, 'function');
    assert.equal(realMod.normalizeBotThreadJid('999123456789'), '999123456789@bot');
    assert.equal(realMod.extractCompanionDeviceId({ user: { id: '2348158109977:42@s.whatsapp.net' } }), 42);
    assert.match(realMod.computeJazoest('token123'), /^2\d+$/);

    // Round-trip Canonical Auth RSA-OAEP(SHA-1) + AES-256-GCM token decryption test (matches WAWebAccountLinkingCryptoUtils)
    const { publicKey, privateKey, pem } = realMod.generateRsaOaepKeyPair();
    assert.ok(pem.includes('BEGIN PUBLIC KEY'));
    const cryptoNode = require('crypto');
    const aesKey = cryptoNode.randomBytes(32);
    const iv = cryptoNode.randomBytes(12);
    const cipher = cryptoNode.createCipheriv('aes-256-gcm', aesKey, iv);
    const outerJson = Buffer.from(JSON.stringify({ data: JSON.stringify({ wa_token: 'canonical_tok_ok' }) }), 'utf8');
    const encData = Buffer.concat([cipher.update(outerJson), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const encAesKey = cryptoNode.publicEncrypt(
        { key: publicKey, padding: cryptoNode.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
        aesKey
    );
    const decrypted = realMod.decryptRsaOaepAesGcmPayload(privateKey, {
        key: encAesKey.toString('base64'),
        data: encData.toString('base64'),
        nonce: iv.toString('base64'),
        tag: authTag.toString('base64'),
    });
    assert.deepEqual(decrypted, { wa_token: 'canonical_tok_ok' });

    // 2. End-to-end Worker API + SQLite + SSE streaming test with mock Canonical Meta AI client
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-metaai-'));
    const phone = '2348158109977';
    const mock = createMockSocketFactory();
    const createdThreads = [
        { jid: '190011223344@bot', name: 'Synced Canonical Thread', generatedEmoji: '🚀' },
    ];
    const deletedJids = [];
    const fakeGenPng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

    const mockMetaAiClient = {
        extractCompanionNoiseCredentials: () => ({ staticKeyPair: true }),
        extractCompanionDeviceId: () => 5,
        listMetaAiThreads: async () => [...createdThreads],
        createMetaAiThread: async (_sock, { name }) => {
            const t = { jid: '190099887766@bot', name: name || 'June Meta AI', generatedEmoji: '✨' };
            createdThreads.push(t);
            return t;
        },
        deleteMetaAiThread: async (_sock, jid) => {
            deletedJids.push(jid);
            return true;
        },
        askMetaAi: async (_sock, prompt, opts = {}) => {
            if (typeof opts.onProgress === 'function') {
                opts.onProgress('Thinking over Canonical Auth…');
                await new Promise((r) => setTimeout(r, 140));
                opts.onProgress('Streaming answer from June Meta AI…');
            }
            return {
                text: `Answer to: ${prompt}${opts.thinkHard ? ' [Think Hard]' : ''}${opts.imageBuffer ? ` [Vision:${opts.imageBuffer.length}B]` : ''}`,
                targetJid: opts.targetBotJid || '190099887766@bot',
                threadName: opts.threadName || 'June Meta AI',
                route: 'canonical-wass',
                replyMsgId: `MAI_REPLY_${Date.now()}`,
                promptTimestamp: Math.floor(Date.now() / 1000),
                replyTimestamp: Math.floor(Date.now() / 1000),
                sources: [{ title: 'Meta AI Docs', url: 'https://ai.meta.com/' }],
                imageBuffer: fakeGenPng,
                imageMime: 'image/png',
            };
        },
    };

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        metaAiClient: mockMetaAiClient,
        silent: true,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'meta-ai-password' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        sock.user = { id: `${phone}:5@s.whatsapp.net`, name: 'Impeccable' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 50));

        // Verify /chat renders June Meta AI rail button, mobile FAB & workspace + JS asset loads
        const htmlRes = await fetch(`${base}/chat`, { headers: { Cookie: cookie } });
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.ok(html.includes('id="rail-meta-ai"'), '/chat includes desktop June Meta AI rail button');
        assert.ok(html.includes('id="mobile-meta-ai-fab"'), '/chat includes mobile floating Meta AI FAB');
        assert.ok(html.includes('id="meta-ai-view"'), '/chat includes June Meta AI workspace');
        const jsRes = await fetch(`${base}/webchat-assets/js/metaAi.js`, { headers: { Cookie: cookie } });
        assert.equal(jsRes.status, 200);
        const metaAiJsText = await jsRes.text();
        assert.ok(metaAiJsText.includes('fmtAiTime('), 'metaAi.js normalizes Unix seconds to ms for fmtTime()');
        const iconsText = await (await fetch(`${base}/webchat-assets/js/icons.js`, { headers: { Cookie: cookie } })).text();
        const ringLine = iconsText.split('\n').find((l) => l.includes('metaAiRing:'));
        assert.ok(ringLine && !ringLine.includes('url(#'), 'metaAiRing SVG avoids duplicate gradient IDs hidden on mobile');
        const cssText = await (await fetch(`${base}/webchat-assets/css/components.css`, { headers: { Cookie: cookie } })).text();
        assert.equal(/var\(--(?:bg-chat|bg-panel|bubble-out|bubble-in|head-h)\)/.test(cssText), false, 'components.css uses real tokens.css variables');

        // Sync Canonical threads from WhatsApp
        const tList = await reqJson(base, '/api/meta-ai/threads?refresh=1', { cookie });
        assert.equal(tList.status, 200);
        assert.equal(tList.json.canonicalCapable, true);
        assert.ok(tList.json.threads.some((t) => t.jid === '867051314767696@bot' && t.isMain));
        assert.ok(tList.json.threads.some((t) => t.jid === '190011223344@bot' && t.name === 'Synced Canonical Thread'));

        // Create a dedicated Canonical thread
        const tCreate = await reqJson(base, '/api/meta-ai/threads', {
            method: 'POST',
            cookie,
            body: { name: 'Coding Helper' },
        });
        assert.equal(tCreate.status, 200);
        assert.equal(tCreate.json.thread.jid, '190099887766@bot');
        assert.equal(tCreate.json.thread.name, 'Coding Helper');

        // Open SSE stream to capture live meta_ai_progress & meta_ai_done events
        const sseAbort = new AbortController();
        const sseEvents = [];
        const sseRes = await fetch(`${base}/api/events`, {
            headers: { Cookie: cookie },
            signal: sseAbort.signal,
        });
        assert.equal(sseRes.status, 200);
        const sseReader = sseRes.body.getReader();
        const pumpPromise = (async () => {
            let buf = '';
            try {
                while (true) {
                    const { value, done } = await sseReader.read();
                    if (done) break;
                    buf += Buffer.from(value).toString('utf8');
                    const frames = buf.split('\n\n');
                    buf = frames.pop() || '';
                    for (const f of frames) {
                        const evMatch = f.match(/event:\s*(\S+)/);
                        const dataMatch = f.match(/data:\s*(.*)/);
                        if (evMatch && dataMatch) {
                            try { sseEvents.push({ event: evMatch[1], data: JSON.parse(dataMatch[1]) }); } catch (_) {}
                        }
                    }
                }
            } catch (_) {}
        })();

        // Ask June Meta AI with Think Hard + Vision image attached
        const visionImg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22]).toString('base64');
        const askRes = await reqJson(base, '/api/meta-ai/ask', {
            method: 'POST',
            cookie,
            body: {
                reqId: 'test_req_01',
                prompt: 'Summarize this architecture',
                threadJid: '190099887766@bot',
                thinkHard: true,
                imageData: visionImg,
                imageMime: 'image/jpeg',
            },
        });
        await new Promise((r) => setTimeout(r, 80));
        sseAbort.abort();
        await pumpPromise;

        assert.equal(askRes.status, 200);
        assert.equal(askRes.json.threadJid, '190099887766@bot');
        assert.ok(askRes.json.assistantMsg.text.includes('Summarize this architecture [Think Hard] [Vision:6B]'));
        assert.ok(askRes.json.assistantMsg.imageUrl.startsWith('/api/meta-ai/image/'));
        assert.equal(askRes.json.assistantMsg.sources[0].url, 'https://ai.meta.com/');
        assert.ok(sseEvents.some((e) => e.event === 'meta_ai_progress' && e.data.reqId === 'test_req_01'), 'SSE emitted live meta_ai_progress');
        assert.ok(sseEvents.some((e) => e.event === 'meta_ai_done' && e.data.reqId === 'test_req_01'), 'SSE emitted meta_ai_done');

        // Verify generated image binary endpoint & persisted thread history
        const imgFetch = await fetch(`${base}${askRes.json.assistantMsg.imageUrl}`, { headers: { Cookie: cookie } });
        assert.equal(imgFetch.status, 200);
        assert.equal(imgFetch.headers.get('content-type'), 'image/png');
        const imgBytes = Buffer.from(await imgFetch.arrayBuffer());
        assert.deepEqual(imgBytes, fakeGenPng);

        const hist = await reqJson(base, `/api/meta-ai/messages?thread=${encodeURIComponent('190099887766@bot')}`, { cookie });
        assert.equal(hist.status, 200);
        assert.equal(hist.json.messages.length, 2);
        assert.equal(hist.json.messages[0].role, 'user');
        assert.equal(hist.json.messages[1].role, 'assistant');

        // Delete isolated Canonical thread
        const delRes = await reqJson(base, `/api/meta-ai/threads/${encodeURIComponent('190099887766@bot')}`, {
            method: 'DELETE',
            cookie,
        });
        assert.equal(delRes.status, 200);
        assert.ok(deletedJids.includes('190099887766@bot'));
        assert.equal(delRes.json.threads.some((t) => t.jid === '190099887766@bot'), false);
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('14. 2-way Meta AI sync: phone deviceSentMessage prompt + msmsg reply decrypt + SSE + history backfill + Clear', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-metaai-2way-'));
    const mock = createMockSocketFactory();
    const realMetaAiMod = await import('../src/webchat/metaAiClient.mjs');
    const { proto } = require('@whiskeysockets/baileys');

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });

    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348066677788';
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'meta-ai-2way-password' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        // sessionManager.js automatically calls attachMetaAiHook(sock) & bridges meta-ai.sync-message!
        sock.user = { id: `${phone}:1@s.whatsapp.net`, lid: '112233445566:1@lid', name: 'Impeccable' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 80));

        // Verify frontend SSE listener & handler are wired
        const apiJsRes = await fetch(`${base}/webchat-assets/js/api.js`, { headers: { Cookie: cookie } });
        const apiJs = await apiJsRes.text();
        assert.ok(apiJs.includes("'meta_ai_sync'"), 'api.js subscribes to meta_ai_sync SSE');
        const maiJsRes = await fetch(`${base}/webchat-assets/js/metaAi.js`, { headers: { Cookie: cookie } });
        const maiJs = await maiJsRes.text();
        assert.ok(maiJs.includes('export function handleMetaAiSync'), 'metaAi.js exports handleMetaAiSync');

        // Seed an older phone Meta AI exchange in webchat_messages (simulating HistorySync / earlier WhatsApp chat)
        const oldTsSec = Math.floor(Date.now() / 1000) - 600;
        sock.ev.emit('messages.upsert', {
            type: 'append',
            messages: [
                {
                    key: { id: 'HIST_PROMPT_1', remoteJid: '13135550002@s.whatsapp.net', fromMe: true },
                    message: { conversation: 'Old question from phone' },
                    messageTimestamp: oldTsSec,
                },
                {
                    key: { id: 'HIST_REPLY_1', remoteJid: '13135550002@s.whatsapp.net', fromMe: false },
                    message: { conversation: 'Old answer from Meta AI' },
                    messageTimestamp: oldTsSec + 2,
                },
            ],
        });

        // Open SSE stream to capture live meta_ai_sync pushes
        const sseEvents = [];
        const sseAbort = new AbortController();
        const sseRes = await fetch(`${base}/api/events`, {
            headers: { Cookie: cookie },
            signal: sseAbort.signal,
        });
        const sseReader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        const pumpPromise = (async () => {
            let buf = '';
            try {
                while (true) {
                    const { value, done } = await sseReader.read();
                    if (done) break;
                    buf += decoder.decode(value, { stream: true });
                    const frames = buf.split('\n\n');
                    buf = frames.pop() || '';
                    for (const f of frames) {
                        const evMatch = f.match(/event:\s*(\S+)/);
                        const dataMatch = f.match(/data:\s*(.*)/);
                        if (evMatch && dataMatch) {
                            try { sseEvents.push({ event: evMatch[1], data: JSON.parse(dataMatch[1]) }); } catch (_) {}
                        }
                    }
                }
            } catch (_) {}
        })();

        // 1) Simulate phone sending "Gnm" to Main Meta AI wrapped in deviceSentMessage with 32-byte messageSecret
        const crypto = require('crypto');
        const secret = crypto.randomBytes(32);
        const promptId = 'PHONE_PROMPT_GNM_1';
        const nowSec = Math.floor(Date.now() / 1000) - 30;
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: promptId, remoteJid: `${phone}@s.whatsapp.net`, fromMe: true },
                message: {
                    deviceSentMessage: {
                        destinationJid: '867051314767696@bot',
                        message: {
                            conversation: 'Gnm',
                            messageContextInfo: { messageSecret: secret },
                        },
                    },
                },
                messageTimestamp: nowSec,
            }],
        });

        // Helper to craft a genuine WhatsApp <enc type="msmsg"> stanza encrypted with WAWebBotMessageSecret
        function makeMsmsgStanza({ stanzaId, editTargetId, editType, text, tsSec, targetId = promptId, secretBytes = secret }) {
            const botJid = '867051314767696@bot';
            const targetSender = '112233445566@lid';
            const keyMsgId = (editTargetId && (editType === 'inner' || editType === 'last')) ? editTargetId : stanzaId;
            const key = realMetaAiMod.deriveBotMessageKey(secretBytes, { msgId: keyMsgId, targetSender, botJid });
            const iv = crypto.randomBytes(12);
            const plaintext = proto.Message.encode(proto.Message.create({ conversation: text })).finish();
            const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
            cipher.setAAD(Buffer.from(`${keyMsgId}\0${botJid}`, 'utf8'));
            const encPayload = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
            const envelope = proto.MessageSecretMessage.encode(
                proto.MessageSecretMessage.create({ encIv: iv, encPayload })
            ).finish();
            const content = [
                { tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: envelope },
                { tag: 'meta', attrs: { target_id: targetId, target_sender_jid: targetSender } },
            ];
            if (editType) {
                content.push({
                    tag: 'bot',
                    attrs: editTargetId ? { edit: editType, edit_target_id: editTargetId } : { edit: editType },
                });
            }
            return {
                tag: 'message',
                attrs: { from: botJid, id: stanzaId, type: 'text', t: String(tsSec) },
                content,
            };
        }

        // 2) Simulate Meta AI streaming reply via CB:message <enc type="msmsg"> (Baileys drops it -> our fallback decrypts!)
        sock.ws.emit('CB:message', makeMsmsgStanza({
            stanzaId: 'META_REPLY_1',
            editType: 'first',
            text: 'Hey again...',
            tsSec: nowSec + 1,
        }));
        await new Promise((r) => setTimeout(r, 520));
        sock.ws.emit('CB:message', makeMsmsgStanza({
            stanzaId: 'META_REPLY_1_EDIT_FINAL',
            editTargetId: 'META_REPLY_1',
            editType: 'last',
            text: "Hey again! Sounds like you're winding down for the night? What's up?",
            tsSec: nowSec + 2,
        }));
        await new Promise((r) => setTimeout(r, 550));

        // 3) Exact real Baileys decodeMessageNode + unwrapDeviceSentMessage behavior:
        //    CB:message carries recipient="867051314767696@bot", THEN Baileys rewrites
        //    msg.key.remoteJid = OWN phone JID and strips deviceSentMessage before emitting messages.upsert!
        const secretH = crypto.randomBytes(32);
        const promptHId = 'PHONE_PROMPT_H_REAL_BAILEYS';
        sock.ws.emit('CB:message', {
            tag: 'message',
            attrs: {
                id: promptHId,
                from: `${phone}@s.whatsapp.net`,
                recipient: '867051314767696@bot',
                type: 'text',
                t: String(nowSec + 10),
            },
            content: [],
        });
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: promptHId, remoteJid: `${phone}@s.whatsapp.net`, fromMe: true },
                message: {
                    conversation: 'H',
                    messageContextInfo: { messageSecret: secretH },
                },
                messageTimestamp: nowSec + 10,
            }],
        });
        sock.ws.emit('CB:message', makeMsmsgStanza({
            stanzaId: 'META_REPLY_H',
            editType: 'last',
            text: 'H 😄\nNa alphabet game we dey play? My turn: I',
            tsSec: nowSec + 11,
            targetId: promptHId,
            secretBytes: secretH,
        }));
        await new Promise((r) => setTimeout(r, 550));

        // 4) Safety-net targetPromptId recovery: prompt landed in self-chat WITHOUT CB:message recipient capture
        const secretFb = crypto.randomBytes(32);
        const promptFbId = 'PHONE_PROMPT_FALLBACK_RECOVERY';
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: promptFbId, remoteJid: `${phone}@s.whatsapp.net`, fromMe: true },
                message: {
                    conversation: 'Recovered prompt text',
                    messageContextInfo: { messageSecret: secretFb },
                },
                messageTimestamp: nowSec + 20,
            }],
        });
        sock.ws.emit('CB:message', makeMsmsgStanza({
            stanzaId: 'META_REPLY_FB',
            editType: 'last',
            text: 'Reply to recovered prompt',
            tsSec: nowSec + 21,
            targetId: promptFbId,
            secretBytes: secretFb,
        }));
        await new Promise((r) => setTimeout(r, 550));

        sseAbort.abort();
        await pumpPromise;

        // Verify SSE pushed live sync events for phone prompt, Baileys-rewritten "H", targetPromptId recovery, and decrypted replies
        const syncEvs = sseEvents.filter((e) => e.event === 'meta_ai_sync');
        assert.ok(syncEvs.some((e) => e.data.message.id === promptId && e.data.message.text === 'Gnm' && e.data.message.role === 'user'),
            'SSE pushed phone prompt Gnm live');
        assert.ok(syncEvs.some((e) => e.data.message.id === 'META_REPLY_1' && e.data.message.text.includes('winding down for the night') && e.data.message.role === 'assistant'),
            'SSE pushed decrypted msmsg reply with stable ID updated in place');
        assert.ok(syncEvs.some((e) => e.data.message.id === promptHId && e.data.message.text === 'H' && e.data.message.role === 'user'),
            'SSE pushed Baileys-unwrapped phone prompt H captured via CB:message attrs.recipient');
        assert.ok(syncEvs.some((e) => e.data.message.id === 'META_REPLY_H' && e.data.message.text.includes('alphabet game') && e.data.message.role === 'assistant'),
            'SSE pushed decrypted msmsg reply for H');
        assert.ok(syncEvs.some((e) => e.data.message.id === promptFbId && e.data.message.text === 'Recovered prompt text' && e.data.message.role === 'user'),
            'SSE auto-recovered missing phone prompt via reply targetPromptId');

        // Verify phone prompt "H" did NOT pollute "Message Yourself" chat!
        const selfMsgs = await reqJson(base, `/api/messages?jid=${encodeURIComponent(`${phone}@s.whatsapp.net`)}`, { cookie });
        assert.equal((selfMsgs.json.messages || []).some((m) => m.id === promptHId), false,
            'Baileys-rewritten phone Meta AI prompt H does not leak into Message Yourself');

        // Verify GET /api/meta-ai/messages returns BOTH backfilled history AND live phone exchanges without duplicate edits!
        const hist = await reqJson(base, `/api/meta-ai/messages?thread=${encodeURIComponent('867051314767696@bot')}`, { cookie });
        assert.equal(hist.status, 200);
        const ids = hist.json.messages.map((m) => m.id);
        assert.ok(ids.includes('HIST_PROMPT_1'), 'backfilled older phone prompt');
        assert.ok(ids.includes('HIST_REPLY_1'), 'backfilled older Meta AI reply');
        assert.ok(ids.includes(promptId), 'persisted live phone prompt');
        assert.ok(ids.includes('META_REPLY_1'), 'persisted decrypted msmsg reply');
        assert.ok(ids.includes(promptHId), 'persisted Baileys-unwrapped phone prompt H');
        assert.ok(ids.includes('META_REPLY_H'), 'persisted reply to H');
        assert.ok(ids.includes(promptFbId), 'persisted targetPromptId-recovered prompt');
        assert.ok(ids.includes('META_REPLY_FB'), 'persisted reply to recovered prompt');
        assert.equal(ids.includes('META_REPLY_1_EDIT_FINAL'), false, 'streaming edit updated META_REPLY_1 in place without creating duplicate bubble');
        const finalReply = hist.json.messages.find((m) => m.id === 'META_REPLY_1');
        assert.equal(finalReply.text, "Hey again! Sounds like you're winding down for the night? What's up?");

        // Verify Clear wipes Main history and does not resurrect pre-clear backfilled messages
        const clearRes = await reqJson(base, `/api/meta-ai/threads/${encodeURIComponent('867051314767696@bot')}`, {
            method: 'DELETE',
            cookie,
        });
        assert.equal(clearRes.status, 200);
        const afterClear = await reqJson(base, `/api/meta-ai/messages?thread=${encodeURIComponent('867051314767696@bot')}`, { cookie });
        assert.equal(afterClear.json.messages.length, 0, 'explicit Clear is respected and old webchat_messages are not re-imported');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('15. Web-Only Canonical Meta AI: mute forever + auto-deleteChat on WhatsApp, full SQLite history kept, hidden from /api/chats, Main Meta AI untouched', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-metaai-webonly-'));
    const mock = createMockSocketFactory();
    const realMetaAiMod = await import('../src/webchat/metaAiClient.mjs');
    const prevDelay = process.env.META_AI_HIDE_DELAY_MS;
    process.env.META_AI_HIDE_DELAY_MS = '25';

    const canonJid = '1998877665544@bot';
    const mainJid = '867051314767696@bot';
    const deletedCanonicalThreads = [];

    const mockMetaAiClient = {
        META_AI_FBID_JID: mainJid,
        META_AI_DEFAULT_THREAD_NAME: 'June Meta AI',
        hideCanonicalThreadOnWhatsApp: realMetaAiMod.hideCanonicalThreadOnWhatsApp,
        deleteMetaAiExchangeForMe: realMetaAiMod.deleteMetaAiExchangeForMe,
        async listMetaAiThreads() {
            return [{ jid: canonJid, name: 'Private AI', generatedEmoji: '✨', createdAt: 1700000000 }];
        },
        async createMetaAiThread(_sock, { name }) {
            return { jid: canonJid, name, generatedEmoji: '🔒' };
        },
        async deleteMetaAiThread(_sock, jid) {
            deletedCanonicalThreads.push(jid);
            return { ok: true };
        },
        async askMetaAi(_sock, prompt, opts) {
            const target = opts.targetBotJid || canonJid;
            const nowS = Math.floor(Date.now() / 1000);
            return {
                text: `Reply to: ${prompt}`,
                targetJid: target,
                route: 'shared-bot',
                isolatedThreadUsed: target !== mainJid,
                threadName: target === mainJid ? 'Main Meta AI' : 'Private AI',
                promptMsgId: `P_${target === mainJid ? 'MAIN' : 'CANON'}_${nowS}`,
                replyMsgId: `R_${target === mainJid ? 'MAIN' : 'CANON'}_${nowS}`,
                promptTimestamp: nowS - 1,
                replyTimestamp: nowS,
                sources: [],
            };
        },
    };

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        metaAiClient: mockMetaAiClient,
        silent: true,
    });

    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348099988877';
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'webonly-password' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        const modCalls = [];
        sock.chatModify = async (mod, jid) => {
            modCalls.push({ mod, jid });
            return { ok: true };
        };
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Impeccable' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 50));

        // 1) Creating a Canonical thread immediately mutes it forever on Main WhatsApp
        const createRes = await reqJson(base, '/api/meta-ai/threads', {
            method: 'POST',
            cookie,
            body: { name: 'Private AI' },
        });
        assert.equal(createRes.status, 200);
        await new Promise((r) => setTimeout(r, 40));
        const muteCall = modCalls.find((c) => c.jid === canonJid && 'mute' in c.mod);
        assert.ok(muteCall, 'Creating a Canonical thread immediately mutes it on WhatsApp');
        assert.ok(muteCall.mod.mute > Date.now() + 5 * 365 * 24 * 60 * 60 * 1000, 'Mute timestamp is long-term (~10 years)');

        // 2) Asking the Canonical thread saves history in June Web SQLite AND sends deleteChat to Main WhatsApp
        const askCanon = await reqJson(base, '/api/meta-ai/ask', {
            method: 'POST',
            cookie,
            body: { prompt: 'Secret June Web question', threadJid: canonJid },
        });
        assert.equal(askCanon.status, 200);
        await new Promise((r) => setTimeout(r, 120));

        const delChatCall = modCalls.find((c) => c.jid === canonJid && c.mod.delete === true);
        assert.ok(delChatCall, 'Canonical exchange triggers native deleteChat app-state sync to hide chat on Main WhatsApp');
        assert.equal(delChatCall.mod.lastMessages.length, 2, 'deleteChat includes both prompt and reply in lastMessages');
        assert.equal(delChatCall.mod.lastMessages[0].key.fromMe, true, 'first message in ascending range is user prompt');
        assert.equal(delChatCall.mod.lastMessages[1].key.fromMe, false, 'last message in ascending range is Meta AI reply');
        assert.ok(delChatCall.mod.lastMessages[1].messageTimestamp >= delChatCall.mod.lastMessages[0].messageTimestamp, 'timestamps ordered ascending');
        assert.equal(deletedCanonicalThreads.length, 0, 'Canonical thread on Meta server is NOT deleted (AI memory preserved)');

        // Full conversation history remains permanently in June Web SQLite
        const canonHist = await reqJson(base, `/api/meta-ai/messages?thread=${encodeURIComponent(canonJid)}`, { cookie });
        assert.equal(canonHist.status, 200);
        assert.equal(canonHist.json.messages.length, 2, 'June Web keeps full Canonical conversation history');

        // Canonical @bot JID is also hidden from June Web's regular /api/chats list!
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'LEAK_CHECK_1', remoteJid: canonJid, fromMe: false },
                message: { conversation: 'Should stay only in June Meta AI' },
                messageTimestamp: Math.floor(Date.now() / 1000),
            }],
        });
        const chatsRes = await reqJson(base, '/api/chats', { cookie });
        assert.equal((chatsRes.json.chats || []).some((c) => c.jid === canonJid), false,
            'Isolated Canonical @bot chat is excluded from regular /api/chats list');

        // 3) Asking Main Meta AI (867051314767696@bot) NEVER mutes or deletes Main Meta AI on WhatsApp!
        const beforeMain = modCalls.length;
        const askMain = await reqJson(base, '/api/meta-ai/ask', {
            method: 'POST',
            cookie,
            body: { prompt: 'Public Main Meta AI question', threadJid: mainJid },
        });
        assert.equal(askMain.status, 200);
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(modCalls.slice(beforeMain).some((c) => c.jid === mainJid), false,
            'Main Meta AI is NEVER muted or deleted on WhatsApp (2-way sync intact)');

        // 4) Fallback test: if deleteChat throws, hideCanonicalThreadOnWhatsApp falls back to deleteForMe
        const fbCalls = [];
        const fallbackSock = {
            chatModify: async (mod, jid) => {
                fbCalls.push({ mod, jid });
                if (mod.delete) throw new Error('app-state v6 unavailable');
                return { ok: true };
            },
        };
        const fbRes = await realMetaAiMod.hideCanonicalThreadOnWhatsApp(fallbackSock, {
            targetJid: '1887766554433@bot',
            promptMsgId: 'FB_P1',
            promptTimestamp: 1700000010,
            replyMsgId: 'FB_R1',
            replyTimestamp: 1700000012,
        });
        assert.equal(fbRes.muted, true);
        assert.equal(fbRes.chatDeleted, false);
        assert.equal(fbRes.fallbackDeleted?.replyDeleted, true, 'fell back to deleteForMe for reply');
        assert.equal(fbRes.fallbackDeleted?.promptDeleted, true, 'fell back to deleteForMe for prompt');
    } finally {
        if (prevDelay === undefined) delete process.env.META_AI_HIDE_DELAY_MS;
        else process.env.META_AI_HIDE_DELAY_MS = prevDelay;
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('16. Primary-phone read/view sync: 1:1 DM read-self (full & partial), Group read-self, Status read-self, live phone reply & LID/PN aliases', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-readsync-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });

    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348158109977';
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'read-sync-password' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, lid: '554433221100:1@lid', name: 'Impeccable' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 60));

        const nowS = Math.floor(Date.now() / 1000) - 60;
        const lordJid = '2348011112222@s.whatsapp.net';
        const lordLid = '777788889999@lid';
        const wifeyJid = '2348033334444@s.whatsapp.net';
        const graceJid = '2348055556666@s.whatsapp.net';
        const tosinJid = '2348077778888@s.whatsapp.net';
        const groupJid = '120363009988776655@g.us';
        const memberJid = '2348099990000@s.whatsapp.net';

        // Link LID <-> PN for supreme Lord
        sock.ev.emit('lid-mapping.update', { pn: lordJid, lid: lordLid });

        // Seed unread messages across DMs, Group, and Statuses
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                // supreme Lord: 3 incoming messages
                { key: { id: 'LORD_1', remoteJid: lordJid, fromMe: false }, message: { conversation: 'hi' }, messageTimestamp: nowS + 1, pushName: 'supreme Lord' },
                { key: { id: 'LORD_2', remoteJid: lordJid, fromMe: false }, message: { conversation: 'bro' }, messageTimestamp: nowS + 2, pushName: 'supreme Lord' },
                { key: { id: 'LORD_3', remoteJid: lordJid, fromMe: false }, message: { conversation: 'ok' }, messageTimestamp: nowS + 3, pushName: 'supreme Lord' },
                // Wifey: 4 older messages + 2 newer messages
                { key: { id: 'WIFEY_1', remoteJid: wifeyJid, fromMe: false }, message: { conversation: 'one' }, messageTimestamp: nowS + 10, pushName: 'Wifey' },
                { key: { id: 'WIFEY_2', remoteJid: wifeyJid, fromMe: false }, message: { conversation: 'two' }, messageTimestamp: nowS + 11, pushName: 'Wifey' },
                { key: { id: 'WIFEY_3', remoteJid: wifeyJid, fromMe: false }, message: { conversation: 'three' }, messageTimestamp: nowS + 12, pushName: 'Wifey' },
                { key: { id: 'WIFEY_4', remoteJid: wifeyJid, fromMe: false }, message: { conversation: 'four' }, messageTimestamp: nowS + 13, pushName: 'Wifey' },
                { key: { id: 'WIFEY_5', remoteJid: wifeyJid, fromMe: false }, message: { conversation: 'five' }, messageTimestamp: nowS + 20, pushName: 'Wifey' },
                { key: { id: 'WIFEY_6', remoteJid: wifeyJid, fromMe: false }, message: { conversation: 'six' }, messageTimestamp: nowS + 21, pushName: 'Wifey' },
                // Grace: 2 incoming messages (will be cleared by live phone reply)
                { key: { id: 'GRACE_1', remoteJid: graceJid, fromMe: false }, message: { conversation: 'Hey' }, messageTimestamp: nowS + 5, pushName: 'Grace Talli' },
                { key: { id: 'GRACE_2', remoteJid: graceJid, fromMe: false }, message: { conversation: 'You there?' }, messageTimestamp: nowS + 6, pushName: 'Grace Talli' },
                // Group J.X.O: 2 incoming messages (one mentioning us!)
                {
                    key: { id: 'GRP_1', remoteJid: groupJid, fromMe: false, participant: memberJid },
                    message: { extendedTextMessage: { text: `@${phone} check this`, contextInfo: { mentionedJid: [`${phone}@s.whatsapp.net`] } } },
                    messageTimestamp: nowS + 15,
                    pushName: 'Ndungu Eliud',
                },
                {
                    key: { id: 'GRP_2', remoteJid: groupJid, fromMe: false, participant: memberJid },
                    message: { conversation: 'Latest group msg' },
                    messageTimestamp: nowS + 16,
                    pushName: 'Ndungu Eliud',
                },
                // Brother Tosin: 2 statuses on status@broadcast
                { key: { id: 'ST_TOSIN_1', remoteJid: 'status@broadcast', fromMe: false, participant: tosinJid }, message: { conversation: 'Status slide 1' }, messageTimestamp: nowS + 30, pushName: 'Brother Tosin' },
                { key: { id: 'ST_TOSIN_2', remoteJid: 'status@broadcast', fromMe: false, participant: tosinJid }, message: { conversation: 'Status slide 2' }, messageTimestamp: nowS + 35, pushName: 'Brother Tosin' },
            ],
        });

        // Confirm initial unread counts before phone actions
        const beforeChats = (await reqJson(base, '/api/chats', { cookie })).json.chats || [];
        assert.equal(beforeChats.find((c) => c.jid === lordJid)?.unread, 3);
        assert.equal(beforeChats.find((c) => c.jid === wifeyJid)?.unread, 6);
        assert.equal(beforeChats.find((c) => c.jid === graceJid)?.unread, 2);
        assert.equal(beforeChats.find((c) => c.jid === groupJid)?.unread, 2);
        assert.equal(beforeChats.find((c) => c.jid === groupJid)?.unreadMentions, 1);

        const beforeUpd = (await reqJson(base, '/api/updates', { cookie })).json;
        const tosinBefore = (beforeUpd.statuses || []).find((s) => s.sender === tosinJid);
        assert.equal(tosinBefore?.unread, 2, 'Brother Tosin starts with 2 unviewed statuses');

        // 1) Phone reads ALL of supreme Lord via LID-addressed <receipt type="read-self">
        sock.ws.emit('CB:receipt', {
            tag: 'receipt',
            attrs: {
                type: 'read-self',
                from: `${phone}@s.whatsapp.net`,
                recipient: lordLid,
                recipient_pn: lordJid,
                id: 'LORD_3',
                t: String(nowS + 40),
            },
            content: [{ tag: 'list', attrs: {}, content: [{ tag: 'item', attrs: { id: 'LORD_1' } }, { tag: 'item', attrs: { id: 'LORD_2' } }] }],
        });

        // 2) Phone reads ONLY WIFEY_1..WIFEY_4 (leaving WIFEY_5 & WIFEY_6 unread!) via messages.update (Baileys 1:1 DM decode)
        sock.ev.emit('messages.update', [
            { key: { remoteJid: wifeyJid, id: 'WIFEY_4', fromMe: false }, update: { status: 4, messageTimestamp: nowS + 41 } },
        ]);

        // 3) Phone reads Group J.X.O via <receipt type="read-self" from="GROUP@g.us" participant="MEMBER"> (participant is original sender, NOT me!)
        sock.ws.emit('CB:receipt', {
            tag: 'receipt',
            attrs: {
                type: 'read-self',
                from: groupJid,
                participant: memberJid,
                id: 'GRP_2',
                t: String(nowS + 42),
            },
            content: [{ tag: 'list', attrs: {}, content: [{ tag: 'item', attrs: { id: 'GRP_1' } }] }],
        });

        // 4) Phone sends live reply to Grace Talli -> clears Grace's unread count automatically
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'GRACE_MY_REPLY', remoteJid: graceJid, fromMe: true },
                message: { conversation: 'Yes I am here!' },
                messageTimestamp: nowS + 43,
            }],
        });

        // 5a) Phone views ONLY slide 1 of Brother Tosin's 2 statuses -> unread drops 2 -> 1!
        sock.ws.emit('CB:receipt', {
            tag: 'receipt',
            attrs: {
                type: 'read-self',
                from: 'status@broadcast',
                participant: tosinJid,
                id: 'ST_TOSIN_1',
                t: String(nowS + 44),
            },
            content: [],
        });

        const midUpd = (await reqJson(base, '/api/updates', { cookie })).json;
        assert.equal((midUpd.statuses || []).find((s) => s.sender === tosinJid)?.unread, 1,
            'Viewing slide 1 on phone leaves exactly 1 unviewed status');

        // 5b) Phone views slide 2 of Brother Tosin's status -> unread drops 1 -> 0!
        sock.ws.emit('CB:receipt', {
            tag: 'receipt',
            attrs: {
                type: 'read-self',
                from: 'status@broadcast',
                participant: tosinJid,
                id: 'ST_TOSIN_2',
                t: String(nowS + 45),
            },
            content: [],
        });

        const afterUpd = (await reqJson(base, '/api/updates', { cookie })).json;
        assert.equal((afterUpd.statuses || []).find((s) => s.sender === tosinJid)?.unread, 0,
            'Viewing slide 2 on phone marks all Brother Tosin statuses viewed (0 unread)');

        // Verify ALL chat unread counts now match Main WhatsApp 1-to-1!
        const afterChats = (await reqJson(base, '/api/chats', { cookie })).json.chats || [];
        assert.equal(afterChats.find((c) => c.jid === lordJid)?.unread, 0, 'supreme Lord (LID read-self) cleared to 0');
        assert.equal(afterChats.find((c) => c.jid === wifeyJid)?.unread, 2, 'Wifey partial read keeps exactly 2 newer unread');
        assert.equal(afterChats.find((c) => c.jid === graceJid)?.unread, 0, 'Grace Talli cleared by live phone reply');
        assert.equal(afterChats.find((c) => c.jid === groupJid)?.unread, 0, 'Group J.X.O (read-self) cleared to 0');
        assert.equal(afterChats.find((c) => c.jid === groupJid)?.unreadMentions, 0, 'Group J.X.O @mention badge cleared to 0');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('17. Status Viewer: Reply, Like/Emoji Reactions, Phone Reaction Sync & Real canBeReshared / @mention Reshare Gating', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-status-actions-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });

    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348011223399';
        const meJid = `${phone}@s.whatsapp.net`;
        const posterJid = '2348055566677@s.whatsapp.net';
        const friendJid = '2348099988877@s.whatsapp.net';

        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'status-password-123' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing
        assert.ok(cookie);

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, lid: '112233445566778@lid', name: 'Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;

        const sentCalls = [];
        sock.sendMessage = async (jid, content, opts = {}) => {
            sentCalls.push({ jid, content, opts });
            return {
                key: { id: `SENT_${sentCalls.length}`, remoteJid: jid, fromMe: true },
                message: content?.text
                    ? { extendedTextMessage: { text: content.text, contextInfo: content.contextInfo } }
                    : (content?.react ? { reactionMessage: content.react } : { conversation: 'ok' }),
                messageTimestamp: Math.floor(Date.now() / 1000),
            };
        };
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 60));

        const nowS = Math.floor(Date.now() / 1000);
        // Seed one contact so collectStatusAudienceJids includes contacts
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                {
                    key: { id: 'FRIEND_MSG_1', remoteJid: friendJid, fromMe: false },
                    pushName: 'Friend',
                    message: { conversation: 'hey' },
                    messageTimestamp: nowS - 120,
                },
                // Slide 1: Reshare NOT enabled (default)
                {
                    key: { id: 'ST_NO_RESHARE', remoteJid: 'status@broadcast', participant: posterJid, fromMe: false },
                    pushName: 'Samson',
                    messageTimestamp: nowS - 40,
                    message: {
                        extendedTextMessage: {
                            text: 'Private Sunday vibes',
                            backgroundArgb: 0xff005c4b,
                            contextInfo: {
                                featureEligibilities: { canBeReshared: false },
                            },
                        },
                    },
                },
                // Slide 2: Reshare ENABLED by poster (featureEligibilities.canBeReshared = true)
                {
                    key: { id: 'ST_CAN_RESHARE', remoteJid: 'status@broadcast', participant: posterJid, fromMe: false },
                    pushName: 'Samson',
                    messageTimestamp: nowS - 30,
                    message: {
                        extendedTextMessage: {
                            text: 'Happy Cultural Sunday!',
                            backgroundArgb: 0xff111b21,
                            contextInfo: {
                                featureEligibilities: { canBeReshared: true },
                            },
                        },
                    },
                },
                // Slide 3: Poster @mentioned us -> reshare ALSO allowed!
                {
                    key: { id: 'ST_MENTIONED', remoteJid: 'status@broadcast', participant: posterJid, fromMe: false },
                    pushName: 'Samson',
                    messageTimestamp: nowS - 20,
                    message: {
                        extendedTextMessage: {
                            text: 'Shoutout to my guy!',
                            contextInfo: {
                                mentionedJid: [meJid],
                            },
                        },
                    },
                },
                // Slide 4: Reactions explicitly disabled (cannotBeReactedTo = true)
                {
                    key: { id: 'ST_NO_REACT', remoteJid: 'status@broadcast', participant: posterJid, fromMe: false },
                    pushName: 'Samson',
                    messageTimestamp: nowS - 10,
                    message: {
                        extendedTextMessage: {
                            text: 'Announcement only',
                            contextInfo: {
                                featureEligibilities: { cannotBeReactedTo: true, canBeReshared: false },
                            },
                        },
                    },
                },
            ],
        });

        // 1) Verify GET /api/updates/status exposes accurate WhatsApp capability flags
        const stRes = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(posterJid)}`, { cookie });
        assert.equal(stRes.status, 200);
        const byId = new Map((stRes.json.items || []).map((it) => [it.id, it]));
        assert.equal(byId.get('ST_NO_RESHARE')?.canReshare, false);
        assert.equal(byId.get('ST_NO_RESHARE')?.canReact, true);
        assert.equal(byId.get('ST_CAN_RESHARE')?.canReshare, true);
        assert.equal(byId.get('ST_CAN_RESHARE')?.reshareReason, 'poster_allowed');
        assert.equal(byId.get('ST_MENTIONED')?.canReshare, true);
        assert.equal(byId.get('ST_MENTIONED')?.reshareReason, 'mentioned');
        assert.equal(byId.get('ST_NO_REACT')?.canReact, false);
        assert.equal(byId.get('ST_NO_REACT')?.canReshare, false);

        // 2) Reshare on disallowed status MUST be rejected with 403
        const denyReshare = await reqJson(base, '/api/updates/reshare', {
            method: 'POST',
            cookie,
            body: { sender: posterJid, id: 'ST_NO_RESHARE' },
        });
        assert.equal(denyReshare.status, 403);

        // 3) Reshare on poster-allowed status succeeds with real WhatsApp StatusReshare attribution
        const okReshare = await reqJson(base, '/api/updates/reshare', {
            method: 'POST',
            cookie,
            body: { sender: posterJid, id: 'ST_CAN_RESHARE' },
        });
        assert.equal(okReshare.status, 200);
        const reshareCall = sentCalls.at(-1);
        assert.equal(reshareCall.jid, 'status@broadcast');
        assert.equal(reshareCall.content.text, 'Happy Cultural Sunday!');
        assert.equal(reshareCall.content.contextInfo?.statusAttributionType, 2);
        assert.equal(reshareCall.content.contextInfo?.statusAttributions?.[0]?.statusReshare?.source, 1);
        assert.ok(reshareCall.opts.statusJidList.includes(friendJid));

        // 4) Reshare on @mentioned status succeeds with MENTION_RESHARE attribution
        const mentionReshare = await reqJson(base, '/api/updates/reshare', {
            method: 'POST',
            cookie,
            body: { sender: posterJid, id: 'ST_MENTIONED' },
        });
        assert.equal(mentionReshare.status, 200);
        const mentionCall = sentCalls.at(-1);
        assert.equal(mentionCall.jid, 'status@broadcast');
        assert.equal(mentionCall.content.contextInfo?.statusAttributionType, 1);
        assert.equal(mentionCall.content.contextInfo?.statusAttributions?.[0]?.statusReshare?.source, 2);

        // 5) Quoted status reply sends a real DM to poster quoting status@broadcast
        const replyRes = await reqJson(base, '/api/updates/reply', {
            method: 'POST',
            cookie,
            body: { sender: posterJid, id: 'ST_CAN_RESHARE', text: 'Looking sharp!!' },
        });
        assert.equal(replyRes.status, 200);
        const replyCall = sentCalls.at(-1);
        assert.equal(replyCall.jid, posterJid);
        assert.equal(replyCall.content.text, 'Looking sharp!!');
        assert.equal(replyCall.opts.quoted?.key?.remoteJid, 'status@broadcast');
        assert.equal(replyCall.opts.quoted?.key?.id, 'ST_CAN_RESHARE');
        assert.equal(replyCall.opts.quoted?.key?.participant, posterJid);

        // 6) Status Like toggle ON, Quick Emoji Reaction, Like toggle OFF, and cannotBeReactedTo 403
        const likeOn = await reqJson(base, '/api/updates/react', {
            method: 'POST',
            cookie,
            body: { sender: posterJid, id: 'ST_CAN_RESHARE', like: true },
        });
        assert.equal(likeOn.status, 200);
        assert.equal(likeOn.json.liked, true);
        const likeCall = sentCalls.at(-1);
        assert.equal(likeCall.jid, 'status@broadcast');
        assert.equal(likeCall.content.react?.text, '💚');
        assert.equal(likeCall.content.react?.key?.id, 'ST_CAN_RESHARE');
        assert.ok(likeCall.opts.statusJidList.includes(posterJid));

        const emojiRx = await reqJson(base, '/api/updates/react', {
            method: 'POST',
            cookie,
            body: { sender: posterJid, id: 'ST_CAN_RESHARE', emoji: '😂' },
        });
        assert.equal(emojiRx.status, 200);
        assert.equal(emojiRx.json.myReaction, '😂');

        const likeOff = await reqJson(base, '/api/updates/react', {
            method: 'POST',
            cookie,
            body: { sender: posterJid, id: 'ST_CAN_RESHARE', like: false },
        });
        assert.equal(likeOff.status, 200);
        assert.equal(likeOff.json.liked, false);
        assert.equal(sentCalls.at(-1).content.react?.text, '');

        const denyReact = await reqJson(base, '/api/updates/react', {
            method: 'POST',
            cookie,
            body: { sender: posterJid, id: 'ST_NO_REACT', emoji: '😂' },
        });
        assert.equal(denyReact.status, 403);

        // 7) Primary-phone status like via messages.reaction syncs back into GET /api/updates/status
        sock.ev.emit('messages.reaction', [{
            key: { remoteJid: 'status@broadcast', id: 'ST_NO_RESHARE', fromMe: false, participant: posterJid },
            reaction: {
                text: '💚',
                key: { remoteJid: 'status@broadcast', id: 'PHONE_RX_1', fromMe: true },
            },
        }]);
        const afterSync = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(posterJid)}`, { cookie });
        const syncedItem = (afterSync.json.items || []).find((it) => it.id === 'ST_NO_RESHARE');
        assert.equal(syncedItem?.liked, true, 'Primary-phone status like syncs to June Web');

        // 8) Status ordering: viewed poster moves backward behind unviewed poster!
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'ST_FRIEND_OLDER', remoteJid: 'status@broadcast', participant: friendJid, fromMe: false },
                pushName: 'Friend',
                messageTimestamp: nowS - 200, // older than Samson's status
                message: { conversation: 'Unviewed older status' },
            }],
        });
        const beforeViewList = (await reqJson(base, '/api/updates', { cookie })).json.statuses || [];
        assert.equal(beforeViewList[0]?.sender, posterJid, 'While both unviewed, newer poster (Samson) is first');
        assert.equal(beforeViewList[1]?.sender, friendJid, 'Older unviewed poster (Friend) is second');

        // Mark Samson as viewed -> Samson must move backward so unviewed Friend moves forward!
        const viewedRes = await reqJson(base, '/api/updates/viewed', {
            method: 'POST',
            cookie,
            body: { sender: posterJid },
        });
        assert.equal(viewedRes.status, 200);
        const afterViewList = (await reqJson(base, '/api/updates', { cookie })).json.statuses || [];
        assert.equal(afterViewList[0]?.sender, friendJid, 'Unviewed poster (Friend) moves forward to index 0');
        assert.equal(afterViewList[1]?.sender, posterJid, 'Viewed poster (Samson) moves backward behind unviewed');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('18. Subscribed empty Channels (xwa2_newsletter_subscribed) + Channel Statuses (green ring, viewer, view receipt & reaction)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-ch-status-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });

    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348099112233';
        const test400Jid = '120363400000000400@newsletter';
        const test401Jid = '120363400000000401@newsletter';

        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'ch-status-password-123' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Impeccable' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;

        const nowS = Math.floor(Date.now() / 1000);
        const tuesdayS = nowS - 3 * 86400; // newer than Test401's Monday post
        const mondayS = nowS - 4 * 86400;

        // Mock w:mex xwa2_newsletter_subscribed (query_id 6388546374527196) + sendNode/CB:ack capture
        const sentNodes = [];
        let reactAckError = null;
        const origQuery = sock.query;
        sock.query = async (stanza) => {
            const qNode = Array.isArray(stanza?.content) ? stanza.content[0] : null;
            if (stanza?.attrs?.xmlns === 'w:mex' && qNode?.attrs?.query_id === '6388546374527196') {
                return {
                    tag: 'iq',
                    attrs: { type: 'result' },
                    content: [{
                        tag: 'result',
                        attrs: {},
                        content: Buffer.from(JSON.stringify({
                            data: {
                                xwa2_newsletter_subscribed: [
                                    {
                                        id: test400Jid,
                                        state: { type: 'ACTIVE' },
                                        thread_metadata: {
                                            name: { text: 'Test 400' },
                                            description: { text: 'Fresh channel' },
                                            subscribers_count: '1',
                                            creation_time: String(tuesdayS),
                                        },
                                        viewer_metadata: { role: 'OWNER' },
                                    },
                                ],
                            },
                        }), 'utf8'),
                    }],
                };
            }
            if (typeof origQuery === 'function') return origQuery(stanza);
            return { tag: 'iq', attrs: { type: 'result' }, content: [] };
        };

        sock.sendNode = async (node) => {
            sentNodes.push(node);
            if (node?.tag === 'status' && node?.attrs?.type === 'reaction') {
                setImmediate(() => {
                    sock.ws.emit('CB:ack', {
                        tag: 'ack',
                        attrs: {
                            from: node.attrs.to,
                            class: 'status',
                            id: node.attrs.id,
                            ...(reactAckError ? { error: reactAckError } : { server_id: node.attrs.server_id }),
                        },
                    });
                });
            } else if (node?.tag === 'receipt' && node?.attrs?.type === 'read-self') {
                setImmediate(() => {
                    sock.ws.emit('CB:ack', {
                        tag: 'ack',
                        attrs: {
                            from: node.attrs.to,
                            class: 'receipt',
                            type: 'read-self',
                            id: node.attrs.id,
                        },
                    });
                });
            }
        };

        // Mock newsletterFetchStatus returning an active 24h Channel Status on Test 400
        sock.newsletterFetchStatus = async (jid) => {
            if (jid !== test400Jid) return { statuses: [] };
            return {
                statuses: [{
                    id: 'CH_ST_1',
                    channelJid: test400Jid,
                    type: 'text',
                    serverId: '136',
                    messageTimestamp: nowS - 1800,
                    text: 'First channel status!',
                    backgroundArgb: 0xff005c4b,
                    message: {
                        extendedTextMessage: {
                            text: 'First channel status!',
                            backgroundArgb: 0xff005c4b,
                        },
                    },
                }],
            };
        };

        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 80));

        // Seed Test401 with an older regular post from Monday
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'T401_MSG_1', remoteJid: test401Jid, fromMe: false },
                message: { conversation: '.ping' },
                messageTimestamp: mondayS,
            }],
        });

        // Seed a normal contact status too so we verify Channel Statuses appear alongside normal statuses
        // in /api/updates.statuses and follow the exact same unviewed-first ordering!
        const contactJid = '2348099988776@s.whatsapp.net';
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'NORM_ST_1', remoteJid: 'status@broadcast', fromMe: false, participant: contactJid },
                message: { conversation: 'Normal friend status' },
                messageTimestamp: nowS - 3600,
                pushName: 'Friend',
            }],
        });

        // 1) GET /api/updates MUST list Test 400 (even with 0 feed messages!) BEFORE older Test401, with green ring,
        //    AND include Test 400's active Channel Status right inside statuses[] alongside normal contact statuses!
        const upd1 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd1.status, 200);
        const chans = upd1.json.channels || [];
        const c400 = chans.find((c) => c.jid === test400Jid);
        const c401 = chans.find((c) => c.jid === test401Jid);
        assert.ok(c400, 'Empty subscribed channel Test 400 appears in /api/updates');
        assert.equal(c400.name, 'Test 400');
        assert.equal(c400.canPost, true);
        assert.equal(c400.role, 'OWNER');
        assert.equal(c400.preview, 'The channel "Test 400" was created.');
        assert.equal(c400.statusCount, 1, 'Test 400 has 1 active channel status');
        assert.equal(c400.statusUnread, 1, 'Test 400 has 1 unviewed channel status (green ring!)');
        assert.ok(chans.indexOf(c400) < chans.indexOf(c401), 'Test 400 (Tuesday) sorts ahead of Test401 (Monday)');

        const sts1 = upd1.json.statuses || [];
        const chStEntry1 = sts1.find((s) => s.sender === test400Jid);
        const normStEntry1 = sts1.find((s) => s.sender === contactJid);
        assert.ok(chStEntry1, 'Active Channel Status appears in /api/updates statuses[] alongside normal statuses');
        assert.equal(chStEntry1.isChannelStatus, true);
        assert.equal(chStEntry1.name, 'Test 400');
        assert.equal(chStEntry1.count, 1);
        assert.equal(chStEntry1.unread, 1);
        assert.ok(normStEntry1, 'Normal contact status is also present in statuses[]');
        assert.ok(sts1.indexOf(chStEntry1) < sts1.indexOf(normStEntry1), 'Newer unviewed Channel Status sorts ahead of older unviewed contact status');

        // 2) Live newsletter.status event adds a second active channel status slide + sends Step 0 delivery ack
        sentNodes.length = 0;
        sock.ev.emit('newsletter.status', {
            id: 'CH_ST_2',
            channelJid: test400Jid,
            type: 'media',
            serverId: '137',
            messageTimestamp: nowS - 60,
            text: 'Second live channel status!',
            backgroundArgb: 0xff111b21,
            message: {
                extendedTextMessage: {
                    text: 'Second live channel status!',
                    backgroundArgb: 0xff111b21,
                },
            },
        });
        const deliveryAck = sentNodes.find((n) => n.tag === 'ack' && n.attrs?.class === 'status' && n.attrs?.id === 'CH_ST_2');
        assert.ok(deliveryAck, 'Step 0: live newsletter.status immediately sends <ack class="status">');
        assert.equal(deliveryAck.attrs.to, test400Jid);
        assert.equal(deliveryAck.attrs.type, 'media');

        // 3) GET /api/updates/status?sender=test400Jid opens the channel's 2 status slides
        const stRes = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(test400Jid)}`, { cookie });
        assert.equal(stRes.status, 200);
        assert.equal(stRes.json.isChannelStatus, true);
        assert.equal(stRes.json.name, 'Test 400');
        assert.equal(stRes.json.items.length, 2);
        assert.equal(stRes.json.items[0].text, 'First channel status!');
        assert.equal(stRes.json.items[0].serverId, '136');
        assert.equal(stRes.json.items[0].mediaJid, 'channel_status@broadcast');
        assert.equal(stRes.json.items[1].text, 'Second live channel status!');

        // 4a) Liking a channel status sends WA Web's exact <status type="reaction"> with green heart '💚'
        sentNodes.length = 0;
        const rxRes = await reqJson(base, '/api/updates/react', {
            method: 'POST',
            cookie,
            body: { sender: test400Jid, id: 'CH_ST_2', like: true },
        });
        assert.equal(rxRes.status, 200);
        assert.equal(rxRes.json.liked, true);
        assert.equal(rxRes.json.myReaction, '💚');
        const rxNode = sentNodes.find((n) => n.tag === 'status' && n.attrs?.type === 'reaction');
        assert.ok(rxNode, 'Sent WA Web <status type="reaction"> stanza via sendNode');
        assert.equal(rxNode.attrs.to, test400Jid);
        assert.equal(rxNode.attrs.server_id, '137');
        assert.match(rxNode.attrs.id, /^3EB0[0-9A-F]{18}$/, 'Reaction id matches 22-char WAWebMsgKey.newId()');
        assert.equal(rxNode.content?.[0]?.attrs?.code, '💚', 'Channel status reaction uses STATUS_LIKE_EMOJI 💚');

        // 4b) Unliking sends <status type="reaction" edit="7"><reaction/></status>
        sentNodes.length = 0;
        const unRxRes = await reqJson(base, '/api/updates/react', {
            method: 'POST',
            cookie,
            body: { sender: test400Jid, id: 'CH_ST_2', like: false },
        });
        assert.equal(unRxRes.status, 200);
        assert.equal(unRxRes.json.liked, false);
        assert.equal(unRxRes.json.myReaction, '');
        const unRxNode = sentNodes.find((n) => n.tag === 'status' && n.attrs?.type === 'reaction');
        assert.equal(unRxNode?.attrs?.edit, '7');
        assert.equal(unRxNode?.content?.[0]?.attrs?.code, undefined);

        // 4c) If WhatsApp rejects with <ack error="405"/>, endpoint returns 502 (never fakes success)
        reactAckError = '405';
        const rxFail = await reqJson(base, '/api/updates/react', {
            method: 'POST',
            cookie,
            body: { sender: test400Jid, id: 'CH_ST_2', like: true },
        });
        assert.equal(rxFail.status, 502);
        reactAckError = null;

        // 5) Viewing sends WA Web's exact 2-step sequence per slide:
        //    Step 1: <receipt to type="read-self" class="status" id="<stanzaId>" t="..."/>
        //    Step 2: <receipt to class="status" type="view" id="<stanzaId>"><list><item server_id="..."/></list></receipt>
        sentNodes.length = 0;
        const viewRes = await reqJson(base, '/api/updates/viewed', {
            method: 'POST',
            cookie,
            body: { sender: test400Jid, id: 'CH_ST_2' },
        });
        assert.equal(viewRes.status, 200);
        assert.equal(viewRes.json.viewSent, true);
        assert.equal(viewRes.json.readSelfSent, true);
        const receiptNodes = sentNodes.filter((n) => n.tag === 'receipt');
        assert.equal(receiptNodes.length, 4, '2 slides -> read-self + view for each slide');
        // Slide 1 order: read-self then view (both with class="status" and id="CH_ST_1")
        assert.equal(receiptNodes[0].attrs.type, 'read-self');
        assert.equal(receiptNodes[0].attrs.class, 'status');
        assert.equal(receiptNodes[0].attrs.id, 'CH_ST_1');
        assert.equal(receiptNodes[1].attrs.type, 'view');
        assert.equal(receiptNodes[1].attrs.class, 'status');
        assert.equal(receiptNodes[1].attrs.id, 'CH_ST_1');
        assert.equal(receiptNodes[1].content?.[0]?.content?.[0]?.attrs?.server_id, '136');
        // Slide 2 order: read-self then view (both with class="status" and id="CH_ST_2")
        assert.equal(receiptNodes[2].attrs.type, 'read-self');
        assert.equal(receiptNodes[2].attrs.class, 'status');
        assert.equal(receiptNodes[2].attrs.id, 'CH_ST_2');
        assert.equal(receiptNodes[3].attrs.type, 'view');
        assert.equal(receiptNodes[3].attrs.class, 'status');
        assert.equal(receiptNodes[3].attrs.id, 'CH_ST_2');
        assert.equal(receiptNodes[3].content?.[0]?.content?.[0]?.attrs?.server_id, '137');

        const upd2 = await reqJson(base, '/api/updates', { cookie });
        const c400After = (upd2.json.channels || []).find((c) => c.jid === test400Jid);
        assert.equal(c400After.statusCount, 2);
        assert.equal(c400After.statusUnread, 0, 'Channel status green ring clears after viewing');
        const sts2 = upd2.json.statuses || [];
        const chStEntry2 = sts2.find((s) => s.sender === test400Jid);
        const normStEntry2 = sts2.find((s) => s.sender === contactJid);
        assert.equal(chStEntry2?.unread, 0, 'Channel status entry in statuses[] also clears to 0 unread');
        assert.ok(sts2.indexOf(normStEntry2) < sts2.indexOf(chStEntry2), 'Viewed Channel Status automatically moves behind unviewed contact status');

        // 6) Incoming read-self receipt from WhatsApp Web / Primary Phone clears a new channel status green ring too
        sock.ev.emit('newsletter.status', {
            id: 'CH_ST_3',
            channelJid: test400Jid,
            type: 'text',
            serverId: '138',
            messageTimestamp: nowS + 10,
            text: 'Third channel status!',
            message: { extendedTextMessage: { text: 'Third channel status!' } },
        });
        const upd3 = await reqJson(base, '/api/updates', { cookie });
        assert.equal((upd3.json.channels || []).find((c) => c.jid === test400Jid)?.statusUnread, 1);
        sock.ws.emit('CB:receipt', {
            tag: 'receipt',
            attrs: {
                from: test400Jid,
                type: 'read-self',
                class: 'status',
                id: 'CH_ST_3',
                t: String(nowS + 15),
            },
        });
        const upd4 = await reqJson(base, '/api/updates', { cookie });
        assert.equal((upd4.json.channels || []).find((c) => c.jid === test400Jid)?.statusUnread, 0, 'WA Web read-self clears June Web green ring');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('19. Live SSE Notification Metadata (incoming messages, muted/archived, groups, own/stale suppression & incoming calls)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-notif-'));
    const mock = createMockSocketFactory();
    const phone = '2348099887766';
    const dmJid = '2348011223344@s.whatsapp.net';
    const grpJid = '120363998877665544@g.us';
    const senderJid = '2348055667788@s.whatsapp.net';

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    let sseController = null;
    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'notif-pass-123' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        // Verify notifications.js asset is served with ?v= import stamping
        const assetRes = await fetch(`${base}/webchat-assets/js/notifications.js?v=testv1`, {
            headers: { cookie },
        });
        assert.equal(assetRes.status, 200);
        const assetText = await assetRes.text();
        assert.ok(assetText.includes("from './state.js?v=testv1'"), 'notifications.js ES import is cache-busted');

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;
        sock.chatModify = async () => {};
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }

        // Open real SSE stream on /api/events and capture parsed events
        const events = [];
        sseController = new AbortController();
        const sseRes = await fetch(`${base}/api/events`, {
            headers: { cookie, accept: 'text/event-stream' },
            signal: sseController.signal,
        });
        assert.equal(sseRes.status, 200);

        const reader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let connected = false;
        const pump = (async () => {
            try {
                while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    connected = true;
                    buf += decoder.decode(value, { stream: true });
                    let sep;
                    while ((sep = buf.indexOf('\n\n')) !== -1) {
                        const frame = buf.slice(0, sep);
                        buf = buf.slice(sep + 2);
                        let eventName = 'message';
                        let dataStr = '';
                        for (const line of frame.split('\n')) {
                            if (line.startsWith('event:')) eventName = line.slice(6).trim();
                            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
                        }
                        if (dataStr) {
                            try { events.push({ event: eventName, data: JSON.parse(dataStr) }); } catch (_) {}
                        }
                    }
                }
            } catch (_) {}
        })();

        const waitForEvent = async (pred, timeoutMs = 3000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const found = events.find(pred);
                if (found) return found;
                await new Promise((r) => setTimeout(r, 25));
            }
            return null;
        };

        // Wait for initial `retry: 3000` chunk confirming SSE client registration
        const deadline = Date.now() + 2000;
        while (!connected && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(connected, 'SSE stream connected and received retry directive');

        const nowSec = Math.floor(Date.now() / 1000);

        // 1) Fresh incoming DM -> emits notify metadata
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: dmJid, id: 'NOTIF_DM_1', fromMe: false },
                pushName: 'Tunde',
                messageTimestamp: nowSec,
                message: { conversation: 'Hey! Are you around?' },
            }],
        });
        const dmEv = await waitForEvent((e) => e.event === 'message' && e.data?.notify?.id === 'NOTIF_DM_1');
        assert.ok(dmEv, 'Live incoming DM emits SSE notify payload');
        assert.equal(dmEv.data.notify.jid, dmJid);
        assert.equal(dmEv.data.notify.isGroup, false);
        assert.equal(dmEv.data.notify.name, 'Tunde');
        assert.equal(dmEv.data.notify.preview, 'Hey! Are you around?');
        assert.equal(dmEv.data.notify.muted, false);
        assert.equal(dmEv.data.notify.archived, false);

        // 2) Own outgoing message & stale (>2 min old) message -> NO notify payload
        const beforeOwnCount = events.filter((e) => e.event === 'message').length;
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                {
                    key: { remoteJid: dmJid, id: 'NOTIF_OWN_1', fromMe: true },
                    messageTimestamp: nowSec,
                    message: { conversation: 'Yes I am!' },
                },
                {
                    key: { remoteJid: dmJid, id: 'NOTIF_STALE_1', fromMe: false },
                    pushName: 'Tunde',
                    messageTimestamp: nowSec - 600,
                    message: { conversation: 'Old synced message' },
                },
            ],
        });
        await waitForEvent(() => events.filter((e) => e.event === 'message').length >= beforeOwnCount + 2);
        const ownOrStaleNotify = events.find((e) => e.event === 'message' && (e.data?.notify?.id === 'NOTIF_OWN_1' || e.data?.notify?.id === 'NOTIF_STALE_1'));
        assert.equal(ownOrStaleNotify, undefined, 'Own messages and stale (>2m) messages never trigger notify');

        // 3) Mute the DM -> next incoming message sets notify.muted = true
        const muteRes = await reqJson(base, '/api/chat/mute', {
            method: 'POST',
            cookie,
            body: { jid: dmJid, durationSec: 3600 },
        });
        assert.equal(muteRes.status, 200);
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: dmJid, id: 'NOTIF_MUTED_1', fromMe: false },
                pushName: 'Tunde',
                messageTimestamp: nowSec,
                message: { conversation: 'Muted ping' },
            }],
        });
        const mutedEv = await waitForEvent((e) => e.event === 'message' && e.data?.notify?.id === 'NOTIF_MUTED_1');
        assert.ok(mutedEv);
        assert.equal(mutedEv.data.notify.muted, true, 'Muted chat carries muted: true so client silences sound & popup');

        // 4) Archive the DM -> next incoming message sets notify.archived = true
        const archRes = await reqJson(base, '/api/chat/action', {
            method: 'POST',
            cookie,
            body: { jid: dmJid, action: 'archive' },
        });
        assert.equal(archRes.status, 200);
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: dmJid, id: 'NOTIF_ARCH_1', fromMe: false },
                pushName: 'Tunde',
                messageTimestamp: nowSec,
                message: { conversation: 'Archived ping' },
            }],
        });
        const archEv = await waitForEvent((e) => e.event === 'message' && e.data?.notify?.id === 'NOTIF_ARCH_1');
        assert.ok(archEv);
        assert.equal(archEv.data.notify.archived, true, 'Archived chat carries archived: true');

        // 5) Incoming group message includes isGroup: true and sender label
        sock.ev.emit('groups.upsert', [{ id: grpJid, subject: 'June Builders' }]);
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: grpJid, participant: senderJid, id: 'NOTIF_GRP_1', fromMe: false },
                pushName: 'Ada',
                messageTimestamp: nowSec,
                message: { conversation: 'Build is green!' },
            }],
        });
        const grpEv = await waitForEvent((e) => e.event === 'message' && e.data?.notify?.id === 'NOTIF_GRP_1');
        assert.ok(grpEv);
        assert.equal(grpEv.data.notify.isGroup, true);
        assert.equal(grpEv.data.notify.name, 'June Builders');
        assert.ok(grpEv.data.notify.sender, 'Group notification carries sender name');
        assert.equal(grpEv.data.notify.preview, 'Build is green!');

        // 6) Incoming ringing video call -> emits calls event with notify.incoming = true
        sock.ev.emit('call', [{
            id: 'CALL_NOTIF_1',
            from: dmJid,
            status: 'offer',
            isVideo: true,
            isGroup: false,
            date: new Date(),
        }]);
        const callEv = await waitForEvent((e) => e.event === 'calls' && e.data?.notify?.id === 'CALL_NOTIF_1');
        assert.ok(callEv, 'Incoming ringing call emits calls notify payload');
        assert.equal(callEv.data.notify.incoming, true);
        assert.equal(callEv.data.notify.isVideo, true);
        assert.equal(callEv.data.notify.jid, dmJid);

        sseController.abort();
        await pump.catch(() => {});
    } finally {
        try { sseController?.abort(); } catch (_) {}
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('20. Hidden/Muted Statuses: real regular_high App State Sync (encrypted userStatusMute), LID<->PN resolution, /api/updates filtering, /api/updates/mute & live server_sync', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-hidden-st-'));
    const mock = createMockSocketFactory();
    const baileys = require('@whiskeysockets/baileys');
    const phone = '2348158109977';
    const visiblePn = '2348011112222@s.whatsapp.net';
    const hiddenPn = '2348033334444@s.whatsapp.net';
    const lidMutedPn = '2348055556666@s.whatsapp.net';
    const lidMutedLid = '998877665544@lid';

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'hidden-st-pass-123' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;

        // Provision a real 32-byte WhatsApp AppStateSyncKey inside sock.authState.keys
        const nodeCrypto = require('crypto');
        const keyIdBuf = Buffer.from([1, 2, 3, 4, 5, 6]);
        const keyIdB64 = keyIdBuf.toString('base64');
        const syncKeyData = { keyData: nodeCrypto.randomBytes(32) };
        const keyStore = new Map([[keyIdB64, syncKeyData]]);
        const origGet = sock.authState.keys?.get ? sock.authState.keys.get.bind(sock.authState.keys) : async () => ({});
        sock.authState.keys = {
            ...(sock.authState.keys || {}),
            get: async (type, ids) => {
                if (type === 'app-state-sync-key') {
                    const out = {};
                    for (const id of ids) {
                        if (keyStore.has(id)) out[id] = keyStore.get(id);
                    }
                    return out;
                }
                return origGet(type, ids);
            },
        };
        const getKeyForEncode = async (id) => (
            keyStore.has(id) ? baileys.proto.Message.AppStateSyncKeyData.fromObject(keyStore.get(id)) : undefined
        );

        // Helper: encrypt real WhatsApp `regular_high` SyncdPatch records for a list of userStatusMute entries
        const buildRegularHighResponse = async (entries, versionNum = 1) => {
            let st = baileys.newLTHashState();
            const patchNodes = [];
            let ver = versionNum;
            for (const entry of entries) {
                const enc = await baileys.encodeSyncdPatch(
                    {
                        syncAction: {
                            userStatusMuteAction: { muted: !!entry.muted },
                            timestamp: entry.ts || Date.now(),
                        },
                        index: ['userStatusMute', entry.jid],
                        type: 'regular_high',
                        apiVersion: 7,
                        operation: baileys.proto.SyncdMutation.SyncdOperation.SET,
                    },
                    keyIdB64,
                    st,
                    getKeyForEncode
                );
                st = enc.state;
                const patchObj = { ...enc.patch, version: { version: ver++ } };
                patchNodes.push({
                    tag: 'patch',
                    attrs: {},
                    content: baileys.proto.SyncdPatch.encode(patchObj).finish(),
                });
            }
            return {
                tag: 'iq',
                attrs: { type: 'result' },
                content: [{
                    tag: 'sync',
                    attrs: {},
                    content: [{
                        tag: 'collection',
                        attrs: { name: 'regular_high', version: String(ver), has_more_patches: 'false' },
                        content: [{ tag: 'patches', attrs: {}, content: patchNodes }],
                    }],
                }],
            };
        };

        const t0 = Date.now() - 30_000;
        let currentServerMutes = [
            { jid: hiddenPn, muted: true, ts: t0 },
            { jid: lidMutedLid, muted: true, ts: t0 },
        ];
        const origQuery = sock.query ? sock.query.bind(sock) : async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] });
        sock.query = async (node) => {
            if (node?.attrs?.xmlns === 'w:sync:app:state') {
                return buildRegularHighResponse(currentServerMutes, 1);
            }
            return origQuery(node);
        };

        const sentAppPatches = [];
        sock.appPatch = async (patchCreate) => {
            sentAppPatches.push(patchCreate);
        };

        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        sock.ev.emit('lid-mapping.update', { lid: lidMutedLid, pn: lidMutedPn });

        const nowSec = Math.floor(Date.now() / 1000);
        // Seed normal DM chats + 24h status updates for all 3 contacts
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                {
                    key: { remoteJid: visiblePn, id: 'DM_VIS_1', fromMe: false },
                    pushName: 'Visible Friend',
                    messageTimestamp: nowSec,
                    message: { conversation: 'Hi there' },
                },
                {
                    key: { remoteJid: hiddenPn, id: 'DM_HID_1', fromMe: false },
                    pushName: 'Hidden Hope',
                    messageTimestamp: nowSec,
                    message: { conversation: 'Hey' },
                },
                {
                    key: { remoteJid: 'status@broadcast', participant: visiblePn, id: 'ST_VIS_1', fromMe: false },
                    pushName: 'Visible Friend',
                    messageTimestamp: nowSec - 10,
                    message: { extendedTextMessage: { text: 'Visible status!' } },
                },
                {
                    key: { remoteJid: 'status@broadcast', participant: hiddenPn, id: 'ST_HID_1', fromMe: false },
                    pushName: 'Hidden Hope',
                    messageTimestamp: nowSec - 5,
                    message: { extendedTextMessage: { text: 'Muted contact status!' } },
                },
                {
                    key: { remoteJid: 'status@broadcast', participant: lidMutedLid, id: 'ST_LID_1', fromMe: false },
                    pushName: 'Mary LID',
                    messageTimestamp: nowSec - 3,
                    message: { extendedTextMessage: { text: 'Muted via LID!' } },
                },
            ],
        });

        // 1) GET /api/updates triggers read-only `regular_high` app-state sync and filters hidden statuses apart!
        const upd1 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd1.status, 200);
        const visSenders1 = (upd1.json.statuses || []).map((s) => s.sender);
        const hidSenders1 = (upd1.json.hiddenStatuses || []).map((s) => s.sender);
        assert.deepEqual(visSenders1, [visiblePn], 'Only unmuted contacts appear in main visible Status strip');
        assert.ok(hidSenders1.includes(hiddenPn), 'PN-muted contact moved to hiddenStatuses[]');
        assert.ok(hidSenders1.includes(lidMutedPn), 'LID-muted contact resolved to canonical PN and moved to hiddenStatuses[]');

        // 2) Chats list suppresses green status ring for hidden contacts
        const chatsRes = await reqJson(base, '/api/chats', { cookie });
        const visChat = (chatsRes.json.chats || []).find((c) => c.jid === visiblePn);
        const hidChat = (chatsRes.json.chats || []).find((c) => c.jid === hiddenPn);
        assert.equal(visChat?.hasStatus, true, 'Visible contact retains status ring in Chats list');
        assert.equal(hidChat?.hasStatus, false, 'Hidden contact does not show green status ring in Chats list');

        // 3) Status Viewer detail reports `hidden: true` for hidden contact
        const stDetail = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(hiddenPn)}`, { cookie });
        assert.equal(stDetail.status, 200);
        assert.equal(stDetail.json.hidden, true);

        // 4) Unhide `lidMutedPn` via POST /api/updates/mute -> sends WhatsApp Web `userStatusMute` patch for BOTH PN & LID!
        const unhideRes = await reqJson(base, '/api/updates/mute', {
            method: 'POST',
            cookie,
            body: { sender: lidMutedPn, muted: false },
        });
        assert.equal(unhideRes.status, 200);
        assert.equal(unhideRes.json.muted, false);
        assert.ok(
            sentAppPatches.some((p) => p.type === 'regular_high' && p.apiVersion === 7 && p.index?.[0] === 'userStatusMute' && p.index?.[1] === lidMutedLid && p.syncAction?.userStatusMuteAction?.muted === false),
            'Unhiding sends regular_high v7 userStatusMute=false patch for linked LID address'
        );
        const upd2 = await reqJson(base, '/api/updates', { cookie });
        assert.ok((upd2.json.statuses || []).some((s) => s.sender === lidMutedPn), 'Unhidden contact immediately returns to main Status strip');
        assert.ok(!(upd2.json.hiddenStatuses || []).some((s) => s.sender === lidMutedPn), 'Unhidden contact removed from hiddenStatuses[]');

        // 5) Hide `visiblePn` via POST /api/updates/mute -> sends regular_high v7 patch and moves to hiddenStatuses[]
        const hideRes = await reqJson(base, '/api/updates/mute', {
            method: 'POST',
            cookie,
            body: { sender: visiblePn, muted: true },
        });
        assert.equal(hideRes.status, 200);
        assert.equal(hideRes.json.muted, true);
        assert.ok(
            sentAppPatches.some((p) => p.type === 'regular_high' && p.apiVersion === 7 && p.index?.[0] === 'userStatusMute' && p.index?.[1] === visiblePn && p.syncAction?.userStatusMuteAction?.muted === true),
            'Hiding sends regular_high v7 userStatusMute=true patch'
        );
        const upd3 = await reqJson(base, '/api/updates', { cookie });
        assert.ok(!(upd3.json.statuses || []).some((s) => s.sender === visiblePn), 'Newly hidden contact removed from main Status strip');
        assert.ok((upd3.json.hiddenStatuses || []).some((s) => s.sender === visiblePn), 'Newly hidden contact appears in hiddenStatuses[]');

        // 6) Live phone unhide via `CB:notification,type:server_sync` (collection regular_high) updates June Web automatically!
        currentServerMutes = [
            { jid: hiddenPn, muted: false, ts: Date.now() + 5000 },
            { jid: visiblePn, muted: true, ts: Date.now() + 5000 },
        ];
        sock.ws.emit('CB:notification,type:server_sync', {
            tag: 'notification',
            attrs: { type: 'server_sync', from: 's.whatsapp.net' },
            content: [{ tag: 'collection', attrs: { name: 'regular_high', version: '9' } }],
        });
        await new Promise((r) => setTimeout(r, 950));
        const upd4 = await reqJson(base, '/api/updates', { cookie });
        assert.ok((upd4.json.statuses || []).some((s) => s.sender === hiddenPn), 'Live server_sync unhide from phone moves contact back to visible Status strip');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('21. Notifications & Presence: /sw.js served at root, visibility-driven available/unavailable presence, and reaction + status SSE notify payloads', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-notif-sw-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    let ac = null;

    try {
        // 1) Root /sw.js and monochrome Android /badge-96.png served at root
        const swRes = await fetch(`${base}/sw.js`);
        assert.equal(swRes.status, 200);
        assert.equal(swRes.headers.get('service-worker-allowed'), '/');
        const swBody = await swRes.text();
        assert.ok(swBody.includes('notificationclick'), '/sw.js includes notificationclick handler');
        const badgeRes = await fetch(`${base}/badge-96.png`);
        assert.equal(badgeRes.status, 200);
        assert.ok(String(badgeRes.headers.get('content-type') || '').includes('image/png'), '/badge-96.png serves PNG');
        const notifJs = await (await fetch(`${base}/webchat-assets/js/notifications.js`, { headers: { Cookie: cookie } })).text();
        assert.ok(notifJs.includes("badge: '/badge-96.png'"), 'notifications.js uses monochrome /badge-96.png status badge');
        assert.ok(notifJs.includes('showBannerNotification'), 'notifications.js includes top drop-down banner');
        const chatListJs = await (await fetch(`${base}/webchat-assets/js/chatList.js`, { headers: { Cookie: cookie } })).text();
        assert.ok(chatListJs.includes('markUpdatesTabSeen') && chatListJs.includes('syncUpdatesNewsletterDot'), 'chatList.js drives Updates dot from newsletters and clears on tab open');

        const phone = '2348095556666';
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'notif-pass-21' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;

        const presenceSent = [];
        sock.sendPresenceUpdate = async (type, jid) => {
            presenceSent.push({ type, jid: jid || null });
        };
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }

        // 2) Opening /api/events?visible=0 (backgrounded tab) MUST NOT announce `available`
        //    so WhatsApp never silences primary phone notifications!
        ac = new AbortController();
        const sseRes = await fetch(`${base}/api/events?visible=0`, {
            headers: { cookie },
            signal: ac.signal,
        });
        assert.equal(sseRes.status, 200);

        const sseEvents = [];
        const reader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        let sseBuf = '';
        const pump = (async () => {
            try {
                while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    sseBuf += decoder.decode(value, { stream: true });
                    let idx;
                    while ((idx = sseBuf.indexOf('\n\n')) !== -1) {
                        const chunk = sseBuf.slice(0, idx);
                        sseBuf = sseBuf.slice(idx + 2);
                        let evName = '';
                        let dataStr = '';
                        for (const line of chunk.split('\n')) {
                            if (line.startsWith('event:')) evName = line.slice(6).trim();
                            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
                        }
                        if (evName && dataStr) {
                            try { sseEvents.push({ event: evName, data: JSON.parse(dataStr) }); } catch (_) {}
                        }
                    }
                }
            } catch (_) {}
        })();

        await new Promise((r) => setTimeout(r, 80));
        assert.equal(
            presenceSent.filter((p) => p.type === 'available').length,
            0,
            'Hidden SSE tab (?visible=0) must NOT send available presence'
        );

        // 3) Bringing tab to foreground (POST /api/presence/active { active: true }) sends `available`
        const actOn = await reqJson(base, '/api/presence/active', {
            method: 'POST',
            cookie,
            body: { active: true },
        });
        assert.equal(actOn.status, 200);
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(presenceSent.some((p) => p.type === 'available'), 'Active foreground tab sends available presence');

        // 4) Live incoming reaction emits SSE `message` event with `notify.isReaction === true`
        const friendJid = '2348011122233@s.whatsapp.net';
        const nowSec = Math.floor(Date.now() / 1000);
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'MSG_TARGET_1', remoteJid: friendJid, fromMe: true },
                message: { conversation: 'Check out the new notifications!' },
                messageTimestamp: nowSec,
            }],
        });
        sock.ev.emit('messages.reaction', [{
            key: { id: 'MSG_TARGET_1', remoteJid: friendJid, fromMe: true },
            reaction: {
                key: { id: 'RX_1', remoteJid: friendJid, fromMe: false },
                text: '❤️',
                senderTimestampMs: Date.now(),
            },
        }]);
        await new Promise((r) => setTimeout(r, 80));
        const rxEvent = sseEvents.find((e) => e.event === 'message' && e.data?.notify?.isReaction === true);
        assert.ok(rxEvent, 'Incoming reaction emits SSE notify payload with isReaction: true');
        assert.equal(rxEvent.data.notify.jid, friendJid);
        assert.ok(rxEvent.data.notify.preview.includes('❤️'), 'Reaction preview includes emoji');

        // 5) Live incoming Status emits SSE `updates` event with `notify.isStatus === true`
        const stSender = '2348077788899@s.whatsapp.net';
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'ST_LIVE_1', remoteJid: 'status@broadcast', participant: stSender, fromMe: false },
                message: { extendedTextMessage: { text: 'Fresh status update!' } },
                messageTimestamp: nowSec,
                pushName: 'Status Friend',
            }],
        });
        await new Promise((r) => setTimeout(r, 80));
        const stEvent = sseEvents.find((e) => e.event === 'updates' && e.data?.notify?.isStatus === true);
        assert.ok(stEvent, 'Incoming unmuted status emits SSE updates notify payload');
        assert.equal(stEvent.data.notify.sender, stSender);
        assert.equal(stEvent.data.notify.hidden, false);

        // 6) Replying to a sticker after restart (in-memory store cleared) quotes real stickerMessage, NEVER '🩹 Sticker'
        const sentQuotes = [];
        const origSendMessage = sock.sendMessage;
        sock.sendMessage = async (jid, content, opts) => {
            sentQuotes.push({ jid, content, quoted: opts?.quoted || null });
            return origSendMessage.call(sock, jid, content, opts);
        };
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'STK_ORIG_1', remoteJid: friendJid, fromMe: false },
                message: { stickerMessage: { mimetype: 'image/webp', isAnimated: false } },
                messageTimestamp: nowSec,
                pushName: 'Wifey',
            }],
        });
        // Clear in-memory recent store to simulate a Worker restart
        const userSess = srv.sessionManager.getSession(phone);
        userSess?.store?.messages?.clear();
        const replyRes = await reqJson(base, '/api/send', {
            method: 'POST',
            cookie,
            body: { jid: friendJid, text: 'Chill', quotedMsgId: 'STK_ORIG_1' },
        });
        assert.equal(replyRes.status, 200);
        const qSent = sentQuotes[sentQuotes.length - 1]?.quoted;
        assert.ok(qSent?.message?.stickerMessage, 'Reply after restart recovers real stickerMessage from SQLite raw store');
        assert.equal(qSent?.message?.conversation, undefined, 'Never falls back to { conversation: "🩹 Sticker" }');

        // 7) Switching tab away (POST /api/presence/active { active: false }) sends `unavailable` after grace
        const actOff = await reqJson(base, '/api/presence/active', {
            method: 'POST',
            cookie,
            body: { active: false },
        });
        assert.equal(actOff.status, 200);
        await new Promise((r) => setTimeout(r, 3700));
        assert.ok(presenceSent.some((p) => p.type === 'unavailable'), 'Backgrounded tab transitions presence to unavailable');

        ac.abort();
        await pump;
    } finally {
        try { ac?.abort(); } catch (_) {}
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('22. Cross-chat isolation: companion fromMe remoteJidAlt (= own LID/PN) never poisons jidMap or leaks across DMs + boot auto-repair + deleted quote hidden', async () => {
    const { createJidMap } = require('../src/jidMap');

    // 1) Unit check: poisoned lid_map.json auto-heals on boot & strict 1:1 bijection holds
    const mapTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'june-jidmap-repair-'));
    try {
        const authDir = path.join(mapTmp, 'auth');
        const lidMapPath = path.join(mapTmp, 'lid_map.json');
        fs.mkdirSync(authDir, { recursive: true });
        const ME_PN = '2348000000001@s.whatsapp.net';
        const ME_LID = '99900000000001@lid';
        const WIFEY_PN = '2348111111111@s.whatsapp.net';
        const WIFEY_LID = '11111111111111@lid';
        const ENDURANCE_PN = '2348222222222@s.whatsapp.net';
        const ENDURANCE_LID = '22222222222222@lid';

        fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify({
            me: { id: '2348000000001:4@s.whatsapp.net', lid: '99900000000001:4@lid' },
        }));
        fs.writeFileSync(path.join(authDir, 'lid-mapping-2348111111111.json'), JSON.stringify(WIFEY_LID));
        fs.writeFileSync(path.join(authDir, 'lid-mapping-2348222222222.json'), JSON.stringify(ENDURANCE_LID));
        // Write a previously poisoned lid_map.json linking own LID -> Wifey & Endurance LID -> own PN
        fs.writeFileSync(lidMapPath, JSON.stringify({
            [ME_LID]: WIFEY_PN,
            [ENDURANCE_LID]: ME_PN,
        }));

        const jm = createJidMap({ filePath: lidMapPath, authDir });
        assert.equal(jm.pnForLid(ME_LID), ME_PN, 'Self LID repaired back to own PN on boot');
        assert.equal(jm.lidForPn(WIFEY_PN), WIFEY_LID, 'Wifey recovered her real LID from auth/lid-mapping');
        assert.equal(jm.pnForLid(ENDURANCE_LID), ENDURANCE_PN, 'Endurance LID repaired back to Endurance PN');
        assert.ok(!jm.related(WIFEY_PN).includes(ME_LID), 'Wifey related() no longer contains own LID');
        // Persisted file was immediately rewritten clean
        const cleanedOnDisk = JSON.parse(fs.readFileSync(lidMapPath, 'utf8'));
        assert.equal(cleanedOnDisk[ME_LID], ME_PN, 'Repaired lid_map.json persisted to disk');
        assert.equal(cleanedOnDisk[ENDURANCE_LID], ENDURANCE_PN);

        // Live attempts to link own LID/PN to a contact are rejected
        jm.link(WIFEY_PN, ME_LID);
        jm.link(ENDURANCE_PN, ME_LID);
        jm.link(WIFEY_LID, ME_PN);
        assert.equal(jm.pnForLid(ME_LID), ME_PN);
        assert.equal(jm.lidForPn(WIFEY_PN), WIFEY_LID);
        assert.equal(jm.lidForPn(ENDURANCE_PN), ENDURANCE_LID);

        // Strict 1:1 bijection: re-binding a LID to a new PN evicts the old PN's reverse pointer
        const LID_X = '55555555555555@lid';
        const PN_A = '2348333333333@s.whatsapp.net';
        const PN_B = '2348444444444@s.whatsapp.net';
        jm.link(LID_X, PN_A);
        assert.equal(jm.lidForPn(PN_A), LID_X);
        jm.link(LID_X, PN_B);
        assert.equal(jm.lidForPn(PN_B), LID_X);
        assert.equal(jm.lidForPn(PN_A), null, 'Old PN reverse pointer evicted on rebind');
        assert.ok(!jm.related(PN_A).includes(LID_X), 'Two distinct contacts never share a LID bucket');
    } finally {
        fs.rmSync(mapTmp, { recursive: true, force: true });
    }

    // 2) Full E2E Worker reproduction of the Endurance -> Wifey phone-sent reply leak
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-crosschat-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });

    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348099887766';
        const ME_PN = `${phone}@s.whatsapp.net`;
        const ME_LID = '88811122233344@lid';
        const WIFEY_PN = '2348111112222@s.whatsapp.net';
        const WIFEY_LID = '11122233344455@lid';
        const ENDURANCE_PN = '2348222223333@s.whatsapp.net';
        const ENDURANCE_LID = '22233344455566@lid';

        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'crosschat-guard-pass' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing
        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:2@s.whatsapp.net`, lid: `${ME_LID.split('@')[0]}:2@lid`, name: 'Owner' };
        sock.authState.creds.registered = true;
        sock.authState.creds.me = sock.user;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 80));

        const nowSec = Math.floor(Date.now() / 1000);
        // Step A: Wifey sends incoming "Hiiiiiiiiiiii"
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'WIFEY_IN_1', remoteJid: WIFEY_PN, remoteJidAlt: WIFEY_LID, fromMe: false },
                message: { conversation: 'Hiiiiiiiiiiii' },
                messageTimestamp: nowSec - 1200,
                pushName: 'Wifey',
            }],
        });
        // Step B: User sends "High" to Wifey from primary phone -> Baileys sets remoteJidAlt = ME_LID!
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'WIFEY_OUT_1', remoteJid: WIFEY_PN, remoteJidAlt: ME_LID, fromMe: true },
                message: { conversation: 'High' },
                messageTimestamp: nowSec - 600,
            }],
        });
        // Step C: Endurance sends incoming 0:03 voice note
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'END_VN_1', remoteJid: ENDURANCE_PN, remoteJidAlt: ENDURANCE_LID, fromMe: false },
                message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 3 } },
                messageTimestamp: nowSec - 120,
                pushName: 'Endurance',
            }],
        });
        // Step D: User replies "Alright na" to Endurance's 0:03 voice note from phone -> Baileys sets remoteJidAlt = ME_LID!
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'END_OUT_1', remoteJid: ENDURANCE_PN, remoteJidAlt: ME_LID, fromMe: true },
                message: {
                    extendedTextMessage: {
                        text: 'Alright na',
                        contextInfo: {
                            stanzaId: 'END_VN_1',
                            participant: ENDURANCE_LID,
                            quotedMessage: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 3 } },
                        },
                    },
                },
                messageTimestamp: nowSec - 30,
            }],
        });
        // Step E: LID-addressed companion fromMe message to Endurance with remoteJidAlt = ME_PN!
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'END_OUT_2', remoteJid: ENDURANCE_LID, remoteJidAlt: ME_PN, fromMe: true },
                message: { conversation: 'Endurance LID follow-up' },
                messageTimestamp: nowSec - 20,
            }],
        });
        // Step F: Endurance replies "Okay"
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { id: 'END_IN_2', remoteJid: ENDURANCE_PN, remoteJidAlt: ENDURANCE_LID, fromMe: false },
                message: { conversation: 'Okay' },
                messageTimestamp: nowSec - 10,
                pushName: 'Endurance',
            }],
        });
        await new Promise((r) => setTimeout(r, 80));

        const userSess = srv.sessionManager.getSession(phone);
        assert.ok(!userSess.jidMap.related(WIFEY_PN).includes(ME_LID), 'Wifey never linked to own LID');
        assert.ok(!userSess.jidMap.related(ENDURANCE_PN).includes(ME_LID), 'Endurance never linked to own LID');
        assert.equal(userSess.jidMap.canonical(ENDURANCE_LID), ENDURANCE_PN, 'Endurance LID never linked to own PN');

        // Defense-in-depth check: even if a stray message from Endurance somehow lands in Wifey's bucket,
        // GET /api/messages still filters it out by m.key.remoteJid ownership!
        const strayBucket = userSess.store.messages.get(WIFEY_LID) || new Map();
        strayBucket.set('STRAY_END_99', {
            key: { id: 'STRAY_END_99', remoteJid: ENDURANCE_PN, fromMe: true },
            message: { conversation: 'Stray Endurance row' },
            messageTimestamp: nowSec - 5,
        });
        userSess.store.messages.set(WIFEY_LID, strayBucket);

        const wifeyRes = await reqJson(base, `/api/messages?jid=${encodeURIComponent(WIFEY_PN)}&limit=100`, { cookie });
        assert.equal(wifeyRes.status, 200);
        const wifeyTexts = wifeyRes.json.messages.map((m) => m.text);
        assert.ok(wifeyTexts.includes('Hiiiiiiiiiiii'), 'Wifey has her incoming message');
        assert.ok(wifeyTexts.includes('High'), 'Wifey has her outgoing message');
        assert.ok(!wifeyTexts.includes('Alright na'), 'Endurance reply NEVER leaks into Wifey');
        assert.ok(!wifeyTexts.includes('Endurance LID follow-up'), 'Endurance LID reply NEVER leaks into Wifey');
        assert.ok(!wifeyTexts.includes('Stray Endurance row'), 'Stray cross-chat store row filtered by ownership check');

        const endRes = await reqJson(base, `/api/messages?jid=${encodeURIComponent(ENDURANCE_PN)}&limit=100`, { cookie });
        assert.equal(endRes.status, 200);
        const endTexts = endRes.json.messages.map((m) => m.text);
        assert.ok(endTexts.includes('Alright na'), 'Endurance has Alright na');
        assert.ok(endTexts.includes('Endurance LID follow-up'), 'Endurance has LID follow-up');
        assert.ok(endTexts.includes('Okay'), 'Endurance has Okay');
        assert.ok(!endTexts.includes('High'), 'Wifey message NEVER leaks into Endurance');

        const selfRes = await reqJson(base, `/api/messages?jid=${encodeURIComponent(ME_PN)}&limit=100`, { cookie });
        assert.equal(selfRes.status, 200);
        const selfTexts = selfRes.json.messages.map((m) => m.text);
        assert.ok(!selfTexts.includes('High'), 'Phone-sent Wifey message NEVER leaks into Message Yourself');
        assert.ok(!selfTexts.includes('Alright na'), 'Phone-sent Endurance message NEVER leaks into Message Yourself');
        assert.ok(!selfTexts.includes('Endurance LID follow-up'), 'LID-addressed Endurance message NEVER leaks into Message Yourself');

        // 3) Frontend check: deleted messages hide quoted reply & poll cards
        const msgJs = await (await fetch(`${base}/webchat-assets/js/messages.js`, { headers: { Cookie: cookie } })).text();
        assert.ok(msgJs.includes('else if (m.quoted && !m.deleted)'), 'Deleted messages never render quote card');
        assert.ok(msgJs.includes('if (m.poll && !m.deleted)'), 'Deleted messages never render poll card');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('23. Call Log App-State Sync (regular): encrypted callLogAction snapshot + missing-key resilience + @lid resolution + live server_sync in-place duration upgrade + Calls tab durationSecs', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-callsync-'));
    const mock = createMockSocketFactory();
    const baileys = require('@whiskeysockets/baileys');
    const nodeCrypto = require('crypto');

    const phone = '2348077112233';
    const ME_PN = `${phone}@s.whatsapp.net`;
    const ME_LID = '90901122334455@lid';
    const TOSIN_PN = '2348144556677@s.whatsapp.net';
    const TOSIN_LID = '77665544332211@lid';

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'call-sync-pass-123' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, lid: `${ME_LID.split('@')[0]}:1@lid`, name: 'Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;

        // Wire live Baileys lidMapping resolver so unmapped @lid call peers resolve to TOSIN_PN automatically
        sock.signalRepository = {
            lidMapping: {
                getPNForLID: async (lid) => (String(lid).replace(/:[0-9]+(?=@)/, '') === TOSIN_LID ? TOSIN_PN : null),
                getLIDForPN: async (pn) => (String(pn).replace(/:[0-9]+(?=@)/, '') === TOSIN_PN ? TOSIN_LID : null),
            },
        };

        // Provision a valid 32-byte key + a second "missing" key to verify defensive per-record decoding
        const goodKeyId = Buffer.from([7, 8, 9, 10, 11, 12]).toString('base64');
        const missingKeyId = Buffer.from([99, 98, 97, 96, 95, 94]).toString('base64');
        const goodKeyData = { keyData: nodeCrypto.randomBytes(32) };
        const missingKeyData = { keyData: nodeCrypto.randomBytes(32) };
        const clientKeys = new Map([[goodKeyId, goodKeyData]]); // note: missingKeyId intentionally absent on client!
        const encodeKeys = new Map([[goodKeyId, goodKeyData], [missingKeyId, missingKeyData]]);

        const origGet = sock.authState.keys?.get ? sock.authState.keys.get.bind(sock.authState.keys) : async () => ({});
        sock.authState.keys = {
            ...(sock.authState.keys || {}),
            get: async (type, ids) => {
                if (type === 'app-state-sync-key') {
                    const out = {};
                    for (const id of ids) {
                        if (clientKeys.has(id)) out[id] = clientKeys.get(id);
                    }
                    return out;
                }
                return origGet(type, ids);
            },
        };
        const getKeyForEncode = async (id) => (
            encodeKeys.has(id) ? baileys.proto.Message.AppStateSyncKeyData.fromObject(encodeKeys.get(id)) : undefined
        );

        const buildRegularCallResponse = async (entries, startVer = 1) => {
            let st = baileys.newLTHashState();
            const patchNodes = [];
            let ver = startVer;
            for (const e of entries) {
                const enc = await baileys.encodeSyncdPatch(
                    {
                        syncAction: {
                            callLogAction: { callLogRecord: e.record },
                            timestamp: (e.record.startTime || Math.floor(Date.now() / 1000)) * 1000,
                        },
                        index: e.index,
                        type: 'regular',
                        apiVersion: 7,
                        operation: baileys.proto.SyncdMutation.SyncdOperation.SET,
                    },
                    e.keyId || goodKeyId,
                    st,
                    getKeyForEncode
                );
                st = enc.state;
                const patchObj = { ...enc.patch, version: { version: ver++ } };
                patchNodes.push({
                    tag: 'patch',
                    attrs: {},
                    content: baileys.proto.SyncdPatch.encode(patchObj).finish(),
                });
            }
            return {
                tag: 'iq',
                attrs: { type: 'result' },
                content: [{
                    tag: 'sync',
                    attrs: {},
                    content: [{
                        tag: 'collection',
                        attrs: { name: 'regular', version: String(ver), has_more_patches: 'false' },
                        content: [{ tag: 'patches', attrs: {}, content: patchNodes }],
                    }],
                }],
            };
        };

        const nowSec = Math.floor(Date.now() / 1000);
        const yestMissedTs = nowSec - 86400;
        const yestOutNoAnsTs = nowSec - 80000;
        const yestOutDurTs = nowSec - 72000;
        const todayLiveTs = nowSec - 300;

        let regularEntries = [
            // Undecodable record using rotated/missing key — must NOT abort the rest of `regular`!
            {
                keyId: missingKeyId,
                index: ['call_log', TOSIN_LID, 'ROTATED_KEY_CALL'],
                record: {
                    callId: 'ROTATED_KEY_CALL',
                    callCreatorJid: TOSIN_LID,
                    isIncoming: true,
                    isVideo: false,
                    callResult: 4,
                    startTime: yestMissedTs - 600,
                    duration: 0,
                },
            },
            // Yesterday incoming missed call (addressed by @lid only!)
            {
                index: ['call_log', TOSIN_LID, 'YEST_MISSED_1', '1'],
                record: {
                    callId: 'YEST_MISSED_1',
                    callCreatorJid: TOSIN_LID,
                    isIncoming: true,
                    isVideo: false,
                    callResult: 4, // MISSED
                    startTime: yestMissedTs,
                    duration: 0,
                },
            },
            // Yesterday outgoing phone call unanswered (callResult: MISSED, isIncoming: false, @lid callee)
            {
                index: ['call_log', ME_LID, 'YEST_OUT_NOANS_1', '1'],
                record: {
                    callId: 'YEST_OUT_NOANS_1',
                    callCreatorJid: ME_LID,
                    participants: [{ userJid: TOSIN_LID, callResult: 4 }],
                    isIncoming: false,
                    isVideo: false,
                    callResult: 4, // MISSED on outgoing -> No answer!
                    startTime: yestOutNoAnsTs,
                    duration: 0,
                },
            },
            // Yesterday outgoing phone call answered with 2 min (120 sec) duration
            {
                index: ['call_log', ME_LID, 'YEST_OUT_2M', '1'],
                record: {
                    callId: 'YEST_OUT_2M',
                    callCreatorJid: ME_LID,
                    participants: [{ userJid: TOSIN_LID, callResult: 0 }],
                    isIncoming: false,
                    isVideo: false,
                    callResult: 0, // CONNECTED
                    startTime: yestOutDurTs,
                    duration: 120,
                },
            },
        ];

        const origQuery = typeof sock.query === 'function'
            ? sock.query.bind(sock)
            : async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] });
        let regularQueries = 0;
        sock.query = async (node) => {
            if (node?.attrs?.xmlns === 'w:sync:app:state') {
                const colNode = node.content?.[0]?.content?.[0];
                if (colNode?.attrs?.name === 'regular') {
                    regularQueries++;
                    return buildRegularCallResponse(regularEntries, regularQueries * 10);
                }
            }
            return origQuery(node);
        };

        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 80));

        // 1) Trigger defensive regular App-State Sync (also runs automatically 3s after open)
        const userSess = srv.sessionManager.getSession(phone);
        const syncRes = await userSess.webChatHandle.syncCallLogsFromWhatsApp(sock, { force: true });
        assert.equal(syncRes.ok, true);
        assert.equal(syncRes.synced, 3, 'All 3 decodable calls imported despite 1 missing-key record');

        const msgs1 = await reqJson(base, `/api/messages?jid=${encodeURIComponent(TOSIN_PN)}&limit=50`, { cookie });
        assert.equal(msgs1.status, 200);
        const cards1 = msgs1.json.messages.filter((m) => m.callLog);
        assert.equal(cards1.length, 3, 'All 3 Yesterday calls appear under Brother Tosin canonical PN thread');

        const missedCard = cards1.find((m) => m.id === 'CALL-YEST_MISSED_1');
        assert.ok(missedCard, 'Yesterday incoming missed call present');
        assert.equal(missedCard.callLog.outcome, 'missed');
        assert.equal(missedCard.callLog.direction, 'incoming');

        const outNoAnsCard = cards1.find((m) => m.id === 'CALL-YEST_OUT_NOANS_1');
        assert.ok(outNoAnsCard, 'Yesterday outgoing phone call (No answer) present');
        assert.equal(outNoAnsCard.fromMe, true);
        assert.equal(outNoAnsCard.callLog.outcome, 'no answer');
        assert.equal(outNoAnsCard.callLog.direction, 'outgoing');

        const out2mCard = cards1.find((m) => m.id === 'CALL-YEST_OUT_2M');
        assert.ok(out2mCard, 'Yesterday outgoing 2 min call present');
        assert.equal(out2mCard.callLog.outcome, 'answered');
        assert.equal(out2mCard.callLog.durationSecs, 120);
        assert.equal(out2mCard.text, '📞 Voice call · 2 min');

        // 2) Live incoming call answered on phone (duration 0 initially), simulate restart (clear RAM store),
        //    then deliver live <notification type="server_sync"><collection name="regular"/> carrying duration=48
        //    with omitted callId -> must upgrade existing CALL-TODAY_LIVE_1 IN-PLACE without duplicating!
        sock.ev.emit('call', [{
            id: 'TODAY_LIVE_1',
            chatId: TOSIN_LID,
            from: TOSIN_LID,
            status: 'offer',
            isVideo: false,
            date: new Date(todayLiveTs * 1000),
        }]);
        sock.ws.emit('CB:call', {
            tag: 'call',
            attrs: { from: ME_PN, t: String(todayLiveTs + 2) },
            content: [{ tag: 'terminate', attrs: { 'call-id': 'TODAY_LIVE_1', 'call-creator': TOSIN_LID, reason: 'accepted_elsewhere' } }],
        });
        sock.ev.emit('call', [{
            id: 'TODAY_LIVE_1',
            chatId: ME_PN,
            from: TOSIN_LID,
            status: 'terminate',
            isVideo: false,
            date: new Date((todayLiveTs + 2) * 1000),
        }]);
        // Clear RAM messages to simulate a restart before the duration sync arrives
        userSess.store.messages.clear();

        regularEntries = [
            ...regularEntries,
            {
                index: ['call_log', TOSIN_LID, '1'],
                record: {
                    callCreatorJid: TOSIN_LID,
                    isIncoming: true,
                    isVideo: false,
                    callResult: 0,
                    startTime: todayLiveTs + 1,
                    duration: 48,
                },
            },
        ];

        // Emit raw WhatsApp server_sync notification for `regular`
        sock.ws.emit('CB:notification,type:server_sync', {
            tag: 'notification',
            attrs: { type: 'server_sync', from: 's.whatsapp.net' },
            content: [{ tag: 'collection', attrs: { name: 'regular', version: '42' } }],
        });
        await new Promise((r) => setTimeout(r, 950));

        const msgs2 = await reqJson(base, `/api/messages?jid=${encodeURIComponent(TOSIN_PN)}&limit=50`, { cookie });
        assert.equal(msgs2.status, 200);
        const cards2 = msgs2.json.messages.filter((m) => m.callLog);
        assert.equal(cards2.length, 4, 'Live call upgraded in-place with ZERO duplicates (4 total calls)');
        const liveUpgraded = cards2.find((m) => m.id === 'CALL-TODAY_LIVE_1');
        assert.ok(liveUpgraded, 'Original CALL-TODAY_LIVE_1 row preserved');
        assert.equal(liveUpgraded.callLog.durationSecs, 48, 'Upgraded in-place to 48 sec');
        assert.equal(liveUpgraded.text, '📞 Voice call · 48 sec');

        // 3) Calls tab (/api/calls) preserves durationSecs & outgoing "no answer" outcome
        const callsRes = await reqJson(base, '/api/calls', { cookie });
        assert.equal(callsRes.status, 200);
        const outNoAnsTab = callsRes.json.calls.find((c) => c.id === 'YEST_OUT_NOANS_1');
        assert.ok(outNoAnsTab);
        assert.equal(outNoAnsTab.outcome, 'no answer', 'Outgoing unanswered call is "no answer", not red "missed"');
        const out2mTab = callsRes.json.calls.find((c) => c.id === 'YEST_OUT_2M');
        assert.ok(out2mTab);
        assert.equal(out2mTab.durationSecs, 120, 'Calls tab exposes durationSecs');

        // 4) Frontend chatList.js formats call tab durations cleanly
        const chatListJs = await (await fetch(`${base}/webchat-assets/js/chatList.js`, { headers: { Cookie: cookie } })).text();
        assert.ok(chatListJs.includes('formatCallTabDuration'), 'chatList.js renders formatted call durations in Calls tab');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('24. Channel (@newsletter) read/view/unread parity: HistorySync unreadCount without 99+ inflation, read-self + view receipts on open (even post-restart), phone read-self & markChatAsRead sync, and admin revoke (edit=8)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-chan-read-'));
    const mock = createMockSocketFactory();
    const phone = '2348088223344';
    const CH_GRANT = '120363111111111111@newsletter';
    const CH_JXO2 = '120363222222222222@newsletter';
    const CH_HACKER = '120363333333333333@newsletter';

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'chan-read-pass-123' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;

        const sentNodes = [];
        sock.sendNode = async (node) => { sentNodes.push(node); };
        let revokeFlag = false;
        sock.query = async (node) => {
            if (node?.attrs?.xmlns === 'newsletter' && node.content?.[0]?.tag === 'messages') {
                const target = node.content[0].attrs?.jid;
                if (target === CH_HACKER && revokeFlag) {
                    return {
                        tag: 'iq',
                        attrs: { type: 'result' },
                        content: [{
                            tag: 'messages',
                            attrs: {},
                            content: [{
                                tag: 'message',
                                attrs: { id: 'HACK_POST_2', server_id: '502', t: String(Math.floor(Date.now() / 1000) - 60), edit: '8' },
                            }],
                        }],
                    };
                }
            }
            return { tag: 'iq', attrs: { type: 'result' }, content: [] };
        };

        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 60));

        const nowSec = Math.floor(Date.now() / 1000);
        const grantHistMsgs = [];
        for (let i = 1; i <= 25; i++) {
            grantHistMsgs.push({
                key: { remoteJid: CH_GRANT, fromMe: false, id: `GRANT_H_${i}`, server_id: String(100 + i) },
                messageTimestamp: nowSec - (30 - i) * 60,
                message: { conversation: `Grant historical post ${i}` },
            });
        }
        const jxo2HistMsgs = [];
        for (let i = 1; i <= 15; i++) {
            jxo2HistMsgs.push({
                key: { remoteJid: CH_JXO2, fromMe: false, id: `JXO2_H_${i}`, server_id: String(200 + i) },
                messageTimestamp: nowSec - (25 - i) * 60,
                message: { conversation: `JXO2 historical post ${i}` },
            });
        }
        const hackerHistMsgs = [
            {
                key: { remoteJid: CH_HACKER, fromMe: false, id: 'HACK_POST_1', server_id: '501' },
                messageTimestamp: nowSec - 86400,
                message: { conversation: 'Yesterday post' },
            },
            {
                key: { remoteJid: CH_HACKER, fromMe: false, id: 'HACK_POST_2', server_id: '502' },
                messageTimestamp: nowSec - 120,
                message: { conversation: 'Soon revoked post' },
            },
        ];

        // 1) HistorySync carries 25 posts for GRANT (unreadCount=2), 15 for JXO2 (unreadCount=0),
        //    and 2 for HACKER (unreadCount=5). Must NOT inflate into 25/15/99+!
        sock.ev.emit('messaging-history.set', {
            syncType: 0,
            progress: 100,
            chats: [
                { id: CH_GRANT, name: 'GRANT CHINGII', unreadCount: 2, conversationTimestamp: nowSec - 300 },
                { id: CH_JXO2, name: 'J.X.O²', unreadCount: 0, conversationTimestamp: nowSec - 600 },
                { id: CH_HACKER, name: 'Mr Unique Hacker', unreadCount: 5, conversationTimestamp: nowSec - 120 },
            ],
            contacts: [],
            messages: [...grantHistMsgs, ...jxo2HistMsgs, ...hackerHistMsgs],
        });

        const upd1 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd1.status, 200);
        const byJid1 = new Map(upd1.json.channels.map((c) => [c.jid, c]));
        assert.equal(byJid1.get(CH_GRANT)?.unread, 2, 'GRANT CHINGII keeps exact WhatsApp unreadCount=2 (not 25!)');
        assert.equal(byJid1.get(CH_JXO2)?.unread, 0, 'J.X.O² stays 0 unread (not 15!)');
        assert.equal(byJid1.get(CH_HACKER)?.unread, 5, 'Mr Unique Hacker keeps exact WhatsApp unreadCount=5');

        // 2) Live post arrives in GRANT CHINGII after HistorySync -> increments 2 -> 3
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: CH_GRANT, fromMe: false, id: 'GRANT_LIVE_1', server_id: '199' },
                messageTimestamp: nowSec + 10,
                message: { conversation: 'Brand new live channel post' },
            }],
        });

        const upd2 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd2.json.channels.find((c) => c.jid === CH_GRANT)?.unread, 3, 'Live post increments 2 -> 3');

        // 3) Simulate Worker restart (clear RAM store), then open GRANT CHINGII in June Web ->
        //    must clear local unread to 0, send <receipt type="read-self"> (NOT "read"!), and send <receipt type="view">!
        const userSess = srv.sessionManager.getSession(phone);
        userSess.store.messages.clear();
        sentNodes.length = 0;

        const openGrant = await reqJson(base, `/api/messages?jid=${encodeURIComponent(CH_GRANT)}&limit=30`, { cookie });
        assert.equal(openGrant.status, 200);

        const upd3 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd3.json.channels.find((c) => c.jid === CH_GRANT)?.unread, 0, 'Opening channel clears unread to 0');

        const readSelfNode = sentNodes.find((n) => n.tag === 'receipt' && n.attrs?.to === CH_GRANT && n.attrs?.type === 'read-self');
        assert.ok(readSelfNode, 'Sent <receipt type="read-self"> to @newsletter so primary phone marks it read');
        assert.equal(
            sentNodes.some((n) => n.tag === 'receipt' && n.attrs?.to === CH_GRANT && n.attrs?.type === 'read'),
            false,
            'Never sends invalid type="read" to @newsletter'
        );
        const viewNode = sentNodes.find((n) => n.tag === 'receipt' && n.attrs?.to === CH_GRANT && n.attrs?.type === 'view');
        assert.ok(viewNode, 'Sent <receipt type="view"> with server_id list for channel post view counts');
        const viewedSids = (viewNode.content?.[0]?.content || []).map((it) => it.attrs?.server_id);
        assert.ok(viewedSids.includes('199'), 'Live post server_id=199 included in view receipt even post-restart');

        // 4) Primary phone reads Mr Unique Hacker via raw <receipt from="@newsletter" type="read-self"> -> clears to 0
        sock.ws.emit('CB:receipt', {
            tag: 'receipt',
            attrs: { from: CH_HACKER, type: 'read-self', id: 'HACK_POST_2', t: String(nowSec + 20) },
        });
        const upd4 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd4.json.channels.find((c) => c.jid === CH_HACKER)?.unread, 0, 'Phone read-self clears channel unread to 0');

        // 5) App-State markChatAsReadAction (chats.update unreadCount: -1 then 0) syncs channel unread state
        sock.ev.emit('chats.update', [{ id: CH_JXO2, unreadCount: -1 }]);
        const upd5 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd5.json.channels.find((c) => c.jid === CH_JXO2)?.unread, 1, 'markChatAsReadAction(false) marks channel unread');
        sock.ev.emit('chats.update', [{ id: CH_JXO2, unreadCount: 0 }]);
        const upd6 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd6.json.channels.find((c) => c.jid === CH_JXO2)?.unread, 0, 'markChatAsReadAction(true) clears channel unread');

        // 6) Admin revokes HACK_POST_2 (edit="8") -> opening channel removes revoked post & preview falls back to Yesterday post
        revokeFlag = true;
        const openHacker = await reqJson(base, `/api/messages?jid=${encodeURIComponent(CH_HACKER)}&limit=20`, { cookie });
        assert.equal(openHacker.status, 200);
        assert.equal(openHacker.json.messages.some((m) => m.id === 'HACK_POST_2'), false, 'Revoked edit="8" post removed');
        const upd7 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd7.json.channels.find((c) => c.jid === CH_HACKER)?.preview, 'Yesterday post', 'Preview falls back cleanly after admin revoke');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('25. Channel Unfollow (/api/channel/unfollow), Channel Mute via newsletterMute, Status Viewer iconHtml import & native call-log.sync / status-mute.update', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-ch-unfollow-'));
    const mock = createMockSocketFactory();
    const phone = '2348158109977';
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        silent: true,
        bootSaved: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'chan-unfollow-pass-123' },
        });
        assert.equal(pairRes.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing
        const sock = mock.sockets.get(phone);
        assert.ok(sock);
        sock.user = { id: `${phone}:5@s.whatsapp.net`, lid: '111222333444@lid', name: 'Owner' };
        sock.authState.creds.me = sock.user;
        sock.authState.creds.registered = true;

        const unfollowed = [];
        const mutedChannels = [];
        const unmutedChannels = [];
        sock.newsletterUnfollow = async (jid) => { unfollowed.push(jid); return { ok: true }; };
        sock.newsletterMute = async (jid) => { mutedChannels.push(jid); return { ok: true }; };
        sock.newsletterUnmute = async (jid) => { unmutedChannels.push(jid); return { ok: true }; };

        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 60));

        // 1) Status Viewer asset sanity: modals.js imports iconHtml and chatInfo.js includes Unfollow
        const modalsRes = await fetch(`${base}/webchat-assets/js/modals.js`);
        assert.equal(modalsRes.status, 200);
        const modalsText = await modalsRes.text();
        assert.match(modalsText, /import\s*\{[^}]*\biconHtml\b[^}]*\}\s*from\s*['"]\.\/icons\.js(?:\?[^'"]+)?['"]/, 'modals.js imports iconHtml so Status Viewer never throws ReferenceError');
        const chatInfoText = await (await fetch(`${base}/webchat-assets/js/chatInfo.js`)).text();
        assert.ok(chatInfoText.includes('/api/channel/unfollow'), 'chatInfo.js wires /api/channel/unfollow');

        // 2) Seed a channel + post + channel status, test mute/unmute & unfollow
        const CH_TEST = '120363999000111222@newsletter';
        const nowSec = Math.floor(Date.now() / 1000);
        sock.ev.emit('messaging-history.set', {
            chats: [{ id: CH_TEST, name: 'Test 400', unreadCount: 1, conversationTimestamp: nowSec }],
            contacts: [],
            messages: [{
                key: { remoteJid: CH_TEST, fromMe: false, id: 'T400_1', server_id: '400' },
                message: { conversation: 'Test post' },
                messageTimestamp: nowSec,
            }],
            isLatest: true,
        });
        await new Promise((r) => setTimeout(r, 50));

        const updBefore = await reqJson(base, '/api/updates', { cookie });
        assert.ok(updBefore.json.channels.some((c) => c.jid === CH_TEST), 'Test 400 present before unfollow');

        // Channel mute / unmute must call newsletterMute / newsletterUnmute (not chatModify)
        const muteRes = await reqJson(base, '/api/chat/mute', { method: 'POST', cookie, body: { jid: CH_TEST, durationSec: -1 } });
        assert.equal(muteRes.status, 200);
        assert.deepEqual(mutedChannels, [CH_TEST]);
        const unmuteRes = await reqJson(base, '/api/chat/mute', { method: 'POST', cookie, body: { jid: CH_TEST, durationSec: 0 } });
        assert.equal(unmuteRes.status, 200);
        assert.deepEqual(unmutedChannels, [CH_TEST]);

        // Unfollow rejects non-newsletter JIDs
        const badUnfollow = await reqJson(base, '/api/channel/unfollow', { method: 'POST', cookie, body: { jid: '2348011112222@s.whatsapp.net' } });
        assert.equal(badUnfollow.status, 400);

        // Unfollow calls sock.newsletterUnfollow and removes channel from /api/updates
        const unfRes = await reqJson(base, '/api/channel/unfollow', { method: 'POST', cookie, body: { jid: CH_TEST } });
        assert.equal(unfRes.status, 200);
        assert.deepEqual(unfollowed, [CH_TEST]);
        const updAfter = await reqJson(base, '/api/updates', { cookie });
        assert.equal(updAfter.json.channels.some((c) => c.jid === CH_TEST), false, 'Test 400 removed from /api/updates after unfollow');

        // 3) Native JuneX-baileys call-log.sync & status-mute.update events work directly
        const PEER = '2349127747465@s.whatsapp.net';
        sock.ev.emit('call-log.sync', {
            id: 'CALL_NATIVE_29S',
            timestamp: nowSec * 1000,
            index: ['call_log', `${phone}@s.whatsapp.net`, 'CALL_NATIVE_29S', '1'],
            record: {
                callId: 'CALL_NATIVE_29S',
                callCreatorJid: `${phone}@s.whatsapp.net`,
                isIncoming: false,
                isVideo: false,
                callResult: 0,
                duration: 29,
                startTime: nowSec,
                participants: [{ userJid: PEER, callResult: 0 }],
            },
        });
        await new Promise((r) => setTimeout(r, 80));
        const callsRes = await reqJson(base, '/api/calls', { cookie });
        assert.equal(callsRes.status, 200);
        const syncedCall = (callsRes.json.calls || []).find((c) => c.callId === 'CALL_NATIVE_29S' || c.id === 'CALL_NATIVE_29S');
        assert.ok(syncedCall, 'Native call-log.sync recorded the call');
        assert.equal(syncedCall.durationSecs, 29, 'Native call-log.sync preserved 29s duration');

        // Native status-mute.update hides contact status updates
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: 'status@broadcast', participant: PEER, fromMe: false, id: 'ST_HIDE_1' },
                message: { conversation: 'Status to hide' },
                messageTimestamp: nowSec,
            }],
        });
        await new Promise((r) => setTimeout(r, 50));
        sock.ev.emit('status-mute.update', { jid: PEER, muted: true, timestamp: nowSec * 1000 });
        await new Promise((r) => setTimeout(r, 50));
        const updMuted = await reqJson(base, '/api/updates', { cookie });
        assert.ok((updMuted.json.hiddenStatuses || []).some((s) => s.sender === PEER), 'Native status-mute.update moved poster to hiddenStatuses[]');
        assert.equal((updMuted.json.statuses || []).some((s) => s.sender === PEER), false, 'Native status-mute.update removed poster from visible statuses[]');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('26) WhatsApp Web Live VoIP Calling (/ws/call, accept/hangup duration, Answered on another device, browser relay)', async () => {
    const EventEmitter = require('events');
    const { Readable } = require('stream');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-voip-'));
    const mock = createMockSocketFactory();
    const PEER = '2348011122233@s.whatsapp.net';

    // Build a deterministic mock baileys-voip runtime to verify full signaling,
    // binary PCM audio streaming, duration recording, endedElsewhere, and browser relay fallback.
    let capturedRelayDial = null;
    const mockCalls = new Map();
    const sentToPeerAudio = [];

    class MockAudioResource {
        constructor(stream) { this.stream = stream; this.playbackDuration = 0; }
    }
    class MockCall extends EventEmitter {
        constructor(wasmCall, direction, opts) {
            super();
            this.id = wasmCall.id;
            this.peer = wasmCall.peer;
            this.direction = direction;
            this.isVideo = !!opts?.video;
            this.status = direction === 'outgoing' ? 'offering' : 'connecting';
            this.muted = false;
            this.remoteAudioStream = new Readable({ read() {} });
            this.receiver = {
                subscribe: () => this.remoteAudioStream,
                video: () => new Readable({ read() {} }),
            };
            this._playerSub = null;
            mockCalls.set(this.id, this);
        }
        refresh() {}
        subscribe(player) {
            this._playerSub = player;
            return { unsubscribe: () => { this._playerSub = null; } };
        }
        async setMuted(m) { this.muted = !!m; }
        async hangup() {
            this.status = 'ended';
            this.emit('stateChange', 'active', { status: 'ended', reason: 'hangup' });
        }
        signal() {}
        ringing() { this.status = 'ringing'; }
        connectionLost() { this.status = 'ended'; }
    }

    let engineInstance = null;
    class MockVoipEngine {
        constructor(host) {
            this.host = host;
            capturedRelayDial = host.dialRelay;
            engineInstance = this;
        }
        async ingest(bytes) {
            const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
            return parsed;
        }
        async accept(callId) {
            return { id: callId, peer: PEER };
        }
        async reject() {}
        async call(target) {
            return { id: 'OUT_CALL_1', peer: target };
        }
        disconnect() {}
    }

    let audioPlayerInstance = null;
    const voipRuntimeOverride = {
        wasm: { VoipEngine: MockVoipEngine },
        wasmMod: {},
        Call: MockCall,
        CallStatus: { Offering: 'offering', Ringing: 'ringing', Connecting: 'connecting', Active: 'active', Ended: 'ended' },
        createAudioPlayer: () => {
            audioPlayerInstance = {
                resource: null,
                play(res) { this.resource = res; },
            };
            return audioPlayerInstance;
        },
        AudioResource: MockAudioResource,
        FRAME_SAMPLES: 960,
        SAMPLE_RATE: 16000,
        hasNodeDatachannel: false,
        openRelay: (events, _opts, onSetup, onTeardown) => {
            let openResolve, openReject;
            const opened = new Promise((res, rej) => { openResolve = res; openReject = rej; });
            let sendFn = null;
            const connection = {
                open(fn) {
                    sendFn = fn;
                    openResolve({
                        send: (pkt) => fn(pkt),
                        close: () => onTeardown?.(),
                    });
                },
                packet(pkt) { events?.onPacket?.(pkt); },
                fail(reason) { openReject(new Error(reason)); },
                close() { onTeardown?.(); },
            };
            Promise.resolve(onSetup(connection)).catch(openReject);
            return opened;
        },
        baileysMod: {
            encodeBinaryNode: (node) => Buffer.from(JSON.stringify(node), 'utf8'),
        },
        createHostOverride: (_sock, dialRelay) => ({ dialRelay }),
    };

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        voipRuntimeOverride,
        bootSaved: false,
        silent: true,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    // Load ws module for client test
    const wsMod = (() => {
        try { return require('ws'); } catch (_) {}
        const { createRequire } = require('module');
        return createRequire(require.resolve('@whiskeysockets/baileys'))('ws');
    })();

    try {
        const phone = '2348019997766';
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'voip-test-pass' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing

        const sock = mock.sockets.get(phone);
        let registeredHandler = null;
        sock.setCallStanzaHandler = (fn) => { registeredHandler = fn; };
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Voip Tester' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 120));

        assert.ok(engineInstance, 'VoipEngine initialized on socket open');
        assert.equal(typeof registeredHandler, 'function', 'sock.setCallStanzaHandler wired by voipBridge');

        // 1) Frontend assets include VoIP UI elements & voip.js
        const chatHtml = await (await fetch(`${base}/chat`, { headers: { cookie } })).text();
        assert.ok(chatHtml.includes('id="voip-incoming-popup"'), '/chat renders WhatsApp Web incoming call popup');
        assert.ok(chatHtml.includes('id="voip-active-dock"'), '/chat renders active call dock');
        assert.ok(chatHtml.includes('id="head-call-voice"'), '/chat renders header voice call button');
        const voipJsRes = await fetch(`${base}/webchat-assets/js/voip.js`);
        assert.equal(voipJsRes.status, 200);
        const voipJs = await voipJsRes.text();
        assert.ok(voipJs.includes('buildRelayAnswerSdp'), 'voip.js includes browser RTCPeerConnection relay fallback');

        // 2) Unauthenticated /ws/call must be rejected (401)
        await new Promise((resolve) => {
            const badWs = new wsMod.WebSocket(`ws://127.0.0.1:${srv.port}/ws/call`);
            badWs.on('unexpected-response', (_req, res) => {
                assert.equal(res.statusCode, 401);
                resolve();
            });
            badWs.on('error', () => {});
        });

        // 3) Connect authenticated /ws/call client
        const wsMsgs = [];
        const wsBins = [];
        const clientWs = await new Promise((resolve, reject) => {
            const w = new wsMod.WebSocket(`ws://127.0.0.1:${srv.port}/ws/call`, { headers: { cookie } });
            w.on('open', () => resolve(w));
            w.on('error', reject);
        });
        clientWs.on('message', (data, isBinary) => {
            if (isBinary) wsBins.push(Buffer.from(data));
            else wsMsgs.push(JSON.parse(data.toString('utf8')));
        });
        clientWs.send(JSON.stringify({ type: 'hello', browserRelay: true, reqId: 1 }));
        await new Promise((r) => setTimeout(r, 60));
        assert.ok(wsMsgs.some((m) => m.type === 'voip_state' && m.available === true), 'voip_state reports available: true');

        // Seed contact name "Israel" so punctuation pushName ".." never replaces saved contact name!
        sock.ev.emit('contacts.upsert', [{ id: PEER, name: 'Israel', notify: '..' }]);
        await new Promise((r) => setTimeout(r, 30));

        // 4) Simulate incoming call offer stanza -> accept -> active -> audio PCM roundtrip -> hangup!
        await registeredHandler({
            ack: 'engine',
            notices: [],
            call: {
                from: PEER,
                notify: '..',
                timestamp: Math.floor(Date.now() / 1000),
                action: { type: 'offer', call_id: 'IN_CALL_77', caller_pn: PEER, call_creator: PEER, is_video: false },
            },
        });
        await new Promise((r) => setTimeout(r, 60));
        const liveBefore = await reqJson(base, '/api/call/live', { cookie });
        assert.equal(liveBefore.json.ringing.length, 1, 'Ringing call visible in /api/call/live');
        assert.equal(liveBefore.json.ringing[0].id, 'IN_CALL_77');
        assert.equal(liveBefore.json.ringing[0].name, 'Israel', 'Saved contact name wins over punctuation pushName ".."');

        // Accept call via WebSocket
        clientWs.send(JSON.stringify({ type: 'accept', callId: 'IN_CALL_77', video: false, reqId: 2 }));
        await new Promise((r) => setTimeout(r, 60));
        const callObj = mockCalls.get('IN_CALL_77');
        assert.ok(callObj, 'MockCall instantiated on accept');

        // Transition to active & verify delayed Baileys 'ringing' event CANNOT clobber active status!
        callObj.status = 'active';
        callObj.emit('stateChange', 'connecting', { status: 'active' });
        await new Promise((r) => setTimeout(r, 50));
        sock.ev.emit('call', [{ id: 'IN_CALL_77', chatId: `${phone}@s.whatsapp.net`, from: PEER, status: 'ringing', isVideo: false }]);
        await new Promise((r) => setTimeout(r, 40));
        const liveActive = await reqJson(base, '/api/call/live', { cookie });
        assert.equal(liveActive.json.active?.status, 'active', 'Delayed ringing event must never overwrite active status');
        assert.equal(liveActive.json.active?.name, 'Israel', 'Active call dock uses saved contact name Israel');
        const msgsInCall = await reqJson(base, `/api/messages?jid=${encodeURIComponent(PEER)}`, { cookie });
        const inCallCard = (msgsInCall.json.messages || []).find((m) => m.id === 'CALL-IN_CALL_77');
        assert.equal(inCallCard?.callLog?.outcome, 'in_call', 'Chat bubble transitions from Ringing to In call while answered');

        // Remote peer -> Browser binary audio (TAG=1)
        const remotePcm = Buffer.alloc(1920, 0x2a);
        callObj.remoteAudioStream.push(remotePcm);
        // Browser mic -> Worker LiveAudio (TAG=3)
        const micFrame = Buffer.alloc(1 + 1920);
        micFrame[0] = 3;
        micFrame.fill(0x11, 1);
        clientWs.send(micFrame);
        await new Promise((r) => setTimeout(r, 80));

        assert.ok(wsBins.some((b) => b[0] === 1 && b.length === 1921), 'Remote PCM streamed over /ws/call with TAG=1');
        const micRead = audioPlayerInstance.resource.read();
        assert.equal(micRead[0], 0x1111, 'Browser mic PCM arrived cleanly into LiveMicResource');

        // Test mute + browser relay fallback dial
        clientWs.send(JSON.stringify({ type: 'mute', callId: 'IN_CALL_77', muted: true, reqId: 3 }));
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(callObj.muted, true, 'Mute toggled on active call');

        const relayPacketsRx = [];
        const relayPromise = capturedRelayDial(
            { ip: '1.2.3.4', port: 3478, iceUfrag: 'u1', icePwd: 'p1' },
            { onPacket: (pkt) => relayPacketsRx.push(Buffer.from(pkt)) }
        );
        await new Promise((r) => setTimeout(r, 40));
        const dialMsg = wsMsgs.find((m) => m.type === 'relay_dial');
        assert.ok(dialMsg && dialMsg.relayId, 'Browser relay fallback dispatched relay_dial over /ws/call');
        clientWs.send(JSON.stringify({ type: 'relay_opened', relayId: dialMsg.relayId }));
        const relayConn = await relayPromise;
        relayConn.send(Buffer.from('hello-turn'));
        const idBuf = Buffer.from(dialMsg.relayId, 'utf8');
        const backFrame = Buffer.concat([Buffer.from([6, idBuf.length]), idBuf, Buffer.from('turn-ok')]);
        clientWs.send(backFrame);
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(wsBins.some((b) => b[0] === 5 && b.toString('utf8').includes('hello-turn')), 'Relay outbound packet reached browser');
        assert.ok(relayPacketsRx.some((p) => p.toString('utf8') === 'turn-ok'), 'Relay inbound packet reached WASM engine');
        relayConn.close();

        // Wait ~1.1s then hangup -> real duration >= 1s recorded in BOTH /api/calls & chat bubble!
        await new Promise((r) => setTimeout(r, 1050));
        clientWs.send(JSON.stringify({ type: 'hangup', callId: 'IN_CALL_77', reqId: 4 }));
        await new Promise((r) => setTimeout(r, 80));

        const callsAfter = await reqJson(base, '/api/calls', { cookie });
        const answeredRow = (callsAfter.json.calls || []).find((c) => c.id === 'IN_CALL_77');
        assert.ok(answeredRow, 'Answered Web call stored in /api/calls');
        assert.equal(answeredRow.outcome, 'answered');
        assert.ok(answeredRow.durationSecs >= 1, `Real Web call duration recorded (${answeredRow.durationSecs}s)`);

        const msgsAfter = await reqJson(base, `/api/messages?jid=${encodeURIComponent(PEER)}`, { cookie });
        const callBubble = (msgsAfter.json.messages || []).find((m) => m.id === 'CALL-IN_CALL_77');
        assert.ok(callBubble && callBubble.callLog, 'Call bubble exists in 1:1 chat');
        assert.equal(callBubble.callLog.outcome, 'answered');
        assert.ok(callBubble.callLog.durationSecs >= 1, 'Chat bubble carries real Web call duration');

        // 5) Incoming call answered on primary phone -> "Answered on another device"
        await registeredHandler({
            ack: 'engine',
            notices: [],
            call: {
                from: PEER,
                notify: 'Israel',
                timestamp: Math.floor(Date.now() / 1000),
                action: { type: 'offer', call_id: 'ELSEWHERE_88', caller_pn: PEER, call_creator: PEER, is_video: false },
            },
        });
        await new Promise((r) => setTimeout(r, 40));
        await registeredHandler({
            ack: 'engine',
            notices: [{ type: 'endedElsewhere', call_id: 'ELSEWHERE_88', from: PEER, outcome: 'accepted' }],
        });
        await new Promise((r) => setTimeout(r, 60));

        const msgsElsewhere = await reqJson(base, `/api/messages?jid=${encodeURIComponent(PEER)}`, { cookie });
        const elsewhereBubble = (msgsElsewhere.json.messages || []).find((m) => m.id === 'CALL-ELSEWHERE_88');
        assert.ok(elsewhereBubble && elsewhereBubble.callLog, 'Elsewhere call bubble exists');
        assert.equal(elsewhereBubble.callLog.outcome, 'answered_elsewhere', 'Maps ACCEPTED_ELSEWHERE to answered_elsewhere');
        assert.match(elsewhereBubble.text, /Answered on another device/i, 'Renders official WhatsApp Web "Answered on another device"');

        // 6) Verify createJuneVoipHost coerces WASM Uint8Array -> Node Buffer for libsignal decrypt/encrypt
        const { createJuneVoipHost } = require('../src/webchat/voipBridge');
        let seenDecryptBuf = false;
        let seenEncryptBuf = false;
        const hostCheck = createJuneVoipHost({
            authState: { creds: { me: { id: `${phone}:1@s.whatsapp.net` } } },
            ws: { isOpen: true },
            assertSessions: async () => {},
            signalRepository: {
                decryptMessage: async ({ ciphertext }) => {
                    seenDecryptBuf = Buffer.isBuffer(ciphertext);
                    return Buffer.from('ok-key');
                },
                encryptMessage: async ({ data }) => {
                    seenEncryptBuf = Buffer.isBuffer(data);
                    return { type: 'msg', ciphertext: Buffer.from('enc-key') };
                },
            },
        }, { assertMeId: () => {} }, async () => {});
        await hostCheck.decrypt(PEER, 'msg', new Uint8Array([1, 2, 3, 4]));
        await hostCheck.encryptForDevices([PEER], new Uint8Array([5, 6, 7, 8]));
        assert.equal(seenDecryptBuf, true, 'createJuneVoipHost.decrypt coerces Uint8Array to Buffer for libsignal');
        assert.equal(seenEncryptBuf, true, 'createJuneVoipHost.encryptForDevices coerces Uint8Array to Buffer for libsignal');

        clientWs.close();
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('27. Web Push engine: RFC 8291 aes128gcm round-trip, RFC 8292 VAPID ES256 verification, and /api/push/* routes', async () => {
    const crypto = require('crypto');
    const http = require('http');
    const webPush = require('../src/webchat/webPush');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-push-test-'));
    const sessionDir = path.join(dataDir, 'sessions', '2348099988877');
    fs.mkdirSync(sessionDir, { recursive: true });

    try {
        // 1. VAPID keypair generation & persistence
        const gen = webPush.generateVapidKeys();
        assert.ok(gen.publicKey && gen.privateJwk, 'VAPID keys created');
        const pubRaw = Buffer.from(gen.publicKey, 'base64url');
        assert.equal(pubRaw.length, 65, 'Uncompressed P-256 public key is 65 bytes');
        assert.equal(pubRaw[0], 0x04, 'Uncompressed point prefix 0x04');

        // 2. RFC 8292 VAPID Authorization header ES256 verification with Node crypto
        const privObj = crypto.createPrivateKey({ key: gen.privateJwk, format: 'jwk' });
        const authHdr = webPush.buildVapidAuthHeader('https://fcm.googleapis.com/fcm/send/abc123', {
            publicKey: gen.publicKey,
            privateKeyObj: privObj,
            subject: 'mailto:push@june.local',
        });
        assert.match(authHdr, /^vapid t=.+, k=.+$/);
        const jwt = authHdr.slice('vapid t='.length, authHdr.indexOf(', k='));
        const [hB64, pB64, sB64] = jwt.split('.');
        assert.equal(jwt.split('.').length, 3, 'JWT has 3 parts');
        const header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
        const payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
        assert.equal(header.alg, 'ES256');
        assert.equal(payload.aud, 'https://fcm.googleapis.com');
        const verifyKey = crypto.createPublicKey({
            key: {
                kty: 'EC', crv: 'P-256',
                x: pubRaw.subarray(1, 33).toString('base64url'),
                y: pubRaw.subarray(33, 65).toString('base64url'),
            },
            format: 'jwk',
        });
        const sigOk = crypto.verify(
            'sha256',
            Buffer.from(`${hB64}.${pB64}`),
            { key: verifyKey, dsaEncoding: 'ieee-p1363' },
            Buffer.from(sB64, 'base64url')
        );
        assert.equal(sigOk, true, 'RFC 8292 VAPID JWT verifies with P-256 public key');

        // 3. RFC 8291 aes128gcm full encrypt -> decrypt round-trip (browser PushManager simulation)
        const uaEcdh = crypto.createECDH('prime256v1');
        uaEcdh.generateKeys();
        const uaPub = uaEcdh.getPublicKey();
        const authSecret = crypto.randomBytes(16);
        const plaintext = JSON.stringify({ title: 'JuneX', body: 'Hello from background push!', tag: 'msg:1', jid: '2348011122233@s.whatsapp.net' });
        const encrypted = webPush.encryptWebPushPayload(
            plaintext,
            uaPub.toString('base64url'),
            authSecret.toString('base64url')
        );
        // Parse RFC 8188/8291 header: salt(16) || rs(4) || idlen(1=65) || asPub(65) || ciphertext || tag(16)
        const salt = encrypted.subarray(0, 16);
        const rs = encrypted.readUInt32BE(16);
        const idLen = encrypted[20];
        assert.equal(rs, 4096);
        assert.equal(idLen, 65);
        const asPub = encrypted.subarray(21, 21 + idLen);
        const bodyAndTag = encrypted.subarray(21 + idLen);
        const sharedSecret = uaEcdh.computeSecret(asPub);
        const hkdf = (s, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
        const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPub, asPub]);
        const ikm = hkdf(authSecret, sharedSecret, keyInfo, 32);
        const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
        const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);
        const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
        decipher.setAuthTag(bodyAndTag.subarray(bodyAndTag.length - 16));
        const padded = Buffer.concat([decipher.update(bodyAndTag.subarray(0, bodyAndTag.length - 16)), decipher.final()]);
        assert.equal(padded[padded.length - 1], 0x02, 'RFC 8291 final-record delimiter 0x02 present');
        const decrypted = padded.subarray(0, padded.length - 1).toString('utf8');
        assert.equal(decrypted, plaintext, 'RFC 8291 aes128gcm decrypts back to exact UTF-8 JSON payload');

        // 4. Live HTTP push endpoint round-trip, preference filtering & 410 pruning
        let receivedPush = null;
        let nextStatus = 201;
        const mockPushServer = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                receivedPush = { headers: req.headers, body: Buffer.concat(chunks) };
                res.writeHead(nextStatus);
                res.end();
            });
        });
        await new Promise((r) => mockPushServer.listen(0, '127.0.0.1', r));
        const pushPort = mockPushServer.address().port;
        const vapidPath = path.join(dataDir, 'vapid-keys.json');
        let pushMgr;
        try {
            pushMgr = webPush.createWebPushManager({ storeDir: sessionDir, vapidPath });
            const pushMgr2 = webPush.createWebPushManager({ storeDir: sessionDir, vapidPath });
            assert.equal(pushMgr2.publicKey, pushMgr.publicKey, 'Persisted VAPID public key reused across restarts');

            const fakeEndpoint = `http://127.0.0.1:${pushPort}/push/dev1`;
            const subCount = pushMgr.subscribe(
                {
                    endpoint: fakeEndpoint,
                    keys: { p256dh: uaPub.toString('base64url'), auth: authSecret.toString('base64url') },
                },
                { messages: true, calls: true, status: false }
            );
            assert.equal(subCount, 1);

            const sent = await pushMgr.sendNotification('message', {
                jid: 'alice@s.whatsapp.net',
                name: 'Alice',
                preview: 'Push test',
            });
            assert.equal(sent.sent, 1);
            assert.ok(receivedPush, 'Mock push server received encrypted payload');
            assert.equal(receivedPush.headers['content-encoding'], 'aes128gcm');
            assert.match(receivedPush.headers['authorization'] || '', /^vapid t=.+, k=.+$/);

            // Verify preference suppression (status: false skips delivery)
            receivedPush = null;
            const skipped = await pushMgr.sendNotification('updates', {
                sender: 'alice@s.whatsapp.net',
                name: 'Alice',
                preview: 'Skipped',
            });
            assert.equal(skipped.sent, 0);
            assert.equal(receivedPush, null);

            // Verify 410 Gone automatically prunes expired subscription
            nextStatus = 410;
            const gone = await pushMgr.sendNotification('calls', {
                incoming: true,
                jid: 'alice@s.whatsapp.net',
                name: 'Alice',
                isVideo: true,
            });
            assert.equal(gone.failed, 1);
            assert.equal(pushMgr.count(), 0, 'Expired 410 subscription automatically pruned');
        } finally {
            await new Promise((r) => mockPushServer.close(r));
        }

        // 5. End-to-end /api/push/* HTTP routes on a real June server
        const mock = createMockSocketFactory();
        const srv = await startServer({
            port: 0,
            host: '127.0.0.1',
            dataDir,
            socketFactory: mock.factory,
            bootSaved: false,
            silent: true,
        });
        const base = `http://127.0.0.1:${srv.port}`;
        try {
            const phone = '2348099988877';
            const pair = await reqJson(base, '/api/hub/pair', {
                method: 'POST',
                body: { phone, password: 'push-test-pass' },
            });
            assert.equal(pair.status, 200);
            let cookie = ''; // claimed after WhatsApp confirms pairing
            const sock = mock.sockets.get(phone);
            sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Push Tester' };
            sock.authState.creds.registered = true;
            sock.ev.emit('connection.update', { connection: 'open' });
            { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
            await new Promise((r) => setTimeout(r, 80));

            const keyRes = await reqJson(base, '/api/push/vapid-public-key', { cookie });
            assert.equal(keyRes.status, 200);
            assert.equal(keyRes.json.ok, true);
            assert.equal(keyRes.json.publicKey, pushMgr.publicKey);

            const endpoint = 'https://fcm.googleapis.com/fcm/send/e2e-test-device-1';
            const subRes = await reqJson(base, '/api/push/subscribe', {
                method: 'POST',
                cookie,
                body: {
                    subscription: {
                        endpoint,
                        keys: { p256dh: uaPub.toString('base64url'), auth: authSecret.toString('base64url') },
                    },
                    prefs: { messages: true, calls: true, status: true },
                },
            });
            assert.equal(subRes.status, 200);
            assert.equal(subRes.json.count, 1);

            const prefRes = await reqJson(base, '/api/push/prefs', {
                method: 'POST',
                cookie,
                body: { endpoint, prefs: { messages: true, calls: true, status: false } },
            });
            assert.equal(prefRes.status, 200);
            assert.equal(prefRes.json.ok, true);

            const unsubRes = await reqJson(base, '/api/push/unsubscribe', {
                method: 'POST',
                cookie,
                body: { endpoint },
            });
            assert.equal(unsubRes.status, 200);
            assert.equal(unsubRes.json.count, 0);
        } finally {
            await srv.stop().catch(() => {});
        }
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('28. Mobile Chat Parity (#2/#3/#4): View-Once send, Disappearing timer API, Mobile VoIP & Festive assets', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mobile-test-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        bootSaved: false,
        silent: true,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    const phone = '2348088877766';
    const PEER = '2348012345678@s.whatsapp.net';

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'mobile-test-pass' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing
        const sock = mock.sockets.get(phone);
        assert.ok(sock, 'Tenant socket online');
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Mobile Tester' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 80));

        const sentPayloads = [];
        sock.sendMessage = async (jid, content, opts) => {
            sentPayloads.push({ jid, content, opts });
            return {
                key: { id: `SENT_${sentPayloads.length}`, remoteJid: jid, fromMe: true },
                messageTimestamp: Math.floor(Date.now() / 1000),
            };
        };

        // 1. Send View-Once photo via POST /api/send with media.viewOnce = true
        const tinyPngB64 = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
        const voRes = await reqJson(base, '/api/send', {
            method: 'POST',
            cookie,
            body: {
                jid: PEER,
                text: 'Secret snap',
                media: { mime: 'image/png', data: tinyPngB64, fileName: 'snap.png', viewOnce: true },
            },
        });
        assert.equal(voRes.status, 200);
        assert.equal(sentPayloads.length, 1);
        assert.equal(sentPayloads[0].content.viewOnce, true, 'Baileys sendMessage receives viewOnce: true');
        assert.ok(Buffer.isBuffer(sentPayloads[0].content.image), 'Image buffer attached');

        // 2. Per-chat Disappearing messages timer via POST /api/chat/disappearing + reflected in /api/chat/info
        const disRes = await reqJson(base, '/api/chat/disappearing', {
            method: 'POST',
            cookie,
            body: { jid: PEER, durationSec: 604800 },
        });
        assert.equal(disRes.status, 200);
        assert.equal(disRes.json.disappearingDuration, 604800);
        assert.equal(sentPayloads[1].content.disappearingMessagesInChat, 604800, 'Sends disappearingMessagesInChat: 604800');

        const infoRes = await reqJson(base, `/api/chat/info?jid=${encodeURIComponent(PEER)}`, { cookie });
        assert.equal(infoRes.status, 200);
        assert.equal(infoRes.json.disappearingDuration, 604800, '/api/chat/info returns persisted disappearingDuration');

        // Reject invalid duration
        const badRes = await reqJson(base, '/api/chat/disappearing', {
            method: 'POST',
            cookie,
            body: { jid: PEER, durationSec: 12345 },
        });
        assert.equal(badRes.status, 400);

        // Turn off disappearing messages
        const offRes = await reqJson(base, '/api/chat/disappearing', {
            method: 'POST',
            cookie,
            body: { jid: PEER, durationSec: 0 },
        });
        assert.equal(offRes.status, 200);
        assert.equal(offRes.json.disappearingDuration, 0);
        assert.equal(sentPayloads[2].content.disappearingMessagesInChat, false, 'Turning off sends false');

        // 3. Frontend asset hooks verification (SW push, VoIP flip/expand/reconnect, View-Once, Disappearing, Festive)
        const pubDir = path.join(__dirname, '..', 'src', 'webchat', 'public');
        const sw = fs.readFileSync(path.join(pubDir, 'sw.js'), 'utf8');
        const html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
        const css = fs.readFileSync(path.join(pubDir, 'css', 'components.css'), 'utf8');
        assert.match(sw, /addEventListener\('push'/, 'sw.js registers background push listener');
        assert.match(sw, /'openJid'/, 'sw.js deep-links cold-start notification taps');
        assert.match(html, /id="pwa-install-banner"/, '1-tap PWA install banner present');
        assert.match(html, /id="cap-view-once"/, 'View-Once media toggle present');
        assert.match(html, /id="disappearing-modal"/, 'Disappearing messages picker modal present');
        assert.match(html, /id="voip-act-flip"/, 'Mobile camera flip button present');
        assert.match(html, /id="voip-act-expand"/, 'Full-screen video expand button present');
        assert.match(html, /id="voip-reconnecting"/, 'VoIP live reconnecting banner present');
        assert.match(css, /\[data-wallpaper="festive_pine"\]/, 'Festive Pine wallpaper CSS present');
        assert.match(css, /\[data-wallpaper="winter_frost"\]/, 'Winter Frost wallpaper CSS present');
        assert.match(css, /\[data-festive="1"\]/, 'Opt-in Festive Mode CSS present');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('29. Personal Status Add/Delete & Add Channel Status (Text/Photo/Voice/Question + Revoke + Updates UI)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-status-add-test-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        bootSaved: false,
        silent: true,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    const phone = '2348077766655';
    const OWN_CHAN = '120363999111222333@newsletter';
    const SUB_CHAN = '120363888111222333@newsletter';

    try {
        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'status-add-pass' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing
        const sock = mock.sockets.get(phone);
        assert.ok(sock, 'Tenant socket online');
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Impeccable' };
        sock.authState.creds.registered = true;

        const sentMsgs = [];
        const sentChStatuses = [];
        const revokedChStatuses = [];

        sock.sendMessage = async (jid, content, opts) => {
            sentMsgs.push({ jid, content, opts });
            return {
                key: { id: `MY_ST_${sentMsgs.length}`, remoteJid: jid, fromMe: true },
                messageTimestamp: Math.floor(Date.now() / 1000),
            };
        };
        sock.newsletterMetadata = async (_type, jid) => {
            if (jid === OWN_CHAN) {
                return { id: OWN_CHAN, name: 'J.X.O', viewer_metadata: { role: 'OWNER' }, subscribers: 500 };
            }
            return { id: SUB_CHAN, name: 'ReadOnlyNews', viewer_metadata: { role: 'SUBSCRIBER' }, subscribers: 1200 };
        };
        sock.newsletterSendStatus = async (jid, content, opts) => {
            sentChStatuses.push({ jid, content, opts });
            const n = sentChStatuses.length;
            return {
                id: `CH_ST_${n}`,
                channelJid: jid,
                newsletterStatusServerId: String(400 + n),
            };
        };
        sock.newsletterRevokeStatus = async (jid, serverId) => {
            revokedChStatuses.push({ jid, serverId });
        };

        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 80));

        // 1. Post Personal Text Status (with custom color & font)
        const txtRes = await reqJson(base, '/api/status', {
            method: 'POST',
            cookie,
            body: { text: 'Merry Christmas from JuneX!', backgroundColor: '#C92A4A', font: 2 },
        });
        assert.equal(txtRes.status, 200);
        assert.equal(txtRes.json.id, 'MY_ST_1');
        assert.equal(sentMsgs[0].jid, 'status@broadcast');
        assert.equal(sentMsgs[0].content.text, 'Merry Christmas from JuneX!');
        assert.equal(sentMsgs[0].opts.backgroundColor, '#C92A4A');
        assert.equal(sentMsgs[0].opts.font, 2);
        assert.ok(sentMsgs[0].opts.statusJidList.includes(`${phone}@s.whatsapp.net`), 'Audience includes own JID');

        // 2. Post Personal Photo Status & verify instant 0ms media playback from cache
        const tinyPng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
        const imgRes = await reqJson(base, '/api/status', {
            method: 'POST',
            cookie,
            body: { text: 'Holiday vibe', media: { mime: 'image/png', data: tinyPng.toString('base64') } },
        });
        assert.equal(imgRes.status, 200);
        assert.equal(imgRes.json.id, 'MY_ST_2');
        assert.ok(Buffer.isBuffer(sentMsgs[1].content.image));

        const mediaRes = await fetch(`${base}/api/media?jid=${encodeURIComponent('status@broadcast')}&id=MY_ST_2`, {
            headers: { cookie },
        });
        assert.equal(mediaRes.status, 200, 'Own newly posted status photo streams immediately from cache');

        // Verify /api/updates exposes `me` and `myStatus` + /api/updates/status hydrates bgColor/font/canDelete
        const upd1 = await reqJson(base, '/api/updates', { cookie });
        assert.equal(upd1.status, 200);
        assert.equal(upd1.json.me?.jid, `${phone}@s.whatsapp.net`);
        const ownRow = upd1.json.myStatus;
        assert.ok(ownRow && ownRow.fromMe && ownRow.count === 2, 'Own statuses appear in /api/updates.myStatus');

        const ownSlides = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(ownRow.sender)}`, { cookie });
        assert.equal(ownSlides.status, 200);
        const s1 = (ownSlides.json.items || []).find((i) => i.id === 'MY_ST_1');
        assert.equal(s1?.bgColor, '#c92a4a');
        assert.equal(s1?.font, 2);
        assert.equal(s1?.canDelete, true);

        // 3. Delete Personal Status
        const delOwn = await reqJson(base, '/api/status/delete', {
            method: 'POST',
            cookie,
            body: { id: 'MY_ST_1' },
        });
        assert.equal(delOwn.status, 200);
        assert.equal(sentMsgs[2].jid, 'status@broadcast');
        assert.equal(sentMsgs[2].content.delete?.id, 'MY_ST_1');
        const ownAfterDel = await reqJson(base, '/api/status/mine', { cookie });
        assert.equal((ownAfterDel.json.items || []).length, 1);

        // 4. Add Channel Status (Text + Question on owned channel -> 200; subscriber-only channel -> 403)
        const chDeny = await reqJson(base, '/api/channel/status', {
            method: 'POST',
            cookie,
            body: { jid: SUB_CHAN, text: 'Not allowed' },
        });
        assert.equal(chDeny.status, 403, 'Non-admin channel status posting rejected with 403');

        const chTxt = await reqJson(base, '/api/channel/status', {
            method: 'POST',
            cookie,
            body: { jid: OWN_CHAN, text: 'What feature next?', backgroundColor: '#3B5BDB', font: 1, question: true },
        });
        assert.equal(chTxt.status, 200);
        assert.equal(chTxt.json.id, 'CH_ST_1');
        assert.equal(chTxt.json.serverId, '401');
        assert.equal(sentChStatuses[0].jid, OWN_CHAN);
        assert.equal(sentChStatuses[0].content.text, 'What feature next?');
        assert.equal(sentChStatuses[0].content.question, true);
        assert.equal(sentChStatuses[0].opts.backgroundColor, '#3B5BDB');
        assert.equal(sentChStatuses[0].opts.font, 1);

        // Add Channel Status (Photo)
        const chImg = await reqJson(base, '/api/channel/status', {
            method: 'POST',
            cookie,
            body: { jid: OWN_CHAN, text: 'Banner', media: { mime: 'image/png', data: tinyPng.toString('base64') } },
        });
        assert.equal(chImg.status, 200);
        assert.equal(chImg.json.id, 'CH_ST_2');
        assert.ok(Buffer.isBuffer(sentChStatuses[1].content.image));

        // Verify /api/updates + /api/updates/status reflect new Channel Statuses immediately
        const upd2 = await reqJson(base, '/api/updates', { cookie });
        const chEntry = (upd2.json.channels || []).find((c) => c.jid === OWN_CHAN);
        assert.ok(chEntry && chEntry.statusCount === 2, 'Owned channel reflects 2 active channel statuses');

        const chSlides = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(OWN_CHAN)}`, { cookie });
        assert.equal(chSlides.status, 200);
        const cs1 = (chSlides.json.items || []).find((i) => i.id === 'CH_ST_1');
        assert.equal(cs1?.bgColor, '#3b5bdb');
        assert.equal(cs1?.font, 1);
        assert.equal(cs1?.isQuestion, true);
        assert.equal(cs1?.canDelete, true);
        assert.equal(cs1?.serverId, '401');

        // 5. Revoke / Delete Channel Status
        const delCh = await reqJson(base, '/api/channel/status/delete', {
            method: 'POST',
            cookie,
            body: { jid: OWN_CHAN, id: 'CH_ST_1', serverId: '401' },
        });
        assert.equal(delCh.status, 200);
        assert.deepEqual(revokedChStatuses, [{ jid: OWN_CHAN, serverId: '401' }]);

        // 6. Verify frontend assets carry Status Add + Add Channel Status hooks
        const pubDir = path.join(__dirname, '..', 'src', 'webchat', 'public');
        const html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
        const chatListJs = fs.readFileSync(path.join(pubDir, 'js', 'chatList.js'), 'utf8');
        const modalsJs = fs.readFileSync(path.join(pubDir, 'js', 'modals.js'), 'utf8');
        assert.match(html, /id="status-compose-modal"/);
        assert.match(html, /id="sc-channel-bar"/);
        assert.match(html, /id="sv-delete-btn"/);
        assert.match(chatListJs, /Add channel/);
        assert.match(chatListJs, /status-add-badge/);
        assert.match(modalsJs, /\/api\/channel\/status/);
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('30. Channel Polls (V3 options + <votes> tallies + live updates + newsletterSendPollVote + <forwards_count>) & Monochrome Heart Reaction Normalization', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-channel-poll-test-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        socketFactory: mock.factory,
        bootSaved: false,
        silent: true,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    const phone = '2348099887766';
    const CHAN_JID = '120363399988877766@newsletter';
    try {
        const pollOptions = [
            '20k to one people',
            '10k to 2 people',
            '5k to 4 people',
            '2500 to 8 people',
            '1k to 20 people',
            '500 to 40 people',
        ];
        const initCounts = [29, 19, 47, 28, 84, 38];
        const cryptoMod = require('crypto');
        const { proto: waProto } = require('@whiskeysockets/baileys');
        const sha = (s) => cryptoMod.createHash('sha256').update(s, 'utf8').digest();

        const encodedPoll = waProto.Message.encode({
            pollCreationMessageV3: {
                name: 'I have 20k for you guys, how do I share it?',
                options: pollOptions.map((optionName) => ({ optionName })),
                selectableOptionsCount: 0,
            },
        }).finish();

        const pair = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'channel-poll-pass' },
        });
        assert.equal(pair.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing
        const sock = mock.sockets.get(phone);
        assert.ok(sock, 'Mock socket ready');

        const pollVoteCalls = [];
        const rawVoteQueries = [];
        const nowSec = Math.floor(Date.now() / 1000);

        sock.newsletterMetadata = async (_type, jid) => ({
            id: jid,
            name: 'GRANT CHINGII',
            subscribers: 50000,
            role: 'SUBSCRIBER',
        });
        sock.newsletterSendPollVote = async (jid, serverId, opts) => {
            pollVoteCalls.push({ jid, serverId: String(serverId), opts: [...opts] });
            return { id: 'CH_VOTE_' + pollVoteCalls.length };
        };
        sock.query = async (node) => {
            // Step 1: <messages type="jid">
            if (node?.tag === 'iq' && node?.attrs?.xmlns === 'newsletter' && node?.content?.[0]?.tag === 'messages') {
                return {
                    tag: 'iq',
                    attrs: { type: 'result' },
                    content: [{
                        tag: 'messages',
                        attrs: { jid: CHAN_JID },
                        content: [{
                            tag: 'message',
                            attrs: { id: 'CH_POLL_1', server_id: '512', t: String(nowSec - 60), type: 'poll' },
                            content: [
                                { tag: 'plaintext', attrs: {}, content: Buffer.from(encodedPoll) },
                                { tag: 'forwards_count', attrs: { count: '3' } },
                                {
                                    tag: 'votes',
                                    attrs: {},
                                    content: pollOptions.map((opt, idx) => ({
                                        tag: 'vote',
                                        attrs: { count: String(initCounts[idx]) },
                                        content: sha(opt),
                                    })),
                                },
                                {
                                    tag: 'reactions',
                                    attrs: {},
                                    // WhatsApp servers often send BOTH bare U+2764 ("❤") and U+2764+U+FE0F ("❤️")
                                    content: [
                                        { tag: 'reaction', attrs: { code: '\u2764\uFE0F', count: '12' } },
                                        { tag: 'reaction', attrs: { code: '\u2764', count: '8' } },
                                        { tag: 'reaction', attrs: { code: '🙏', count: '6' } },
                                        { tag: 'reaction', attrs: { code: '👍', count: '4' } },
                                        { tag: 'reaction', attrs: { code: '👏', count: '2' } },
                                    ],
                                },
                            ],
                        }],
                    }],
                };
            }
            if (node?.tag === 'message' && node?.attrs?.type === 'poll') {
                rawVoteQueries.push(node);
                return { tag: 'ack', attrs: { id: node.attrs.id } };
            }
            return { tag: 'iq', attrs: { type: 'result' }, content: [] };
        };

        // 1. Open channel — syncChannelFeed decodes poll V3 + <votes> + <forwards_count> + merges duplicate hearts!
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.authState.creds.registered = true;
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pair.json.pairToken } }); cookie = claim.cookie; }
        const res1 = await reqJson(base, `/api/messages?jid=${encodeURIComponent(CHAN_JID)}`, { cookie });
        assert.equal(res1.status, 200);
        const pollMsg = (res1.json.messages || []).find((m) => m.id === 'CH_POLL_1');
        assert.ok(pollMsg, 'Channel poll message synced');
        assert.ok(pollMsg.poll, 'Channel poll DTO present');
        assert.equal(pollMsg.poll.name, 'I have 20k for you guys, how do I share it?');
        assert.equal(pollMsg.poll.question, 'I have 20k for you guys, how do I share it?');
        assert.equal(pollMsg.poll.selectableCount, 0, 'selectableOptionsCount=0 preserved (Select one or more)');
        assert.equal(pollMsg.poll.multi, true);
        assert.equal(pollMsg.poll.isChannel, true);
        assert.equal(pollMsg.poll.maxVotes, 84);
        assert.equal(pollMsg.poll.options.length, 6);
        for (let i = 0; i < pollOptions.length; i++) {
            assert.equal(pollMsg.poll.options[i].text, pollOptions[i]);
            assert.equal(pollMsg.poll.options[i].name, pollOptions[i]);
            assert.equal(pollMsg.poll.options[i].count, initCounts[i]);
            assert.equal(pollMsg.poll.options[i].votes, initCounts[i]);
        }
        assert.equal(pollMsg.channelForwards, 3, 'forwards_count parsed');

        // Reaction normalization: bare U+2764 ("❤", 8) + U+2764+U+FE0F ("❤️", 12) merged into ONE "❤️" with count 20!
        const rx = pollMsg.reactions || [];
        assert.equal(rx.filter((r) => r.emoji.includes('\u2764')).length, 1, 'Duplicate hearts merged into one');
        const heart = rx.find((r) => r.emoji === '\u2764\uFE0F');
        assert.ok(heart, 'Heart normalized to emoji presentation U+2764+U+FE0F');
        assert.equal(heart.count, 20, 'Merged heart count = 12 + 8');
        assert.equal(rx.find((r) => r.emoji === '\u2764'), undefined, 'No monochrome bare U+2764 remains');

        // 2. Live update notification updates <votes> & <forwards_count> in real time via real WS stanza hook
        sock.ws.emit('CB:notification,type:newsletter', {
            tag: 'notification',
            attrs: { from: CHAN_JID, type: 'newsletter', id: 'LIVE_1', t: String(nowSec) },
            content: [{
                tag: 'live_updates',
                attrs: {},
                content: [{
                    tag: 'messages',
                    attrs: {},
                    content: [{
                        tag: 'message',
                        attrs: { server_id: '512' },
                        content: [
                            { tag: 'forwards_count', attrs: { count: '7' } },
                            {
                                tag: 'votes',
                                attrs: {},
                                content: [{ tag: 'vote', attrs: { count: '99' }, content: sha('1k to 20 people') }],
                            },
                        ],
                    }],
                }],
            }],
        });

        const res2 = await reqJson(base, `/api/messages?jid=${encodeURIComponent(CHAN_JID)}`, { cookie });
        const livePoll = (res2.json.messages || []).find((m) => m.id === 'CH_POLL_1');
        assert.equal(livePoll.channelForwards, 7, 'Live forward count updated');
        assert.equal(livePoll.poll.options.find((o) => o.text === '1k to 20 people').count, 99, 'Live vote tally updated');

        // 3. Vote on channel poll via POST /api/pollvote (multi-select, NO pollSecret required!)
        const voteRes = await reqJson(base, '/api/pollvote', {
            method: 'POST',
            cookie,
            body: { jid: CHAN_JID, pollId: 'CH_POLL_1', selected: ['1k to 20 people', '5k to 4 people'] },
        });
        assert.equal(voteRes.status, 200);
        assert.equal(pollVoteCalls.length, 1);
        assert.deepEqual(pollVoteCalls[0], {
            jid: CHAN_JID,
            serverId: '512',
            opts: ['1k to 20 people', '5k to 4 people'],
        });

        const res3 = await reqJson(base, `/api/messages?jid=${encodeURIComponent(CHAN_JID)}`, { cookie });
        const votedPoll = (res3.json.messages || []).find((m) => m.id === 'CH_POLL_1');
        const opt1k = votedPoll.poll.options.find((o) => o.text === '1k to 20 people');
        const opt5k = votedPoll.poll.options.find((o) => o.text === '5k to 4 people');
        assert.equal(opt1k.byMe, true);
        assert.equal(opt1k.mine, true);
        assert.equal(opt1k.count, 100, 'Optimistic +1 on voted option');
        assert.equal(opt5k.byMe, true);
        assert.equal(opt5k.count, 48, 'Optimistic +1 on second voted option');

        // Clear vote (selected: []) sends empty <votes/> stanza via sock.query and decrements counts back
        const unvoteRes = await reqJson(base, '/api/pollvote', {
            method: 'POST',
            cookie,
            body: { jid: CHAN_JID, pollId: 'CH_POLL_1', selected: [] },
        });
        assert.equal(unvoteRes.status, 200);
        assert.equal(rawVoteQueries.length, 1);
        const res4 = await reqJson(base, `/api/messages?jid=${encodeURIComponent(CHAN_JID)}`, { cookie });
        const unvotedPoll = (res4.json.messages || []).find((m) => m.id === 'CH_POLL_1');
        assert.equal(unvotedPoll.poll.options.find((o) => o.text === '1k to 20 people').count, 99);
        assert.equal(unvotedPoll.poll.options.find((o) => o.text === '1k to 20 people').mine, false);

        // 4. Verify frontend assets carry WhatsApp poll UI + reaction emoji normalization + forward count
        const pubDir = path.join(__dirname, '..', 'src', 'webchat', 'public');
        const msgJs = fs.readFileSync(path.join(pubDir, 'js', 'messages.js'), 'utf8');
        const css = fs.readFileSync(path.join(pubDir, 'css', 'components.css'), 'utf8');
        assert.match(msgJs, /function normalizeReactionEmoji/);
        assert.match(msgJs, /Select one or more/);
        assert.match(msgJs, /channelForwards/);
        assert.match(css, /\.poll-radio/);
        assert.match(css, /font-variant-emoji:\s*emoji/);
        assert.match(css, /\.channel-fwd-btn\.has-count/);
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('31. Restored June-X Ultra commands (autostatusview/react, antiedit, anticall+msg, getpp/setpp, autoread, autotyping/recording/recordtype, about, autovv, play, all 14 app-state cmds)', async () => {
    const { createMiniBot, fromSerifBoldItalic, COMMAND_CATALOG } = require('../src/miniBot');
    const { createMessageStore } = require('../src/messageStore');

    assert.equal(COMMAND_CATALOG.length, 46, 'all 46 commands registered in COMMAND_CATALOG');

    const ownerPhone = '2348099990001';
    const ownerJid = `${ownerPhone}@s.whatsapp.net`;
    const friendJid = '2348099990002@s.whatsapp.net';

    let botSettings = { prefix: '.', mode: 'private', autoStatus: false, antiDelete: false, antiLinkGroups: {} };
    const authStore = {
        getUser: () => ({ phone: ownerPhone, botSettings }),
        updateBotSettings: (_p, patch) => {
            botSettings = { ...botSettings, ...patch };
            return botSettings;
        },
    };
    const store = createMessageStore();

    const sent = [];
    const readCalls = [];
    const rejectedCalls = [];
    const blockedJids = [];
    const chatModifies = [];
    const ppUpdates = [];
    const presenceUpdates = [];
    const statusUpdates = [];

    const mockSock = {
        user: { id: `${ownerPhone}:1@s.whatsapp.net`, name: 'Impeccable' },
        botStore: store,
        async sendMessage(jid, content, opts = {}) {
            const key = { id: `OUT_${sent.length + 1}`, remoteJid: jid, fromMe: true };
            sent.push({ jid, content, opts, key });
            return { key };
        },
        async readMessages(keys) {
            readCalls.push(keys);
        },
        async sendPresenceUpdate(state, jid) {
            presenceUpdates.push({ state, jid });
        },
        async updateProfileStatus(text) {
            statusUpdates.push(text);
        },
        async fetchStatus() {
            return [{ status: statusUpdates[statusUpdates.length - 1] || '' }];
        },
        async rejectCall(id, from) {
            rejectedCalls.push({ id, from });
        },
        async updateBlockStatus(jid, action) {
            blockedJids.push({ jid, action });
        },
        async chatModify(patch, jid) {
            chatModifies.push({ patch, jid });
        },
        async profilePictureUrl(jid) {
            if (jid === friendJid) return 'https://cdn.example.test/avatar.jpg';
            throw Object.assign(new Error('not found'), { output: { statusCode: 404 } });
        },
        async updateProfilePicture(jid, buf) {
            ppUpdates.push({ jid, len: buf.length });
        },
    };

    const fakeMp3 = Buffer.from('ID3_FAKE_MP3_BYTES_1234567890');
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const mockFetch = async (url) => {
        const u = String(url);
        if (u.includes('youtube.com/results')) {
            return {
                ok: true,
                status: 200,
                async text() {
                    return '{"videoRenderer":{"videoId":"dQw4w9WgXcQ","title":{"runs":[{"text":"Test Track"}]}}}';
                },
            };
        }
        if (u.includes('apissupreme.vercel.app/media/ytmp3')) {
            return {
                ok: true,
                status: 200,
                async json() {
                    return { status: true, title: 'Test Track', downloadUrl: 'https://cdn.example.test/track.mp3' };
                },
            };
        }
        if (u.includes('track.mp3')) {
            return {
                ok: true,
                status: 200,
                headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(fakeMp3.length)) },
                async arrayBuffer() { return fakeMp3; },
            };
        }
        if (u.includes('avatar.jpg')) {
            return {
                ok: true,
                status: 200,
                headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/jpeg' : String(fakeJpg.length)) },
                async arrayBuffer() { return fakeJpg; },
            };
        }
        return { ok: false, status: 404, headers: { get: () => '' }, async text() { return ''; } };
    };

    const miniBot = createMiniBot({
        phone: ownerPhone,
        config: { brandName: 'June Mini Web', botPrefix: '.', defaultBotMode: 'private' },
        authStore,
        store,
        getSock: () => mockSock,
        getConnectedAt: () => Date.now() - 5000,
        fetchImpl: mockFetch,
    });

    const nowSec = Math.floor(Date.now() / 1000);
    let seq = 1;
    async function runCmd(text, jid = friendJid) {
        const msg = {
            key: { id: `C_${seq++}`, remoteJid: jid, fromMe: true },
            message: { conversation: text },
            messageTimestamp: nowSec + seq,
        };
        store.storeMessage(jid, msg);
        const before = sent.length;
        await miniBot.onMessage(msg);
        return sent.slice(before);
    }

    // 1. .menu includes banner, readmore, autostatusview, autostatusreact, antiedit, anticall, anticallmsg, play, getpp, setpp, autoread, autovv, APP-STATE-CMD
    const menuOut = await runCmd('.menu');
    assert.equal(menuOut.length, 1);
    const menuPlain = fromSerifBoldItalic(menuOut[0].content.caption || '');
    for (const expected of [
        'APP-STATE-CMD', 'autostatusview', 'autostatusreact', 'antiedit', 'anticall', 'anticallmsg',
        'getpp', 'setpp', 'autoread', 'autovv', 'play', 'archive', 'chatmute', 'pushname', 'star',
    ]) {
        assert.ok(menuPlain.includes(expected), `.menu includes ${expected}`);
    }

    // 2. .autostatusview + .autostatusreact + live status view & react
    const asvOut = await runCmd('.autostatusview on');
    assert.match(fromSerifBoldItalic(asvOut[0].content.text), /Auto Status View turned ON/i);
    const asrEmojiOut = await runCmd('.autostatusreact emoji 🔥');
    assert.match(fromSerifBoldItalic(asrEmojiOut[0].content.text), /React emoji set to:.*🔥/);
    const asrOut = await runCmd('.autostatusreact on');
    assert.match(fromSerifBoldItalic(asrOut[0].content.text), /Status React turned ON/i);

    const beforeStatusSent = sent.length;
    await miniBot.onMessage({
        key: { id: 'ST_LIVE_1', remoteJid: 'status@broadcast', participant: friendJid, fromMe: false },
        message: { conversation: 'Status update!' },
        messageTimestamp: nowSec + 50,
    });
    assert.ok(readCalls.flat().some((k) => k.id === 'ST_LIVE_1'), 'autostatusview read live status');
    const reactCall = sent.slice(beforeStatusSent).find((s) => s.jid === 'status@broadcast' && s.content.react);
    assert.ok(reactCall && reactCall.content.react.text === '🔥', 'autostatusreact reacted with configured emoji');
    assert.deepEqual(reactCall.opts.statusJidList.sort(), [ownerJid, friendJid].sort());

    // 3. .antiedit on + live edit via messages.update
    const aeOut = await runCmd('.antiedit on');
    assert.match(fromSerifBoldItalic(aeOut[0].content.text), /Anti-Edit set to \*ON\*/i);
    await miniBot.onMessage({
        key: { id: 'ORIG_1', remoteJid: friendJid, fromMe: false },
        message: { conversation: 'Original Unedited Text' },
        messageTimestamp: nowSec + 60,
    });
    const beforeEdit = sent.length;
    await miniBot.onMessageUpdate([{
        key: { id: 'ORIG_1', remoteJid: friendJid, fromMe: false },
        update: {
            message: {
                protocolMessage: {
                    type: 14,
                    key: { id: 'ORIG_1', remoteJid: friendJid, fromMe: false },
                    editedMessage: { conversation: 'Changed Edited Text' },
                },
            },
        },
    }]);
    const editMsg = sent.slice(beforeEdit)[0];
    assert.ok(editMsg, 'antiedit sent edit reveal');
    assert.ok(editMsg.content.text.includes('Original Unedited Text'), 'antiedit preserves original text verbatim');
    assert.ok(editMsg.content.text.includes('Changed Edited Text'), 'antiedit preserves edited text verbatim');

    // 4. .anticall block + .anticallmsg set + live incoming call
    const acOut = await runCmd('.anticall block');
    assert.match(fromSerifBoldItalic(acOut[0].content.text), /Block Mode/i);
    const acmPresets = await runCmd('.anticallmsg presets');
    assert.match(fromSerifBoldItalic(acmPresets[0].content.text), /Available Presets/i);
    const acmSet = await runCmd('.anticallmsg set No calls please {user}');
    assert.match(fromSerifBoldItalic(acmSet[0].content.text), /Custom message set/i);
    const beforeCall = sent.length;
    await miniBot.onCall([{ id: 'CALL_1', from: friendJid, status: 'offer' }]);
    assert.equal(rejectedCalls.length, 1);
    assert.equal(rejectedCalls[0].id, 'CALL_1');
    assert.equal(blockedJids.length, 1);
    assert.equal(blockedJids[0].jid, friendJid);
    const callReply = sent.slice(beforeCall)[0];
    assert.ok(callReply && fromSerifBoldItalic(callReply.content.text).includes('No calls please @2348099990002'));

    // 5. .autoread pm + live DM auto-read
    const arOut = await runCmd('.autoread pm');
    const arText = arOut.find((s) => s.content.text);
    assert.ok(arOut.some((s) => s.content.react?.text === '✅'), '.autoread pm reacts ✅');
    assert.match(fromSerifBoldItalic(arText?.content?.text || ''), /Auto-read: pm/i);
    await miniBot.onMessage({
        key: { id: 'DM_IN_1', remoteJid: friendJid, fromMe: false },
        message: { conversation: 'Hello!' },
        messageTimestamp: nowSec + 70,
    });
    assert.ok(readCalls.flat().some((k) => k.id === 'DM_IN_1'), 'autoread pm marked DM read');

    // 6. .autovv private / off
    const avvOut = await runCmd('.autovv private');
    assert.match(fromSerifBoldItalic(avvOut[0].content.text), /Auto view-once is \*ON\*/i);
    assert.equal(botSettings.autoVv, true);
    assert.equal(botSettings.autoVvMode, 'private');

    // 7. .getpp + .setpp
    const ppOut = await runCmd('.getpp 2348099990002');
    assert.ok(ppOut[0] && Buffer.isBuffer(ppOut[0].content.image), '.getpp fetched and sent image buffer');
    const setppNoReply = await runCmd('.setpp');
    assert.match(fromSerifBoldItalic(setppNoReply[0].content.text), /Please reply to an image or sticker/i);

    // 8. .play (search -> ApiSupreme -> audio + document)
    const playOut = await runCmd('.play test track');
    assert.ok(playOut.some((s) => Buffer.isBuffer(s.content.audio)), '.play sent playable audio');
    assert.ok(playOut.some((s) => Buffer.isBuffer(s.content.document) && s.content.fileName === 'Test Track.mp3'), '.play sent MP3 document copy');

    // 9. All 14 App-State commands
    chatModifies.length = 0;
    assert.match(fromSerifBoldItalic((await runCmd('.archive'))[0].content.text), /Chat archived/i);
    assert.match(fromSerifBoldItalic((await runCmd('.unarchive'))[0].content.text), /Chat unarchived/i);
    assert.match(fromSerifBoldItalic((await runCmd('.chatmute 8h'))[0].content.text), /muted for 8 hours/i);
    assert.match(fromSerifBoldItalic((await runCmd('.chatunmute'))[0].content.text), /Chat unmuted/i);
    assert.match(fromSerifBoldItalic((await runCmd('.clearchat'))[0].content.text), /deletechat/i);
    const delOut = await runCmd('.deletechat');
    assert.equal(delOut.length, 0, '.deletechat stays silent on success so WhatsApp does not recreate the chat');
    assert.match(fromSerifBoldItalic((await runCmd('.label 2'))[0].content.text), /Label 2 added/i);
    assert.match(fromSerifBoldItalic((await runCmd('.unlabel 2'))[0].content.text), /Label 2 removed/i);
    assert.match(fromSerifBoldItalic((await runCmd('.markunread'))[0].content.text), /marked unread/i);
    assert.match(fromSerifBoldItalic((await runCmd('.pin'))[0].content.text), /Chat pinned/i);
    assert.match(fromSerifBoldItalic((await runCmd('.unpin'))[0].content.text), /Chat unpinned/i);
    assert.match(fromSerifBoldItalic((await runCmd('.pushname June Web'))[0].content.text), /Push name set: June Web/i);
    assert.match(fromSerifBoldItalic((await runCmd('.star 1'))[0].content.text), /1 message starred/i);
    assert.match(fromSerifBoldItalic((await runCmd('.unstar 1'))[0].content.text), /1 message unstarred/i);

    assert.equal(chatModifies.length, 14, 'all 14 app-state commands dispatched guarded chatModify patches');
    assert.ok(Array.isArray(chatModifies[0].patch.lastMessages) && chatModifies[0].patch.lastMessages.length > 0, 'archive carries valid lastMessages');
    assert.equal('lastMessages' in chatModifies[9].patch, false, 'pin omits forbidden lastMessages');

    // 10. .autotyping, .autorecording, .autorecordtype + live presence hook
    assert.match(fromSerifBoldItalic((await runCmd('.autotyping pm'))[0].content.text), /Auto Typing.*PM only/i);
    await miniBot.onMessage({
        key: { id: 'PRES_1', remoteJid: friendJid, fromMe: false },
        message: { conversation: 'Hey' },
        messageTimestamp: nowSec + 80,
    });
    assert.ok(presenceUpdates.some((p) => p.state === 'composing' && p.jid === friendJid), 'autotyping sent composing presence');

    assert.match(fromSerifBoldItalic((await runCmd('.autorecording all'))[0].content.text), /Auto Recording.*PM \+ Groups/i);
    await miniBot.onMessage({
        key: { id: 'PRES_2', remoteJid: friendJid, fromMe: false },
        message: { conversation: 'Yo' },
        messageTimestamp: nowSec + 81,
    });
    assert.ok(presenceUpdates.some((p) => p.state === 'recording' && p.jid === friendJid), 'autorecording sent recording presence');

    assert.match(fromSerifBoldItalic((await runCmd('.autorecordtype pm'))[0].content.text), /Auto Record\+Type.*PM only/i);
    assert.match(fromSerifBoldItalic((await runCmd('.autorecordtype off'))[0].content.text), /disabled everywhere/i);

    // 11. .about (set with duration, readback, clear)
    assert.match(fromSerifBoldItalic((await runCmd('.about Busy coding 8h'))[0].content.text), /About updated.*Busy coding.*8 hour/is);
    assert.equal(statusUpdates[statusUpdates.length - 1], 'Busy coding');
    assert.match(fromSerifBoldItalic((await runCmd('.about'))[0].content.text), /Busy coding/);
    assert.match(fromSerifBoldItalic((await runCmd('.about clear'))[0].content.text), /About cleared/i);
    assert.equal(statusUpdates[statusUpdates.length - 1], '');
});

test('32. June Web live edited messages (messages.update editedMessage & protocolMessage MESSAGE_EDIT + secretEncType=2 + sidebar preview + SQLite persistence)', async () => {
    const { secretEditOf } = require('../src/webchat/webChatText');
    // Numeric SecretEncType.MESSAGE_EDIT = 2 must be detected cleanly
    assert.ok(secretEditOf({ secretEncryptedMessage: { secretEncType: 2, targetMessageKey: { id: 'X' } } }), 'numeric secretEncType=2 recognized');
    assert.ok(secretEditOf({ secretEncryptedMessage: { secretEncType: 'MESSAGE_EDIT', targetMessageKey: { id: 'X' } } }), 'string secretEncType recognized');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-edit-'));
    const mockFactory = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        dataDir,
        nodeId: 'Node-EDIT',
        socketFactory: mockFactory.factory,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const phone = '2348099990032';
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'edit-test-password' },
        });
        assert.equal(pairRes.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing
        const sock = mockFactory.sockets.get(phone);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 80));

        const hopeJid = '2348011112222@s.whatsapp.net';
        const nowSec = Math.floor(Date.now() / 1000);

        // 1. Hope sends "Shame"
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'HOPE_MSG_1', remoteJid: hopeJid, fromMe: false },
                message: { conversation: 'Shame' },
                messageTimestamp: nowSec,
                pushName: 'Hope',
            }],
        });
        await new Promise((r) => setTimeout(r, 60));

        const resBefore = await reqJson(base, `/api/messages?jid=${encodeURIComponent(hopeJid)}`, { cookie });
        const orig = (resBefore.json.messages || []).find((m) => m.id === 'HOPE_MSG_1');
        assert.equal(orig.text, 'Shame');
        assert.equal(orig.edited, false);

        // 2. Hope edits "Shame" -> "Sharp" (exact payload JuneX-baileys process-message.ts emits on messages.update!)
        sock.ev.emit('messages.update', [{
            key: { id: 'HOPE_MSG_1', remoteJid: hopeJid, fromMe: false },
            update: {
                message: { editedMessage: { message: { conversation: 'Sharp' } } },
                messageTimestamp: nowSec + 5,
            },
        }]);
        await new Promise((r) => setTimeout(r, 60));

        const resAfter = await reqJson(base, `/api/messages?jid=${encodeURIComponent(hopeJid)}`, { cookie });
        const edited = (resAfter.json.messages || []).find((m) => m.id === 'HOPE_MSG_1');
        assert.equal(edited.text, 'Sharp', 'June Web shows the new edited text');
        assert.equal(edited.edited, true, 'June Web marks the message as Edited');

        const chatsRes = await reqJson(base, '/api/chats', { cookie });
        const hopeChat = (chatsRes.json.chats || []).find((c) => c.jid === hopeJid);
        assert.equal(hopeChat.preview, 'Sharp', 'Sidebar chat preview updates to the edited text');

        // 3. Second edit via protocolMessage type=14 on messages.update -> "Sharpest"
        sock.ev.emit('messages.update', [{
            key: { id: 'HOPE_MSG_1', remoteJid: hopeJid, fromMe: false },
            update: {
                message: {
                    protocolMessage: {
                        type: 14,
                        key: { id: 'HOPE_MSG_1', remoteJid: hopeJid, fromMe: false },
                        editedMessage: { extendedTextMessage: { text: 'Sharpest' } },
                    },
                },
            },
        }]);
        await new Promise((r) => setTimeout(r, 60));

        const resAfter2 = await reqJson(base, `/api/messages?jid=${encodeURIComponent(hopeJid)}`, { cookie });
        const edited2 = (resAfter2.json.messages || []).find((m) => m.id === 'HOPE_MSG_1');
        assert.equal(edited2.text, 'Sharpest', 'Subsequent edit replaces previous edit text');
        assert.equal(edited2.edited, true);
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('33. June Web instant persistent avatars (SQLite persistence across restart, archived pre-warming, preview size, ETag/304, inFlight dedup, negative cache, live CB:notification type:picture)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-avatars-'));
    const origFetch = global.fetch;

    const activeJid = '2348011113333@s.whatsapp.net';
    const archivedJid = '2348022224444@s.whatsapp.net';
    const dedupJid = '2348033335555@s.whatsapp.net';
    const missingJid = '2348044446666@s.whatsapp.net';

    let activeVersion = 1;
    const ppCalls = []; // { jid, type }
    const avatarBytes = {
        activeV1: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0x11]),
        activeV2: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x09, 0x08, 0x07, 0x22]),
        archived: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x04, 0x05, 0x06, 0x33]),
        dedup: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x0a, 0x0b, 0x0c, 0x44]),
    };

    global.fetch = async (url, opts) => {
        const u = String(url);
        if (u.startsWith('https://pps.whatsapp.test/')) {
            await new Promise((r) => setTimeout(r, 25));
            let buf = null;
            if (u.includes('active-v1')) buf = avatarBytes.activeV1;
            else if (u.includes('active-v2')) buf = avatarBytes.activeV2;
            else if (u.includes('archived')) buf = avatarBytes.archived;
            else if (u.includes('dedup')) buf = avatarBytes.dedup;
            if (!buf) return new Response('not found', { status: 404 });
            return new Response(buf, { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        return origFetch(url, opts);
    };

    let srv1 = null;
    let srv2 = null;
    try {
        const mockFactory1 = createMockSocketFactory();
        srv1 = await startServer({
            port: 0,
            dataDir,
            nodeId: 'Node-AV1',
            socketFactory: mockFactory1.factory,
        });
        const base1 = `http://127.0.0.1:${srv1.port}`;
        const phone = '2348099990033';
        const pairRes = await reqJson(base1, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'avatar-test-password' },
        });
        assert.equal(pairRes.status, 200);
        let cookie1 = ''; // claimed after WhatsApp confirms pairing
        const sock1 = mockFactory1.sockets.get(phone);
        sock1.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock1.profilePictureUrl = async (jid, type) => {
            ppCalls.push({ jid, type });
            await new Promise((r) => setTimeout(r, 20));
            if (jid === activeJid) return `https://pps.whatsapp.test/active-v${activeVersion}.jpg`;
            if (jid === archivedJid) return 'https://pps.whatsapp.test/archived.jpg';
            if (jid === dedupJid) return 'https://pps.whatsapp.test/dedup.jpg';
            if (jid === missingJid) {
                const err = new Error('item-not-found');
                err.output = { statusCode: 404 };
                throw err;
            }
            const err = new Error('item-not-found');
            err.output = { statusCode: 404 };
            throw err;
        };
        sock1.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base1, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } }); cookie1 = claim.cookie; }
        await new Promise((r) => setTimeout(r, 60));

        // Seed an active chat + an ARCHIVED chat via chats.upsert
        const nowSec = Math.floor(Date.now() / 1000);
        sock1.ev.emit('chats.upsert', [
            { id: activeJid, name: 'Active Friend', conversationTimestamp: nowSec, archived: false },
            { id: archivedJid, name: 'Archived Friend', conversationTimestamp: nowSec - 300, archived: true },
        ]);
        await new Promise((r) => setTimeout(r, 60));

        // 1. Background pre-warmer warms BOTH active AND archived chats into SQLite using fast 'preview'
        const sess1 = srv1.sessionManager.getSession(phone);
        const warmRes = await sess1.webChatHandle.prewarmAvatars({ concurrency: 2, delayMs: 0 });
        assert.ok(warmRes.warmed >= 2, 'prewarmAvatars warmed active + archived chats');
        assert.ok(
            ppCalls.some((c) => c.jid === activeJid && c.type === 'preview'),
            'active chat fetched with fast preview size'
        );
        assert.ok(
            ppCalls.some((c) => c.jid === archivedJid && c.type === 'preview'),
            'archived chat fetched with fast preview size'
        );

        const callsAfterPrewarm = ppCalls.length;

        // 2. GET /api/avatar for archived chat hits cache immediately (0 new WA IQs), returns ETag + SWR Cache-Control
        const archResp = await origFetch(`${base1}/api/avatar?jid=${encodeURIComponent(archivedJid)}`, {
            headers: { Cookie: cookie1 },
        });
        assert.equal(archResp.status, 200);
        assert.equal(ppCalls.length, callsAfterPrewarm, 'archived avatar served with ZERO WhatsApp IQs after prewarm');
        const archEtag = archResp.headers.get('etag');
        assert.ok(archEtag && archEtag.startsWith('W/"'), 'ETag header returned');
        assert.match(archResp.headers.get('cache-control') || '', /stale-while-revalidate=604800/);
        const archBody = Buffer.from(await archResp.arrayBuffer());
        assert.deepEqual(archBody, avatarBytes.archived);

        // 3. Conditional If-None-Match returns 304 Not Modified (0 bytes)
        const notMod = await origFetch(`${base1}/api/avatar?jid=${encodeURIComponent(archivedJid)}`, {
            headers: { Cookie: cookie1, 'If-None-Match': archEtag },
        });
        assert.equal(notMod.status, 304, 'If-None-Match returns 304 Not Modified');

        // 4. inFlight deduplication: 5 concurrent cold requests for dedupJid -> ONLY ONE WA IQ!
        const beforeDedup = ppCalls.filter((c) => c.jid === dedupJid).length;
        const concurrent = await Promise.all(
            Array.from({ length: 5 }, () =>
                origFetch(`${base1}/api/avatar?jid=${encodeURIComponent(dedupJid)}`, {
                    headers: { Cookie: cookie1 },
                })
            )
        );
        for (const r of concurrent) assert.equal(r.status, 200);
        const afterDedup = ppCalls.filter((c) => c.jid === dedupJid).length;
        assert.equal(afterDedup - beforeDedup, 1, '5 concurrent avatar requests deduplicated into 1 WA IQ');

        // 5. Negative caching: 404 item-not-found cached so repeat calls trigger 0 additional WA IQs
        const miss1 = await origFetch(`${base1}/api/avatar?jid=${encodeURIComponent(missingJid)}`, {
            headers: { Cookie: cookie1 },
        });
        assert.equal(miss1.status, 404);
        const missCallsAfter1 = ppCalls.filter((c) => c.jid === missingJid).length;
        assert.equal(missCallsAfter1, 1);
        const miss2 = await origFetch(`${base1}/api/avatar?jid=${encodeURIComponent(missingJid)}`, {
            headers: { Cookie: cookie1 },
        });
        assert.equal(miss2.status, 404);
        assert.equal(
            ppCalls.filter((c) => c.jid === missingJid).length,
            1,
            'negative-cached missing avatar triggers 0 repeat WA IQs'
        );

        // 6. Real-time WhatsApp CB:notification type:picture <set> updates SQLite & ETag immediately!
        activeVersion = 2;
        sock1.ws.emit('CB:notification,type:picture', {
            tag: 'notification',
            attrs: { type: 'picture', from: activeJid },
            content: [{ tag: 'set', attrs: { jid: activeJid, id: '999' } }],
        });
        await new Promise((r) => setTimeout(r, 120));
        const activeUpdated = await origFetch(`${base1}/api/avatar?jid=${encodeURIComponent(activeJid)}`, {
            headers: { Cookie: cookie1 },
        });
        assert.equal(activeUpdated.status, 200);
        assert.deepEqual(Buffer.from(await activeUpdated.arrayBuffer()), avatarBytes.activeV2, 'CB:notification type:picture <set> refreshed avatar live');

        // 7. Real-time CB:notification type:picture <delete> marks avatar removed immediately!
        sock1.ws.emit('CB:notification,type:picture', {
            tag: 'notification',
            attrs: { type: 'picture', from: dedupJid },
            content: [{ tag: 'delete', attrs: { jid: dedupJid } }],
        });
        await new Promise((r) => setTimeout(r, 40));
        const deletedRes = await origFetch(`${base1}/api/avatar?jid=${encodeURIComponent(dedupJid)}`, {
            headers: { Cookie: cookie1 },
        });
        assert.equal(deletedRes.status, 404, 'CB:notification type:picture <delete> immediately removed avatar');

        // 8. RESTART SERVER on same dataDir (empty RAM, socket NOT connected):
        //    archived + active avatars MUST still load instantaneously from SQLite!
        await srv1.stop();
        srv1 = null;

        const mockFactory2 = createMockSocketFactory();
        srv2 = await startServer({
            port: 0,
            dataDir,
            nodeId: 'Node-AV2',
            socketFactory: mockFactory2.factory,
        });
        const base2 = `http://127.0.0.1:${srv2.port}`;
        // Login to existing persisted session (socket remains disconnected / no profilePictureUrl!)
        const loginRes = await reqJson(base2, '/api/hub/login', {
            method: 'POST',
            body: { phone, password: 'avatar-test-password' },
        });
        assert.equal(loginRes.status, 200);
        const cookie2 = loginRes.cookie;
        const sock2 = mockFactory2.sockets.get(phone);
        if (sock2) {
            sock2.profilePictureUrl = async () => {
                throw new Error('must not call WhatsApp when cached in SQLite');
            };
        }

        const persistedArch = await origFetch(`${base2}/api/avatar?jid=${encodeURIComponent(archivedJid)}`, {
            headers: { Cookie: cookie2 },
        });
        assert.equal(persistedArch.status, 200, 'archived avatar survives restart via SQLite');
        assert.deepEqual(Buffer.from(await persistedArch.arrayBuffer()), avatarBytes.archived);
        assert.equal(persistedArch.headers.get('etag'), archEtag, 'ETag persists across restart');

        const persistedActive = await origFetch(`${base2}/api/avatar?jid=${encodeURIComponent(activeJid)}`, {
            headers: { Cookie: cookie2 },
        });
        assert.equal(persistedActive.status, 200, 'updated active avatar survives restart via SQLite');
        assert.deepEqual(Buffer.from(await persistedActive.arrayBuffer()), avatarBytes.activeV2);
    } finally {
        global.fetch = origFetch;
        if (srv1) await srv1.stop().catch(() => {});
        if (srv2) await srv2.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('34. Security headers, auto-dismiss read notifications, live edited-text notification updates & Anti-Delete @mention (zero @lid)', async () => {
    const crypto = require('crypto');
    const http = require('http');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-notif-ad-'));
    const mockFactory = createMockSocketFactory();
    const pushPackets = [];

    // Capture & decrypt RFC 8291 aes128gcm Web Push payloads end-to-end!
    const clientEcdh = crypto.createECDH('prime256v1');
    clientEcdh.generateKeys();
    const clientPub = clientEcdh.getPublicKey();
    const authSecret = crypto.randomBytes(16);

    function decryptAes128GcmPush(buf) {
        const salt = buf.subarray(0, 16);
        const idLen = buf[20];
        const serverPub = buf.subarray(21, 21 + idLen);
        const ciphertextAndTag = buf.subarray(21 + idLen);
        const shared = clientEcdh.computeSecret(serverPub);
        const prkKey = crypto.hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), clientPub, serverPub]), 32);
        const cek = crypto.hkdfSync('sha256', Buffer.from(prkKey), salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
        const nonce = crypto.hkdfSync('sha256', Buffer.from(prkKey), salt, Buffer.from('Content-Encoding: nonce\0'), 12);
        const ct = ciphertextAndTag.subarray(0, ciphertextAndTag.length - 16);
        const tag = ciphertextAndTag.subarray(ciphertextAndTag.length - 16);
        const dec = crypto.createDecipheriv('aes-128-gcm', Buffer.from(cek), Buffer.from(nonce));
        dec.setAuthTag(tag);
        const plain = Buffer.concat([dec.update(ct), dec.final()]);
        let end = plain.length - 1;
        while (end >= 0 && plain[end] === 0) end--;
        assert.equal(plain[end], 0x02, 'RFC 8291 final record delimiter 0x02');
        return JSON.parse(plain.subarray(0, end).toString('utf8'));
    }

    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
        const u = String(url);
        if (u === 'https://fcm.googleapis.com/fcm/send/test-sub-34') {
            const bodyBuf = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body);
            pushPackets.push({ url: u, headers: opts.headers, payload: decryptAes128GcmPush(bodyBuf) });
            return { status: 201, ok: true };
        }
        return origFetch(url, opts);
    };

    const srv = await startServer({
        port: 0,
        dataDir,
        nodeId: 'Node-N34',
        socketFactory: mockFactory.factory,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    let sseReq = null;
    try {
        // 1. Verify standard HTTP security headers
        const loginPage = await fetch(`${base}/login`);
        assert.equal(loginPage.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(loginPage.headers.get('x-frame-options'), 'DENY');
        assert.equal(loginPage.headers.get('referrer-policy'), 'no-referrer');

        const phone = '2348099990034';
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'notif-test-password' },
        });
        assert.equal(pairRes.status, 200);
        let cookie = ''; // claimed after WhatsApp confirms pairing
        const sock = mockFactory.sockets.get(phone);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.ev.emit('connection.update', { connection: 'open' });
        { const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } }); cookie = claim.cookie; }
        await new Promise((r) => setTimeout(r, 80));

        // Register a Web Push subscription on this session (simulates closed/backgrounded Android Chrome)
        const subRes = await reqJson(base, '/api/push/subscribe', {
            method: 'POST',
            cookie,
            body: {
                subscription: {
                    endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-34',
                    keys: {
                        p256dh: clientPub.toString('base64url'),
                        auth: authSecret.toString('base64url'),
                    },
                },
            },
        });
        assert.equal(subRes.status, 200);

        // Also open a backgrounded (visible=0) SSE stream so we assert BOTH SSE events AND Web Push!
        const sseEvents = [];
        await new Promise((resolve) => {
            sseReq = http.get(`${base}/api/events?visible=0`, { headers: { Cookie: cookie } }, (res) => {
                let buf = '';
                res.on('data', (chunk) => {
                    buf += chunk.toString('utf8');
                    let idx;
                    while ((idx = buf.indexOf('\n\n')) !== -1) {
                        const frame = buf.slice(0, idx);
                        buf = buf.slice(idx + 2);
                        const evM = frame.match(/^event:\s*(.+)$/m);
                        const dM = frame.match(/^data:\s*(.+)$/m);
                        if (evM && dM) {
                            try { sseEvents.push({ event: evM[1].trim(), data: JSON.parse(dM[1]) }); } catch (_) {}
                        }
                    }
                });
                resolve();
            });
        });
        await new Promise((r) => setTimeout(r, 40));

        const israelPn = '2348011119999@s.whatsapp.net';
        const israelLid = '60559777079532@lid';
        const nowSec = Math.floor(Date.now() / 1000);

        // 2. Israel sends "Test oo1" -> initial notification pushed with tag june-msg-<pn>
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'ISR_MSG_1', remoteJid: israelPn, fromMe: false },
                message: { conversation: 'Test oo1' },
                messageTimestamp: nowSec,
                pushName: 'Israel',
            }],
        });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(pushPackets.length, 1, 'initial incoming message dispatched Web Push');
        assert.equal(pushPackets[0].payload.body, 'Test oo1');
        assert.equal(pushPackets[0].payload.tag, `june-msg-${israelPn}`);
        assert.equal(pushPackets[0].payload.isEdit, false);

        // 3. Israel edits "Test oo1" -> "Test 1" while still unread -> silent in-place edit push + SSE notify!
        sock.ev.emit('messages.update', [{
            key: { id: 'ISR_MSG_1', remoteJid: israelPn, fromMe: false },
            update: {
                message: { editedMessage: { message: { conversation: 'Test 1' } } },
                messageTimestamp: nowSec + 4,
            },
        }]);
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(pushPackets.length, 2, 'unread incoming edit dispatched in-place Web Push update');
        assert.equal(pushPackets[1].payload.body, 'Test 1');
        assert.equal(pushPackets[1].payload.tag, `june-msg-${israelPn}`);
        assert.equal(pushPackets[1].payload.isEdit, true);
        assert.equal(pushPackets[1].payload.silent, true);
        assert.ok(
            sseEvents.some((e) => e.event === 'message' && e.data?.notify?.isEdit === true && e.data?.notify?.preview === 'Test 1'),
            'SSE emits isEdit notification update for backgrounded tab'
        );

        // 4. User reads Israel's message on primary phone (read-self) -> auto-dismiss push + SSE read event!
        sock.ev.emit('messages.update', [{
            key: { id: 'ISR_MSG_1', remoteJid: israelPn, fromMe: false },
            update: { status: 4, messageTimestamp: nowSec + 10 },
        }]);
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(pushPackets.length, 3, 'reading on primary phone dispatched dismiss Web Push');
        assert.equal(pushPackets[2].payload.action, 'dismiss');
        assert.equal(pushPackets[2].payload.tag, `june-msg-${israelPn}`);
        assert.equal(pushPackets[2].payload.data?.jid, israelPn);
        assert.ok(
            sseEvents.some((e) => e.event === 'chats' && e.data?.action === 'read' && e.data?.jid === israelPn),
            'SSE emits chats read action to dismiss tab notifications'
        );

        // 5. Editing AFTER the chat has already been read must NOT fire another notification!
        sock.ev.emit('messages.update', [{
            key: { id: 'ISR_MSG_1', remoteJid: israelPn, fromMe: false },
            update: {
                message: { editedMessage: { message: { conversation: 'Test 1 edited after read' } } },
                messageTimestamp: nowSec + 15,
            },
        }]);
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(pushPackets.length, 3, 'edit on already-read chat does not send stray push');

        // 6. Anti-Delete with LID sender: resolves LID -> PN & uses clickable @mention (NEVER renders @lid!)
        // Enable .antidelete chat (in-chat recovery) first
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'CMD_AD_CHAT', remoteJid: `${phone}@s.whatsapp.net`, fromMe: true },
                message: { conversation: '.antidelete chat' },
                messageTimestamp: nowSec + 20,
            }],
        });
        await new Promise((r) => setTimeout(r, 60));

        // Israel sends from @lid with remoteJidAlt = real PN, then deletes it
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'LID_DEL_1', remoteJid: israelLid, remoteJidAlt: israelPn, fromMe: false },
                message: { conversation: 'Test101' },
                messageTimestamp: nowSec + 22,
                pushName: 'Israel',
            }],
        });
        await new Promise((r) => setTimeout(r, 40));
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'LID_REV_1', remoteJid: israelLid, remoteJidAlt: israelPn, fromMe: false },
                message: { protocolMessage: { type: 0, key: { id: 'LID_DEL_1', remoteJid: israelLid, fromMe: false } } },
                messageTimestamp: nowSec + 24,
            }],
        });
        await new Promise((r) => setTimeout(r, 80));

        const adRecovered = sock.sent.find((s) => String(s.content?.text || '').includes('Test101'));
        assert.ok(adRecovered, 'anti-delete recovered deleted LID message');
        assert.ok(!String(adRecovered.content.text).includes('@lid'), 'anti-delete NEVER renders raw @lid');
        assert.ok(String(adRecovered.content.text).includes('@2348011119999'), 'anti-delete renders clickable @mention with resolved PN');
        assert.deepEqual(adRecovered.content.mentions, [israelPn], 'anti-delete passes resolved PN in mentions array');

        // Also test fallback when ONLY @lid exists (no PN mapping at all) in private mode:
        // still uses clickable @mention with the exact @lid in mentions[] and NEVER prints "@lid" in text!
        const lidOnly = '99887766554433@lid';
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'CMD_AD_PRIV', remoteJid: `${phone}@s.whatsapp.net`, fromMe: true },
                message: { conversation: '.antidelete private' },
                messageTimestamp: nowSec + 30,
            }],
        });
        await new Promise((r) => setTimeout(r, 60));
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'LID_ONLY_1', remoteJid: lidOnly, fromMe: false },
                message: { conversation: 'SecretLidOnly' },
                messageTimestamp: nowSec + 32,
            }],
        });
        await new Promise((r) => setTimeout(r, 40));
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'LID_ONLY_REV', remoteJid: lidOnly, fromMe: false },
                message: { protocolMessage: { type: 0, key: { id: 'LID_ONLY_1', remoteJid: lidOnly, fromMe: false } } },
                messageTimestamp: nowSec + 34,
            }],
        });
        await new Promise((r) => setTimeout(r, 80));
        const adLidOnly = sock.sent.find((s) => String(s.content?.text || '').includes('SecretLidOnly'));
        assert.ok(adLidOnly, 'anti-delete recovered LID-only message to Saved Messages');
        assert.ok(!String(adLidOnly.content.text).includes('@lid'), 'LID-only anti-delete NEVER prints raw @lid');
        assert.ok(String(adLidOnly.content.text).includes('@99887766554433'), 'LID-only anti-delete uses @mention token');
        assert.deepEqual(adLidOnly.content.mentions, [lidOnly], 'LID-only anti-delete passes exact @lid in mentions[]');

        // 7. Anti-Delete MEDIA recovery (deleted photo + deleted voice note actually re-sent as real media, NOT "🖼️ Photo"!)
        const fakePhotoBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb, 0xcc, 0xdd]);
        const fakeVoiceBuf = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x01, 0x02, 0x03, 0x04]);
        sock.downloadMediaMessage = async (m) => {
            if (m?.message?.imageMessage) return fakePhotoBuf;
            if (m?.message?.audioMessage) return fakeVoiceBuf;
            return null;
        };
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'CMD_AD_CHAT_2', remoteJid: `${phone}@s.whatsapp.net`, fromMe: true },
                message: { conversation: '.antidelete chat' },
                messageTimestamp: nowSec + 36,
            }],
        });
        await new Promise((r) => setTimeout(r, 50));

        // Israel sends a photo (no caption) and deletes it
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'IMG_DEL_1', remoteJid: israelLid, remoteJidAlt: israelPn, fromMe: false },
                message: { imageMessage: { mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/test.enc' } },
                messageTimestamp: nowSec + 38,
                pushName: 'Israel',
            }],
        });
        await new Promise((r) => setTimeout(r, 40));
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'IMG_REV_1', remoteJid: israelLid, remoteJidAlt: israelPn, fromMe: false },
                message: { protocolMessage: { type: 0, key: { id: 'IMG_DEL_1', remoteJid: israelLid, fromMe: false } } },
                messageTimestamp: nowSec + 40,
            }],
        });
        await new Promise((r) => setTimeout(r, 80));

        const adImg = sock.sent.find((s) => Buffer.isBuffer(s.content?.image));
        assert.ok(adImg, 'anti-delete re-sent actual deleted photo buffer instead of text placeholder');
        assert.deepEqual(adImg.content.image, fakePhotoBuf);
        assert.ok(String(adImg.content.caption || '').includes('@2348011119999'), 'recovered photo caption includes clickable @mention');
        assert.ok(!String(adImg.content.caption || '').includes('🖼️ Photo'), 'recovered photo caption does not include placeholder text');
        assert.deepEqual(adImg.content.mentions, [israelPn]);

        // Israel sends a voice note (PTT) and deletes it via messages.update stubType=1
        sock.ev.emit('messages.upsert', {
            messages: [{
                key: { id: 'PTT_DEL_1', remoteJid: israelLid, remoteJidAlt: israelPn, fromMe: false },
                message: { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus', url: 'https://mmg.whatsapp.net/ptt.enc' } },
                messageTimestamp: nowSec + 42,
                pushName: 'Israel',
            }],
        });
        await new Promise((r) => setTimeout(r, 40));
        sock.ev.emit('messages.update', [{
            key: { id: 'PTT_DEL_1', remoteJid: israelLid, remoteJidAlt: israelPn, fromMe: false },
            update: { message: null, messageStubType: 1 },
        }]);
        await new Promise((r) => setTimeout(r, 80));

        const adPtt = sock.sent.find((s) => Buffer.isBuffer(s.content?.audio));
        assert.ok(adPtt, 'anti-delete re-sent actual deleted voice note buffer');
        assert.deepEqual(adPtt.content.audio, fakeVoiceBuf);
        assert.equal(adPtt.content.ptt, true);
    } finally {
        global.fetch = origFetch;
        try { sseReq?.destroy(); } catch (_) {}
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('35. Channel avatar sanitization/fallback/no-store 404, non-blocking channel feed render & crisp channel action buttons', async () => {
    const { proto: waProto } = require('@whiskeysockets/baileys');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-35-'));
    const mock = createMockSocketFactory();
    const phone = '2348088899935';
    const dualPicChan = '120363410755199140@newsletter';
    const expiredPicChan = '120363413231189335@newsletter';
    const missingPicChan = '120363430738394030@newsletter';
    const slowCounterChan = '120363404082008434@newsletter';

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    const cleanFullUrl = 'https://pps.whatsapp.net/m1/v/t24/AQPsZEMBQ79JfDNnu8Bs5H1D?stp=dst-jpg_tt6&ccb=10-5&oh=01_Q5Aa6QFRCgitbu3yR5BH&oe=6B394FD8&_nc_sid=5e03e0&_nc_cat=109';
    const corruptedDualUrl = `${cleanFullUrl}/m1/v/t24/AQPsZEMBQ79JfDNnu8Bs5H1D?stp=dst-jpg_s192x192_tt6&ccb=10-5&oh=01_`;
    const expiredSignedUrl = 'https://pps.whatsapp.net/m1/v/t24/AQExpiredSig1234567890?stp=dst-jpg_tt6&ccb=10-5&oh=01_ExpiredSig9999999999&oe=60000000&_nc_sid=5e03e0&_nc_cat=106';
    const freshSignedUrl = 'https://pps.whatsapp.net/m1/v/t24/AQFreshSig123456789012?stp=dst-jpg_tt6&ccb=10-5&oh=01_FreshSig111111111111&oe=6B395100&_nc_sid=5e03e0&_nc_cat=106';

    const origFetch = global.fetch;
    const fetchedAvatarUrls = [];
    global.fetch = async (url, opts) => {
        const s = String(url);
        if (s.startsWith('https://pps.whatsapp.net/')) {
            fetchedAvatarUrls.push(s);
            if (s === cleanFullUrl || s === freshSignedUrl) {
                return {
                    ok: true,
                    status: 200,
                    headers: { get: (h) => (String(h).toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
                    arrayBuffer: async () => fakeJpeg,
                };
            }
            return {
                ok: false,
                status: 403,
                headers: { get: () => 'text/plain' },
                arrayBuffer: async () => Buffer.from('URL signature expired'),
            };
        }
        return origFetch(url, opts);
    };

    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        nodeId: 'Node-N35',
        socketFactory: mock.factory,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'chan-test-password' },
        });
        assert.equal(pairRes.status, 200);
        const sock = mock.sockets.get(phone);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.ev.emit('connection.update', { connection: 'open' });
        const claim = await reqJson(base, `/api/hub/pair/${phone}`, {
            headers: { 'x-pair-token': pairRes.json.pairToken },
        });
        const cookie = claim.cookie;
        await new Promise((r) => setTimeout(r, 60));

        let expiredMetaCalls = 0;
        sock.newsletterMetadata = async (_type, jid) => {
            const target = jid || _type;
            if (target === dualPicChan) {
                return {
                    id: dualPicChan,
                    name: 'VELVORA',
                    subscribers: 1163,
                    role: 'SUBSCRIBER',
                    picture: { url: corruptedDualUrl },
                };
            }
            if (target === expiredPicChan) {
                expiredMetaCalls++;
                return {
                    id: expiredPicChan,
                    name: 'FEI LAB',
                    subscribers: 1692,
                    role: 'SUBSCRIBER',
                    // 1st call returns expired URL (403); forced refresh returns fresh signed URL (200)!
                    picture: { url: expiredMetaCalls === 1 ? expiredSignedUrl : freshSignedUrl },
                };
            }
            if (target === missingPicChan) {
                return { id: missingPicChan, name: 'Test 400', subscribers: 1, role: 'OWNER' };
            }
            if (target === slowCounterChan) {
                return { id: slowCounterChan, name: 'Slow Counters', subscribers: 500, role: 'SUBSCRIBER' };
            }
            return null;
        };
        sock.profilePictureUrl = async () => {
            const err = new Error('item-not-found');
            err.data = 404;
            throw err;
        };

        // 1. Corrupted back-to-back binary picture URL heals automatically & serves JPEG 200!
        const avDualResp = await origFetch(`${base}/api/avatar?jid=${encodeURIComponent(dualPicChan)}`, { headers: { Cookie: cookie } });
        assert.equal(avDualResp.status, 200, 'corrupted back-to-back channel picture URL is sanitized and served as 200');
        assert.ok(String(avDualResp.headers.get('content-type') || '').includes('image/jpeg'));
        assert.deepEqual(Buffer.from(await avDualResp.arrayBuffer()), fakeJpeg);
        assert.ok(fetchedAvatarUrls.includes(cleanFullUrl), 'fetched clean sanitized single URL');
        assert.ok(!fetchedAvatarUrls.includes(corruptedDualUrl), 'never fetched concatenated Franken-URL');

        // 2. Expired signed picture URL (403) automatically triggers forced metadata refresh & succeeds!
        const avExpResp = await origFetch(`${base}/api/avatar?jid=${encodeURIComponent(expiredPicChan)}`, { headers: { Cookie: cookie } });
        assert.equal(avExpResp.status, 200, 'expired 403 channel avatar refreshes metadata and succeeds');
        assert.ok(expiredMetaCalls >= 2, 'forced a fresh newsletterMetadata lookup after 403');
        assert.deepEqual(Buffer.from(await avExpResp.arrayBuffer()), fakeJpeg);

        // 3. Channel without picture returns 404 with Cache-Control: private, no-store (never max-age=3600!)
        const avMissResp = await origFetch(`${base}/api/avatar?jid=${encodeURIComponent(missingPicChan)}`, { headers: { Cookie: cookie } });
        assert.equal(avMissResp.status, 404);
        assert.equal(avMissResp.headers.get('cache-control'), 'private, no-store', 'channel 404 is never cached for 1 hour');

        // 4. Non-blocking channel feed: Step 1 returns posts fast, Step 2 stalls 2.5s -> GET /api/messages still returns posts fast!
        const nowSec = Math.floor(Date.now() / 1000);
        const fastPostPt = waProto.Message.encode({ conversation: 'Fast Phase-1 Channel Post!' }).finish();
        sock.query = async (node) => {
            const child = Array.isArray(node?.content) ? node.content[0] : null;
            if (node?.attrs?.to === 's.whatsapp.net' && child?.tag === 'messages' && child?.attrs?.jid === slowCounterChan) {
                return {
                    tag: 'iq',
                    attrs: { type: 'result' },
                    content: [{
                        tag: 'messages',
                        attrs: { jid: slowCounterChan },
                        content: [{
                            tag: 'message',
                            attrs: { id: 'FAST_POST_1', server_id: '201', t: String(nowSec - 30) },
                            content: [{ tag: 'plaintext', attrs: {}, content: Buffer.from(fastPostPt) }],
                        }],
                    }],
                };
            }
            if (node?.attrs?.to === slowCounterChan && child?.tag === 'message_updates') {
                // Simulate a sluggish 2.5s WhatsApp <message_updates> counter IQ
                await new Promise((r) => setTimeout(r, 2500));
                return { tag: 'iq', attrs: { type: 'result' }, content: [] };
            }
            return { tag: 'iq', attrs: { type: 'result' }, content: [] };
        };

        const t0 = Date.now();
        const chanRes = await reqJson(base, `/api/messages?jid=${encodeURIComponent(slowCounterChan)}`, { cookie });
        const elapsed1 = Date.now() - t0;
        assert.equal(chanRes.status, 200);
        assert.ok(chanRes.json.messages.some((m) => m.text === 'Fast Phase-1 Channel Post!'), 'Phase-1 posts delivered immediately');
        assert.ok(elapsed1 < 900, `cold channel open did not stall on 2.5s <message_updates> (took ${elapsed1}ms)`);

        // 5. Subsequent open of the now-warm channel takes < 80ms (0ms upstream wait)!
        const t1 = Date.now();
        const warmRes = await reqJson(base, `/api/messages?jid=${encodeURIComponent(slowCounterChan)}`, { cookie });
        const elapsed2 = Date.now() - t1;
        assert.equal(warmRes.status, 200);
        assert.ok(warmRes.json.messages.some((m) => m.text === 'Fast Phase-1 Channel Post!'));
        assert.ok(elapsed2 < 100, `warm channel open returned immediately (took ${elapsed2}ms)`);

        // 6. Verify .channel-icon-btn CSS is not crushed by global pill-button padding rule
        const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'css', 'components.css'), 'utf8');
        assert.ok(/\.channel-icon-btn\s*\{[^}]*padding:\s*0;/.test(css), '.channel-icon-btn sets padding: 0');
        assert.ok(css.includes(':not(.channel-icon-btn)'), 'global button[class*="-btn"] rule excludes .channel-icon-btn');
    } finally {
        global.fetch = origFetch;
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('36. Event-loop responsiveness: WAL/NORMAL + chunked transactional HistorySync, one-time migrations, async jidMap & bounded pairing reissue TTL', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-perf36-'));
    const { openWebChatDb } = require('../src/webchat/sqliteDriver');
    const { createWebChatStore } = require('../src/webchat/webChatStore');
    const { createJidMap } = require('../src/jidMap');

    // 1. SQLite driver: WAL + synchronous=NORMAL (on native) + re-entrant runInTransaction + rollback
    const unitDbPath = path.join(dataDir, 'unit.db');
    const rawDb = openWebChatDb(unitDbPath);
    await rawDb.ready;
    if (rawDb.driver === 'better-sqlite3' || rawDb.driver === 'node:sqlite') {
        const syncRes = rawDb.pragma('synchronous');
        const syncVal = Array.isArray(syncRes) ? syncRes[0]?.synchronous : syncRes;
        assert.equal(Number(syncVal), 1, 'native SQLite sets PRAGMA synchronous = NORMAL (1)');
    }
    rawDb.exec('CREATE TABLE IF NOT EXISTS _tx_test (id INTEGER PRIMARY KEY, val TEXT)');
    rawDb.runInTransaction(() => {
        rawDb.prepare('INSERT INTO _tx_test (id, val) VALUES (?, ?)').run(1, 'outer');
        // Nested runInTransaction must be re-entrant and never throw
        rawDb.runInTransaction(() => {
            rawDb.prepare('INSERT INTO _tx_test (id, val) VALUES (?, ?)').run(2, 'inner');
        });
    });
    assert.equal(rawDb.prepare('SELECT COUNT(*) AS c FROM _tx_test').get().c, 2, 'committed nested transaction');
    assert.throws(() => {
        rawDb.runInTransaction(() => {
            rawDb.prepare('INSERT INTO _tx_test (id, val) VALUES (?, ?)').run(3, 'rolled-back');
            throw new Error('boom');
        });
    }, /boom/);
    assert.equal(rawDb.prepare('SELECT COUNT(*) AS c FROM _tx_test').get().c, 2, 'rolled back failed transaction');
    rawDb.close();

    // 2. One-time boot migration guard (webchat_kv persists schema_migrated_v2 across restarts)
    const storePath = path.join(dataDir, 'mig.db');
    const pbPath = path.join(dataDir, 'mig-pb.json');
    const st1 = createWebChatStore({ dbPath: storePath, phonebookPath: pbPath });
    await st1.ready;
    assert.equal(st1.getKv('schema_migrated_v2'), '1', 'schema_migrated_v2 marked on first open');
    st1.setKv('pins_backfilled_v1', '1');
    st1.close();
    const st2 = createWebChatStore({ dbPath: storePath, phonebookPath: pbPath });
    await st2.ready;
    assert.equal(st2.getKv('schema_migrated_v2'), '1', 'schema_migrated_v2 persists across reopen');
    assert.equal(st2.getKv('pins_backfilled_v1'), '1', 'pins_backfilled_v1 persists across reopen');
    st2.close();

    // 3. jidMap: populated lid_map.json boots without blocking on authDir & backfills missing mappings asynchronously
    const jmDir = path.join(dataDir, 'jm');
    const jmAuth = path.join(jmDir, 'auth');
    const jmFile = path.join(jmDir, 'lid_map.json');
    fs.mkdirSync(jmAuth, { recursive: true });
    fs.writeFileSync(jmFile, JSON.stringify({ '10000000000001@lid': '2348011111111@s.whatsapp.net' }));
    fs.writeFileSync(path.join(jmAuth, 'lid-mapping-2348022222222.json'), JSON.stringify('20000000000002@lid'));
    const jm = createJidMap({ filePath: jmFile, authDir: jmAuth });
    assert.equal(jm.pnForLid('10000000000001@lid'), '2348011111111@s.whatsapp.net', 'loaded existing lid_map immediately');
    assert.equal(jm.lidForPn('2348022222222@s.whatsapp.net'), null, 'did not synchronously scan authDir when lid_map already populated');
    jm.clear();

    // 4. Live server: 1,200-message chunked HistorySync yields to event loop (/health stays fast!)
    //    AND pairing reissue on 408 preserves original pairExpiresAt and stops after 3 reissues.
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: path.join(dataDir, 'srv'),
        nodeId: 'Node-N36',
        socketFactory: mock.factory,
        pairingTtlMs: 30000,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
        const phone = '2348099363636';
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'TestPassword36!' },
        });
        assert.equal(pairRes.status, 200);
        const sock = mock.sockets.get(phone);
        sock.ev.emit('connection.update', { connection: 'open' });
        const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } });
        const cookie = claim.cookie;
        await new Promise((r) => setTimeout(r, 60));

        // Emit a 1,200-message HistorySync dump across 10 chats
        const nowSec = Math.floor(Date.now() / 1000);
        const chats = [];
        const messages = [];
        for (let c = 0; c < 10; c++) {
            const jid = `23480100000${c}@s.whatsapp.net`;
            chats.push({ id: jid, name: `Contact ${c}`, conversationTimestamp: nowSec - c, unreadCount: 0 });
            for (let k = 0; k < 120; k++) {
                messages.push({
                    key: { remoteJid: jid, id: `HS36_${c}_${k}`, fromMe: k % 2 === 0 },
                    message: { conversation: `History message ${c}-${k}` },
                    messageTimestamp: nowSec - 10000 + k * 5,
                });
            }
        }

        const tSyncStart = Date.now();
        sock.ev.emit('messaging-history.set', { chats, contacts: [], messages, syncType: 2, progress: 100 });
        const syncReturnMs = Date.now() - tSyncStart;
        assert.ok(syncReturnMs < 250, `handleHistorySync returned promptly without blocking event loop (${syncReturnMs}ms)`);

        // Immediately hit /health while chunks are pumping — must NOT stall!
        const tHealth = Date.now();
        const healthRes = await reqJson(base, '/health');
        const healthMs = Date.now() - tHealth;
        assert.equal(healthRes.status, 200);
        assert.ok(healthMs < 400, `/health stayed fast during 1,200-message HistorySync (${healthMs}ms)`);

        // Wait for chunked queue to finish (poll /api/chats + /api/messages up to 4s)
        let lastChatCount = 0;
        let oldestMsgFound = false;
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
            const cr = await reqJson(base, '/api/chats', { cookie });
            lastChatCount = (cr.json.chats || []).length;
            const mr = await reqJson(base, `/api/messages?jid=${encodeURIComponent('234801000009@s.whatsapp.net')}&limit=120`, { cookie });
            if ((mr.json.messages || []).some((m) => m.id === 'HS36_9_119')) {
                oldestMsgFound = true;
                break;
            }
            await new Promise((r) => setTimeout(r, 40));
        }
        assert.ok(lastChatCount >= 10, `all 10 history-synced chats persisted (got ${lastChatCount})`);
        assert.ok(oldestMsgFound, 'final chunk message HS36_9_119 persisted via chunked HistorySync');

        // 5. Pairing reissue on 408 must NOT extend pairExpiresAt & must stop after 3 reissues
        const stalePhone = '930745270931';
        const p2 = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone: stalePhone, password: 'TestPassword36!' },
        });
        assert.equal(p2.status, 200);
        const sess = srv.sessionManager.getSession(stalePhone);
        assert.ok(sess && sess.pairExpiresAt, 'pairing session has pairExpiresAt');
        const origExpiresAt = sess.pairExpiresAt;

        // Simulate 408 close before code entry -> reissue #1
        mock.sockets.get(stalePhone).ev.emit('connection.update', {
            connection: 'close',
            lastDisconnect: { error: { output: { statusCode: 408 } } },
        });
        await new Promise((r) => setTimeout(r, 1250));
        assert.equal(sess.pairReissues, 1, 'reissue #1 ran');
        assert.equal(sess.pairExpiresAt, origExpiresAt, 'reissue #1 did NOT extend original pairExpiresAt');

        // Simulate 3 more 408 closes (reissue #2, #3, then #4 gives up & clears sock)
        for (let attempt = 2; attempt <= 4; attempt++) {
            const curSock = mock.sockets.get(stalePhone);
            curSock?.ev?.emit?.('connection.update', {
                connection: 'close',
                lastDisconnect: { error: { output: { statusCode: 408 } } },
            });
            await new Promise((r) => setTimeout(r, attempt <= 3 ? 1250 : 120));
        }
        assert.equal(sess.pairingCode, null, 'pairingCode cleared after exceeding 3 reissues');
        assert.equal(sess.sock, null, 'dead pairing socket torn down after giving up reissue');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('37. Native WhatsApp PTT voice notes (16kHz SILK code-3 OGG/Opus + mediaCache + voice status), optimistic media/voice send & native Status Viewer contact auto-advance/swipe', async () => {
    const { spawn } = require('child_process');
    const ffmpegBin = require('ffmpeg-static');
    const { defaultConvertAudio, repacketizeOggOpusToCode3 } = require('../src/webchat/webChat');

    const runFfmpegRaw = (args, input = null) => new Promise((resolve, reject) => {
        const proc = spawn(ffmpegBin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        const out = [];
        const err = [];
        proc.stdout.on('data', (c) => out.push(c));
        proc.stderr.on('data', (c) => err.push(c));
        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code === 0) resolve({ out: Buffer.concat(out), err: Buffer.concat(err).toString() });
            else reject(new Error(Buffer.concat(err).toString() || `ffmpeg exited ${code}`));
        });
        if (input) proc.stdin.end(input);
        else proc.stdin.end();
    });

    // Independent Ogg CRC-32 + RFC 7845 / RFC 6716 verifier
    const crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let r = i << 24;
        for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? (((r << 1) ^ 0x04c11db7) >>> 0) : ((r << 1) >>> 0);
        crcTable[i] = r >>> 0;
    }
    const assertValidWhatsAppPttOgg = (buf, label) => {
        assert.ok(Buffer.isBuffer(buf) && buf.length > 100, `${label}: non-empty OGG buffer`);
        let pos = 0;
        let page = 0;
        let preSkip = 0;
        let firstAudioGranule = 0n;
        let firstAudioFrames = 0;
        let eosSeen = false;
        let vendor = '';
        let commentCount = -1;
        const tocs = new Set();
        while (pos + 27 <= buf.length) {
            assert.equal(buf.subarray(pos, pos + 4).toString('ascii'), 'OggS', `${label}: page ${page} OggS magic`);
            const hdrType = buf[pos + 5];
            if (hdrType & 4) eosSeen = true;
            const granule = buf.readBigInt64LE(pos + 6);
            const storedCrc = buf.readUInt32LE(pos + 22);
            const segCount = buf[pos + 26];
            let bodyLen = 0;
            for (let i = 0; i < segCount; i++) bodyLen += buf[pos + 27 + i];
            const pageLen = 27 + segCount + bodyLen;
            const copy = Buffer.from(buf.subarray(pos, pos + pageLen));
            copy.writeUInt32LE(0, 22);
            let crc = 0;
            for (let i = 0; i < copy.length; i++) crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ copy[i]) & 0xff]) >>> 0;
            assert.equal(crc, storedCrc, `${label}: page ${page} Ogg CRC-32 matches`);
            const body = buf.subarray(pos + 27 + segCount, pos + pageLen);
            if (page === 0) {
                assert.equal(body.subarray(0, 8).toString('ascii'), 'OpusHead', `${label}: OpusHead`);
                assert.equal(body[9], 1, `${label}: mono channel`);
                preSkip = body.readUInt16LE(10);
                assert.equal(body.readUInt32LE(12), 16000, `${label}: 16kHz input sample rate`);
            } else if (page === 1) {
                assert.equal(body.subarray(0, 8).toString('ascii'), 'OpusTags', `${label}: OpusTags`);
                const vlen = body.readUInt32LE(8);
                vendor = body.subarray(12, 12 + vlen).toString('utf8');
                commentCount = body.readUInt32LE(12 + vlen);
            } else {
                let pOff = 0;
                let pktLen = 0;
                let pageFrames = 0;
                for (let i = 0; i < segCount; i++) {
                    const l = buf[pos + 27 + i];
                    pktLen += l;
                    if (l < 255) {
                        const toc = body[pOff];
                        const cfg = toc >> 3;
                        const s = (toc >> 2) & 1;
                        const code = toc & 3;
                        const m = code === 3 ? (body[pOff + 1] & 0x3f) : 1;
                        tocs.add(`cfg=${cfg},s=${s},code=${code}`);
                        pageFrames += m;
                        pOff += pktLen;
                        pktLen = 0;
                    }
                }
                if (page === 2) {
                    firstAudioGranule = granule;
                    firstAudioFrames = pageFrames;
                }
            }
            pos += pageLen;
            page++;
        }
        assert.equal(pos, buf.length, `${label}: exact OGG page framing with no trailing bytes`);
        assert.equal(eosSeen, true, `${label}: EOS page present`);
        assert.equal(vendor, 'WhatsApp', `${label}: clean WhatsApp OpusTags vendor`);
        assert.equal(commentCount, 0, `${label}: zero leaked Lavf/chapter comments`);
        assert.equal(Number(firstAudioGranule) - firstAudioFrames * 960 - preSkip, 0, `${label}: zero start sample offset`);
        assert.deepEqual([...tocs], ['cfg=9,s=0,code=3'], `${label}: 100% 16kHz SILK wideband code-3 packets`);
        assert.ok(repacketizeOggOpusToCode3(buf, 3).equals(buf), `${label}: repacketizer is idempotent`);
    };

    // 1. Convert Chrome Android WebM/Opus (48kHz stereo) + Safari iOS MP4/AAC (44.1kHz)
    const webmBuf = (await runFfmpegRaw([
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.4',
        '-ar', '48000', '-ac', '2', '-c:a', 'libopus', '-f', 'webm', 'pipe:1',
    ])).out;
    const convWebm = await defaultConvertAudio(webmBuf);
    assertValidWhatsAppPttOgg(convWebm.opus, 'Chrome WebM/Opus');
    const decWebm = await runFfmpegRaw([
        '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1',
    ], convWebm.opus);
    assert.equal(decWebm.err, '', 'repacketized WebM->OGG decodes with zero ffmpeg errors');
    assert.ok(decWebm.out.length > 16000 * 2 * 2, 'decoded PCM matches duration');

    const tmpMp4 = path.join(os.tmpdir(), `june-t37-${process.pid}.mp4`);
    try {
        await runFfmpegRaw([
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1.8',
            '-ar', '44100', '-ac', '1', '-c:a', 'aac', '-movflags', '+faststart', tmpMp4,
        ]);
        const mp4Buf = fs.readFileSync(tmpMp4);
        const convMp4 = await defaultConvertAudio(mp4Buf);
        assertValidWhatsAppPttOgg(convMp4.opus, 'Safari MP4/AAC');
    } finally {
        fs.rmSync(tmpMp4, { force: true });
    }

    // 2. End-to-end HTTP checks: /api/voice + /api/status (voice) + /api/channel/status (voice)
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-t37-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });
    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348011223344';
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'TestPassword37!' },
        });
        assert.equal(pairRes.status, 200);
        const sock = mock.sockets.get(phone);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Test Owner' };
        sock.ev.emit('connection.update', { connection: 'open' });
        const claim = await reqJson(base, `/api/hub/pair/${phone}`, {
            headers: { 'x-pair-token': pairRes.json.pairToken },
        });
        assert.equal(claim.status, 200);
        const cookie = claim.cookie;
        assert.ok(cookie, 'paired session returned cookie');
        await new Promise((r) => setTimeout(r, 80));

        const sentPayloads = [];
        const origSend = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, opts) => {
            sentPayloads.push({ jid, content, opts });
            const res = await origSend(jid, content, opts);
            if (content?.audio && res) {
                res.message = {
                    audioMessage: {
                        mimetype: content.mimetype || 'audio/ogg; codecs=opus',
                        ptt: Boolean(content.ptt),
                        seconds: content.seconds || 1,
                        waveform: content.waveform,
                    },
                };
            }
            return res;
        };

        // 2a. POST /api/voice -> uses sock.sendMessage with native code-3 OGG/Opus, ptt:true, seconds, waveform + caches media
        const voiceB64 = webmBuf.toString('base64');
        const targetJid = '2348099887766@s.whatsapp.net';
        const vRes = await reqJson(base, '/api/voice', {
            method: 'POST',
            cookie,
            body: { jid: targetJid, audio: voiceB64 },
        });
        assert.equal(vRes.status, 200, `POST /api/voice succeeded (${JSON.stringify(vRes.json)})`);
        assert.equal(vRes.json.ok, true);
        assert.ok(vRes.json.id, 'POST /api/voice returns server message id');
        const voiceCall = sentPayloads.find((p) => p.jid === targetJid && p.content?.ptt === true);
        assert.ok(voiceCall, 'defaultSendVoice dispatched via sock.sendMessage with ptt: true');
        assert.equal(voiceCall.content.mimetype, 'audio/ogg; codecs=opus');
        assert.ok(voiceCall.content.seconds >= 2, 'voice seconds computed from PCM');
        assert.ok(voiceCall.content.waveform instanceof Uint8Array && voiceCall.content.waveform.length === 64, '64-bar waveform attached');
        assertValidWhatsAppPttOgg(voiceCall.content.audio, 'POST /api/voice payload');

        // Cached outgoing audio is served immediately by /api/media with zero CDN download
        const cachedMedia = await fetch(`${base}/api/media?jid=${encodeURIComponent(targetJid)}&id=${encodeURIComponent(vRes.json.id)}`, {
            headers: { Cookie: cookie },
        });
        assert.equal(cachedMedia.status, 200, 'outgoing voice note immediately cached in /api/media');
        const cachedBuf = Buffer.from(await cachedMedia.arrayBuffer());
        assert.ok(cachedBuf.equals(voiceCall.content.audio), 'cached voice note matches converted OGG/Opus bytes');

        // 2b. POST /api/status (voice status) converts WebM -> native OGG/Opus
        const stRes = await reqJson(base, '/api/status', {
            method: 'POST',
            cookie,
            body: {
                media: { kind: 'audio', mime: 'audio/webm;codecs=opus', data: voiceB64 },
                bgColor: '#075e54',
            },
        });
        assert.equal(stRes.status, 200, `POST /api/status voice succeeded (${JSON.stringify(stRes.json)})`);
        const statusCall = sentPayloads.find((p) => p.jid === 'status@broadcast' && p.content?.ptt === true);
        assert.ok(statusCall, 'voice status sent to status@broadcast with ptt: true');
        assert.equal(statusCall.content.mimetype, 'audio/ogg; codecs=opus');
        assertValidWhatsAppPttOgg(statusCall.content.audio, 'POST /api/status voice payload');

        // 2c. POST /api/channel/status (channel voice status) converts WebM -> native OGG/Opus
        const chJid = '120363099988877766@newsletter';
        const chStatusPayloads = [];
        sock.newsletterSendStatus = async (jid, content, opts) => {
            chStatusPayloads.push({ jid, content, opts });
            return { key: { id: 'CH_VOICE_ST_1', remoteJid: jid, fromMe: true } };
        };
        const chStRes = await reqJson(base, '/api/channel/status', {
            method: 'POST',
            cookie,
            body: {
                jid: chJid,
                media: { kind: 'audio', mime: 'audio/webm;codecs=opus', data: voiceB64 },
                bgColor: '#075e54',
            },
        });
        assert.equal(chStRes.status, 200, `POST /api/channel/status voice succeeded (${JSON.stringify(chStRes.json)})`);
        const chStatusCall = chStatusPayloads.find((p) => p.jid === chJid && p.content?.ptt === true);
        assert.ok(chStatusCall, 'channel voice status sent with ptt: true');
        assert.equal(chStatusCall.content.mimetype, 'audio/ogg; codecs=opus');
        assertValidWhatsAppPttOgg(chStatusCall.content.audio, 'POST /api/channel/status voice payload');

        // 3. Frontend checks: optimistic media/voice send + native Status Viewer contact auto-advance & swipe
        const pubDir = path.join(__dirname, '..', 'src', 'webchat', 'public');
        const composerSrc = fs.readFileSync(path.join(pubDir, 'js', 'composer.js'), 'utf8');
        const modalsSrc = fs.readFileSync(path.join(pubDir, 'js', 'modals.js'), 'utf8');
        const messagesSrc = fs.readFileSync(path.join(pubDir, 'js', 'messages.js'), 'utf8');
        const appSrc = fs.readFileSync(path.join(pubDir, 'js', 'app.js'), 'utf8');
        const cssSrc = fs.readFileSync(path.join(pubDir, 'css', 'components.css'), 'utf8');

        // No blocking "Sending..." toasts on voice notes, photos, videos, documents, audio, or stickers
        assert.equal(composerSrc.includes("toast('Sending voice note"), false, 'no blocking Sending voice note toast');
        assert.equal(composerSrc.includes("toast('Sending sticker"), false, 'no blocking Sending sticker toast');
        assert.equal(composerSrc.includes('toast(`Sending ${file.name'), false, 'no blocking Sending file toast');
        assert.equal(modalsSrc.includes("Sending photo"), false, 'no blocking Sending photo toast');
        assert.equal(modalsSrc.includes("Sending video"), false, 'no blocking Sending video toast');

        // Optimistic pending bubbles + localUrl continuity + initModals callback wiring
        assert.ok(composerSrc.includes('registerSentLocalMedia') && composerSrc.includes('makePendingRow'), 'composer uses optimistic pending rows + local media continuity');
        assert.ok(modalsSrc.includes('registerSentLocalMedia') && modalsSrc.includes('onRenderMessages?.(true)'), 'modals uses optimistic pending rows for photo/video/viewOnce');
        assert.ok(messagesSrc.includes('sentMediaLocalUrls') && messagesSrc.includes('matchesPendingShape'), 'messages.js handles optimistic media URLs & deterministic serverId/shape dedup');
        assert.ok(appSrc.includes('onRenderMessages: renderMessages'), 'app.js wires onRenderMessages into initModals');

        // Native Status Viewer contact queue, auto-advance & 3D cube horizontal swipe
        assert.ok(modalsSrc.includes('svBuildContactQueue') && modalsSrc.includes('svSwitchContact'), 'modals.js implements ordered status contact queue & switching');
        assert.ok(modalsSrc.includes("gesture = 'swipe-x'") && modalsSrc.includes("gesture = 'swipe-y'"), 'modals.js implements horizontal contact swipe & vertical dismiss');
        assert.ok(cssSrc.includes('.sv-card-peek') && cssSrc.includes('.sv-cube-anim') && cssSrc.includes('.pending-media-badge'), 'components.css includes 3D cube story transitions & pending media badge');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('38. Main WhatsApp Calls tab grouping parity (Wifey (8) mixed incoming/outgoing non-missed, Hope (5) video, declined vs missed arrows, day boundaries & full clock timestamps)', async () => {
    const pubDir = path.join(__dirname, '..', 'src', 'webchat', 'public');
    const chatListSrc = fs.readFileSync(path.join(pubDir, 'js', 'chatList.js'), 'utf8');
    const domSrc = fs.readFileSync(path.join(pubDir, 'js', 'dom.js'), 'utf8');
    const iconsSrc = fs.readFileSync(path.join(pubDir, 'js', 'icons.js'), 'utf8');

    // Extract & execute the exact groupConsecutiveCalls + helpers from chatList.js
    const helperMatch = chatListSrc.match(/function callDayKey[\s\S]*?export function groupConsecutiveCalls[\s\S]*?\n\}/);
    assert.ok(helperMatch, 'chatList.js exports groupConsecutiveCalls with callDayKey & callVisualBucket');
    const groupFn = new Function(`${helperMatch[0].replace(/^export\s+/m, '')}; return groupConsecutiveCalls;`)();

    const day1 = new Date(2026, 11, 30, 22, 47).getTime();
    const t = (h, m) => new Date(2026, 11, 30, h, m).getTime();
    const prevDay = new Date(2026, 11, 29, 22, 0).getTime();
    const wifey = '2348011111111@s.whatsapp.net';
    const hope = '2348022222222@s.whatsapp.net';

    // Exact call sequence matching Main WhatsApp screenshot rows 1..11
    const rawCalls = [
        { jid: wifey, direction: 'incoming', outcome: 'missed', isVideo: false, ts: day1 },
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, durationSecs: 8, ts: t(22, 39) },
        { jid: wifey, direction: 'incoming', outcome: 'declined', isVideo: false, ts: t(22, 30) },
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, durationSecs: 56, ts: t(21, 13) },
        { jid: wifey, direction: 'incoming', outcome: 'missed', isVideo: false, ts: t(21, 11) },
        { jid: wifey, direction: 'incoming', outcome: 'missed', isVideo: false, ts: t(21, 10) },
        { jid: wifey, direction: 'outgoing', outcome: 'answered', isVideo: false, durationSecs: 180, ts: t(20, 55) },
        { jid: wifey, direction: 'incoming', outcome: 'missed', isVideo: false, ts: t(20, 54) },
        // Wifey (8): 6 incoming answered + 1 outgoing no answer + 1 incoming 1s on same day
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, ts: t(20, 53) },
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, ts: t(20, 52) },
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, ts: t(20, 51) },
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, ts: t(20, 50) },
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, ts: t(20, 49) },
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, ts: t(20, 48) },
        { jid: wifey, direction: 'outgoing', outcome: 'no answer', isVideo: false, ts: t(20, 47) },
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, durationSecs: 1, ts: t(20, 46) },
        // Wifey (2) missed + Wifey incoming 18s
        { jid: wifey, direction: 'incoming', outcome: 'missed', isVideo: false, ts: t(18, 1) },
        { jid: wifey, direction: 'incoming', outcome: 'missed', isVideo: false, ts: t(18, 0) },
        { jid: wifey, direction: 'incoming', outcome: 'answered', isVideo: false, durationSecs: 18, ts: t(17, 58) },
        // Hope (5) video calls (mixed incoming answered + outgoing no answer + outgoing answered)
        { jid: hope, direction: 'incoming', outcome: 'answered', isVideo: true, durationSecs: 300, ts: t(16, 30) },
        { jid: hope, direction: 'outgoing', outcome: 'no answer', isVideo: true, ts: t(16, 25) },
        { jid: hope, direction: 'outgoing', outcome: 'answered', isVideo: true, durationSecs: 45, ts: t(16, 20) },
        { jid: hope, direction: 'incoming', outcome: 'answered', isVideo: true, durationSecs: 12, ts: t(16, 15) },
        { jid: hope, direction: 'outgoing', outcome: 'no answer', isVideo: true, ts: t(16, 10) },
        // Previous day video call with Hope -> must NOT merge across calendar days!
        { jid: hope, direction: 'incoming', outcome: 'answered', isVideo: true, durationSecs: 60, ts: prevDay },
        // Voice call with Hope on same previous day -> must NOT merge across voice vs video!
        { jid: hope, direction: 'incoming', outcome: 'answered', isVideo: false, durationSecs: 30, ts: prevDay - 60000 },
    ];

    const grouped = groupFn(rawCalls);
    assert.deepEqual(
        grouped.map((g) => [g.jid === wifey ? 'Wifey' : 'Hope', g.calls.length, g.outcome, g.isVideo]),
        [
            ['Wifey', 1, 'missed', false],
            ['Wifey', 1, 'answered', false],
            ['Wifey', 1, 'declined', false],
            ['Wifey', 1, 'answered', false],
            ['Wifey', 2, 'missed', false],
            ['Wifey', 1, 'answered', false],
            ['Wifey', 1, 'missed', false],
            ['Wifey', 8, 'answered', false],
            ['Wifey', 2, 'missed', false],
            ['Wifey', 1, 'answered', false],
            ['Hope', 5, 'answered', true],
            ['Hope', 1, 'answered', true],
            ['Hope', 1, 'answered', false],
        ],
        'Calls tab grouping matches Main WhatsApp row-for-row'
    );

    assert.ok(domSrc.includes('export function fmtCallTime'), 'dom.js exports fmtCallTime for date + clock time');
    assert.ok(iconsSrc.includes('callArrowMissed') && iconsSrc.includes('callArrowIn') && iconsSrc.includes('callArrowOut'), 'icons.js includes crisp WhatsApp call arrows');

    // Server-side: incoming REJECTED (callResult=1) persists as "declined" (distinct from MISSED=4)
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-t38-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });
    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348055667788';
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'TestPassword38!' },
        });
        const sock = mock.sockets.get(phone);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.ev.emit('connection.update', { connection: 'open' });
        const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } });
        const cookie = claim.cookie;
        await new Promise((r) => setTimeout(r, 60));

        const nowSec = Math.floor(Date.now() / 1000);
        sock.ev.emit('messaging-history.set', {
            chats: [],
            contacts: [],
            messages: [],
            callLogRecords: [
                { callId: 'C38_MISSED', callCreatorJid: wifey, isIncoming: true, isVideo: false, callResult: 4, startTime: nowSec - 100, duration: 0 },
                { callId: 'C38_DECLINED', callCreatorJid: wifey, isIncoming: true, isVideo: false, callResult: 1, startTime: nowSec - 200, duration: 0 },
            ],
        });
        await new Promise((r) => setTimeout(r, 100));

        const callsRes = await reqJson(base, '/api/calls', { cookie });
        assert.equal(callsRes.status, 200);
        const byId = new Map((callsRes.json.calls || []).map((c) => [c.id, c]));
        assert.equal(byId.get('C38_MISSED')?.outcome, 'missed', 'incoming MISSED stays missed');
        assert.equal(byId.get('C38_DECLINED')?.outcome, 'declined', 'incoming REJECTED stored as declined');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('39. Main WhatsApp 3D Cube Status Viewer carousel (fixed #000 stage, preloaded neighbor peek following finger edge-to-edge, zero-blink video reuse)', async () => {
    const pubDir = path.join(__dirname, '..', 'src', 'webchat', 'public');
    const modalsSrc = fs.readFileSync(path.join(pubDir, 'js', 'modals.js'), 'utf8');
    const cssSrc = fs.readFileSync(path.join(pubDir, 'css', 'components.css'), 'utf8');

    // 1. CSS guarantees fixed solid-#000 3D perspective stage and two-card cube surfaces
    const svBlockMatch = cssSrc.match(/#status-viewer\s*\{[\s\S]*?\}/);
    assert.ok(svBlockMatch, '#status-viewer rule present in components.css');
    assert.ok(svBlockMatch[0].includes('background: #000'), '#status-viewer stays solid #000');
    assert.ok(svBlockMatch[0].includes('perspective: 1100px'), '#status-viewer establishes 3D cube perspective');
    assert.ok(svBlockMatch[0].includes('overflow: hidden'), '#status-viewer clips cube cards without leaking behind');
    assert.ok(
        cssSrc.includes('.sv-card-active') &&
        cssSrc.includes('.sv-card-peek') &&
        cssSrc.includes('.sv-card.sv-cube-anim') &&
        cssSrc.includes('.sv-peek-stage') &&
        cssSrc.includes('.sv-peek-footer'),
        'components.css defines 3D cube active/peek card and replica chrome styles'
    );

    // 2. JS wires carousel wrapper, neighbor prefetch, preloaded <video> reuse, and 3D cube switches
    assert.ok(modalsSrc.includes('function svEnsureCarouselDom()'), 'modals.js dynamically wraps #status-viewer into active + peek cards');
    assert.ok(modalsSrc.includes('function svPrefetchNeighbors()'), 'modals.js prefetches adjacent contacts and next slide media');
    assert.ok(modalsSrc.includes('const preloaded = svPreloadMedia.get(src)'), 'showStatusSlide reuses preloaded <video> without blinking');
    assert.ok(modalsSrc.includes('function svMountPeekCard(') && modalsSrc.includes('function svAnimateCubeSwitch('), 'modals.js mounts live peek cards and runs cube switch animation');
    assert.ok(modalsSrc.includes('svAnimateCubeSwitch(1, { startAtEnd: false })'), 'stepStatus crosses contact boundary via 3D cube switch');
    assert.equal(modalsSrc.includes('viewer.style.transform ='), false, 'never translates #status-viewer itself (prevents exposing Updates tab behind)');

    // 3. Execute extracted svApplyCubeFrame math against mock active/peek DOM cards
    const cubeFnMatch = modalsSrc.match(/function svApplyCubeFrame\(dx, width, dir, hasPeek\)\s*\{[\s\S]*?\n\}/);
    assert.ok(cubeFnMatch, 'svApplyCubeFrame helper present in modals.js');

    const makeCard = () => ({
        hidden: false,
        style: {},
        classList: { removed: [], remove(...c) { this.removed.push(...c); } },
    });
    const active = makeCard();
    const peek = makeCard();
    const applyCube = new Function(
        'svEnsureCarouselDom',
        'window',
        `${cubeFnMatch[0]}; return svApplyCubeFrame;`
    )(() => ({ active, peek }), { innerWidth: 360 });

    // 3a. Swipe LEFT halfway (dx = -180, W = 360, dir = 1, hasPeek = true) -> next contact rotates in edge-to-edge
    applyCube(-180, 360, 1, true);
    assert.equal(active.style.transformOrigin, '100% 50%');
    assert.equal(active.style.transform, 'translate3d(-180.0px, 0, 0) rotateY(-24.00deg)');
    assert.equal(peek.style.transformOrigin, '0% 50%');
    assert.equal(peek.style.transform, 'translate3d(180.0px, 0, 0) rotateY(24.00deg)');

    // 3b. Swipe RIGHT halfway (dx = +180, W = 360, dir = -1, hasPeek = true) -> previous contact rotates in edge-to-edge
    applyCube(180, 360, -1, true);
    assert.equal(active.style.transformOrigin, '0% 50%');
    assert.equal(active.style.transform, 'translate3d(180.0px, 0, 0) rotateY(24.00deg)');
    assert.equal(peek.style.transformOrigin, '100% 50%');
    assert.equal(peek.style.transform, 'translate3d(-180.0px, 0, 0) rotateY(-24.00deg)');

    // 3c. First-contact right rubber-band (hasPeek = false) -> resists gently over solid #000
    peek.hidden = true;
    applyCube(180, 360, -1, false);
    assert.equal(active.style.transformOrigin, '0% 50%');
    assert.equal(active.style.transform, 'translate3d(39.6px, 0, 0) rotateY(1.54deg)');
});

test('40. Status Viewer 3-dot dropdown menu: Forward to, Download/Save, Message/Calls/View contact, Get notifications (SQLite + Push + SSE), Hide & Delete', async () => {
    const pubDir = path.join(__dirname, '..', 'src', 'webchat', 'public');
    const htmlSrc = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
    const modalsSrc = fs.readFileSync(path.join(pubDir, 'js', 'modals.js'), 'utf8');
    const appSrc = fs.readFileSync(path.join(pubDir, 'js', 'app.js'), 'utf8');
    const notifSrc = fs.readFileSync(path.join(pubDir, 'js', 'notifications.js'), 'utf8');
    const cssSrc = fs.readFileSync(path.join(pubDir, 'css', 'components.css'), 'utf8');

    // 1. Frontend menu markup, CSS, and wiring checks
    for (const id of [
        'sv-menu-btn', 'sv-menu-backdrop', 'sv-menu',
        'sv-menu-forward', 'sv-menu-download', 'sv-menu-message',
        'sv-menu-voice-call', 'sv-menu-video-call', 'sv-menu-view-contact',
        'sv-menu-notify', 'sv-hide-btn', 'sv-add-btn', 'sv-delete-btn',
    ]) {
        assert.ok(htmlSrc.includes(`id="${id}"`), `index.html contains #${id}`);
    }
    assert.ok(cssSrc.includes('#sv-menu') && cssSrc.includes('@keyframes svMenuIn') && cssSrc.includes('#fwd-modal'), 'components.css styles Status Viewer dropdown & elevates forward modal');
    assert.ok(appSrc.includes('onPlaceCall:') && appSrc.includes('onOpenContactInfo:'), 'app.js wires Voice/Video call and View contact callbacks into initModals');
    assert.ok(modalsSrc.includes('svToggleNotifyStatus') && modalsSrc.includes('svDownloadCurrentStatus') && modalsSrc.includes('svForwardCurrentStatus'), 'modals.js implements Get notifications, Download/Save & Forward to');
    assert.ok(notifSrc.includes('!notify.subscribed && !prefs.status'), 'notifications.js honors per-contact Get notifications subscription');

    // 2. Backend live tests: /api/updates/notify, notifyEnabled, subscribed SSE, /api/media?download=1, /api/forward status
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-t40-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });
    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348066778899';
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'TestPassword40!' },
        });
        const sock = mock.sockets.get(phone);
        const sentPayloads = [];
        const origSend = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, opts) => {
            sentPayloads.push({ jid, content, opts });
            return origSend(jid, content, opts);
        };
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.ev.emit('connection.update', { connection: 'open' });
        const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } });
        const cookie = claim.cookie;
        await new Promise((r) => setTimeout(r, 60));

        const poster = '2348099887766@s.whatsapp.net';
        const targetChat = '2348012345678@s.whatsapp.net';
        const nowSec = Math.floor(Date.now() / 1000);

        // Emit a text status from poster
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: 'status@broadcast', id: 'ST_TXT_40', fromMe: false, participant: poster },
                pushName: 'Mercy',
                messageTimestamp: nowSec,
                message: { extendedTextMessage: { text: 'Hello from status 40!' } },
            }],
        });
        await new Promise((r) => setTimeout(r, 80));

        // Initially notifyEnabled is false
        const stBefore = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(poster)}`, { cookie });
        assert.equal(stBefore.status, 200);
        assert.equal(stBefore.json.notifyEnabled, false, 'notifyEnabled starts false');

        // Enable "Get notifications" for poster
        const subOn = await reqJson(base, '/api/updates/notify', {
            method: 'POST',
            cookie,
            body: { sender: poster, enabled: true },
        });
        assert.equal(subOn.status, 200);
        assert.equal(subOn.json.enabled, true);

        const stAfterOn = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(poster)}`, { cookie });
        assert.equal(stAfterOn.json.notifyEnabled, true, 'notifyEnabled persisted as true');

        // Forward that text status via /api/forward to targetChat
        const fwdRes = await reqJson(base, '/api/forward', {
            method: 'POST',
            cookie,
            body: { jid: 'status@broadcast', toJid: targetChat, msgIds: ['ST_TXT_40'] },
        });
        assert.equal(fwdRes.status, 200, `status forward succeeded (${JSON.stringify(fwdRes.json)})`);
        assert.equal(fwdRes.json.forwarded, 1);
        const fwdCall = sentPayloads.find((p) => p.jid === targetChat && p.content?.text === 'Hello from status 40!');
        assert.ok(fwdCall, 'forwarded status text delivered to targetChat');
        assert.equal(fwdCall.content?.contextInfo?.isForwarded, true, 'forwarded status tagged isForwarded: true');

        // Emit a fresh status while subscribed and verify SSE notify carries subscribed: true
        const sseEvents = [];
        const ac = new AbortController();
        const ssePromise = fetch(`${base}/api/events`, {
            headers: { Cookie: cookie },
            signal: ac.signal,
        }).then(async (resp) => {
            const reader = resp.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += dec.decode(value, { stream: true });
                const parts = buf.split('\n\n');
                buf = parts.pop() || '';
                for (const chunk of parts) {
                    const evM = chunk.match(/^event:\s*(.+)$/m);
                    const dataM = chunk.match(/^data:\s*(.+)$/m);
                    if (evM && dataM) {
                        try { sseEvents.push({ event: evM[1].trim(), data: JSON.parse(dataM[1]) }); } catch (_) {}
                    }
                }
            }
        }).catch(() => {});

        await new Promise((r) => setTimeout(r, 80));
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: 'status@broadcast', id: 'ST_SUB_40', fromMe: false, participant: poster },
                pushName: 'Mercy',
                messageTimestamp: Math.floor(Date.now() / 1000),
                message: { conversation: 'Subscribed ping!' },
            }],
        });
        await new Promise((r) => setTimeout(r, 150));
        ac.abort();
        await ssePromise;

        const stEv = sseEvents.find((e) => e.event === 'updates' && e.data?.notify?.id === 'st:ST_SUB_40');
        assert.ok(stEv, 'SSE emitted live updates notify for new status');
        assert.equal(stEv.data.notify.subscribed, true, 'live status SSE carries subscribed: true');

        // Turn off notifications
        const subOff = await reqJson(base, '/api/updates/notify', {
            method: 'POST',
            cookie,
            body: { sender: poster, enabled: false },
        });
        assert.equal(subOff.status, 200);
        assert.equal(subOff.json.enabled, false);
        const stAfterOff = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(poster)}`, { cookie });
        assert.equal(stAfterOff.json.notifyEnabled, false, 'notifyEnabled toggled back to false');

        // Verify /api/media?download=1 returns Content-Disposition: attachment on cached status media
        const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
        const postStRes = await reqJson(base, '/api/status', {
            method: 'POST',
            cookie,
            body: { media: { mime: 'image/png', data: pngB64 }, text: 'Save me' },
        });
        assert.equal(postStRes.status, 200);
        const postedId = postStRes.json.id;
        assert.ok(postedId, 'posted image status returned id');
        const dlRes = await fetch(`${base}/api/media?jid=${encodeURIComponent('status@broadcast')}&id=${encodeURIComponent(postedId)}&download=1&name=Mercy_40`, {
            headers: { Cookie: cookie },
        });
        assert.equal(dlRes.status, 200, 'GET /api/media?download=1 returned 200');
        const disp = dlRes.headers.get('content-disposition') || '';
        assert.match(disp, /^attachment;\s*filename="Mercy_40\.png"$/i, `attachment header matches (${disp})`);
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('41. Main WhatsApp Forward to… full-screen picker (sections, preview dock, stripCaption) & Status Viewer Return Stack (Forward, View contact, Message -> Back)', async () => {
    const pubDir = path.join(__dirname, '..', 'src', 'webchat', 'public');
    const htmlSrc = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
    const modalsSrc = fs.readFileSync(path.join(pubDir, 'js', 'modals.js'), 'utf8');
    const appSrc = fs.readFileSync(path.join(pubDir, 'js', 'app.js'), 'utf8');
    const chatInfoSrc = fs.readFileSync(path.join(pubDir, 'js', 'chatInfo.js'), 'utf8');
    const messagesSrc = fs.readFileSync(path.join(pubDir, 'js', 'messages.js'), 'utf8');
    const cssSrc = fs.readFileSync(path.join(pubDir, 'css', 'components.css'), 'utf8');

    // 1. Forward to… full-screen picker markup, CSS, sections & preview dock
    for (const id of [
        'fwd-modal', 'fwd-cancel', 'fwd-title', 'fwd-search', 'fwd-search-toggle',
        'fwd-list', 'fwd-preview', 'fwd-preview-thumb', 'fwd-preview-kind',
        'fwd-preview-text', 'fwd-caption-clear', 'fwd-send-bar', 'fwd-selected-names', 'fwd-send-btn',
    ]) {
        assert.ok(htmlSrc.includes(`id="${id}"`), `index.html includes #${id}`);
    }
    assert.ok(modalsSrc.includes('Frequently contacted') && modalsSrc.includes('Recent chats'), 'Forward picker groups Frequently contacted & Recent chats');
    assert.ok(modalsSrc.includes('function renderForwardPreview()') && modalsSrc.includes('fwdStripCaption'), 'Forward picker renders bottom media/caption preview with stripCaption toggle');
    assert.ok(cssSrc.includes('.fwd-card') && cssSrc.includes('.fwd-preview-thumb') && cssSrc.includes(':not(.fwd-send-btn)'), 'components.css styles full-screen Forward picker & circular green send FAB');
    assert.ok(messagesSrc.includes('msgIds: ids, multiCount: ids.length'), 'multi-select forward passes all selected message ids');

    // 2. Unified Status Viewer Return Stack wiring (Forward -> Chat -> Back, View contact -> Back, Message -> Back)
    assert.ok(modalsSrc.includes('function svSuspendForReturn(') && modalsSrc.includes('export function restoreStatusViewerIfPending('), 'modals.js implements Status Viewer suspend/restore stack');
    assert.ok(modalsSrc.includes("svSuspendForReturn('chat', primary.jid)"), 'status forward suspends Status Viewer before opening target chat');
    assert.ok(modalsSrc.includes("svSuspendForReturn('info', jid)"), 'status View contact suspends Status Viewer for info return');
    assert.ok(modalsSrc.includes("svSuspendForReturn('chat', jid)"), 'status Message suspends Status Viewer for chat return');
    assert.ok(appSrc.includes("restoreStatusViewerIfPending('chat')") && appSrc.includes("restoreStatusViewerIfPending('info')"), 'app.js restores Status Viewer on Back from Chat and Contact Info');
    assert.ok(appSrc.includes('isForwardModalOpen()') && appSrc.includes('safeHistoryBack'), 'app.js handles hardware Back for Forward picker & avoids double-pop');
    assert.ok(chatInfoSrc.includes('callbacks.onCloseInfo?.(fromPopState)'), 'chatInfo.js notifies app on Contact Info close');

    // 3. Backend /api/forward stripCaption on media status (preserves caption by default, strips when stripCaption: true)
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-t41-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });
    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348077889900';
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'TestPassword41!' },
        });
        const sock = mock.sockets.get(phone);
        const sentPayloads = [];
        const origSend = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, opts) => {
            sentPayloads.push({ jid, content, opts });
            const res = await origSend(jid, content, opts);
            if (content?.image) {
                res.message = { imageMessage: { mimetype: content.mimetype || 'image/png', caption: content.caption || '' } };
            }
            return res;
        };
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.ev.emit('connection.update', { connection: 'open' });
        const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } });
        const cookie = claim.cookie;
        await new Promise((r) => setTimeout(r, 60));

        const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
        const postRes = await reqJson(base, '/api/status', {
            method: 'POST',
            cookie,
            body: { media: { mime: 'image/png', data: pngB64 }, text: 'Send account for 5k' },
        });
        assert.equal(postRes.status, 200);
        const statusId = postRes.json.id;
        const target = '2348011223344@s.whatsapp.net';

        // Forward WITH caption
        const fwdWithCap = await reqJson(base, '/api/forward', {
            method: 'POST',
            cookie,
            body: { jid: 'status@broadcast', toJid: target, msgIds: [statusId], stripCaption: false },
        });
        assert.equal(fwdWithCap.status, 200);
        const callWithCap = sentPayloads.find((p) => p.jid === target && Buffer.isBuffer(p.content?.image) && p.content?.caption === 'Send account for 5k');
        assert.ok(callWithCap, 'status media forwarded with original caption');
        assert.equal(callWithCap.content?.contextInfo?.isForwarded, true);

        // Forward WITHOUT caption (stripCaption: true)
        const fwdNoCap = await reqJson(base, '/api/forward', {
            method: 'POST',
            cookie,
            body: { jid: 'status@broadcast', toJid: target, msgIds: [statusId], stripCaption: true },
        });
        assert.equal(fwdNoCap.status, 200);
        const callNoCap = sentPayloads.find((p) => p.jid === target && Buffer.isBuffer(p.content?.image) && !p.content?.caption);
        assert.ok(callNoCap, 'status media forwarded cleanly without caption when stripCaption: true');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('42. Saved Contact Name Priority over @username + Boot Auto-Heal + Status Quick Contact Profile Sheet', async () => {
    const publicDir = path.join(__dirname, '..', 'src', 'webchat', 'public');
    const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(publicDir, 'css', 'components.css'), 'utf8');
    const modalsJs = fs.readFileSync(path.join(publicDir, 'js', 'modals.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(publicDir, 'js', 'app.js'), 'utf8');

    // 1. Status Quick Contact Profile Bottom Sheet DOM / CSS / JS wiring
    assert.ok(html.includes('id="sv-profile-trigger"'), 'Status header avatar+name wrapped in clickable #sv-profile-trigger');
    assert.ok(html.includes('id="sv-profile-backdrop"'), 'Profile sheet scrim exists outside #status-viewer');
    assert.ok(html.includes('id="sv-profile-sheet"'), 'Quick Contact Profile Bottom Sheet exists');
    for (const id of ['svp-avatar-ring', 'svp-avatar', 'svp-name', 'svp-sub', 'svp-act-msg', 'svp-act-voice', 'svp-act-video', 'svp-row-info', 'svp-row-security']) {
        assert.ok(html.includes(`id="${id}"`), `index.html has #${id}`);
    }
    assert.ok(css.includes('#sv-profile-sheet') && css.includes('.svp-avatar-ring') && css.includes('.svp-act-circle'), 'components.css styles Quick Contact Profile Bottom Sheet');
    assert.ok(modalsJs.includes('export function isStatusProfileOpen()'), 'modals.js exports isStatusProfileOpen');
    assert.ok(modalsJs.includes('export function closeStatusProfileSheet('), 'modals.js exports closeStatusProfileSheet');
    assert.ok(modalsJs.includes("svAddPause('profile')") && modalsJs.includes("svRemovePause('profile')"), 'Opening profile sheet pauses status and closing resumes it');
    assert.ok(modalsJs.includes('openStatusProfileSheet()'), 'Tapping #sv-profile-trigger opens profile sheet');
    assert.ok(appJs.includes('if (isStatusProfileOpen()) { closeStatusProfileSheet(true); return; }'), 'Android Back closes Quick Contact Profile Sheet before Status Viewer');

    // 2. Unit test: webChatStore boot-time auto-heal for legacy "@username" poisoned phonebook.json
    const { createWebChatStore } = require('../src/webchat/webChatStore');
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-pb-heal-'));
    try {
        const shenksJid = '2348144239258@s.whatsapp.net';
        const onlyUserJid = '2348099887766@s.whatsapp.net';
        const dbPath = path.join(storeDir, 'webchat.sqlite');
        const pbPath = path.join(storeDir, 'phonebook.json');
        const s1 = createWebChatStore({ dbPath, phonebookPath: pbPath });
        await s1.ready;
        s1.logMessage({
            key: { remoteJid: shenksJid, id: 'HEAL_MSG_1', fromMe: false },
            pushName: '☆Supreme ☆SHENKs',
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: { conversation: 'Yo bro!' },
        });
        s1.close();

        // Simulate legacy poisoned phonebook.json where "@tristancage" was saved as saved:true
        fs.writeFileSync(pbPath, JSON.stringify({
            '2348144239258': { name: '@tristancage', saved: true, updated: Date.now() - 5000 },
            '2348099887766': { name: '@onlyhandle', saved: true, updated: Date.now() - 5000 },
        }));

        const s2 = createWebChatStore({ dbPath, phonebookPath: pbPath });
        await s2.ready;
        assert.equal(s2.phonebookRealName(shenksJid), '☆Supreme ☆SHENKs', 'Boot auto-heal restores real push_name from messages');
        assert.equal(s2.phonebookUsername(shenksJid), '@tristancage', 'Boot auto-heal preserves @username in separate username field');
        assert.equal(s2.phonebookName(shenksJid), '☆Supreme ☆SHENKs', 'Real name beats @username in phonebookName');
        assert.equal(s2.phonebookRealName(onlyUserJid), null, 'Contact with only @username has null phonebookRealName');
        assert.equal(s2.phonebookName(onlyUserJid), '@onlyhandle', 'Contact with no real name falls back to @onlyhandle');

        // Verify setContactName("@someone") never overwrites a real saved name
        s2.setContactName(shenksJid, '☆Supreme ☆SHENKs');
        s2.setContactName(shenksJid, '@tristancage');
        assert.equal(s2.phonebookEntry(shenksJid)?.name, '☆Supreme ☆SHENKs', '@username cannot overwrite saved contact name');
        assert.equal(s2.phonebookEntry(shenksJid)?.saved, true, 'saved flag remains true for real contact name');
        assert.equal(s2.phonebookUsername(shenksJid), '@tristancage', 'username handle stored alongside saved name');

        // Verify real name upgrades a username-only entry
        s2.setPushName(onlyUserJid, 'Real Name');
        assert.equal(s2.phonebookName(onlyUserJid), 'Real Name', 'Real pushName immediately upgrades @onlyhandle');
        s2.close();
    } finally {
        fs.rmSync(storeDir, { recursive: true, force: true });
    }

    // 3. End-to-end server test: HistorySync + chats.upsert with c.username NEVER clobbers saved name,
    //    and GET /api/updates/status returns formatted phone + username for Quick Contact Profile Sheet.
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-username-e2e-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });
    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348090009942';
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'test-password-42' },
        });
        assert.equal(pairRes.status, 200);
        const sock = mock.sockets.get(phone);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        sock.ev.emit('connection.update', { connection: 'open' });
        const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } });
        const cookie = claim.cookie;
        await new Promise((r) => setTimeout(r, 60));

        const shenksPn = '2348144239258@s.whatsapp.net';
        const shenksLid = '157890123456@lid';
        const nowS = Math.floor(Date.now() / 1000);

        // HistorySync sends saved contact name in `contacts` AND username on `chats` Conversation object
        sock.ev.emit('messaging-history.set', {
            syncType: 0,
            contacts: [
                { id: shenksPn, lid: shenksLid, name: '☆Supreme ☆SHENKs', notify: 'Tristan' },
            ],
            chats: [
                { id: shenksPn, lidJid: shenksLid, username: 'tristancage', conversationTimestamp: nowS },
            ],
            messages: [
                {
                    key: { remoteJid: shenksPn, id: 'SHENK_1', fromMe: false },
                    messageTimestamp: nowS,
                    pushName: 'Tristan',
                    message: { conversation: 'What’s up!' },
                },
            ],
            isLatest: true,
        });
        await new Promise((r) => setTimeout(r, 120));

        // Even a subsequent chats.upsert carrying ONLY username must NOT clobber "☆Supreme ☆SHENKs"
        sock.ev.emit('chats.upsert', [
            { id: shenksPn, username: '@tristancage', conversationTimestamp: nowS + 1 },
        ]);
        // And Baileys processContactAction fallback where `name === username` (no leading '@') must NOT clobber either!
        sock.ev.emit('contacts.upsert', [
            { id: shenksPn, lid: shenksLid, name: 'tristancage', username: 'tristancage', notify: 'Tristan' },
        ]);
        await new Promise((r) => setTimeout(r, 80));

        const chatsRes = await reqJson(base, '/api/chats', { cookie });
        const row = (chatsRes.json.chats || []).find((c) => c.jid === shenksPn);
        assert.ok(row, 'contact chat exists');
        assert.equal(row.name, '☆Supreme ☆SHENKs', 'Saved contact name wins over Conversation.username (@tristancage)');

        // Status from the same contact returns formatted phone + username for the Quick Contact Profile Sheet
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{
                key: { remoteJid: 'status@broadcast', participant: shenksPn, id: 'ST_SHENK_1', fromMe: false },
                messageTimestamp: nowS + 2,
                pushName: 'Tristan',
                message: { extendedTextMessage: { text: 'Quick profile sheet test!' } },
            }],
        });
        await new Promise((r) => setTimeout(r, 80));

        const stRes = await reqJson(base, `/api/updates/status?sender=${encodeURIComponent(shenksPn)}`, { cookie });
        assert.equal(stRes.status, 200);
        assert.equal(stRes.json.name, '☆Supreme ☆SHENKs', 'Status viewer resolves saved contact name');
        assert.equal(stRes.json.phone, '+234 814 423 9258', 'Status viewer returns pretty-formatted phone for Quick Contact Profile Sheet');
        assert.equal(stRes.json.username, '@tristancage', 'Status viewer preserves @username separately');

        const infoRes = await reqJson(base, `/api/chat/info?jid=${encodeURIComponent(shenksPn)}`, { cookie });
        assert.equal(infoRes.status, 200);
        assert.equal(infoRes.json.name, '☆Supreme ☆SHENKs', 'Chat info shows saved contact name');
        assert.equal(infoRes.json.phone, '+234 814 423 9258', 'Chat info shows pretty phone');
        assert.equal(infoRes.json.username, '@tristancage', 'Chat info returns @username metadata');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('43. VoIP Relay Transport Fix: Android plain-UDP auto-routing, isolated events proxy (no premature onClose), ack-without-relay diagnostics & WhatsApp relay SDP parity', async () => {
    const EventEmitter = require('events');
    const vm = require('vm');
    const {
        createVoipBridge,
        createJuneVoipHost,
        detectRelayAuthToken,
        isAndroidSession,
        dialWithIsolatedEvents,
        formatVoipErrorMessage,
    } = require('../src/webchat/voipBridge');

    // 1) detectRelayAuthToken classifies Android (no <auth_token>) vs Desktop/Web (<auth_token>) vs no <relay>
    assert.equal(
        detectRelayAuthToken({
            tag: 'ack',
            attrs: { class: 'call', id: 'c1' },
            content: [{ tag: 'relay', attrs: {}, content: [{ tag: 'te', attrs: {}, content: Buffer.from([1]) }, { tag: 'token', attrs: {}, content: Buffer.from([2]) }] }],
        }),
        false,
        'Android <relay> without <auth_token> detected as plain-UDP (false)'
    );
    assert.equal(
        detectRelayAuthToken({
            tag: 'ack',
            attrs: { class: 'call', id: 'c2' },
            content: [{ tag: 'relay', attrs: {}, content: [{ tag: 'te', attrs: {} }, { tag: 'auth_token', attrs: {}, content: Buffer.from('tok') }] }],
        }),
        true,
        'Web/Desktop <relay> with <auth_token> detected as DataChannel (true)'
    );
    assert.equal(
        detectRelayAuthToken({ tag: 'ack', attrs: { class: 'call', id: 'c3', error: '475' }, content: [] }),
        null,
        'Call <ack> without <relay> returns null'
    );

    // 2) isAndroidSession detects Browsers.android('13') vs Browsers.macOS('Chrome')
    assert.equal(isAndroidSession({ ws: { config: { browser: ['13', 'Android', ''] } } }), true);
    assert.equal(isAndroidSession({ ws: { config: { browser: ['Mac OS', 'Chrome', '14.4.1'] } } }), false);

    // 3) dialWithIsolatedEvents suppresses pre-open onClose (openRelay failure leak) and forwards post-open events
    let wasmClosedBeforeOpen = false;
    await assert.rejects(
        () => dialWithIsolatedEvents(
            (_ep, ev) => {
                ev.onClose('Timed out opening the relay channel');
                return Promise.reject(new Error('Timed out opening the relay channel'));
            },
            { ip: '157.240.1.1', port: 3478, iceUfrag: 'u', icePwd: 'p' },
            { onPacket: () => {}, onClose: () => { wasmClosedBeforeOpen = true; } }
        ),
        /Timed out opening/
    );
    assert.equal(wasmClosedBeforeOpen, false, 'Pre-open onClose from failed nodeDialer must NOT fire WASM events.onClose');

    let rxPkt = null;
    let closeReason = null;
    let capturedProxyEv = null;
    const okChan = await dialWithIsolatedEvents(
        (_ep, ev) => {
            capturedProxyEv = ev;
            return Promise.resolve({ send: () => {}, close: () => {} });
        },
        { ip: '157.240.1.1', port: 3478, iceUfrag: 'u', icePwd: 'p' },
        {
            onPacket: (p) => { rxPkt = p; },
            onClose: (r) => { closeReason = r; },
        }
    );
    assert.ok(okChan);
    capturedProxyEv.onPacket(new Uint8Array([9, 8, 7]));
    capturedProxyEv.onClose('peer_closed');
    assert.deepEqual([...rxPkt], [9, 8, 7], 'Post-open packets forwarded to WASM');
    assert.equal(closeReason, 'peer_closed', 'Post-open onClose forwarded to WASM');

    // 4) createJuneVoipHost watchAck calls onRelayObserved & onCallAckWithoutRelay accurately
    const fakeWs = new EventEmitter();
    fakeWs.isOpen = true;
    const fakeEv = new EventEmitter();
    const observed = [];
    const missingRelays = [];
    const host = createJuneVoipHost(
        {
            authState: { creds: { me: { id: '2348000000000:1@s.whatsapp.net' } } },
            ws: fakeWs,
            ev: fakeEv,
            signalRepository: {},
        },
        { encodeBinaryNode: (n) => Buffer.from(JSON.stringify(n)) },
        async () => {},
        {
            onRelayObserved: (hasAuth) => observed.push(hasAuth),
            onCallAckWithoutRelay: (id, node) => missingRelays.push({ id, error: node.attrs?.error }),
        }
    );
    const w1 = host.watchAck('REQ_UDP');
    fakeWs.emit('TAG:REQ_UDP', {
        tag: 'ack',
        attrs: { class: 'call', id: 'REQ_UDP' },
        content: [{ tag: 'relay', attrs: {}, content: [{ tag: 'te', attrs: {} }] }],
    });
    await w1.promise;
    const w2 = host.watchAck('REQ_NORELAY');
    fakeWs.emit('TAG:REQ_NORELAY', {
        tag: 'ack',
        attrs: { class: 'call', id: 'REQ_NORELAY', error: '429' },
        content: [],
    });
    await w2.promise;
    assert.deepEqual(observed, [false], 'watchAck observed Android no-auth_token <relay>');
    assert.deepEqual(missingRelays, [{ id: 'REQ_NORELAY', error: '429' }], 'watchAck logged call ack missing <relay>');
    assert.match(
        formatVoipErrorMessage(new Error('call media failed: mediaSetupFailed (the server acked the offer but carried no relay)')),
        /did not return a media relay/i,
        'formatVoipErrorMessage makes no-relay ack error actionable'
    );

    // 5) Full createVoipBridge routing: Android session uses UDP; Desktop session falls back from nodeDialer to browser without leaking onClose
    let dialRelayFn = null;
    let udpCalls = 0;
    let nodeCalls = 0;
    let browserRelayOpenCalled = 0;
    const makeFakeRuntime = () => ({
        wasm: {
            VoipEngine: class {
                constructor(h) { dialRelayFn = h.dialRelay; }
                disconnect() {}
            },
        },
        Call: EventEmitter,
        CallStatus: { Offering: 'offering', Ringing: 'ringing', Active: 'active', Ended: 'ended' },
        AudioResource: class { constructor() {} },
        createAudioPlayer: () => ({ play() {}, stop() {} }),
        hasNodeDatachannel: true,
        createUdpDialer: () => async () => {
            udpCalls++;
            return { send() {}, close() {} };
        },
        createNodeDatachannelDialer: () => async (_ep, ev) => {
            nodeCalls++;
            // Simulate baileys-voip openRelay unconditionally firing onClose on timeout!
            ev.onClose('Timed out opening the relay channel');
            throw new Error('Timed out opening the relay channel');
        },
        openRelay: (events, _opts, start) => {
            browserRelayOpenCalled++;
            return new Promise((resolve) => {
                start({
                    open: () => {},
                    packet: (p) => events.onPacket?.(p),
                    fail: () => {},
                    close: () => events.onClose?.(),
                });
                resolve({ send() {}, close() {} });
            });
        },
        baileysMod: { encodeBinaryNode: (n) => Buffer.from(JSON.stringify(n)) },
    });

    // 5a) Android socket -> dials plain UDP directly (zero node-datachannel calls!)
    const androidSock = {
        ws: Object.assign(new EventEmitter(), { isOpen: true, config: { browser: ['13', 'Android', ''] } }),
        ev: new EventEmitter(),
        authState: { creds: { me: { id: '2348000000000:1@s.whatsapp.net' } } },
        signalRepository: {},
        setCallStanzaHandler: () => {},
    };
    const bridgeAndroid = createVoipBridge({
        getSock: () => androidSock,
        voipRuntimeOverride: makeFakeRuntime,
        log: () => {},
    });
    await bridgeAndroid.attachSocket(androidSock);
    assert.equal(bridgeAndroid.snapshotState().hasServerRelay, true, 'hasServerRelay true when UDP dialer available');
    let androidWasmClosed = false;
    await dialRelayFn(
        { ip: '157.240.10.2', port: 3478, iceUfrag: 'tok', icePwd: 'pwd' },
        { onPacket: () => {}, onClose: () => { androidWasmClosed = true; } }
    );
    assert.equal(udpCalls, 1, 'Android session dialed plain UDP immediately');
    assert.equal(nodeCalls, 0, 'Android session did NOT waste time on DTLS node-datachannel');
    assert.equal(androidWasmClosed, false);
    await bridgeAndroid.destroy();

    // 5b) Desktop socket with <relay><auth_token> -> nodeDialer fails & fires onClose, suppressed, browser relay succeeds!
    const desktopSock = {
        ws: Object.assign(new EventEmitter(), { isOpen: true, config: { browser: ['Mac OS', 'Chrome', '14.4.1'] } }),
        ev: new EventEmitter(),
        authState: { creds: { me: { id: '2348000000000:1@s.whatsapp.net' } } },
        signalRepository: {},
        setCallStanzaHandler: () => {},
    };
    const bridgeDesktop = createVoipBridge({
        getSock: () => desktopSock,
        voipRuntimeOverride: makeFakeRuntime,
        log: () => {},
    });
    await bridgeDesktop.attachSocket(desktopSock);
    // Attach a mock browser WS client so browser relay fallback is eligible
    const mockBrowserWs = new EventEmitter();
    mockBrowserWs.readyState = 1;
    mockBrowserWs._juneSupportsBrowserRelay = true;
    mockBrowserWs.send = () => {};
    mockBrowserWs.close = () => {};
    bridgeDesktop.attachWs(mockBrowserWs);

    let desktopWasmClosed = false;
    await dialRelayFn(
        { ip: '157.240.10.3', port: 3478, iceUfrag: 'u1', icePwd: 'p1' },
        { onPacket: () => {}, onClose: () => { desktopWasmClosed = true; } }
    );
    assert.equal(nodeCalls, 1, 'Desktop session tried node-datachannel first');
    assert.equal(browserRelayOpenCalled, 1, 'Desktop session fell back to browser relay after nodeDialer timeout');
    assert.equal(desktopWasmClosed, false, 'nodeDialer failure did NOT leak onClose into Rust WASM before browser fallback');
    await bridgeDesktop.destroy();

    // 6) Verify public/js/voip.js buildRelayAnswerSdp matches baileys-voip/dist/relay/sdp.js exactly
    const voipJsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'js', 'voip.js'), 'utf8');
    assert.match(voipJsSrc, /const RELAY_CHANNEL_LABEL = 'pre-negotiated';/, 'Browser relay uses WhatsApp pre-negotiated DataChannel label');
    const sdpBlockMatch = voipJsSrc.match(/const RELAY_FINGERPRINT =[\s\S]*?function buildRelayAnswerSdp[\s\S]*?\n\}/);
    assert.ok(sdpBlockMatch, 'Found buildRelayAnswerSdp in public/js/voip.js');
    const sandbox = {};
    vm.runInNewContext(`${sdpBlockMatch[0]}; this.buildRelayAnswerSdp = buildRelayAnswerSdp;`, sandbox);
    const sampleOffer = [
        'v=0',
        'o=- 123 2 IN IP4 127.0.0.1',
        's=-',
        't=0 0',
        'a=group:BUNDLE 0',
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
        'c=IN IP4 0.0.0.0',
        'a=ice-ufrag:localufrag',
        'a=ice-pwd:localpassword1234567890',
        'a=ice-options:trickle',
        'a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00',
        'a=setup:actpass',
        'a=mid:0',
        'a=sctp-port:5000',
        'a=max-message-size:262144',
        'a=candidate:1 1 udp 2122260223 192.168.1.2 54321 typ host',
        'a=end-of-candidates',
        '',
    ].join('\r\n');
    const ans = sandbox.buildRelayAnswerSdp(sampleOffer, {
        ip: '157.240.22.53',
        port: 3478,
        iceUfrag: 'relayUfrag',
        icePwd: 'relayPwdSecret123456',
    });
    assert.match(ans, /a=fingerprint:sha-256 F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68/, 'Uses WhatsApp fixed relay SHA-256 fingerprint');
    assert.doesNotMatch(ans, /11:22:33:44/, 'Never echoes browser local offer fingerprint');
    assert.match(ans, /\r\na=setup:passive\r\n/, 'Uses a=setup:passive matching WhatsApp relay DTLS role');
    assert.doesNotMatch(ans, /a=setup:active/, 'Never sets a=setup:active');
    assert.match(ans, /\r\na=max-message-size:1500\r\n/, 'Rewrites max-message-size to 1500');
    assert.doesNotMatch(ans, /a=ice-options:/, 'Strips a=ice-options:');
    assert.doesNotMatch(ans, /192\.168\.1\.2/, 'Strips browser local candidates');
    assert.match(ans, /a=candidate:2 1 udp 2122262783 157\.240\.22\.53 3478 typ host generation 0 network-cost 5/, 'Includes advertised relay port candidate');
    assert.match(ans, /a=candidate:3 1 udp 2122262782 157\.240\.22\.53 3480 typ host generation 0 network-cost 5/, 'Includes port 3480 fallback candidate');
});

test('44. Official WhatsApp Voice Note Parity: real audio-synced tiny waveform (extractWaveform + /api/waveform + SQLite meta), sender PP + mic badge, speed pill & scrubber dot', async () => {
    const vm = require('vm');
    const { extractWaveform, slimMessage } = require('../src/webchat/webChatText');

    // 1) extractWaveform normalizes every protobuf/JSON/SQLite waveform representation
    const sampleBytes = [0, 0, 1, 2, 0, 0, 68, 92, 40, 0, 0];
    assert.deepEqual(extractWaveform(Buffer.from(sampleBytes)), sampleBytes, 'Buffer waveform');
    assert.deepEqual(extractWaveform(Uint8Array.from(sampleBytes)), sampleBytes, 'Uint8Array waveform');
    assert.deepEqual(extractWaveform(sampleBytes), sampleBytes, 'Array waveform');
    assert.deepEqual(extractWaveform({ type: 'Buffer', data: sampleBytes }), sampleBytes, 'JSON Buffer object waveform');
    assert.deepEqual(extractWaveform(Buffer.from(sampleBytes).toString('base64')), sampleBytes, 'Base64 string waveform');
    assert.deepEqual(extractWaveform({ 0: 0, 1: 15, 2: 88 }), [0, 15, 88], 'Numeric byte-map waveform');
    assert.equal(extractWaveform(null), null);
    assert.equal(extractWaveform([]), null);

    // 2) slimMessage exposes ptt flag + waveform from protobuf OR SQLite meta fallback
    const b64Wf = Buffer.from(sampleBytes).toString('base64');
    const pttDto = slimMessage({
        key: { id: 'VN1', remoteJid: '2348011112222@s.whatsapp.net', fromMe: false },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 4, waveform: b64Wf } },
    }, {});
    assert.equal(pttDto.media.ptt, true, 'PTT flag exposed on voice notes');
    assert.deepEqual(pttDto.media.waveform, sampleBytes, 'Base64 protobuf waveform decoded to numeric array');

    const metaFallbackDto = slimMessage({
        key: { id: 'VN2', remoteJid: '2348011112222@s.whatsapp.net', fromMe: true },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { audioMessage: { mimetype: 'audio/mpeg', ptt: false, seconds: 11 } },
    }, { waveform: sampleBytes });
    assert.equal(metaFallbackDto.media.ptt, false, 'Non-PTT audio distinguishes itself from voice notes');
    assert.deepEqual(metaFallbackDto.media.waveform, sampleBytes, 'SQLite meta.waveform hydrates audio without protobuf waveform');

    // 3) End-to-end POST /api/voice + GET /api/waveform persists computed waveform into SQLite meta & /api/messages
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-vn-parity-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });
    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348099988844';
        const peer = '2348012345678@s.whatsapp.net';
        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'test-password-44' },
        });
        assert.equal(pairRes.status, 200);
        const sock = mock.sockets.get(phone);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
        const origSend = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, opts) => {
            if (content?.audio) {
                return {
                    key: { id: 'VOICE_PARITY_1', remoteJid: jid, fromMe: true },
                    messageTimestamp: Math.floor(Date.now() / 1000),
                    // Deliberately omit protobuf waveform here to verify SQLite meta.waveform hydration!
                    message: {
                        audioMessage: {
                            mimetype: content.mimetype || 'audio/ogg; codecs=opus',
                            ptt: !!content.ptt,
                            seconds: content.seconds || 1,
                        },
                    },
                };
            }
            return origSend(jid, content, opts);
        };
        sock.ev.emit('connection.update', { connection: 'open' });
        const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } });
        const cookie = claim.cookie;
        await new Promise((r) => setTimeout(r, 60));

        // Build a tiny real 1-second silent + 440Hz beep WAV so ffmpeg extracts a genuine peak!
        const sr = 16000;
        const samples = sr;
        const wav = Buffer.alloc(44 + samples * 2);
        wav.write('RIFF', 0);
        wav.writeUInt32LE(36 + samples * 2, 4);
        wav.write('WAVEfmt ', 8);
        wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20); // PCM
        wav.writeUInt16LE(1, 22); // mono
        wav.writeUInt32LE(sr, 24);
        wav.writeUInt32LE(sr * 2, 28);
        wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34);
        wav.write('data', 36);
        wav.writeUInt32LE(samples * 2, 40);
        // Silence for first 80%, loud tone in final 20% (like user's 0:04 voice note!)
        for (let i = Math.floor(samples * 0.8); i < samples; i++) {
            const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 24000);
            wav.writeInt16LE(v, 44 + i * 2);
        }

        // Send via POST /api/voice and confirm response returns real 64-bar waveform
        const voiceRes = await reqJson(base, '/api/voice', {
            method: 'POST',
            cookie,
            body: { jid: peer, audio: wav.toString('base64') },
        });
        assert.equal(voiceRes.status, 200, `POST /api/voice ok: ${JSON.stringify(voiceRes.json)}`);
        assert.ok(Array.isArray(voiceRes.json.waveform) && voiceRes.json.waveform.length === 64, 'POST /api/voice returns 64-bar real waveform');
        assert.equal(voiceRes.json.waveform[2], 0, 'Leading silence stays 0 in real waveform');
        assert.ok(Math.max(...voiceRes.json.waveform.slice(50)) > 40, 'Final tone spike captured in real waveform');

        // GET /api/waveform serves persisted real waveform immediately
        const wfRes = await reqJson(base, `/api/waveform?jid=${encodeURIComponent(peer)}&id=${encodeURIComponent(voiceRes.json.id)}`, { cookie });
        assert.equal(wfRes.status, 200);
        assert.deepEqual(wfRes.json.waveform, voiceRes.json.waveform, 'GET /api/waveform returns exact persisted 64-bar waveform');

        // /api/messages serves the real waveform + ptt=true
        const msgRes = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peer)}`, { cookie });
        const sentRow = (msgRes.json.messages || []).find((m) => m.id === voiceRes.json.id);
        assert.ok(sentRow && sentRow.media, 'Sent voice note appears in /api/messages');
        assert.equal(sentRow.media.ptt, true);
        assert.deepEqual(sentRow.media.waveform, voiceRes.json.waveform, '/api/messages carries real 64-bar waveform');

        // 4) Frontend tiny-wave perceptual sizing, PP + mic badge, speed pill & live mic recorder peaks
        const msgJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'js', 'messages.js'), 'utf8');
        const compCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'css', 'components.css'), 'utf8');
        const composerJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'js', 'composer.js'), 'utf8');

        assert.doesNotMatch(msgJs, /20 \+ \(\(i \* 37 \+ 13\) % 70\)/, 'Fake sawtooth waveform generator completely removed');
        assert.match(msgJs, /voice-avatar-slot/, 'Voice note renders sender avatar slot');
        assert.match(msgJs, /voice-mic-badge/, 'Voice note renders WhatsApp mic badge overlay on PP');
        assert.match(msgJs, /voice-speed-btn/, 'Voice note renders 1x/1.5x/2x playback speed pill');
        assert.match(msgJs, /voice-thumb/, 'Voice note renders circular scrubber dot');
        assert.match(msgJs, /\/api\/waveform\?jid=/, 'Voice note falls back to /api/waveform when browser cannot decode OGG');
        assert.match(compCss, /background:\s*var\(--bg-bubble-me\)/, 'Outgoing mic halo blends cleanly with --bg-bubble-me');
        assert.match(compCss, /background:\s*var\(--bg-bubble-them\)/, 'Incoming mic halo blends cleanly with --bg-bubble-them');
        assert.match(compCss, /:not\(\.voice-speed-btn\)/, 'Global button[class*="-btn"] padding rule excludes .voice-speed-btn');
        assert.match(compCss, /\.voice-speed-btn\s*\{[^}]*white-space:\s*nowrap/s, '.voice-speed-btn keeps 1x/1.5x/2x on a single horizontal line');
        assert.match(composerJs, /resamplePeaksToWaveform/, 'Composer samples live mic peaks for instant optimistic waveform');

        const fnMatch = msgJs.match(/function computeVoiceBarHeightsPx[\s\S]*?\n\}/);
        assert.ok(fnMatch, 'Found computeVoiceBarHeightsPx');
        const sb = { VOICE_BAR_COUNT: 42 };
        vm.runInNewContext(`${fnMatch[0]}; this.computeVoiceBarHeightsPx = computeVoiceBarHeightsPx;`, sb);
        const barHeights = sb.computeVoiceBarHeightsPx(voiceRes.json.waveform, 42);
        assert.equal(barHeights.length, 42);
        assert.equal(barHeights[0], 2.5, 'Silent beginning renders as tiny 2.5px WhatsApp dot');
        assert.equal(barHeights[15], 2.5, 'Silent middle renders as tiny 2.5px WhatsApp dot');
        assert.ok(Math.max(...barHeights.slice(33)) >= 20, 'Real audio spike rises tall and crisp at end');
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('45. Instant 0ms SSE Live Messages (liveMsg + chatPatch), All-Chat Preloader (/api/chats/preload) & Official WhatsApp Web Segmented Status Ring', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-live-preload-ring-'));
    const mock = createMockSocketFactory();
    const srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        maxSessions: 5,
        socketFactory: mock.factory,
        silent: true,
    });
    try {
        const base = `http://127.0.0.1:${srv.port}`;
        const phone = '2348099988845';
        const israel = '2348011122233@s.whatsapp.net';
        const wifey = '2348022233344@s.whatsapp.net';
        const lord = '2348033344455@s.whatsapp.net';

        const pairRes = await reqJson(base, '/api/hub/pair', {
            method: 'POST',
            body: { phone, password: 'test-password-45' },
        });
        assert.equal(pairRes.status, 200);
        const sock = mock.sockets.get(phone);
        sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'impeccable✌️😎' };
        sock.ev.emit('connection.update', { connection: 'open' });
        const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } });
        const cookie = claim.cookie;
        await new Promise((r) => setTimeout(r, 60));

        const nowSec = Math.floor(Date.now() / 1000);
        // Seed initial messages across 3 chats
        sock.ev.emit('messages.upsert', {
            type: 'notify',
            messages: [
                { key: { id: 'MSG_ISRAEL_1', remoteJid: israel, fromMe: false }, pushName: 'Israel', messageTimestamp: nowSec - 120, message: { conversation: 'Hi' } },
                { key: { id: 'MSG_WIFEY_1', remoteJid: wifey, fromMe: false }, pushName: 'Wifey', messageTimestamp: nowSec - 90, message: { conversation: 'Okay' } },
                { key: { id: 'MSG_LORD_1', remoteJid: lord, fromMe: false }, pushName: '☆supreme Lord', messageTimestamp: nowSec - 60, message: { conversation: 'okay' } },
            ],
        });
        await new Promise((r) => setTimeout(r, 60));

        // 1) Open live SSE stream, warm /api/chats cache, then emit a brand-new live message ("Ok na")
        const http = require('http');
        const sseEvents = [];
        const sseReq = await new Promise((resolve, reject) => {
            const req = http.get(`${base}/api/events`, { headers: { Cookie: cookie } }, (res) => {
                let buf = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    buf += chunk;
                    let idx;
                    while ((idx = buf.indexOf('\n\n')) !== -1) {
                        const raw = buf.slice(0, idx);
                        buf = buf.slice(idx + 2);
                        const evLine = raw.split('\n').find((l) => l.startsWith('event: '));
                        const dataLine = raw.split('\n').find((l) => l.startsWith('data: '));
                        if (evLine && dataLine) {
                            try { sseEvents.push({ type: evLine.slice(7).trim(), data: JSON.parse(dataLine.slice(6)) }); } catch (_) {}
                        }
                    }
                });
                resolve({ req, res });
            });
            req.on('error', reject);
        });

        try {
            // Prime /api/chats right before emitting live message (verifies stale-250ms chatsCache bug is fixed!)
            const beforeChats = await reqJson(base, '/api/chats?limit=50', { cookie });
            assert.equal(beforeChats.status, 200);
            assert.equal(beforeChats.json.chats.find((c) => c.jid === israel)?.preview, 'Hi');

            sock.ev.emit('messages.upsert', {
                type: 'notify',
                messages: [
                    { key: { id: 'MSG_ISRAEL_2', remoteJid: israel, fromMe: false }, pushName: 'Israel', messageTimestamp: nowSec - 2, message: { conversation: 'Ok na' } },
                ],
            });
            await new Promise((r) => setTimeout(r, 80));

            const liveEv = sseEvents.find((e) => e.type === 'message' && e.data?.jid === israel && e.data?.liveMsg?.id === 'MSG_ISRAEL_2');
            assert.ok(liveEv, 'SSE event: message immediately delivers liveMsg DTO with zero HTTP round-trip');
            assert.equal(liveEv.data.liveMsg.text, 'Ok na');
            assert.equal(liveEv.data.liveMsg.fromMe, false);
            assert.ok(liveEv.data.chatPatch, 'SSE event: message also delivers instant chatPatch for chat list row');
            assert.equal(liveEv.data.chatPatch.jid, israel);
            assert.equal(liveEv.data.chatPatch.preview, 'Ok na');
            assert.equal(liveEv.data.chatPatch.unreadDelta, 1);

            // Immediate /api/chats (<250ms after prior call) must NEVER return stale 'Hi'
            const afterChats = await reqJson(base, '/api/chats?limit=50', { cookie });
            assert.equal(afterChats.status, 200);
            assert.equal(afterChats.json.chats.find((c) => c.jid === israel)?.preview, 'Ok na', '/api/chats never returns stale cached preview after storeVersion bump');

            // 2) Batch preloader GET /api/chats/preload warms ALL chats in ONE call without marking them read!
            const preloadAuto = await reqJson(base, '/api/chats/preload?limit=35', { cookie });
            assert.equal(preloadAuto.status, 200);
            assert.equal(preloadAuto.json.ok, true);
            assert.ok(preloadAuto.json.threads[israel], 'Preloader includes Israel thread');
            assert.ok(preloadAuto.json.threads[wifey], 'Preloader includes Wifey thread');
            assert.ok(preloadAuto.json.threads[lord], 'Preloader includes ☆supreme Lord thread');
            assert.equal(preloadAuto.json.threads[israel].messages.some((m) => m.id === 'MSG_ISRAEL_2' && m.text === 'Ok na'), true);

            const unreadAfterPreload = await reqJson(base, '/api/chats?limit=50', { cookie });
            assert.ok((unreadAfterPreload.json.chats.find((c) => c.jid === israel)?.unread || 0) >= 2, 'Preloading chats NEVER clears unread count or sends read receipts');

            // Lightweight POST /api/chat/read clears unread count cleanly
            const readRes = await reqJson(base, '/api/chat/read', { method: 'POST', cookie, body: { jid: israel } });
            assert.equal(readRes.status, 200);
            assert.equal(readRes.json.ok, true);
            const afterReadChats = await reqJson(base, '/api/chats?limit=50', { cookie });
            assert.equal(afterReadChats.json.chats.find((c) => c.jid === israel)?.unread, 0, 'POST /api/chat/read clears unread badge');

            // 3) Official WhatsApp Web Segmented Status Ring: 4 statuses (3 viewed + 1 unviewed -> [0,0,0,1])
            const inst = srv.sessionManager.getSession(phone);
            for (let i = 0; i < 3; i++) {
                sock.ev.emit('messages.upsert', {
                    type: 'notify',
                    messages: [{
                        key: { id: `ST_LORD_${i + 1}`, remoteJid: 'status@broadcast', participant: lord, fromMe: false },
                        pushName: '☆supreme Lord',
                        messageTimestamp: nowSec - 300 + i * 20,
                        message: { conversation: `Status ${i + 1}` },
                    }],
                });
            }
            await new Promise((r) => setTimeout(r, 40));
            // Mark first 3 statuses viewed up to timestamp of ST_LORD_3
            inst.chatStore.setRead('status:' + lord, (nowSec - 300 + 40) * 1000);
            // Post 4th unviewed status
            sock.ev.emit('messages.upsert', {
                type: 'notify',
                messages: [{
                    key: { id: 'ST_LORD_4', remoteJid: 'status@broadcast', participant: lord, fromMe: false },
                    pushName: '☆supreme Lord',
                    messageTimestamp: nowSec - 5,
                    message: { conversation: 'Status 4 new!' },
                }],
            });
            await new Promise((r) => setTimeout(r, 50));

            const ringChats = await reqJson(base, '/api/chats?limit=50', { cookie });
            const lordChat = ringChats.json.chats.find((c) => c.jid === lord);
            assert.ok(lordChat, 'Found ☆supreme Lord in /api/chats');
            assert.equal(lordChat.hasStatus, true);
            assert.equal(lordChat.statusViewed, false);
            assert.equal(lordChat.statusCount, 4);
            assert.equal(lordChat.statusUnread, 1);
            assert.deepStrictEqual(lordChat.statusSegments, [0, 0, 0, 1], 'Exact 4-segment ring [viewed, viewed, viewed, unviewed]');

            const ringUpdates = await reqJson(base, '/api/updates', { cookie });
            const lordSt = (ringUpdates.json.statuses || []).find((s) => s.sender === lord);
            assert.ok(lordSt, 'Found ☆supreme Lord in /api/updates');
            assert.equal(lordSt.count, 4);
            assert.equal(lordSt.unread, 1);
            assert.deepStrictEqual(lordSt.segments, [0, 0, 0, 1], '/api/updates exposes exact segments array');

            // 3b) Multi-photo burst regression (22 uncaptioned photos in 2 bursts + 1 identical fileSha256 LID echo):
            // dedupStatusItems MUST keep all 22 distinct photos (NOT collapse them into 2!) and slide-by-slide
            // /api/updates/viewed MUST mark only viewed slides gray!
            const israelPn = '2348099990001@s.whatsapp.net';
            const israelLid = '999888777666111@lid';
            sock.ev.emit('contacts.upsert', [{ id: israelPn, lid: israelLid, name: 'Israel' }]);
            sock.ev.emit('messages.upsert', {
                type: 'notify',
                messages: [{
                    key: { id: 'MSG_ISRAEL_CHAT', remoteJid: israelPn, fromMe: false },
                    pushName: 'Israel',
                    messageTimestamp: nowSec - 120,
                    message: { conversation: 'Bhhhh' },
                }],
            });
            const burst1Ts = nowSec - 100;
            const burst2Ts = nowSec - 20;
            const burstMsgs = [];
            for (let i = 0; i < 11; i++) {
                burstMsgs.push({
                    key: { id: `ST_ISR_A_${i}`, remoteJid: 'status@broadcast', participant: israelPn, fromMe: false },
                    pushName: 'Israel',
                    messageTimestamp: burst1Ts,
                    message: { imageMessage: { mimetype: 'image/jpeg', fileSha256: Buffer.from(`sha-a-${i}`), directPath: `/v/a-${i}.enc` } },
                });
            }
            // Add 1 true LID echo of ST_ISR_A_0 with identical fileSha256 -> MUST collapse!
            burstMsgs.push({
                key: { id: 'ST_ISR_A_0_LID_ECHO', remoteJid: 'status@broadcast', participant: israelLid, fromMe: false },
                pushName: 'Israel',
                messageTimestamp: burst1Ts + 1,
                message: { imageMessage: { mimetype: 'image/jpeg', fileSha256: Buffer.from('sha-a-0'), directPath: '/v/a-0.enc' } },
            });
            for (let i = 0; i < 11; i++) {
                burstMsgs.push({
                    key: { id: `ST_ISR_B_${i}`, remoteJid: 'status@broadcast', participant: israelPn, fromMe: false },
                    pushName: 'Israel',
                    messageTimestamp: burst2Ts,
                    message: { imageMessage: { mimetype: 'image/jpeg', fileSha256: Buffer.from(`sha-b-${i}`), directPath: `/v/b-${i}.enc` } },
                });
            }
            sock.ev.emit('messages.upsert', { type: 'notify', messages: burstMsgs });
            await new Promise((r) => setTimeout(r, 80));

            // View ONLY the first 11 statuses slide-by-slide via POST /api/updates/viewed
            for (let i = 0; i < 11; i++) {
                const vRes = await reqJson(base, '/api/updates/viewed', {
                    method: 'POST',
                    cookie,
                    body: { sender: israelPn, id: `ST_ISR_A_${i}` },
                });
                assert.equal(vRes.status, 200);
            }

            const burstChats = await reqJson(base, '/api/chats?limit=50', { cookie });
            const israelChat = burstChats.json.chats.find((c) => c.jid === israelPn);
            assert.ok(israelChat, 'Found Israel in /api/chats');
            assert.equal(israelChat.statusCount, 22, 'All 22 distinct burst photos preserved (only identical fileSha256 LID echo collapsed)');
            assert.equal(israelChat.statusUnread, 11, 'Slide-by-slide viewing leaves remaining 11 statuses unviewed');
            assert.deepStrictEqual(
                israelChat.statusSegments,
                [...Array(11).fill(0), ...Array(11).fill(1)],
                'Exact 22-segment ring [11 viewed gray, 11 unviewed green]'
            );

            // Revoking 1 status removes it from count immediately (22 -> 21)
            sock.ev.emit('messages.upsert', {
                type: 'notify',
                messages: [{
                    key: { id: 'REV_ISR_B_10', remoteJid: 'status@broadcast', participant: israelPn, fromMe: false },
                    messageTimestamp: nowSec - 1,
                    message: {
                        protocolMessage: {
                            type: 0,
                            key: { id: 'ST_ISR_B_10', remoteJid: 'status@broadcast', participant: israelPn, fromMe: false },
                        },
                    },
                }],
            });
            await new Promise((r) => setTimeout(r, 50));
            const afterRevChats = await reqJson(base, '/api/chats?limit=50', { cookie });
            const israelAfterRev = afterRevChats.json.chats.find((c) => c.jid === israelPn);
            assert.equal(israelAfterRev.statusCount, 21, 'Revoked status immediately removed from segmented ring count');
            assert.equal(israelAfterRev.statusUnread, 10, 'Revoked unviewed status immediately removed from unread count');

            // 4) Verify frontend modules & segmented SVG math
            const domJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'js', 'dom.js'), 'utf8');
            const msgJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'js', 'messages.js'), 'utf8');
            const chatListJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'js', 'chatList.js'), 'utf8');
            const appJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'js', 'app.js'), 'utf8');
            const compCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'webchat', 'public', 'css', 'components.css'), 'utf8');

            assert.match(domJs, /export function applyAvatarStatusRing/, 'dom.js exports applyAvatarStatusRing');
            assert.match(domJs, /wa-status-ring-svg/, 'dom.js builds segmented SVG ring');
            assert.match(domJs, /capDeg/, 'dom.js compensates for stroke-linecap="round" endcap overhang so 22+ dots never touch');
            assert.match(compCss, /\.wa-status-ring-svg/, 'CSS styles segmented WhatsApp status ring');
            assert.match(compCss, /\.chat-item \.avatar\.has-status/, 'CSS insets ringed chat-list avatar to match official WhatsApp proportions');
            assert.match(compCss, /\.wa-ring-seg\.unread/, 'CSS styles green unviewed ring segments');
            assert.match(compCss, /\.wa-ring-seg\.viewed/, 'CSS styles muted gray viewed ring segments');
            assert.match(msgJs, /export function applyLiveMessage/, 'messages.js applies SSE liveMsg in 0ms');
            assert.match(msgJs, /export function preloadAllChatThreads/, 'messages.js batch-preloads all chats');
            assert.match(msgJs, /june_web_threads_v1/, 'messages.js persists preloaded threads in IndexedDB');
            assert.match(chatListJs, /export function applyLiveChatPatch/, 'chatList.js applies SSE chatPatch in 0ms');
            assert.match(chatListJs, /shouldShowChatListStatusRing/, 'chatList.js hides all-viewed gray rings in Chats list matching web.whatsapp.com');
            assert.match(appJs, /applyLiveChatPatch\(payload\.chatPatch\)/, 'app.js wires instant chatPatch on SSE message');
            assert.match(appJs, /applyLiveMessage\(payload\.jid, payload\.liveMsg\)/, 'app.js wires instant liveMsg on SSE message');

            const normFnMatch = domJs.match(/export function normalizeStatusRingSegments[\s\S]*?\n\}/);
            assert.ok(normFnMatch, 'Found normalizeStatusRingSegments');
            const vm = require('vm');
            const sb = {};
            vm.runInNewContext(`${normFnMatch[0].replace(/^export\s+/, '')}; this.normalizeStatusRingSegments = normalizeStatusRingSegments;`, sb);
            assert.deepStrictEqual(Array.from(sb.normalizeStatusRingSegments({ segments: [0, 0, 0, 1] })), [0, 0, 0, 1]);
            assert.deepStrictEqual(Array.from(sb.normalizeStatusRingSegments({ count: 4, unread: 1 })), [0, 0, 0, 1]);
            assert.deepStrictEqual(Array.from(sb.normalizeStatusRingSegments({ count: 3, own: true })), [1, 1, 1]);
            assert.equal(sb.normalizeStatusRingSegments({ count: 22, unread: 11 }).length, 22, '22-status burst renders all 22 distinct segments');
            assert.equal(sb.normalizeStatusRingSegments({ count: 50, unread: 5 }).length, 32, 'Caps ultra-long status rings at 32 legible segments');
        } finally {
            try { sseReq.req.destroy(); } catch (_) {}
        }
    } finally {
        await srv.stop().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('46. WhatsApp Web Calling UX Parity: authentic Calling -> Ringing transition (CB:receipt & relaylatency/preaccept), voice+video fullscreen toggle, and No answer/Declined/Busy ended card', async () => {
    const { EventEmitter } = require('events');
    const vm = require('vm');
    const {
        createVoipBridge,
        extractCallSignalFromNode,
        normalizeCallEndReason,
    } = require('../src/webchat/voipBridge');

    // ── A. Unit checks for signal extraction & end-reason normalization ──
    assert.deepStrictEqual(
        extractCallSignalFromNode({
            tag: 'receipt',
            attrs: { id: 'OFFER_STZ_1', from: '2348011112222@s.whatsapp.net', type: 'offer' },
            content: [],
        }),
        {
            kind: 'receipt',
            stanzaId: 'OFFER_STZ_1',
            callId: null,
            receiptType: 'offer',
            from: '2348011112222@s.whatsapp.net',
        }
    );
    assert.deepStrictEqual(
        extractCallSignalFromNode({
            tag: 'call',
            attrs: { from: '2348011112222@s.whatsapp.net' },
            content: [{ tag: 'relaylatency', attrs: { 'call-id': 'CALL_RING_1' } }],
        }),
        {
            kind: 'ringing',
            source: 'relaylatency',
            callId: 'CALL_RING_1',
            from: '2348011112222@s.whatsapp.net',
        }
    );
    assert.deepStrictEqual(
        extractCallSignalFromNode({
            tag: 'call',
            attrs: { from: '2348011112222@s.whatsapp.net' },
            content: [{ tag: 'reject', attrs: { 'call-id': 'CALL_RING_1', reason: 'busy' } }],
        }),
        {
            kind: 'end_reason',
            source: 'reject',
            callId: 'CALL_RING_1',
            reason: 'busy',
            from: '2348011112222@s.whatsapp.net',
        }
    );

    assert.equal(normalizeCallEndReason({ wasActive: false, direction: 'outgoing', rawReason: 'ended' }), 'no_answer');
    assert.equal(normalizeCallEndReason({ wasActive: false, direction: 'outgoing', rawReason: 'ended', remoteReason: 'busy' }), 'busy');
    assert.equal(normalizeCallEndReason({ wasActive: false, direction: 'outgoing', rawReason: 'ended', remoteReason: 'reject' }), 'rejected');
    assert.equal(normalizeCallEndReason({ wasActive: false, direction: 'outgoing', rawReason: 'hangup' }), 'cancelled');
    assert.equal(normalizeCallEndReason({ wasActive: true, direction: 'outgoing', rawReason: 'hangup' }), 'ended');
    assert.equal(normalizeCallEndReason({ wasActive: false, direction: 'incoming', rawReason: 'timeout' }), 'missed');

    // ── B. Full bridge test: outgoing call transitions offering -> ringing via CB:receipt, never downgrades, broadcasts call_ended ──
    const sentFrames = [];
    const fakeWs = new EventEmitter();
    fakeWs.readyState = 1;
    fakeWs.send = (payload) => {
        if (typeof payload === 'string') sentFrames.push(JSON.parse(payload));
    };

    const mockSockWs = new EventEmitter();
    const mockSockEv = new EventEmitter();
    let installedCallHandler = null;
    const mockSock = {
        ws: mockSockWs,
        ev: mockSockEv,
        setCallStanzaHandler(fn) { installedCallHandler = fn; },
        sendNode: async () => {},
        authState: { creds: { me: { id: '2348000000000:1@s.whatsapp.net' } }, keys: { get: async () => ({}) } },
    };

    let currentMockCall = null;
    class MockCall extends EventEmitter {
        constructor(wasmCall, direction) {
            super();
            this.id = wasmCall.id;
            this.peer = wasmCall.peer;
            this.direction = direction;
            this.status = 'offering';
            this.ringingCalls = 0;
            this.state = {};
            currentMockCall = this;
        }
        ringing() {
            this.ringingCalls++;
            // Simulate baileys-voip keeping status or setting ringing
            this.status = 'ringing';
        }
        signal() {}
        refresh() {}
        async hangup() {
            this.status = 'ended';
        }
    }

    let offerHook = null;
    const endedEvents = [];
    const bridge = createVoipBridge({
        getSock: () => mockSock,
        canonicalChat: (j) => j,
        displayNameFor: () => 'Israel',
        onCallEnded: (ev) => endedEvents.push(ev),
        voipRuntimeOverride: () => ({
            Call: MockCall,
            CallStatus: { Offering: 'offering', Ringing: 'ringing', Active: 'active', Ended: 'ended' },
            AudioResource: class { constructor() { this.playbackDuration = 0; } },
            createAudioPlayer: () => ({ play() {}, stop() {} }),
            baileysMod: {
                encodeBinaryNode: (n) => Buffer.from(JSON.stringify(n)),
                decodeBinaryNode: async (b) => JSON.parse(b.toString('utf8')),
                assertMeId: () => '2348000000000:1@s.whatsapp.net',
                jidNormalizedUser: (j) => j,
                isLidUser: () => false,
                isPnUser: () => true,
                isHostedLidUser: () => false,
                isHostedPnUser: () => false,
            },
            wasm: {
                VoipEngine: class {
                    constructor(host) { this.host = host; }
                    async call(target) {
                        // Simulate outgoing <call><offer/></call> sent via host.sendNode
                        await this.host.sendNode(Buffer.from(JSON.stringify({
                            tag: 'call',
                            attrs: { id: 'STZ_OUT_1', to: target },
                            content: [{ tag: 'offer', attrs: { 'call-id': 'CALL_OUT_1' } }],
                        })));
                        return { id: 'CALL_OUT_1', peer: target };
                    }
                    async ingest() { return { ack: 'engine', notices: [], controls: [] }; }
                    disconnect() {}
                },
            },
            wasmMod: {},
            createHostOverride: null,
        }),
    });

    await bridge.attachSocket(mockSock);
    bridge.attachWs(fakeWs);
    sentFrames.length = 0;

    // 1. Place outgoing voice call -> starts in 'offering' ("Calling…")
    const placed = await bridge.placeCall('2348011112222@s.whatsapp.net', { video: false });
    assert.equal(placed.active?.status, 'offering', 'Starts in offering (Calling…) before remote device acks');

    // 1b. Self-device sender receipt must NOT falsely promote to 'ringing' while callee is offline!
    mockSockWs.emit('CB:receipt', {
        tag: 'receipt',
        attrs: { id: 'STZ_OUT_1', from: '2348000000000@s.whatsapp.net', type: 'sender' },
        content: [],
    });
    assert.equal(bridge.snapshotState().active?.status, 'offering', 'Ignores self-device sender receipt');

    // 2. Remote phone delivers <receipt id="STZ_OUT_1"> -> IMMEDIATELY promotes to 'ringing' ("Ringing…")!
    mockSockWs.emit('CB:receipt', {
        tag: 'receipt',
        attrs: { id: 'STZ_OUT_1', from: '2348011112222@s.whatsapp.net' },
        content: [],
    });
    assert.equal(bridge.snapshotState().active?.status, 'ringing', 'Promotes to ringing on offer delivery receipt');
    assert.equal(currentMockCall.ringingCalls, 1, 'Notifies Call.ringing()');

    // 3. Stale 'offering' stateChange must NOT downgrade 'ringing' back to 'offering'!
    currentMockCall.emit('stateChange', 'ringing', { status: 'offering' });
    assert.equal(bridge.snapshotState().active?.status, 'ringing', 'Never downgrades ringing back to offering');

    // 4. Remote phone sends <call><reject call-id="CALL_OUT_1" reason="busy"/> and call ends -> broadcasts call_ended with reason="busy"
    assert.ok(typeof installedCallHandler === 'function', 'Call stanza handler installed');
    await installedCallHandler({
        tag: 'call',
        attrs: { from: '2348011112222@s.whatsapp.net' },
        content: [{ tag: 'reject', attrs: { 'call-id': 'CALL_OUT_1', reason: 'busy' } }],
    });
    currentMockCall.emit('stateChange', 'ringing', { status: 'ended', reason: 'ended' });

    const callEndedMsg = sentFrames.find((m) => m.type === 'call_ended');
    assert.ok(callEndedMsg, 'Broadcasts call_ended over /ws/call');
    assert.equal(callEndedMsg.reason, 'busy', 'Preserves remote busy termination reason');
    assert.equal(callEndedMsg.name, 'Israel');
    assert.equal(endedEvents[0]?.reason, 'busy');

    // 5. Second outgoing call promoted via <call><relaylatency> stanza & ends unanswered -> reason="no_answer"
    sentFrames.length = 0;
    await bridge.placeCall('2348011112222@s.whatsapp.net', { video: false });
    assert.equal(bridge.snapshotState().active?.status, 'offering');
    await installedCallHandler({
        tag: 'call',
        attrs: { from: '2348011112222@s.whatsapp.net' },
        content: [{ tag: 'relaylatency', attrs: { 'call-id': 'CALL_OUT_1' } }],
    });
    assert.equal(bridge.snapshotState().active?.status, 'ringing', 'Promotes to ringing on <relaylatency> too');
    currentMockCall.emit('stateChange', 'ringing', { status: 'ended', reason: 'timeout' });
    const noAnswerMsg = sentFrames.find((m) => m.type === 'call_ended');
    assert.equal(noAnswerMsg?.reason, 'no_answer', 'Unanswered outgoing call reports no_answer');
    await bridge.destroy();

    // ── C. Frontend Calling UX & Markup Parity Checks ──
    const html = fs.readFileSync(path.join(__dirname, '../src/webchat/public/index.html'), 'utf8');
    const voipJs = fs.readFileSync(path.join(__dirname, '../src/webchat/public/js/voip.js'), 'utf8');
    const iconsJs = fs.readFileSync(path.join(__dirname, '../src/webchat/public/js/icons.js'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '../src/webchat/public/css/components.css'), 'utf8');

    // Expand button must be inside .voip-act-controls (visible for BOTH voice AND video calls!)
    const controlsBlock = html.match(/<div class="voip-act-controls">[\s\S]*?<\/div>/)?.[0] || '';
    assert.match(controlsBlock, /id="voip-act-expand"/, 'Expand-to-fullscreen button sits in main control bar for voice + video calls');
    assert.match(controlsBlock, /id="voip-act-more"/, '3-dot device/options menu button sits in main control bar');
    assert.match(html, /id="voip-voice-stage"/, 'Full-screen voice stage exists in index.html');
    assert.match(html, /id="voip-act-collapse"/, 'Full-screen minimize/collapse button exists');
    assert.match(html, /id="voip-ended-card"/, 'Official ended-call dark card exists');
    assert.match(html, /id="voip-ended-close"/, 'Ended-call card has top-right X dismiss button');
    assert.doesNotMatch(voipJs, /if\s*\(!showVideoStage\s*&&\s*videoExpanded\)/, 'Voice calls are never blocked from full-screen expansion');
    assert.match(voipJs, /function startRingback/, 'Outgoing ringback synthesizer present');
    assert.match(iconsJs, /micOff:/, 'micOff icon defined');
    assert.match(iconsJs, /callVideoOff:/, 'callVideoOff icon defined');
    assert.match(iconsJs, /callHangup:/, 'callHangup icon defined');
    assert.match(css, /\.voip-ended-card\s*\{/, 'Ended-call card styled in components.css');
    assert.match(css, /\.voip-voice-stage\s*\{/, 'Full-screen voice stage styled in components.css');
    assert.match(css, /@keyframes voipVoiceRipple/, 'Voice ringing ripple animation present');

    // Evaluate formatCallEndedCopy & statusLabelForActive directly
    const copyFn = voipJs.match(/export function formatCallEndedCopy[\s\S]*?\n\}/)?.[0];
    const clockFn = voipJs.match(/function formatCallClock[\s\S]*?\n\}/)?.[0];
    const statusFn = voipJs.match(/export function statusLabelForActive[\s\S]*?\n\}/)?.[0];
    assert.ok(copyFn && clockFn && statusFn, 'Found exported voip.js helpers');
    const sb = {};
    vm.runInNewContext(
        `${clockFn}\n${copyFn.replace(/^export\s+/, '')}\n${statusFn.replace(/^export\s+/, '')}\nthis.formatCallEndedCopy = formatCallEndedCopy; this.statusLabelForActive = statusLabelForActive;`,
        sb
    );
    assert.equal(sb.statusLabelForActive({ status: 'offering' }), 'Calling…');
    assert.equal(sb.statusLabelForActive({ status: 'ringing' }), 'Ringing…');
    assert.equal(sb.formatCallEndedCopy({ reason: 'no_answer', name: 'Israel' }).title, 'No answer');
    assert.equal(sb.formatCallEndedCopy({ reason: 'rejected', name: 'Israel' }).title, 'Declined');
    assert.equal(sb.formatCallEndedCopy({ reason: 'busy', name: 'Israel' }).title, 'Busy');
    assert.equal(sb.formatCallEndedCopy({ reason: 'answered_elsewhere' }).title, 'Answered on another device');
    assert.deepStrictEqual(
        {
            title: sb.formatCallEndedCopy({ wasActive: true, durationSecs: 42 }).title,
            sub: sb.formatCallEndedCopy({ wasActive: true, durationSecs: 42 }).sub,
        },
        { title: 'Call ended', sub: '00:42' }
    );
});

test('47. Self-DM & Rapid Bot Command Ordering: monotonic seq (RAM + SQLite ON CONFLICT rowid preservation) + causal quote repair never renders bot replies above commands', async () => {
    const vm = require('vm');
    const { createMessageStore } = require('../src/messageStore');
    const { createWebChatStore } = require('../src/webchat/webChatStore');
    const { sortMessageDtos } = require('../src/webchat/webChatText');

    // ── A. RAM messageStore preserves first-seen order & seq even when POST /api/send re-stores the command AFTER bot reply ──
    const selfJid = '2348099990000@s.whatsapp.net';
    const ram = createMessageStore({ maxChats: 20, maxPerChat: 50 });
    const sameSec = Math.floor(Date.now() / 1000);
    // Deliberately hostile lexicographical IDs: command ID > reply ID (3EB0FFFF > 3EB00001)
    const cmdMsg = { key: { remoteJid: selfJid, id: '3EB0FFFF11111111', fromMe: true }, message: { conversation: '.ping' }, messageTimestamp: sameSec };
    const replyMsg = { key: { remoteJid: selfJid, id: '3EB0000122222222', fromMe: true }, message: { conversation: '🔹 June Mini Web speed: 10 ms' }, messageTimestamp: sameSec };
    ram.storeMessage(selfJid, cmdMsg);
    ram.storeMessage(selfJid, replyMsg);
    // Simulate POST /api/send re-storing `sent` AFTER messages.upsert + miniBot already stored `replyMsg`!
    ram.storeMessage(selfJid, cmdMsg);

    assert.ok(ram.getSeq(cmdMsg.key.id) > 0 && ram.getSeq(cmdMsg.key.id) < ram.getSeq(replyMsg.key.id), 'RAM seq preserves first-seen command < reply');
    assert.deepStrictEqual(Array.from(ram.messages.get(selfJid).keys()), [cmdMsg.key.id, replyMsg.key.id], 'Re-storing cmdMsg updates in place without moving it behind replyMsg');

    // ── B. SQLite webChatStore ON CONFLICT DO UPDATE preserves original rowid across re-log ──
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-order-'));
    try {
        const dbStore = createWebChatStore({
            dbPath: path.join(tmpDir, 'webchat.sqlite'),
            phonebookPath: path.join(tmpDir, 'phonebook.json'),
            log: () => {},
        });
        await dbStore.ready;
        dbStore.logMessage(cmdMsg);
        dbStore.logMessage(replyMsg);
        dbStore.logMessage(cmdMsg); // re-log from POST /api/send!

        const rows = dbStore.pageBefore([selfJid], Number.MAX_SAFE_INTEGER, 10);
        assert.deepStrictEqual(rows.map((r) => r.id), [cmdMsg.key.id, replyMsg.key.id], 'SQLite pageBefore keeps command strictly before reply');
        assert.ok(rows[0].seq > 0 && rows[0].seq < rows[1].seq, 'SQLite rowid seq preserved via ON CONFLICT DO UPDATE');
        const seqMap = dbStore.getMsgSeqs([selfJid], [cmdMsg.key.id, replyMsg.key.id]);
        assert.ok(seqMap.get(cmdMsg.key.id) < seqMap.get(replyMsg.key.id), 'getMsgSeqs returns true chronological rowid order');
        dbStore.close();

        // ── C. sortMessageDtos: seq ordering + causal quote repair for pre-existing reversed SQLite rows ──
        const sameTsMs = sameSec * 1000;
        const sortedBySeq = sortMessageDtos([
            { id: '3EB00001', ts: sameTsMs, seq: 2, text: '🔹 June Mini Web speed: 10 ms' },
            { id: '3EB0FFFF', ts: sameTsMs, seq: 1, text: '.ping' },
        ]);
        assert.deepStrictEqual(sortedBySeq.map((m) => m.text), ['.ping', '🔹 June Mini Web speed: 10 ms'], 'Same-second unquoted edited reply sorts after command via seq');

        // Pre-existing DB rows where reply had LOWER id AND LOWER seq (from old INSERT OR REPLACE bug!)
        const legacyReversed = [
            { id: '3EB00001', ts: sameTsMs, seq: 10, text: 'Message sending disabled.', quoted: { id: '3EB0AAAA' } },
            { id: '3EB0AAAA', ts: sameTsMs, seq: 11, text: '.anticallmsg off' },
            { id: '3EB00002', ts: sameTsMs + 2000, seq: 20, text: 'Running on Pterodactyl', quoted: { id: '3EB0BBBB' } },
            { id: '3EB0BBBB', ts: sameTsMs + 2000, seq: 21, text: '.up' },
            { id: '3EB00003', ts: sameTsMs + 60000, seq: 30, text: 'Anti-Call: Decline Mode', quoted: { id: '3EB0CCCC' } },
            { id: '3EB0CCCC', ts: sameTsMs + 60000, seq: 31, text: '.anticall decline' },
        ];
        const healed = sortMessageDtos(legacyReversed);
        assert.deepStrictEqual(
            healed.map((m) => m.text),
            [
                '.anticallmsg off',
                'Message sending disabled.',
                '.up',
                'Running on Pterodactyl',
                '.anticall decline',
                'Anti-Call: Decline Mode',
            ],
            'Causal quote repair automatically heals pre-existing reversed command/reply pairs'
        );

        // Verify browser messages.js exports identical sortMessageDtos
        const msgJs = fs.readFileSync(path.join(__dirname, '../src/webchat/public/js/messages.js'), 'utf8');
        const fnMatch = msgJs.match(/export function sortMessageDtos\(list\)[\s\S]*?\n\}/);
        assert.ok(fnMatch, 'messages.js exports sortMessageDtos');
        const sb = {};
        vm.runInNewContext(`${fnMatch[0].replace(/^export\s+/, '')}\nthis.sortMessageDtos = sortMessageDtos;`, sb);
        assert.deepStrictEqual(
            sb.sortMessageDtos(legacyReversed).map((m) => m.text),
            healed.map((m) => m.text),
            'Frontend sortMessageDtos matches backend identically'
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('48. In-Chat Deleted Message & Sticker Recovery: preserves raw sticker/text across revokes + tap-to-recover UI helpers', async () => {
    const vm = require('vm');
    const { createMessageStore } = require('../src/messageStore');
    const { createWebChatStore } = require('../src/webchat/webChatStore');
    const { slimMessage } = require('../src/webchat/webChatText');

    const jid = '2348011112222@s.whatsapp.net';
    const ram = createMessageStore({ maxChats: 20, maxPerChat: 50 });
    const tsSec = Math.floor(Date.now() / 1000);
    const stickerMsg = {
        key: { remoteJid: jid, id: '3EB0STICKER0001', fromMe: false },
        message: {
            stickerMessage: {
                url: 'https://mmg.whatsapp.net/o1/v/t62.15575-24/fake',
                mimetype: 'image/webp',
                mediaKey: Buffer.alloc(32, 7),
                directPath: '/o1/v/t62.15575-24/fake',
                fileLength: 12345,
            },
        },
        messageTimestamp: tsSec,
        pushName: 'Ayomide',
    };
    const textMsg = {
        key: { remoteJid: jid, id: '3EB0TEXT0000002', fromMe: false },
        message: { conversation: 'Secret message before delete' },
        messageTimestamp: tsSec + 1,
        pushName: 'Ayomide',
    };

    // 1. RAM store keeps rich sticker body even if a revoke stub arrives later for the same ID
    ram.storeMessage(jid, stickerMsg);
    ram.storeMessage(jid, { key: { remoteJid: jid, id: '3EB0STICKER0001', fromMe: false }, message: null, messageStubType: 1, messageTimestamp: tsSec });
    assert.ok(ram.messages.get(jid).get('3EB0STICKER0001')?.message?.stickerMessage, 'RAM store preserves captured stickerMessage against empty revoke stub');

    // 2. SQLite preserves raw sticker + original text across markIndexDeleted & revoke stub re-log
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-recover-'));
    try {
        const dbStore = createWebChatStore({
            dbPath: path.join(tmpDir, 'webchat.sqlite'),
            phonebookPath: path.join(tmpDir, 'phonebook.json'),
            log: () => {},
        });
        await dbStore.ready;
        dbStore.logMessage(stickerMsg);
        dbStore.logMessage(textMsg);
        dbStore.setMsgMeta(jid, '3EB0STICKER0001', { deleted: true });
        dbStore.markIndexDeleted(jid, '3EB0STICKER0001');
        dbStore.setMsgMeta(jid, '3EB0TEXT0000002', { deleted: true });
        dbStore.markIndexDeleted(jid, '3EB0TEXT0000002');
        // Simulate a HistorySync revoke stub arriving later for the deleted text
        dbStore.logMessage({ key: { remoteJid: jid, id: '3EB0TEXT0000002', fromMe: false }, message: null, messageStubType: 1, messageTimestamp: tsSec + 1 });

        const rawSticker = dbStore.getRaw(jid, '3EB0STICKER0001');
        assert.ok(rawSticker?.message?.stickerMessage, 'webchat_raw keeps full deleted stickerMessage');
        const dto = slimMessage(rawSticker, dbStore.getMsgMeta(jid, '3EB0STICKER0001'));
        assert.strictEqual(dto.deleted, true);
        assert.strictEqual(dto.media?.kind, 'sticker');

        const pageRows = dbStore.pageBefore([jid], Number.MAX_SAFE_INTEGER, 10);
        const textRow = pageRows.find((r) => r.id === '3EB0TEXT0000002');
        assert.strictEqual(textRow?.text, 'Secret message before delete', 'Revoke stub text never overwrites captured original text');
        assert.ok(dbStore.getRawByMsgId('3EB0STICKER0001')?.message?.stickerMessage, 'getRawByMsgId finds deleted sticker across LID/PN aliases');
        dbStore.close();

        // 3. Full HTTP GET /api/messages integration test (including enrichQuotedNames + post-restart SQLite reload!)
        const srvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-recover-http-'));
        const mock = createMockSocketFactory();
        const phone = '2348099887766';
        const srv = await startServer({
            port: 0,
            host: '127.0.0.1',
            dataDir: srvDir,
            maxSessions: 5,
            socketFactory: mock.factory,
            silent: true,
        });
        try {
            const base = `http://127.0.0.1:${srv.port}`;
            const pairRes = await reqJson(base, '/api/hub/pair', {
                method: 'POST',
                body: { phone, password: 'test-password-48' },
            });
            assert.strictEqual(pairRes.status, 200);
            const sock = mock.sockets.get(phone);
            sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Owner' };
            sock.ev.emit('connection.update', { connection: 'open' });
            const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } });
            const cookie = claim.cookie;
            await new Promise((r) => setTimeout(r, 60));
            const peerJid = '2348011112222@s.whatsapp.net';

            sock.ev.emit('messages.upsert', {
                type: 'notify',
                messages: [
                    { ...stickerMsg, key: { ...stickerMsg.key, remoteJid: peerJid } },
                    { ...textMsg, key: { ...textMsg.key, remoteJid: peerJid } },
                ],
            });
            await new Promise((r) => setTimeout(r, 80));
            // Revoke both for everyone
            sock.ev.emit('messages.update', [
                { key: { remoteJid: peerJid, id: '3EB0STICKER0001', fromMe: false }, update: { message: null, messageStubType: 1 } },
                { key: { remoteJid: peerJid, id: '3EB0TEXT0000002', fromMe: false }, update: { message: null, messageStubType: 1 } },
            ]);
            await new Promise((r) => setTimeout(r, 80));
            // Clear RAM store to simulate a full VPS restart (served strictly from SQLite webchat_raw + webchat_messages!)
            srv.sessionManager.getSession(phone)?.store?.clear?.();

            const res = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peerJid)}&limit=50`, { cookie });
            assert.strictEqual(res.status, 200);
            const apiSticker = (res.json.messages || []).find((m) => m.id === '3EB0STICKER0001');
            const apiText = (res.json.messages || []).find((m) => m.id === '3EB0TEXT0000002');
            assert.strictEqual(apiSticker?.deleted, true);
            assert.strictEqual(apiSticker?.text, 'This message was deleted', 'Top-level deleted text remains masked by default');
            assert.strictEqual(apiSticker?.media, null, 'Top-level deleted media remains masked by default');
            assert.strictEqual(apiSticker?.recovered?.media?.kind, 'sticker', 'GET /api/messages preserves deleted sticker in dto.recovered');
            assert.strictEqual(apiText?.deleted, true);
            assert.strictEqual(apiText?.text, 'This message was deleted');
            assert.strictEqual(apiText?.recovered?.text, 'Secret message before delete', 'GET /api/messages preserves deleted text in dto.recovered');

            // 4. Frontend helpers on the ACTUAL HTTP DTO returned by /api/messages
            const msgJs = fs.readFileSync(path.join(__dirname, '../src/webchat/public/js/messages.js'), 'utf8');
            const fn1 = msgJs.match(/export function hasRecoverableDeletedContent\(m\)[\s\S]*?\n\}/);
            const fn2 = msgJs.match(/export function deletedRecoveryLabel\(m\)[\s\S]*?\n\}/);
            assert.ok(fn1 && fn2, 'messages.js exports recovery helpers');
            const sb = {};
            vm.runInNewContext(
                `${fn1[0].replace(/^export\s+/, '')}\n${fn2[0].replace(/^export\s+/, '')}\nthis.hasRecoverableDeletedContent = hasRecoverableDeletedContent; this.deletedRecoveryLabel = deletedRecoveryLabel;`,
                sb
            );

            assert.strictEqual(sb.hasRecoverableDeletedContent(apiSticker), true, 'HTTP deleted sticker DTO is recoverable');
            assert.strictEqual(sb.deletedRecoveryLabel(apiSticker), 'Recover sticker');
            assert.strictEqual(sb.hasRecoverableDeletedContent(apiText), true, 'HTTP deleted text DTO is recoverable');
            assert.strictEqual(sb.deletedRecoveryLabel(apiText), 'Recover message');
            assert.strictEqual(sb.hasRecoverableDeletedContent({ deleted: true, text: 'This message was deleted' }), false, 'Uncaptured revoke-only stub is not flagged recoverable');
            assert.strictEqual(sb.hasRecoverableDeletedContent({ deleted: false, text: 'Normal' }), false);

            assert.ok(msgJs.includes('m.recovered = {'), 'applyLiveMessageDelete snapshots captured content into m.recovered');
            assert.ok(msgJs.includes('&id=${encodeURIComponent(actM.id)}&download=1'), 'Download context action uses /api/media?jid=...&id=...&download=1');
        } finally {
            await srv.stop().catch(() => {});
            fs.rmSync(srvDir, { recursive: true, force: true });
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('49. High-Density 50+ User Worker Profile: lean SQLite cache/WAL, 30d raw prune, bounded Baileys LRU+TTL cache & idle session RAM sweeper', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-hd49-'));
    try {
        const { createConfig } = require('../src/config');
        const { openWebChatDb } = require('../src/webchat/sqliteDriver');
        const { createWebChatStore } = require('../src/webchat/webChatStore');
        const { createMessageStore } = require('../src/messageStore');
        const { createBoundedTtlCache } = require('../src/sessionManager');

        // 1. Config highDensity auto-profile at maxSessions >= 25 vs normal (< 25)
        const hdCfg = createConfig({ dataDir: path.join(tmpDir, 'cfg-hd'), maxSessions: 50, smallBox: false });
        assert.strictEqual(hdCfg.highDensity, true, 'maxSessions=50 enables highDensity automatically');
        assert.strictEqual(hdCfg.sqliteCacheKb, 1536);
        assert.strictEqual(hdCfg.maxRamChatsPerUser, 60);
        assert.strictEqual(hdCfg.maxRamMsgsPerChat, 60);
        assert.strictEqual(hdCfg.mediaCacheBytesPerUser, 3 * 1024 * 1024);
        assert.strictEqual(hdCfg.maxConcurrentConnects, 3);
        assert.strictEqual(hdCfg.keepAliveIntervalMs, 25000);
        assert.strictEqual(hdCfg.rawPruneDays, 30);

        const normCfg = createConfig({ dataDir: path.join(tmpDir, 'cfg-norm'), maxSessions: 10, smallBox: false });
        assert.strictEqual(normCfg.highDensity, false, 'maxSessions=10 keeps normal profile');
        assert.strictEqual(normCfg.sqliteCacheKb, 2048);

        // 2. Native SQLite sets lean cache_size & bounded journal_size_limit + shrinkMemory works
        const rawDb = openWebChatDb(path.join(tmpDir, 'pragma.db'), { cacheSizeKb: 1536 });
        await rawDb.ready;
        if (rawDb.driver === 'better-sqlite3' || rawDb.driver === 'node:sqlite') {
            const cs = rawDb.pragma('cache_size');
            const csVal = Array.isArray(cs) ? cs[0]?.cache_size : cs;
            assert.strictEqual(Number(csVal), -1536, 'SQLite PRAGMA cache_size honors cacheSizeKb (-1536 KB)');
            const jl = rawDb.pragma('journal_size_limit');
            const jlVal = Array.isArray(jl) ? jl[0]?.journal_size_limit : jl;
            assert.strictEqual(Number(jlVal), 4194304, 'SQLite bounds WAL journal_size_limit to 4 MB');
        }
        assert.doesNotThrow(() => rawDb.shrinkMemory?.());
        rawDb.close();

        // 3. webChatStore.prune(30) drops >30d bulky webchat_raw while keeping 60d indexed messages + <30d raw
        const store = createWebChatStore({
            dbPath: path.join(tmpDir, 'prune.db'),
            phonebookPath: path.join(tmpDir, 'pb.json'),
            sqliteCacheKb: 1536,
        });
        await store.ready;
        const nowSec = Math.floor(Date.now() / 1000);
        const oldSec = nowSec - 60 * 86400; // 60 days ago
        const freshSec = nowSec - 5 * 86400; // 5 days ago
        const jid = '2348011223344@s.whatsapp.net';
        const oldMsg = { key: { remoteJid: jid, id: 'OLD_60D', fromMe: false }, messageTimestamp: oldSec, message: { imageMessage: { caption: 'Old 60d photo', mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/old' } } };
        const freshMsg = { key: { remoteJid: jid, id: 'FRESH_5D', fromMe: false }, messageTimestamp: freshSec, message: { stickerMessage: { mimetype: 'image/webp', url: 'https://mmg.whatsapp.net/fresh' } } };
        store.logMessage(oldMsg, jid);
        store.logMessage(freshMsg, jid);
        assert.ok(store.getRaw(jid, 'OLD_60D')?.message?.imageMessage, 'pre-prune 60d raw exists');
        assert.ok(store.getRaw(jid, 'FRESH_5D')?.message?.stickerMessage, 'pre-prune 5d raw exists');
        store.prune(30);
        assert.strictEqual(store.getRaw(jid, 'OLD_60D'), null, 'prune(30) drops 60-day-old bulky webchat_raw');
        assert.ok(store.getRaw(jid, 'FRESH_5D')?.message?.stickerMessage, 'prune(30) keeps recent 5-day webchat_raw sticker');
        const oldRows = store.pageBefore([jid], Number.MAX_SAFE_INTEGER, 20);
        assert.ok(oldRows.some((r) => r.id === 'OLD_60D'), 'prune(30) preserves 60-day-old lightweight webchat_messages search index');
        store.close();

        // 4. createMessageStore.trimIdle trims 50 chats x 40 msgs -> 20 x 20 keeping newest
        const ramStore = createMessageStore({ maxChats: 60, maxPerChat: 60 });
        for (let c = 0; c < 50; c++) {
            const cj = `2348000000${String(c).padStart(2, '0')}@s.whatsapp.net`;
            for (let m = 0; m < 40; m++) {
                ramStore.storeMessage(cj, { key: { remoteJid: cj, id: `C${c}_M${m}`, fromMe: false }, message: { conversation: `msg ${m}` } });
            }
        }
        assert.strictEqual(ramStore.messages.size, 50);
        ramStore.trimIdle({ maxChats: 20, maxPerChat: 20 });
        assert.strictEqual(ramStore.messages.size, 20, 'trimIdle caps idle chat buckets to 20');
        for (const bucket of ramStore.messages.values()) {
            assert.strictEqual(bucket.size, 20, 'trimIdle caps each kept bucket to 20 latest messages');
        }
        assert.ok(ramStore.getMessage('234800000049@s.whatsapp.net', 'C49_M39'), 'trimIdle preserves most recent chat + latest message');

        // 5. createBoundedTtlCache enforces LRU cap, TTL expiry, and Baileys mget/mset
        const cache = createBoundedTtlCache(50, 50);
        for (let i = 0; i < 70; i++) cache.set(`k${i}`, i);
        assert.strictEqual(cache._size(), 50, 'bounded cache enforces maxEntries LRU cap');
        assert.strictEqual(cache.get('k0'), undefined, 'oldest entries evicted');
        assert.strictEqual(cache.get('k69'), 69, 'newest entries retained');
        cache.mset([{ key: 'u1', value: ['dev0'] }, { key: 'u2', value: ['dev1'] }]);
        assert.deepStrictEqual(cache.mget(['u1', 'u2', 'missing']), { u1: ['dev0'], u2: ['dev1'] });
        await new Promise((r) => setTimeout(r, 70));
        assert.strictEqual(cache.get('k69'), undefined, 'entries expire after TTL');

        // 6. Live server idle trim: sheds RAM store caches while SQLite continues serving /api/messages seamlessly
        const srvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-mini-hd49-srv-'));
        const mock = createMockSocketFactory();
        const phone = '2348088776655';
        const srv = await startServer({
            port: 0,
            host: '127.0.0.1',
            dataDir: srvDir,
            maxSessions: 50,
            smallBox: false,
            socketFactory: mock.factory,
            silent: true,
        });
        try {
            const base = `http://127.0.0.1:${srv.port}`;
            const pairRes = await reqJson(base, '/api/hub/pair', {
                method: 'POST',
                body: { phone, password: 'test-password-49' },
            });
            assert.strictEqual(pairRes.status, 200);
            const sock = mock.sockets.get(phone);
            sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'HD Owner' };
            sock.ev.emit('connection.update', { connection: 'open' });
            const claim = await reqJson(base, `/api/hub/pair/${phone}`, { headers: { 'x-pair-token': pairRes.json.pairToken } });
            const cookie = claim.cookie;
            await new Promise((r) => setTimeout(r, 60));

            const peer = '2348033334444@s.whatsapp.net';
            sock.ev.emit('messages.upsert', {
                type: 'notify',
                messages: Array.from({ length: 30 }, (_, i) => ({
                    key: { remoteJid: peer, id: `HD_MSG_${i}`, fromMe: false },
                    pushName: 'Peer',
                    messageTimestamp: nowSec - (30 - i),
                    message: { conversation: `Hello #${i}` },
                })),
            });
            await new Promise((r) => setTimeout(r, 80));

            const sess = srv.sessionManager.getSession(phone);
            const trimmed = sess.webChatHandle.trimIdleCaches({ force: true });
            assert.strictEqual(trimmed, true, 'trimIdleCaches sheds idle caches when forced');
            assert.ok((sess.store.messages.get(peer)?.size || 0) <= 20, 'idle RAM bucket trimmed down to <= 20');

            // Subsequent HTTP /api/messages still returns ALL 30 messages seamlessly via SQLite!
            const res = await reqJson(base, `/api/messages?jid=${encodeURIComponent(peer)}&limit=50`, { cookie });
            assert.strictEqual(res.status, 200);
            assert.strictEqual((res.json.messages || []).length, 30, 'SQLite serves complete 30-message history seamlessly after idle RAM trim');
        } finally {
            await srv.stop().catch(() => {});
            fs.rmSync(srvDir, { recursive: true, force: true });
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});














