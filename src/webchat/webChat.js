/**
 * June-X Ultra — Web Chat server (utils/webChat.js)
 *
 * Attaches an owner-only chat page to the existing keep-alive Express server,
 * so you can read and send WhatsApp messages from a browser tab.
 *
 * Routes added:
 *   GET  /login          password login page                  (public)
 *   POST /login          password check → session cookie      (public)
 *   GET  /chat           chat UI                              (auth)
 *   GET  /api/status     connection status + logged-out flag  (auth)
 *   GET  /api/chats      recent chats (avatars, phonebook)    (auth)
 *   GET  /api/messages   messages for one chat + presence     (auth)
 *   GET  /api/search     full-text message search             (auth)
 *   GET  /api/media      download a media message             (auth)
 *   GET  /api/avatar     profile picture                      (auth)
 *   POST /api/send       send text or media (quoted replies)   (auth)
 *   POST /api/typing     "owner is typing…" presence          (auth)
 *   POST /api/react      add/remove an emoji reaction          (auth)
 *   POST /api/logout     end session                          (auth)
 *
 * Chat identity: a person's LID and PN jids are merged into one chat (the
 *   mapping is shared with the bot via utils/jidHelper.js).
 *
 * Auth: set WEB_PASSWORD in the environment. If it is not set, a random
 * password is generated at boot and printed once to the console — the chat
 * UI is never exposed without a password.
 *
 * Privacy: message bodies are never written to the console. Media is only
 * downloaded on demand, straight from the in-memory message store, and
 * cached briefly in memory (never written to disk).
 *
 * attachChatUI() returns a handle used by index.js to feed the module:
 *   { logMessage(msg), handlePresenceUpdate(id, presences),
 *     handleMessageUpdate(updates), handleReactions(list), handleReceiptUpdate(receipts),
 *     handleLidMapping(mapping) }
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const express = require('express');

let sharpMod = null;
try { sharpMod = require('sharp'); } catch (_) {}

const { spawn } = require('child_process');
const pollCrypto = require('./webChatPoll');
const { createVoipBridge } = require('./voipBridge');
const { createWebPushManager } = require('./webPush');
const {
    unwrapMessage, extractMedia, extractWaveform, slimMessage, sortMessageDtos, msgTs, STATUS, normalizeStatus,
    extractMessageStatus, cleanDisplayName, isUsernameHandle, normalizeUsernameHandle,
    applyReaction, quotedFromContext,
    quotedDescriptor, editedTextFromProtocol, digits, msgSenderOf, protoTypeOf, secretEditOf,
    messageText, mediaKindOf, isSilentRow, extractMentions, isSystemStub,
    isSystemNoticeText, normalizeStubNoticeText, forwardedNewsletterOf,
    memberLabelOf, statusMentionOf, groupInviteOf, callLogInfoOf,
    extractFirstLinkUrl, linkPreviewOf, questionInfoOf, formatMetaReactions,
    normalizeReactionEmoji, pollCreationOf, pollDto,
    isForwardedMsg, isViewOnceMsg, viewOnceInfo, viewOnceLabel, toLongNumber,
} = require('./webChatText');
const { decryptEdit } = require('./msgSecret');
const {
    proto: waProto,
    getBinaryNodeChild,
    getBinaryNodeChildren,
    generateMessageIDV2,
    extractSyncdPatches,
    decodeSyncdSnapshot,
    decodeSyncdMutations,
    downloadExternalPatch,
    newLTHashState,
} = require('@whiskeysockets/baileys');
const { createWebChatStore } = require('./webChatStore');

const PUBLIC_DIR = path.join(__dirname, 'public');
const PAGE_PATH = path.join(PUBLIC_DIR, 'index.html');
const LOGIN_PATH = path.join(PUBLIC_DIR, 'login.html');
const SESSION_COOKIE = 'june_web_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;   // 12 h
const MAX_SESSIONS = 100;
const MAX_TEXT_LEN = 4000;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;     // decoded upload cap
const MAX_GROUP_NAME_FETCHES = 25;
const MEDIA_CACHE_TTL_MS = 30 * 60 * 1000;
const MEDIA_CACHE_MAX_ENTRIES = 100;
const MEDIA_CACHE_MAX_BYTES = 200 * 1024 * 1024;
const AVATAR_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const AVATAR_MISSING_TTL_MS = 6 * 60 * 60 * 1000;
const AVATAR_CACHE_MAX = 200;
const PRESENCE_TTL_MS = 20 * 1000;
const JID_RE = /^[0-9]{5,20}@(s\.whatsapp\.net|g\.us|lid|newsletter|bot)$/;
const MSG_ID_RE = /^[A-Za-z0-9!#$%&'*+.^_|~=-]{1,128}$/;
const META_AI_DIGITS = '13135550002';
const META_AI_LID = '867051314767696@lid';
const META_AI_PN_JID = '13135550002@s.whatsapp.net';

function isMetaAiJid(jid) {
    const s = String(jid || '').trim();
    if (!s) return false;
    return digits(s) === META_AI_DIGITS || s === META_AI_LID;
}

const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>June-X · Login</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    background: radial-gradient(circle at 20% 30%, #0a0f1e, #03060c);
    font-family: 'Inter', -apple-system, 'Segoe UI', system-ui, sans-serif;
    color: #e2f0ff; height: 100vh;
    display: flex; align-items: center; justify-content: center;
  }
  .card {
    background: rgba(10, 20, 28, 0.85);
    border: 1px solid rgba(0, 255, 224, 0.2);
    box-shadow: 0 0 15px rgba(0, 255, 224, 0.2), 0 8px 20px rgba(0,0,0,0.2);
    padding: 2rem; width: 90%; max-width: 360px; text-align: center;
  }
  .brand {
    font-family: 'JetBrains Mono', monospace; font-weight: 700; font-size: 1.4rem;
    background: linear-gradient(135deg, #00ffe0, #ff6b35);
    -webkit-background-clip: text; background-clip: text; color: transparent;
    margin-bottom: 1.5rem;
  }
  input {
    width: 100%; padding: 0.7rem 0.9rem; margin-bottom: 0.8rem;
    background: rgba(0,0,0,0.35); border: 1px solid rgba(0,255,224,0.25);
    color: #e2f0ff; font-size: 0.95rem; outline: none; border-radius: 2px;
  }
  input:focus { border-color: #00ffe0; }
  button {
    width: 100%; padding: 0.7rem; cursor: pointer;
    background: rgba(0,255,224,0.12); color: #00ffe0;
    border: 1px solid rgba(0,255,224,0.4);
    font-size: 0.85rem; letter-spacing: 2px; text-transform: uppercase;
  }
  button:hover { background: rgba(0,255,224,0.22); }
  #err { color: #e94560; font-size: 0.8rem; min-height: 1.2rem; margin-top: 0.6rem; }
</style>
</head>
<body>
  <form class="card" id="form">
    <div class="brand">June-X</div>
    <input id="pw" type="password" placeholder="web password" autocomplete="current-password" autofocus>
    <button type="submit">enter</button>
    <div id="err"></div>
  </form>
<script>
document.getElementById('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('err');
  err.textContent = '';
  try {
    const r = await fetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: document.getElementById('pw').value })
    });
    if (r.ok) { window.location = '/chat'; return; }
    err.textContent = 'wrong password';
  } catch (_) {
    err.textContent = 'network error';
  }
});
</script>
</body>
</html>`;

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseCookies(req) {
    const out = {};
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
        const i = part.indexOf('=');
        if (i === -1) continue;
        const key = part.slice(0, i).trim();
        if (!key) continue;
        const val = part.slice(i + 1).trim();
        try { out[key] = decodeURIComponent(val); } catch (_) { out[key] = val; }
    }
    return out;
}

function withTimeout(promise, ms) {
    return Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => {
            const t = setTimeout(() => reject(new Error('timeout')), ms);
            t.unref?.();
        }),
    ]);
}

// Lazy require: Baileys is already loaded by index.js in production, and this
// keeps the module loadable in tests without the full Baileys dependency tree.
function isWhatsAppMediaUrl(raw) {
    try {
        const u = new URL(String(raw || ''));
        if (u.protocol !== 'https:') return false;
        const host = u.hostname.toLowerCase();
        return host === 'whatsapp.net' || host.endsWith('.whatsapp.net') ||
            host === 'whatsapp.com' || host.endsWith('.whatsapp.com') ||
            host.endsWith('.fbcdn.net');
    } catch (_) {
        return false;
    }
}

function hasValidMediaKey(mk) {
    if (!mk) return false;
    if (Buffer.isBuffer(mk)) return mk.length > 0;
    if (ArrayBuffer.isView(mk)) return mk.byteLength > 0;
    if (typeof mk === 'string') return mk.trim().length > 0;
    if (typeof mk === 'object') return Object.keys(mk).length > 0;
    return false;
}

function looksLikePlaintextMedia(buf, contentType = '', kind = '') {
    if (!buf || !buf.length) return false;
    const ct = String(contentType || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/xml')) return false;
    if (ct.startsWith('image/') || ct.startsWith('video/') || ct.startsWith('audio/') || ct === 'application/pdf') {
        return true;
    }
    if (buf.length >= 4) {
        if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
        if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
        if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true; // GIF
        if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return true; // WEBP
        if (buf.length >= 8 && buf.slice(4, 8).toString('ascii') === 'ftyp') return true; // MP4/M4A
        if (buf.slice(0, 4).toString('ascii') === 'OggS') return true; // OGG/Opus
        if (buf.slice(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return true; // MP3
        if (buf.slice(0, 4).toString('ascii') === '%PDF') return true; // PDF
        if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return true; // ZIP/OOXML
    }
    return kind === 'document' && !ct.includes('text/plain');
}

function buildPlaintextMediaUrls(content) {
    const urls = [];
    const add = (u) => {
        if (u && isWhatsAppMediaUrl(u) && !urls.includes(u)) urls.push(u);
    };
    if (typeof content?.url === 'string') add(content.url.trim());
    const dp = typeof content?.directPath === 'string' ? content.directPath.trim() : '';
    if (dp) {
        if (dp.startsWith('https://')) add(dp);
        else if (dp.startsWith('/')) {
            add('https://mmg.whatsapp.net' + dp);
            add('https://pps.whatsapp.net' + dp);
        }
    }
    const tdp = typeof content?.thumbnailDirectPath === 'string' ? content.thumbnailDirectPath.trim() : '';
    if (tdp) {
        if (tdp.startsWith('https://')) add(tdp);
        else if (tdp.startsWith('/')) {
            add('https://mmg.whatsapp.net' + tdp);
            add('https://pps.whatsapp.net' + tdp);
        }
    }
    return urls;
}

async function fetchPlaintextMedia(content, kind) {
    const urls = buildPlaintextMediaUrls(content);
    let lastErr = null;
    for (const url of urls) {
        try {
            const resp = await withTimeout(fetch(url, {
                headers: {
                    Origin: 'https://web.whatsapp.com',
                    Referer: 'https://web.whatsapp.com/',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                },
            }), 15000);
            if (!resp.ok) {
                lastErr = new Error(`HTTP ${resp.status} fetching channel media`);
                continue;
            }
            const buf = Buffer.from(await resp.arrayBuffer());
            const ct = resp.headers.get('content-type') || '';
            if (looksLikePlaintextMedia(buf, ct, kind)) return buf;
            lastErr = new Error('response was not valid plaintext media');
        } catch (err) {
            lastErr = err;
        }
    }
    throw (lastErr || new Error('no valid plaintext media URL available'));
}

async function defaultDownloadMedia(content, kind, opts = {}) {
    const hasKey = hasValidMediaKey(content?.mediaKey);
    const dp = String(content?.directPath || '');
    const rawUrl = String(content?.url || '');
    const isPlaintextPath = Boolean(
        !hasKey ||
        dp.startsWith('/o1/') ||
        dp.startsWith('/m1/') ||
        rawUrl.includes('/o1/') ||
        rawUrl.includes('/m1/')
    );

    // WhatsApp Channels (@newsletter) host media unencrypted on mmg.whatsapp.net (no mediaKey).
    if (!hasKey) {
        return fetchPlaintextMedia(content, kind);
    }

    try {
        const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
        const stream = await downloadContentFromMessage(content, kind);
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        return Buffer.concat(chunks);
    } catch (err) {
        // Fallback for channel / plaintext CDN paths that may carry a dummy or stripped mediaKey.
        if (opts?.isNewsletter || isPlaintextPath) {
            try {
                return await fetchPlaintextMedia(content, kind);
            } catch (_) {}
        }
        throw err;
    }
}

const MAX_VOICE_BYTES = 10 * 1024 * 1024;

// Run ffmpeg with stdin input and return its stdout. The binary is resolved
// by utils/ffmpegPath.js (system ffmpeg first, then the runtime-provisioned one).
function runFfmpeg(args, input) {
    // No version/configuration banner dump in stderr or user-facing errors.
    const quiet = args.includes('-hide_banner') ? args : ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args];
    const candidates = [];
    try {
        const ffmpegStatic = require('ffmpeg-static');
        if (typeof ffmpegStatic === 'string' && ffmpegStatic) {
            try { fs.accessSync(ffmpegStatic, fs.constants.X_OK); candidates.push(ffmpegStatic); } catch (_) {}
        }
    } catch (_) {}
    candidates.push('ffmpeg');
    const attempt = (bin) => new Promise((resolve, reject) => {
        let child;
        try { child = spawn(bin, quiet, { stdio: ['pipe', 'pipe', 'pipe'] }); }
        catch (e) { reject(e); return; }
        const out = [];
        let errText = '';
        let settled = false;
        const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val); } };
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (_) {}
            done(reject, new Error('audio conversion timed out'));
        }, 30000);
        child.stdout.on('data', (d) => out.push(d));
        child.stderr.on('data', (d) => { errText = (errText + d.toString()).slice(-2000); });
        child.on('error', (e) => done(reject, e));
        child.on('close', (code) => {
            if (code === 0) { done(resolve, Buffer.concat(out)); return; }
            const lines = errText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
                .filter((l) => !/^(ffmpeg version|built with|configuration:|lib(av|sw|postproc)|Copyright)/i.test(l));
            const last = lines.length ? lines[lines.length - 1].slice(0, 140) : `ffmpeg exited ${code}`;
            done(reject, new Error('ffmpeg failed: ' + last));
        });
        child.stdin.on('error', () => {});
        if (input != null) child.stdin.end(input);
        else child.stdin.end();
    });
    return (async () => {
        let lastErr = null;
        for (const bin of candidates) {
            try { return await attempt(bin); }
            catch (e) {
                lastErr = e;
                if (!['ENOENT', 'EACCES', 'ENOEXEC'].includes(e?.code)) throw e;
            }
        }
        throw lastErr || new Error('ffmpeg failed: not found');
    })();
}

// Standard Ogg CRC-32 lookup table (RFC 3533 / polynomial 0x04c11db7, MSB-first).
const OGG_CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let r = i << 24;
        for (let j = 0; j < 8; j++) {
            r = (r & 0x80000000) ? (((r << 1) ^ 0x04c11db7) >>> 0) : ((r << 1) >>> 0);
        }
        t[i] = r >>> 0;
    }
    return t;
})();

function oggCrc32(buf) {
    let crc = 0;
    for (let i = 0; i < buf.length; i++) {
        crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
    }
    return crc >>> 0;
}

// Opus TOC config -> frame size in 48 kHz samples (RFC 6716 Section 3.1 Table 2).
function opusConfigSamples48k(config) {
    if (config <= 11) {
        // SILK NB/MB/WB: 10, 20, 40, 60 ms
        return [480, 960, 1920, 2880][config & 3];
    }
    if (config <= 15) {
        // Hybrid SWB/FB: 10, 20 ms
        return (config & 1) ? 960 : 480;
    }
    // CELT NB/WB/SWB/FB: 2.5, 5, 10, 20 ms
    return [120, 240, 480, 960][config & 3];
}

function opusPacketSamples48k(pkt) {
    if (!pkt || !pkt.length) return 0;
    const toc = pkt[0];
    const frameSamples = opusConfigSamples48k(toc >> 3);
    const code = toc & 0x03;
    if (code === 0) return frameSamples;
    if (code === 1 || code === 2) return frameSamples * 2;
    if (pkt.length < 2) return frameSamples;
    const count = pkt[1] & 0x3f;
    return frameSamples * (count || 1);
}

function encodeOpusFrameLen(len) {
    if (len <= 251) return Buffer.from([len]);
    const b0 = 252 + (len & 0x03);
    const b1 = (len - 252) >> 2;
    return Buffer.from([b0, b1]);
}

function buildOggPage(packets, { hdrType = 0, granule = 0n, serial = 0x57415054, seq = 0 }) {
    const segs = [];
    for (const pkt of packets) {
        let rem = pkt.length;
        while (rem >= 255) {
            segs.push(255);
            rem -= 255;
        }
        segs.push(rem);
    }
    const bodyLen = packets.reduce((s, p) => s + p.length, 0);
    const page = Buffer.allocUnsafe(27 + segs.length + bodyLen);
    page.write('OggS', 0, 'ascii');
    page[4] = 0; // stream structure version
    page[5] = hdrType & 0xff;
    page.writeBigInt64LE(granule, 6);
    page.writeUInt32LE(serial >>> 0, 14);
    page.writeUInt32LE(seq >>> 0, 18);
    page.writeUInt32LE(0, 22); // CRC placeholder
    page[26] = segs.length;
    for (let i = 0; i < segs.length; i++) page[27 + i] = segs[i];
    let off = 27 + segs.length;
    for (const pkt of packets) {
        pkt.copy(page, off);
        off += pkt.length;
    }
    page.writeUInt32LE(oggCrc32(page), 22);
    return page;
}

function isValidOggOpus(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 47) return false;
    if (buf.subarray(0, 4).toString('ascii') !== 'OggS') return false;
    const segCount = buf[26];
    const bodyOff = 27 + segCount;
    if (bodyOff + 19 > buf.length) return false;
    return buf.subarray(bodyOff, bodyOff + 8).toString('ascii') === 'OpusHead';
}

// Repacketize an OGG/Opus voice stream to WhatsApp's native PTT wire format:
// - Clean "WhatsApp" OpusTags header (strips Lavf / container tags & chapters)
// - Consecutive same-config code-0 Opus frames packed into RFC 6716 TOC code 3
//   VBR packets (3 x 20ms = 60ms, respecting RFC 6716's 120ms & 48-frame caps)
// - Exact 48 kHz granule positions starting cleanly from preSkip (zero offset)
// - Strict Ogg CRC-32 checksums on every page
// Plays cleanly on Android, iOS, and Web WhatsApp clients.
function repacketizeOggOpusToCode3(oggBuf, framesPerPacket = 3) {
    if (!isValidOggOpus(oggBuf)) return oggBuf;
    const maxFramesCfg = Math.max(1, Math.min(48, Number(framesPerPacket) || 3));

    const packets = [];
    let serial = 0x57415054;
    let origLastGranule = 0n;
    let curChunks = [];
    let pos = 0;

    while (pos + 27 <= oggBuf.length) {
        if (oggBuf.subarray(pos, pos + 4).toString('ascii') !== 'OggS') return oggBuf;
        const hdrType = oggBuf[pos + 5];
        const granule = oggBuf.readBigInt64LE(pos + 6);
        if (pos === 0) serial = oggBuf.readUInt32LE(pos + 14);
        if (granule > 0n) origLastGranule = granule;
        const segCount = oggBuf[pos + 26];
        if (pos + 27 + segCount > oggBuf.length) return oggBuf;
        let bodyPos = pos + 27 + segCount;
        let totalBody = 0;
        for (let i = 0; i < segCount; i++) totalBody += oggBuf[pos + 27 + i];
        if (bodyPos + totalBody > oggBuf.length) return oggBuf;

        // If header does not signal packet continuation, discard any dangling partial chunk.
        if (!(hdrType & 0x01) && curChunks.length) curChunks = [];

        let segOff = bodyPos;
        for (let i = 0; i < segCount; i++) {
            const len = oggBuf[pos + 27 + i];
            if (len > 0) curChunks.push(oggBuf.subarray(segOff, segOff + len));
            segOff += len;
            if (len < 255) {
                packets.push(curChunks.length === 1 ? curChunks[0] : Buffer.concat(curChunks));
                curChunks = [];
            }
        }
        pos = bodyPos + totalBody;
    }

    if (packets.length < 3) return oggBuf;
    const opusHead = packets[0];
    const origTags = packets[1];
    if (opusHead.length < 19 || opusHead.subarray(0, 8).toString('ascii') !== 'OpusHead') return oggBuf;
    if (origTags.length < 16 || origTags.subarray(0, 8).toString('ascii') !== 'OpusTags') return oggBuf;

    const preSkip = opusHead.readUInt16LE(10);
    const audioPackets = packets.slice(2).filter((p) => p && p.length > 0);
    if (!audioPackets.length) return oggBuf;

    // Check idempotency: already all code-3 with clean "WhatsApp" tags.
    const origVendorLen = origTags.readUInt32LE(8);
    const origVendor = origTags.length >= 12 + origVendorLen
        ? origTags.subarray(12, 12 + origVendorLen).toString('utf8')
        : '';
    const origCommentCount = origTags.length >= 16 + origVendorLen
        ? origTags.readUInt32LE(12 + origVendorLen)
        : 1;
    const allAlreadyCode3 = audioPackets.every((p) => (p[0] & 0x03) === 3);
    if (allAlreadyCode3 && origVendor === 'WhatsApp' && origCommentCount === 0) {
        return oggBuf;
    }

    // Group consecutive code-0 packets sharing the same (config, stereo) TOC bits into code-3 packets.
    const repacked = [];
    let i = 0;
    while (i < audioPackets.length) {
        const pkt = audioPackets[i];
        const toc = pkt[0];
        const code = toc & 0x03;
        if (code !== 0 || pkt.length < 2 || (pkt.length - 1) > 1275) {
            repacked.push(pkt);
            i += 1;
            continue;
        }
        const tocPrefix = toc & 0xfc;
        const frameSamples = opusConfigSamples48k(toc >> 3);
        const capByDuration = Math.max(1, Math.floor(5760 / frameSamples)); // RFC 6716 120 ms cap
        const groupLimit = Math.min(maxFramesCfg, capByDuration, 48);
        const frames = [];
        while (
            i < audioPackets.length &&
            frames.length < groupLimit &&
            (audioPackets[i][0] & 0x03) === 0 &&
            (audioPackets[i][0] & 0xfc) === tocPrefix &&
            audioPackets[i].length >= 2 &&
            (audioPackets[i].length - 1) <= 1275
        ) {
            frames.push(audioPackets[i].subarray(1));
            i += 1;
        }
        const parts = [Buffer.from([tocPrefix | 0x03, 0x80 | frames.length])];
        for (let k = 0; k < frames.length - 1; k++) {
            parts.push(encodeOpusFrameLen(frames[k].length));
        }
        for (const f of frames) parts.push(f);
        repacked.push(Buffer.concat(parts));
    }

    // Build clean "WhatsApp" OpusTags packet.
    const vendorBuf = Buffer.from('WhatsApp', 'utf8');
    const opusTags = Buffer.alloc(8 + 4 + vendorBuf.length + 4);
    opusTags.write('OpusTags', 0, 'ascii');
    opusTags.writeUInt32LE(vendorBuf.length, 8);
    vendorBuf.copy(opusTags, 12);
    opusTags.writeUInt32LE(0, 12 + vendorBuf.length);

    // Emit valid RFC 7845 Ogg pages (~1s per page, max 250 lacing segments per page).
    const pages = [];
    let seq = 0;
    pages.push(buildOggPage([opusHead], { hdrType: 0x02, granule: 0n, serial, seq: seq++ }));
    pages.push(buildOggPage([opusTags], { hdrType: 0x00, granule: 0n, serial, seq: seq++ }));

    let granule = BigInt(preSkip);
    let prevPageGranule = BigInt(preSkip);
    let pagePkts = [];
    let pageSegs = 0;
    let pageSamples = 0;

    for (let idx = 0; idx < repacked.length; idx++) {
        const pkt = repacked[idx];
        const segsNeeded = Math.floor(pkt.length / 255) + 1;
        if (pagePkts.length > 0 && (pageSegs + segsNeeded > 250 || pageSamples >= 48000)) {
            pages.push(buildOggPage(pagePkts, { hdrType: 0x00, granule, serial, seq: seq++ }));
            prevPageGranule = granule;
            pagePkts = [];
            pageSegs = 0;
            pageSamples = 0;
        }
        const s48 = opusPacketSamples48k(pkt);
        pagePkts.push(pkt);
        pageSegs += segsNeeded;
        pageSamples += s48;
        granule += BigInt(s48);
    }

    if (pagePkts.length > 0) {
        let finalGranule = granule;
        // Preserve original end-trimming if valid and strictly past previous page granule.
        if (origLastGranule > prevPageGranule && origLastGranule <= granule) {
            finalGranule = origLastGranule;
        }
        pages.push(buildOggPage(pagePkts, { hdrType: 0x04, granule: finalGranule, serial, seq: seq++ }));
    }

    const out = Buffer.concat(pages);
    return isValidOggOpus(out) ? out : oggBuf;
}

// Browser recording (webm/opus, mp4/aac, ogg, wav, ...) -> WhatsApp native PTT format:
// mono 16 kHz SILK wideband OGG/Opus with TOC code-3 framing, clean "WhatsApp" tags,
// zero start offset, and exact 48 kHz granule positions + 16 kHz mono PCM for waveform.
async function defaultConvertAudio(buf) {
    const tmpBase = path.join(os.tmpdir(), `june-voice-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    const inPath = `${tmpBase}.in`;
    const outPath = `${tmpBase}.ogg`;
    await fs.promises.writeFile(inPath, buf);
    try {
        await runFfmpeg([
            '-hide_banner', '-loglevel', 'error', '-y',
            '-err_detect', 'ignore_err', '-fflags', '+discardcorrupt',
            '-i', inPath,
            '-vn', '-sn', '-dn',
            '-map_metadata', '-1', '-map_chapters', '-1',
            '-af', 'aresample=async=1:first_pts=0',
            '-ar', '16000', '-ac', '1',
            '-c:a', 'libopus',
            '-b:a', '20k',
            '-vbr', 'on',
            '-compression_level', '10',
            '-application', 'voip',
            '-frame_duration', '20',
            '-avoid_negative_ts', 'make_zero',
            '-f', 'ogg', outPath,
        ]);
        const rawOgg = await fs.promises.readFile(outPath);
        if (!isValidOggOpus(rawOgg)) {
            throw new Error('converted audio is not a valid OGG/Opus stream');
        }
        const opus = repacketizeOggOpusToCode3(rawOgg, 3);
        const pcm = await runFfmpeg([
            '-hide_banner', '-loglevel', 'error',
            '-i', inPath,
            '-vn', '-ac', '1', '-ar', '16000',
            '-f', 's16le', 'pipe:1',
        ]);
        return { opus, pcm };
    } finally {
        fs.promises.unlink(inPath).catch(() => {});
        fs.promises.unlink(outPath).catch(() => {});
    }
}

// Convert PNG/JPEG/GIF/etc. image into a 512x512 transparent WebP sticker for WhatsApp.
async function convertToWebpSticker(buf) {
    return runFfmpeg([
        '-hide_banner', '-loglevel', 'error',
        '-i', 'pipe:0',
        '-vframes', '1',
        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
        '-c:v', 'libwebp',
        '-lossless', '0',
        '-q:v', '85',
        '-f', 'webp',
        'pipe:1',
    ], buf);
}

function buildVcard(name, phone) {
    const safeName = String(name || '').replace(/[\r\n;]/g, ' ').trim().slice(0, 100) || `+${phone}`;
    const digitsOnly = String(phone || '').replace(/\D/g, '').slice(0, 16);
    const lines = [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `N:;${safeName};;;`,
        `FN:${safeName}`,
        digitsOnly ? `TEL;type=CELL;type=VOICE;waid=${digitsOnly}:+${digitsOnly}` : '',
        'END:VCARD',
    ].filter(Boolean);
    return lines.join('\n');
}

// 64 bars, each the peak amplitude of its slice, scaled to WhatsApp's 0–99.
function waveformFromPcm(pcm, bars = 64) {
    const out = new Uint8Array(bars);
    const samples = Math.floor(pcm.length / 2);
    if (!samples) return out;
    const per = Math.max(1, Math.floor(samples / bars));
    for (let b = 0; b < bars; b++) {
        let peak = 0;
        const end = Math.min(samples, b * per + per);
        for (let i = b * per; i < end; i++) {
            const v = Math.abs(pcm.readInt16LE(i * 2));
            if (v > peak) peak = v;
        }
        out[b] = Math.min(99, Math.round((peak / 32768) * 99));
    }
    return out;
}

// Decode any WhatsApp audio buffer (OGG/Opus, M4A, MP3, WebM, ...) via ffmpeg into
// 16 kHz mono PCM and extract WhatsApp's exact 64-bar amplitude waveform (0..99).
async function extractWaveformFromAudioBuf(buf) {
    if (!Buffer.isBuffer(buf) || !buf.length) return null;
    const tmpPath = path.join(os.tmpdir(), `june-wf-${process.pid}-${crypto.randomBytes(6).toString('hex')}.in`);
    await fs.promises.writeFile(tmpPath, buf);
    try {
        const pcm = await runFfmpeg([
            '-hide_banner', '-loglevel', 'error',
            '-i', tmpPath,
            '-vn', '-ac', '1', '-ar', '16000',
            '-f', 's16le', 'pipe:1',
        ]);
        if (!pcm || !pcm.length) return null;
        return Array.from(waveformFromPcm(pcm, 64));
    } finally {
        fs.promises.unlink(tmpPath).catch(() => {});
    }
}

// Voice note = PTT audio with duration + 64-bar waveform.
// Prefer sock.sendMessage() so Baileys attaches messageContextInfo.messageSecret,
// generates proper v2 message IDs, handles ephemeral/newsletter media paths, and
// preserves seconds + waveform without re-parsing the original audio buffer.
async function defaultSendVoice(sock, jid, opus, { seconds, waveform, quoted }) {
    const wf = waveform instanceof Uint8Array ? waveform : (waveform ? Uint8Array.from(waveform) : undefined);
    const secs = Math.max(1, Math.round(Number(seconds) || 1));
    if (typeof sock?.sendMessage === 'function') {
        return sock.sendMessage(
            jid,
            {
                audio: opus,
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true,
                seconds: secs,
                ...(wf ? { waveform: wf } : {}),
            },
            quoted ? { quoted } : undefined
        );
    }
    const baileys = require('@whiskeysockets/baileys');
    const media = await baileys.prepareWAMessageMedia(
        {
            audio: opus,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true,
            seconds: secs,
            ...(wf ? { waveform: wf } : {}),
        },
        { upload: sock.waUploadToServer, jid }
    );
    const audioMessage = {
        ...media.audioMessage,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        seconds: secs,
        ...(wf ? { waveform: wf } : {}),
    };
    const msg = baileys.generateWAMessageFromContent(jid, { audioMessage }, {
        userJid: sock.user.id,
        ...(quoted ? { quoted } : {}),
    });
    await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
    return msg;
}

function defaultMsgId(sock) {
    try {
        return require('@whiskeysockets/baileys').generateMessageIDV2(sock?.user?.id);
    } catch (_) {
        return crypto.randomBytes(10).toString('hex').toUpperCase();
    }
}

/**
 * Send a buffer honouring HTTP Range requests. Audio/video players (iOS Safari
 * in particular) need 206 partial responses to seek and to learn the duration;
 * without them voice-note progress bars stay stuck.
 */
function sendWithRange(req, res, buf) {
    const total = buf.length;
    res.setHeader('Accept-Ranges', 'bytes');
    const header = req.headers.range;
    if (!header) {
        res.setHeader('Content-Length', total);
        return res.end(buf);
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
    if (!m || (m[1] === '' && m[2] === '')) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
    }
    let start;
    let end;
    if (m[1] === '') {                       // suffix: last N bytes
        const n = Number(m[2]);
        start = Math.max(0, total - n);
        end = total - 1;
    } else {
        start = Number(m[1]);
        end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
    }
    if (total === 0 || start >= total || start > end) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', end - start + 1);
    return res.end(buf.subarray(start, end + 1));
}

function attachChatUI(app, deps) {
    const getSock = deps.getSock || (() => global.currentSock || null);
    const getBotState = deps.getBotState || (() => global.botState || 'unknown');
    const store = deps.store || null;
    const log = deps.log || console.log;
    const downloadMedia = deps.downloadMedia || defaultDownloadMedia;
    const convertAudio = deps.convertAudio || defaultConvertAudio;
    const sendVoice = deps.sendVoice || defaultSendVoice;
    const newMsgId = deps.newMsgId || defaultMsgId;

    const chatStore = deps.chatStore || createWebChatStore({
        dbPath: path.join(__dirname, '..', 'database', 'webchat.db'),
        phonebookPath: path.join(__dirname, '..', 'database', 'webchat-phonebook.json'),
        log,
    });

    const pushStoreDir = deps.sessionDir || path.dirname(chatStore.dbPath || path.join(__dirname, '..', 'database', 'webchat.db'));
    const webPush = deps.webPush || createWebPushManager({
        storeDir: pushStoreDir,
        vapidPath: deps.dataDir ? path.join(deps.dataDir, 'vapid-keys.json') : path.join(pushStoreDir, 'vapid-keys.json'),
        log,
        fetchImpl: deps.pushFetch,
    });

    // Real-time Server-Sent Events hub so browsers receive instant updates
    // without heavy polling loops.
    const sseClients = new Set();
    const MAX_SSE_CLIENTS = 50;
    // Track chats/statuses for which a background Web Push was actually dispatched so
    // reading on primary phone (read-self / markChatAsRead) can auto-dismiss them cleanly.
    const pushedNotifTags = new Map(); // tag -> { jid, ts }
    const PUSHED_TAG_TTL_MS = 24 * 60 * 60 * 1000;

    function rememberPushedTag(tag, jid) {
        if (!tag) return;
        pushedNotifTags.delete(tag);
        pushedNotifTags.set(tag, { jid: String(jid || ''), ts: Date.now() });
        while (pushedNotifTags.size > 300) {
            pushedNotifTags.delete(pushedNotifTags.keys().next().value);
        }
    }

    function dismissPushedTag(tag, jid, { tab = '' } = {}) {
        if (!tag) return;
        const entry = pushedNotifTags.get(tag);
        pushedNotifTags.delete(tag);
        if (!entry || (Date.now() - entry.ts) > PUSHED_TAG_TTL_MS) return;
        if (!webPush || webPush.count() <= 0) return;
        const hasForegroundTab = sseClients.size > 0 && activeVisibleTabs > 0 && !presenceExplicitlyHidden;
        if (hasForegroundTab) return; // foreground tab closes SW notifications directly via SSE
        webPush.sendNotification('dismiss', { jid: jid || entry.jid, tag, tab }, { force: true }).catch(() => {});
    }

    // Bumped on every event so derived caches (e.g. /api/chats) can be invalidated.
    let storeVersion = 0;

    function emitEvent(type, payload = {}) {
        storeVersion++;
        // Dispatch true encrypted RFC 8291/8292 Web Push whenever no foreground browser tab
        // is actively looking at June Web (even when Chrome is completely closed!).
        if (payload && payload.notify && webPush && webPush.count() > 0) {
            const hasForegroundTab = sseClients.size > 0 && activeVisibleTabs > 0 && !presenceExplicitlyHidden;
            if (!hasForegroundTab) {
                const n = payload.notify;
                if (type === 'message' && n.jid && !n.muted && !n.archived && !n.isChannel) {
                    rememberPushedTag(`june-msg-${n.jid}`, n.jid);
                } else if (type === 'updates' && n.sender && !n.hidden) {
                    rememberPushedTag(`june-status-${n.sender}`, n.sender);
                }
                webPush.sendNotification(type, n).catch(() => {});
            }
        }
        if (!sseClients.size) return;
        const chunk = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
        for (const res of [...sseClients]) {
            try {
                res.write(chunk);
                if (typeof res.flush === 'function') res.flush();
            } catch (_) {
                sseClients.delete(res);
            }
        }
    }
    const sseHeartbeat = setInterval(() => {
        for (const res of [...sseClients]) {
            try { res.write('event: ping\ndata: {}\n\n'); } catch (_) { sseClients.delete(res); }
        }
    }, 15 * 1000);
    sseHeartbeat.unref?.();

    // Strip Baileys multi-device ":N" suffix (e.g. "23480...:0@s.whatsapp.net" -> "23480...@s.whatsapp.net",
    // "147...:12@lid" -> "147...@lid") so receipts, blocklist items, and messages always key identically.
    function stripDeviceJid(jid) {
        const s = String(jid || '').trim();
        if (!s) return '';
        const at = s.indexOf('@');
        if (at <= 0) return s;
        const user = s.slice(0, at);
        const domain = s.slice(at + 1);
        const colon = user.indexOf(':');
        return colon > 0 ? `${user.slice(0, colon)}@${domain}` : s;
    }

    // LID ↔ PN identity map. WhatsApp is moving DMs to LID addressing, so one
    // person can appear as both 234…@s.whatsapp.net and 711…@lid. The bot
    // already keeps this mapping (utils/jidHelper.js → SQLite lid_map, shared
    // with every command); reuse it instead of keeping a second copy. Tests
    // inject a lightweight in-memory jidMap with the same interface.
    let jidMap = deps.jidMap || null;
    function getJidMap() {
        if (jidMap) return jidMap;
        const helper = require('./jidHelper');
        const isLid = (j) => helper.isLidJid(j);
        const isPn = (j) => helper.isPnJid(j);
        jidMap = {
            link(a, b) {
                try {
                    const na = stripDeviceJid(a);
                    const nb = stripDeviceJid(b);
                    let lid = null, pn = null;
                    if (isLid(na) && isPn(nb)) { lid = na; pn = nb; }
                    else if (isLid(nb) && isPn(na)) { lid = nb; pn = na; }
                    else return;
                    helper.rememberLidMapping(lid, pn);
                } catch (_) {}
            },
            pnForLid(lid) {
                try {
                    const pn = helper.normalizeJidWithLid(stripDeviceJid(lid));
                    return pn && isPn(pn) ? stripDeviceJid(pn) : null;
                } catch (_) { return null; }
            },
            lidForPn(pn) {
                try {
                    const user = helper.jidUser(stripDeviceJid(pn));
                    const lidUser = user && helper.getLidMappingValue(user, 'pnToLid');
                    return lidUser ? `${lidUser}@lid` : null;
                } catch (_) { return null; }
            },
            canonical(jid) {
                const j = stripDeviceJid(jid);
                if (isLid(j)) return this.pnForLid(j) || j;
                return j;
            },
            related(jid) {
                const j = stripDeviceJid(jid);
                const out = j ? [j] : [];
                try {
                    if (isLid(j)) { const pn = this.pnForLid(j); if (pn && !out.includes(pn)) out.push(pn); }
                    else if (isPn(j)) { const lid = this.lidForPn(j); if (lid && !out.includes(lid)) out.push(lid); }
                } catch (_) {}
                return out;
            },
            async enrich(jid, sock) {
                // Best-effort live lookup in Baileys' signal store; persists
                // into the shared lid_map so the whole bot benefits.
                try {
                    const j = stripDeviceJid(jid);
                    if (isLid(j)) { await helper.resolvePhone(sock, j); return; }
                    const lm = sock?.signalRepository?.lidMapping;
                    if (isPn(j) && lm && typeof lm.getLIDForPN === 'function') {
                        const lid = await lm.getLIDForPN(j);
                        if (lid) this.link(lid, j);
                    }
                } catch (_) {}
            },
        };
        return jidMap;
    }

    // Password: skipped in multi-tenant mode (handled by authStore per-user login).
    const trustTenantAuth = deps?.trustTenantAuth === true;
    let webPassword = process.env.WEB_PASSWORD ? String(process.env.WEB_PASSWORD) : null;
    if (!trustTenantAuth) {
        if (!webPassword) {
            webPassword = crypto.randomBytes(5).toString('hex');
            log(`[ WEB ] Chat UI ready at /chat — WEB_PASSWORD not set, using generated password: ${webPassword}`, 'yellow');
        } else {
            log('[ WEB ] Chat UI ready at /chat (password from WEB_PASSWORD)', 'cyan');
        }
    } else {
        webPassword = crypto.randomBytes(16).toString('hex');
    }

    const sessions = new Map();    // token -> expiry ts
    const groupNames = new Map();  // groupJid -> subject
    const presenceMap = new Map(); // jid -> { presence, ts }
    const lastSeenMap = new Map(); // jid -> ms timestamp (WhatsApp "last seen")
    const subscribed = new Map();  // jid -> ts of last presenceSubscribe
    let webPresenceOnline = false;
    let webOfflineTimer = null;

    function isSockOnline() {
        const st = getBotState();
        return st === 'connected' || st === 'open';
    }

    function syncWebOnlinePresence(active, { graceMs = 4500 } = {}) {
        const sock = getSock();
        if (active) {
            if (webOfflineTimer) { clearTimeout(webOfflineTimer); webOfflineTimer = null; }
            if (!webPresenceOnline && sock && typeof sock.sendPresenceUpdate === 'function' && isSockOnline()) {
                webPresenceOnline = true;
                Promise.resolve().then(() => sock.sendPresenceUpdate('available')).catch(() => {
                    webPresenceOnline = false;
                });
            }
            return;
        }
        if (webOfflineTimer) clearTimeout(webOfflineTimer);
        const goOffline = () => {
            webOfflineTimer = null;
            if (activeVisibleTabs > 0) return;
            webPresenceOnline = false;
            const s = getSock();
            if (s && typeof s.sendPresenceUpdate === 'function' && isSockOnline()) {
                Promise.resolve().then(() => s.sendPresenceUpdate('unavailable')).catch(() => {});
            }
        };
        if (graceMs <= 0) {
            goOffline();
            return;
        }
        webOfflineTimer = setTimeout(goOffline, graceMs);
        webOfflineTimer.unref?.();
    }
    let activeVisibleTabs = 0;
    let presenceExplicitlyHidden = false;
    const highDensity = Boolean(deps?.highDensity);
    const idleTrimMs = Math.max(60 * 1000, Number(deps?.idleTrimMs) || (highDensity ? 10 * 60 * 1000 : 20 * 60 * 1000));
    let lastHttpActivityAt = 0;
    const maxMediaEntries = Number(deps?.mediaCacheMaxEntries) || (trustTenantAuth ? (highDensity ? 16 : 24) : MEDIA_CACHE_MAX_ENTRIES);
    const maxMediaBytes = Number(deps?.mediaCacheMaxBytes) || (trustTenantAuth ? (highDensity ? 3 : 6) * 1024 * 1024 : MEDIA_CACHE_MAX_BYTES);
    const maxAvatarEntries = Number(deps?.avatarCacheMax) || (trustTenantAuth ? (highDensity ? 32 : 80) : AVATAR_CACHE_MAX);
    const maxGroupMetaEntries = highDensity ? 40 : 80;
    const mediaCache = new Map();  // `${jid}|${msgId}` -> { buf, mime, fileName, kind, size, ts }
    let mediaCacheBytes = 0;
    const avatarCache = new Map(); // cacheKey -> { buf, mime, etag, missing, ts }
    const avatarInFlight = new Map(); // cacheKey -> Promise<entry|null>
    const avatarPrewarmQueue = new Set();
    let avatarPrewarmTimer = null;
    let avatarPrewarmRunning = false;
    const jsonParser = express.json({ limit: '64kb' });
    const sendParser = express.json({ limit: '25mb' }); // room for base64 media
    const readMarked = new Set(); // `${jid}|${msgId}` already sent read receipts this session

    function capMapSize(map, max) {
        if (!map || map.size <= max) return;
        for (const k of map.keys()) {
            if (map.size <= max) break;
            map.delete(k);
        }
    }

    function trimIdleCaches({ force = false } = {}) {
        const now = Date.now();
        for (const [token, exp] of sessions) if (exp <= now) sessions.delete(token);
        for (const [k, v] of presenceMap) if (!v || now - (v.ts || 0) > 10 * 60 * 1000) presenceMap.delete(k);
        for (const [k, ts] of subscribed) if (now - (ts || 0) > 15 * 60 * 1000) subscribed.delete(k);
        for (const [k, v] of pushedNotifTags) if (!v || now - (v.ts || 0) > 6 * 60 * 60 * 1000) pushedNotifTags.delete(k);
        try {
            for (const [k, v] of groupMetaRawCache) if (!v || now - (v.ts || 0) > GROUP_META_RAW_TTL) groupMetaRawCache.delete(k);
            capMapSize(groupMetaRawCache, maxGroupMetaEntries);
        } catch (_) {}
        try {
            for (const [k, v] of aboutCache) if (!v || now - (v.ts || 0) > ABOUT_CACHE_TTL) aboutCache.delete(k);
            capMapSize(aboutCache, 200);
        } catch (_) {}
        try { capMapSize(notifyNames, highDensity ? 1000 : 2500); } catch (_) {}
        capMapSize(groupNames, highDensity ? 300 : 600);
        capMapSize(lastSeenMap, highDensity ? 400 : 1000);
        if (readMarked.size > 2000) readMarked.clear();
        try { if (channelViewedMarked.size > 2000) channelViewedMarked.clear(); } catch (_) {}

        const isIdle = force || (sseClients.size === 0 && (now - lastHttpActivityAt) >= idleTrimMs);
        if (isIdle) {
            mediaCache.clear();
            mediaCacheBytes = 0;
            avatarCache.clear();
            try { groupMetaRawCache.clear(); } catch (_) {}
            try { aboutCache.clear(); } catch (_) {}
            try { store?.trimIdle?.({ maxChats: highDensity ? 20 : 35, maxPerChat: 20, maxContacts: highDensity ? 1000 : 2000 }); } catch (_) {}
            try { chatStore?.shrinkMemory?.(); } catch (_) {}
            return true;
        }
        return false;
    }

    // Expire old sessions and shed idle browser caches periodically so 50+ bots stay lean.
    const sessionSweepTimer = setInterval(() => {
        trimIdleCaches({ force: false });
    }, (highDensity ? 5 : 10) * 60 * 1000);
    sessionSweepTimer.unref?.();

    function requireAuth(req, res, next) {
        if (trustTenantAuth) {
            lastHttpActivityAt = Date.now();
            return next();
        }
        const token = parseCookies(req)[SESSION_COOKIE];
        const exp = token ? sessions.get(token) : null;
        if (exp && exp > Date.now()) {
            lastHttpActivityAt = Date.now();
            return next();
        }
        if (req.path.startsWith('/api/')) {
            return res.status(401).json({ ok: false, error: 'unauthorized' });
        }
        return res.redirect('/login');
    }

    function issueSession(res) {
        if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
        const token = crypto.randomBytes(24).toString('hex');
        sessions.set(token, Date.now() + SESSION_TTL_MS);
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`);
    }

    const ASSET_VERSION = Date.now().toString(36);

    function serveChatPage(req, res) {
        fs.readFile(PAGE_PATH, 'utf8', (err, html) => {
            if (err) return res.status(500).send('Web Chat page is missing');
            // Bust stale mobile browser caches immediately after every VPS update.
            const stamped = html.replace(
                /(\/webchat-assets\/(?:css|js)\/[^"'?]+)(?=["'])/g,
                `$1?v=${ASSET_VERSION}`
            );
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.send(stamped);
        });
    }

    function serveLoginPage(req, res) {
        if (fs.existsSync(LOGIN_PATH)) {
            fs.readFile(LOGIN_PATH, 'utf8', (err, html) => {
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.setHeader('Cache-Control', 'no-cache');
                res.send(err ? LOGIN_PAGE : html);
            });
            return;
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(LOGIN_PAGE);
    }

    // Group subjects are fetched in the background so /api/chats never blocks.
    function refreshGroupNames(chats) {
        const sock = getSock();
        if (!sock || typeof sock.groupMetadata !== 'function') return;
        for (const c of chats) {
            if (!c?.jid || !c.isGroup || groupNames.has(c.jid)) continue;
            Promise.resolve()
                .then(() => withTimeout(sock.groupMetadata(c.jid), 4000))
                .then((meta) => {
                    if (meta?.subject) {
                        if (groupNames.size > 500) groupNames.delete(groupNames.keys().next().value);
                        groupNames.set(c.jid, meta.subject);
                    }
                })
                .catch(() => {});
        }
    }

    /* ── presence (typing, online & last seen) ───────────────────────────── */

    function normPresenceJid(raw) {
        if (!raw) return '';
        const s = String(raw);
        const [lhs, rhs] = s.split('@');
        if (!rhs) return s;
        return `${lhs.split(':')[0]}@${rhs}`;
    }

    function handlePresenceUpdate(id, presences) {
        try {
            if (!id || !presences) return;
            const idNorm = normPresenceJid(id);
            const chatCanon = canonicalChat(idNorm);
            const isGroup = chatCanon.endsWith('@g.us');
            let anyComposing = false;
            let anyRecording = false;
            for (const [jid, data] of Object.entries(presences)) {
                const last = data?.lastKnownPresence;
                if (!last) continue;
                const jNorm = normPresenceJid(jid);
                const jCanon = canonicalChat(jNorm);
                const keys = isGroup ? [jid, jNorm] : [...new Set([jid, jNorm, jCanon, id, idNorm, chatCanon].filter(Boolean))];
                const wasAvailable = keys.some((k) => presenceMap.get(k)?.presence === 'available');

                if (last === 'unavailable') {
                    for (const k of keys) presenceMap.delete(k);
                    const rawLs = Number(data?.lastSeen);
                    const lsMs = Number.isFinite(rawLs) && rawLs > 0
                        ? (rawLs > 1e12 ? rawLs : rawLs * 1000)
                        : (wasAvailable ? Date.now() : 0);
                    if (lsMs > 0) {
                        for (const k of keys) lastSeenMap.set(k, lsMs);
                    }
                } else {
                    const entry = { presence: last, ts: Date.now() };
                    for (const k of keys) presenceMap.set(k, entry);
                    const rawLs = Number(data?.lastSeen);
                    if (Number.isFinite(rawLs) && rawLs > 0) {
                        const lsMs = rawLs > 1e12 ? rawLs : rawLs * 1000;
                        for (const k of keys) lastSeenMap.set(k, lsMs);
                    }
                }
                if (last === 'composing') anyComposing = true;
                if (last === 'recording') anyRecording = true;
            }
            // For groups, expose a chat-level indicator: composing/recording if anyone is.
            if (isGroup) {
                if (anyComposing || anyRecording) {
                    presenceMap.set(chatCanon, { presence: anyRecording ? 'recording' : 'composing', ts: Date.now() });
                } else {
                    presenceMap.delete(chatCanon);
                }
            }
            const addrs = addressesOf(chatCanon, idNorm);
            emitEvent('presence', {
                jid: chatCanon,
                presence: getPresenceAny(addrs),
                lastSeen: lastSeenAny(addrs),
            });
        } catch (_) {}
    }

    const ONLINE_TTL_MS = 10 * 60 * 1000;

    function getPresence(jid) {
        const p = presenceMap.get(jid);
        if (!p) return null;
        const ttl = p.presence === 'available' ? ONLINE_TTL_MS : PRESENCE_TTL_MS;
        if (Date.now() - p.ts > ttl) {
            presenceMap.delete(jid);
            return null;
        }
        return p.presence === 'paused' || p.presence === 'unavailable' ? null : p.presence;
    }

    /* ── message status (ticks), reactions, read receipts ───────────────── */

    const channelViewedMarked = new Set(); // "jid|serverId"

    function markNewsletterRead(rawJid, readTsMs, { emit = true } = {}) {
        const jid = String(rawJid || '').trim();
        if (!jid || !jid.endsWith('@newsletter')) return false;
        const prevRead = chatStore.getRead(jid) || 0;
        const tsNum = Number(readTsMs) || Date.now();
        const nextTs = Math.max(prevRead, tsNum);
        chatStore.setRead(jid, nextTs);
        chatStore.setChannelUnread?.(jid, 0);
        chatStore.setFlag(jid, 'manual_unread', false);
        const cached = channelMeta.get(jid);
        if (cached) cached.unreadCount = 0;
        if (emit) emitEvent('updates', { channel: jid, action: 'read' });
        return true;
    }

    function markNewsletterReadByIds(rawJid, msgIds = [], fallbackTs = 0) {
        const jid = String(rawJid || '').trim();
        if (!jid || !jid.endsWith('@newsletter')) return false;
        const idSet = new Set((Array.isArray(msgIds) ? msgIds : [msgIds]).filter(Boolean).map(String));
        let maxFoundTs = 0;
        const memBucket = store?.messages?.get(jid);
        if (memBucket && idSet.size) {
            for (const [mid, m] of memBucket.entries()) {
                const sid = String(m?.key?.server_id || (m?.newsletterServerId ? toLongNumber(m.newsletterServerId) : '') || '');
                if (idSet.has(mid) || (sid && idSet.has(sid))) {
                    const t = msgTs(m) || 0;
                    if (t > maxFoundTs) maxFoundTs = t;
                }
            }
        }
        try {
            const rows = chatStore.pageBefore([jid], Number.MAX_SAFE_INTEGER, 80);
            if (rows.length) {
                const metas = chatStore.getMsgMetas(jid, rows.map((r) => r.id));
                for (const r of rows) {
                    const sid = String(metas.get(r.id)?.serverId || '');
                    if (idSet.has(r.id) || (sid && idSet.has(sid))) {
                        if ((r.ts || 0) > maxFoundTs) maxFoundTs = r.ts || 0;
                    }
                }
                const newestRowTs = rows[rows.length - 1]?.ts || 0;
                const fbTs = toTsMs(fallbackTs) || 0;
                // When the phone sends read-self for a channel, WhatsApp marks up to the latest viewed post.
                const targetTs = Math.max(maxFoundTs, fbTs || Date.now(), maxFoundTs > 0 ? maxFoundTs : newestRowTs);
                return markNewsletterRead(jid, targetTs, { emit: true });
            }
        } catch (_) {}
        return markNewsletterRead(jid, Math.max(maxFoundTs, toTsMs(fallbackTs) || Date.now()), { emit: true });
    }

    // Send WhatsApp's exact 2-step Channel read + view receipts:
    //  1) <receipt to="@newsletter" type="read-self" id="..." t="..."> (clears unread badge on phone & linked devices)
    //  2) <receipt to="@newsletter" type="view" id="..."><list><item server_id="..."/></list></receipt> (view counter)
    function sendNewsletterReadAndView(jid, msgs = [], { dbRows = [], metas = null } = {}) {
        try {
            let maxMsgTs = 0;
            const readIds = [];
            const viewServerIds = [];
            if (readMarked.size > 5000) readMarked.clear();
            if (channelViewedMarked.size > 5000) channelViewedMarked.clear();

            const consider = (id, ts, fromMe, serverId) => {
                if ((ts || 0) > maxMsgTs) maxMsgTs = ts || 0;
                if (!id || fromMe) return;
                const rk = `${jid}|${id}`;
                if (!readMarked.has(rk)) {
                    readMarked.add(rk);
                    readIds.push(String(id));
                }
                const sid = String(serverId || '').trim();
                if (sid && /^[0-9]+$/.test(sid)) {
                    const vk = `${jid}|${sid}`;
                    if (!channelViewedMarked.has(vk)) {
                        channelViewedMarked.add(vk);
                        viewServerIds.push(sid);
                    }
                }
            };

            for (const m of (Array.isArray(msgs) ? msgs : [])) {
                if (!m?.key?.id || m.message?.reactionMessage) continue;
                const id = String(m.key.id);
                const sid = m.key.server_id
                    || (m.newsletterServerId ? String(toLongNumber(m.newsletterServerId)) : '')
                    || metas?.get?.(id)?.serverId
                    || '';
                consider(id, msgTs(m) || 0, !!m.key.fromMe, sid);
            }
            for (const r of (Array.isArray(dbRows) ? dbRows : [])) {
                if (!r?.id) continue;
                const id = String(r.id);
                const sid = metas?.get?.(id)?.serverId || '';
                consider(id, r.ts || 0, !!r.fromMe, sid);
            }

            // Always advance local read cursor + clear synced unread immediately.
            markNewsletterRead(jid, Math.max(Date.now(), maxMsgTs), { emit: true });

            const sock = getSock();
            if (!sock) return;

            const recentReadIds = readIds.slice(-30);
            if (recentReadIds.length) {
                if (typeof sock.sendNode === 'function') {
                    const readNode = {
                        tag: 'receipt',
                        attrs: {
                            id: recentReadIds[0],
                            type: 'read-self',
                            to: jid,
                            t: String(Math.floor(Date.now() / 1000)),
                        },
                        ...(recentReadIds.length > 1
                            ? {
                                content: [{
                                    tag: 'list',
                                    attrs: {},
                                    content: recentReadIds.slice(1).map((id) => ({ tag: 'item', attrs: { id } })),
                                }],
                            }
                            : {}),
                    };
                    Promise.resolve(sock.sendNode(readNode)).catch(() => {});
                } else if (typeof sock.sendReceipt === 'function') {
                    Promise.resolve(sock.sendReceipt(jid, undefined, recentReadIds, 'read-self')).catch(() => {});
                }
            }

            const recentServerIds = viewServerIds.slice(-30);
            if (recentServerIds.length && typeof sock.sendNode === 'function') {
                const reqId = typeof sock.generateMessageTag === 'function'
                    ? sock.generateMessageTag()
                    : `nlview_${Date.now()}`;
                const viewNode = {
                    tag: 'receipt',
                    attrs: {
                        to: jid,
                        type: 'view',
                        id: reqId,
                    },
                    content: [{
                        tag: 'list',
                        attrs: {},
                        content: recentServerIds.map((server_id) => ({ tag: 'item', attrs: { server_id } })),
                    }],
                };
                Promise.resolve(sock.sendNode(viewNode)).catch(() => {});
            }
        } catch (_) {}
    }

    // Opening a chat marks its incoming messages read → the sender's app
    // shows blue ticks (or for @newsletter, sends read-self + view receipts).
    function markChatRead(jid, msgs, opts = null) {
        try {
            if (String(jid || '').endsWith('@newsletter')) {
                sendNewsletterReadAndView(String(jid), msgs, opts || {});
                return;
            }
            // Read state is keyed across all LID/PN aliases so twins stay 100% in sync.
            const canon = getJidMap().canonical(jid);
            markChatReadAllAliases(canon, Date.now(), { emit: false });
            storeVersion++; // invalidate /api/chats micro-cache immediately after marking read!
            const sock = getSock();
            if (!sock || typeof sock.readMessages !== 'function') return;
            if (readMarked.size > 5000) readMarked.clear();
            const keys = [];
            for (const m of msgs) {
                if (!m?.key || m.key.fromMe || m.message?.reactionMessage) continue;
                const k = `${m.key.remoteJid}|${m.key.id}`;
                if (readMarked.has(k)) continue;
                readMarked.add(k);
                keys.push(m.key);
                if (keys.length >= 50) break;
            }
            if (keys.length) Promise.resolve(sock.readMessages(keys)).catch(() => {});
        } catch (_) {}
    }

    // Messages often carry the chat's or sender's other address (LID ↔ PN) — learn both.
    // Verify a key's remoteJidAlt actually describes the same party as remoteJid.
    // On companion `fromMe: true` 1:1 stanzas (messages sent from the primary phone),
    // Baileys' decodeMessageNode populates key.remoteJidAlt from addressingContext.senderAlt
    // (= OUR OWN LID/PN) while key.remoteJid is the contact's JID. Linking or indexing
    // that mismatched pair poisons jidMap and leaks outgoing messages across chats!
    function isSafeRemoteJidAlt(key) {
        if (!key?.remoteJid || !key?.remoteJidAlt) return false;
        const r = stripDeviceJid(key.remoteJid);
        const alt = stripDeviceJid(key.remoteJidAlt);
        if (!r || !alt || r === alt) return false;
        if (r.endsWith('@g.us') || r.endsWith('@broadcast') || r.endsWith('@newsletter')) return false;
        const mine = myDigits();
        if (mine.size > 0) {
            const rIsMe = mine.has(digits(r));
            const altIsMe = mine.has(digits(alt));
            if (rIsMe !== altIsMe) return false;
        }
        const ownLid = myLidJid();
        if (key.fromMe && !mine.has(digits(r)) && (alt.endsWith('@lid') || alt.endsWith('@hosted.lid')) && !ownLid) {
            return false;
        }
        return true;
    }

    function linkKey(key) {
        try {
            if (key?.remoteJid && key?.remoteJidAlt && isSafeRemoteJidAlt(key)) {
                getJidMap().link(key.remoteJid, key.remoteJidAlt);
            }
            if (key?.participant && key?.participantAlt) {
                const mine = myDigits();
                const pIsMe = mine.size > 0 && mine.has(digits(key.participant));
                const pAltIsMe = mine.size > 0 && mine.has(digits(key.participantAlt));
                if (mine.size === 0 || pIsMe === pAltIsMe) {
                    getJidMap().link(key.participant, key.participantAlt);
                }
            }
        } catch (_) {}
    }

    function reactionSender(stanzaKey) {
        if (!stanzaKey) return 'unknown';
        if (stanzaKey.fromMe) return 'me';
        if (stanzaKey.participantAlt) return stanzaKey.participantAlt;
        if (stanzaKey.participant) return stanzaKey.participant;
        return stanzaKey.remoteJid || 'unknown';
    }

    function isReactionFromMe(stanzaKey, sender) {
        if (stanzaKey?.fromMe === true || sender === 'me') return true;
        const d = digits(sender || stanzaKey?.participant || '');
        if (!d) return false;
        return myDigits().has(d);
    }

    function normalizeReactionSenderKey(sender, stanzaKey) {
        if (isReactionFromMe(stanzaKey, sender)) return 'me';
        const raw = String(stanzaKey?.participantAlt || stanzaKey?.participant || sender || '').trim();
        if (!raw || raw === 'unknown') return 'unknown';
        return canonicalChat(raw) || raw;
    }

    function dedupeReactionSenders(reactionsList, canonSender, isMe) {
        if (!Array.isArray(reactionsList)) return [];
        const mine = isMe ? myDigits() : null;
        const aliases = isMe ? null : new Set(getJidMap().related(canonSender));
        return reactionsList
            .map((r) => ({
                emoji: r.emoji,
                senders: (r.senders || []).filter((s) => {
                    if (s === canonSender) return false;
                    if (isMe && (s === 'me' || (mine && mine.has(digits(s))))) return false;
                    if (aliases && (aliases.has(s) || aliases.has(canonicalChat(s)))) return false;
                    return true;
                }),
            }))
            .filter((r) => r.senders.length > 0);
    }

    function resolveStubActorName(jid) {
        const canon = canonicalChat(jid);
        if (isMetaAiJid(canon)) return { name: 'Meta AI', isPush: false };
        const entry = chatStore.phonebookEntry?.(canon);
        if (entry?.name) return { name: entry.name, isPush: !entry.saved };
        const push = cleanDisplayName(notifyNames.get(canon) || notifyNames.get(jid) || chatStore.senderName?.(jid) || '');
        if (push) return { name: push, isPush: true };
        return null;
    }

    function lookupMessageText(chatJid, msgId) {
        const id = String(msgId || '');
        if (!id) return '';
        const related = getJidMap().related(chatJid);
        if (store?.messages) {
            for (const rj of related) {
                const m = store.messages.get(rj)?.get(id);
                if (m) {
                    const meta = chatStore.getMsgMeta(rj, id);
                    if (meta?.editText) return String(meta.editText);
                    const t = messageText(m, { resolveName: resolveStubActorName });
                    if (t) return t;
                }
            }
        }
        for (const rj of related) {
            const idx = chatStore.getIndexed?.(rj, id);
            if (idx?.text) return idx.text;
        }
        return '';
    }

    function lookupMessageTs(chatJid, msgId) {
        const id = String(msgId || '');
        if (!id) return 0;
        const related = getJidMap().related(chatJid);
        if (store?.messages) {
            for (const rj of related) {
                const m = store.messages.get(rj)?.get(id);
                if (m) {
                    const t = msgTs(m);
                    if (t > 0) return t;
                }
            }
        }
        for (const rj of related) {
            const idx = chatStore.getIndexed?.(rj, id);
            if (idx?.ts > 0) return idx.ts;
        }
        return 0;
    }

    function findStoredChatForMsgId(msgId) {
        const id = String(msgId || '');
        if (!id) return null;
        try {
            if (store?.messages) {
                for (const [chatKey, map] of store.messages.entries()) {
                    if (chatKey === 'status@broadcast') continue;
                    if (map && map.has(id)) return String(chatKey);
                }
            }
        } catch (_) {}
        try {
            return chatStore.findChatByMsgId?.(id) || null;
        } catch (_) {
            return null;
        }
    }

    function pickBestStatus(prev, next) {
        const a = normalizeStatus(prev);
        const b = normalizeStatus(next);
        if (b == null) return a;
        if (a == null) return b;
        if (b > 0 && a === 0) return b;
        if (a > 0 && b === 0) return a;
        return Math.max(a, b);
    }

    function mergeMsgMeta(prev, next) {
        if (!prev) return next;
        if (!next) return prev;
        return {
            ...next,
            ...prev,
            status: pickBestStatus(prev.status, next.status),
            reactions: (Array.isArray(prev.reactions) && prev.reactions.length) ? prev.reactions : (next.reactions || []),
            channelReactions: (Array.isArray(prev.channelReactions) && prev.channelReactions.length) ? prev.channelReactions : (next.channelReactions || undefined),
            myChannelReaction: prev.myChannelReaction || next.myChannelReaction || undefined,
            channelViews: Math.max(Number(prev.channelViews || 0), Number(next.channelViews || 0)) || undefined,
            channelResponses: Math.max(Number(prev.channelResponses || 0), Number(next.channelResponses || 0)) || undefined,
            channelForwards: Math.max(Number(prev.channelForwards || 0), Number(next.channelForwards || 0)) || undefined,
            channelPollHashes: prev.channelPollHashes || next.channelPollHashes || undefined,
            channelPollCounts: prev.channelPollCounts || next.channelPollCounts || undefined,
            myChannelPollVote: prev.myChannelPollVote || next.myChannelPollVote || undefined,
            serverId: prev.serverId || next.serverId || undefined,
            edited: !!(prev.edited || next.edited),
            deleted: !!(prev.deleted || next.deleted),
            quoted: prev.quoted || next.quoted || null,
            editText: prev.editText ?? next.editText ?? null,
            poll: prev.poll || next.poll || null,
            pollSecret: prev.pollSecret || next.pollSecret || null,
            messageSecret: prev.messageSecret || next.messageSecret || null,
            viewOnce: (prev.viewOnce?.opened ? prev.viewOnce : (next.viewOnce?.opened ? next.viewOnce : (prev.viewOnce || next.viewOnce || null))),
            system: !!(prev.system || next.system),
            forwarded: !!(prev.forwarded || next.forwarded),
            channel: prev.channel || next.channel || null,
            waveform: (Array.isArray(prev.waveform) && prev.waveform.length)
                ? prev.waveform
                : ((Array.isArray(next.waveform) && next.waveform.length) ? next.waveform : undefined),
            mentions: (Array.isArray(prev.mentions) && prev.mentions.length) ? prev.mentions : (next.mentions || []),
            memberLabel: prev.memberLabel || next.memberLabel || null,
            statusMention: prev.statusMention || next.statusMention || null,
            groupInvite: prev.groupInvite || next.groupInvite || null,
            linkPreview: prev.linkPreview || next.linkPreview || null,
            question: prev.question || next.question || null,
            starred: !!(prev.starred || next.starred),
        };
    }

    function recordStatusMeta(chatJid, msgId, rawStatus) {
        const st = normalizeStatus(rawStatus);
        const canon = canonicalChat(chatJid);
        if (st == null || !canon || !msgId) return false;
        const id = String(msgId);
        const prev = chatStore.getMsgMeta(canon, id)?.status;
        if (prev == null || (st === STATUS.ERROR && prev !== STATUS.ERROR) || st > prev) {
            chatStore.setMsgMeta(canon, id, { status: st });
            return true;
        }
        return false;
    }

    function isKnownIncomingMsg(targets, msgId) {
        const id = String(msgId || '');
        if (!id) return false;
        const jm = getJidMap();
        for (const t of targets || []) {
            for (const rj of jm.related(t)) {
                const m = store?.messages?.get(rj)?.get(id);
                if (m) return m.key?.fromMe === false;
                const idx = chatStore.getIndexed?.(rj, id);
                if (idx) return idx.fromMe === false;
            }
        }
        return false;
    }

    function resolveReceiptTargets(rawRemoteJid, msgId) {
        const cleanRemote = stripDeviceJid(rawRemoteJid);
        let chatJid = canonicalChat(cleanRemote);
        const storedChat = findStoredChatForMsgId(msgId);
        const storedCanon = storedChat ? canonicalChat(storedChat) : null;
        if (storedCanon && storedCanon !== chatJid) {
            const oneLidOnePn =
                (cleanRemote.endsWith('@lid') && storedCanon.endsWith('@s.whatsapp.net')) ||
                (cleanRemote.endsWith('@s.whatsapp.net') && storedCanon.endsWith('@lid'));
            if (oneLidOnePn) {
                getJidMap().link(cleanRemote, storedCanon);
                chatJid = canonicalChat(cleanRemote);
            }
        }
        const targets = new Set();
        if (chatJid) targets.add(chatJid);
        if (storedCanon) targets.add(storedCanon);
        return { chatJid, storedCanon, targets: Array.from(targets) };
    }

    function applyReactionUpdate(chatJid, msgId, emoji, sender, opts) {
        const canonChat = canonicalChat(chatJid);
        const fromMe = opts?.fromMe === true || isReactionFromMe(opts?.key, sender);
        const normSender = fromMe ? 'me' : normalizeReactionSenderKey(sender, opts?.key);
        const pushClean = !fromMe ? cleanDisplayName(opts?.senderName || '') : '';
        if (pushClean && normSender && normSender !== 'unknown' && !normSender.endsWith('@g.us')) {
            if (!notifyNames.has(normSender)) notifyNames.set(normSender, pushClean);
        }
        const meta = chatStore.getMsgMeta(canonChat, msgId) || {};
        // Strip any prior LID/PN alias of the same reactor before applying the new emoji.
        const cleanedPrev = dedupeReactionSenders(meta.reactions, normSender, fromMe);
        const reactions = applyReaction(cleanedPrev, emoji, normSender);
        chatStore.setMsgMeta(canonChat, msgId, { reactions });
        const cleanEmoji = typeof emoji === 'string' ? emoji.trim() : '';
        if (cleanEmoji) {
            // Only incoming reactions from others replace the chat list preview — matching
            // real WhatsApp, where your own reactions never hijack a chat's preview or timestamp.
            if (!fromMe) {
                const rxTs = toTsMs(opts?.ts) || lookupMessageTs(canonChat, msgId) || (opts?.isLive ? Date.now() : 0);
                if (rxTs > 0) {
                    const targetText = opts?.targetText || lookupMessageText(canonChat, msgId);
                    const senderName = pushClean ||
                        chatDisplayName(normSender, null) ||
                        (normSender && normSender !== 'unknown' ? String(normSender).split('@')[0].split(':')[0] : '');
                    chatStore.setLastReaction?.(canonChat, {
                        emoji: cleanEmoji,
                        fromMe: false,
                        sender: normSender,
                        senderName,
                        msgId: String(msgId),
                        targetText,
                        ts: rxTs,
                    });
                }
            }
        } else {
            chatStore.clearLastReactionIfMatch?.(canonChat, msgId, normSender);
            if (sender && sender !== normSender) chatStore.clearLastReactionIfMatch?.(canonChat, msgId, sender);
        }
        return reactions;
    }

    // messages.update — delivery/read receipts (ticks); some builds also
    // deliver reactions or poll votes through here.
    function markViewOnceOpened(chatJid, msgId) {
        if (!chatJid || !msgId) return;
        for (const rj of getJidMap().related(chatJid)) {
            const meta = chatStore.getMsgMeta(rj, msgId);
            if (meta?.viewOnce && !meta.viewOnce.opened) {
                const updated = { ...meta.viewOnce, opened: true, canView: false };
                chatStore.setMsgMeta(rj, msgId, { viewOnce: updated });
                chatStore.updateIndexText?.(rj, msgId, viewOnceLabel(updated));
                chatStore.updateChatPreviewForMsg?.(rj, msgId, viewOnceLabel(updated));
            }
        }
    }

    function getMaxReadTs(rawJid) {
        if (!rawJid) return 0;
        const canon = canonicalChat(rawJid) || String(rawJid);
        const related = Array.from(new Set([canon, String(rawJid), ...getJidMap().related(canon)].filter(Boolean)));
        let best = 0;
        for (const j of related) {
            const r = chatStore.getRead(j) || 0;
            if (r > best) best = r;
        }
        return best;
    }

    function markChatReadAllAliases(rawJid, readTsMs, { emit = true, dismissPush = true } = {}) {
        if (!rawJid) return false;
        const cleanRaw = stripDeviceJid(String(rawJid));
        if (!cleanRaw || cleanRaw === 'status@broadcast' || cleanRaw.endsWith('@broadcast') || cleanRaw.endsWith('@newsletter')) {
            return false;
        }
        const canon = canonicalChat(cleanRaw) || cleanRaw;
        const related = Array.from(new Set([canon, cleanRaw, ...getJidMap().related(canon)].filter(Boolean)));
        const prevMax = getMaxReadTs(canon);
        const tsNum = Number(readTsMs) || 0;
        const nextTs = Math.max(prevMax, tsNum);
        if (nextTs <= 0) return false;
        for (const alias of related) {
            chatStore.setRead(alias, nextTs);
            chatStore.setFlag(alias, 'manual_unread', false);
        }
        chatStore.clearSyncedUnread?.(related);
        if (dismissPush) {
            for (const alias of related) {
                dismissPushedTag(`june-msg-${alias}`, canon);
            }
        } else {
            for (const alias of related) pushedNotifTags.delete(`june-msg-${alias}`);
        }
        if (emit) emitEvent('chats', { jid: canon, action: 'read' });
        return true;
    }

    function markChatReadByIds(rawJid, msgIds = [], fallbackTs = 0) {
        const ids = (Array.isArray(msgIds) ? msgIds : [msgIds]).filter(Boolean).map(String);
        let targetJid = rawJid ? stripDeviceJid(String(rawJid)) : '';
        if (targetJid.endsWith('@newsletter')) {
            return markNewsletterReadByIds(targetJid, ids, fallbackTs);
        }
        if (targetJid && isOwnCallJid(canonicalChat(targetJid) || targetJid)) {
            targetJid = '';
        }
        let maxFoundTs = 0;
        const canonHint = targetJid ? (canonicalChat(targetJid) || targetJid) : '';
        const aliasList = canonHint
            ? Array.from(new Set([canonHint, targetJid, ...getJidMap().related(canonHint)].filter(Boolean)))
            : [];

        for (const id of ids) {
            let foundTs = 0;
            for (const a of aliasList) {
                const memMsg = store?.messages?.get(a)?.get(id);
                if (memMsg) {
                    const t = msgTs(memMsg);
                    if (t > foundTs) foundTs = t;
                }
            }
            if (!foundTs || !targetJid) {
                const dbRow = chatStore.findWebChatMessageById?.(id);
                if (dbRow && dbRow.chatJid && dbRow.chatJid !== 'status@broadcast') {
                    if (!targetJid) targetJid = dbRow.chatJid;
                    if (dbRow.tsMs > foundTs) foundTs = dbRow.tsMs;
                }
            }
            if (foundTs > maxFoundTs) maxFoundTs = foundTs;
        }
        if (!targetJid) return false;
        const fallbackMs = toTsMs(fallbackTs) || Date.now();
        const readTsMs = maxFoundTs > 0 ? maxFoundTs : fallbackMs;
        return markChatReadAllAliases(targetJid, readTsMs, { emit: true });
    }

    function markStatusesViewedFromPhone(msgIds = [], fallbackPosterJid = '', fallbackTs = 0) {
        const ids = (Array.isArray(msgIds) ? msgIds : [msgIds]).filter(Boolean).map(String);
        const since = Date.now() - STATUS_WINDOW_MS;
        const posterMaxTs = new Map(); // posterCanon -> maxTsMs
        const statusMem = store?.messages?.get('status@broadcast');

        const posterMarkedIds = new Map(); // posterCanon -> Set<string>
        for (const id of ids) {
            chatStore.setMsgMeta('status@broadcast', id, { statusViewed: true });
            let poster = '';
            let tsMs = 0;
            const mem = statusMem?.get(id);
            if (mem) {
                poster = mem.key?.participant || mem.participant || '';
                tsMs = msgTs(mem) || 0;
            }
            if (!poster || !tsMs) {
                const dbRow = chatStore.findWebChatMessageById?.(id);
                if (dbRow && dbRow.chatJid === 'status@broadcast') {
                    if (!poster && dbRow.sender) poster = dbRow.sender;
                    if (!tsMs && dbRow.tsMs) tsMs = dbRow.tsMs;
                }
            }
            if (poster) {
                const cleanP = stripDeviceJid(String(poster));
                const canonP = canonicalChat(cleanP) || cleanP;
                if (canonP && !isOwnCallJid(canonP)) {
                    const effectiveTs = tsMs || toTsMs(fallbackTs) || Date.now();
                    posterMaxTs.set(canonP, Math.max(posterMaxTs.get(canonP) || 0, effectiveTs));
                    if (!posterMarkedIds.has(canonP)) posterMarkedIds.set(canonP, new Set());
                    posterMarkedIds.get(canonP).add(id);
                }
            }
        }

        if (posterMaxTs.size === 0 && fallbackPosterJid) {
            const cleanFb = stripDeviceJid(String(fallbackPosterJid));
            const canonFb = canonicalChat(cleanFb) || cleanFb;
            if (canonFb && !isOwnCallJid(canonFb)) {
                posterMaxTs.set(canonFb, toTsMs(fallbackTs) || Date.now());
            }
        }

        let updated = 0;
        for (const [posterCanon, viewedTs] of posterMaxTs) {
            const related = relatedStatusJids(posterCanon, since);
            const prevMax = maxStatusReadTs(related);
            const markedSet = posterMarkedIds.get(posterCanon);
            let didAdvance = false;
            if (markedSet && markedSet.size > 0) {
                // Only advance whole-timestamp cutoff up to timestamps where no unviewed sibling
                // shares the exact same second (prevents same-second burst items from turning gray early).
                const allItems = dedupStatusItems(chatStore.statusItems(related, since));
                const metasById = chatStore.getMsgMetas?.('status@broadcast', allItems.map((i) => String(i.id))) || new Map();
                const hasUnviewedAtOrBefore = allItems.some((it) =>
                    (Number(it.ts) || 0) <= viewedTs && !metasById.get(String(it.id))?.statusViewed && !markedSet.has(String(it.id))
                );
                if (!hasUnviewedAtOrBefore && viewedTs > prevMax) {
                    for (const j of related) chatStore.setRead('status:' + j, viewedTs);
                }
                didAdvance = true;
            } else if (viewedTs > prevMax) {
                for (const j of related) chatStore.setRead('status:' + j, viewedTs);
                didAdvance = true;
            }
            if (didAdvance) {
                updated++;
                storeVersion++;
                dismissPushedTag(`june-status-${posterCanon}`, posterCanon, { tab: 'updates' });
                emitEvent('updates', { sender: posterCanon, action: 'read' });
                emitEvent('chats', { statusViewed: posterCanon });
            }
        }
        return updated;
    }

    function extractEditedPayloadFromUpdate(updateMsg) {
        if (!updateMsg || typeof updateMsg !== 'object') return null;
        const inner = updateMsg.ephemeralMessage?.message || updateMsg;
        if (inner.protocolMessage) {
            const t = protoTypeOf(inner.protocolMessage);
            if (t === 0) return { kind: 'revoke', targetKey: inner.protocolMessage.key || null };
            if (t === 14 || inner.protocolMessage.editedMessage) {
                return {
                    kind: 'edit',
                    targetKey: inner.protocolMessage.key || null,
                    editedMessage: inner.protocolMessage.editedMessage || null,
                };
            }
            return null;
        }
        if (inner.editedMessage?.message) {
            const em = inner.editedMessage.message;
            if (em.protocolMessage?.editedMessage) {
                return {
                    kind: 'edit',
                    targetKey: em.protocolMessage.key || null,
                    editedMessage: em.protocolMessage.editedMessage,
                };
            }
            return { kind: 'edit', targetKey: null, editedMessage: em };
        }
        // Direct edited message object (e.g. conversation / extendedTextMessage / imageMessage caption)
        if (
            inner.conversation !== undefined ||
            inner.extendedTextMessage ||
            inner.imageMessage ||
            inner.videoMessage ||
            inner.documentMessage
        ) {
            return { kind: 'edit', targetKey: null, editedMessage: inner };
        }
        return null;
    }

    // Notify open background tabs & Web Push subscribers when an unread incoming message is edited
    // so the existing OS notification updates its text in-place (matching WhatsApp).
    function emitEditedMessageNotification(rawChatJid, targetId, editedText, { key = null, msg = null } = {}) {
        try {
            const canon = canonicalChat(rawChatJid) || stripDeviceJid(String(rawChatJid || ''));
            if (!canon || canon === 'status@broadcast' || canon.endsWith('@broadcast') || canon.endsWith('@newsletter')) {
                return false;
            }
            const id = String(targetId || '');
            const preview = String(editedText || '').trim().slice(0, 120);
            if (!id || !preview || isSystemNoticeText(preview)) return false;

            const aliases = Array.from(new Set([canon, String(rawChatJid || ''), ...getJidMap().related(canon)].filter(Boolean)));
            const muted = (chatStore.getChatMuteEnd?.(aliases) || 0) > Date.now();
            const archived = aliases.some((j) => chatStore.isArchived(j));
            if (muted || archived) return false;

            // Locate original message in RAM or SQLite to verify sender, fromMe, and unread state
            let origMsg = null;
            let origIdx = null;
            for (const a of aliases) {
                if (!origMsg && store?.messages?.get(a)?.has(id)) origMsg = store.messages.get(a).get(id);
                if (!origIdx) origIdx = chatStore.getIndexed?.(a, id) || null;
            }
            const fromMe = Boolean(
                origMsg?.key?.fromMe ??
                origIdx?.fromMe ??
                key?.fromMe ??
                msg?.key?.fromMe ??
                false
            );
            if (fromMe) return false;

            const origTs = (origMsg ? msgTs(origMsg) : 0) || Number(origIdx?.ts || 0) || Date.now();
            const now = Date.now();
            if (now - origTs > 24 * 60 * 60 * 1000) return false;
            const maxRead = getMaxReadTs(canon);
            const hadPush = pushedNotifTags.has(`june-msg-${canon}`);
            // Only update notification if the edited message is still unread or has an active notification!
            if (maxRead >= origTs && !hadPush) return false;

            const isGroup = canon.endsWith('@g.us');
            const name = chatDisplayName(canon, origMsg || msg) || cleanDisplayName(origIdx?.pushName) || formatPhonePretty(digits(canon)) || canon.split('@')[0];
            const rawParticipant = origMsg?.key?.participant || origMsg?.key?.participantAlt || origIdx?.sender || key?.participant || msg?.key?.participant || '';
            const sender = isGroup
                ? (formatGroupPreviewSender(rawParticipant, origMsg?.pushName || origIdx?.pushName || msg?.pushName) || null)
                : null;

            const notify = {
                id: `edit:${id}:${now}`,
                msgId: id,
                jid: canon,
                isGroup,
                isChannel: false,
                isEdit: true,
                name,
                sender,
                preview,
                muted: false,
                archived: false,
                ts: now,
            };
            emitEvent('message', { jid: canon, notify });
            return true;
        } catch (_) {
            return false;
        }
    }

    function applyEditedMessageText(chatJid, targetId, editedMessage, extraKey = null) {
        if (!targetId || !editedMessage) return false;
        const unwrapped = unwrapMessage(editedMessage);
        const media = extractMedia(unwrapped);
        const text = media ? String(media.caption || '') : String(messageText({ message: editedMessage }) || '');
        if (!text && !media) return false;
        const id = String(targetId);
        const chats = addressesOf(extraKey?.remoteJid, extraKey?.remoteJidAlt, chatJid);
        for (const c of chats) {
            chatStore.setMsgMeta(c, id, { editText: text, edited: true });
            chatStore.updateIndexText(c, id, text);
            chatStore.updateChatPreviewForMsg?.(c, id, text);
            emitEvent('chats', { jid: c });
        }
        const primary = canonicalChat(extraKey?.remoteJid || chatJid || chats[0] || '');
        const editPatch = { id, text };
        const sentEditNotif = primary ? emitEditedMessageNotification(primary, id, text, { key: extraKey }) : false;
        if (!sentEditNotif) {
            for (const c of chats) emitEvent('message', { jid: c, editPatch });
        } else if (primary) {
            emitEvent('message', { jid: primary, editPatch });
        }
        return true;
    }

    function handleMessageUpdate(updates) {
        try {
            for (const { key, update } of updates || []) {
                if (!key?.id || !key?.remoteJid) continue;
                linkKey(key);
                const msgId = String(key.id);
                const { chatJid, targets } = resolveReceiptTargets(key.remoteJid, msgId);

                // Handle live edits & revokes emitted by Baileys on messages.update
                // (including decrypted secretEncryptedMessage MESSAGE_EDIT updates!).
                if (update && update.message === null && update.messageStubType === 1) {
                    const chats = addressesOf(key.remoteJid, key.remoteJidAlt, chatJid);
                    let touchedStatus = false;
                    for (const c of chats) {
                        chatStore.setMsgMeta(c, msgId, { deleted: true });
                        chatStore.markIndexDeleted(c, msgId);
                        if (c === 'status@broadcast') {
                            touchedStatus = true;
                            try { store?.messages?.get('status@broadcast')?.delete(msgId); } catch (_) {}
                            try { chatStore.deleteStatusItem?.('status@broadcast', msgId); } catch (_) {}
                        } else {
                            emitEvent('message', { jid: c, deleteId: msgId });
                            emitEvent('chats', { jid: c });
                        }
                    }
                    if (touchedStatus) {
                        storeVersion++;
                        emitEvent('updates', { id: msgId, deleted: true });
                        emitEvent('chats', { statusUpdated: true });
                    }
                    continue;
                }
                if (update?.message && typeof update.message === 'object') {
                    const parsedUpd = extractEditedPayloadFromUpdate(update.message);
                    if (parsedUpd?.kind === 'revoke') {
                        const targetId = String(parsedUpd.targetKey?.id || msgId);
                        const chats = addressesOf(parsedUpd.targetKey?.remoteJid, key.remoteJid, key.remoteJidAlt, chatJid);
                        let touchedStatus = false;
                        for (const c of chats) {
                            chatStore.setMsgMeta(c, targetId, { deleted: true });
                            chatStore.markIndexDeleted(c, targetId);
                            if (c === 'status@broadcast') {
                                touchedStatus = true;
                                try { store?.messages?.get('status@broadcast')?.delete(targetId); } catch (_) {}
                                try { chatStore.deleteStatusItem?.('status@broadcast', targetId); } catch (_) {}
                            } else {
                                emitEvent('message', { jid: c, deleteId: targetId });
                                emitEvent('chats', { jid: c });
                            }
                        }
                        if (touchedStatus) {
                            storeVersion++;
                            emitEvent('updates', { id: targetId, deleted: true });
                            emitEvent('chats', { statusUpdated: true });
                        }
                        continue;
                    }
                    if (parsedUpd?.kind === 'edit' && parsedUpd.editedMessage) {
                        const targetId = String(parsedUpd.targetKey?.id || msgId);
                        if (applyEditedMessageText(chatJid || key.remoteJid, targetId, parsedUpd.editedMessage, parsedUpd.targetKey || key)) {
                            continue;
                        }
                    }
                }

                const st = normalizeStatus(update?.status);
                const hasReactions = Array.isArray(update?.reactions) || (update?.reaction && typeof update.reaction === 'object');
                // Baileys decodes 1:1 DM & @newsletter <receipt type="read-self"> (read on primary phone)
                // as messages.update with status === READ / PLAYED (for @newsletter Baileys sets fromMe=true).
                if (st != null && st >= STATUS.READ && String(key.remoteJid || '').endsWith('@newsletter')) {
                    markNewsletterReadByIds(key.remoteJid, [msgId], update?.messageTimestamp);
                } else if (!key.fromMe && st != null && st >= STATUS.READ) {
                    if (key.remoteJid === 'status@broadcast') {
                        markStatusesViewedFromPhone([msgId], key.participant || '', update?.messageTimestamp);
                    } else {
                        markChatReadByIds(key.remoteJid, [msgId], update?.messageTimestamp);
                    }
                    if (st === STATUS.PLAYED) {
                        for (const t of targets) markViewOnceOpened(t, msgId);
                    }
                }
                let statusChanged = false;
                if (st != null) {
                    let anyBlocked = false;
                    for (const t of targets) {
                        const changed = recordStatusMeta(t, msgId, st);
                        if (changed) statusChanged = true;
                        if (st === STATUS.PLAYED) markViewOnceOpened(t, msgId);
                        if (st >= STATUS.DELIVERY_ACK && isBlockedChat(t)) anyBlocked = true;
                        if (changed) {
                            emitEvent('chats', { jid: t, statusUpdate: { id: msgId, status: st } });
                        }
                    }
                    if (anyBlocked) {
                        refreshBlocklist(getSock(), { minIntervalMs: 5000 }).catch(() => {});
                    }
                    if (chatJid && chatJid.endsWith('@lid')) {
                        resolveLidViaSocket(chatJid, getSock()).then((pn) => {
                            if (pn && pn !== chatJid) {
                                if (recordStatusMeta(pn, msgId, st)) {
                                    emitEvent('chats', { jid: pn, statusUpdate: { id: msgId, status: st } });
                                    emitEvent('message', { jid: pn, statusUpdate: { id: msgId, status: st } });
                                }
                            }
                        }).catch(() => {});
                    }
                }
                if (Array.isArray(update?.reactions)) {
                    for (const r of update.reactions) {
                        applyReactionUpdate(chatJid, msgId, r?.text || '', reactionSender(r?.key), {
                            key: r?.key,
                            ts: r?.senderTimestampMs,
                        });
                    }
                } else if (update?.reaction && typeof update.reaction === 'object') {
                    const r = update.reaction;
                    applyReactionUpdate(chatJid, msgId, r.text || '', reactionSender(r.key || key), {
                        key: r.key || key,
                        ts: r.senderTimestampMs,
                    });
                }
                if (statusChanged || hasReactions || st == null) {
                    const payloadExtra = (st != null && statusChanged) ? { statusUpdate: { id: msgId, status: st } } : {};
                    for (const t of targets) emitEvent('message', { jid: t, ...payloadExtra });
                }
            }
        } catch (_) {}
    }

    // messages.reaction — Baileys emits { key: reactedToKey, reaction: { ...reactionMessage, key: stanzaKey } }.
    // reaction.text is the emoji (empty = removed); reaction.key identifies the reactor.
    function handleReactions(list) {
        try {
            for (const item of list || []) {
                const reactedTo = item?.key;
                const reaction = item?.reaction || {};
                if (!reactedTo?.id || !reactedTo?.remoteJid) continue;
                linkKey(reactedTo);
                linkKey(reaction?.key);
                if (reactedTo.remoteJid === 'status@broadcast') {
                    const rxText = typeof reaction.text === 'string' ? reaction.text.trim() : '';
                    const rxSender = reactionSender(reaction.key);
                    if (isReactionFromMe(reaction.key, rxSender)) {
                        const prevMeta = chatStore.getMsgMeta('status@broadcast', String(reactedTo.id)) || {};
                        const isHeart = rxText === '💚' || rxText === '❤️';
                        const patch = { statusReaction: rxText };
                        if (!rxText) {
                            patch.statusLiked = false;
                        } else if (isHeart) {
                            patch.statusLiked = true;
                        } else if (prevMeta.statusLiked == null) {
                            patch.statusLiked = false;
                        }
                        chatStore.setMsgMeta('status@broadcast', String(reactedTo.id), patch);
                        emitEvent('updates', { statusReacted: String(reactedTo.id) });
                    }
                    continue;
                }
                // Same canonical chat address as the message rows (a contact may be addressed by LID).
                const chatJid = canonicalChat(reactedTo.remoteJid);
                const rxText = typeof reaction.text === 'string' ? reaction.text.trim() : '';
                const rxSender = reactionSender(reaction.key);
                const rxTs = toTsMs(reaction.senderTimestampMs || item?.ts) || Date.now();
                applyReactionUpdate(
                    chatJid,
                    String(reactedTo.id),
                    rxText,
                    rxSender,
                    {
                        key: reaction.key,
                        ts: reaction.senderTimestampMs || item?.ts,
                        senderName: item?.pushName || '',
                    }
                );
                let rxNotify = null;
                if (rxText && !isReactionFromMe(reaction.key, rxSender) && !chatJid.endsWith('@newsletter') && (Date.now() - rxTs) < 120000) {
                    const aliases = Array.from(new Set([chatJid, reactedTo.remoteJid, ...getJidMap().related(chatJid)].filter(Boolean)));
                    const muted = (chatStore.getChatMuteEnd?.(aliases) || 0) > Date.now();
                    const archived = aliases.some((j) => chatStore.isArchived(j));
                    const isGroup = chatJid.endsWith('@g.us');
                    const name = chatDisplayName(chatJid, { pushName: item?.pushName }) || formatPhonePretty(digits(chatJid)) || chatJid.split('@')[0];
                    const sender = isGroup
                        ? (formatGroupPreviewSender(rxSender, item?.pushName) || null)
                        : null;
                    rxNotify = {
                        id: `rx:${reactedTo.id}:${rxSender || ''}:${rxText}`,
                        jid: chatJid,
                        isGroup,
                        isChannel: false,
                        isReaction: true,
                        name,
                        sender,
                        preview: `Reacted ${rxText} to a message`,
                        muted,
                        archived,
                        ts: rxTs,
                    };
                }
                emitEvent('message', rxNotify ? { jid: chatJid, notify: rxNotify } : { jid: chatJid });
                emitEvent('chats', { jid: chatJid });
            }
        } catch (_) {}
    }

    // message-receipt.update — per-participant receipts (this is how group
    // messages get ticks; messages.update carries no status for groups).
    // Baileys v7 emits timestamp fields (receiptTimestamp / readTimestamp / playedTimestamp)
    // rather than receipt.type, so inspect both shapes.
    function handleReceiptUpdate(receipts) {
        try {
            for (const { key, receipt } of receipts || []) {
                if (!key?.id || !key?.remoteJid) continue;
                linkKey(key);
                const type = receipt?.type;
                const playedTs = toLongNumber(receipt?.playedTimestamp);
                const readTs = toLongNumber(receipt?.readTimestamp);
                const isPlayed = type === 'played' || type === 'played-self' || playedTs > 0;
                const isRead = type === 'read' || type === 'read-self' || readTs > 0;
                const msgId = String(key.id);
                const { targets } = resolveReceiptTargets(key.remoteJid, msgId);
                if (isPlayed) {
                    for (const t of targets) markViewOnceOpened(t, msgId);
                }
                if (!key.fromMe) {
                    if (isRead || isPlayed) {
                        if (key.remoteJid === 'status@broadcast') {
                            markStatusesViewedFromPhone([msgId], receipt?.userJid || key.participant || '', readTs || playedTs);
                        } else if (
                            type === 'read-self' ||
                            type === 'played-self' ||
                            key.remoteJid.endsWith('@g.us') ||
                            isOwnCallJid(canonicalChat(receipt?.userJid || key.participant || ''))
                        ) {
                            markChatReadByIds(key.remoteJid, [msgId], readTs || playedTs);
                        }
                    }
                    if (isPlayed) {
                        for (const t of targets) {
                            emitEvent('message', { jid: t });
                            emitEvent('chats', { jid: t });
                        }
                    }
                    continue;
                }
                const status = isPlayed
                    ? STATUS.PLAYED
                    : (isRead ? STATUS.READ : STATUS.DELIVERY_ACK);
                for (const t of targets) {
                    if (recordStatusMeta(t, msgId, status)) {
                        emitEvent('message', { jid: t, statusUpdate: { id: msgId, status } });
                        emitEvent('chats', { jid: t, statusUpdate: { id: msgId, status } });
                    }
                }
            }
        } catch (_) {}
    }

    // Raw WhatsApp <receipt> stanza handler (ws 'CB:receipt').
    // Covers delivery/read receipts that Baileys' handleReceipt drops or misroutes:
    //  - type="read-self" / "played-self" from primary phone (1:1 DMs, groups, AND status@broadcast)
    //  - type="inactive" (delivered to recipient's backgrounded/secondary device)
    //  - type="delivery"
    //  - batched <item id="..."/> nodes inside <list> at content[1+] or directly under <receipt>
    function handleRawReceipt(node) {
        try {
            const attrs = node?.attrs;
            if (!attrs || !attrs.from) return 0;
            const rawFrom = String(attrs.from);
            const rawRecipient = attrs.recipient ? String(attrs.recipient) : '';
            const type = attrs.type;
            if (rawFrom.endsWith('@newsletter')) {
                if (type === 'read-self' || type === 'played-self' || type === 'view') {
                    const receiptTsMs = toTsMs(attrs.t) || Date.now();
                    const nlIds = new Set();
                    if (attrs.id) nlIds.add(String(attrs.id));
                    const collectNlIds = (children, depth) => {
                        if (!Array.isArray(children) || depth > 3) return;
                        for (const ch of children) {
                            if (!ch || typeof ch !== 'object') continue;
                            if (ch.tag === 'item') {
                                if (ch.attrs?.id) nlIds.add(String(ch.attrs.id));
                                if (ch.attrs?.server_id) nlIds.add(String(ch.attrs.server_id));
                            }
                            if (Array.isArray(ch.content)) collectNlIds(ch.content, depth + 1);
                        }
                    };
                    collectNlIds(node.content, 0);
                    const since = Date.now() - STATUS_WINDOW_MS;
                    const chItems = chatStore.channelStatusItems?.(rawFrom, since) || [];
                    const isStatusClass = attrs.class === 'status';
                    const matchedStatus = isStatusClass || chItems.some((item) => {
                        if (nlIds.has(String(item.id))) return true;
                        const raw = store?.messages?.get('channel_status@broadcast')?.get(item.id)
                            || chatStore.getRaw?.('channel_status@broadcast', item.id);
                        const sid = String(raw?.key?.server_id || '');
                        const stId = String(raw?.key?.stanza_id || '');
                        return (sid && nlIds.has(sid)) || (stId && nlIds.has(stId));
                    });
                    if (matchedStatus && chItems.length > 0) {
                        const prev = chatStore.getRead('chstatus:' + rawFrom) || 0;
                        const nextTs = Math.max(prev, receiptTsMs, chItems[chItems.length - 1]?.ts || 0);
                        chatStore.setRead('chstatus:' + rawFrom, nextTs);
                        emitEvent('updates', { sender: rawFrom, channelStatusViewed: true });
                        return 1;
                    }
                    // Regular Channel feed read-self / played-self from primary phone!
                    if (!isStatusClass && (type === 'read-self' || type === 'played-self')) {
                        return markNewsletterReadByIds(rawFrom, Array.from(nlIds), receiptTsMs) ? 1 : 0;
                    }
                }
                return 0;
            }
            const isSelfReadType = type === 'read-self' || type === 'played-self';
            const isStatusReceipt = rawFrom === 'status@broadcast' || rawRecipient === 'status@broadcast';
            if (isStatusReceipt && !isSelfReadType) return 0;
            if (!isStatusReceipt && rawFrom.endsWith('@broadcast')) return 0;

            // Learn LID <-> PN mappings carried on receipt attributes.
            if (attrs.recipient && attrs.recipient_pn) getJidMap().link(attrs.recipient, attrs.recipient_pn);
            if (attrs.recipient && attrs.recipient_lid) getJidMap().link(attrs.recipient, attrs.recipient_lid);
            if (attrs.participant && attrs.participant_pn) getJidMap().link(attrs.participant, attrs.participant_pn);
            if (attrs.participant && attrs.participant_lid) getJidMap().link(attrs.participant, attrs.participant_lid);
            if (attrs.from && attrs.sender_pn) getJidMap().link(attrs.from, attrs.sender_pn);
            if (attrs.from && attrs.sender_lid) getJidMap().link(attrs.from, attrs.sender_lid);

            let status = null;
            if (type === undefined || type === '' || type === 'delivery' || type === 'inactive') {
                status = STATUS.DELIVERY_ACK;
            } else if (type === 'read' || type === 'read-self') {
                status = STATUS.READ;
            } else if (type === 'played' || type === 'played-self') {
                status = STATUS.PLAYED;
            } else {
                // Ignore retry, sender, hist_sync, peer_msg, server-error, enc_rekey_retry, etc.
                return 0;
            }

            // Collect attrs.id plus every nested <item id="..."/> (handles both <list><item/></list>
            // at any child index and direct <item/> children).
            const idSet = new Set();
            if (attrs.id) idSet.add(String(attrs.id));
            const collectIds = (children, depth) => {
                if (!Array.isArray(children) || depth > 3) return;
                for (const ch of children) {
                    if (!ch || typeof ch !== 'object') continue;
                    if (ch.tag === 'item' && ch.attrs?.id) idSet.add(String(ch.attrs.id));
                    if (Array.isArray(ch.content)) collectIds(ch.content, depth + 1);
                }
            };
            collectIds(node.content, 0);
            if (!idSet.size) return 0;

            const receiptTsMs = toTsMs(attrs.t) || Date.now();

            // Primary phone read a chat or viewed a status (`type="read-self"` / `"played-self"`).
            // Never treat this as an outgoing blue-tick receipt; instead advance local read/viewed cursors!
            if (isSelfReadType) {
                const idList = Array.from(idSet);
                if (isStatusReceipt) {
                    return markStatusesViewedFromPhone(idList, attrs.participant || '', receiptTsMs);
                }
                const targetJid = rawFrom.endsWith('@g.us')
                    ? stripDeviceJid(rawFrom)
                    : stripDeviceJid(rawRecipient || rawFrom);
                markChatReadByIds(targetJid, idList, receiptTsMs);
                if (status === STATUS.PLAYED && targetJid) {
                    for (const msgId of idList) {
                        const { targets } = resolveReceiptTargets(targetJid, msgId);
                        for (const t of targets) {
                            markViewOnceOpened(t, msgId);
                            emitEvent('message', { jid: t });
                            emitEvent('chats', { jid: t });
                        }
                    }
                }
                return idList.length;
            }

            const actorJid = String(attrs.participant || rawFrom);
            const actorDigits = digits(actorJid);
            const isNodeFromMe = Boolean(actorDigits && myDigits().has(actorDigits));

            const isGroup = rawFrom.endsWith('@g.us');
            const remoteJid = stripDeviceJid(!isNodeFromMe || isGroup ? rawFrom : rawRecipient);
            if (!remoteJid) return 0;

            if (isNodeFromMe) {
                // Other own-device receipts (e.g. inactive/played) must never advance peer ticks.
                if (status === STATUS.PLAYED) {
                    for (const msgId of idSet) {
                        const { targets } = resolveReceiptTargets(remoteJid, msgId);
                        for (const t of targets) {
                            markViewOnceOpened(t, msgId);
                            emitEvent('message', { jid: t });
                            emitEvent('chats', { jid: t });
                        }
                    }
                }
                return 0;
            }

            // A direct receipt from a recipient for our outgoing message has no attrs.recipient.
            if (attrs.recipient && !isGroup) return 0;

            let updated = 0;
            let anyBlocked = false;
            for (const msgId of idSet) {
                const { chatJid, targets } = resolveReceiptTargets(remoteJid, msgId);
                if (status === STATUS.PLAYED) {
                    for (const t of targets) markViewOnceOpened(t, msgId);
                }
                if (isKnownIncomingMsg(targets, msgId)) continue;
                for (const t of targets) {
                    if (recordStatusMeta(t, msgId, status)) {
                        updated++;
                        emitEvent('chats', { jid: t, statusUpdate: { id: msgId, status } });
                        emitEvent('message', { jid: t, statusUpdate: { id: msgId, status } });
                    }
                    if (status >= STATUS.DELIVERY_ACK && isBlockedChat(t)) anyBlocked = true;
                }
                if (chatJid && chatJid.endsWith('@lid')) {
                    resolveLidViaSocket(chatJid, getSock()).then((pn) => {
                        if (pn && pn !== chatJid && recordStatusMeta(pn, msgId, status)) {
                            emitEvent('chats', { jid: pn, statusUpdate: { id: msgId, status } });
                            emitEvent('message', { jid: pn, statusUpdate: { id: msgId, status } });
                        }
                    }).catch(() => {});
                }
            }
            if (anyBlocked) {
                refreshBlocklist(getSock(), { minIntervalMs: 5000 }).catch(() => {});
            }
            return updated;
        } catch (_) {
            return 0;
        }
    }

    // lid-mapping.update — Baileys reports { pn, lid } for one person.
    // Saved contact names from the address book. LID entries are stored under their phone number.
    // Counts only (no names or numbers) so the log shows what WhatsApp sent after a link.
    function logContactStats(source, list) {
        try {
            const arr = Array.isArray(list) ? list : [];
            let withName = 0, withNotify = 0, withLid = 0;
            for (const c of arr) {
                if (c?.name) withName++;
                if (c?.notify) withNotify++;
                if (c?.lid) withLid++;
            }
        } catch (_) {}
    }

    // Push names (c.notify) are what a person sets for themselves. They are used only when no
    // saved name is known, and are kept apart from the phonebook.
    const notifyNames = new Map();  // canonical jid -> push name

    // Normalize WhatsApp timestamps (seconds, ms, or protobuf Long) to epoch ms.
    function toTsMs(v) {
        if (v == null) return 0;
        const n = typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
    }

    // Track chat/history sync status so the UI can show real-time sync progress.
    const syncState = {
        running: false,
        historyRunning: false,
        historySynced: false,
        historyChunks: 0,
        lastSyncAt: 0,
        lastHistoryAt: 0,
        groupsSynced: 0,
        autoSnapshotDone: false,
    };
    let syncInFlight = null;
    let lastKnownMe = null;

    function rememberMe(me) {
        try {
            if (!me || (!me.id && !me.lid)) return;
            lastKnownMe = {
                id: me.id || lastKnownMe?.id || null,
                lid: me.lid || lastKnownMe?.lid || null,
                name: (typeof me.name === 'string' && me.name.trim() && me.name.trim() !== '~')
                    ? me.name.trim()
                    : (lastKnownMe?.name || ''),
            };
            getJidMap().setSelf?.({ pn: lastKnownMe.id, lid: lastKnownMe.lid });
        } catch (_) {}
    }

    function notifyStatus(state) {
        try {
            const sock = getSock();
            rememberMe(sock?.authState?.creds?.me || sock?.user);
            emitEvent('status', { botState: state || getBotState() });
        } catch (_) {}
    }

    function handleContacts(list, source) {
        if (source) logContactStats(source, list);
        try {
            let changed = 0;
            for (const c of (Array.isArray(list) ? list : [])) {
                if (!c) continue;
                const explicitUsername = normalizeUsernameHandle(c.username || '');
                const rawName = cleanDisplayName(c.name);
                // Baileys' processContactAction emits `name: action.fullName || action.firstName || action.username`.
                // Never treat a username fallback (with or without leading '@') as a saved address-book name.
                const nameMatchesUsername = Boolean(
                    rawName && explicitUsername &&
                    normalizeUsernameHandle(rawName).toLowerCase() === explicitUsername.toLowerCase()
                );
                const name = rawName && !isUsernameHandle(rawName) && !nameMatchesUsername ? rawName : '';
                const rawNotify = cleanDisplayName(c.notify);
                const notifyMatchesUsername = Boolean(
                    rawNotify && explicitUsername &&
                    normalizeUsernameHandle(rawNotify).toLowerCase() === explicitUsername.toLowerCase()
                );
                const notify = rawNotify && !isUsernameHandle(rawNotify) && !notifyMatchesUsername ? rawNotify : '';
                const verified = cleanDisplayName(c.verifiedName);
                const username = normalizeUsernameHandle(
                    explicitUsername ||
                    (isUsernameHandle(rawName) ? rawName : '') ||
                    (isUsernameHandle(rawNotify) ? rawNotify : '')
                );
                // A contact can arrive under its LID, its phone number, or both. Save the name
                // under every address we know, so the chat shows it whichever address it uses.
                const addresses = new Set();
                let lidAddr = '';
                let pnAddr = '';
                for (const raw of [c.id, c.lid, c.phoneNumber]) {
                    const j = String(raw || '');
                    if (!/@(s\.whatsapp\.net|lid|bot)$/.test(j)) continue;
                    if (j.endsWith('@lid') && !lidAddr) lidAddr = stripDeviceJid(j);
                    if (j.endsWith('@s.whatsapp.net') && !pnAddr) pnAddr = stripDeviceJid(j);
                    addresses.add(j);
                    addresses.add(canonicalChat(j));
                }
                if (lidAddr && pnAddr) {
                    getJidMap().link(lidAddr, pnAddr);
                    addresses.add(lidAddr);
                    addresses.add(pnAddr);
                }
                if (verified) {
                    for (const j of addresses) chatStore.setFlag(j, 'business', true);
                }
                if (username) {
                    for (const j of addresses) chatStore.setUsername?.(j, username);
                }
                if (name) {
                    for (const j of addresses) chatStore.setContactName(j, name);
                    changed++;
                } else if (notify || verified) {
                    const push = notify || verified;
                    for (const j of addresses) {
                        notifyNames.set(j, push);
                        chatStore.setPushName?.(j, push);
                    }
                    changed++;
                }
            }
            if (changed > 0 && source && source !== 'history') {
                emitEvent('chats', { contacts: changed });
            }
        } catch (_) {}
    }

    function isBlockedChat(jid) {
        try {
            if (!jid) return false;
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter') || ownChatLabel(canon)) return false;
            const jm = getJidMap();
            for (const j of new Set([String(jid), canon, ...jm.related(canon), ...jm.related(String(jid))])) {
                if (chatStore.getFlag(j, 'blocked')) return true;
            }
            return false;
        } catch (_) { return false; }
    }

    function isBusinessChat(jid) {
        try {
            if (!jid) return false;
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter')) return false;
            const jm = getJidMap();
            for (const j of new Set([String(jid), canon, ...jm.related(canon), ...jm.related(String(jid))])) {
                if (chatStore.getFlag(j, 'business')) return true;
            }
            return false;
        } catch (_) { return false; }
    }

    function isSuspendedGroup(jid) {
        try {
            if (!jid) return false;
            const canon = canonicalChat(jid);
            if (!canon || !canon.endsWith('@g.us')) return false;
            return chatStore.getFlag(canon, 'suspended') || chatStore.getFlag(String(jid), 'suspended');
        } catch (_) { return false; }
    }

    function isBinaryNodeSuspended(node) {
        if (!node || typeof node !== 'object') return false;
        const tag = String(node.tag || '').toLowerCase();
        if (tag === 'suspended' || tag === 'terminated') return true;
        if (node.attrs && (node.attrs.suspended === 'true' || node.attrs.terminated === 'true')) return true;
        if (tag === 'error') {
            const code = String(node.attrs?.code || '');
            const txt = String(node.attrs?.text || '').toLowerCase();
            if (code === '423' || txt.includes('suspend') || txt.includes('locked')) return true;
        }
        if (Array.isArray(node.content)) {
            for (const child of node.content) {
                if (isBinaryNodeSuspended(child)) return true;
            }
        }
        return false;
    }

    async function syncSuspendedGroups(sock, participatingIds) {
        if (!sock || (typeof sock.query !== 'function' && typeof sock.groupMetadata !== 'function')) return 0;
        let marked = 0;
        try {
            const rows = typeof chatStore.listChats === 'function' ? chatStore.listChats(500) : [];
            const candidates = rows
                .filter((r) => r.isGroup || String(r.chatJid || '').endsWith('@g.us'))
                .map((r) => ({ jid: canonicalChat(r.chatJid), preview: r.preview || '' }))
                .filter((r) => r.jid && r.jid.endsWith('@g.us') && (!participatingIds.has(r.jid) || !r.preview))
                .slice(0, 25);

            for (const { jid } of candidates) {
                let suspended = null;
                if (typeof sock.query === 'function') {
                    try {
                        const res = await withTimeout(sock.query({
                            tag: 'iq',
                            attrs: { to: jid, xmlns: 'w:g2', type: 'get' },
                            content: [{ tag: 'query', attrs: { request: 'interactive' } }],
                        }), 6000);
                        if (isBinaryNodeSuspended(res)) {
                            suspended = true;
                        } else if (Array.isArray(res?.content) && res.content.some((c) => c?.tag === 'group')) {
                            suspended = false;
                        }
                    } catch (err) {
                        const code = Number(err?.output?.statusCode || err?.statusCode || err?.data?.attrs?.code || 0);
                        const msg = String(err?.message || err?.data?.attrs?.text || '').toLowerCase();
                        if (code === 423 || msg.includes('suspend') || msg.includes('locked')) {
                            suspended = true;
                        }
                    }
                } else if (typeof sock.groupMetadata === 'function') {
                    try {
                        const meta = await withTimeout(sock.groupMetadata(jid), 6000);
                        if (meta?.suspended === true) suspended = true;
                        else if (meta?.id) suspended = false;
                    } catch (err) {
                        const code = Number(err?.output?.statusCode || err?.statusCode || 0);
                        const msg = String(err?.message || '').toLowerCase();
                        if (code === 423 || msg.includes('suspend') || msg.includes('locked')) {
                            suspended = true;
                        }
                    }
                }
                if (suspended !== null) {
                    chatStore.setFlag(jid, 'suspended', suspended);
                    if (suspended) marked++;
                }
            }
            if (marked > 0) emitEvent('chats', { suspended: marked });
        } catch (_) {}
        return marked;
    }

    async function resolveLidViaSocket(lidJid, sock) {
        const clean = stripDeviceJid(lidJid);
        if (!clean || !clean.endsWith('@lid')) return canonicalChat(clean) || null;
        const already = canonicalChat(clean);
        if (already && already.endsWith('@s.whatsapp.net')) return already;
        if (!sock) return null;
        try { await getJidMap().enrich(clean, sock); } catch (_) {}
        const lidMap = sock.signalRepository?.lidMapping;
        if (typeof lidMap?.getPNForLID === 'function') {
            try {
                const pnRaw = await lidMap.getPNForLID(clean);
                if (pnRaw) {
                    const d = digits(pnRaw);
                    if (d) handleLidMapping({ lid: clean, pn: `${d}@s.whatsapp.net` });
                }
            } catch (_) {}
        }
        const resolved = canonicalChat(clean);
        return resolved && resolved.endsWith('@s.whatsapp.net') ? resolved : null;
    }

    let blocklistSyncInFlight = null;
    let lastBlocklistSyncAt = 0;

    function handleBlocklist(list, mode = 'set') {
        try {
            const arr = Array.isArray(list)
                ? list.map((x) => (typeof x === 'string' ? stripDeviceJid(x) : '')).filter((x) => /@(s\.whatsapp\.net|lid|bot)$/.test(x))
                : [];
            const jm = getJidMap();
            const touched = new Set();
            const unresolvedLids = [];
            if (mode === 'set') {
                for (const prev of (chatStore.listFlagged?.('blocked') || [])) {
                    touched.add(canonicalChat(prev));
                }
                chatStore.clearFlagAll?.('blocked');
                for (const raw of arr) {
                    const canon = canonicalChat(raw);
                    for (const j of new Set([raw, canon, ...jm.related(raw), ...jm.related(canon)])) {
                        chatStore.setFlag(j, 'blocked', true);
                    }
                    touched.add(canon);
                }
            } else {
                const blocked = mode !== 'remove';
                for (const raw of arr) {
                    const canon = canonicalChat(raw);
                    for (const j of new Set([raw, canon, ...jm.related(raw), ...jm.related(canon)])) {
                        chatStore.setFlag(j, 'blocked', blocked);
                    }
                    touched.add(canon);
                    if (raw.endsWith('@lid') && !canon.endsWith('@s.whatsapp.net')) {
                        unresolvedLids.push(raw);
                    }
                }
                // WhatsApp blocklist.update often addresses contacts by LID only (especially on
                // unblock, where pn_jid is omitted). Resolve LID -> PN asynchronously so the
                // canonical PN chat row is updated immediately too.
                if (unresolvedLids.length > 0) {
                    const sock = getSock();
                    if (sock) {
                        Promise.resolve().then(async () => {
                            let stillUnresolved = false;
                            const resolvedPns = new Set();
                            for (const lid of unresolvedLids) {
                                const pn = await resolveLidViaSocket(lid, sock);
                                if (pn) {
                                    for (const j of new Set([lid, pn, ...jm.related(lid), ...jm.related(pn)])) {
                                        chatStore.setFlag(j, 'blocked', blocked);
                                    }
                                    resolvedPns.add(pn);
                                } else {
                                    stillUnresolved = true;
                                }
                            }
                            if (resolvedPns.size > 0) {
                                emitEvent('chats', { blocklist: true });
                                for (const pn of resolvedPns) emitEvent('message', { jid: pn });
                            }
                            if (stillUnresolved && mode === 'remove') {
                                await refreshBlocklist(sock, { force: true });
                            }
                        }).catch(() => {});
                    }
                }
            }
            if (touched.size > 0 || mode === 'set') {
                emitEvent('chats', { blocklist: true });
                for (const j of touched) emitEvent('message', { jid: j });
            }
            return arr.length;
        } catch (_) { return 0; }
    }

    async function syncBlocklist(sock) {
        if (!sock || typeof sock.fetchBlocklist !== 'function') return 0;
        if (blocklistSyncInFlight) return blocklistSyncInFlight;
        blocklistSyncInFlight = (async () => {
            try {
                const rawList = await withTimeout(sock.fetchBlocklist(), 15000);
                const list = Array.isArray(rawList)
                    ? rawList.map((x) => (typeof x === 'string' ? stripDeviceJid(x) : '')).filter(Boolean)
                    : [];
                const jm = getJidMap();
                for (const j of list) {
                    if (j.endsWith('@lid')) {
                        await resolveLidViaSocket(j, sock);
                    }
                }
                lastBlocklistSyncAt = Date.now();
                const count = handleBlocklist(list, 'set');
                // Detect WhatsApp Business accounts among blocked contacts (so already-paired
                // sessions show "You blocked this business" without waiting for a new message).
                if (typeof sock.getBusinessProfile === 'function' && list.length) {
                    let bizUpdated = 0;
                    const seenBiz = new Set();
                    for (const j of list.slice(0, 30)) {
                        const canon = canonicalChat(j);
                        if (!canon || seenBiz.has(canon) || isBusinessChat(canon)) continue;
                        seenBiz.add(canon);
                        const target = canon.endsWith('@s.whatsapp.net') ? canon : j;
                        try {
                            const prof = await withTimeout(sock.getBusinessProfile(target), 6000);
                            const isBiz = Boolean(prof && (
                                prof.wid || prof.description || prof.category || prof.address || prof.email ||
                                (Array.isArray(prof.website) && prof.website.length > 0)
                            ));
                            if (isBiz) {
                                for (const addr of new Set([j, canon, ...jm.related(canon), ...jm.related(j)])) {
                                    chatStore.setFlag(addr, 'business', true);
                                }
                                bizUpdated++;
                            }
                        } catch (_) {}
                    }
                    if (bizUpdated > 0) emitEvent('chats', { blocklist: true, business: bizUpdated });
                }
                return count;
            } catch (err) {
                log(`[ WEB ] Blocklist sync skipped: ${err?.message || err}`, 'yellow');
                return 0;
            } finally {
                blocklistSyncInFlight = null;
            }
        })();
        return blocklistSyncInFlight;
    }

    function refreshBlocklist(sock, { minIntervalMs = 15000, force = false } = {}) {
        const active = sock || getSock();
        if (!active || typeof active.fetchBlocklist !== 'function') return Promise.resolve(0);
        if (blocklistSyncInFlight) return blocklistSyncInFlight;
        if (!force && lastBlocklistSyncAt && (Date.now() - lastBlocklistSyncAt) < minIntervalMs) {
            return Promise.resolve(0);
        }
        return syncBlocklist(active);
    }

    // Learn LID ↔ PN pairs from Baileys GroupParticipant entries.
    // In LID-addressed groups Baileys puts the LID in `p.id` and PN in `p.phoneNumber`
    // (leaving `p.lid` undefined); in PN-addressed groups `p.id` is PN and `p.lid` is LID.
    function learnGroupParticipants(participants) {
        if (!Array.isArray(participants)) return;
        for (const p of participants) {
            if (!p) continue;
            const id = String(p.id || '');
            const lid = p.lid || (id.endsWith('@lid') ? id : '');
            const pn = p.phoneNumber || (id.endsWith('@s.whatsapp.net') ? id : '');
            if (lid && pn) handleLidMapping({ lid, pn });
        }
    }

    const groupMetaRawCache = new Map(); // group jid -> { ts, meta }
    const aboutCache = new Map();        // contact jid -> { ts, about }
    const GROUP_META_RAW_TTL = 5 * 60 * 1000;
    const ABOUT_CACHE_TTL = 15 * 60 * 1000;

    function rememberGroupMeta(g) {
        if (!g || !g.id || !String(g.id).endsWith('@g.us')) return;
        const jid = String(g.id);
        const prev = groupMetaRawCache.get(jid)?.meta || {};
        const merged = {
            ...prev,
            ...g,
            participants: Array.isArray(g.participants) && g.participants.length ? g.participants : (prev.participants || []),
        };
        if (groupMetaRawCache.has(jid)) groupMetaRawCache.delete(jid);
        groupMetaRawCache.set(jid, { ts: Date.now(), meta: merged });
        capMapSize(groupMetaRawCache, maxGroupMetaEntries);
    }

    // Group metadata updates (groups.upsert / groups.update / groupFetchAllParticipating).
    function handleGroups(groups, source) {
        try {
            const list = Array.isArray(groups)
                ? groups
                : (groups && typeof groups === 'object' ? Object.values(groups) : []);
            let count = 0;
            for (const g of list) {
                if (!g) continue;
                const jid = String(g.id || '');
                if (!jid.endsWith('@g.us')) continue;
                rememberGroupMeta(g);
                const canon = getJidMap().canonical(jid);
                const subject = typeof g.subject === 'string' ? g.subject.trim() : '';
                if (subject) groupNames.set(canon, subject);
                learnGroupParticipants(g.participants);
                const ts = toTsMs(g.conversationTimestamp || g.subjectTime || g.creation || 0);
                if (typeof g.suspended === 'boolean') chatStore.setFlag(canon, 'suspended', g.suspended);
                chatStore.upsertChat?.({
                    jid: canon,
                    name: subject || null,
                    isGroup: true,
                    lastTs: ts,
                    unreadCount: -1,
                    muteEnd: -1,
                });
                count++;
            }
            if (count > 0 && source !== 'bootstrap') {
                emitEvent('chats', { groups: count });
            }
            return count;
        } catch (_) {
            return 0;
        }
    }

    function formatGroupPreviewSender(senderJid, pushName) {
        try {
            const raw = String(senderJid || '').trim();
            if (raw.endsWith('@g.us') || raw.endsWith('@newsletter')) return '';
            const canon = raw ? canonicalChat(raw) : '';
            if (canon && (canon.endsWith('@g.us') || myDigits().has(digits(canon)))) return '';
            // 1. Saved contact name (phonebook) wins — no "~" prefix (matches WhatsApp).
            if (canon) {
                const entry = chatStore.phonebookEntry?.(canon) || (raw !== canon ? chatStore.phonebookEntry?.(raw) : null);
                const saved = entry?.saved ? cleanDisplayName(entry.name) : '';
                if (saved) return saved;
            }
            // 2. Push name (from message, store, or contacts notify) gets "~ " prefix (matches WhatsApp).
            const push = cleanDisplayName(pushName || '')
                || (canon ? cleanDisplayName(notifyNames.get(canon) || '') : '')
                || (canon ? cleanDisplayName(chatStore.senderName?.(canon) || '') : '')
                || (raw && raw !== canon ? cleanDisplayName(chatStore.senderName?.(raw) || '') : '');
            if (push) {
                const stripped = push.replace(/^~\s*/, '').trim();
                if (stripped) return `~ ${stripped}`;
            }
            // 3. Phone number fallback (never raw LID digits).
            if (canon && canon.endsWith('@s.whatsapp.net')) {
                const d = digits(canon);
                if (d) return `+${d}`;
            }
            return '';
        } catch (_) { return ''; }
    }

    const HISTORY_SYNC_CHUNK_SIZE = 200;
    const historySyncQueue = [];
    let historySyncRunning = false;
    let historySyncImmediate = null;
    let destroyed = false;

    function inTx(fn) {
        return typeof chatStore.runInTransaction === 'function' ? chatStore.runInTransaction(fn) : fn();
    }

    function pumpHistorySyncQueue() {
        if (destroyed) {
            historySyncQueue.length = 0;
            historySyncRunning = false;
            historySyncImmediate = null;
            return;
        }
        if (historySyncRunning || !historySyncQueue.length) return;
        historySyncRunning = true;
        const job = historySyncQueue[0];
        const step = () => {
            historySyncImmediate = null;
            if (destroyed) {
                historySyncQueue.length = 0;
                historySyncRunning = false;
                return;
            }
            try {
                const end = Math.min(job.offset + HISTORY_SYNC_CHUNK_SIZE, job.messages.length);
                job.processSlice(job.offset, end);
                job.offset = end;
                if (job.offset < job.messages.length) {
                    historySyncImmediate = setImmediate(step);
                    return;
                }
                job.finalize();
            } catch (_) {}
            historySyncQueue.shift();
            historySyncRunning = false;
            if (historySyncQueue.length && !destroyed) {
                historySyncImmediate = setImmediate(pumpHistorySyncQueue);
            }
        };
        historySyncImmediate = setImmediate(step);
    }

    // Full history from WhatsApp (INITIAL_BOOTSTRAP / RECENT / PUSH_NAME / FULL / ON_DEMAND):
    // persists LID↔PN mappings, contacts, chat directory metadata (timestamps, unread counts,
    // archived/pinned/muted flags), and messages — just like official WhatsApp Web.
    function handleHistorySync(payload) {
        if (destroyed) return;
        try {
            const {
                chats = [],
                contacts = [],
                messages = [],
                lidPnMappings = [],
                syncType,
                progress,
            } = payload || {};

            // 1. Link LID ↔ PN mappings BEFORE indexing chats/contacts/messages so
            // every record lands under its canonical address without LID/PN duplicates.
            for (const m of (Array.isArray(lidPnMappings) ? lidPnMappings : [])) {
                handleLidMapping(m);
            }
            for (const c of (Array.isArray(chats) ? chats : [])) {
                if (!c?.id) continue;
                const cid = String(c.id);
                if (cid.endsWith('@lid') && c.pnJid) handleLidMapping({ lid: cid, pn: c.pnJid });
                else if (cid.endsWith('@s.whatsapp.net') && (c.lidJid || c.accountLid)) {
                    handleLidMapping({ lid: c.lidJid || c.accountLid, pn: cid });
                }
            }

            // 2. Contacts + 3. Chat directory entries batched in a single SQLite transaction.
            const isBootstrap = syncType === 0;
            const explicitUnread = new Map();
            const explicitNewsletterUnread = new Map();
            let syncedChats = 0;
            inTx(() => {
                handleContacts(contacts, 'history');

                for (const c of (Array.isArray(chats) ? chats : [])) {
                if (!c?.id) continue;
                // WhatsApp LID migration emits hidden duplicate shadow threads; WA Web ignores them.
                if (c.pnhDuplicateLidThread === true) continue;
                const rawId = String(c.id);
                if (rawId === 'status@broadcast' || rawId.endsWith('@broadcast')) continue;
                const rawDisplayName = cleanDisplayName(c.name || c.displayName || '');
                const dmName = isUsernameHandle(rawDisplayName) ? '' : rawDisplayName;
                const dmUsername = normalizeUsernameHandle(c.username || (isUsernameHandle(rawDisplayName) ? rawDisplayName : ''));
                const displayName = cleanDisplayName(c.name || c.displayName || c.username || '');
                if (rawId.endsWith('@newsletter')) {
                    const nlTs = toTsMs(c.conversationTimestamp || c.lastMessageRecvTimestamp || c.t || c.lastMsgTimestamp || 0);
                    const hasNlUnread = typeof c.unreadCount === 'number' && Number.isFinite(c.unreadCount) && c.unreadCount >= 0;
                    const nlUnread = hasNlUnread ? Math.floor(c.unreadCount) : -1;
                    recordDiscoveredChannel(rawId, {
                        name: displayName,
                        createdTs: nlTs,
                        ...(hasNlUnread ? { unreadCount: nlUnread } : {}),
                    });
                    if (hasNlUnread) {
                        explicitNewsletterUnread.set(rawId, nlUnread);
                        if (nlTs > 0) {
                            chatStore.setRead(rawId, Math.max(chatStore.getRead(rawId), nlTs));
                        }
                        if (nlUnread === 0) chatStore.setFlag(rawId, 'manual_unread', false);
                    }
                    if (c.markedAsUnread === true) chatStore.setFlag(rawId, 'manual_unread', true);
                    continue;
                }
                const canon = canonicalChat(rawId);
                const isGroup = canon.endsWith('@g.us');
                if (isGroup && rawDisplayName) {
                    groupNames.set(canon, rawDisplayName);
                } else if (!isGroup && !isMetaAiJid(canon) && (dmName || dmUsername || c.lidJid || c.accountLid || c.pnJid)) {
                    handleContacts([{
                        id: rawId,
                        lid: c.lidJid || c.accountLid,
                        phoneNumber: c.pnJid,
                        ...(dmName ? { name: dmName } : {}),
                        ...(dmUsername ? { username: dmUsername } : {}),
                    }]);
                }

                // In INITIAL_BOOTSTRAP, WhatsApp's phone provides exact ground-truth archived & pinned state.
                if (isBootstrap) {
                    chatStore.setArchived(canon, c.archived === true);
                    const isPinned = c.pinned === true || toTsMs(c.pinned) > 0;
                    chatStore.setFlag(canon, 'pinned', isPinned);
                } else {
                    if (typeof c.archived === 'boolean') chatStore.setArchived(canon, c.archived);
                    if ('pinned' in c && c.pinned !== undefined) {
                        const isPinned = c.pinned === true || toTsMs(c.pinned) > 0;
                        chatStore.setFlag(canon, 'pinned', isPinned);
                    }
                }
                if (c.markedAsUnread === true) chatStore.setFlag(canon, 'manual_unread', true);
                if (isGroup && (c.suspended === true || c.terminated === true)) {
                    chatStore.setFlag(canon, 'suspended', true);
                } else if (isGroup && c.suspended === false) {
                    chatStore.setFlag(canon, 'suspended', false);
                }

                const hasUnread = typeof c.unreadCount === 'number' && Number.isFinite(c.unreadCount) && c.unreadCount >= 0;
                const unreadCount = hasUnread ? Math.floor(c.unreadCount) : -1;
                if (hasUnread) explicitUnread.set(canon, unreadCount);
                const hasMentions = typeof c.unreadMentionCount === 'number' && Number.isFinite(c.unreadMentionCount) && c.unreadMentionCount >= 0;
                const unreadMentions = hasMentions ? Math.floor(c.unreadMentionCount) : -1;

                const lastTs = toTsMs(c.conversationTimestamp || c.lastMessageRecvTimestamp || c.t || 0);
                const muteEnd = c.muteEndTime != null ? toTsMs(c.muteEndTime) : -1;

                // Persist any group member tags/labels embedded on history-synced participants.
                if (isGroup && Array.isArray(c.participant)) {
                    for (const p of c.participant) {
                        const lbl = cleanDisplayName(p?.memberLabel?.label || '');
                        if (lbl && p?.userJid) recordMemberLabel(canon, p.userJid, lbl);
                    }
                }

                // Extract preview, status ticks, media kind, and group sender from inline most-recent message if present.
                let preview = '';
                let lastFromMe;
                let lastMsgId = '';
                let lastMedia;
                let lastSender;
                // Also inspect any inline `c.messages` for HistorySync `pinInChat` entries.
                if (Array.isArray(c.messages)) {
                    for (const row of c.messages) {
                        const im = row?.message || row;
                        if (im?.pinInChat) {
                            recordPinInChat(canon, im.pinInChat, msgTs(im), { targetMsg: im });
                        }
                    }
                }
                const inlineMsg = c.messages?.[0]?.message || c.messages?.[0];
                if (inlineMsg && !isSilentRow(inlineMsg) && (inlineMsg.message || inlineMsg.messageStubType != null || isViewOnceMsg(inlineMsg))) {
                    preview = String(messageText(inlineMsg, { resolveName: resolveStubActorName }) || '').slice(0, 120);
                    if (inlineMsg.key?.id) lastMsgId = String(inlineMsg.key.id);
                    if ((inlineMsg.message && !inlineMsg.messageStubType) || isViewOnceMsg(inlineMsg)) {
                        lastFromMe = !!inlineMsg.key?.fromMe;
                        lastMedia = mediaKindOf(inlineMsg);
                        lastSender = (isGroup && !lastFromMe)
                            ? (formatGroupPreviewSender(inlineMsg.key?.participant || inlineMsg.key?.participantAlt || inlineMsg.participant, inlineMsg.pushName) || null)
                            : null;
                    } else if (preview) {
                        lastFromMe = false;
                        lastMedia = null;
                        lastSender = null;
                    }
                    if (lastMsgId) {
                        const inlineSt = extractMessageStatus(inlineMsg);
                        if (inlineSt != null) recordStatusMeta(canon, lastMsgId, inlineSt);
                    }
                }

                chatStore.upsertChat?.({
                    jid: canon,
                    name: isMetaAiJid(canon) ? 'Meta AI' : (displayName || null),
                    isGroup,
                    lastTs,
                    preview: preview || null,
                    unreadCount,
                    unreadMentions,
                    muteEnd,
                    ...(typeof lastFromMe === 'boolean' ? { lastFromMe } : {}),
                    ...(lastMsgId ? { lastMsgId } : {}),
                    ...(lastMedia !== undefined ? { lastMedia } : {}),
                    ...(lastSender !== undefined ? { lastSender } : {}),
                });
                syncedChats++;
            }
            });

            // 4. Messages — index silently in SQLite transactions and coalesce SSE updates once at the end.
            // Large chunks (>200 msgs) yield via setImmediate between 200-msg transactions so a heavy
            // WhatsApp HistorySync dump can never freeze Node's event loop, /health, or other bots' pings.
            const msgList = Array.isArray(messages) ? messages : [];
            const newest = new Map();
            const newestNewsletterTs = new Map();
            let syncedMessages = 0;

            const processSlice = (start, end) => {
                inTx(() => {
                    for (let i = start; i < end; i++) {
                        const m = msgList[i];
                        if (!m?.key) continue;
                        logMessage(m, { silent: true, skipChatUpsert: true });
                        syncedMessages++;
                        if (isSilentRow(m)) continue;
                        const rawJid = String(m.key.remoteJid || '');
                        if (!rawJid || rawJid === 'status@broadcast' || rawJid.endsWith('@broadcast')) continue;
                        if (rawJid.endsWith('@newsletter')) {
                            const nlMsgTs = msgTs(m) || 0;
                            if (nlMsgTs > (newestNewsletterTs.get(rawJid) || 0)) {
                                newestNewsletterTs.set(rawJid, nlMsgTs);
                            }
                            continue;
                        }
                        const canon = canonicalChat(rawJid);
                        const ts = msgTs(m) || 0;
                        const txt = String(messageText(m, { resolveName: resolveStubActorName }) || '').slice(0, 120);
                        // Sync embedded reactions on historical WebMessageInfo rows so chat-list
                        // reaction previews ("You reacted ✅ to: ...") and bubble badges appear.
                        if (Array.isArray(m.reactions) && m.reactions.length && m.key.id) {
                            const mId = String(m.key.id);
                            for (const r of m.reactions) {
                                if (!r) continue;
                                applyReactionUpdate(canon, mId, typeof r.text === 'string' ? r.text : '', reactionSender(r.key), {
                                    key: r.key,
                                    ts: r.senderTimestampMs || ts,
                                    targetText: txt,
                                });
                            }
                        }
                        // Sync embedded pollUpdates on historical WebMessageInfo rows (DM/group polls).
                        if (Array.isArray(m.pollUpdates) && m.pollUpdates.length && m.key.id) {
                            const mId = String(m.key.id);
                            const pMeta = chatStore.getMsgMeta(canon, mId);
                            const pOpts = pMeta?.poll?.options || [];
                            if (pOpts.length) {
                                for (const pu of m.pollUpdates) {
                                    const selHashes = pu?.vote?.selectedOptions;
                                    if (!Array.isArray(selHashes)) continue;
                                    const voterKey = pu?.pollUpdateMessageKey;
                                    const voterRaw = voterKey?.fromMe
                                        ? myPnJid()
                                        : (voterKey?.participant || voterKey?.remoteJid || canon);
                                    if (!voterRaw) continue;
                                    const names = pollCrypto.namesFromHashes(selHashes, pOpts);
                                    const vTs = toLongNumber(pu?.senderTimestampMs) || ts || Date.now();
                                    applyVote(canon, mId, voterRaw, names, vTs);
                                }
                            }
                        }
                        if (!txt) continue;
                        const prev = newest.get(canon);
                        if (!prev || ts >= prev.ts) {
                            const isStub = !m.message && m.messageStubType != null;
                            const fromMe = isStub ? false : !!m.key.fromMe;
                            newest.set(canon, {
                                ts,
                                text: txt,
                                fromMe,
                                msgId: m.key.id ? String(m.key.id) : '',
                                media: isStub ? null : mediaKindOf(m),
                                sender: (canon.endsWith('@g.us') && !fromMe && !isStub)
                                    ? (formatGroupPreviewSender(m.key?.participant || m.key?.participantAlt || m.participant, m.pushName) || null)
                                    : null,
                            });
                        }
                    }
                });
            };

            const finalizeSync = () => {
                if (destroyed) return;
                inTx(() => {
                    for (const [canon, info] of newest) {
                        if (info.ts) {
                            chatStore.upsertChat?.({
                                jid: canon,
                                isGroup: canon.endsWith('@g.us'),
                                lastTs: info.ts,
                                preview: info.text || null,
                                lastFromMe: info.fromMe,
                                lastMsgId: info.msgId || undefined,
                                lastMedia: info.media,
                                lastSender: info.sender,
                                unreadCount: -1,
                                muteEnd: -1,
                            });
                            const prevRead = chatStore.getRead(canon);
                            const nextRead = Math.max(prevRead, info.ts);
                            const waUnread = explicitUnread.get(canon);
                            if (waUnread === 0) {
                                // WhatsApp explicitly reports 0 unread — advance cursor and clear synced unread.
                                chatStore.setRead(canon, nextRead);
                            } else if (typeof waUnread === 'number' && waUnread > 0) {
                                // Preserve WhatsApp's real unread count while anchoring read-ts so
                                // only messages arriving AFTER this sync add to it.
                                chatStore.setRead(canon, nextRead, { keepSyncedUnread: true });
                            } else {
                                // Follow-up chunk (e.g. RECENT/FULL/ON_DEMAND) without unreadCount:
                                // advance read-ts so historical messages never double-count as unread,
                                // while preserving any unread count already set by INITIAL_BOOTSTRAP.
                                chatStore.setRead(canon, nextRead, { keepSyncedUnread: true });
                            }
                        }
                    }

                    // Anchor @newsletter read cursors to the newest history-synced post so historical
                    // channel posts never inflate unread into 99+ while preserving WhatsApp's exact unreadCount.
                    for (const [nlJid, nlTs] of newestNewsletterTs) {
                        if (nlTs > 0) {
                            chatStore.setRead(nlJid, Math.max(chatStore.getRead(nlJid), nlTs));
                        }
                        if (explicitNewsletterUnread.get(nlJid) === 0) {
                            chatStore.setChannelUnread?.(nlJid, 0);
                            const cachedNl = channelMeta.get(nlJid);
                            if (cachedNl) cachedNl.unreadCount = 0;
                        }
                    }
                });

                syncState.historySynced = true;
                syncState.historyChunks += 1;
                syncState.lastHistoryAt = Date.now();
                if (progress === 100) syncState.historyRunning = false;

                if (syncedChats > 0 || syncedMessages > 0 || (Array.isArray(contacts) && contacts.length > 0)) {
                    log(
                        `[ WEB ] History sync (type=${syncType ?? '?'}${progress != null ? `, ${progress}%` : ''}): ` +
                        `${syncedChats} chats, ${Array.isArray(contacts) ? contacts.length : 0} contacts, ${syncedMessages} messages`,
                        'green'
                    );
                    emitEvent('chats', { synced: true, syncType, progress });
                    if (syncedMessages > 0) emitEvent('message', { synced: true });
                    emitEvent('updates', {});
                    emitEvent('status', { botState: getBotState() });
                }

                if (Array.isArray(payload?.statusV3Messages) && payload.statusV3Messages.length) {
                    handleHistoryStatuses(payload.statusV3Messages);
                }
                if (Array.isArray(payload?.callLogRecords) && payload.callLogRecords.length) {
                    handleHistoryCalls(payload.callLogRecords);
                }
            };

            if (msgList.length <= HISTORY_SYNC_CHUNK_SIZE && !historySyncRunning && historySyncQueue.length === 0) {
                if (msgList.length) processSlice(0, msgList.length);
                finalizeSync();
            } else {
                historySyncQueue.push({
                    messages: msgList,
                    offset: 0,
                    processSlice,
                    finalize: finalizeSync,
                });
                pumpHistorySyncQueue();
            }
        } catch (_) {}
    }

    // Import recent 24h status updates carried inside HistorySync.statusV3Messages
    // (which Baileys' processHistoryMessage drops during INITIAL_STATUS_V3 sync).
    function handleHistoryStatuses(statusMessages) {
        try {
            if (!Array.isArray(statusMessages) || !statusMessages.length) return 0;
            const cutoffTs = Date.now() - (STATUS_WINDOW_MS * 2);
            const viewedTracker = new Map(); // posterCanon -> { maxViewed, minUnviewed }
            let synced = 0;

            inTx(() => {
                for (const raw of statusMessages) {
                    if (!raw?.key?.id) continue;
                    const ts = msgTs(raw);
                    if (ts > 0 && ts < cutoffTs) continue;

                    const rawKey = raw.key || {};
                    const rawPart = rawKey.participant || raw.participant || rawKey.participantAlt || '';
                    const cleanPart = stripDeviceJid(rawPart);
                    const normalizedKey = {
                        ...rawKey,
                        remoteJid: 'status@broadcast',
                        ...(cleanPart && !rawKey.fromMe ? { participant: cleanPart } : {}),
                    };
                    const normalized = {
                        ...raw,
                        key: normalizedKey,
                        ...(cleanPart && !raw.participant ? { participant: cleanPart } : {}),
                    };

                    logMessage(normalized, { silent: true, skipChatUpsert: true });
                    try { store?.storeMessage?.('status@broadcast', normalized); } catch (_) {}
                    synced++;

                    // Preserve viewed/unviewed status ring state synced from primary phone.
                    if (!normalizedKey.fromMe && cleanPart && ts > 0) {
                        if (raw.statusAlreadyViewed === true) {
                            chatStore.setMsgMeta('status@broadcast', String(normalizedKey.id), { statusViewed: true });
                        }
                        const posterCanon = canonicalChat(cleanPart) || cleanPart;
                        let tr = viewedTracker.get(posterCanon);
                        if (!tr) {
                            tr = { maxViewed: 0, minUnviewed: Infinity };
                            viewedTracker.set(posterCanon, tr);
                        }
                        if (raw.statusAlreadyViewed === true) {
                            if (ts > tr.maxViewed) tr.maxViewed = ts;
                        } else if (ts < tr.minUnviewed) {
                            tr.minUnviewed = ts;
                        }
                    }
                }

                for (const [posterCanon, tr] of viewedTracker) {
                    if (tr.maxViewed > 0 && (tr.minUnviewed === Infinity || tr.maxViewed < tr.minUnviewed)) {
                        const cur = chatStore.getRead('status:' + posterCanon) || 0;
                        if (tr.maxViewed > cur) chatStore.setRead('status:' + posterCanon, tr.maxViewed);
                    }
                }
            });

            if (synced > 0) {
                log(`[ WEB ] History sync statuses: ${synced} status updates imported`, 'green');
                emitEvent('updates', { synced: true });
                emitEvent('chats', { synced: true });
            }
            return synced;
        } catch (_) {
            return 0;
        }
    }

    // Import historical call logs carried inside HistorySync.callLogRecords
    // (populates the Calls tab and 1:1 in-chat call cards — both answered with duration and unanswered).
    function handleHistoryCalls(callLogRecords, opts = {}) {
        try {
            if (!Array.isArray(callLogRecords) || !callLogRecords.length) return 0;
            const live = opts?.live === true;
            ensureCallsRepaired();
            let synced = 0;
            let cardsTouched = 0;
            const touchedPeers = new Set();

            for (const rec of callLogRecords) {
                if (!rec) continue;
                const ts = toTsMs(rec.startTime || rec._fallbackTs);
                if (!ts || ts <= 0) continue;

                const groupJid = (typeof rec.groupJid === 'string' && rec.groupJid.endsWith('@g.us'))
                    ? canonicalChat(rec.groupJid)
                    : null;
                const isGroup = Boolean(groupJid);

                let outgoing = false;
                const hasOwnIsIncoming = Object.prototype.hasOwnProperty.call(rec, 'isIncoming') && typeof rec.isIncoming === 'boolean';
                if (rec.callCreatorJid && isOwnCallJid(rec.callCreatorJid)) {
                    outgoing = true;
                } else if (hasOwnIsIncoming) {
                    outgoing = !rec.isIncoming;
                } else if (rec.callCreatorJid) {
                    outgoing = isOwnCallJid(rec.callCreatorJid);
                }

                const partJids = Array.isArray(rec.participants)
                    ? rec.participants.map((p) => p?.userJid).filter(Boolean)
                    : [];
                const extraJids = Array.isArray(rec._indexPeerJids) ? rec._indexPeerJids : [];
                const peerJid = isGroup
                    ? groupJid
                    : pickRemoteCallPeer(
                        outgoing
                            ? [...partJids, ...extraJids, rec.callCreatorJid]
                            : [rec.callCreatorJid, ...partJids, ...extraJids]
                    );
                if (!peerJid) continue;

                const durationSec = Math.max(0, Math.round(toLongNumber(rec.duration) || 0));
                const partRes = Array.isArray(rec.participants)
                    ? rec.participants.find((p) => p && p.callResult != null)?.callResult
                    : null;
                const rawRes = rec.callResult != null ? rec.callResult : partRes;
                let outcome = null;
                if (rawRes === 0 || rawRes === 'CONNECTED' || rawRes === 3 || rawRes === 'ACCEPTEDELSEWHERE' || durationSec > 0) {
                    outcome = 'answered';
                } else if (rawRes === 10 || rawRes === 'ONGOING') {
                    outcome = 'ringing';
                } else if (rawRes === 4 || rawRes === 'MISSED') {
                    outcome = outgoing ? 'no answer' : 'missed';
                } else if (rawRes === 1 || rawRes === 'REJECTED') {
                    outcome = outgoing ? 'rejected' : 'declined';
                } else if (
                    rawRes === 2 || rawRes === 'CANCELLED' ||
                    rawRes === 6 || rawRes === 'UNAVAILABLE' ||
                    rawRes === 8 || rawRes === 'FAILED' ||
                    rawRes === 9 || rawRes === 'ABANDONED'
                ) {
                    outcome = outgoing ? 'no answer' : 'missed';
                }
                if (!outcome) continue;

                let callId = String(rec.callId || '').trim();
                if (!callId) {
                    // If WhatsApp omitted callId on a live callLogAction, match a recent live call
                    // with the same peer & direction within ±2 minutes so we upgrade in-place.
                    for (const [cid, ent] of activeCalls.entries()) {
                        if (ent && ent.peerJid === peerJid && ent.outgoing === outgoing && Math.abs((ent.ts || 0) - ts) <= 120 * 1000) {
                            callId = cid;
                            break;
                        }
                    }
                }
                const existing = !isGroup ? getExistingCallCard(peerJid, callId, { outgoing, ts }) : null;
                if (!rec.callId && existing?.msgId) {
                    callId = String(existing.msgId).replace(/^CALL-/, '') || callId;
                }
                if (!callId) callId = `HIST-${ts}-${digits(peerJid) || 'call'}`;

                const video = Boolean(rec.isVideo);
                const dir = outgoing ? 'outgoing' : 'incoming';

                // Authoritative call log records (live callLogAction or non-ringing history) update webchat_calls.
                chatStore.recordCall(callId, peerJid, dir, outcome, video, ts, live || outcome !== 'ringing', durationSec);
                synced++;

                // Sync activeCalls tracker so a stale ring timer or stray <terminate> cannot downgrade it.
                const active = activeCalls.get(callId);
                if (active) {
                    if (outcome !== 'ringing' && active.ringTimer) {
                        clearTimeout(active.ringTimer);
                        active.ringTimer = null;
                    }
                    if (outcome === 'answered') active.accepted = true;
                    if (durationSec > (active.durationSecs || 0)) active.durationSecs = durationSec;
                    active.cardOutcome = outcome;
                    if (outcome !== 'ringing' && outcome !== 'answered') active.loggedMissed = true;
                }

                if (isGroup) continue;

                const callOutcomeCode = outcome === 'answered'
                    ? 0
                    : (outcome === 'ringing'
                        ? 5
                        : (!outgoing ? 1 : (outcome === 'rejected' ? 3 : 2)));

                const shouldUpsert = !existing || (
                    (existing.outcome === 'ringing' && outcome !== 'ringing') ||
                    (outcome === 'answered' && existing.outcome !== 'answered') ||
                    (durationSec > (existing.durationSecs || 0))
                );
                if (shouldUpsert) {
                    const effectiveDur = Math.max(durationSec, existing?.durationSecs || 0);
                    const latest = chatStore.latestKey?.(peerJid);
                    const isLatest = !latest || ts >= (Number(latest.ts) || 0) - 5000;
                    upsertCallCard(peerJid, callId, outgoing, video, callOutcomeCode, effectiveDur, ts, {
                        silent: !live,
                        skipPreviewBump: !live && !isLatest,
                        targetMsgId: existing?.msgId || null,
                    });
                    cardsTouched++;
                    touchedPeers.add(peerJid);
                }
            }

            if (synced > 0) {
                log(`[ WEB ] ${live ? 'Live call-log sync' : 'History sync calls'}: ${synced} calls (${cardsTouched} chat cards)`, 'green');
                emitEvent('calls', { synced: true });
                if (cardsTouched > 0 && !live) {
                    emitEvent('chats', { synced: true });
                    emitEvent('message', { synced: true });
                }
            }
            return synced;
        } catch (_) {
            return 0;
        }
    }

    function normalizeCallLogSyncAction(syncAction) {
        if (!syncAction) return null;
        if (syncAction.operation === 1 || syncAction.operation === 'REMOVE') return null;
        const value = syncAction?.syncAction?.value;
        const rec = value?.callLogAction?.callLogRecord;
        if (!rec) return null;
        const idx = Array.isArray(syncAction.index) ? syncAction.index : [];
        const idxStrings = idx.slice(1).map((x) => (x != null ? String(x).trim() : '')).filter(Boolean);
        const indexPeerJids = idxStrings.filter((s) => s.includes('@'));
        const fallbackCallId = !rec.callId
            ? (idxStrings.find((s) => !s.includes('@') && s.length >= 6) || '')
            : '';
        return {
            ...rec,
            callId: rec.callId || fallbackCallId || '',
            _fallbackTs: value.timestamp || 0,
            _indexPeerJids: indexPeerJids,
        };
    }

    async function handleCallLogSync(ev) {
        try {
            const rawRec = ev?.record;
            if (!rawRec) return 0;
            const idx = Array.isArray(ev?.index) ? ev.index : [];
            const idxStrings = idx.slice(1).map((x) => (x != null ? String(x).trim() : '')).filter(Boolean);
            const indexPeerJids = idxStrings.filter((s) => s.includes('@'));
            const fallbackCallId = !rawRec.callId
                ? (idxStrings.find((s) => !s.includes('@') && s.length >= 6) || String(ev?.id || '').trim())
                : '';
            const rec = {
                ...rawRec,
                callId: rawRec.callId || fallbackCallId || '',
                _fallbackTs: ev?.timestamp || 0,
                _indexPeerJids: indexPeerJids,
            };
            const sock = getSock();
            const unmappedLids = collectUnmappedCallLids([rec]).slice(0, 10);
            if (unmappedLids.length && sock?.signalRepository?.lidMapping) {
                await Promise.race([
                    Promise.allSettled(unmappedLids.map((lid) => getJidMap().enrich(lid, sock))),
                    new Promise((r) => setTimeout(r, 1500)),
                ]);
            }
            return handleHistoryCalls([rec], { live: true });
        } catch (_) {
            return 0;
        }
    }

    function collectUnmappedCallLids(records) {
        const lids = new Set();
        for (const rec of (records || [])) {
            if (!rec) continue;
            const cands = [
                rec.callCreatorJid,
                ...(Array.isArray(rec.participants) ? rec.participants.map((p) => p?.userJid) : []),
                ...(Array.isArray(rec._indexPeerJids) ? rec._indexPeerJids : []),
            ];
            for (const raw of cands) {
                if (typeof raw !== 'string' || !raw) continue;
                const clean = stripDeviceJid(raw);
                if (!clean.endsWith('@lid') || isOwnCallJid(clean)) continue;
                if (getJidMap().related(clean).length <= 1) lids.add(clean);
            }
        }
        return Array.from(lids);
    }

    // Intercept live WhatsApp App-State Sync mutations that Baileys' processSyncAction skips
    // (most critically SyncActionValue.callLogAction, which is how the primary phone delivers
    // completed outgoing/missed call logs & durations to linked devices!).
    function handleSyncAction(syncAction) {
        try {
            const value = syncAction?.syncAction?.value;
            if (!value) return 0;
            const idx = Array.isArray(syncAction.index) ? syncAction.index : [];
            if (value.userStatusMuteAction != null || idx[0] === 'userStatusMute') {
                const targetJid = stripDeviceJid(idx[1] || '');
                if (targetJid) {
                    const muted = Boolean(value.userStatusMuteAction?.muted);
                    const ts = toTsMs(value.timestamp) || Date.now();
                    return handleUserStatusMute({ jid: targetJid, muted, timestamp: ts }) ? 1 : 0;
                }
            }
            const enriched = normalizeCallLogSyncAction(syncAction);
            if (!enriched) return 0;
            const unmappedLids = collectUnmappedCallLids([enriched]);
            const sock = getSock();
            if (unmappedLids.length && sock?.signalRepository?.lidMapping) {
                Promise.race([
                    Promise.allSettled(unmappedLids.map((lid) => getJidMap().enrich(lid, sock))),
                    new Promise((r) => setTimeout(r, 1500)),
                ]).finally(() => {
                    try { handleHistoryCalls([enriched], { live: true }); } catch (_) {}
                });
                return 1;
            }
            return handleHistoryCalls([enriched], { live: true });
        } catch (_) {
            return 0;
        }
    }

    /* ── Hidden / Muted Statuses (App State `regular_high`) & Call Logs (App State `regular`) ── */
    let statusMutesSyncedAt = 0;
    let statusMutesSyncPromise = null;
    let callLogsSyncedAt = 0;
    let callLogsSyncPromise = null;
    let contactsAppStateSyncedAt = 0;
    let contactsAppStateSyncPromise = null;
    let serverSyncMuteTimer = null;
    let serverSyncCallTimer = null;
    let serverSyncContactTimer = null;

    function statusMuteAliasesFor(senderJids) {
        const list = Array.isArray(senderJids) ? senderJids : [senderJids];
        const out = new Set();
        for (const raw of list) {
            if (!raw) continue;
            const s = stripDeviceJid(String(raw));
            if (!s) continue;
            out.add(s);
            const canon = canonicalChat(s);
            if (canon) {
                out.add(canon);
                for (const r of getJidMap().related(canon)) {
                    if (r) out.add(stripDeviceJid(r));
                }
            }
            for (const r of getJidMap().related(s)) {
                if (r) out.add(stripDeviceJid(r));
            }
        }
        return Array.from(out);
    }

    function isStatusHiddenFor(senderJids) {
        const aliases = statusMuteAliasesFor(senderJids);
        if (!aliases.length) return false;
        if (aliases.some((j) => isOwnCallJid(j))) return false;
        return Boolean(chatStore.isStatusMuted?.(aliases));
    }

    function isStatusNotifyFor(senderJids) {
        const aliases = statusMuteAliasesFor(senderJids);
        if (!aliases.length) return false;
        if (aliases.some((j) => isOwnCallJid(j))) return false;
        return Boolean(chatStore.isStatusNotifyEnabled?.(aliases));
    }

    function handleUserStatusMute({ jid, muted, timestamp = Date.now(), emit = true } = {}) {
        const clean = stripDeviceJid(jid || '');
        if (!clean || isOwnCallJid(clean)) return false;
        const ts = toTsMs(timestamp) || Date.now();
        const canon = canonicalChat(clean) || clean;
        const changedRaw = chatStore.setStatusMute?.(clean, !!muted, ts);
        const changedCanon = canon !== clean ? chatStore.setStatusMute?.(canon, !!muted, ts) : false;
        // When unhiding, reconcile every known PN/LID alias so a hide stored under the other address never sticks.
        let changedAlias = false;
        if (!muted) {
            for (const alias of statusMuteAliasesFor([clean, canon])) {
                if (alias !== clean && alias !== canon) {
                    if (chatStore.setStatusMute?.(alias, false, ts)) changedAlias = true;
                }
            }
        }
        const changed = Boolean(changedRaw || changedCanon || changedAlias);
        if (changed && emit) {
            emitEvent('updates', { statusMuteChanged: true, sender: canon, muted: !!muted });
            emitEvent('chats', { statusMuteChanged: true, jid: canon });
        }
        return changed;
    }

    async function syncStatusMutesFromWhatsApp(sockOverride = null, { force = false } = {}) {
        const sock = sockOverride || getSock();
        if (!sock || typeof sock.query !== 'function' || !sock.authState?.keys?.get) return { ok: false, count: 0 };
        if (!force && statusMutesSyncedAt && (Date.now() - statusMutesSyncedAt) < 120000) {
            return { ok: true, cached: true, count: 0 };
        }
        if (statusMutesSyncPromise) return statusMutesSyncPromise;

        statusMutesSyncPromise = (async () => {
            const syncStartedAt = Date.now();
            const keyCache = new Map();
            const getAppStateSyncKey = async (base64Key) => {
                if (keyCache.has(base64Key)) return keyCache.get(base64Key) || undefined;
                try {
                    const res = await sock.authState.keys.get('app-state-sync-key', [base64Key]);
                    const rawKey = res?.[base64Key];
                    if (!rawKey) {
                        keyCache.set(base64Key, null);
                        return undefined;
                    }
                    const keyObj = waProto.Message.AppStateSyncKeyData.fromObject(rawKey);
                    keyCache.set(base64Key, keyObj);
                    return keyObj;
                } catch (_) {
                    keyCache.set(base64Key, null);
                    return undefined;
                }
            };

            let totalDecoded = 0;
            let skippedRecords = 0;
            let changedAny = false;
            const seenMutedAliases = new Set();

            const recordMutation = (mutation) => {
                totalDecoded += 1;
                const idx = Array.isArray(mutation?.index) ? mutation.index : [];
                const val = mutation?.syncAction?.value;
                if (!val) return;
                if (idx[0] !== 'userStatusMute' && val.userStatusMuteAction == null) return;
                const targetJid = stripDeviceJid(idx[1] || '');
                if (!targetJid || isOwnCallJid(targetJid)) return;
                const muted = Boolean(val.userStatusMuteAction?.muted);
                const ts = toTsMs(val.timestamp) || syncStartedAt;
                if (muted) {
                    for (const a of statusMuteAliasesFor(targetJid)) seenMutedAliases.add(a);
                }
                if (handleUserStatusMute({ jid: targetJid, muted, timestamp: ts, emit: false })) {
                    changedAny = true;
                }
            };

            const decodeRecordListDefensively = async (records) => {
                for (const rec of (records || [])) {
                    try {
                        await decodeSyncdMutations([rec], newLTHashState(), getAppStateSyncKey, recordMutation, false);
                    } catch (_) {
                        skippedRecords += 1;
                    }
                }
            };

            try {
                let version = 0;
                let returnSnapshot = true;
                let pages = 0;
                let hadCollection = false;

                while (pages < 8) {
                    pages += 1;
                    const resNode = await withTimeout(sock.query({
                        tag: 'iq',
                        attrs: {
                            to: 's.whatsapp.net',
                            xmlns: 'w:sync:app:state',
                            type: 'set',
                        },
                        content: [{
                            tag: 'sync',
                            attrs: {},
                            content: [{
                                tag: 'collection',
                                attrs: {
                                    name: 'regular_high',
                                    version: String(version),
                                    return_snapshot: returnSnapshot ? 'true' : 'false',
                                },
                            }],
                        }],
                    }), 10000);

                    const decoded = await extractSyncdPatches(resNode, {});
                    const col = decoded?.regular_high;
                    if (!col) break;
                    hadCollection = true;

                    if (col.snapshot) {
                        const snapVer = toLongNumber(col.snapshot.version?.version) || 0;
                        if (snapVer > version) version = snapVer;
                        try {
                            const { mutationMap } = await decodeSyncdSnapshot(
                                'regular_high',
                                col.snapshot,
                                getAppStateSyncKey,
                                undefined,
                                false
                            );
                            for (const k of Object.keys(mutationMap || {})) recordMutation(mutationMap[k]);
                        } catch (_) {
                            await decodeRecordListDefensively(col.snapshot.records || []);
                        }
                    }

                    for (const patch of (col.patches || [])) {
                        const pVer = toLongNumber(patch.version?.version) || 0;
                        if (pVer > version) version = pVer;
                        const muts = Array.isArray(patch.mutations) ? [...patch.mutations] : [];
                        if (patch.externalMutations) {
                            try {
                                const ext = await downloadExternalPatch(patch.externalMutations, {});
                                if (Array.isArray(ext?.mutations)) muts.push(...ext.mutations);
                            } catch (_) {
                                skippedRecords += 1;
                            }
                        }
                        try {
                            await decodeSyncdMutations(muts, newLTHashState(), getAppStateSyncKey, recordMutation, false);
                        } catch (_) {
                            await decodeRecordListDefensively(muts);
                        }
                    }

                    if (!col.hasMorePatches) break;
                    returnSnapshot = false;
                }

                // If a complete snapshot decoded cleanly with zero skipped records, clear any stale local
                // mute whose record no longer exists in WhatsApp's snapshot (e.g. pruned REMOVE mutation).
                if (hadCollection && skippedRecords === 0 && totalDecoded > 0) {
                    for (const row of (chatStore.listStatusMutes?.() || [])) {
                        if (!row.muted) continue;
                        if (row.updatedTs >= syncStartedAt - 5000) continue;
                        const aliases = statusMuteAliasesFor(row.jid);
                        if (!aliases.some((a) => seenMutedAliases.has(a))) {
                            if (chatStore.setStatusMute?.(row.jid, false, syncStartedAt)) changedAny = true;
                        }
                    }
                }

                if (hadCollection && (totalDecoded > 0 || skippedRecords === 0)) {
                    statusMutesSyncedAt = Date.now();
                }
                if (changedAny) {
                    emitEvent('updates', { statusMuteChanged: true });
                    emitEvent('chats', { statusMuteChanged: true });
                }
                return { ok: hadCollection, totalDecoded, skippedRecords, mutedCount: seenMutedAliases.size };
            } catch (_) {
                return { ok: false, count: 0 };
            } finally {
                statusMutesSyncPromise = null;
            }
        })();

        return statusMutesSyncPromise;
    }

    // Defensive App-State Sync fetcher for WhatsApp's `regular` collection (`SyncActionValue.callLogAction`).
    // Baileys' built-in resyncAppState parks/aborts the entire `regular` collection if even one older
    // record references a rotated key or fails LTHash MAC check, and skips snapshots after reconnect.
    // Decoding each record defensively recovers every outgoing phone call, missed call, and call duration
    // stored in WhatsApp's `regular` collection — both on startup and live after every call ends!
    async function syncCallLogsFromWhatsApp(sockOverride = null, { force = false, live = false } = {}) {
        const sock = sockOverride || getSock();
        if (!sock || typeof sock.query !== 'function' || !sock.authState?.keys?.get) return { ok: false, synced: 0 };
        if (!force && callLogsSyncedAt && (Date.now() - callLogsSyncedAt) < 90000) {
            return { ok: true, cached: true, synced: 0 };
        }
        if (callLogsSyncPromise) return callLogsSyncPromise;

        callLogsSyncPromise = (async () => {
            const keyCache = new Map();
            const getAppStateSyncKey = async (base64Key) => {
                if (keyCache.has(base64Key)) return keyCache.get(base64Key) || undefined;
                try {
                    const res = await sock.authState.keys.get('app-state-sync-key', [base64Key]);
                    const rawKey = res?.[base64Key];
                    if (!rawKey) {
                        keyCache.set(base64Key, null);
                        return undefined;
                    }
                    const keyObj = waProto.Message.AppStateSyncKeyData.fromObject(rawKey);
                    keyCache.set(base64Key, keyObj);
                    return keyObj;
                } catch (_) {
                    keyCache.set(base64Key, null);
                    return undefined;
                }
            };

            let totalDecoded = 0;
            let skippedRecords = 0;
            const collected = [];

            const recordMutation = (mutation) => {
                totalDecoded += 1;
                const rec = normalizeCallLogSyncAction(mutation);
                if (rec) collected.push(rec);
            };

            const decodeRecordListDefensively = async (records) => {
                for (const rec of (records || [])) {
                    try {
                        await decodeSyncdMutations([rec], newLTHashState(), getAppStateSyncKey, recordMutation, false);
                    } catch (_) {
                        skippedRecords += 1;
                    }
                }
            };

            try {
                let version = 0;
                let returnSnapshot = true;
                let pages = 0;
                let hadCollection = false;

                while (pages < 8) {
                    pages += 1;
                    const resNode = await withTimeout(sock.query({
                        tag: 'iq',
                        attrs: {
                            to: 's.whatsapp.net',
                            xmlns: 'w:sync:app:state',
                            type: 'set',
                        },
                        content: [{
                            tag: 'sync',
                            attrs: {},
                            content: [{
                                tag: 'collection',
                                attrs: {
                                    name: 'regular',
                                    version: String(version),
                                    return_snapshot: returnSnapshot ? 'true' : 'false',
                                },
                            }],
                        }],
                    }), 10000);

                    const decoded = await extractSyncdPatches(resNode, {});
                    const col = decoded?.regular;
                    if (!col) break;
                    hadCollection = true;

                    if (col.snapshot) {
                        const snapVer = toLongNumber(col.snapshot.version?.version) || 0;
                        if (snapVer > version) version = snapVer;
                        try {
                            const { mutationMap } = await decodeSyncdSnapshot(
                                'regular',
                                col.snapshot,
                                getAppStateSyncKey,
                                undefined,
                                false
                            );
                            for (const k of Object.keys(mutationMap || {})) recordMutation(mutationMap[k]);
                        } catch (_) {
                            await decodeRecordListDefensively(col.snapshot.records || []);
                        }
                    }

                    for (const patch of (col.patches || [])) {
                        const pVer = toLongNumber(patch.version?.version) || 0;
                        if (pVer > version) version = pVer;
                        const muts = Array.isArray(patch.mutations) ? [...patch.mutations] : [];
                        if (patch.externalMutations) {
                            try {
                                const ext = await downloadExternalPatch(patch.externalMutations, {});
                                if (Array.isArray(ext?.mutations)) muts.push(...ext.mutations);
                            } catch (_) {
                                skippedRecords += 1;
                            }
                        }
                        try {
                            await decodeSyncdMutations(muts, newLTHashState(), getAppStateSyncKey, recordMutation, false);
                        } catch (_) {
                            await decodeRecordListDefensively(muts);
                        }
                    }

                    if (!col.hasMorePatches) break;
                    returnSnapshot = false;
                }

                // Resolve any @lid call participants/creators before importing so calls always land
                // in the contact's canonical @s.whatsapp.net thread (never split on an unmapped @lid).
                if (collected.length) {
                    const unmappedLids = collectUnmappedCallLids(collected).slice(0, 40);
                    if (unmappedLids.length && sock?.signalRepository?.lidMapping) {
                        await Promise.race([
                            Promise.allSettled(unmappedLids.map((lid) => getJidMap().enrich(lid, sock))),
                            new Promise((r) => setTimeout(r, 2500)),
                        ]);
                    }
                }

                const synced = collected.length ? handleHistoryCalls(collected, { live }) : 0;
                if (hadCollection && (totalDecoded > 0 || skippedRecords === 0)) {
                    callLogsSyncedAt = Date.now();
                }
                return { ok: hadCollection, totalDecoded, skippedRecords, synced };
            } catch (_) {
                return { ok: false, synced: 0 };
            } finally {
                callLogsSyncPromise = null;
            }
        })();

        return callLogsSyncPromise;
    }

    // Defensive App-State Sync fetcher for WhatsApp's `critical_unblock_low` collection (`contactAction`).
    // Recovers every real saved address-book contact name (`fullName`/`firstName` + LID<->PN links)
    // without letting `action.username` masquerade as a saved contact name, and without aborting the
    // whole address book if a single legacy record references a rotated app-state key.
    async function syncSavedContactsFromWhatsApp(sockOverride = null, { force = false } = {}) {
        const sock = sockOverride || getSock();
        if (!sock || typeof sock.query !== 'function' || !sock.authState?.keys?.get) return { ok: false, synced: 0 };
        if (!force && contactsAppStateSyncedAt && (Date.now() - contactsAppStateSyncedAt) < 120000) {
            return { ok: true, cached: true, synced: 0 };
        }
        if (contactsAppStateSyncPromise) return contactsAppStateSyncPromise;

        contactsAppStateSyncPromise = (async () => {
            const keyCache = new Map();
            const getAppStateSyncKey = async (base64Key) => {
                if (keyCache.has(base64Key)) return keyCache.get(base64Key) || undefined;
                try {
                    const res = await sock.authState.keys.get('app-state-sync-key', [base64Key]);
                    const rawKey = res?.[base64Key];
                    if (!rawKey) {
                        keyCache.set(base64Key, null);
                        return undefined;
                    }
                    const keyObj = waProto.Message.AppStateSyncKeyData.fromObject(rawKey);
                    keyCache.set(base64Key, keyObj);
                    return keyObj;
                } catch (_) {
                    keyCache.set(base64Key, null);
                    return undefined;
                }
            };

            let totalDecoded = 0;
            let skippedRecords = 0;
            const collected = [];

            const recordMutation = (mutation) => {
                totalDecoded += 1;
                const action = mutation?.syncAction?.value?.contactAction;
                if (!action) return;
                const op = mutation?.operation;
                if (op === waProto.SyncdMutation.SyncdOperation.REMOVE || op === 1) return;
                const idx = Array.isArray(mutation?.index) ? mutation.index : [];
                const id = stripDeviceJid(String(idx[1] || ''));
                if (!id || !/@(s\.whatsapp\.net|lid)$/.test(id)) return;
                const lid = action.lidJid ? stripDeviceJid(String(action.lidJid)) : undefined;
                const pn = id.endsWith('@s.whatsapp.net')
                    ? id
                    : (action.pnJid ? stripDeviceJid(String(action.pnJid)) : undefined);
                const realName = cleanDisplayName(action.fullName || action.firstName || '');
                const username = normalizeUsernameHandle(action.username || '');
                if (!realName && !username && !(lid && pn)) return;
                collected.push({
                    id,
                    lid,
                    phoneNumber: pn,
                    ...(realName && !isUsernameHandle(realName) ? { name: realName } : {}),
                    ...(username ? { username } : {}),
                });
            };

            const decodeRecordListDefensively = async (records) => {
                for (const rec of (records || [])) {
                    try {
                        await decodeSyncdMutations([rec], newLTHashState(), getAppStateSyncKey, recordMutation, false);
                    } catch (_) {
                        skippedRecords += 1;
                    }
                }
            };

            try {
                let version = 0;
                let returnSnapshot = true;
                let pages = 0;
                let hadCollection = false;

                while (pages < 10) {
                    pages += 1;
                    const resNode = await withTimeout(sock.query({
                        tag: 'iq',
                        attrs: {
                            to: 's.whatsapp.net',
                            xmlns: 'w:sync:app:state',
                            type: 'set',
                        },
                        content: [{
                            tag: 'sync',
                            attrs: {},
                            content: [{
                                tag: 'collection',
                                attrs: {
                                    name: 'critical_unblock_low',
                                    version: String(version),
                                    return_snapshot: returnSnapshot ? 'true' : 'false',
                                },
                            }],
                        }],
                    }), 15000);

                    const decoded = await extractSyncdPatches(resNode, {});
                    const col = decoded?.critical_unblock_low;
                    if (!col) break;
                    hadCollection = true;

                    if (col.snapshot) {
                        const snapVer = toLongNumber(col.snapshot.version?.version) || 0;
                        if (snapVer > version) version = snapVer;
                        try {
                            const { mutationMap } = await decodeSyncdSnapshot(
                                'critical_unblock_low',
                                col.snapshot,
                                getAppStateSyncKey,
                                undefined,
                                false
                            );
                            for (const k of Object.keys(mutationMap || {})) recordMutation(mutationMap[k]);
                        } catch (_) {
                            await decodeRecordListDefensively(col.snapshot.records || []);
                        }
                    }

                    for (const patch of (col.patches || [])) {
                        const pVer = toLongNumber(patch.version?.version) || 0;
                        if (pVer > version) version = pVer;
                        const muts = Array.isArray(patch.mutations) ? [...patch.mutations] : [];
                        if (patch.externalMutations) {
                            try {
                                const ext = await downloadExternalPatch(patch.externalMutations, {});
                                if (Array.isArray(ext?.mutations)) muts.push(...ext.mutations);
                            } catch (_) {
                                skippedRecords += 1;
                            }
                        }
                        if (!muts.length) continue;
                        try {
                            await decodeSyncdMutations(muts, newLTHashState(), getAppStateSyncKey, recordMutation, false);
                        } catch (_) {
                            await decodeRecordListDefensively(muts);
                        }
                    }

                    returnSnapshot = false;
                    if (!col.hasMorePatches) break;
                }

                if (collected.length) {
                    handleContacts(collected, 'appstate-contacts');
                    chatStore.flush?.();
                    try { chatStore.setKv?.('contacts_appstate_v1', String(Date.now())); } catch (_) {}
                    log(`[ WEB ] App-state contacts sync: ${collected.length} saved contact(s) restored (decoded ${totalDecoded}, skipped ${skippedRecords})`, 'green');
                }
                if (hadCollection) contactsAppStateSyncedAt = Date.now();
                return { ok: hadCollection, totalDecoded, skippedRecords, synced: collected.length };
            } catch (_) {
                return { ok: false, synced: 0 };
            } finally {
                contactsAppStateSyncPromise = null;
            }
        })();

        return contactsAppStateSyncPromise;
    }

    function handleRawServerSyncNotification(node) {
        try {
            const cols = getBinaryNodeChildren(node, 'collection');
            const names = new Set(cols.map((c) => c?.attrs?.name).filter(Boolean));
            if (names.has('critical_unblock_low')) {
                clearTimeout(serverSyncContactTimer);
                serverSyncContactTimer = setTimeout(() => {
                    serverSyncContactTimer = null;
                    syncSavedContactsFromWhatsApp(getSock(), { force: true }).catch(() => {});
                }, 900);
                serverSyncContactTimer.unref?.();
            }
            if (names.has('regular_high')) {
                clearTimeout(serverSyncMuteTimer);
                serverSyncMuteTimer = setTimeout(() => {
                    serverSyncMuteTimer = null;
                    syncStatusMutesFromWhatsApp(getSock(), { force: true }).catch(() => {});
                }, 700);
                serverSyncMuteTimer.unref?.();
            }
            if (names.has('regular')) {
                clearTimeout(serverSyncCallTimer);
                serverSyncCallTimer = setTimeout(() => {
                    serverSyncCallTimer = null;
                    syncCallLogsFromWhatsApp(getSock(), { force: true, live: true }).catch(() => {});
                }, 700);
                serverSyncCallTimer.unref?.();
            }
        } catch (_) {}
    }

    function handleHistoryStatus(st) {
        try {
            if (!st) return;
            if (st.status === 'complete' || st.status === 'paused') {
                syncState.historyRunning = false;
                syncState.historySynced = true;
            } else {
                syncState.historyRunning = true;
            }
            emitEvent('status', { botState: getBotState() });
            emitEvent('chats', { synced: true });
        } catch (_) {}
    }

    // Bootstrap chats/groups/contacts/app-state for already-paired sessions (where WhatsApp
    // does not re-send INITIAL_BOOTSTRAP) and for manual "Sync chats" requests.
    async function bootstrapChats(sock, { forceAppStateSnapshot = false, ensureAppStateSynced = null } = {}) {
        const activeSock = sock || getSock();
        if (!activeSock) return { ok: false, error: 'bot is not connected' };
        if (syncInFlight) return syncInFlight;

        syncInFlight = (async () => {
            syncState.running = true;
            emitEvent('status', { botState: getBotState() });
            let groupsSynced = 0;
            let appStateCollections = 0;
            try {
                rememberMe(activeSock.authState?.creds?.me || activeSock.user);

                // 1. Fetch all WhatsApp groups the account belongs to.
                const participatingIds = new Set();
                if (typeof activeSock.groupFetchAllParticipating === 'function') {
                    try {
                        const groups = await withTimeout(activeSock.groupFetchAllParticipating(), 20000);
                        for (const gid of Object.keys(groups || {})) participatingIds.add(canonicalChat(gid));
                        groupsSynced = handleGroups(groups, 'bootstrap');
                        syncState.groupsSynced = groupsSynced;
                    } catch (err) {
                        log(`[ WEB ] Group sync skipped: ${err?.message || err}`, 'yellow');
                    }
                }

                // 2. App-state sync (contacts, archived, pinned, muted, unread chats, LID↔PN).
                // On a cold WebChat DB with an already-paired session, app-state-sync-version
                // may already be at the latest version so incremental resync emits 0 events.
                // Clearing version keys once forces WhatsApp to return the full encrypted snapshot.
                const coldDb = !syncState.autoSnapshotDone &&
                    (chatStore.phonebookSize?.() || 0) < 3 &&
                    (chatStore.chatCount?.() || 0) <= groupsSynced + 2;
                const wantSnapshot = forceAppStateSnapshot || coldDb;

                if (wantSnapshot && typeof activeSock.resyncAppState === 'function') {
                    syncState.autoSnapshotDone = true;
                    const snapshotCollections = ['critical_unblock_low', 'regular_high', 'regular_low', 'regular'];
                    for (const col of snapshotCollections) {
                        try {
                            if (activeSock.authState?.keys?.set) {
                                await activeSock.authState.keys.set({ 'app-state-sync-version': { [col]: null } });
                            }
                            await withTimeout(activeSock.resyncAppState([col], true), 25000);
                            appStateCollections++;
                        } catch (err) {
                            log(`[ WEB ] App-state snapshot (${col}) skipped: ${err?.message || err}`, 'yellow');
                        }
                    }
                } else if (typeof ensureAppStateSynced === 'function') {
                    try {
                        await withTimeout(ensureAppStateSynced(activeSock), 25000);
                        appStateCollections++;
                    } catch (_) {}
                }

                // 3. Fetch WhatsApp blocklist & business flags so blocked contacts show
                // "You blocked this person/business" immediately on already-paired sessions.
                await syncBlocklist(activeSock);

                // 4. Detect suspended groups (e.g. groups missing from participating list or
                // returning <suspended/> / 423 on w:g2) so they show "This group is suspended".
                await syncSuspendedGroups(activeSock, participatingIds);

                // 5. Defensively sync call logs (`regular`), hidden status mutes (`regular_high`),
                // and saved address-book contacts (`critical_unblock_low`, one-time backfill or on manual sync).
                const needContactsSync = forceAppStateSnapshot || !chatStore.getKv?.('contacts_appstate_v1');
                await Promise.allSettled([
                    syncCallLogsFromWhatsApp(activeSock, { force: forceAppStateSnapshot }),
                    syncStatusMutesFromWhatsApp(activeSock, { force: forceAppStateSnapshot }),
                    ...(needContactsSync ? [syncSavedContactsFromWhatsApp(activeSock, { force: true })] : []),
                ]);

                rememberMe(activeSock.authState?.creds?.me || activeSock.user);
                syncState.lastSyncAt = Date.now();
                chatStore.flush?.();
                const chatsCount = chatStore.chatCount?.() || 0;
                const contactsCount = chatStore.phonebookSize?.() || 0;
                log(`[ WEB ] Chat bootstrap complete: ${groupsSynced} groups, ${chatsCount} chats, ${contactsCount} contacts`, 'green');
                emitEvent('chats', { synced: true, groupsSynced });
                emitEvent('status', { botState: getBotState() });
                prewarmAvatars().catch(() => {});
                return {
                    ok: true,
                    groupsSynced,
                    appStateCollections,
                    chatsCount,
                    contactsCount,
                    historySynced: syncState.historySynced,
                };
            } finally {
                syncState.running = false;
                syncInFlight = null;
                emitEvent('status', { botState: getBotState() });
            }
        })();

        return syncInFlight;
    }

    function onSocketOpen(sock, opts = {}) {
        try {
            rememberMe(sock?.authState?.creds?.me || sock?.user);
            webPresenceOnline = false;
            subscribed.clear();
            if (activeVisibleTabs > 0) syncWebOnlinePresence(true);
            notifyStatus('connected');
            prewarmChannelMetas();
            const jitter = highDensity ? Math.floor(Math.random() * 12000) : 0;
            const avatarWarmTimer = setTimeout(() => {
                if (getSock() !== sock) return;
                prewarmAvatars(highDensity ? { concurrency: 1, delayMs: 220 } : undefined).catch(() => {});
            }, 5000 + jitter);
            avatarWarmTimer.unref?.();
            Promise.resolve(voipBridge.attachSocket(sock)).catch(() => {});
            if (!sock || sock.__webChatBootstrapped) return;
            sock.__webChatBootstrapped = true;
            const timer = setTimeout(() => {
                if (getSock() !== sock) return;
                bootstrapChats(sock, {
                    forceAppStateSnapshot: false,
                    ensureAppStateSynced: opts.ensureAppStateSynced,
                }).catch(() => {});
            }, 4000 + Math.floor(jitter * 0.5));
            timer.unref?.();
            // Pull hidden/muted statuses (`userStatusMute` in `regular_high`) shortly after connect,
            // plus one automatic fallback retry if app-state sync keys were still arriving.
            const muteTimer = setTimeout(() => {
                if (getSock() !== sock) return;
                syncStatusMutesFromWhatsApp(sock, { force: true }).catch(() => {});
            }, 2500 + Math.floor(jitter * 0.4));
            muteTimer.unref?.();
            const muteRetryTimer = setTimeout(() => {
                if (getSock() !== sock || statusMutesSyncedAt > 0) return;
                syncStatusMutesFromWhatsApp(sock, { force: true }).catch(() => {});
            }, 15000 + jitter);
            muteRetryTimer.unref?.();
            // Pull call logs (`callLogAction` in `regular`) shortly after connect + one retry
            // so outgoing phone calls, missed calls, and synced durations appear immediately.
            const callSyncTimer = setTimeout(() => {
                if (getSock() !== sock) return;
                syncCallLogsFromWhatsApp(sock, { force: true }).catch(() => {});
            }, 3000 + Math.floor(jitter * 0.6));
            callSyncTimer.unref?.();
            const callSyncRetryTimer = setTimeout(() => {
                if (getSock() !== sock || callLogsSyncedAt > 0) return;
                syncCallLogsFromWhatsApp(sock, { force: true }).catch(() => {});
            }, 18000 + jitter);
            callSyncRetryTimer.unref?.();
        } catch (_) {}
    }

    function handleLidMapping(mapping) {
        try {
            if (!mapping) return;
            let pn = mapping.pn || mapping.pnJid || null;
            let lid = mapping.lid || mapping.lidJid || null;
            if (!pn || !lid) return;
            if (!String(pn).includes('@')) pn = `${pn}@s.whatsapp.net`;
            if (!String(lid).includes('@')) lid = `${lid}@lid`;
            getJidMap().link(lid, pn);
        } catch (_) {}
    }

    /* ── media cache (in-memory only, bounded) ──────────────────────────── */

    function cacheMedia(key, entry) {
        if (mediaCache.has(key)) {
            mediaCacheBytes -= mediaCache.get(key).size;
            mediaCache.delete(key);
        }
        mediaCache.set(key, entry);
        mediaCacheBytes += entry.size;
        while (mediaCache.size > maxMediaEntries || mediaCacheBytes > maxMediaBytes) {
            const oldestKey = mediaCache.keys().next().value;
            const old = mediaCache.get(oldestKey);
            if (!old) break;
            mediaCacheBytes -= old.size;
            mediaCache.delete(oldestKey);
        }
    }

    function thumbnailFallback(content) {
        if (!content || typeof content !== 'object') return null;
        for (const [field, mime] of [['pngThumbnail', 'image/png'], ['jpegThumbnail', 'image/jpeg']]) {
            const raw = content[field];
            if (!raw) continue;
            let buf = null;
            if (Buffer.isBuffer(raw)) buf = raw;
            else if (ArrayBuffer.isView(raw)) buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
            else if (typeof raw === 'string' && raw.length > 16) {
                try { buf = Buffer.from(raw, 'base64'); } catch (_) {}
            }
            if (buf && buf.length > 16) return { buf, mime };
        }
        return null;
    }

    async function resolveMedia(jid, msgId) {
        // Search across all linked addresses (LID ↔ PN) in both memory and SQLite raw storage.
        const candidates = getJidMap().related(jid);
        let msg = null;
        let foundJid = jid;
        const key = `${canonicalChat(jid)}|${msgId}`;
        const cached = mediaCache.get(key);
        if (cached && Date.now() - cached.ts < MEDIA_CACHE_TTL_MS) {
            return { buf: cached.buf, mime: cached.mime, fileName: cached.fileName, kind: cached.kind };
        }
        for (const cj of candidates) {
            const m = store?.messages?.get(cj)?.get(msgId);
            if (m) { msg = m; foundJid = cj; break; }
        }
        if (!msg) {
            for (const cj of candidates) {
                const raw = chatStore.getRaw(cj, msgId);
                if (raw) { msg = raw; foundJid = cj; break; }
            }
        }
        if (!msg && typeof chatStore.getRawByMsgId === 'function') {
            const raw = chatStore.getRawByMsgId(msgId);
            if (raw) {
                msg = raw;
                foundJid = raw?.key?.remoteJid || jid;
            }
        }
        if (!msg) return { error: 404, message: 'message not in recent store (media expired)' };
        let media = extractMedia(unwrapMessage(msg.message || {}));
        if (!media) return { error: 400, message: 'not a media message' };
        let buf = null;
        let playMime = media.mime;
        let lastErr = null;
        const isNewsletter = String(jid || '').endsWith('@newsletter') || jid === 'channel_status@broadcast';
        try {
            buf = await downloadMedia(media.content, media.kind, { isNewsletter });
        } catch (err) {
            lastErr = err;
            // Historical media CDN links expire after a while; ask the primary phone
            // to re-upload via Baileys' updateMediaMessage when connected (not applicable to public Channels).
            const sock = getSock();
            if (!isNewsletter && sock && typeof sock.updateMediaMessage === 'function') {
                try {
                    const refreshed = await withTimeout(sock.updateMediaMessage(msg), 12000);
                    const refreshedMedia = extractMedia(unwrapMessage((refreshed || msg).message || {}));
                    if (refreshedMedia) {
                        media = refreshedMedia;
                        playMime = media.mime;
                        buf = await downloadMedia(media.content, media.kind, { isNewsletter });
                        try { chatStore.saveRaw(foundJid, msgId, msgTs(refreshed || msg) || Date.now(), refreshed || msg); } catch (_) {}
                        lastErr = null;
                    }
                } catch (reErr) {
                    lastErr = reErr;
                }
            }
            if (!buf) {
                const thumb = thumbnailFallback(media.content);
                if (thumb) {
                    buf = thumb.buf;
                    playMime = thumb.mime;
                    lastErr = null;
                }
            }
        }
        if (!buf) throw (lastErr || new Error('media download failed'));
        // WhatsApp voice notes are Ogg/Opus, which iPhone Safari cannot play (the player spins forever).
        // Convert them to MP3 for the browser. If conversion fails, serve the original file.
        let playBuf = buf;
        if (media.kind === 'audio' && /ogg|opus/i.test(playMime || '')) {
            try {
                playBuf = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-codec:a', 'libmp3lame', '-b:a', '64k', '-f', 'mp3', 'pipe:1'], buf);
                playMime = 'audio/mpeg';
            } catch (_) {
                playBuf = buf; playMime = media.mime;
            }
        }
        const entry = { buf: playBuf, mime: playMime, fileName: media.fileName, kind: media.kind, size: playBuf.length, ts: Date.now() };
        cacheMedia(key, entry);
        return { buf: entry.buf, mime: entry.mime, fileName: entry.fileName, kind: entry.kind };
    }

    /* ── avatars (RAM + SQLite persistent SWR + background pre-warmer) ─── */

    function avatarEtag(buf) {
        return `W/"${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)}"`;
    }

    function putAvatarMem(key, entry) {
        if (avatarCache.has(key)) avatarCache.delete(key);
        else if (avatarCache.size >= maxAvatarEntries) {
            avatarCache.delete(avatarCache.keys().next().value);
        }
        avatarCache.set(key, entry);
    }

    function isDefinitiveMissingAvatarErr(err) {
        if (!err) return false;
        const code = Number(err?.output?.statusCode || err?.data || err?.statusCode || 0);
        if (code === 401 || code === 404) return true;
        const msg = String(err?.message || err || '').toLowerCase();
        return msg.includes('item-not-found') || msg.includes('not-authorized') || msg.includes('404') || msg.includes('401');
    }

    function avatarCandidates(rawJid, canon) {
        const list = [];
        const add = (j) => {
            const s = String(j || '').trim();
            if (s && JID_RE.test(s) && !list.includes(s)) list.push(s);
        };
        add(canon);
        add(rawJid);
        try {
            for (const r of getJidMap().related(canon)) add(r);
            if (rawJid && rawJid !== canon) {
                for (const r of getJidMap().related(rawJid)) add(r);
            }
        } catch (_) {}
        // Prefer phone/group/newsletter JIDs over @lid because WhatsApp profilePictureUrl
        // resolves standard JIDs most reliably.
        list.sort((a, b) => (a.endsWith('@lid') ? 1 : 0) - (b.endsWith('@lid') ? 1 : 0));
        return list;
    }

    function invalidateAvatar(rawJid, { markMissing = false, emit = false } = {}) {
        const canon = canonicalChat(rawJid) || String(rawJid || '').trim();
        if (!canon) return;
        const keys = new Set([canon, String(rawJid || '').trim()]);
        try {
            for (const r of getJidMap().related(canon)) keys.add(r);
            if (rawJid && rawJid !== canon) {
                for (const r of getJidMap().related(rawJid)) keys.add(r);
            }
        } catch (_) {}
        const now = Date.now();
        for (const k of keys) {
            if (!k) continue;
            avatarCache.delete(k);
            avatarCache.delete(`full:${k}`);
            if (markMissing) {
                chatStore.setAvatar?.(k, { missing: true, ts: now });
            } else {
                chatStore.deleteAvatar?.(k);
            }
        }
        if (markMissing) {
            putAvatarMem(canon, { buf: null, mime: '', etag: '', missing: true, ts: now });
        }
        if (emit) {
            emitEvent('avatar', { jid: canon, removed: !!markMissing, v: now });
        }
    }

    // Heal WhatsApp Channel picture URLs in case a binary w:mex metadata payload
    // packed full-res and 192x192 preview paths back-to-back (or glued trailing
    // description / 16-digit timestamp bytes onto `_nc_cat`).
    function sanitizeChannelPictureUrl(raw) {
        if (typeof raw !== 'string') return '';
        let s = raw.trim();
        if (!s) return '';
        if (s.startsWith('http://')) s = 'https://' + s.slice(7);
        else if (s.startsWith('/')) s = 'https://pps.whatsapp.net' + s;
        if (!s.startsWith('https://')) return '';

        const qIdx = s.indexOf('?');
        if (qIdx !== -1) {
            const queryPart = s.slice(qIdx + 1);
            const secondPath = queryPart.search(/\/(?:m1\/)?v\/t\d+/);
            if (secondPath !== -1) {
                s = s.slice(0, qIdx + 1 + secondPath);
            }
            s = s.replace(/([?&]_nc_cat=\d{1,3})(?:[^\d&].*|\d{4,}.*)$/, '$1');
            s = s.replace(/([?&]oe=[0-9A-Fa-f]{8})(?:[^&].*)$/, '$1');
        }
        if (/\/(?:m1\/)?v\/t\d+/.test(s)) {
            if (/[?&]oh=[^&]{0,12}$/.test(s)) return '';
            if (qIdx !== -1 && /[?&]oe=/.test(s) && !/[?&]oe=[0-9A-Fa-f]{8}(?:&|$)/.test(s)) return '';
        }
        return s;
    }

    async function fetchAndStoreAvatar(rawJid, { size = 'preview', emitOnChange = false, prevEtag = '', hadBuf = false } = {}) {
        const canon = canonicalChat(rawJid) || String(rawJid || '').trim();
        if (!canon || !JID_RE.test(canon)) return null;
        const isFull = size === 'full';
        const memKey = isFull ? `full:${canon}` : canon;
        const existing = avatarInFlight.get(memKey);
        if (existing) return existing;

        const task = (async () => {
            const sock = getSock();
            if (!sock) return null;
            const isNewsletter = canon.endsWith('@newsletter');
            if (!isNewsletter && typeof sock.profilePictureUrl !== 'function') return null;

            const triedUrls = new Set();
            const tryDownloadUrl = async (candidateUrl) => {
                const clean = isNewsletter ? sanitizeChannelPictureUrl(candidateUrl) : String(candidateUrl || '').trim();
                if (!clean || triedUrls.has(clean)) return null;
                triedUrls.add(clean);
                try {
                    const resp = await withTimeout(fetch(clean), 7000);
                    if (!resp || !resp.ok) return null;
                    const ct = String(resp.headers.get('content-type') || '');
                    if (ct && !ct.toLowerCase().startsWith('image/') && !ct.toLowerCase().includes('octet-stream')) {
                        return null;
                    }
                    const buf = Buffer.from(await resp.arrayBuffer());
                    if (!buf.length) return null;
                    return { buf, mime: ct || 'image/jpeg' };
                } catch (_) {
                    return null;
                }
            };

            let fetched = null;
            let definitiveMissing = false;
            let sawTransientError = false;

            if (isNewsletter) {
                const tryMetaUrls = async (metaObj) => {
                    if (!metaObj) return null;
                    const ordered = isFull
                        ? [metaObj.pictureUrl, metaObj.previewUrl]
                        : [metaObj.previewUrl, metaObj.pictureUrl];
                    for (const u of ordered) {
                        if (!u) continue;
                        const got = await tryDownloadUrl(u);
                        if (got) return got;
                    }
                    return null;
                };

                try {
                    const chanMeta = await loadChannelMeta(canon);
                    fetched = await tryMetaUrls(chanMeta);
                    // Cached signed URL expired (403) or picture was missing: force one fresh
                    // newsletterMetadata lookup to obtain a fresh signed URL before falling back.
                    if (!fetched) {
                        const freshMeta = await loadChannelMeta(canon, { force: true });
                        fetched = await tryMetaUrls(freshMeta);
                    }
                } catch (_) {
                    sawTransientError = true;
                }
            }

            if (!fetched && typeof sock.profilePictureUrl === 'function') {
                const candidates = avatarCandidates(rawJid, canon);
                const types = isFull ? ['image', 'preview'] : ['preview', 'image'];
                for (const cand of candidates) {
                    if (fetched) break;
                    for (const t of types) {
                        try {
                            const gotUrl = await withTimeout(sock.profilePictureUrl(cand, t), 8000);
                            if (gotUrl && typeof gotUrl === 'string') {
                                fetched = await tryDownloadUrl(gotUrl);
                                if (fetched) break;
                                sawTransientError = true;
                            } else {
                                definitiveMissing = true;
                            }
                        } catch (err) {
                            if (isDefinitiveMissingAvatarErr(err)) {
                                definitiveMissing = true;
                                break; // 401/404 for preview means image is also unavailable for this candidate
                            }
                            sawTransientError = true;
                        }
                    }
                }
            }

            const now = Date.now();
            if (!fetched) {
                // A channel picture can be added at any time and the metadata is
                // often not warm yet, so never write a long-lived "no avatar" row
                // for @newsletter — that is what froze channel PPs to initials.
                if (definitiveMissing && !sawTransientError && !isFull && !isNewsletter) {
                    const miss = { buf: null, mime: '', etag: '', missing: true, ts: now };
                    putAvatarMem(memKey, miss);
                    chatStore.setAvatar?.(canon, { missing: true, ts: now });
                    if (emitOnChange && hadBuf) {
                        emitEvent('avatar', { jid: canon, removed: true, v: now });
                    }
                }
                return null;
            }

            const { buf, mime } = fetched;
            const etag = avatarEtag(buf);
            const entry = { buf, mime, etag, missing: false, ts: now };
            putAvatarMem(memKey, entry);
            if (!isFull) {
                chatStore.setAvatar?.(canon, { buf, mime, etag, missing: false, ts: now });
            }
            if (emitOnChange && prevEtag !== etag) {
                emitEvent('avatar', { jid: canon, removed: false, v: now });
            }
            return entry;
        })().finally(() => {
            avatarInFlight.delete(memKey);
        });

        avatarInFlight.set(memKey, task);
        return task;
    }

    async function resolveAvatar(rawJid, { size = 'preview', force = false } = {}) {
        const canon = canonicalChat(rawJid) || String(rawJid || '').trim();
        if (!canon || !JID_RE.test(canon)) return null;
        const isFull = size === 'full';
        const memKey = isFull ? `full:${canon}` : canon;
        const now = Date.now();

        if (!force) {
            // 1. Hot RAM cache (sub-millisecond)
            const isNewsletter = canon.endsWith('@newsletter');
            const mem = avatarCache.get(memKey);
            if (mem) {
                if (mem.missing) {
                    // A channel picture can be published at any moment and its metadata
                    // is often cold on first look, so a cached "no avatar" must never
                    // pin a channel to coloured initials for 6h. Re-ask.
                    if (!isNewsletter && now - mem.ts < AVATAR_MISSING_TTL_MS) return null;
                } else if (mem.buf && mem.buf.length) {
                    if (now - mem.ts >= AVATAR_CACHE_TTL_MS) {
                        // Stale-while-revalidate: serve immediately, refresh quietly in background.
                        fetchAndStoreAvatar(rawJid, {
                            size,
                            emitOnChange: !isFull,
                            prevEtag: mem.etag || '',
                            hadBuf: true,
                        }).catch(() => {});
                    }
                    return mem;
                }
            }

            // 2. Persistent SQLite cache (survives restarts; makes active & archived chats instant)
            if (!isFull) {
                let stored = chatStore.getAvatar?.(canon) || null;
                if (!stored && rawJid && rawJid !== canon) {
                    stored = chatStore.getAvatar?.(rawJid) || null;
                }
                if (stored) {
                    if (stored.missing) {
                        if (isNewsletter) {
                            // Purge the stale negative row so the next lookup really retries.
                            try { chatStore.deleteAvatar?.(canon); } catch (_) {}
                        } else if (now - stored.ts < AVATAR_MISSING_TTL_MS) {
                            putAvatarMem(memKey, stored);
                            return null;
                        }
                    } else if (stored.buf && stored.buf.length) {
                        const entry = {
                            buf: stored.buf,
                            mime: stored.mime || 'image/jpeg',
                            etag: stored.etag || avatarEtag(stored.buf),
                            missing: false,
                            ts: stored.ts,
                        };
                        putAvatarMem(memKey, entry);
                        if (now - entry.ts >= AVATAR_CACHE_TTL_MS) {
                            fetchAndStoreAvatar(rawJid, {
                                size: 'preview',
                                emitOnChange: true,
                                prevEtag: entry.etag,
                                hadBuf: true,
                            }).catch(() => {});
                        }
                        return entry;
                    }
                }
            }
        }

        // 3. Cold miss (or forced refresh) — fetch live from WhatsApp & persist
        return fetchAndStoreAvatar(rawJid, { size });
    }

    function collectPrewarmAvatarJids() {
        const seen = new Set();
        const ordered = [];
        const push = (j) => {
            const canon = canonicalChat(j) || String(j || '').trim();
            if (!canon || !JID_RE.test(canon) || canon === 'status@broadcast' || isMetaAiJid(canon)) return;
            if (seen.has(canon)) return;
            seen.add(canon);
            ordered.push(canon);
        };

        // Own avatar first
        try {
            const me = getSock()?.authState?.creds?.me || getSock()?.user || lastKnownMe;
            if (me?.id) push(me.id);
        } catch (_) {}

        // Pinned + active chats first, then archived chats, then any remaining chats with messages
        const archivedSet = new Set();
        try {
            for (const j of chatStore.listFlagged?.('archived') || []) archivedSet.add(canonicalChat(j));
        } catch (_) {}
        const pinnedSet = new Set();
        try {
            for (const j of chatStore.listFlagged?.('pinned') || []) pinnedSet.add(canonicalChat(j));
        } catch (_) {}

        const allChats = chatStore.listChats?.(500) || [];
        const pinnedChats = [];
        const activeChats = [];
        const archivedChats = [];
        for (const c of allChats) {
            const canon = canonicalChat(c.chatJid);
            if (!canon) continue;
            if (archivedSet.has(canon)) archivedChats.push(canon);
            else if (pinnedSet.has(canon)) pinnedChats.push(canon);
            else activeChats.push(canon);
        }
        for (const j of pinnedChats) push(j);
        for (const j of activeChats) push(j);
        for (const j of archivedChats) push(j);
        for (const j of archivedSet) push(j);

        try {
            for (const ch of chatStore.channelList?.(100) || []) push(ch.jid);
        } catch (_) {}
        try {
            for (const j of chatStore.chatJidsWithMessages?.() || []) push(j);
        } catch (_) {}
        try {
            for (const p of chatStore.statusPosters?.() || []) push(p.sender || p.jid);
        } catch (_) {}

        return ordered;
    }

    async function runAvatarPrewarmBatch(jids, { concurrency = 4, delayMs = 80 } = {}) {
        const startSock = getSock();
        if (!startSock || typeof startSock.profilePictureUrl !== 'function') return { warmed: 0, skipped: 0 };
        const freshness = chatStore.listAvatarFreshness?.() || new Map();
        const now = Date.now();
        const todo = [];
        let skipped = 0;

        for (const raw of jids) {
            const canon = canonicalChat(raw) || String(raw || '').trim();
            if (!canon || !JID_RE.test(canon) || canon === 'status@broadcast' || isMetaAiJid(canon)) continue;
            const f = freshness.get(canon);
            const ttl = f?.missing ? AVATAR_MISSING_TTL_MS : AVATAR_CACHE_TTL_MS;
            if (f && now - f.ts < ttl) {
                skipped++;
                continue;
            }
            todo.push(canon);
        }
        if (!todo.length) return { warmed: 0, skipped };

        let cursor = 0;
        let warmed = 0;
        const workers = Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
            while (cursor < todo.length) {
                if (getSock() !== startSock) return;
                const jid = todo[cursor++];
                try {
                    const existing = chatStore.getAvatar?.(jid);
                    const res = await fetchAndStoreAvatar(jid, {
                        size: 'preview',
                        emitOnChange: !!existing?.buf,
                        prevEtag: existing?.etag || '',
                        hadBuf: !!existing?.buf,
                    });
                    if (res) warmed++;
                } catch (_) {}
                if (delayMs > 0 && cursor < todo.length) {
                    await new Promise((r) => {
                        const t = setTimeout(r, delayMs);
                        t.unref?.();
                    });
                }
            }
        });
        await Promise.all(workers);
        try { chatStore.flush?.(); } catch (_) {}
        return { warmed, skipped };
    }

    async function prewarmAvatars(opts = {}) {
        if (avatarPrewarmRunning) return { warmed: 0, skipped: 0, coalesced: true };
        avatarPrewarmRunning = true;
        try {
            const jids = collectPrewarmAvatarJids();
            return await runAvatarPrewarmBatch(jids, opts);
        } catch (_) {
            return { warmed: 0, skipped: 0 };
        } finally {
            avatarPrewarmRunning = false;
        }
    }

    function queueAvatarPrewarm(jids) {
        try {
            const list = Array.isArray(jids) ? jids : [jids];
            for (const raw of list) {
                const canon = canonicalChat(raw) || String(raw || '').trim();
                if (!canon || !JID_RE.test(canon) || canon === 'status@broadcast' || isMetaAiJid(canon)) continue;
                const mem = avatarCache.get(canon);
                if (mem && Date.now() - mem.ts < (mem.missing ? AVATAR_MISSING_TTL_MS : AVATAR_CACHE_TTL_MS)) continue;
                avatarPrewarmQueue.add(canon);
            }
            if (!avatarPrewarmQueue.size || avatarPrewarmTimer) return;
            avatarPrewarmTimer = setTimeout(() => {
                avatarPrewarmTimer = null;
                if (!avatarPrewarmQueue.size) return;
                const batch = Array.from(avatarPrewarmQueue);
                avatarPrewarmQueue.clear();
                runAvatarPrewarmBatch(batch, { concurrency: 3, delayMs: 60 }).catch(() => {});
            }, 900);
            avatarPrewarmTimer.unref?.();
        } catch (_) {}
    }

    // Real-time WhatsApp profile picture update push (`<notification type="picture">`).
    // Immediately invalidates SQLite + RAM and silently fetches the new thumbnail so open
    // June Web tabs stay 100% up-to-date live whenever any contact or group changes their photo.
    function handleRawPictureNotification(node) {
        try {
            if (!node || typeof node !== 'object') return;
            const attrs = node.attrs || {};
            const children = Array.isArray(node.content) ? node.content : [];
            const affected = new Map(); // canon -> { raw, deleted }

            const register = (raw, deleted) => {
                const s = String(raw || '').trim();
                if (!s || !JID_RE.test(s)) return;
                const canon = canonicalChat(s) || s;
                const prev = affected.get(canon);
                affected.set(canon, { raw: s, deleted: prev ? (prev.deleted && deleted) : deleted });
            };

            let sawChild = false;
            for (const ch of children) {
                if (!ch || typeof ch !== 'object') continue;
                const tag = String(ch.tag || '').toLowerCase();
                if (tag === 'delete' || tag === 'remove') {
                    sawChild = true;
                    register(ch.attrs?.jid || attrs.from || attrs.participant, true);
                } else if (tag === 'set' || tag === 'add') {
                    sawChild = true;
                    register(ch.attrs?.jid || attrs.from || attrs.participant, false);
                }
            }
            if (!sawChild && attrs.from) {
                register(attrs.from, false);
            }

            for (const [canon, info] of affected) {
                if (info.deleted) {
                    invalidateAvatar(info.raw, { markMissing: true, emit: true });
                } else {
                    invalidateAvatar(info.raw, { markMissing: false, emit: false });
                    fetchAndStoreAvatar(info.raw, {
                        size: 'preview',
                        emitOnChange: true,
                        prevEtag: '',
                        hadBuf: true,
                    }).catch(() => {});
                }
            }
        } catch (_) {}
    }

    /* ── shared name resolution ─────────────────────────────────────────── */

    // The owner's own chat is labelled with the owner's profile name plus "(You)",
    // like WhatsApp does. Baileys fills creds.me.name from the owner's own messages.
    function ownChatLabel(canon) {
        try {
            const sock = getSock();
            const liveMe = sock?.authState?.creds?.me || sock?.user;
            if (liveMe) rememberMe(liveMe);
            const me = liveMe || lastKnownMe;
            const users = [me?.id, me?.lid, lastKnownMe?.id, lastKnownMe?.lid]
                .map((j) => String(j || '').split(':')[0].split('@')[0])
                .filter(Boolean);
            const user = String(canon || '').split(':')[0].split('@')[0];
            if (!user || !users.includes(user)) return null;
            if (!/@(s\.whatsapp\.net|lid)$/.test(String(canon))) return null;
            const rawName = (typeof liveMe?.name === 'string' && liveMe.name.trim() && liveMe.name.trim() !== '~')
                ? liveMe.name.trim()
                : ((typeof lastKnownMe?.name === 'string' && lastKnownMe.name.trim() && lastKnownMe.name.trim() !== '~')
                    ? lastKnownMe.name.trim()
                    : (chatStore.phonebookName(canon) || ''));
            return rawName ? `${rawName} (You)` : 'You';
        } catch (_) { return null; }
    }

    function prettyPhoneFor(jid) {
        const canon = canonicalChat(jid);
        if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter')) return '';
        const cands = [canon, String(jid || ''), ...getJidMap().related(canon)];
        const pn = cands.find((j) => typeof j === 'string' && j.endsWith('@s.whatsapp.net'));
        return pn ? formatPhonePretty(digits(pn)) : '';
    }

    function usernameFor(jid) {
        const canon = canonicalChat(jid);
        if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter')) return '';
        const cands = [canon, String(jid || ''), ...getJidMap().related(canon)];
        for (const c of cands) {
            const u = chatStore.phonebookUsername?.(c);
            if (u) return u;
        }
        return '';
    }

    function chatDisplayName(jid, lastMsg) {
        const canon = canonicalChat(jid);
        if (canon.endsWith('@g.us')) return cleanDisplayName(groupNames.get(canon)) || null;
        if (canon.endsWith('@newsletter')) {
            return cleanDisplayName(channelMeta.get(canon)?.name || channelNames.get(canon)) || null;
        }
        if (isMetaAiJid(canon)) return 'Meta AI';
        const own = ownChatLabel(canon);
        if (own) return own;
        const aliases = Array.from(new Set([canon, String(jid || ''), ...getJidMap().related(canon)].filter(Boolean)));
        // Priority 1: saved address-book contact name across any PN/LID alias.
        for (const a of aliases) {
            const entry = chatStore.phonebookEntry?.(a);
            if (entry?.saved && entry.name && !isUsernameHandle(entry.name)) return entry.name;
        }
        // Priority 2: real non-username push / profile name across aliases.
        for (const a of aliases) {
            const real = chatStore.phonebookRealName?.(a);
            if (real && !isUsernameHandle(real)) return real;
        }
        for (const a of aliases) {
            const n = cleanDisplayName(notifyNames.get(a));
            if (n && !isUsernameHandle(n)) return n;
        }
        // lastMsg must be the other side's message: our own pushName is our name, not theirs.
        const msgPush = cleanDisplayName(lastMsg?.pushName);
        if (msgPush && !isUsernameHandle(msgPush)) return msgPush;
        // Priority 3 (fallback only): WhatsApp "@username" handle when no saved or profile name exists.
        return usernameFor(canon) || msgPush || null;
    }

    /* ── static UI assets (lightweight CSS/JS modules, cacheable) ─────────── */
    if (!deps?.skipStatic && fs.existsSync(PUBLIC_DIR)) {
        app.use('/webchat-assets', (req, res, next) => {
            if (/\.(png|ico|svg|webmanifest)$/i.test(req.path) || req.path === '/sw.js' || req.path === '/login.html') return next();
            return requireAuth(req, res, next);
        });
        app.get('/webchat-assets/js/:file', (req, res, next) => {
            const file = String(req.params.file || '');
            if (!/^[a-zA-Z0-9._-]+\.js$/.test(file)) return next();
            const fullPath = path.join(PUBLIC_DIR, 'js', file);
            fs.readFile(fullPath, 'utf8', (err, code) => {
                if (err) return next();
                const ver = typeof req.query.v === 'string' && /^[a-z0-9_-]{1,32}$/i.test(req.query.v)
                    ? req.query.v
                    : ASSET_VERSION;
                const stamped = code.replace(
                    /(from\s+['"]\.\/[^"'?]+\.js)(['"])/g,
                    `$1?v=${ver}$2`
                );
                res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
                return res.send(stamped);
            });
        });
        app.use('/webchat-assets', express.static(PUBLIC_DIR, {
            etag: true,
            maxAge: 0,
            index: false,
            setHeaders: (res) => {
                res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            },
        }));
        const swPath = path.join(PUBLIC_DIR, 'sw.js');
        if (fs.existsSync(swPath)) {
            app.get('/sw.js', (_req, res) => {
                res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                res.setHeader('Service-Worker-Allowed', '/');
                res.sendFile(swPath);
            });
        }
    }

    /* ── public: login ────────────────────────────────────────────────────── */

    app.get('/login', serveLoginPage);

    app.post('/login', jsonParser, async (req, res) => {
        await delay(400); // blunt brute-force attempts
        const { password } = req.body || {};
        const ok = typeof password === 'string' &&
            password.length === webPassword.length &&
            crypto.timingSafeEqual(Buffer.from(password), Buffer.from(webPassword));
        if (!ok) {
            log(`[ WEB ] Failed web login attempt from ${req.ip || 'unknown'}`, 'yellow');
            return res.status(401).json({ ok: false, error: 'wrong password' });
        }
        issueSession(res);
        log(`[ WEB ] Web login from ${req.ip || 'unknown'}`, 'green');
        res.json({ ok: true });
    });

    /* ── authed: page, SSE stream & API ───────────────────────────────────── */

    app.get('/chat', requireAuth, serveChatPage);

    app.get('/api/events', requireAuth, (req, res) => {
        try { req.socket?.setNoDelay?.(true); } catch (_) {}
        try { res.socket?.setNoDelay?.(true); } catch (_) {}
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        res.write('retry: 3000\n\n');
        if (typeof res.flush === 'function') res.flush();
        if (sseClients.size >= MAX_SSE_CLIENTS) {
            const oldest = sseClients.values().next().value;
            if (oldest) { try { oldest.end(); } catch (_) {} sseClients.delete(oldest); }
        }
        sseClients.add(res);
        // Only announce `available` when the browser tab is genuinely visible in the foreground;
        // backgrounded tabs stay `unavailable` so WhatsApp never silences primary phone notifications!
        const startedVisible = req.query.visible !== '0';
        if (startedVisible) {
            presenceExplicitlyHidden = false;
            activeVisibleTabs += 1;
            syncWebOnlinePresence(true);
        } else {
            presenceExplicitlyHidden = true;
        }
        req.on('close', () => {
            sseClients.delete(res);
            if (startedVisible && activeVisibleTabs > 0) activeVisibleTabs -= 1;
            if (sseClients.size === 0) activeVisibleTabs = 0;
            if (activeVisibleTabs === 0) syncWebOnlinePresence(false);
        });
    });

    // Foreground/background presence sync matching WhatsApp Web:
    // sending `unavailable` when hidden keeps primary phone notifications ringing with sound!
    app.post('/api/presence/active', requireAuth, express.json({ type: ['application/json', 'text/plain'], limit: '4kb' }), (req, res) => {
        const active = Boolean(req.body?.active);
        if (active) {
            presenceExplicitlyHidden = false;
            activeVisibleTabs = Math.max(1, activeVisibleTabs);
            syncWebOnlinePresence(true);
        } else {
            presenceExplicitlyHidden = true;
            activeVisibleTabs = 0;
            syncWebOnlinePresence(false, { graceMs: 3500 });
        }
        res.json({ ok: true, active });
    });

    /* ── True Background Web Push API (RFC 8291 aes128gcm + RFC 8292 VAPID) ── */
    app.get('/api/push/vapid-public-key', requireAuth, (_req, res) => {
        res.json({
            ok: true,
            publicKey: webPush.publicKey,
            subscribedCount: webPush.count(),
        });
    });

    app.post('/api/push/subscribe', requireAuth, jsonParser, (req, res) => {
        try {
            const sub = req.body?.subscription || req.body;
            const prefs = req.body?.prefs || null;
            const count = webPush.subscribe(sub, prefs);
            res.json({ ok: true, count });
        } catch (err) {
            res.status(400).json({ ok: false, error: err?.message || 'invalid push subscription' });
        }
    });

    app.post('/api/push/unsubscribe', requireAuth, jsonParser, (req, res) => {
        const endpoint = String(req.body?.endpoint || '');
        const removed = webPush.unsubscribe(endpoint);
        res.json({ ok: true, removed, count: webPush.count() });
    });

    app.post('/api/push/prefs', requireAuth, jsonParser, (req, res) => {
        const endpoint = String(req.body?.endpoint || '');
        const prefs = req.body?.prefs || null;
        const updated = webPush.updatePrefs(endpoint, prefs);
        res.json({ ok: true, updated });
    });

    app.post('/api/push/test', requireAuth, jsonParser, async (req, res) => {
        if (!webPush.count()) {
            return res.status(400).json({ ok: false, error: 'No subscribed device yet — allow notifications first.' });
        }
        try {
            const r = await webPush.sendNotification('test', {
                title: 'June Chat',
                body: 'Background push works — even when your browser is closed!',
            }, { force: true });
            res.json({ ok: r.sent > 0, sent: r.sent, failed: r.failed });
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'push send failed' });
        }
    });

    const OWN_USERNAME_TTL = 10 * 60 * 1000;
    let ownUsernameCache = { value: '', ts: 0 };

    function normalizeUsername(raw) {
        if (typeof raw !== 'string') return '';
        const s = raw.trim().replace(/^@+/, '').trim();
        if (!s || s.length < 3 || s.length > 35) return '';
        if (!/^[A-Za-z0-9._-]+$/.test(s)) return '';
        return s;
    }

    function extractBinaryText(content) {
        if (!content) return '';
        if (typeof content === 'string') return content.trim();
        if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
            return Buffer.from(content).toString('utf8').trim();
        }
        return '';
    }

    function withSoftTimeout(promise, ms = 4000) {
        return new Promise((resolve) => {
            let done = false;
            const timer = setTimeout(() => { if (!done) { done = true; resolve(null); } }, ms);
            Promise.resolve(promise)
                .then((val) => { if (!done) { done = true; clearTimeout(timer); resolve(val); } })
                .catch(() => { if (!done) { done = true; clearTimeout(timer); resolve(null); } });
        });
    }

    function resolveOwnIdentity() {
        const sock = getSock();
        const me = sock?.authState?.creds?.me || sock?.user;
        if (me) rememberMe(me);
        const meId = me?.id || lastKnownMe?.id || null;
        const meLidRaw = me?.lid || sock?.user?.lid || null;
        const meLid = meLidRaw ? canonicalChat(meLidRaw) : null;
        const number = meId ? String(meId).split(':')[0].split('@')[0] : null;
        const meJid = number ? `${number}@s.whatsapp.net` : (meId ? canonicalChat(meId) : null);
        const meName = (typeof me?.name === 'string' && me.name.trim() && me.name.trim() !== '~')
            ? me.name.trim()
            : (lastKnownMe?.name || null);
        const directUsername = normalizeUsername(
            me?.username || sock?.user?.username || sock?.authState?.creds?.me?.username || ''
        );
        const meUsername = directUsername || ownUsernameCache.value || '';
        return { sock, me, meId, meLid, meJid, number, meName, meUsername };
    }

    async function fetchOwnUsername(sock, me, meJid, meLid, forceRefresh = false) {
        const direct = normalizeUsername(
            me?.username || sock?.user?.username || sock?.authState?.creds?.me?.username || ''
        );
        if (direct && !forceRefresh) {
            ownUsernameCache = { value: direct, ts: Date.now() };
            return direct;
        }
        if (!forceRefresh && ownUsernameCache.ts && (Date.now() - ownUsernameCache.ts) < OWN_USERNAME_TTL) {
            return ownUsernameCache.value;
        }

        const candidateJids = Array.from(new Set([
            meJid,
            meLid,
            ...(meJid ? getJidMap().related(meJid) : []),
        ].filter(Boolean)));

        // 1. Check contacts map (if WhatsApp sent own contact username on sync)
        if (!forceRefresh && store?.contacts) {
            for (const jid of candidateJids) {
                const c = store.contacts[jid];
                const u = normalizeUsername(c?.username || '');
                if (u) {
                    ownUsernameCache = { value: u, ts: Date.now() };
                    return u;
                }
            }
        }

        if (!sock) return direct || ownUsernameCache.value || '';

        // 2. Baileys MEX getMyUsername() (xwa2_username_get)
        if (typeof sock.getMyUsername === 'function') {
            const raw = await withSoftTimeout(sock.getMyUsername(), 4000);
            const u = normalizeUsername(typeof raw === 'string' ? raw : (raw?.username || ''));
            if (u) {
                ownUsernameCache = { value: u, ts: Date.now() };
                return u;
            }
        }

        // 3. Baileys USync fetchContactUsernames()
        if (typeof sock.fetchContactUsernames === 'function' && candidateJids.length > 0) {
            const list = await withSoftTimeout(sock.fetchContactUsernames(...candidateJids), 4000);
            if (Array.isArray(list)) {
                for (const item of list) {
                    const u = normalizeUsername(item?.username || '');
                    if (u) {
                        ownUsernameCache = { value: u, ts: Date.now() };
                        return u;
                    }
                }
            }
        }

        // 4. Raw USync <username/> IQ handling both string and Buffer/Uint8Array binary nodes
        if (typeof sock.query === 'function' && candidateJids.length > 0) {
            const iq = {
                tag: 'iq',
                attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'usync' },
                content: [{
                    tag: 'usync',
                    attrs: {
                        context: 'interactive',
                        mode: 'query',
                        sid: (typeof sock.generateMessageTag === 'function' ? sock.generateMessageTag() : String(Date.now())),
                        last: 'true',
                        index: '0',
                    },
                    content: [
                        { tag: 'query', attrs: {}, content: [{ tag: 'username', attrs: {} }] },
                        {
                            tag: 'list',
                            attrs: {},
                            content: candidateJids.map((jid) => ({ tag: 'user', attrs: { jid } })),
                        },
                    ],
                }],
            };
            const res = await withSoftTimeout(sock.query(iq), 4000);
            const usyncNode = Array.isArray(res?.content) ? res.content.find((n) => n?.tag === 'usync') : null;
            const listNode = Array.isArray(usyncNode?.content) ? usyncNode.content.find((n) => n?.tag === 'list') : null;
            if (Array.isArray(listNode?.content)) {
                for (const userNode of listNode.content) {
                    if (!Array.isArray(userNode?.content)) continue;
                    const uNode = userNode.content.find((n) => n?.tag === 'username');
                    if (!uNode) continue;
                    const rawText = extractBinaryText(uNode.content) || String(uNode.attrs?.username || '');
                    const u = normalizeUsername(rawText);
                    if (u) {
                        ownUsernameCache = { value: u, ts: Date.now() };
                        return u;
                    }
                }
            }
        }

        ownUsernameCache = { value: direct || '', ts: Date.now() };
        return ownUsernameCache.value;
    }

    app.get('/api/status', requireAuth, (req, res) => {
        const { meJid, number, meName, meUsername } = resolveOwnIdentity();
        res.json({
            ok: true,
            botState: getBotState(),
            loggedOut: deps.getLoggedOut ? deps.getLoggedOut() : (global.juneLoggedOut === true),
            number,
            meJid,
            meName,
            meUsername,
            uptimeSeconds: Math.floor(process.uptime()),
            storedChats: store?.messages?.size || 0,
            sync: {
                running: syncState.running || syncState.historyRunning,
                historySynced: syncState.historySynced,
                lastSyncAt: syncState.lastSyncAt,
                lastHistoryAt: syncState.lastHistoryAt,
                groupsSynced: syncState.groupsSynced,
                chatsCount: chatStore.chatCount?.() || 0,
                contactsCount: chatStore.phonebookSize?.() || 0,
            },
        });
    });

    /* ── WhatsApp Web Settings: Profile, About, Username, Avatar & Privacy ─ */

    app.get('/api/me/profile', requireAuth, async (req, res) => {
        try {
            const { sock, me, meJid, meLid, number, meName } = resolveOwnIdentity();
            const forceRefresh = req.query.refresh === '1';
            const [about, username] = await Promise.all([
                (async () => {
                    if (!meJid) return '';
                    if (forceRefresh) aboutCache.delete(meJid);
                    const cached = aboutCache.get(meJid);
                    if (!forceRefresh && cached && Date.now() - cached.ts < ABOUT_CACHE_TTL) {
                        return cached.about || '';
                    }
                    if (sock && typeof sock.fetchStatus === 'function') {
                        return (await fetchContactAbout(meJid, sock).catch(() => '')) || '';
                    }
                    return '';
                })(),
                fetchOwnUsername(sock, me, meJid, meLid, forceRefresh).catch(() => ownUsernameCache.value || ''),
            ]);
            res.json({
                ok: true,
                jid: meJid,
                number,
                name: meName || (number ? `+${number}` : 'Me'),
                username: username || '',
                about,
                botState: getBotState(),
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not load profile' });
        }
    });

    app.get('/api/me/username/check', requireAuth, async (req, res) => {
        try {
            const clean = normalizeUsername(String(req.query.u || ''));
            if (!clean) {
                return res.status(400).json({ ok: false, error: 'Username must be 3–35 letters, numbers, dots, hyphens, or underscores' });
            }
            const { sock } = resolveOwnIdentity();
            if (!sock || typeof sock.checkUsername !== 'function') {
                return res.status(503).json({ ok: false, error: 'username check unavailable' });
            }
            const result = await sock.checkUsername(clean);
            res.json({ ok: true, username: clean, ...(result || {}) });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not check username' });
        }
    });

    app.post('/api/me/username', requireAuth, jsonParser, async (req, res) => {
        try {
            const { username, remove } = req.body || {};
            const { sock, me } = resolveOwnIdentity();
            if (!sock) {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            if (remove === true || username === '' || username === null) {
                if (typeof sock.deleteUsername !== 'function') {
                    return res.status(501).json({ ok: false, error: 'removing username is not supported' });
                }
                await sock.deleteUsername();
                if (me && typeof me === 'object') delete me.username;
                ownUsernameCache = { value: '', ts: Date.now() };
                emitEvent('status', { botState: getBotState(), meUsername: '' });
                return res.json({ ok: true, username: '' });
            }
            const clean = normalizeUsername(typeof username === 'string' ? username : '');
            if (!clean) {
                return res.status(400).json({ ok: false, error: 'Username must be 3–35 letters, numbers, dots, hyphens, or underscores' });
            }
            if (typeof sock.setUsername !== 'function') {
                return res.status(501).json({ ok: false, error: 'setting username is not supported' });
            }
            await sock.setUsername(clean);
            if (me && typeof me === 'object') me.username = clean;
            ownUsernameCache = { value: clean, ts: Date.now() };
            emitEvent('status', { botState: getBotState(), meUsername: clean });
            res.json({ ok: true, username: clean });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not update username' });
        }
    });

    app.post('/api/me/about', requireAuth, jsonParser, async (req, res) => {
        try {
            const { about } = req.body || {};
            if (typeof about !== 'string') {
                return res.status(400).json({ ok: false, error: 'about must be a string' });
            }
            const cleanAbout = about.trim().slice(0, 139);
            const { sock, meJid } = resolveOwnIdentity();
            if (!sock || typeof sock.updateProfileStatus !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            await sock.updateProfileStatus(cleanAbout);
            if (meJid) {
                aboutCache.set(meJid, { about: cleanAbout, ts: Date.now() });
                for (const rj of getJidMap().related(meJid)) {
                    aboutCache.set(rj, { about: cleanAbout, ts: Date.now() });
                }
            }
            emitEvent('status', { botState: getBotState(), meAbout: cleanAbout });
            res.json({ ok: true, about: cleanAbout });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not update About' });
        }
    });

    app.post('/api/me/name', requireAuth, jsonParser, async (req, res) => {
        try {
            const { name } = req.body || {};
            const cleanName = typeof name === 'string' ? name.trim().slice(0, 25) : '';
            if (!cleanName) {
                return res.status(400).json({ ok: false, error: 'name cannot be empty' });
            }
            const { sock, me, meId, meJid } = resolveOwnIdentity();
            if (!sock || typeof sock.updateProfileName !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            await sock.updateProfileName(cleanName);
            if (me && typeof me === 'object') me.name = cleanName;
            rememberMe({ id: meId || meJid, name: cleanName });
            if (meJid) notifyNames.set(meJid, cleanName);
            emitEvent('status', { botState: getBotState(), meName: cleanName });
            res.json({ ok: true, name: cleanName });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not update profile name' });
        }
    });

    app.post('/api/me/avatar', requireAuth, sendParser, async (req, res) => {
        try {
            const { data, remove } = req.body || {};
            const { sock, meJid } = resolveOwnIdentity();
            if (!sock || !meJid) {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            if (remove === true) {
                if (typeof sock.removeProfilePicture !== 'function') {
                    return res.status(503).json({ ok: false, error: 'profile photo removal unavailable' });
                }
                await sock.removeProfilePicture(meJid);
            } else {
                if (typeof data !== 'string' || !data) {
                    return res.status(400).json({ ok: false, error: 'missing image data' });
                }
                if (typeof sock.updateProfilePicture !== 'function') {
                    return res.status(503).json({ ok: false, error: 'profile photo update unavailable' });
                }
                const buf = Buffer.from(data, 'base64');
                if (!buf.length || buf.length > 5 * 1024 * 1024) {
                    return res.status(400).json({ ok: false, error: 'image must be under 5MB' });
                }
                await sock.updateProfilePicture(meJid, buf);
            }
            invalidateAvatar(meJid, { markMissing: remove === true, emit: true });
            if (remove !== true) {
                fetchAndStoreAvatar(meJid, { size: 'preview', emitOnChange: false }).catch(() => {});
            }
            emitEvent('status', { botState: getBotState(), avatarUpdatedAt: Date.now() });
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not update profile picture' });
        }
    });

    const PRIVACY_AUDIENCE = new Set(['all', 'contacts', 'contact_blacklist', 'none']);
    const PRIVACY_ONLINE = new Set(['all', 'match_last_seen']);
    const PRIVACY_GROUPADD = new Set(['all', 'contacts', 'contact_blacklist']);
    const PRIVACY_READRECEIPTS = new Set(['all', 'none']);
    const PRIVACY_DISAPPEARING = new Set([0, 86400, 604800, 7776000]);

    app.get('/api/me/privacy', requireAuth, async (req, res) => {
        try {
            const sock = getSock();
            let settings = {};
            if (sock && typeof sock.fetchPrivacySettings === 'function') {
                try {
                    const fetched = await sock.fetchPrivacySettings(true);
                    if (fetched && typeof fetched === 'object') settings = fetched;
                } catch (_) {}
            }
            try { await refreshBlocklist(sock, { minIntervalMs: 10000 }); } catch (_) {}
            const seenBlocked = new Set();
            const blocked = [];
            for (const raw of (chatStore.listFlagged?.('blocked') || [])) {
                const canon = canonicalChat(raw);
                if (!canon || seenBlocked.has(canon) || canon.endsWith('@g.us') || canon.endsWith('@newsletter')) continue;
                seenBlocked.add(canon);
                const phone = canon.endsWith('@s.whatsapp.net') ? `+${canon.split('@')[0]}` : '';
                const name = chatDisplayName(canon, null) || phone || canon.split('@')[0];
                blocked.push({ jid: canon, name, phone });
            }
            blocked.sort((a, b) => a.name.localeCompare(b.name));
            res.json({
                ok: true,
                settings: {
                    last: settings.last || 'all',
                    online: settings.online || 'all',
                    profile: settings.profile || 'all',
                    status: settings.status || 'all',
                    readreceipts: settings.readreceipts || 'all',
                    groupadd: settings.groupadd || 'all',
                },
                blocked,
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not load privacy settings' });
        }
    });

    app.post('/api/me/privacy', requireAuth, jsonParser, async (req, res) => {
        try {
            const { setting, value } = req.body || {};
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });

            if (setting === 'last') {
                if (!PRIVACY_AUDIENCE.has(value)) return res.status(400).json({ ok: false, error: 'invalid value' });
                if (typeof sock.updateLastSeenPrivacy !== 'function') return res.status(503).json({ ok: false, error: 'unavailable' });
                await sock.updateLastSeenPrivacy(value);
            } else if (setting === 'online') {
                if (!PRIVACY_ONLINE.has(value)) return res.status(400).json({ ok: false, error: 'invalid value' });
                if (typeof sock.updateOnlinePrivacy !== 'function') return res.status(503).json({ ok: false, error: 'unavailable' });
                await sock.updateOnlinePrivacy(value);
            } else if (setting === 'profile') {
                if (!PRIVACY_AUDIENCE.has(value)) return res.status(400).json({ ok: false, error: 'invalid value' });
                if (typeof sock.updateProfilePicturePrivacy !== 'function') return res.status(503).json({ ok: false, error: 'unavailable' });
                await sock.updateProfilePicturePrivacy(value);
            } else if (setting === 'status') {
                if (!PRIVACY_AUDIENCE.has(value)) return res.status(400).json({ ok: false, error: 'invalid value' });
                if (typeof sock.updateStatusPrivacy !== 'function') return res.status(503).json({ ok: false, error: 'unavailable' });
                await sock.updateStatusPrivacy(value);
            } else if (setting === 'readreceipts') {
                if (!PRIVACY_READRECEIPTS.has(value)) return res.status(400).json({ ok: false, error: 'invalid value' });
                if (typeof sock.updateReadReceiptsPrivacy !== 'function') return res.status(503).json({ ok: false, error: 'unavailable' });
                await sock.updateReadReceiptsPrivacy(value);
            } else if (setting === 'groupadd') {
                if (!PRIVACY_GROUPADD.has(value)) return res.status(400).json({ ok: false, error: 'invalid value' });
                if (typeof sock.updateGroupsAddPrivacy !== 'function') return res.status(503).json({ ok: false, error: 'unavailable' });
                await sock.updateGroupsAddPrivacy(value);
            } else if (setting === 'disappearing') {
                const dur = Number(value);
                if (!PRIVACY_DISAPPEARING.has(dur)) return res.status(400).json({ ok: false, error: 'invalid duration' });
                if (typeof sock.updateDefaultDisappearingMode !== 'function') return res.status(503).json({ ok: false, error: 'unavailable' });
                await sock.updateDefaultDisappearingMode(dur);
            } else {
                return res.status(400).json({ ok: false, error: 'unknown privacy setting' });
            }
            res.json({ ok: true, setting, value });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not update privacy setting' });
        }
    });

    /* ── June Meta AI (Native WhatsApp Web Canonical Auth & Isolated Threads) */

    const META_AI_MAIN_JID = '867051314767696@bot';
    const META_AI_DEFAULT_NAME = 'June Meta AI';
    let cachedMetaAiMod = null;

    async function loadMetaAiMod() {
        if (deps.metaAiClient) return deps.metaAiClient;
        if (!cachedMetaAiMod) {
            cachedMetaAiMod = await import('./metaAiClient.mjs');
        }
        return cachedMetaAiMod;
    }

    function buildMergedMetaAiThreads(liveThreads = []) {
        const now = Math.floor(Date.now() / 1000);
        // Ensure Main Meta AI row always exists cleanly in SQLite
        const storedBefore = chatStore.listMetaAiThreads ? chatStore.listMetaAiThreads() : [];
        if (!storedBefore.some((t) => t.jid === META_AI_MAIN_JID)) {
            chatStore.upsertMetaAiThread?.({
                jid: META_AI_MAIN_JID,
                name: 'Main Meta AI',
                emoji: '✨',
                isolated: false,
                createdAt: now,
                updatedAt: now,
            });
        }
        for (const lt of (Array.isArray(liveThreads) ? liveThreads : [])) {
            if (!lt?.jid || lt.isDeprecated) continue;
            chatStore.upsertMetaAiThread?.({
                jid: lt.jid,
                name: lt.name || META_AI_DEFAULT_NAME,
                emoji: lt.generatedEmoji || '✨',
                isolated: lt.jid !== META_AI_MAIN_JID,
                updatedAt: now,
            });
        }
        const merged = chatStore.listMetaAiThreads ? chatStore.listMetaAiThreads() : [];
        // Keep Canonical isolated threads cleanly grouped above or by most recent, with Main always present
        return merged.map((t) => ({
            ...t,
            isMain: t.jid === META_AI_MAIN_JID,
        }));
    }

    async function resolveMetaAiGeneratedImage(result, sock) {
        if (!result) return null;
        // 0. Direct Buffer returned by Meta AI client (if already downloaded/decoded)
        if (Buffer.isBuffer(result.imageBuffer) && result.imageBuffer.length > 0 && result.imageBuffer.length <= 8 * 1024 * 1024) {
            return {
                base64: result.imageBuffer.toString('base64'),
                mime: (typeof result.imageMime === 'string' && result.imageMime.startsWith('image/')) ? result.imageMime : 'image/jpeg',
            };
        }
        // 1. Download encrypted WhatsApp imageMessage returned directly by Meta AI
        if (result.imageFullMsg || result.imageMessage) {
            try {
                const { downloadMediaMessage } = require('@whiskeysockets/baileys');
                const full = result.imageFullMsg || {
                    key: { id: result.replyMsgId || `mai_${Date.now()}`, remoteJid: result.targetJid || META_AI_MAIN_JID },
                    message: { imageMessage: result.imageMessage },
                };
                if (typeof downloadMediaMessage === 'function') {
                    const buf = await withSoftTimeout(
                        downloadMediaMessage(full, 'buffer', {}, { reuploadRequest: sock?.updateMediaMessage }),
                        15000
                    );
                    if (Buffer.isBuffer(buf) && buf.length > 0 && buf.length <= 8 * 1024 * 1024) {
                        return {
                            base64: buf.toString('base64'),
                            mime: result.imageMessage?.mimetype || 'image/jpeg',
                        };
                    }
                }
            } catch (_) {}
        }
        // 2. Fallback: fetch HTTPS imageUrl from richResponse if present
        const url = Array.isArray(result.imageUrls) ? result.imageUrls.find((u) => typeof u === 'string' && /^https:\/\//i.test(u)) : '';
        if (url && typeof global.fetch === 'function') {
            try {
                const r = await withSoftTimeout(global.fetch(url, { signal: AbortSignal.timeout(12000) }), 12500);
                if (r && r.ok) {
                    const ct = String(r.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
                    if (ct.startsWith('image/')) {
                        const ab = await r.arrayBuffer();
                        const buf = Buffer.from(ab);
                        if (buf.length > 0 && buf.length <= 8 * 1024 * 1024) {
                            return { base64: buf.toString('base64'), mime: ct };
                        }
                    }
                }
            } catch (_) {}
        }
        return null;
    }

    app.get('/api/meta-ai/threads', requireAuth, async (req, res) => {
        try {
            const sock = getSock();
            const mod = await loadMetaAiMod();
            const refresh = req.query.refresh === '1';
            let liveThreads = [];
            let canonicalError = null;
            const canonicalCapable = Boolean(
                sock && (
                    mod.extractCompanionNoiseCredentials?.(sock) ||
                    (mod.extractCompanionDeviceId?.(sock) !== null && typeof sock?.sendPeerDataOperationMessage === 'function')
                )
            );
            if (refresh && sock && typeof mod.listMetaAiThreads === 'function') {
                try {
                    const list = await withSoftTimeout(mod.listMetaAiThreads(sock, { transport: 'auto' }), 25000);
                    if (Array.isArray(list)) liveThreads = list.filter(Boolean);
                } catch (err) {
                    canonicalError = err?.message || 'Could not sync Canonical threads';
                    console.warn(`[meta-ai] Canonical thread sync failed: ${canonicalError}`);
                }
            }
            const threads = buildMergedMetaAiThreads(liveThreads);
            res.json({
                ok: true,
                mainJid: META_AI_MAIN_JID,
                canonicalCapable,
                canonicalError,
                threads,
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'Could not load June Meta AI threads' });
        }
    });

    app.post('/api/meta-ai/threads', requireAuth, jsonParser, async (req, res) => {
        try {
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'WhatsApp session is not connected' });
            const mod = await loadMetaAiMod();
            const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
            const cleanName = (rawName || META_AI_DEFAULT_NAME).slice(0, 48);
            if (typeof mod.createMetaAiThread !== 'function') {
                return res.status(501).json({ ok: false, error: 'Canonical thread creation unavailable' });
            }
            const created = await mod.createMetaAiThread(sock, { name: cleanName, transport: 'auto' });
            if (!created?.jid) {
                return res.status(502).json({ ok: false, error: 'WhatsApp did not return a thread JID' });
            }
            const now = Math.floor(Date.now() / 1000);
            chatStore.upsertMetaAiThread?.({
                jid: created.jid,
                name: created.name || cleanName,
                emoji: created.generatedEmoji || '✨',
                isolated: created.jid !== META_AI_MAIN_JID,
                createdAt: now,
                updatedAt: now,
            });
            // Web-Only mode: mute newly created Canonical thread immediately so Main WhatsApp never buzzes
            if (isIsolatedBotJid(created.jid)) {
                scheduleHideCanonicalOnPhone(sock, mod, { targetJid: created.jid, muteOnly: true });
            }
            const threads = buildMergedMetaAiThreads();
            const thread = threads.find((t) => t.jid === created.jid) || {
                jid: created.jid,
                name: created.name || cleanName,
                emoji: created.generatedEmoji || '✨',
                isolated: true,
                isMain: false,
                messageCount: 0,
                preview: '',
            };
            res.json({ ok: true, thread, threads });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'Could not create Canonical Meta AI thread' });
        }
    });

    const META_AI_MAIN_ALIASES = [
        META_AI_MAIN_JID,
        '13135550002@s.whatsapp.net',
        '867051314767696@lid',
        '867051314767696@c.us',
    ];
    const metaAiClearedAt = new Map(); // threadJid -> unixSec when user explicitly cleared local history
    const metaAiHideDelayMs = Number.isFinite(Number(deps.metaAiHideDelayMs))
        ? Math.max(0, Number(deps.metaAiHideDelayMs))
        : (Number.isFinite(Number(process.env.META_AI_HIDE_DELAY_MS))
            ? Math.max(0, Number(process.env.META_AI_HIDE_DELAY_MS))
            : 850);

    function isIsolatedBotJid(jid) {
        return typeof jid === 'string' && jid.endsWith('@bot') && jid !== META_AI_MAIN_JID;
    }

    function scheduleHideCanonicalOnPhone(sock, mod, { targetJid, promptMsgId, promptTimestamp, replyMsgId, replyTimestamp, muteOnly = false } = {}) {
        if (!sock || !mod || typeof mod.hideCanonicalThreadOnWhatsApp !== 'function') return;
        if (!isIsolatedBotJid(targetJid)) return;
        const run = () => {
            Promise.resolve(
                mod.hideCanonicalThreadOnWhatsApp(sock, {
                    targetJid,
                    promptMsgId,
                    promptTimestamp,
                    replyMsgId,
                    replyTimestamp,
                    muteOnly,
                    deleteMedia: true,
                })
            ).catch(() => {});
        };
        if (muteOnly || metaAiHideDelayMs === 0) {
            run();
            return;
        }
        const t = setTimeout(run, metaAiHideDelayMs);
        t.unref?.();
    }

    function canonicalMetaAiThreadJid(raw) {
        const s = String(raw || '').trim();
        if (!s) return META_AI_MAIN_JID;
        const at = s.indexOf('@');
        const bare = (at > 0 && s.includes(':') && s.indexOf(':') < at)
            ? `${s.slice(0, s.indexOf(':'))}@${s.slice(at + 1)}`
            : s;
        if (META_AI_MAIN_ALIASES.includes(bare)) return META_AI_MAIN_JID;
        return bare;
    }

    async function handleMetaAiSync(ev) {
        try {
            if (!ev || !ev.id || !ev.role) return;
            const threadJid = canonicalMetaAiThreadJid(ev.threadJid);
            const isMain = threadJid === META_AI_MAIN_JID;
            const nowSec = Math.floor(Date.now() / 1000);
            const rawTs = Number(ev.ts) || nowSec;
            const tsSec = rawTs > 1e12 ? Math.floor(rawTs / 1000) : rawTs;
            const clearedBefore = metaAiClearedAt.get(threadJid) || 0;
            if (clearedBefore > 0 && tsSec < clearedBefore) return;

            const text = String(ev.text || '').trim();
            const hasMediaRef = Boolean(ev.imageMessage || (Array.isArray(ev.imageUrls) && ev.imageUrls.length > 0));
            if (!text && !hasMediaRef) return;

            let imgData = '';
            let imgMime = '';
            if (hasMediaRef && ev.isFinal !== false) {
                const resolved = await resolveMetaAiGeneratedImage(
                    {
                        replyMsgId: ev.id,
                        targetJid: threadJid,
                        imageMessage: ev.imageMessage || null,
                        imageFullMsg: ev.fullMsg || null,
                        imageUrls: Array.isArray(ev.imageUrls) ? ev.imageUrls : [],
                    },
                    getSock()
                ).catch(() => null);
                if (resolved?.base64) {
                    imgData = resolved.base64;
                    imgMime = resolved.mime || 'image/jpeg';
                }
            }

            if (!isMain) {
                chatStore.upsertMetaAiThread?.({
                    jid: threadJid,
                    name: META_AI_DEFAULT_NAME,
                    emoji: '✨',
                    isolated: true,
                    createdAt: tsSec,
                    updatedAt: tsSec,
                });
            }

            // Safety net: if a Meta AI reply references targetPromptId (from <meta target_id="...">)
            // and the phone-sent prompt wasn't captured earlier (e.g. Baileys rewrote remoteJid=self
            // before reconnect or hook attach), recover the exact prompt from webchat_messages or botStore!
            if (ev.role === 'assistant' && ev.targetPromptId && !chatStore.hasMetaAiMessage?.(ev.targetPromptId)) {
                try {
                    const targetId = String(ev.targetPromptId);
                    let promptText = '';
                    let promptTs = tsSec;
                    const dbRow = chatStore.findWebChatMessageById?.(targetId);
                    if (dbRow && dbRow.fromMe && dbRow.text && !/^·\s*(Unsupported|Waiting|Message)/i.test(dbRow.text)) {
                        promptText = dbRow.text.trim();
                        if (dbRow.ts > 0) promptTs = Math.min(dbRow.ts, tsSec);
                    }
                    if (!promptText) {
                        const sockRef = getSock();
                        const rawStored = sockRef?.botStore?.getMessageById?.(targetId);
                        if (rawStored?.message && (rawStored.key?.fromMe !== false)) {
                            const mod = await loadMetaAiMod().catch(() => null);
                            const ex = mod?.extractMetaAiContent?.(rawStored.message);
                            if (ex?.text) {
                                promptText = ex.text.trim();
                                const rts = Number(rawStored.messageTimestamp) || 0;
                                if (rts > 0) promptTs = Math.min(rts > 1e12 ? Math.floor(rts / 1000) : rts, tsSec);
                            }
                        }
                    }
                    if (promptText) {
                        const recent = chatStore.listMetaAiMessages?.(threadJid, 20) || [];
                        const alreadyFuzzy = recent.some((m) =>
                            m.role === 'user' &&
                            String(m.text || '').trim() === promptText &&
                            Math.abs((Number(m.ts) || 0) - promptTs) <= 15
                        );
                        if (!alreadyFuzzy && (clearedBefore <= 0 || promptTs >= clearedBefore)) {
                            const recovered = chatStore.appendMetaAiMessage?.({
                                id: targetId,
                                threadJid,
                                role: 'user',
                                text: promptText,
                                route: 'whatsapp-sync',
                                thinkHard: false,
                                ts: promptTs,
                            });
                            if (recovered) {
                                emitEvent('meta_ai_sync', {
                                    threadJid,
                                    message: recovered,
                                    threads: buildMergedMetaAiThreads(),
                                });
                            }
                        }
                    }
                } catch (_) {}
            }

            const saved = chatStore.appendMetaAiMessage?.({
                id: String(ev.id),
                threadJid,
                role: ev.role === 'user' ? 'user' : 'assistant',
                text,
                imageData: imgData,
                imageMime: imgMime,
                sources: Array.isArray(ev.sources) ? ev.sources : [],
                route: 'whatsapp-sync',
                thinkHard: false,
                ts: tsSec,
            });
            if (!saved) return;

            emitEvent('meta_ai_sync', {
                threadJid,
                message: saved,
                threads: buildMergedMetaAiThreads(),
            });
        } catch (_) {}
    }

    app.delete('/api/meta-ai/threads/:jid', requireAuth, async (req, res) => {
        try {
            const jid = String(req.params.jid || '').trim();
            if (!jid) return res.status(400).json({ ok: false, error: 'missing thread jid' });
            const sock = getSock();
            const mod = await loadMetaAiMod();
            if (jid === META_AI_MAIN_JID) {
                const existing = chatStore.listMetaAiMessages?.(jid, 150) || [];
                const maxTs = existing.reduce((m, r) => Math.max(m, Number(r.ts) || 0), 0);
                metaAiClearedAt.set(jid, Math.max(Math.floor(Date.now() / 1000), maxTs + 1));
                chatStore.clearMetaAiThreadMessages?.(jid);
                return res.json({ ok: true, cleared: true, threads: buildMergedMetaAiThreads() });
            }
            if (sock && typeof mod.deleteMetaAiThread === 'function') {
                await withSoftTimeout(mod.deleteMetaAiThread(sock, jid, { transport: 'auto' }), 10000);
            }
            chatStore.deleteMetaAiThread?.(jid);
            res.json({ ok: true, deleted: true, threads: buildMergedMetaAiThreads() });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'Could not delete Meta AI thread' });
        }
    });

    app.get('/api/meta-ai/messages', requireAuth, (req, res) => {
        try {
            const threadJid = canonicalMetaAiThreadJid(req.query.thread || META_AI_MAIN_JID);
            const aliases = threadJid === META_AI_MAIN_JID ? META_AI_MAIN_ALIASES : [threadJid];
            const minTsSec = metaAiClearedAt.get(threadJid) || 0;
            chatStore.backfillMetaAiFromChatHistory?.(threadJid, aliases, minTsSec, 150);
            const messages = chatStore.listMetaAiMessages ? chatStore.listMetaAiMessages(threadJid, 150) : [];
            res.json({ ok: true, threadJid, messages });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'Could not load messages' });
        }
    });

    app.get('/api/meta-ai/image/:id', requireAuth, (req, res) => {
        try {
            const img = chatStore.getMetaAiMessageImage?.(String(req.params.id || ''));
            if (!img || !img.buffer) return res.status(404).end();
            res.setHeader('Content-Type', img.mime || 'image/jpeg');
            res.setHeader('Cache-Control', 'private, max-age=86400');
            res.send(img.buffer);
        } catch (_) {
            res.status(500).end();
        }
    });

    app.post('/api/meta-ai/ask', requireAuth, sendParser, async (req, res) => {
        try {
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'WhatsApp session is not connected' });
            const mod = await loadMetaAiMod();

            const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
            if (!rawPrompt) return res.status(400).json({ ok: false, error: 'Prompt cannot be empty' });
            if (rawPrompt.length > 4000) return res.status(400).json({ ok: false, error: 'Prompt too long (max 4000 chars)' });

            const requestedThread = typeof req.body?.threadJid === 'string' ? req.body.threadJid.trim() : '';
            const thinkHard = Boolean(req.body?.thinkHard);
            const useIsolated = req.body?.useIsolatedThread === true || requestedThread === 'auto';
            const reqId = (typeof req.body?.reqId === 'string' && req.body.reqId.trim())
                ? req.body.reqId.trim().slice(0, 64)
                : `mai_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

            let imageBuffer = null;
            let userImgBase64 = '';
            let userImgMime = '';
            if (typeof req.body?.imageData === 'string' && req.body.imageData.trim()) {
                const rawB64 = req.body.imageData.replace(/^data:[^;]+;base64,/, '').trim();
                const buf = Buffer.from(rawB64, 'base64');
                if (buf.length > 6 * 1024 * 1024) {
                    return res.status(400).json({ ok: false, error: 'Attached image too large (max 6 MB)' });
                }
                if (buf.length > 0) {
                    imageBuffer = buf;
                    userImgBase64 = rawB64;
                    userImgMime = (typeof req.body?.imageMime === 'string' && /^image\//.test(req.body.imageMime))
                        ? req.body.imageMime
                        : 'image/jpeg';
                }
            }

            const now = Math.floor(Date.now() / 1000);
            const explicitTarget = (requestedThread && requestedThread !== 'auto') ? requestedThread : undefined;
            const userMsgId = `u_${reqId}`;

            let lastProgressEmit = 0;
            const onProgress = (partial) => {
                if (!partial) return;
                const t = Date.now();
                if (t - lastProgressEmit < 120) return;
                lastProgressEmit = t;
                emitEvent('meta_ai_progress', {
                    reqId,
                    threadJid: explicitTarget || META_AI_MAIN_JID,
                    text: String(partial),
                });
            };

            const result = await mod.askMetaAi(sock, rawPrompt, {
                targetBotJid: explicitTarget,
                useIsolatedThread: explicitTarget ? false : useIsolated,
                tryHiddenBotJids: false,
                threadName: typeof req.body?.threadName === 'string' && req.body.threadName.trim()
                    ? req.body.threadName.trim().slice(0, 48)
                    : META_AI_DEFAULT_NAME,
                fallbackToMainOnThreadError: true,
                thinkHard,
                imageBuffer,
                includeOwnFanout: true,
                onProgress,
            });

            const finalThreadJid = result?.targetJid || explicitTarget || META_AI_MAIN_JID;
            const isIsolated = finalThreadJid !== META_AI_MAIN_JID;
            const resolvedName = result?.threadName || (isIsolated ? META_AI_DEFAULT_NAME : 'Main Meta AI');
            if (result?.threadError) {
                console.warn(`[meta-ai] Canonical thread fallback (${result.route || 'unknown'}): ${result.threadError}`);
            }

            chatStore.upsertMetaAiThread?.({
                jid: finalThreadJid,
                name: resolvedName,
                emoji: '✨',
                isolated: isIsolated,
                createdAt: now,
                updatedAt: now,
            });

            const finalUserMsgId = result?.promptMsgId || userMsgId;
            const userMsg = chatStore.appendMetaAiMessage?.({
                id: finalUserMsgId,
                threadJid: finalThreadJid,
                role: 'user',
                text: rawPrompt,
                imageData: userImgBase64,
                imageMime: userImgMime,
                thinkHard,
                ts: result?.promptTimestamp || now,
            });

            const genImg = await resolveMetaAiGeneratedImage(result, sock);
            const assistantMsgId = result?.replyMsgId || `a_${reqId}`;
            const assistantMsg = chatStore.appendMetaAiMessage?.({
                id: assistantMsgId,
                threadJid: finalThreadJid,
                role: 'assistant',
                text: String(result?.text || (genImg ? '' : 'No response received from Meta AI.')),
                imageData: genImg?.base64 || '',
                imageMime: genImg?.mime || '',
                sources: Array.isArray(result?.sources) ? result.sources : [],
                route: String(result?.route || ''),
                thinkHard,
                ts: result?.replyTimestamp || Math.floor(Date.now() / 1000),
            });

            const threads = buildMergedMetaAiThreads();
            const thread = threads.find((t) => t.jid === finalThreadJid) || {
                jid: finalThreadJid,
                name: resolvedName,
                isolated: isIsolated,
                isMain: !isIsolated,
            };

            emitEvent('meta_ai_done', {
                reqId,
                threadJid: finalThreadJid,
                assistantMsg,
                thread,
            });

            // Web-Only mode for isolated Canonical threads: keep full history in June Web SQLite
            // and AI context on Meta's server, while muting & removing the chat row on Main WhatsApp.
            if (isIsolated && isIsolatedBotJid(finalThreadJid)) {
                scheduleHideCanonicalOnPhone(sock, mod, {
                    targetJid: finalThreadJid,
                    promptMsgId: result?.promptMsgId || null,
                    promptTimestamp: result?.promptTimestamp || now,
                    replyMsgId: result?.replyMsgId || null,
                    replyTimestamp: result?.replyTimestamp || Math.floor(Date.now() / 1000),
                });
            }

            res.json({
                ok: true,
                reqId,
                threadJid: finalThreadJid,
                userMsg,
                assistantMsg,
                thread,
                threads,
                meta: {
                    route: result?.route || null,
                    isolatedThreadUsed: Boolean(result?.isolatedThreadUsed || isIsolated),
                    threadName: result?.threadName || resolvedName,
                    threadError: result?.threadError || null,
                },
            });
        } catch (e) {
            emitEvent('meta_ai_error', {
                reqId: req.body?.reqId || null,
                error: e.message || 'June Meta AI failed to reply',
            });
            res.status(500).json({ ok: false, error: e.message || 'June Meta AI failed to reply' });
        }
    });

    // Trigger an on-demand sync of groups, saved contacts, and app-state chat flags
    // (archived/pinned/muted/unread). Safe to call repeatedly — concurrent calls coalesce.
    app.post('/api/sync', requireAuth, async (req, res) => {
        try {
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const result = await bootstrapChats(sock, { forceAppStateSnapshot: true });
            res.json(result);
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Request older messages for a specific chat on demand from the primary phone
    // (WhatsApp PEER_DATA_OPERATION HISTORY_SYNC_ON_DEMAND). Arriving messages come
    // back asynchronously via messaging-history.set and push live over SSE.
    app.post('/api/chat/fetch-history', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, count } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.fetchMessageHistory !== 'function') {
                return res.status(501).json({ ok: false, error: 'on-demand history fetch is not supported by this socket' });
            }
            const canon = canonicalChat(jid);
            const related = getJidMap().related(canon);
            const anchor = chatStore.oldestKey?.(related);
            let oldestKey = anchor ? { remoteJid: anchor.chatJid || canon, id: anchor.id, fromMe: !!anchor.fromMe } : null;
            let oldestTs = anchor?.ts || 0;
            if (!oldestKey && store?.messages) {
                for (const rj of related) {
                    const bucket = store.messages.get(rj);
                    if (!bucket) continue;
                    for (const m of bucket.values()) {
                        if (!m?.key?.id || isSilentRow(m)) continue;
                        const ts = msgTs(m) || 0;
                        if (!oldestKey || (ts && ts < oldestTs)) {
                            oldestKey = { remoteJid: m.key.remoteJid || rj, id: m.key.id, fromMe: !!m.key.fromMe };
                            oldestTs = ts;
                        }
                    }
                }
            }
            if (!oldestKey || !oldestTs) {
                return res.status(404).json({ ok: false, error: 'no anchor message in this chat yet' });
            }
            const n = Math.min(Math.max(parseInt(count, 10) || 50, 10), 100);
            const reqId = await withTimeout(sock.fetchMessageHistory(n, oldestKey, oldestTs), 15000);
            res.json({ ok: true, requested: true, requestId: reqId || null });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    /* ── Updates: statuses (24h) and channels ──────────────────────────── */
    const STATUS_WINDOW_MS = 24 * 60 * 60 * 1000;
    const channelNames = new Map();
    // Channel name, picture, subscribers and viewer role from WhatsApp, cached for an hour.
    const channelMeta = new Map();
    const channelMetaInFlight = new Map();
    const channelSyncAt = new Map();
    const channelSyncInFlight = new Map();
    const channelSubExpiry = new Map(); // jid -> expiresAtMs for <live_updates> lease
    const channelServerIdMap = new Map(); // jid -> Map(serverId -> localMsgId)
    let subscribedChannelsSyncedAt = 0;
    let subscribedChannelsInFlight = null;
    const channelStatusSyncAt = new Map(); // jid -> last fetch ms
    const channelStatusInFlight = new Map(); // jid -> Promise

    // Seed in-memory channel metadata immediately from SQLite so admin role (`canPost`)
    // and subscriber count are known in 0ms even right after a server restart.
    try {
        for (const cm of (chatStore.listChannelMetas?.() || [])) {
            if (!cm?.jid) continue;
            channelMeta.set(cm.jid, {
                name: cm.name || '',
                pictureUrl: sanitizeChannelPictureUrl(cm.pictureUrl || ''),
                previewUrl: '',
                description: cm.description || '',
                subscribers: Number(cm.subscribers) || 0,
                role: cm.role || '',
                canPost: !!cm.canPost,
                createdTs: Number(cm.createdTs) || 0,
                unreadCount: Math.max(0, Number(cm.unreadCount) || 0),
                ts: Number(cm.ts) || 0,
            });
            if (cm.name) channelNames.set(cm.jid, cm.name);
        }
    } catch (_) {}

    function getCachedChannelMeta(jid) {
        const mem = channelMeta.get(jid);
        if (mem) return mem;
        const dbRow = chatStore.getChannelMeta?.(jid);
        if (dbRow) {
            dbRow.pictureUrl = sanitizeChannelPictureUrl(dbRow.pictureUrl || '');
            dbRow.previewUrl = dbRow.previewUrl ? sanitizeChannelPictureUrl(dbRow.previewUrl) : '';
            channelMeta.set(jid, dbRow);
            if (dbRow.name) channelNames.set(jid, dbRow.name);
            return dbRow;
        }
        return {
            name: channelNames.get(jid) || '',
            pictureUrl: '',
            previewUrl: '',
            description: '',
            subscribers: 0,
            role: '',
            canPost: false,
            createdTs: 0,
            unreadCount: 0,
            ts: 0,
        };
    }

    function recordDiscoveredChannel(rawId, info = {}) {
        const jid = String(rawId || '').trim();
        if (!jid || !jid.endsWith('@newsletter')) return;
        const prev = getCachedChannelMeta(jid);
        const cleanName = cleanDisplayName(info.name || '') || prev.name || '';
        if (cleanName) channelNames.set(jid, cleanName);
        const createdTs = Number(info.createdTs) > 0
            ? Number(info.createdTs)
            : (prev.createdTs || 0);
        const role = typeof info.role === 'string' && info.role.trim()
            ? info.role.trim().toUpperCase()
            : (prev.role || '');
        const hasUnread = typeof info.unreadCount === 'number' && Number.isFinite(info.unreadCount) && info.unreadCount >= 0;
        const cleanPic = sanitizeChannelPictureUrl(info.pictureUrl || '') || sanitizeChannelPictureUrl(prev.pictureUrl || '');
        const cleanPrev = sanitizeChannelPictureUrl(info.previewUrl || '') || sanitizeChannelPictureUrl(prev.previewUrl || '');
        const entry = {
            name: cleanName,
            pictureUrl: cleanPic,
            previewUrl: cleanPrev,
            description: (typeof info.description === 'string' && info.description.trim())
                ? info.description.trim()
                : (prev.description || ''),
            subscribers: Number(info.subscribers) > 0 ? Number(info.subscribers) : (prev.subscribers || 0),
            role,
            canPost: role ? (role === 'OWNER' || role === 'ADMIN') : !!prev.canPost,
            createdTs,
            unreadCount: hasUnread ? Math.floor(info.unreadCount) : Math.max(0, Number(prev.unreadCount) || 0),
            ts: Number(info.ts) > 0 ? Number(info.ts) : (prev.ts || 0),
        };
        channelMeta.set(jid, entry);
        try {
            chatStore.setChannelMeta?.(jid, hasUnread ? entry : { ...entry, unreadCount: undefined });
        } catch (_) {}
    }

    function parseMexJsonPayload(node) {
        const resultNode = getBinaryNodeChild(node, 'result') || node;
        const content = resultNode?.content;
        if (!content || Array.isArray(content)) return null;
        const raw = typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
        try { return JSON.parse(raw); } catch (_) {}
        const first = raw.indexOf('{');
        const last = raw.lastIndexOf('}');
        if (first !== -1 && last > first) {
            try { return JSON.parse(raw.slice(first, last + 1)); } catch (_) {}
        }
        return null;
    }

    async function syncSubscribedChannels({ force = false } = {}) {
        const now = Date.now();
        if (!force && subscribedChannelsSyncedAt > 0 && now - subscribedChannelsSyncedAt < 60 * 1000) {
            return 0;
        }
        if (subscribedChannelsInFlight) return subscribedChannelsInFlight;
        const sock = getSock();
        if (!sock || !isSockOnline() || typeof sock.query !== 'function') return 0;

        const task = (async () => {
            try {
                const tag = typeof sock.generateMessageTag === 'function'
                    ? sock.generateMessageTag()
                    : `chsub_${Date.now()}`;
                const res = await withTimeout(sock.query({
                    tag: 'iq',
                    attrs: {
                        id: tag,
                        type: 'get',
                        to: 's.whatsapp.net',
                        xmlns: 'w:mex',
                    },
                    content: [{
                        tag: 'query',
                        attrs: { query_id: '6388546374527196' },
                        content: Buffer.from(JSON.stringify({ variables: {} }), 'utf8'),
                    }],
                }), 7000);
                const parsed = parseMexJsonPayload(res);
                const list = parsed?.data?.xwa2_newsletter_subscribed;
                if (!Array.isArray(list)) return 0;
                subscribedChannelsSyncedAt = Date.now();
                let count = 0;
                for (const item of list) {
                    const jidRaw = String(item?.id || '').trim();
                    if (!jidRaw) continue;
                    const jid = jidRaw.endsWith('@newsletter') ? jidRaw : `${jidRaw}@newsletter`;
                    const stateType = String(item?.state?.type || '').toUpperCase();
                    if (stateType === 'DELETED' || stateType === 'SUSPENDED') continue;
                    const tm = item?.thread_metadata || {};
                    const vm = item?.viewer_metadata || {};
                    const name = tm?.name?.text ?? item?.name ?? '';
                    const description = tm?.description?.text ?? item?.description ?? '';
                    const subs = Number(tm?.subscribers_count ?? item?.subscribers ?? 0);
                    const rawCreated = Number(tm?.creation_time ?? item?.creation_time ?? 0);
                    const createdTs = rawCreated > 1e12 ? rawCreated : (rawCreated > 0 ? rawCreated * 1000 : 0);
                    const roleRaw = vm?.role ?? item?.viewer_role ?? item?.role ?? '';
                    const pictureUrl = sanitizeChannelPictureUrl(tm?.picture?.direct_path ?? tm?.picture?.url ?? item?.picture?.directPath ?? item?.picture?.url ?? '');
                    const previewUrl = sanitizeChannelPictureUrl(tm?.preview?.direct_path ?? tm?.preview?.url ?? item?.preview?.directPath ?? item?.preview?.url ?? '');
                    recordDiscoveredChannel(jid, {
                        name,
                        description,
                        subscribers: Number.isFinite(subs) ? subs : 0,
                        role: String(roleRaw || ''),
                        pictureUrl: pictureUrl || previewUrl,
                        previewUrl: previewUrl || pictureUrl,
                        createdTs,
                        ts: Date.now(),
                    });
                    count++;
                }
                if (count > 0) emitEvent('updates', { subscribedChannels: count });
                return count;
            } catch (_) {
                return 0;
            }
        })().finally(() => {
            subscribedChannelsInFlight = null;
        });

        subscribedChannelsInFlight = task;
        return task;
    }

    function handleNewsletterStatus(cs, { fromLive = false } = {}) {
        try {
            if (!cs || !cs.channelJid || !String(cs.channelJid).endsWith('@newsletter')) return false;
            if (cs.type === 'reaction') return false;
            const channelJid = String(cs.channelJid);
            const realStanzaId = String(cs.id || '').trim();
            const serverId = String(cs.serverId || '').trim();
            const id = realStanzaId || (serverId ? `CS_${serverId}` : '');
            if (!id) return false;
            const rawTs = Number(cs.messageTimestamp || 0);
            const tsMs = rawTs > 1e12 ? rawTs : (rawTs > 0 ? rawTs * 1000 : Date.now());
            if (Date.now() - tsMs > STATUS_WINDOW_MS) return false;

            // Step 0 (matches WAWebHandleNewsletterStatus / WASmaxOutStatusDeliverStatusAckMixin):
            // junexbaileys@1.5.x omits the delivery ack on incoming newsletter <status> stanzas.
            if (fromLive && realStanzaId) {
                const sock = getSock();
                if (sock && typeof sock.sendNode === 'function') {
                    const ackAttrs = { to: channelJid, class: 'status', id: realStanzaId };
                    if (typeof cs.type === 'string' && cs.type.trim()) ackAttrs.type = cs.type.trim();
                    Promise.resolve(sock.sendNode({ tag: 'ack', attrs: ackAttrs })).catch(() => {});
                }
            }

            const msg = cs.message || (cs.text ? {
                extendedTextMessage: {
                    text: cs.text,
                    ...(cs.backgroundArgb != null ? { backgroundArgb: cs.backgroundArgb } : {}),
                    ...(cs.font != null ? { font: cs.font } : {}),
                },
            } : null);
            if (!msg) return false;
            const inner = unwrapMessage(msg);
            const media = extractMedia(inner);
            const text = String(cs.text || media?.caption || inner?.extendedTextMessage?.text || inner?.conversation || '').trim();
            const chanName = getCachedChannelMeta(channelJid)?.name || channelNames.get(channelJid) || '';
            const synthRaw = {
                key: {
                    remoteJid: 'channel_status@broadcast',
                    id,
                    fromMe: false,
                    participant: channelJid,
                    ...(serverId ? { server_id: serverId } : {}),
                    ...(realStanzaId ? { stanza_id: realStanzaId } : {}),
                    ...(cs.type ? { status_type: String(cs.type) } : {}),
                },
                message: msg,
                messageTimestamp: Math.floor(tsMs / 1000),
                pushName: chanName,
            };
            recordDiscoveredChannel(channelJid, { name: chanName });
            store?.storeMessage?.('channel_status@broadcast', synthRaw);
            chatStore.upsertChannelStatus?.(channelJid, id, tsMs, text, chanName);
            chatStore.saveRaw?.('channel_status@broadcast', id, tsMs, synthRaw);
            emitEvent('updates', { channelStatus: channelJid, id });
            return true;
        } catch (_) {
            return false;
        }
    }

    function genChannelStatusStanzaId() {
        // Matches WAWebMsgKey.newId() (3EB0 + 18 uppercase hex chars = 22-char stanza ID).
        return '3EB0' + crypto.randomBytes(9).toString('hex').toUpperCase();
    }

    function parsePositiveServerId(value) {
        const s = String(value || '').trim();
        return /^[1-9]\d*$/.test(s) ? s : '';
    }

    function waitForWsAck(sock, predicate, timeoutMs = 2500) {
        const ws = sock?.ws;
        if (!ws || typeof ws.on !== 'function' || typeof ws.off !== 'function') {
            return { promise: Promise.resolve(null), cancel: () => {} };
        }
        let settled = false;
        let timer = null;
        let onAck = null;
        let resolveFn = null;
        const cleanup = () => {
            if (timer) { clearTimeout(timer); timer = null; }
            if (onAck) {
                try { ws.off('CB:ack', onAck); } catch (_) {}
                onAck = null;
            }
        };
        const finish = (res) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (resolveFn) resolveFn(res);
        };
        const promise = new Promise((resolve) => {
            resolveFn = resolve;
            onAck = (node) => {
                const attrs = node?.attrs || {};
                if (predicate(attrs, node)) {
                    finish({
                        matched: true,
                        error: attrs.error !== undefined ? String(attrs.error) : null,
                        attrs,
                    });
                }
            };
            timer = setTimeout(() => finish({ matched: false, error: null, attrs: null }), timeoutMs);
            timer.unref?.();
            ws.on('CB:ack', onAck);
        });
        return { promise, cancel: () => finish(null) };
    }

    async function resolveChannelStatusIds(channelJid, itemId, { refresh = false } = {}) {
        const lookup = () => {
            const raw = store?.messages?.get('channel_status@broadcast')?.get(itemId)
                || chatStore.getRaw?.('channel_status@broadcast', itemId);
            let serverId = parsePositiveServerId(raw?.key?.server_id);
            if (!serverId) {
                const m = /^CS_(\d+)$/.exec(String(itemId || ''));
                if (m) serverId = parsePositiveServerId(m[1]);
            }
            const rawStanzaId = String(raw?.key?.stanza_id || '').trim();
            const stanzaId = rawStanzaId || (itemId && !String(itemId).startsWith('CS_') ? String(itemId) : '');
            return { raw, serverId, stanzaId };
        };
        let found = lookup();
        if (!found.serverId && refresh) {
            await fetchOneChannelStatus(channelJid, { force: true }).catch(() => {});
            found = lookup();
        }
        return found;
    }

    // Matches WhatsApp Web's exact 2-step channel status view pipeline (verified live in wdp-web):
    // 1. Multi-device read-self sync (WAWebSendReadReceiptJob.markStatusRead, no participant):
    //    <receipt to="@newsletter" type="read-self" class="status" id="<stanzaId>" t="<unixSec>"/>
    // 2. PublishView RPC (WAWebNewsletterStatusViewReceiptUtils / WASmaxReceiptPublishViewRPC):
    //    <receipt to="@newsletter" class="status" type="view" id="<stanzaId>">
    //      <list><item server_id="<serverId>"/></list>
    //    </receipt>
    async function sendChannelStatusViewReceipts(sock, channelJid, targetItems = []) {
        if (!sock || !channelJid || !targetItems.length) return { viewSent: false, readSelfSent: false };
        const entries = [];
        for (const item of targetItems) {
            const { serverId, stanzaId } = await resolveChannelStatusIds(channelJid, item.id, { refresh: true });
            const receiptId = stanzaId || serverId;
            if (!receiptId && !serverId) continue;
            entries.push({ receiptId, stanzaId, serverId });
        }
        if (!entries.length) return { viewSent: false, readSelfSent: false };

        let viewSent = false;
        let readSelfSent = false;
        const send = typeof sock.sendNode === 'function'
            ? (node) => sock.sendNode(node)
            : (typeof sock.query === 'function' ? (node) => withTimeout(sock.query(node, 4000), 4500) : null);
        if (!send) return { viewSent: false, readSelfSent: false };

        const nowSec = String(Math.floor(Date.now() / 1000));
        for (const entry of entries) {
            const readSelfNode = entry.receiptId ? {
                tag: 'receipt',
                attrs: {
                    to: channelJid,
                    type: 'read-self',
                    class: 'status',
                    id: entry.receiptId,
                    t: nowSec,
                },
            } : null;

            const viewNode = entry.serverId ? {
                tag: 'receipt',
                attrs: {
                    to: channelJid,
                    class: 'status',
                    type: 'view',
                    id: entry.stanzaId || genChannelStatusStanzaId(),
                },
                content: [{
                    tag: 'list',
                    attrs: {},
                    content: [{
                        tag: 'item',
                        attrs: { server_id: entry.serverId },
                    }],
                }],
            } : null;

            let ackWaiter = null;
            try {
                if (readSelfNode) {
                    if (viewNode && typeof sock.sendNode === 'function') {
                        ackWaiter = waitForWsAck(
                            sock,
                            (attrs) => attrs.class === 'receipt'
                                && attrs.type === 'read-self'
                                && attrs.id === readSelfNode.attrs.id
                                && (attrs.from === channelJid || !attrs.from),
                            1500
                        );
                    }
                    await send(readSelfNode);
                    readSelfSent = true;
                    if (ackWaiter) {
                        await ackWaiter.promise;
                        ackWaiter = null;
                    }
                }
                if (viewNode) {
                    await send(viewNode);
                    viewSent = true;
                }
            } catch (err) {
                if (ackWaiter) ackWaiter.cancel();
                log(`[ WEB ] Channel status view receipt error: ${err?.message || err}`, 'yellow');
            }
        }

        return { viewSent, readSelfSent };
    }

    // Matches WhatsApp Web's WAWebNewsletterSendStatusReactionAction ->
    // WASmaxStatusPublishPostNewsletterStatusRPC (verified live in wdp-web):
    //   <status to="<jid>" id="<reactionId>" server_id="<serverId>" type="reaction">
    //     <reaction code="💚"/>
    //   </status>
    // WhatsApp's channel-status endpoint ONLY accepts "💚" (STATUS_LIKE_EMOJI)
    // and returns <ack class="status" error="405"/> for any other emoji.
    async function sendChannelStatusReaction(sock, channelJid, serverId, isLike) {
        const validServerId = parsePositiveServerId(serverId);
        if (!validServerId) {
            const err = new Error('Channel status server ID unavailable');
            err.statusCode = 400;
            throw err;
        }
        const buildNode = (withEdit7) => {
            const reactionId = genChannelStatusStanzaId();
            return {
                tag: 'status',
                attrs: {
                    to: channelJid,
                    id: reactionId,
                    server_id: validServerId,
                    type: 'reaction',
                    ...(withEdit7 ? { edit: '7' } : {}),
                },
                content: [{
                    tag: 'reaction',
                    attrs: isLike ? { code: '💚' } : {},
                }],
            };
        };

        const sendAndCheck = async (node) => {
            if (typeof sock.sendNode === 'function') {
                const waiter = waitForWsAck(
                    sock,
                    (attrs) => attrs.id === node.attrs.id && (attrs.from === channelJid || !attrs.from),
                    3000
                );
                try {
                    await sock.sendNode(node);
                    const ack = await waiter.promise;
                    if (ack?.matched && ack.error) {
                        const err = new Error(`WhatsApp rejected reaction (code ${ack.error})`);
                        err.statusCode = 502;
                        err.waError = ack.error;
                        throw err;
                    }
                    return { ok: true, acked: Boolean(ack?.matched) };
                } catch (err) {
                    waiter.cancel();
                    throw err;
                }
            }
            if (typeof sock.query === 'function') {
                const ack = await withTimeout(sock.query(node, 6000), 7000);
                if (ack?.attrs?.error) {
                    const err = new Error(`WhatsApp rejected reaction (code ${ack.attrs.error})`);
                    err.statusCode = 502;
                    err.waError = String(ack.attrs.error);
                    throw err;
                }
                return { ok: true, acked: true };
            }
            throw new Error('Socket does not support channel status reactions');
        };

        if (isLike) {
            return sendAndCheck(buildNode(false));
        }
        // Unlike: try edit="7" with empty <reaction/> first; fall back to plain empty <reaction/> if rejected.
        try {
            return await sendAndCheck(buildNode(true));
        } catch (err) {
            if (err?.waError) {
                return sendAndCheck(buildNode(false));
            }
            throw err;
        }
    }

    async function fetchOneChannelStatus(jid, { force = false } = {}) {
        if (!jid || !jid.endsWith('@newsletter')) return 0;
        const now = Date.now();
        if (!force && (now - (channelStatusSyncAt.get(jid) || 0)) < 2 * 60 * 1000) return 0;
        if (channelStatusInFlight.has(jid)) return channelStatusInFlight.get(jid);
        const sock = getSock();
        if (!sock || !isSockOnline() || typeof sock.newsletterFetchStatus !== 'function') return 0;

        const task = (async () => {
            channelStatusSyncAt.set(jid, Date.now());
            try {
                const res = await withTimeout(sock.newsletterFetchStatus(jid, { count: 15 }), 5000);
                const list = Array.isArray(res?.statuses) ? res.statuses : [];
                let saved = 0;
                for (const cs of list) {
                    if (handleNewsletterStatus({ ...cs, channelJid: cs.channelJid || jid })) saved++;
                }
                return saved;
            } catch (_) {
                return 0;
            }
        })().finally(() => {
            channelStatusInFlight.delete(jid);
        });
        channelStatusInFlight.set(jid, task);
        return task;
    }

    async function syncChannelStatuses(jids = [], { force = false } = {}) {
        const list = Array.from(new Set((jids || []).filter((j) => typeof j === 'string' && j.endsWith('@newsletter'))));
        if (!list.length) return 0;
        let total = 0;
        for (let i = 0; i < list.length; i += 4) {
            const batch = list.slice(i, i + 4);
            const results = await Promise.all(batch.map((j) => fetchOneChannelStatus(j, { force })));
            for (const n of results) total += n;
        }
        return total;
    }

    function rememberChannelServerId(jid, serverId, localMsgId) {
        const sid = String(serverId || '').trim();
        const mid = String(localMsgId || '').trim();
        if (!jid || !sid || !mid) return;
        let m = channelServerIdMap.get(jid);
        if (!m) { m = new Map(); channelServerIdMap.set(jid, m); }
        m.set(sid, mid);
    }

    function resolveChannelMsgIdByServerId(jid, serverId) {
        const sid = String(serverId || '').trim();
        if (!jid || !sid) return null;
        const mapped = channelServerIdMap.get(jid)?.get(sid);
        if (mapped) return mapped;
        // Fallback scan over recent stored messages + SQLite meta
        const bucket = store?.messages?.get(jid);
        if (bucket) {
            for (const [mid, m] of bucket.entries()) {
                const mSid = m?.key?.server_id || (m?.newsletterServerId ? toLongNumber(m.newsletterServerId) : null);
                if (mSid && String(mSid) === sid) {
                    rememberChannelServerId(jid, sid, mid);
                    return mid;
                }
            }
        }
        try {
            const recent = chatStore.pageBefore([jid], Number.MAX_SAFE_INTEGER, 120);
            const metas = chatStore.getMsgMetas(jid, recent.map((r) => r.id));
            for (const r of recent) {
                const mt = metas.get(r.id);
                if (mt?.serverId && String(mt.serverId) === sid) {
                    rememberChannelServerId(jid, sid, r.id);
                    return r.id;
                }
                if (r.id === sid) {
                    rememberChannelServerId(jid, sid, r.id);
                    return r.id;
                }
            }
        } catch (_) {}
        return null;
    }

    function applyChannelReactionDelta(existingList, code, countOrDelta, { absolute = true, myEmoji = null } = {}) {
        const normMine = normalizeReactionEmoji(myEmoji || '');
        const map = new Map();
        for (const r of (Array.isArray(existingList) ? existingList : [])) {
            const em = normalizeReactionEmoji(r?.emoji);
            const cnt = Math.round(Number(r?.count) || 0);
            if (em && cnt > 0) map.set(em, (map.get(em) || 0) + cnt);
        }
        const emoji = normalizeReactionEmoji(code);
        if (emoji) {
            const next = absolute
                ? Math.max(0, Math.round(Number(countOrDelta) || 0))
                : Math.max(0, (map.get(emoji) || 0) + Math.round(Number(countOrDelta) || 0));
            if (next > 0) map.set(emoji, next);
            else map.delete(emoji);
        }
        return Array.from(map.entries())
            .map(([e, c]) => ({ emoji: e, count: c, ...(normMine && normMine === e ? { byMe: true } : {}) }))
            .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
    }

    function handleNewsletterReaction(ev) {
        try {
            const jid = String(ev?.id || '').trim();
            const serverId = String(ev?.server_id || '').trim();
            const code = String(ev?.reaction?.code || '').trim();
            const count = ev?.reaction?.count;
            if (!jid.endsWith('@newsletter') || !serverId || !code) return;
            const msgId = resolveChannelMsgIdByServerId(jid, serverId) || serverId;
            const cur = chatStore.getMsgMeta(jid, msgId) || {};
            const myEmoji = typeof cur.myChannelReaction === 'string' ? cur.myChannelReaction : '';
            const nextList = count != null && Number.isFinite(Number(count))
                ? applyChannelReactionDelta(cur.channelReactions, code, Number(count), { absolute: true, myEmoji })
                : applyChannelReactionDelta(cur.channelReactions, code, 1, { absolute: false, myEmoji });
            chatStore.setMsgMeta(jid, msgId, { serverId, channelReactions: nextList });
            emitEvent('message', { jid });
        } catch (_) {}
    }

    function handleNewsletterView(ev) {
        try {
            const jid = String(ev?.id || '').trim();
            const serverId = String(ev?.server_id || '').trim();
            const count = Number(ev?.count || 0);
            if (!jid.endsWith('@newsletter') || !serverId || !Number.isFinite(count) || count <= 0) return;
            const msgId = resolveChannelMsgIdByServerId(jid, serverId) || serverId;
            const cur = chatStore.getMsgMeta(jid, msgId) || {};
            const prev = Number(cur.channelViews || 0);
            const nextViews = Math.max(prev, Math.round(count));
            chatStore.setMsgMeta(jid, msgId, { serverId, channelViews: nextViews });
            emitEvent('message', { jid });
        } catch (_) {}
    }

    // Newsletter pictures come back in a few different shapes depending on the
    // server/Baileys version: `picture.url`, `picture.directPath|direct_path`,
    // or `preview.url`. Sanitize every candidate so back-to-back binary paths
    // (full + preview) never produce a broken 403 URL.
    function pickChannelPictureUrls(meta, tm) {
        const fromList = (objs) => {
            for (const pic of objs) {
                if (!pic) continue;
                for (const raw of [pic.url, pic.directPath, pic.direct_path, pic.href]) {
                    const clean = sanitizeChannelPictureUrl(raw);
                    if (clean) return clean;
                }
            }
            return '';
        };
        const pictureUrl = fromList([meta?.picture, tm?.picture, meta?.thread_metadata?.picture]);
        const previewUrl = fromList([meta?.preview, tm?.preview, meta?.thread_metadata?.preview]);
        return {
            pictureUrl: pictureUrl || previewUrl,
            previewUrl: previewUrl || pictureUrl,
        };
    }

    function pickChannelPictureUrl(meta, tm) {
        return pickChannelPictureUrls(meta, tm).pictureUrl;
    }

    function channelMetaTtlMs(meta) {
        if (!meta) return 15000;
        if (meta.name && meta.pictureUrl) {
            return meta.role ? (60 * 60 * 1000) : (30 * 60 * 1000);
        }
        if (meta.name && meta.role) return 10 * 60 * 1000;
        return 15000;
    }

    async function loadChannelMeta(jid, { force = false } = {}) {
        const cached = getCachedChannelMeta(jid);
        const ttl = channelMetaTtlMs(cached);
        if (!force && cached && cached.ts > 0 && Date.now() - cached.ts < ttl) return cached;
        if (channelMetaInFlight.has(jid)) return channelMetaInFlight.get(jid);

        const task = (async () => {
            const entry = {
                name: channelNames.get(jid) || cached?.name || '',
                pictureUrl: sanitizeChannelPictureUrl(cached?.pictureUrl || ''),
                previewUrl: sanitizeChannelPictureUrl(cached?.previewUrl || ''),
                description: cached?.description || '',
                subscribers: cached?.subscribers || 0,
                role: cached?.role || '',
                canPost: !!cached?.canPost,
                createdTs: cached?.createdTs || 0,
                unreadCount: Math.max(0, Number(cached?.unreadCount) || 0),
                ts: Date.now(),
            };
            const sock = getSock();
            if (sock && typeof sock.newsletterMetadata === 'function') {
                let meta = null;
                try { meta = await withTimeout(sock.newsletterMetadata('jid', jid), 4000); }
                catch (_) {
                    try { meta = await withTimeout(sock.newsletterMetadata(jid), 4000); } catch (_) {}
                }
                const tm = meta?.thread_metadata || {};
                const vm = meta?.viewer_metadata || {};
                const nm = meta?.name ?? tm?.name?.text;
                if (typeof nm === 'string' && nm.trim()) {
                    entry.name = nm.trim();
                    channelNames.set(jid, entry.name);
                }
                const desc = meta?.description ?? tm?.description?.text;
                if (typeof desc === 'string' && desc.trim()) entry.description = desc.trim();
                const subs = Number(meta?.subscribers ?? tm?.subscribers_count ?? 0);
                if (Number.isFinite(subs) && subs > 0) entry.subscribers = subs;
                const rawCreated = Number(tm?.creation_time ?? meta?.creation_time ?? 0);
                const createdTs = rawCreated > 1e12 ? rawCreated : (rawCreated > 0 ? rawCreated * 1000 : 0);
                if (createdTs > 0 && !entry.createdTs) entry.createdTs = createdTs;
                const roleRaw = vm?.role ?? meta?.viewer_role ?? meta?.role ?? '';
                if (typeof roleRaw === 'string' && roleRaw.trim()) {
                    entry.role = roleRaw.trim().toUpperCase();
                    entry.canPost = entry.role === 'OWNER' || entry.role === 'ADMIN';
                }
                const pics = pickChannelPictureUrls(meta, tm);
                if (pics.pictureUrl) entry.pictureUrl = pics.pictureUrl;
                if (pics.previewUrl) entry.previewUrl = pics.previewUrl;
            }
            const changed =
                entry.canPost !== Boolean(cached?.canPost) ||
                entry.role !== (cached?.role || '') ||
                entry.name !== (cached?.name || '') ||
                entry.subscribers !== (cached?.subscribers || 0);
            const prevPicture = cached?.pictureUrl || '';
            channelMeta.set(jid, entry);
            if (entry.name || entry.role || entry.subscribers > 0 || entry.pictureUrl) {
                chatStore.setChannelMeta?.(jid, { ...entry, unreadCount: undefined });
            }
            if (changed) {
                emitEvent('message', { jid });
                emitEvent('updates', { jid });
            }
            // Warm avatar bytes whenever a picture URL arrives or we do not yet have
            // the JPEG cached on disk/RAM — pushing SSE `avatar` immediately so open
            // Updates lists and Channel headers replace coloured initials live.
            if (entry.pictureUrl) {
                const memAv = avatarCache.get(jid);
                const hasCachedBlob = Boolean(
                    (memAv && !memAv.missing && memAv.buf && memAv.buf.length) ||
                    chatStore.getAvatar?.(jid)?.buf?.length
                );
                if (entry.pictureUrl !== prevPicture || !hasCachedBlob) {
                    if (entry.pictureUrl !== prevPicture) invalidateAvatar(jid);
                    fetchAndStoreAvatar(jid, { emitOnChange: true }).catch(() => {});
                }
            }
            return entry;
        })().finally(() => {
            channelMetaInFlight.delete(jid);
        });

        channelMetaInFlight.set(jid, task);
        return task;
    }

    function prewarmChannelMetas() {
        try {
            syncSubscribedChannels().then(() => {
                // Warm metadata + pictures for the channels the list shows first, but never
                // in one burst: 24 IQs spaced 400ms apart keeps the WhatsApp socket free.
                const list = chatStore.channelList(24);
                list.forEach((c, idx) => {
                    const cached = getCachedChannelMeta(c.jid);
                    if (cached?.name && cached?.role && cached?.pictureUrl && Date.now() - cached.ts < 30 * 60 * 1000) return;
                    const t = setTimeout(() => { loadChannelMeta(c.jid).catch(() => {}); }, 400 * idx);
                    t.unref?.();
                });
                syncChannelStatuses(list.slice(0, 30).map((c) => c.jid)).catch(() => {});
            }).catch(() => {});
        } catch (_) {}
    }

    function extractNewsletterMsgNodes(root) {
        if (!root || typeof root !== 'object') return [];
        const containers = [
            getBinaryNodeChild(root, 'live_updates'),
            getBinaryNodeChild(root, 'message_updates'),
            getBinaryNodeChild(root, 'newsletter_message_updates'),
            getBinaryNodeChild(root, 'messages'),
            root,
        ].filter(Boolean);
        for (const c of containers) {
            const nested = getBinaryNodeChild(c, 'messages');
            const kids = getBinaryNodeChildren(nested || c, 'message');
            if (kids && kids.length) return kids;
            const direct = getBinaryNodeChildren(c, 'message');
            if (direct && direct.length) return direct;
        }
        return [];
    }

    function parseNewsletterViews(node) {
        let best = 0;
        const nodes = [
            ...getBinaryNodeChildren(node, 'views_count'),
            ...getBinaryNodeChildren(node, 'views'),
        ];
        for (const vn of nodes) {
            const rawV = vn?.attrs?.count ?? (typeof vn?.content === 'string' ? vn.content : (Buffer.isBuffer(vn?.content) ? vn.content.toString('utf8') : null));
            const n = Number(rawV);
            if (Number.isFinite(n) && n > best) best = Math.round(n);
        }
        return best;
    }

    function parseNewsletterResponses(node) {
        let best = 0;
        for (const rn of getBinaryNodeChildren(node, 'responses_count')) {
            const rawR = rn?.attrs?.count ?? (typeof rn?.content === 'string' ? rn.content : (Buffer.isBuffer(rn?.content) ? rn.content.toString('utf8') : null));
            const n = Number(rawR);
            if (Number.isFinite(n) && n > best) best = Math.round(n);
        }
        return best;
    }

    function parseNewsletterForwards(node) {
        let best = null;
        const nodes = [
            ...getBinaryNodeChildren(node, 'forwards_count'),
            ...getBinaryNodeChildren(node, 'forwards'),
        ];
        for (const fn of nodes) {
            const rawF = fn?.attrs?.count ?? (typeof fn?.content === 'string' ? fn.content : (Buffer.isBuffer(fn?.content) ? fn.content.toString('utf8') : null));
            const n = Number(rawF);
            if (Number.isFinite(n) && n >= 0 && (best === null || n > best)) best = Math.round(n);
        }
        return best;
    }

    // Channel polls carry server-tallied per-option counts as:
    //   <votes><vote count="29">{32-byte SHA-256(optionName)}</vote>...</votes>
    // Absent <votes> returns null (means unchanged, never zero).
    function parseNewsletterPollVotes(node) {
        const votesNode = getBinaryNodeChild(node, 'votes');
        if (!votesNode) return null;
        const out = {};
        let found = 0;
        for (const vn of getBinaryNodeChildren(votesNode, 'vote')) {
            const cnt = Number(vn?.attrs?.count);
            if (!Number.isFinite(cnt) || cnt < 0) continue;
            let buf = null;
            if (Buffer.isBuffer(vn?.content)) buf = vn.content;
            else if (vn?.content instanceof Uint8Array) buf = Buffer.from(vn.content);
            else if (typeof vn?.content === 'string' && vn.content.trim()) {
                const s = vn.content.trim();
                if (/^[0-9a-f]{64}$/i.test(s)) buf = Buffer.from(s, 'hex');
                else {
                    try {
                        const b = Buffer.from(s, 'base64');
                        if (b.length === 32) buf = b;
                    } catch (_) {}
                }
            }
            if (!buf || buf.length !== 32) continue;
            out[buf.toString('hex')] = Math.round(cnt);
            found++;
        }
        return found > 0 ? out : {};
    }

    function mapPollHashesToCounts(optionNames, hashCounts) {
        if (!Array.isArray(optionNames) || !optionNames.length || !hashCounts || typeof hashCounts !== 'object') return null;
        const out = {};
        for (const opt of optionNames) {
            const hex = pollCrypto.optionHash(opt).toString('hex');
            if (Number.isFinite(Number(hashCounts[hex]))) {
                out[opt] = Math.max(0, Math.round(Number(hashCounts[hex])));
            }
        }
        return out;
    }

    function parseNewsletterReactions(node) {
        const rxNode = getBinaryNodeChild(node, 'reactions');
        if (!rxNode) return null;
        const rxChildren = getBinaryNodeChildren(rxNode, 'reaction');
        const merged = new Map();
        for (const rc of rxChildren) {
            const code = normalizeReactionEmoji(String(rc?.attrs?.code || rc?.attrs?.emoji || '').trim());
            const cnt = Number(rc?.attrs?.count || 0);
            if (code && Number.isFinite(cnt) && cnt > 0) {
                merged.set(code, (merged.get(code) || 0) + Math.round(cnt));
            }
        }
        return Array.from(merged.entries())
            .map(([emoji, count]) => ({ emoji, count }))
            .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
    }

    // Handle raw <notification type="newsletter"><live_updates><messages><message server_id="...">
    // frames that Baileys' handleNewsletterNotification does not parse.
    function handleRawNewsletterNotification(node) {
        try {
            if (!node || node.tag !== 'notification') return;
            const jid = String(node.attrs?.from || '').trim();
            if (!jid.endsWith('@newsletter')) return;
            const msgNodes = extractNewsletterMsgNodes(node);
            if (!msgNodes.length) return;
            let changed = false;
            for (const mn of msgNodes) {
                const serverId = String(mn?.attrs?.server_id || mn?.attrs?.message_id || '').trim();
                if (!serverId) continue;
                const targetId = resolveChannelMsgIdByServerId(jid, serverId) || serverId;
                const curMeta = chatStore.getMsgMeta(jid, targetId) || {};
                const patch = {};
                if (curMeta.serverId !== serverId) patch.serverId = serverId;
                const viewsCount = parseNewsletterViews(mn);
                if (viewsCount > 0 && viewsCount !== curMeta.channelViews) patch.channelViews = viewsCount;
                const respCount = parseNewsletterResponses(mn);
                if (respCount > 0 && respCount !== curMeta.channelResponses) patch.channelResponses = respCount;
                const fwdsCount = parseNewsletterForwards(mn);
                if (fwdsCount !== null && fwdsCount !== curMeta.channelForwards) patch.channelForwards = fwdsCount;
                const pollHashes = parseNewsletterPollVotes(mn);
                if (pollHashes !== null) {
                    patch.channelPollHashes = { ...(curMeta.channelPollHashes || {}), ...pollHashes };
                    const opts = curMeta.poll?.options || [];
                    if (opts.length) patch.channelPollCounts = mapPollHashesToCounts(opts, patch.channelPollHashes);
                }
                const rxList = parseNewsletterReactions(mn);
                if (rxList !== null) {
                    const myEmoji = normalizeReactionEmoji(typeof curMeta.myChannelReaction === 'string' ? curMeta.myChannelReaction : '');
                    patch.channelReactions = rxList.map((r) => ({
                        ...r,
                        ...(myEmoji && myEmoji === r.emoji ? { byMe: true } : {}),
                    }));
                }
                if (Object.keys(patch).length) {
                    chatStore.setMsgMeta(jid, targetId, patch);
                    changed = true;
                }
            }
            if (changed) emitEvent('message', { jid });
        } catch (_) {}
    }

    // Backfill recent Channel messages, view counts, aggregated reactions, server_ids,
    // link previews, and question metadata using WhatsApp Web's exact 2-step newsletter IQ:
    //   1) <iq to="s.whatsapp.net" xmlns="newsletter" type="get"><messages type="jid" jid="..." count="50"/></iq>
    //   2) <iq to="<jid>" xmlns="newsletter" type="get"><message_updates count="50" after="<minServerId-1>"/></iq>
    // Phase 1 commits ALL posts immediately to RAM + SQLite so channels render as soon as
    // <messages> arrives; Phase 2 refreshes live view/reaction counters without stalling render.
    const channelCounterSyncInFlight = new Map();

    async function syncChannelFeed(jid, { count = 50, force = false } = {}) {
        if (!jid || !String(jid).endsWith('@newsletter')) return false;
        const now = Date.now();
        if (!force && (now - (channelSyncAt.get(jid) || 0)) < 20000) return false;
        if (channelSyncInFlight.has(jid)) return channelSyncInFlight.get(jid);

        const task = (async () => {
            const sock = getSock();
            if (!sock) return false;

            // Subscribe (and auto-renew before the 90s lease expires) to live reaction/view updates.
            const exp = channelSubExpiry.get(jid) || 0;
            if (Date.now() >= exp && typeof sock.subscribeNewsletterUpdates === 'function') {
                channelSubExpiry.set(jid, Date.now() + 65000);
                sock.subscribeNewsletterUpdates(jid)
                    .then((r) => {
                        const durSec = Number(r?.duration || 90);
                        const ttlMs = Number.isFinite(durSec) && durSec > 10 ? Math.round(durSec * 800) : 70000;
                        channelSubExpiry.set(jid, Date.now() + ttlMs);
                    })
                    .catch(() => channelSubExpiry.delete(jid));
            }

            // Step 1: WhatsApp Web's <messages type="jid"> IQ addressed to s.whatsapp.net
            let msgNodes = [];
            if (typeof sock.query === 'function') {
                try {
                    const iq = await withTimeout(sock.query({
                        tag: 'iq',
                        attrs: {
                            type: 'get',
                            xmlns: 'newsletter',
                            to: 's.whatsapp.net',
                        },
                        content: [{
                            tag: 'messages',
                            attrs: {
                                type: 'jid',
                                jid,
                                count: String(count),
                            },
                        }],
                    }), 4000);
                    msgNodes = extractNewsletterMsgNodes(iq);
                } catch (_) {}
            }
            // Fallback for mock sockets / older wrappers without sock.query
            if (!msgNodes.length && typeof sock.newsletterFetchMessages === 'function') {
                try {
                    const iq = await withTimeout(sock.newsletterFetchMessages(jid, count), 3500);
                    msgNodes = extractNewsletterMsgNodes(iq);
                } catch (_) {}
            }
            if (!msgNodes.length) return false;

            channelSyncAt.set(jid, Date.now());

            // Index existing messages for this channel so we enrich in-place without duplicating
            // HistorySync rows whose stanza IDs may differ from server_id.
            const existingById = new Map();
            const existingByServerId = new Map();
            const existingByTs = [];
            const memBucket = store?.messages?.get(jid);
            if (memBucket) {
                for (const [mid, m] of memBucket.entries()) {
                    const ts = msgTs(m) || 0;
                    existingById.set(mid, { id: mid, ts });
                    const sId = m?.key?.server_id || (m?.newsletterServerId ? toLongNumber(m.newsletterServerId) : null);
                    if (sId) {
                        existingByServerId.set(String(sId), mid);
                        rememberChannelServerId(jid, String(sId), mid);
                    }
                    if (ts > 0) existingByTs.push({ id: mid, ts });
                }
            }
            try {
                const rows = chatStore.pageBefore([jid], Number.MAX_SAFE_INTEGER, 200);
                const metas = chatStore.getMsgMetas(jid, rows.map((r) => r.id));
                for (const r of rows) {
                    if (!existingById.has(r.id)) {
                        existingById.set(r.id, { id: r.id, ts: r.ts || 0 });
                        if (r.ts > 0) existingByTs.push({ id: r.id, ts: r.ts });
                    }
                    const mt = metas.get(r.id);
                    if (mt?.serverId) {
                        existingByServerId.set(String(mt.serverId), r.id);
                        rememberChannelServerId(jid, String(mt.serverId), r.id);
                    }
                }
            } catch (_) {}

            // Commit Phase 1 posts IMMEDIATELY to RAM + SQLite so the channel renders without
            // waiting for Step 2's <message_updates> counter round-trip!
            const chanCanPost = !!channelMeta.get(jid)?.canPost;
            let changed = false;
            let withRx = 0;
            let withViews = 0;
            let minSrvNum = Infinity;

            for (const node of msgNodes) {
                try {
                    const attrs = node?.attrs || {};
                    const serverId = String(attrs.server_id || '').trim();
                    const sn = Number(serverId);
                    if (Number.isFinite(sn) && sn > 0 && sn < minSrvNum) minSrvNum = sn;
                    const rawId = String(attrs.id || attrs.message_id || serverId || '').trim();
                    if (!rawId && !serverId) continue;
                    const tNum = Number(attrs.t || 0);
                    const tsMs = tNum > 1e12 ? tNum : (tNum > 0 ? tNum * 1000 : 0);

                    const viewsCount = parseNewsletterViews(node);
                    const responsesCount = parseNewsletterResponses(node);
                    const forwardsCount = parseNewsletterForwards(node);
                    const pollHashes = parseNewsletterPollVotes(node);
                    const channelReactions = parseNewsletterReactions(node);

                    if (viewsCount > 0) withViews++;
                    if (channelReactions && channelReactions.length) withRx++;

                    // Optional <plaintext> protobuf payload
                    let decodedMsg = null;
                    const ptNode = getBinaryNodeChild(node, 'plaintext');
                    if (ptNode && ptNode.content && (Buffer.isBuffer(ptNode.content) || ptNode.content instanceof Uint8Array)) {
                        try {
                            decodedMsg = waProto.Message.decode(Buffer.from(ptNode.content));
                        } catch (_) {}
                    }

                    const isRevoked = String(attrs.edit || '') === '8' || String(attrs.type || '') === 'revoke';
                    const isEdited = Boolean(attrs.edit && String(attrs.edit) !== '0' && String(attrs.edit) !== '8');

                    // Match to an existing row (ID -> serverId -> close timestamp ±6s)
                    let matchedId = null;
                    if (rawId && existingById.has(rawId)) matchedId = rawId;
                    else if (serverId && existingByServerId.has(serverId)) matchedId = existingByServerId.get(serverId);
                    else if (serverId && existingById.has(serverId)) matchedId = serverId;
                    else if (tsMs > 0) {
                        let best = null;
                        let bestDiff = 6000;
                        for (const cand of existingByTs) {
                            const diff = Math.abs(cand.ts - tsMs);
                            if (diff < bestDiff) {
                                const cMeta = chatStore.getMsgMeta(jid, cand.id);
                                if (cMeta?.serverId && serverId && String(cMeta.serverId) !== serverId) continue;
                                bestDiff = diff;
                                best = cand.id;
                            }
                        }
                        if (best) matchedId = best;
                    }

                    const targetId = matchedId || rawId || serverId;
                    if (isRevoked) {
                        if (matchedId) {
                            try { store?.messages?.get(jid)?.delete(matchedId); } catch (_) {}
                            try { chatStore.markIndexDeleted?.(jid, matchedId); } catch (_) {}
                            changed = true;
                        }
                        continue;
                    }
                    if (serverId) {
                        rememberChannelServerId(jid, serverId, targetId);
                        existingByServerId.set(serverId, targetId);
                    }

                    const curMeta = chatStore.getMsgMeta(jid, targetId) || {};
                    const patch = {};
                    if (serverId && curMeta.serverId !== serverId) patch.serverId = serverId;
                    if (viewsCount > 0 && viewsCount !== curMeta.channelViews) patch.channelViews = viewsCount;
                    if (responsesCount > 0 && responsesCount !== curMeta.channelResponses) patch.channelResponses = responsesCount;
                    if (forwardsCount !== null && forwardsCount !== curMeta.channelForwards) patch.channelForwards = forwardsCount;
                    if (pollHashes !== null) {
                        patch.channelPollHashes = { ...(curMeta.channelPollHashes || {}), ...pollHashes };
                    }
                    if (channelReactions !== null) {
                        const myEmoji = normalizeReactionEmoji(typeof curMeta.myChannelReaction === 'string' ? curMeta.myChannelReaction : '');
                        patch.channelReactions = channelReactions.map((r) => ({
                            ...r,
                            ...(myEmoji && myEmoji === r.emoji ? { byMe: true } : {}),
                        }));
                    }
                    if (isEdited && !curMeta.edited) patch.edited = true;

                    if (decodedMsg) {
                        const synth = {
                            key: {
                                remoteJid: jid,
                                fromMe: chanCanPost,
                                id: targetId,
                                ...(serverId ? { server_id: serverId } : {}),
                            },
                            message: decodedMsg,
                            messageTimestamp: tsMs ? Math.floor(tsMs / 1000) : Math.floor(Date.now() / 1000),
                        };
                        const innerDec = unwrapMessage(decodedMsg);
                        const lp = linkPreviewOf(innerDec);
                        const qInfo = questionInfoOf(synth, innerDec);
                        if (lp) patch.linkPreview = lp;
                        if (qInfo) patch.question = qInfo;
                        const pcDec = pollCreationOf(innerDec);
                        if (pcDec) {
                            const decOpts = (pcDec.options || []).map((o) => o?.optionName || '').filter(Boolean);
                            if (decOpts.length) {
                                const rawSel = pcDec.selectableOptionsCount ?? pcDec.selectableCount;
                                const selCount = (rawSel != null && Number.isFinite(Number(rawSel))) ? Math.max(0, Math.round(Number(rawSel))) : 1;
                                patch.poll = {
                                    name: pcDec.name || curMeta.poll?.name || '',
                                    selectableCount: selCount,
                                    options: decOpts,
                                    votes: curMeta.poll?.votes || {},
                                };
                                const mergedHashes = patch.channelPollHashes || curMeta.channelPollHashes;
                                if (mergedHashes) patch.channelPollCounts = mapPollHashesToCounts(decOpts, mergedHashes);
                            }
                        } else if (patch.channelPollHashes && curMeta.poll?.options?.length) {
                            patch.channelPollCounts = mapPollHashesToCounts(curMeta.poll.options, patch.channelPollHashes);
                        }

                        if (!matchedId && !isSilentRow(synth)) {
                            store?.storeMessage?.(jid, synth);
                            logMessage(synth, { silent: true });
                            existingById.set(targetId, { id: targetId, ts: tsMs });
                            if (tsMs > 0) existingByTs.push({ id: targetId, ts: tsMs });
                            changed = true;
                        } else if (matchedId && !isSilentRow(synth)) {
                            const prevRaw = memBucket?.get(matchedId) || chatStore.getRaw(jid, matchedId);
                            const needsRawRefresh = !prevRaw?.message || (!prevRaw.key?.server_id && serverId);
                            if (needsRawRefresh) {
                                store?.storeMessage?.(jid, synth);
                                chatStore.saveRaw(jid, matchedId, tsMs || Date.now(), synth);
                                const decodedTxt = messageText(synth, { resolveName: resolveStubActorName });
                                if (decodedTxt) chatStore.updateIndexText?.(jid, matchedId, decodedTxt);
                                changed = true;
                            }
                        }
                    } else if (patch.channelPollHashes && curMeta.poll?.options?.length) {
                        patch.channelPollCounts = mapPollHashesToCounts(curMeta.poll.options, patch.channelPollHashes);
                    }

                    if (Object.keys(patch).length) {
                        chatStore.setMsgMeta(jid, targetId, patch);
                        changed = true;
                    }
                } catch (_) {}
            }

            if (changed) emitEvent('message', { jid });

            // Step 2: WhatsApp Web's <message_updates> counter refresh WITH `after` cursor
            // (returns latest admin <views_count> and live <reactions>/<forwards>/<poll> tallies).
            // Give fast responses up to 150ms to land in the initial open; slow counter IQs finish
            // cleanly in the background and push incremental SSE updates without stalling render!
            if (typeof sock.query === 'function' && Number.isFinite(minSrvNum) && minSrvNum > 0 && !channelCounterSyncInFlight.has(jid)) {
                const counterTask = (async () => {
                    let counterChanged = false;
                    try {
                        const updIq = await withTimeout(sock.query({
                            tag: 'iq',
                            attrs: {
                                type: 'get',
                                xmlns: 'newsletter',
                                to: jid,
                            },
                            content: [{
                                tag: 'message_updates',
                                attrs: {
                                    count: String(count),
                                    after: String(Math.max(0, minSrvNum - 1)),
                                },
                            }],
                        }), 3500);
                        for (const un of extractNewsletterMsgNodes(updIq)) {
                            const sid = String(un?.attrs?.server_id || '').trim();
                            if (!sid) continue;
                            const targetId = existingByServerId.get(sid) || resolveChannelMsgIdByServerId(jid, sid) || sid;
                            const curMeta = chatStore.getMsgMeta(jid, targetId) || {};
                            const patch = {};
                            if (curMeta.serverId !== sid) patch.serverId = sid;
                            const vc = parseNewsletterViews(un);
                            if (vc > 0 && vc > (curMeta.channelViews || 0)) {
                                patch.channelViews = vc;
                                withViews++;
                            }
                            const rc = parseNewsletterResponses(un);
                            if (rc > 0 && rc > (curMeta.channelResponses || 0)) patch.channelResponses = rc;
                            const fc = parseNewsletterForwards(un);
                            if (fc !== null && fc > (curMeta.channelForwards || 0)) patch.channelForwards = fc;
                            const pv = parseNewsletterPollVotes(un);
                            if (pv !== null) {
                                patch.channelPollHashes = { ...(curMeta.channelPollHashes || {}), ...pv };
                                const opts = curMeta.poll?.options || [];
                                if (opts.length) patch.channelPollCounts = mapPollHashesToCounts(opts, patch.channelPollHashes);
                            }
                            const rx = parseNewsletterReactions(un);
                            if (rx && rx.length) {
                                const myEmoji = normalizeReactionEmoji(typeof curMeta.myChannelReaction === 'string' ? curMeta.myChannelReaction : '');
                                patch.channelReactions = rx.map((r) => ({
                                    ...r,
                                    ...(myEmoji && myEmoji === r.emoji ? { byMe: true } : {}),
                                }));
                                withRx++;
                            }
                            if (Object.keys(patch).length) {
                                chatStore.setMsgMeta(jid, targetId, patch);
                                counterChanged = true;
                            }
                        }
                    } catch (_) {}
                    if (counterChanged) emitEvent('message', { jid });
                    return counterChanged;
                })().finally(() => {
                    channelCounterSyncInFlight.delete(jid);
                });
                channelCounterSyncInFlight.set(jid, counterTask);
                const fastCounter = await Promise.race([
                    counterTask,
                    new Promise((resolve) => setTimeout(() => resolve(false), 150)),
                ]);
                if (fastCounter) changed = true;
            }

            log(`[webchat] channel sync ${jid}: ${msgNodes.length} msgs (${withRx} w/ reactions, ${withViews} w/ views)`);
            return changed;
        })().finally(() => {
            channelSyncInFlight.delete(jid);
        });

        channelSyncInFlight.set(jid, task);
        return task;
    }
    const statusNameFor = (sender, pushName) => {
        const canon = canonicalChat(sender);
        return chatDisplayName(canon, pushName ? { pushName } : null) ||
            chatStore.phonebookName(canon) ||
            chatStore.phonebookName(sender) ||
            cleanDisplayName(pushName || '') ||
            String(canon || sender || '').split('@')[0];
    };

    function argbToHex(val) {
        const n = Number(val);
        if (!Number.isFinite(n) || n === 0) return null;
        const u = (n >>> 0);
        if (((u >>> 24) & 0xff) === 0) return null;
        return '#' + (u & 0xffffff).toString(16).padStart(6, '0');
    }

    function relatedStatusJids(sender, sinceTs) {
        const raw = String(sender || '').trim();
        const set = new Set();
        const add = (j) => {
            if (!j) return;
            const s = String(j);
            set.add(s);
            const stripped = stripDeviceJid(s);
            if (stripped) set.add(stripped);
        };
        add(raw);
        if (isOwnCallJid(raw) || raw === 'me') {
            add('me');
            const ownMe = getOwnStatusIdentity().jid;
            if (ownMe) add(ownMe);
        }
        const canon = canonicalChat(raw);
        add(canon);
        for (const r of getJidMap().related(raw)) add(r);
        if (canon && canon !== raw) {
            for (const r of getJidMap().related(canon)) add(r);
        }
        // Also catch device-suffixed or newly-linked posters already stored in webchat_messages.
        try {
            const since = sinceTs != null ? sinceTs : (Date.now() - STATUS_WINDOW_MS);
            for (const sp of (chatStore.statusPosters?.(since) || [])) {
                const spCanon = canonicalChat(sp.sender);
                if ((canon && spCanon === canon) || set.has(sp.sender) || set.has(stripDeviceJid(sp.sender))) {
                    add(sp.sender);
                }
            }
        } catch (_) {}
        return Array.from(set);
    }

    function maxStatusReadTs(jids) {
        let best = 0;
        for (const j of jids) {
            const r = chatStore.getRead('status:' + j) || 0;
            if (r > best) best = r;
        }
        return best;
    }

    const GHOST_STATUS_RE = /^(· Unsupported message ·|⚙️ System message|🔒\s*Waiting for this message|Message deleted|This message was deleted)$/i;
    const GENERIC_STATUS_MEDIA_TEXTS = new Set([
        '🖼️ Photo', '📷 Photo', 'Photo',
        '🎬 Video', '🎥 Video', 'Video',
        '🎵 Audio', '🎤 Voice message', 'Audio',
        '🩹 Sticker', '✨ Sticker', 'Sticker',
        '📄 Document', 'Document',
    ]);

    function unwrapStatusPayload(message) {
        if (!message || typeof message !== 'object') return null;
        let inner = unwrapMessage(message);
        if (inner?.statusMentionMessage?.message) inner = unwrapMessage(inner.statusMentionMessage.message) || inner.statusMentionMessage.message;
        else if (inner?.statusQuotedMessage?.message) inner = unwrapMessage(inner.statusQuotedMessage.message) || inner.statusQuotedMessage.message;
        return inner;
    }

    function statusMediaFingerprint(raw) {
        if (!raw?.message) return '';
        const inner = unwrapStatusPayload(raw.message);
        const media = inner ? extractMedia(inner) : null;
        const c = media?.content;
        if (!c || typeof c !== 'object') return '';
        const sha = c.fileSha256 || c.fileEncSha256 || c.mediaKey;
        if (sha) {
            if (Buffer.isBuffer(sha)) return `${media.kind}:sha:${sha.toString('base64')}`;
            if (sha instanceof Uint8Array) return `${media.kind}:sha:${Buffer.from(sha).toString('base64')}`;
            if (typeof sha === 'string' && sha) return `${media.kind}:sha:${sha}`;
        }
        if (typeof c.directPath === 'string' && c.directPath) return `${media.kind}:dp:${c.directPath}`;
        if (typeof c.url === 'string' && c.url) return `${media.kind}:url:${c.url}`;
        return '';
    }

    function isDisplayableStatusRow(item) {
        if (!item || !item.id) return false;
        const txt = String(item.text || '').trim();
        if (txt && GHOST_STATUS_RE.test(txt)) return false;
        const raw = (store?.messages?.get('status@broadcast')?.get(String(item.id))) ||
            (chatStore.getRaw?.('status@broadcast', String(item.id))) ||
            null;
        if (raw) {
            if (!raw.message || Number(raw.messageStubType) > 0 || isSilentRow(raw)) return false;
            const inner = unwrapStatusPayload(raw.message);
            if (!inner || inner.protocolMessage || inner.reactionMessage) return false;
            if (extractMedia(inner)) return true;
            const hasText = Boolean(
                (typeof inner.conversation === 'string' && inner.conversation.trim()) ||
                (typeof inner.extendedTextMessage?.text === 'string' && inner.extendedTextMessage.text.trim())
            );
            return hasText;
        }
        return Boolean(txt);
    }

    function dedupStatusItems(rawItems) {
        const out = [];
        const outMeta = [];
        const seenIds = new Set();
        for (const item of (rawItems || [])) {
            if (!isDisplayableStatusRow(item)) continue;
            const id = String(item.id);
            if (seenIds.has(id)) continue;
            const normTxt = String(item.text || '').trim();
            const ts = Number(item.ts) || 0;
            const raw = (store?.messages?.get('status@broadcast')?.get(id)) ||
                (chatStore.getRaw?.('status@broadcast', id)) ||
                null;
            const mediaSig = statusMediaFingerprint(raw);
            const isGenericMedia = GENERIC_STATUS_MEDIA_TEXTS.has(normTxt);
            // Collapse true LID/PN echo duplicates (identical media fileSha256/directPath within 30s,
            // or identical non-generic text within 3s), while NEVER collapsing multi-photo/video
            // status bursts whose placeholder text is "🖼️ Photo" / "🎬 Video" and whose media differs!
            let dup = false;
            for (let i = 0; i < out.length; i++) {
                const prev = out[i];
                const pm = outMeta[i];
                if (mediaSig && pm.mediaSig) {
                    if (mediaSig === pm.mediaSig && Math.abs((prev.ts || 0) - ts) <= 30000) {
                        dup = true;
                        break;
                    }
                    // Distinct media fingerprints => guaranteed distinct photo/video/audio statuses!
                    continue;
                }
                if (!mediaSig && !pm.mediaSig && !isGenericMedia && normTxt.length > 0) {
                    if (Math.abs((prev.ts || 0) - ts) <= 3000 && pm.normTxt === normTxt) {
                        dup = true;
                        break;
                    }
                }
            }
            if (dup) continue;
            seenIds.add(id);
            out.push(item);
            outMeta.push({ mediaSig, normTxt });
        }
        return out;
    }

    function isStatusItemViewed(item, metasById, cutoff) {
        if (!item) return false;
        const meta = metasById?.get?.(String(item.id));
        if (meta?.statusViewed) return true;
        return (Number(item.ts) || 0) <= cutoff;
    }

    function hexToArgbInt(hex) {
        const clean = String(hex || '').trim().replace(/^#/, '');
        if (/^[0-9a-f]{6}$/i.test(clean)) return (0xff000000 | parseInt(clean, 16)) >>> 0;
        if (/^[0-9a-f]{8}$/i.test(clean)) return parseInt(clean, 16) >>> 0;
        return 0xff128c7e;
    }

    function normalizeStatusBgColor(hex) {
        const clean = String(hex || '').trim();
        if (/^#[0-9a-f]{6}$/i.test(clean)) return clean.toUpperCase();
        if (/^#[0-9a-f]{8}$/i.test(clean)) return clean.toUpperCase();
        return '#128C7E';
    }

    function getOwnStatusIdentity() {
        const sock = getSock();
        const rawId = sock?.user?.id || lastKnownMe?.id || '';
        const cleanJid = rawId ? (canonicalChat(stripDeviceJid(rawId)) || stripDeviceJid(rawId)) : '';
        const name = cleanDisplayName(sock?.user?.name || lastKnownMe?.name || '') || 'My status';
        return { jid: cleanJid, name };
    }

    function buildStatusAudienceList() {
        const me = getOwnStatusIdentity();
        const set = new Set();
        if (me.jid && /@(s\.whatsapp\.net|lid)$/.test(me.jid)) set.add(me.jid);
        const sockLid = stripDeviceJid(getSock()?.user?.lid || lastKnownMe?.lid || '');
        if (sockLid && /@(s\.whatsapp\.net|lid)$/.test(sockLid)) set.add(sockLid);
        try {
            for (const j of (chatStore.chatJidsWithMessages?.() || [])) {
                const c = stripDeviceJid(String(j || ''));
                if (/@(s\.whatsapp\.net|lid)$/.test(c)) set.add(c);
                if (set.size >= 400) break;
            }
        } catch (_) {}
        if (set.size < 400) {
            try {
                for (const contact of (chatStore.savedContacts?.() || [])) {
                    const c = stripDeviceJid(String(contact?.jid || ''));
                    if (/@(s\.whatsapp\.net|lid)$/.test(c)) set.add(c);
                    if (set.size >= 400) break;
                }
            } catch (_) {}
        }
        return Array.from(set);
    }

    function buildActiveStatusMap(sinceTs) {
        const since = sinceTs != null ? sinceTs : (Date.now() - STATUS_WINDOW_MS);
        const byCanon = new Map();
        const ownMeJid = getOwnStatusIdentity().jid;
        try {
            for (const p of (chatStore.statusPosters?.(since) || [])) {
                const rawSender = (p.sender === 'me' && ownMeJid) ? ownMeJid : p.sender;
                const canon = canonicalChat(rawSender) || rawSender;
                if (!canon) continue;
                let entry = byCanon.get(canon);
                if (!entry) {
                    entry = {
                        sender: canon,
                        count: 0,
                        lastTs: 0,
                        pushName: '',
                        fromMe: Boolean(p.fromMe || isOwnCallJid(canon)),
                        senders: new Set([canon]),
                    };
                    byCanon.set(canon, entry);
                }
                if (p.fromMe || isOwnCallJid(canon)) entry.fromMe = true;
                if ((p.lastTs || 0) >= entry.lastTs) {
                    entry.lastTs = p.lastTs || entry.lastTs;
                    if (p.pushName) entry.pushName = p.pushName;
                } else if (!entry.pushName && p.pushName) {
                    entry.pushName = p.pushName;
                }
                entry.senders.add(p.sender);
                if (ownMeJid && isOwnCallJid(canon)) entry.senders.add('me');
                for (const r of getJidMap().related(rawSender)) entry.senders.add(r);
                for (const r of getJidMap().related(canon)) entry.senders.add(r);
            }
            for (const [canon, entry] of [...byCanon.entries()]) {
                const allJids = Array.from(entry.senders);
                const cleanItems = dedupStatusItems(chatStore.statusItems(allJids, since));
                if (!cleanItems.length) {
                    byCanon.delete(canon);
                    continue;
                }
                const readTs = maxStatusReadTs(allJids);
                const cutoff = Math.max(readTs, since);
                const metasById = chatStore.getMsgMetas?.('status@broadcast', cleanItems.map((it) => String(it.id))) || new Map();
                const segs = cleanItems.map((it) => (isStatusItemViewed(it, metasById, cutoff) ? 0 : 1));
                entry.count = cleanItems.length;
                entry.lastTs = cleanItems[cleanItems.length - 1].ts || entry.lastTs;
                entry.readTs = readTs;
                entry.unread = segs.reduce((acc, v) => acc + v, 0);
                entry.segments = segs;
                entry.hidden = !isOwnCallJid(canon) && isStatusHiddenFor(allJids);
            }
        } catch (_) {}
        return byCanon;
    }

    function extractStatusContextInfo(raw) {
        if (!raw?.message) return null;
        const m = raw.message;
        const inner = unwrapMessage(m) || m;
        const mentionInner = m?.statusMentionMessage?.message
            ? (unwrapMessage(m.statusMentionMessage.message) || m.statusMentionMessage.message)
            : null;
        const candidates = [
            inner?.imageMessage?.contextInfo,
            inner?.videoMessage?.contextInfo,
            inner?.audioMessage?.contextInfo,
            inner?.extendedTextMessage?.contextInfo,
            inner?.documentMessage?.contextInfo,
            inner?.stickerMessage?.contextInfo,
            inner?.ptvMessage?.contextInfo,
            mentionInner?.imageMessage?.contextInfo,
            mentionInner?.videoMessage?.contextInfo,
            mentionInner?.audioMessage?.contextInfo,
            mentionInner?.extendedTextMessage?.contextInfo,
            inner?.contextInfo,
            m?.contextInfo,
        ];
        for (const c of candidates) {
            if (c && typeof c === 'object') return c;
        }
        return null;
    }

    function extractStatusCapabilities(raw, fallbackSender = '') {
        const posterJid = stripDeviceJid(String(raw?.key?.participant || raw?.participant || fallbackSender || ''));
        const canonPoster = posterJid ? (canonicalChat(posterJid) || posterJid) : '';
        const fromMe = Boolean(raw?.key?.fromMe || (canonPoster && isOwnCallJid(canonPoster)));
        const ctx = extractStatusContextInfo(raw);
        const elig = ctx?.featureEligibilities
            || raw?.message?.messageContextInfo?.featureEligibilities
            || null;

        const explicitCanReshare = elig?.canBeReshared === true;
        const mentionedJids = Array.isArray(ctx?.mentionedJid) ? ctx.mentionedJid : [];
        const isMentionedMe = Boolean(
            raw?.message?.statusMentionMessage
            || mentionedJids.some((mj) => {
                const clean = stripDeviceJid(String(mj || ''));
                const canon = clean ? (canonicalChat(clean) || clean) : '';
                return Boolean((clean && isOwnCallJid(clean)) || (canon && isOwnCallJid(canon)));
            })
        );

        const canReshare = !fromMe && (explicitCanReshare || isMentionedMe);
        const canReact = !fromMe && elig?.cannotBeReactedTo !== true;
        return {
            fromMe,
            posterJid: posterJid || fallbackSender || '',
            canReshare,
            reshareReason: explicitCanReshare ? 'poster_allowed' : (isMentionedMe ? 'mentioned' : ''),
            canReact,
        };
    }

    function findRawStatusMessage(id, sender = '') {
        const msgId = String(id || '');
        if (!msgId) return { raw: null, indexed: null };
        const raw = (store?.messages?.get('status@broadcast')?.get(msgId)) ||
            (chatStore.getRaw?.('status@broadcast', msgId)) ||
            null;
        let indexed = null;
        if (sender && JID_RE.test(sender)) {
            const since = Date.now() - STATUS_WINDOW_MS;
            const related = relatedStatusJids(sender, since);
            const items = chatStore.statusItems(related, since);
            indexed = items.find((i) => String(i.id) === msgId) || null;
        }
        return { raw, indexed };
    }

    function collectStatusAudienceJids() {
        const out = new Set();
        const me = resolveOwnIdentity()?.meJid;
        if (me) out.add(stripDeviceJid(me));
        const myLid = getSock()?.user?.lid;
        if (myLid) out.add(stripDeviceJid(myLid));
        const addIfContact = (rawJid) => {
            const j = stripDeviceJid(String(rawJid || ''));
            if (!j || j.endsWith('@g.us') || j.endsWith('@newsletter') || j.endsWith('@broadcast') || j.endsWith('@bot')) return;
            if (isOwnCallJid(j) || isMetaAiJid(j)) return;
            out.add(j);
        };
        try {
            for (const c of (chatStore.listChats?.(500) || [])) addIfContact(c?.jid);
        } catch (_) {}
        try {
            if (store?.messages) {
                for (const jRaw of store.messages.keys()) addIfContact(jRaw);
            }
        } catch (_) {}
        return Array.from(out).slice(0, 500);
    }

    function hydrateStatusItem(item) {
        const id = String(item?.id || '');
        const raw = (id && store?.messages?.get('status@broadcast')?.get(id)) ||
            (id && chatStore.getRaw?.('status@broadcast', id)) ||
            null;
        const caps = extractStatusCapabilities(raw, item?.sender || '');
        const meta = (id && chatStore.getMsgMeta?.('status@broadcast', id)) || {};
        const out = {
            id,
            sender: caps.posterJid || item?.sender || '',
            text: item.text || '',
            ts: item.ts,
            fromMe: caps.fromMe,
            canDelete: Boolean(caps.fromMe),
            canReshare: caps.canReshare,
            reshareReason: caps.reshareReason,
            canReact: caps.canReact,
            liked: Boolean(meta.statusLiked),
            myReaction: String(meta.statusReaction || ''),
        };
        if (raw?.message) {
            const inner = unwrapMessage(raw.message);
            const media = extractMedia(inner);
            if (media) {
                out.media = { kind: media.kind, mime: media.mime };
                out.text = media.caption || '';
            }
            const bgColor = argbToHex(
                inner?.extendedTextMessage?.backgroundArgb ??
                inner?.audioMessage?.backgroundArgb
            );
            if (bgColor) out.bgColor = bgColor;
            const textColor = argbToHex(inner?.extendedTextMessage?.textArgb);
            if (textColor) out.textColor = textColor;
            if (inner?.extendedTextMessage?.font != null) {
                out.font = Number(inner.extendedTextMessage.font) || 0;
            }
        }
        return out;
    }

    app.get('/api/updates', requireAuth, async (req, res) => {
        const since = Date.now() - STATUS_WINDOW_MS;
        // Sync hidden/muted status list from WhatsApp's `regular_high` app-state collection.
        // On first load, await briefly so hidden contacts are already filtered out on initial render.
        if (!statusMutesSyncedAt) {
            await withTimeout(syncStatusMutesFromWhatsApp(), 600).catch(() => {});
        } else {
            syncStatusMutesFromWhatsApp().catch(() => {});
        }
        const statusMap = buildActiveStatusMap(since);
        // Discover subscribed/owned/admin channels (e.g. brand-new channels with no posts yet like "Test 400").
        // On the very first load, await up to 2.5s so missing channels appear immediately; afterwards refresh in background.
        if (!subscribedChannelsSyncedAt) {
            await withTimeout(syncSubscribedChannels(), 900).catch(() => {});
        } else {
            syncSubscribedChannels().catch(() => {});
        }
        const rawChans = chatStore.channelList(100);
        const chanJids = rawChans.map((c) => c.jid);
        const anyUnfetchedStatus = chanJids.some((j) => !channelStatusSyncAt.has(j));
        if (anyUnfetchedStatus) {
            await withTimeout(syncChannelStatuses(chanJids.slice(0, 30)), 600).catch(() => {});
        } else {
            syncChannelStatuses(chanJids.slice(0, 30)).catch(() => {});
        }
        const chStatusMap = chatStore.channelStatusSummary?.(since) || new Map();

        // WhatsApp Web prefetches the feed of channels you actually have waiting, which is
        // why tapping one is instant there. Do the same in the background (never blocking
        // this response): the 20s feed throttle then makes the /api/messages call skip its
        // network round-trip entirely.
        try {
            const warm = rawChans
                .map((c) => {
                    const meta = getCachedChannelMeta(c.jid) || {};
                    const unread = chatStore.countSince([c.jid], chatStore.getRead(c.jid)) + Math.max(0, Number(meta.unreadCount) || 0);
                    return { jid: c.jid, unread, lastTs: c.lastTs || 0 };
                })
                .sort((a, b) => (b.unread - a.unread) || (b.lastTs - a.lastTs))
                .slice(0, 6);
            warm.forEach((c, idx) => {
                const t = setTimeout(() => {
                    loadChannelMeta(c.jid).catch(() => {});
                    syncChannelFeed(c.jid, { count: 35 }).catch(() => {});
                }, 300 + idx * 550);
                t.unref?.();
            });
        } catch (_) {}

        let metaRefreshesScheduled = 0;
        const channels = rawChans.map((c) => {
            const last = chatStore.pageBefore([c.jid], Number.MAX_SAFE_INTEGER, 1)[0];
            const meta = getCachedChannelMeta(c.jid);
            // Refresh stale/missing channel metadata asynchronously without ever stalling
            // /api/updates. Capped + staggered: refreshing all 40 channels at once flooded
            // the socket and made everything (including opening a channel) feel slow.
            const ttl = channelMetaTtlMs(meta);
            if ((!meta.ts || Date.now() - meta.ts >= ttl) && metaRefreshesScheduled < 12) {
                const idx = metaRefreshesScheduled++;
                const t = setTimeout(() => { loadChannelMeta(c.jid).catch(() => {}); }, 120 + idx * 180);
                t.unref?.();
            }
            const name = meta.name || channelNames.get(c.jid) || c.jid.split('@')[0];
            const chStatuses = chStatusMap.get(c.jid) || [];
            const chReadTs = chatStore.getRead('chstatus:' + c.jid) || 0;
            const chCutoff = Math.max(chReadTs, since);
            const statusUnread = chStatuses.filter((s) => (s.ts || 0) > chCutoff).length;
            const statusSegments = chStatuses.map((s) => ((s.ts || 0) > chCutoff ? 1 : 0));
            const lastStatusTs = chStatuses.length ? (chStatuses[chStatuses.length - 1].ts || 0) : 0;
            const previewText = String(last?.text || '').trim();
            const chanReadTs = chatStore.getRead(c.jid);
            const liveUnread = chatStore.countSince([c.jid], chanReadTs);
            const syncedUnread = Math.max(0, Number(meta.unreadCount) || 0);
            const manualUnread = chatStore.getFlag(c.jid, 'manual_unread');
            const totalUnread = liveUnread + syncedUnread;
            return {
                jid: c.jid,
                name,
                lastTs: c.lastTs || meta.createdTs || lastStatusTs || 0,
                preview: (previewText || (name ? `The channel "${name}" was created.` : 'Channel created')).slice(0, 120),
                unread: totalUnread > 0 ? totalUnread : (manualUnread ? 1 : 0),
                canPost: !!meta.canPost,
                role: meta.role || '',
                subscribers: meta.subscribers || 0,
                statusCount: chStatuses.length,
                statusUnread,
                statusSegments,
                lastStatusTs,
            };
        });

        // Include active 24h Channel Statuses right alongside normal contact statuses in the Status strip
        // (sorted identically: My status -> unviewed newest-first -> viewed newest-first).
        // Separate muted/hidden contacts into `hiddenStatuses` matching WhatsApp Web & Android.
        const sortStatuses = (a, b) => {
            if (a.fromMe !== b.fromMe) return a.fromMe ? -1 : 1;
            const aUnread = (a.unread || 0) > 0 ? 1 : 0;
            const bUnread = (b.unread || 0) > 0 ? 1 : 0;
            if (aUnread !== bUnread) return bUnread - aUnread;
            return (b.lastTs || 0) - (a.lastTs || 0);
        };
        const allStatuses = [
            ...Array.from(statusMap.values()).map((p) => {
                const fromMe = Boolean(p.fromMe) || isOwnCallJid(p.sender);
                const hidden = !fromMe && Boolean(p.hidden);
                return {
                    sender: p.sender,
                    name: fromMe ? 'My status' : statusNameFor(p.sender, p.pushName),
                    count: p.count,
                    lastTs: p.lastTs,
                    unread: fromMe ? 0 : p.unread,
                    segments: fromMe ? (p.segments || []).map(() => 1) : (p.segments || []),
                    fromMe,
                    hidden,
                };
            }),
            ...channels
                .filter((ch) => (ch.statusCount || 0) > 0)
                .map((ch) => ({
                    sender: ch.jid,
                    name: ch.name,
                    count: ch.statusCount,
                    lastTs: ch.lastStatusTs,
                    unread: ch.statusUnread,
                    segments: ch.statusSegments || [],
                    fromMe: false,
                    isChannelStatus: true,
                    hidden: isStatusHiddenFor([ch.jid]),
                })),
        ];
        const statuses = allStatuses.filter((s) => !s.hidden).sort(sortStatuses);
        const hiddenStatuses = allStatuses.filter((s) => s.hidden).sort(sortStatuses);
        const me = getOwnStatusIdentity();
        const ownItems = dedupStatusItems(chatStore.ownStatuses(since) || []);
        const myStatus = ownItems.length > 0 ? {
            sender: me.jid || 'me',
            name: 'My status',
            count: ownItems.length,
            lastTs: ownItems[ownItems.length - 1].ts || 0,
            unread: 0,
            segments: ownItems.map(() => 1),
            fromMe: true,
        } : null;
        res.json({ ok: true, me, myStatus, statuses, hiddenStatuses, channels });
    });

    function hydrateChannelStatusItem(item) {
        const id = String(item?.id || '');
        const raw = (id && store?.messages?.get('channel_status@broadcast')?.get(id)) ||
            (id && chatStore.getRaw?.('channel_status@broadcast', id)) ||
            null;
        const meta = (id && chatStore.getMsgMeta?.('channel_status@broadcast', id)) || {};
        const chJid = item?.sender || raw?.key?.participant || '';
        const chMeta = chJid ? getCachedChannelMeta(chJid) : null;
        const out = {
            id,
            sender: chJid,
            text: item.text || '',
            ts: item.ts,
            fromMe: false,
            isChannelStatus: true,
            canDelete: Boolean(chMeta?.canPost),
            mediaJid: 'channel_status@broadcast',
            serverId: raw?.key?.server_id ? String(raw.key.server_id) : '',
            canReshare: false,
            reshareReason: '',
            canReact: true,
            liked: Boolean(meta.statusLiked),
            myReaction: String(meta.statusReaction || ''),
        };
        if (raw?.message) {
            const inner = unwrapMessage(raw.message);
            const media = extractMedia(inner);
            if (media) {
                out.media = { kind: media.kind, mime: media.mime };
                out.text = media.caption || '';
            }
            const bgColor = argbToHex(
                inner?.extendedTextMessage?.backgroundArgb ??
                inner?.audioMessage?.backgroundArgb
            );
            if (bgColor) out.bgColor = bgColor;
            const textColor = argbToHex(inner?.extendedTextMessage?.textArgb);
            if (textColor) out.textColor = textColor;
            if (inner?.extendedTextMessage?.font != null) {
                out.font = Number(inner.extendedTextMessage.font) || 0;
            }
            const isQuestion = Boolean(
                inner?.extendedTextMessage?.contextInfo?.isQuestion ||
                inner?.imageMessage?.contextInfo?.isQuestion ||
                inner?.videoMessage?.contextInfo?.isQuestion
            );
            if (isQuestion) out.isQuestion = true;
        }
        return out;
    }

    app.get('/api/updates/status', requireAuth, async (req, res) => {
        const sender = String(req.query.sender || '');
        const since = Date.now() - STATUS_WINDOW_MS;
        if (sender === 'me' || (JID_RE.test(sender) && isOwnCallJid(sender))) {
            const me = getOwnStatusIdentity();
            const ownRaw = dedupStatusItems(chatStore.ownStatuses(since) || []);
            return res.json({
                ok: true,
                sender: me.jid || 'me',
                name: 'My status',
                fromMe: true,
                firstUnreadIndex: 0,
                hidden: false,
                items: ownRaw.map((it) => hydrateStatusItem({ ...it, sender: me.jid || 'me' })),
            });
        }
        if (!JID_RE.test(sender)) return res.status(400).json({ ok: false, error: 'invalid sender' });
        if (sender.endsWith('@newsletter')) {
            let rawItems = chatStore.channelStatusItems?.(sender, since) || [];
            if (!rawItems.length) {
                await fetchOneChannelStatus(sender, { force: true }).catch(() => {});
                rawItems = chatStore.channelStatusItems?.(sender, since) || [];
            }
            const readTs = chatStore.getRead('chstatus:' + sender) || 0;
            const firstUnread = rawItems.findIndex((i) => (i.ts || 0) > Math.max(readTs, since));
            const meta = getCachedChannelMeta(sender);
            return res.json({
                ok: true,
                sender,
                isChannelStatus: true,
                name: meta.name || channelNames.get(sender) || sender.split('@')[0],
                subscribers: Number(meta.subscribers) || 0,
                firstUnreadIndex: firstUnread >= 0 ? firstUnread : 0,
                hidden: isStatusHiddenFor([sender]),
                notifyEnabled: isStatusNotifyFor([sender]),
                items: rawItems.map(hydrateChannelStatusItem),
            });
        }
        const related = relatedStatusJids(sender, since);
        const canon = canonicalChat(sender) || sender;
        const rawItems = dedupStatusItems(chatStore.statusItems(related, since));
        const readTs = maxStatusReadTs(related);
        const cutoff = Math.max(readTs, since);
        const metasById = chatStore.getMsgMetas?.('status@broadcast', rawItems.map((i) => String(i.id))) || new Map();
        const firstUnread = rawItems.findIndex((i) => !isStatusItemViewed(i, metasById, cutoff));
        res.json({
            ok: true,
            sender: canon,
            name: statusNameFor(canon, rawItems[rawItems.length - 1]?.pushName),
            phone: prettyPhoneFor(canon),
            username: usernameFor(canon),
            firstUnreadIndex: firstUnread >= 0 ? firstUnread : 0,
            hidden: !isOwnCallJid(canon) && isStatusHiddenFor(related),
            notifyEnabled: !isOwnCallJid(canon) && isStatusNotifyFor(related),
            items: rawItems.map(hydrateStatusItem),
        });
    });

    app.post('/api/updates/mute', requireAuth, jsonParser, async (req, res) => {
        try {
            const { sender, muted } = req.body || {};
            if (typeof sender !== 'string' || !JID_RE.test(sender)) {
                return res.status(400).json({ ok: false, error: 'invalid sender' });
            }
            const canon = canonicalChat(sender) || stripDeviceJid(sender);
            if (!canon || isOwnCallJid(canon)) {
                return res.status(400).json({ ok: false, error: 'cannot hide your own status updates' });
            }
            const nextMuted = Boolean(muted);
            const nowTs = Date.now();
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });

            // Send WhatsApp Web's official `userStatusMute` app-state patch (`regular_high`, apiVersion 7).
            // When unhiding, also clear any alternate LID/PN address that previously held a mute record.
            if (typeof sock.appPatch === 'function') {
                const aliases = statusMuteAliasesFor([canon, sender]);
                const existingMutedRows = (chatStore.getStatusMuteRows?.(aliases) || []).filter((r) => r.muted);
                const targets = nextMuted
                    ? [canon]
                    : Array.from(new Set([canon, ...existingMutedRows.map((r) => r.jid)].filter(Boolean)));
                for (const targetJid of targets) {
                    await withTimeout(sock.appPatch({
                        syncAction: {
                            userStatusMuteAction: { muted: nextMuted },
                            timestamp: nowTs,
                        },
                        index: ['userStatusMute', targetJid],
                        type: 'regular_high',
                        apiVersion: 7,
                        operation: waProto.SyncdMutation.SyncdOperation.SET,
                    }), 12000);
                }
            }

            handleUserStatusMute({ jid: canon, muted: nextMuted, timestamp: nowTs, emit: true });
            if (sender !== canon) {
                handleUserStatusMute({ jid: sender, muted: nextMuted, timestamp: nowTs, emit: false });
            }
            res.json({ ok: true, sender: canon, muted: nextMuted });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    app.post('/api/updates/notify', requireAuth, jsonParser, async (req, res) => {
        try {
            const { sender, enabled } = req.body || {};
            if (typeof sender !== 'string' || !JID_RE.test(sender)) {
                return res.status(400).json({ ok: false, error: 'invalid sender' });
            }
            const canon = canonicalChat(sender) || stripDeviceJid(sender);
            if (!canon || isOwnCallJid(canon)) {
                return res.status(400).json({ ok: false, error: 'cannot toggle notifications for your own status' });
            }
            const nextEnabled = Boolean(enabled);
            const nowTs = Date.now();
            const aliases = statusMuteAliasesFor([canon, sender]);
            for (const alias of aliases) {
                chatStore.setStatusNotify?.(alias, nextEnabled, nowTs);
            }
            emitEvent('updates', { statusNotifyChanged: true, sender: canon, enabled: nextEnabled });
            res.json({ ok: true, sender: canon, enabled: nextEnabled });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    app.post('/api/updates/viewed', requireAuth, jsonParser, async (req, res) => {
        const { sender, id: viewedId } = req.body || {};
        if (typeof sender !== 'string' || !JID_RE.test(sender)) {
            return res.status(400).json({ ok: false, error: 'invalid sender' });
        }
        const since = Date.now() - STATUS_WINDOW_MS;
        if (sender.endsWith('@newsletter')) {
            const items = chatStore.channelStatusItems?.(sender, since) || [];
            const idx = viewedId ? items.findIndex((i) => i.id === viewedId) : -1;
            const targetItems = idx >= 0 ? items.slice(0, idx + 1) : items;
            const isLast = !viewedId || idx < 0 || idx >= items.length - 1;
            const prevRead = chatStore.getRead('chstatus:' + sender) || 0;
            const nextRead = isLast ? Date.now() : Math.max(prevRead, Number(items[idx]?.ts || 0));
            chatStore.setRead('chstatus:' + sender, nextRead);
            let receiptRes = { viewSent: false, readSelfSent: false };
            try {
                const sock = getSock();
                if (sock && isSockOnline() && targetItems.length) {
                    receiptRes = await sendChannelStatusViewReceipts(sock, sender, targetItems);
                }
            } catch (_) {}
            emitEvent('updates', { sender, channelStatusViewed: true });
            return res.json({
                ok: true,
                viewed: targetItems.length,
                viewSent: Boolean(receiptRes.viewSent),
                readSelfSent: Boolean(receiptRes.readSelfSent),
            });
        }
        const related = relatedStatusJids(sender, since);
        const canon = canonicalChat(sender) || sender;
        const readBefore = maxStatusReadTs(related);
        const allItems = dedupStatusItems(chatStore.statusItems(related, since));
        const nowTs = Date.now();
        let targetItems = [];
        if (typeof viewedId === 'string' && viewedId) {
            const idx = allItems.findIndex((i) => String(i.id) === viewedId);
            if (idx >= 0) {
                chatStore.setMsgMeta('status@broadcast', String(viewedId), { statusViewed: true });
                targetItems = [allItems[idx]];
                // Only advance the whole-poster read cutoff when all items have been viewed.
                const metasById = chatStore.getMsgMetas?.('status@broadcast', allItems.map((i) => String(i.id))) || new Map();
                const cutoff = Math.max(readBefore, since);
                const anyRemaining = allItems.some((it) => !isStatusItemViewed(it, metasById, cutoff));
                if (!anyRemaining) {
                    for (const j of related) chatStore.setRead('status:' + j, nowTs);
                }
            } else {
                chatStore.setMsgMeta('status@broadcast', String(viewedId), { statusViewed: true });
            }
        } else {
            targetItems = allItems.filter((i) => (i.ts || 0) > Math.max(readBefore, since));
            for (const it of allItems) {
                chatStore.setMsgMeta('status@broadcast', String(it.id), { statusViewed: true });
            }
            for (const j of related) {
                chatStore.setRead('status:' + j, nowTs);
            }
        }
        try {
            const sock = getSock();
            if (sock && targetItems.length && typeof sock.readMessages === 'function') {
                // WhatsApp shows the poster that they were viewed, as WhatsApp Web does.
                await sock.readMessages(targetItems.slice(-50).map((i) => ({
                    remoteJid: 'status@broadcast', id: i.id, participant: i.sender || sender, fromMe: false,
                })));
            }
        } catch (_) {}
        storeVersion++;
        emitEvent('updates', { sender: canon });
        emitEvent('chats', { statusViewed: canon });
        res.json({ ok: true, viewed: targetItems.length });
    });

    app.post('/api/updates/reply', requireAuth, jsonParser, async (req, res) => {
        const { sender, id, text } = req.body || {};
        if (typeof sender !== 'string' || !JID_RE.test(sender)) {
            return res.status(400).json({ ok: false, error: 'invalid sender' });
        }
        if (typeof id !== 'string' || !MSG_ID_RE.test(id)) {
            return res.status(400).json({ ok: false, error: 'invalid status id' });
        }
        const cleanText = typeof text === 'string' ? text.trim() : '';
        if (!cleanText || cleanText.length > 4096) {
            return res.status(400).json({ ok: false, error: 'reply text required' });
        }
        const sock = getSock();
        if (!sock || !isSockOnline()) {
            return res.status(503).json({ ok: false, error: 'WhatsApp is offline' });
        }
        const { raw, indexed } = findRawStatusMessage(id, sender);
        const participant = stripDeviceJid(String(raw?.key?.participant || raw?.participant || indexed?.sender || sender));
        const peerJid = canonicalChat(participant || sender) || participant || sender;
        if (isOwnCallJid(peerJid)) {
            return res.status(400).json({ ok: false, error: 'cannot reply to own status' });
        }
        const quoted = raw?.message
            ? {
                ...raw,
                key: {
                    remoteJid: 'status@broadcast',
                    id,
                    fromMe: false,
                    participant: raw.key?.participant || participant,
                },
            }
            : {
                key: {
                    remoteJid: 'status@broadcast',
                    id,
                    fromMe: false,
                    participant,
                },
                message: { conversation: String(indexed?.text || '') },
            };
        try {
            const sent = await sock.sendMessage(peerJid, { text: cleanText }, { quoted });
            if (sent?.key) {
                store?.storeMessage?.(peerJid, sent);
                logMessage(sent);
            }
            emitEvent('message', { jid: peerJid });
            emitEvent('chats', { jid: peerJid });
            res.json({ ok: true, id: sent?.key?.id || '', jid: peerJid });
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'Failed to reply to status' });
        }
    });

    app.post('/api/updates/react', requireAuth, jsonParser, async (req, res) => {
        const { sender, id, emoji, like } = req.body || {};
        if (typeof sender !== 'string' || !JID_RE.test(sender)) {
            return res.status(400).json({ ok: false, error: 'invalid sender' });
        }
        if (typeof id !== 'string' || !MSG_ID_RE.test(id)) {
            return res.status(400).json({ ok: false, error: 'invalid status id' });
        }
        const sock = getSock();
        if (!sock || !isSockOnline()) {
            return res.status(503).json({ ok: false, error: 'WhatsApp is offline' });
        }
        if (sender.endsWith('@newsletter')) {
            const { serverId } = await resolveChannelStatusIds(sender, id, { refresh: true });
            if (!serverId) {
                return res.status(400).json({ ok: false, error: 'Channel status server ID unavailable' });
            }
            const isLikeAction = typeof like === 'boolean';
            // WhatsApp's channel-status endpoint ONLY accepts STATUS_LIKE_EMOJI ("💚")
            // and returns <ack class="status" error="405"/> for any other emoji.
            const nextLiked = isLikeAction ? Boolean(like) : Boolean(String(emoji || '').trim());
            const nextReaction = nextLiked ? '💚' : '';
            try {
                await sendChannelStatusReaction(sock, sender, serverId, nextLiked);
                chatStore.setMsgMeta('channel_status@broadcast', id, {
                    statusLiked: nextLiked,
                    statusReaction: nextReaction,
                });
                emitEvent('updates', { sender, channelStatusReacted: id });
                return res.json({ ok: true, id, liked: nextLiked, myReaction: nextReaction });
            } catch (err) {
                const code = Number(err?.statusCode) || 500;
                return res.status(code >= 400 && code < 600 ? code : 500).json({
                    ok: false,
                    error: err?.message || 'Failed to react to channel status',
                });
            }
        }
        const { raw, indexed } = findRawStatusMessage(id, sender);
        const caps = extractStatusCapabilities(raw, indexed?.sender || sender);
        if (caps.fromMe) {
            return res.status(400).json({ ok: false, error: 'cannot react to own status' });
        }
        if (!caps.canReact) {
            return res.status(403).json({ ok: false, error: 'Reactions are disabled for this status' });
        }
        const participant = stripDeviceJid(String(raw?.key?.participant || raw?.participant || indexed?.sender || sender));
        const isLikeAction = typeof like === 'boolean';
        const reactionText = isLikeAction
            ? (like ? '💚' : '')
            : String(emoji || '').trim().slice(0, 16);
        const me = resolveOwnIdentity()?.meJid;
        const statusJidList = Array.from(new Set([participant, me ? stripDeviceJid(me) : ''].filter(Boolean)));
        try {
            const sent = await sock.sendMessage(
                'status@broadcast',
                {
                    react: {
                        text: reactionText,
                        key: {
                            remoteJid: 'status@broadcast',
                            id,
                            fromMe: false,
                            participant,
                        },
                    },
                },
                { statusJidList }
            );
            const prevMeta = chatStore.getMsgMeta('status@broadcast', id) || {};
            const nextLiked = isLikeAction
                ? Boolean(like)
                : (reactionText === '💚' || reactionText === '❤️' ? true : Boolean(prevMeta.statusLiked));
            const nextReaction = isLikeAction
                ? (like ? '💚' : (prevMeta.statusReaction === '💚' || prevMeta.statusReaction === '❤️' ? '' : String(prevMeta.statusReaction || '')))
                : reactionText;
            chatStore.setMsgMeta('status@broadcast', id, {
                statusLiked: nextLiked,
                statusReaction: nextReaction,
            });
            emitEvent('updates', { sender: canonicalChat(sender) || sender, statusReacted: id });
            res.json({
                ok: true,
                id,
                liked: nextLiked,
                myReaction: nextReaction,
                sentId: sent?.key?.id || '',
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'Failed to react to status' });
        }
    });

    app.post('/api/updates/reshare', requireAuth, jsonParser, async (req, res) => {
        const { sender, id, caption } = req.body || {};
        if (typeof sender !== 'string' || !JID_RE.test(sender)) {
            return res.status(400).json({ ok: false, error: 'invalid sender' });
        }
        if (typeof id !== 'string' || !MSG_ID_RE.test(id)) {
            return res.status(400).json({ ok: false, error: 'invalid status id' });
        }
        const sock = getSock();
        if (!sock || !isSockOnline()) {
            return res.status(503).json({ ok: false, error: 'WhatsApp is offline' });
        }
        const { raw, indexed } = findRawStatusMessage(id, sender);
        if (!raw?.message && !indexed) {
            return res.status(404).json({ ok: false, error: 'Status not found' });
        }
        const caps = extractStatusCapabilities(raw, indexed?.sender || sender);
        if (!caps.canReshare) {
            return res.status(403).json({
                ok: false,
                error: 'Resharing is not enabled by the poster for this status',
            });
        }
        const statusJidList = collectStatusAudienceJids();
        const isMention = caps.reshareReason === 'mentioned';
        const contextInfo = {
            isForwarded: true,
            statusAttributionType: isMention ? 1 : 2, // RESHARED_FROM_MENTION : RESHARED_FROM_POST
            statusAttributions: [
                {
                    type: 1, // StatusAttribution.Type.RESHARE
                    statusReshare: {
                        source: isMention ? 2 : 1, // MENTION_RESHARE : INTERNAL_RESHARE
                    },
                },
            ],
        };
        const inner = raw?.message ? unwrapMessage(raw.message) : null;
        const media = inner ? extractMedia(inner) : null;
        const userCaption = typeof caption === 'string' ? caption.trim().slice(0, 1024) : '';
        try {
            let sent = null;
            if (media && (media.kind === 'image' || media.kind === 'video' || media.kind === 'audio')) {
                const resolved = await resolveMedia('status@broadcast', id);
                if (resolved.error || !resolved.buf) {
                    return res.status(resolved.error || 502).json({
                        ok: false,
                        error: resolved.message || 'Could not download status media to reshare',
                    });
                }
                const payload = {
                    [media.kind]: resolved.buf,
                    mimetype: resolved.mime || media.mime,
                    contextInfo,
                };
                if (media.kind !== 'audio') {
                    const capText = userCaption || media.caption || '';
                    if (capText) payload.caption = capText;
                } else {
                    payload.ptt = Boolean(inner?.audioMessage?.ptt);
                }
                sent = await sock.sendMessage('status@broadcast', payload, { statusJidList });
            } else {
                const origText = (
                    inner?.extendedTextMessage?.text ||
                    inner?.conversation ||
                    indexed?.text ||
                    ''
                ).trim();
                const finalText = userCaption || origText;
                if (!finalText) {
                    return res.status(400).json({ ok: false, error: 'Status has no reshareable content' });
                }
                const bgHex = argbToHex(inner?.extendedTextMessage?.backgroundArgb) || '#005c4b';
                const font = Number(inner?.extendedTextMessage?.font) || 0;
                sent = await sock.sendMessage(
                    'status@broadcast',
                    { text: finalText, contextInfo },
                    { backgroundColor: bgHex, font, statusJidList }
                );
            }
            if (sent?.key) {
                store?.storeMessage?.('status@broadcast', sent);
                logMessage(sent);
            }
            emitEvent('updates', { reshared: sent?.key?.id || id });
            res.json({
                ok: true,
                id: sent?.key?.id || '',
                audienceCount: statusJidList.length,
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || 'Failed to reshare status' });
        }
    });

    function getMsgStatusAny(canon, msgId, fallbackRaw) {
        let best = null;
        if (msgId) {
            const id = String(msgId);
            const related = getJidMap().related(canon);
            for (const rj of related) {
                const st = chatStore.getMsgMeta(rj, id)?.status;
                best = pickBestStatus(best, st);
            }
            const crossSt = chatStore.getBestStatusByMsgId?.(id);
            best = pickBestStatus(best, crossSt);
            for (const rj of related) {
                const m = store?.messages?.get(rj)?.get(id);
                if (m) best = pickBestStatus(best, extractMessageStatus(m));
            }
            for (const rj of related) {
                const raw = chatStore.getRaw(rj, id);
                if (raw) best = pickBestStatus(best, extractMessageStatus(raw));
            }
        }
        if (fallbackRaw && typeof fallbackRaw === 'object') {
            best = pickBestStatus(best, extractMessageStatus(fallbackRaw));
        } else {
            best = pickBestStatus(best, normalizeStatus(fallbackRaw));
        }
        return best;
    }

    const REACTION_MEDIA_PHRASES = [
        { re: /^🩹\s*Sticker(?:\s+pack)?(?::\s*(.*))?$/iu, noun: 'a sticker' },
        { re: /^(?:🖼️|📷)\s*Photo(?::\s*(.*))?$/iu, noun: 'a photo' },
        { re: /^(?:🎬|🎥)\s*Video(?:\s+note)?(?::\s*(.*))?$/iu, noun: 'a video' },
        { re: /^🎤\s*Voice\s+(?:message|note)(?::\s*(.*))?$/iu, noun: 'a voice message' },
        { re: /^🎵\s*Audio(?::\s*(.*))?$/iu, noun: 'an audio' },
        { re: /^(?:📄|📎)\s*Document(?::\s*(.*))?$/iu, noun: 'a document' },
        { re: /^📍\s*(?:Live\s+)?[Ll]ocation(?::\s*(.*))?$/u, noun: 'a location' },
        { re: /^👤\s*Contacts?(?::\s*(.*))?$/iu, noun: 'a contact' },
        { re: /^📊\s*Poll(?::\s*(.*))?$/iu, noun: 'a poll' },
        { re: /^📅\s*Event(?::\s*(.*))?$/iu, noun: 'an event' },
        { re: /^①\s*(?:Photo|Video|Voice message|View once)(?::\s*(.*))?$/iu, noun: 'a message' },
    ];

    function formatReactionTarget(rawTarget) {
        const clean = String(rawTarget || '').replace(/\s+/g, ' ').trim();
        if (!clean) return 'a message';
        for (const rule of REACTION_MEDIA_PHRASES) {
            const m = clean.match(rule.re);
            if (m) {
                const caption = String(m[1] || '').trim();
                return caption ? `"${caption.slice(0, 72)}"` : rule.noun;
            }
        }
        return `"${clean.slice(0, 72)}"`;
    }

    function formatReactionPreview(rx, isGroup = false) {
        if (!rx?.emoji) return '';
        const target = formatReactionTarget(rx.targetText);
        if (rx.fromMe) {
            return `You reacted ${rx.emoji} to ${target}`;
        }
        if (!isGroup) {
            return `Reacted ${rx.emoji} to ${target}`;
        }
        const who = cleanDisplayName(rx.senderName) ||
            (rx.sender ? (chatDisplayName(rx.sender, null) || String(rx.sender).split('@')[0].split(':')[0]) : 'Someone');
        return `${who} reacted ${rx.emoji} to ${target}`;
    }

    // Tiny micro-cache: /api/chats walks every in-memory message and runs one COUNT
    // per chat, and the client re-fetches it on every live event. Bursts of activity
    // (a group blast, several edits, a sync replay) used to trigger that full scan
    // dozens of times per second — which is what made the UI feel laggy.
    const chatsCache = { key: '', version: -1, at: 0, body: null };
    const CHATS_CACHE_MS = 900;

    app.get('/api/chats', requireAuth, (req, res) => {
        const cacheKey = String(req.query.limit || '');
        const now = Date.now();
        const cacheAge = now - chatsCache.at;
        // Serve instantly ONLY when storeVersion is identical — never serve stale pre-message
        // snapshots after a new message/receipt bumped storeVersion!
        if (
            chatsCache.body &&
            chatsCache.key === cacheKey &&
            cacheAge < CHATS_CACHE_MS &&
            chatsCache.version === storeVersion
        ) {
            return res.json(chatsCache.body);
        }
        ensureCallsRepaired();
        // Reconcile WhatsApp blocklist in the background when any chat is flagged blocked
        // so unblocks performed on the primary phone never stay stale.
        try {
            if ((chatStore.listFlagged?.('blocked') || []).length > 0) {
                refreshBlocklist(getSock(), { minIntervalMs: 30000 }).catch(() => {});
            }
        } catch (_) {}
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
        const byJid = store?.messages;
        const merged = new Map(); // canonical jid → one chat entry
        const seenIdsByCanon = new Map(); // canonical jid → Set<msgId> (dedup alias-indexed store buckets)
        if (byJid) {
            for (const [jid, msgs] of byJid) {
                if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast') || isIsolatedBotJid(jid) || !msgs || msgs.size === 0) continue;
                const canon = canonicalChat(jid);
                const isGroup = jid.endsWith('@g.us');
                const lastRead = getMaxReadTs(canon);
                let seenIds = seenIdsByCanon.get(canon);
                if (!seenIds) {
                    seenIds = new Set();
                    seenIdsByCanon.set(canon, seenIds);
                }
                let last = null, unread = 0, count = 0;
                let lastIn = null;
                for (const m of msgs.values()) {
                    if (!m?.key || m.message?.reactionMessage) continue; // reactions aren't previews
                    if (isSilentRow(m)) continue; // protocol rows are not shown
                    if (!m.message && m.messageStubType != null && !messageText(m, { resolveName: resolveStubActorName })) continue;
                    const idKey = m.key.id ? String(m.key.id) : null;
                    last = m; // insertion order → last non-reaction is newest
                    if (!m.key.fromMe) lastIn = m;
                    if (idKey && seenIds.has(idKey)) continue;
                    if (idKey) seenIds.add(idKey);
                    count++;
                    if (!m.key.fromMe && msgTs(m) > lastRead) unread++;
                }
                if (!last) continue;
                const name = chatDisplayName(jid, lastIn) || canon.split('@')[0];
                const lastTs = msgTs(last) || null;
                const lastMsgId = last.key?.id ? String(last.key.id) : '';
                const lastIsStub = !last.message && last.messageStubType != null;
                const lastFromMe = lastIsStub ? false : !!last.key?.fromMe;
                const lastMediaKind = lastIsStub ? null : mediaKindOf(last);
                const lastMeta = lastMsgId ? chatStore.getMsgMeta(canon, lastMsgId) : null;
                const previewRaw = lastMeta?.editText != null
                    ? String(lastMeta.editText)
                    : (lastIsStub
                        ? String(messageText(last, { resolveName: resolveStubActorName }) || '')
                        : String(slimMessage(last, null, null, { resolveName: resolveStubActorName }).text || ''));
                // A revoked message is previewed as deleted — never leak its original text.
                const preview = (lastMeta?.deleted ? 'This message was deleted' : previewRaw).slice(0, 120);
                const lastStatus = lastFromMe ? getMsgStatusAny(canon, lastMsgId, last) : null;
                const lastSender = (isGroup && !lastFromMe && !lastIsStub && !isSystemNoticeText(preview))
                    ? (formatGroupPreviewSender(last.key?.participant || last.key?.participantAlt || last.participant, last.pushName) || null)
                    : null;
                const dbUnread = chatStore.countSince(getJidMap().related(canon), lastRead);
                const memOrDbUnread = Math.max(unread, dbUnread);
                const existing = merged.get(canon);
                if (!existing) {
                    merged.set(canon, {
                        jid: canon,
                        isGroup,
                        name,
                        number: canon.split('@')[0],
                        preview,
                        lastTs,
                        lastMsgId,
                        lastFromMe,
                        lastStatus,
                        lastMediaKind,
                        lastSender,
                        unreadMentions: 0,
                        count,
                        unread: memOrDbUnread,
                        muted: false,
                    });
                    continue;
                }
                // Same person under two addresses (LID ↔ PN) — merge the buckets.
                if ((existing.lastTs || 0) < (lastTs || 0)) {
                    existing.preview = preview;
                    existing.lastTs = lastTs;
                    existing.lastMsgId = lastMsgId;
                    existing.lastFromMe = lastFromMe;
                    existing.lastStatus = lastStatus;
                    existing.lastMediaKind = lastMediaKind;
                    existing.lastSender = lastSender;
                }
                existing.count += count;
                existing.unread = Math.max(existing.unread + unread, dbUnread);
                // Prefer a real name over a bare number.
                if (existing.name === existing.number && name !== existing.number) existing.name = name;
            }
        }
        // Chats that only exist in the SQLite message index (memory is empty after a restart).
        for (const row of chatStore.latestPerChat(500)) {
            const canon = canonicalChat(row.chatJid);
            if (!canon || canon === 'status@broadcast' || canon.endsWith('@newsletter') || canon.endsWith('@broadcast') || isIsolatedBotJid(canon) || merged.has(canon)) continue;
            const isGroup = canon.endsWith('@g.us');
            const lastRead = getMaxReadTs(canon);
            const jids = getJidMap().related(canon);
            const name = chatDisplayName(canon, { pushName: chatStore.lastIncomingName(jids) }) || canon.split('@')[0];
            const lastFromMe = !!row.fromMe;
            const lastStatus = lastFromMe ? getMsgStatusAny(canon, row.id, null) : null;
            const rowPreview = String(row.text || '').slice(0, 120);
            const rowMeta = row.id ? chatStore.getMsgMeta(canon, row.id) : null;
            const rowIsSystem = Boolean(rowMeta?.system || isSystemNoticeText(rowPreview));
            const lastSender = (isGroup && !lastFromMe && !rowIsSystem)
                ? (formatGroupPreviewSender(row.sender, row.pushName) || null)
                : null;
            merged.set(canon, {
                jid: canon,
                isGroup,
                name,
                number: canon.split('@')[0],
                preview: rowMeta?.deleted ? 'This message was deleted' : rowPreview,
                lastTs: row.ts || null,
                lastMsgId: row.id || '',
                lastFromMe,
                lastStatus,
                lastMediaKind: null,
                lastSender,
                unreadMentions: 0,
                count: 1,
                unread: row.fromMe ? 0 : chatStore.countSince(jids, lastRead),
                muted: false,
            });
        }
        // Synced chat directory (history sync, groups, app-state archived/pinned/muted/unread chats).
        const syncedUnreadByCanon = new Map();
        const lastReactionByCanon = new Map();
        const nowMs = Date.now();
        if (typeof chatStore.listChats === 'function') {
            for (const row of chatStore.listChats(500)) {
                const canon = canonicalChat(row.chatJid);
                if (!canon || canon === 'status@broadcast' || canon.endsWith('@newsletter') || canon.endsWith('@broadcast') || isIsolatedBotJid(canon)) continue;
                const isGroup = row.isGroup || canon.endsWith('@g.us');
                if (isGroup && row.name && !groupNames.has(canon)) groupNames.set(canon, row.name);
                const resolvedName = chatDisplayName(canon, null) || cleanDisplayName(row.name) || canon.split('@')[0];
                const isMuted = row.muteEnd > nowMs;
                if (row.unreadCount > 0) {
                    syncedUnreadByCanon.set(canon, Math.max(syncedUnreadByCanon.get(canon) || 0, row.unreadCount));
                }
                if (row.lastReaction?.emoji) {
                    const prevRx = lastReactionByCanon.get(canon);
                    if (!prevRx || (row.lastReaction.ts || 0) >= (prevRx.ts || 0)) {
                        lastReactionByCanon.set(canon, row.lastReaction);
                    }
                }
                const rowStatus = row.lastFromMe ? getMsgStatusAny(canon, row.lastMsgId, null) : null;
                const existing = merged.get(canon);
                if (!existing) {
                    merged.set(canon, {
                        jid: canon,
                        isGroup,
                        name: resolvedName,
                        number: canon.split('@')[0],
                        preview: String(row.preview || '').slice(0, 120),
                        lastTs: row.lastTs || null,
                        lastMsgId: row.lastMsgId || '',
                        lastFromMe: !!row.lastFromMe,
                        lastStatus: rowStatus,
                        lastMediaKind: row.lastMedia || null,
                        lastSender: (isGroup && !row.lastFromMe && !isSystemNoticeText(row.preview)) ? (row.lastSender || null) : null,
                        unreadMentions: row.unreadMentions || 0,
                        count: 0,
                        unread: 0,
                        muted: isMuted,
                    });
                    continue;
                }
                if (existing.name === existing.number && resolvedName !== existing.number) {
                    existing.name = resolvedName;
                }
                if (!existing.preview && row.preview) {
                    existing.preview = String(row.preview).slice(0, 120);
                }
                if (!existing.lastMediaKind && row.lastMedia && (!row.lastMsgId || row.lastMsgId === existing.lastMsgId)) {
                    existing.lastMediaKind = row.lastMedia;
                }
                if (isGroup && !existing.lastFromMe && !existing.lastSender && row.lastSender && (!row.lastMsgId || row.lastMsgId === existing.lastMsgId)) {
                    existing.lastSender = row.lastSender;
                }
                if ((existing.lastTs || 0) < (row.lastTs || 0)) {
                    const prevExistingTs = existing.lastTs || 0;
                    existing.lastTs = row.lastTs;
                    if (row.preview) {
                        // Guard against stale chat-directory preview (e.g. a preview-less chats.update
                        // bumped row.lastTs while leaving an older message's preview in webchat_chats).
                        let staleRowPreview = false;
                        if (prevExistingTs > 0 && row.lastMsgId && existing.lastMsgId && row.lastMsgId !== existing.lastMsgId) {
                            for (const rj of getJidMap().related(canon)) {
                                const idxRow = chatStore.getIndexed?.(rj, row.lastMsgId);
                                if (idxRow && idxRow.ts && idxRow.ts < prevExistingTs) {
                                    staleRowPreview = true;
                                    break;
                                }
                            }
                        }
                        if (!staleRowPreview) {
                            existing.preview = String(row.preview).slice(0, 120);
                            existing.lastFromMe = !!row.lastFromMe;
                            existing.lastMsgId = row.lastMsgId || existing.lastMsgId;
                            existing.lastStatus = rowStatus;
                            existing.lastMediaKind = row.lastMedia || null;
                            existing.lastSender = (isGroup && !row.lastFromMe && !isSystemNoticeText(row.preview)) ? (row.lastSender || null) : null;
                        }
                    }
                }
                if (row.unreadMentions > existing.unreadMentions) {
                    existing.unreadMentions = row.unreadMentions;
                }
                if (isMuted) existing.muted = true;
            }
        }
        const activeStatusMap = buildActiveStatusMap(Date.now() - STATUS_WINDOW_MS);
        const chats = Array.from(merged.values()).map((c) => {
            const manual = getJidMap().related(c.jid).some((j) => chatStore.getFlag(j, 'manual_unread'));
            const syncedUnread = syncedUnreadByCanon.get(c.jid) || 0;
            const totalUnread = (c.unread || 0) + syncedUnread;
            const rx = lastReactionByCanon.get(c.jid);
            let preview = c.preview || '';
            let lastTs = c.lastTs || null;
            let lastFromMe = !!c.lastFromMe;
            let lastStatus = lastFromMe ? (c.lastStatus ?? getMsgStatusAny(c.jid, c.lastMsgId, null)) : null;
            if (lastFromMe && ownChatLabel(c.jid) && (lastStatus == null || (lastStatus >= 1 && lastStatus < STATUS.READ))) {
                lastStatus = STATUS.READ;
            }
            let lastMediaKind = c.lastMediaKind || null;
            let isReactionPreview = false;
            if (rx?.emoji && !rx.fromMe && (rx.ts || 0) > (lastTs || 0)) {
                preview = formatReactionPreview(rx, !!c.isGroup);
                lastTs = Math.max(lastTs || 0, rx.ts || 0) || lastTs;
                lastFromMe = false;
                lastStatus = null;
                lastMediaKind = null;
                isReactionPreview = true;
            }
            const isBlocked = !c.isGroup && isBlockedChat(c.jid);
            const isBusiness = !c.isGroup && isBusinessChat(c.jid);
            const isSuspended = c.isGroup && isSuspendedGroup(c.jid);
            if (isBlocked) {
                preview = isBusiness ? 'You blocked this business' : 'You blocked this person';
                lastFromMe = false;
                lastStatus = null;
                lastMediaKind = null;
                isReactionPreview = false;
            } else if (isSuspended) {
                preview = 'This group is suspended';
                lastFromMe = false;
                lastStatus = null;
                lastMediaKind = null;
                isReactionPreview = false;
            } else if (preview && isSystemNoticeText(preview)) {
                preview = normalizeStubNoticeText(preview);
            } else if (preview && preview.includes('@')) {
                preview = replaceMentionsInText(preview, [], myDigits());
            }
            const safeName = cleanDisplayName(c.name) || c.number || c.jid.split('@')[0];
            const lastSender = (c.isGroup && !lastFromMe && !isReactionPreview && !isBlocked && !isSuspended)
                ? (c.lastSender || null)
                : null;
            const statusEntry = (!c.isGroup && !isBlocked) ? activeStatusMap.get(c.jid) : null;
            const hasStatus = !!statusEntry && !statusEntry.hidden;
            const statusViewed = hasStatus && statusEntry.unread === 0;
            const statusCount = hasStatus ? (statusEntry.count || 1) : 0;
            const statusUnread = hasStatus ? (statusEntry.unread || 0) : 0;
            const statusSegments = hasStatus ? (statusEntry.segments || null) : null;
            return {
                jid: c.jid,
                isGroup: c.isGroup,
                name: safeName,
                number: c.number,
                preview,
                lastTs,
                lastMsgId: c.lastMsgId || '',
                lastFromMe,
                lastStatus,
                lastMediaKind,
                lastSender,
                isReactionPreview,
                blocked: isBlocked,
                isBusiness,
                suspended: isSuspended,
                hasStatus,
                statusViewed,
                statusCount,
                statusUnread,
                statusSegments,
                unreadMentions: totalUnread > 0 ? (c.unreadMentions || 0) : 0,
                count: c.count,
                muted: c.muted,
                archived: chatStore.isArchived(c.jid),
                pinned: chatStore.getFlag(c.jid, 'pinned'),
                favorite: chatStore.getFlag(c.jid, 'favorite'),
                manualUnread: manual,
                unread: totalUnread > 0 ? totalUnread : (manual ? 1 : 0),
            };
        }).filter((c) => {
            // Never float empty non-group phantom entries (e.g. contact/tcToken stubs,
            // cleared DMs, unlinked LID shadows, or stale pinAction ghosts) into the active inbox.
            if (!c.isGroup && !c.archived && !c.muted && !c.preview && c.count === 0 && c.unread === 0 && (!c.pinned || !c.lastTs)) {
                return false;
            }
            return true;
        });
        chats.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || ((b.lastTs || 0) - (a.lastTs || 0)));
        const unreadChats = chats.filter((c) => !c.archived && c.unread > 0).length;
        const archivedUnreadChats = chats.filter((c) => c.archived && c.unread > 0).length;
        refreshGroupNames(chats.slice(0, MAX_GROUP_NAME_FETCHES));
        const body = { ok: true, chats: chats.slice(0, limit), unreadChats, archivedUnreadChats };
        const cacheVersion = storeVersion;
        chatsCache.key = cacheKey;
        chatsCache.version = cacheVersion;
        chatsCache.at = Date.now();
        chatsCache.body = body;
        res.json(body);
    });

    // Presence can arrive under either address of a chat — check them all.
    function getPresenceAny(jids) {
        for (const j of jids) {
            const p = getPresence(j);
            if (p) return p;
        }
        return null;
    }

    function lastSeenAny(jids) {
        let best = null;
        for (const j of jids) {
            const v = lastSeenMap.get(j);
            if (v && (!best || v > best)) best = v;
        }
        return best;
    }

    // Ask WhatsApp to keep us subscribed to a chat's presence (last seen,
    // online, typing, recording). Announce active web presence first so
    // WhatsApp's presence server delivers last-seen updates, and refresh at
    // most every 30 seconds per chat.
    function subscribePresence(jid) {
        if (!jid || String(jid).endsWith('@newsletter')) return;
        const sock = getSock();
        if (!sock || typeof sock.presenceSubscribe !== 'function' || !isSockOnline()) return;
        const canon = canonicalChat(jid) || String(jid);
        const now = Date.now();
        if ((subscribed.get(canon) || 0) > now - 30 * 1000) return;
        subscribed.set(canon, now);
        if (!presenceExplicitlyHidden) syncWebOnlinePresence(true);
        const targets = [...new Set([canon, String(jid), ...getJidMap().related(canon)].filter((x) => x && !x.endsWith('@newsletter')))];
        for (const t of targets) {
            Promise.resolve().then(() => sock.presenceSubscribe(t)).catch(() => {});
        }
    }

    function savedContactName(jid) {
        if (!jid) return null;
        const canon = canonicalChat(jid);
        if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter')) return null;
        const cands = [canon, String(jid), ...getJidMap().related(jid)];
        for (const c of cands) {
            if (!c || c.endsWith('@g.us') || c.endsWith('@newsletter')) continue;
            const entry = chatStore.phonebookEntry?.(c);
            if (entry?.saved) {
                const clean = cleanDisplayName(entry.name);
                if (clean) return clean;
            }
        }
        return null;
    }

    // Human-readable international phone format for unsaved group headers & status cards
    // (e.g. 2348058885649 -> "+234 805 888 5649", 15551234567 -> "+1 555 123 4567").
    function formatPhonePretty(raw) {
        const d = String(raw || '').replace(/\D+/g, '');
        if (!d) return '';
        if (d.length === 13 && d.startsWith('234')) {
            return `+234 ${d.slice(3, 6)} ${d.slice(6, 9)} ${d.slice(9)}`;
        }
        if (d.length === 11 && d.startsWith('1')) {
            return `+1 ${d.slice(1, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
        }
        if (d.length >= 10 && d.length <= 15) {
            const ccLen = d.length >= 12 ? 3 : (d.length === 11 ? 2 : 1);
            const cc = d.slice(0, ccLen);
            const rest = d.slice(ccLen);
            const chunks = rest.length >= 9
                ? [rest.slice(0, 3), rest.slice(3, 6), rest.slice(6)]
                : [rest.slice(0, 3), rest.slice(3)];
            return `+${cc} ${chunks.filter(Boolean).join(' ')}`;
        }
        return `+${d}`;
    }

    // Resolve structured display details for an incoming group sender:
    // 1. Saved address-book contact name (isSaved: true, no "~" prefix).
    // 2. Clean non-numeric push name (isPush: true, plus linked pretty phone when known).
    // 3. Formatted +phone number when a PN JID is known (preferring PN over raw LID).
    function resolveGroupSenderInfo(senderJid, rawPushName) {
        const raw = String(senderJid || '').trim();
        const valid = !!raw && !raw.endsWith('@g.us') && !raw.endsWith('@newsletter');
        const cands = valid
            ? Array.from(new Set([canonicalChat(raw), raw, ...getJidMap().related(raw)].filter(
                (c) => c && !c.endsWith('@g.us') && !c.endsWith('@newsletter')
            )))
            : [];
        const pn = cands.find((c) => c.endsWith('@s.whatsapp.net') && digits(c)) || '';
        const pnDigits = pn ? digits(pn) : '';
        const phonePretty = pnDigits ? formatPhonePretty(pnDigits) : '';

        if (valid) {
            const saved = savedContactName(raw);
            if (saved) return { name: saved, isSaved: true, isPush: false, phonePretty, pnJid: pn };
        }
        const cleanMsgPush = cleanDisplayName(rawPushName || '');
        if (cleanMsgPush && !/^\+?\d{6,}$/.test(cleanMsgPush)) {
            return { name: cleanMsgPush, isSaved: false, isPush: true, phonePretty, pnJid: pn };
        }
        for (const c of cands) {
            const n = cleanDisplayName(notifyNames.get(c) || '');
            if (n) return { name: n, isSaved: false, isPush: true, phonePretty, pnJid: pn };
            const pb = chatStore.phonebookEntry?.(c);
            const pbName = pb?.name ? cleanDisplayName(pb.name) : '';
            if (pbName) return { name: pbName, isSaved: !!pb?.saved, isPush: !pb?.saved, phonePretty, pnJid: pn };
            const sn = cleanDisplayName(chatStore.senderName?.(c) || '');
            if (sn) return { name: sn, isSaved: false, isPush: true, phonePretty, pnJid: pn };
        }
        if (pnDigits) {
            return { name: `+${pnDigits}`, isSaved: false, isPush: false, phonePretty, pnJid: pn };
        }
        return { name: cleanMsgPush || '', isSaved: false, isPush: false, phonePretty, pnJid: pn };
    }

    function resolveGroupSenderName(senderJid, rawPushName) {
        return resolveGroupSenderInfo(senderJid, rawPushName).name;
    }

    function viewOnceFromTextFallback(text) {
        if (typeof text !== 'string' || !text.startsWith('① ')) return null;
        const rest = text.slice(2).trim().toLowerCase();
        if (rest === 'opened') return { kind: 'media', opened: true, canView: false };
        if (rest === 'photo') return { kind: 'image', opened: false, canView: false };
        if (rest === 'video') return { kind: 'video', opened: false, canView: false };
        if (rest === 'voice message' || rest === 'audio') return { kind: 'audio', opened: false, canView: false };
        return { kind: 'media', opened: false, canView: false };
    }

    function myDisplayName() {
        const sock = getSock();
        const raw =
            sock?.user?.name ||
            sock?.authState?.creds?.me?.name ||
            lastKnownMe?.name ||
            '';
        const cleaned = cleanDisplayName(raw);
        if (cleaned) return cleaned;
        const pn = myPnJid();
        if (pn) {
            const pb = cleanDisplayName(chatStore.phonebookName?.(pn) || '');
            if (pb) return pb;
        }
        return 'You';
    }

    function resolveMentionTarget(rawId, mentionJids, mine) {
        const d = digits(rawId);
        if (!d) return null;
        if (mine && mine.has(d)) {
            return { name: myDisplayName(), jid: myPnJid() || '', isMe: true };
        }
        // Prefer exact JID from contextInfo.mentionedJid if one matches these digits.
        const candidates = [];
        for (const mj of (Array.isArray(mentionJids) ? mentionJids : [])) {
            if (digits(mj) === d) candidates.push(String(mj));
        }
        candidates.push(`${d}@lid`, `${d}@s.whatsapp.net`);
        for (const cand of candidates) {
            const canon = canonicalChat(cand);
            if (isMetaAiJid(canon)) return { name: 'Meta AI', jid: canon, isMe: false };
            const entry = chatStore.phonebookEntry?.(canon) || (cand !== canon ? chatStore.phonebookEntry?.(cand) : null);
            if (entry?.saved && cleanDisplayName(entry.name)) {
                return { name: cleanDisplayName(entry.name), jid: canon, isMe: false };
            }
            const push = cleanDisplayName(
                entry?.name ||
                notifyNames.get(canon) ||
                notifyNames.get(cand) ||
                chatStore.senderName?.(canon) ||
                chatStore.senderName?.(cand) ||
                ''
            );
            if (push && !/^\d{6,15}$/.test(push)) {
                return { name: push, jid: canon, isMe: false };
            }
            if (canon.endsWith('@s.whatsapp.net') && canon !== `${d}@lid`) {
                const pnDigits = digits(canon);
                if (pnDigits && pnDigits !== d) {
                    return { name: `+${pnDigits}`, jid: canon, isMe: false };
                }
            }
        }
        return null;
    }

    function buildMentionMap(text, mentions, mine) {
        const s = typeof text === 'string' ? text : '';
        const list = Array.isArray(mentions) ? mentions : [];
        if (!s.includes('@') && !list.length) return null;
        const keys = new Set();
        const re = /@(\d{6,15})\b/g;
        let m;
        while ((m = re.exec(s)) !== null) keys.add(m[1]);
        for (const mj of list) {
            const d = digits(mj);
            if (d) keys.add(d);
        }
        if (!keys.size) return null;
        const out = {};
        let count = 0;
        for (const d of keys) {
            const info = resolveMentionTarget(d, list, mine);
            if (info?.name) {
                out[d] = info;
                count++;
            }
        }
        return count ? out : null;
    }

    function replaceMentionsInText(text, mentions, mine) {
        if (typeof text !== 'string' || !text.includes('@')) return text;
        const map = buildMentionMap(text, mentions, mine);
        if (!map) return text;
        return text.replace(/@(\d{6,15})\b/g, (full, d) => (map[d]?.name ? `@${map[d].name}` : full));
    }

    function recordMemberLabel(groupJid, memberJid, label, altMemberJid) {
        try {
            const gCanon = canonicalChat(groupJid);
            if (!gCanon || !gCanon.endsWith('@g.us') || !memberJid) return;
            const rawM = String(memberJid).trim();
            const altM = altMemberJid ? String(altMemberJid).trim() : '';
            if (rawM && altM) {
                if (rawM.endsWith('@lid') && altM.endsWith('@s.whatsapp.net')) getJidMap().link(rawM, altM);
                else if (altM.endsWith('@lid') && rawM.endsWith('@s.whatsapp.net')) getJidMap().link(altM, rawM);
            }
            const mCanon = canonicalChat(rawM);
            const clean = cleanDisplayName(String(label || '')).slice(0, 30);
            chatStore.setMemberLabel?.(gCanon, mCanon || rawM, clean);
            if (rawM && rawM !== mCanon) chatStore.setMemberLabel?.(gCanon, rawM, clean);
            if (altM && altM !== mCanon && altM !== rawM) chatStore.setMemberLabel?.(gCanon, altM, clean);
        } catch (_) {}
    }

    function handleMemberTagUpdate(update) {
        try {
            const list = Array.isArray(update) ? update : [update];
            for (const entry of list) {
                if (!entry?.groupId || !entry?.participant) continue;
                recordMemberLabel(entry.groupId, entry.participant, entry.label || '', entry.participantAlt || '');
                emitEvent('message', { jid: canonicalChat(entry.groupId) });
            }
        } catch (_) {}
    }

    // A message row rebuilt from SQLite (after a restart, or older history). When the saved
    // message body exists, rebuild the full DTO so media, quotes and polls still show.
    function dbRowToDto(r, meta, mine) {
        let raw = r.chatJid ? chatStore.getRaw(r.chatJid, r.id) : null;
        if (!raw && r.chatJid) {
            for (const rj of getJidMap().related(r.chatJid)) {
                if (rj === r.chatJid) continue;
                raw = chatStore.getRaw(rj, r.id);
                if (raw) break;
            }
        }
        if (!raw && r.id && typeof chatStore.getRawByMsgId === 'function') {
            raw = chatStore.getRawByMsgId(r.id);
        }
        if (raw) {
            const dto = slimMessage(raw, meta, mine, { resolveName: resolveStubActorName });
            if (!dto.ts && r.ts) dto.ts = r.ts;
            if (r.seq) dto.seq = Number(r.seq) || 0;
            if (dto.system && dto.text) dto.text = normalizeStubNoticeText(dto.text);
            return dto;
        }
        const vo = (meta.viewOnce && typeof meta.viewOnce === 'object')
            ? { ...meta.viewOnce, canView: false }
            : viewOnceFromTextFallback(r.text);
        const system = !meta.statusMention && !!(meta.system || (!r.fromMe && !vo && isSystemNoticeText(r.text)));
        const baseText = meta.editText != null ? String(meta.editText) : r.text;
        const text = system && baseText ? normalizeStubNoticeText(baseText) : baseText;
        const channel = meta.channel || null;
        const legacySmMatch = typeof text === 'string' && text.startsWith('◎ @ ');
        const statusMention = meta.statusMention || (legacySmMatch ? {
            isGroup: !!(r.chatJid && String(r.chatJid).endsWith('@g.us')) || /this group was mentioned/i.test(text),
            statusId: null,
            thumbnail: null,
            statusText: '',
        } : null);
        const groupInvite = meta.groupInvite || groupInviteOf(null, text) || null;
        const callLog = callLogInfoOf(r, null, text);
        const hidden = !vo && !meta.poll && !statusMention && !callLog && text === '· Unsupported message ·';
        return {
            ...r, text, chatJid: undefined, media: null, viewOnce: vo, system,
            statusMention,
            groupInvite,
            callLog,
            linkPreview: (!groupInvite && meta.linkPreview) ? meta.linkPreview : null,
            question: meta.question || null,
            channelViews: typeof meta.channelViews === 'number' && meta.channelViews > 0 ? meta.channelViews : null,
            channelResponses: typeof meta.channelResponses === 'number' && meta.channelResponses > 0 ? meta.channelResponses : null,
            channelForwards: typeof meta.channelForwards === 'number' && meta.channelForwards > 0 ? meta.channelForwards : null,
            serverId: meta.serverId ? String(meta.serverId) : null,
            memberLabel: meta.memberLabel || null,
            status: meta.status ?? null,
            // Supports both per-sender DM/group reactions and aggregated Channel reactions.
            reactions: formatMetaReactions(meta),
            quoted: meta.quoted || null, edited: !!meta.edited, deleted: !!(meta && meta.deleted),
            mentions: Array.isArray(meta.mentions) ? meta.mentions : [],
            forwarded: !!(meta.forwarded || channel), channel,
            poll: meta.poll ? pollDto({}, meta, mine, { isChannel: String(r.chatJid || '').endsWith('@newsletter') }) : null,
            hidden,
        };
    }

    // Group invite code metadata cache (`chat.whatsapp.com/<code>` -> { subject, id, ... }).
    const inviteInfoCache = new Map();
    const INVITE_INFO_TTL = 30 * 60 * 1000;
    const INVITE_INFO_RETRY = 2 * 60 * 1000;

    async function resolveGroupInviteInfo(code) {
        const clean = String(code || '').trim();
        if (!/^[A-Za-z0-9]{15,30}$/.test(clean)) return null;
        const hit = inviteInfoCache.get(clean);
        if (hit && Date.now() - hit.ts < (hit.ok ? INVITE_INFO_TTL : INVITE_INFO_RETRY)) return hit.value;
        const sock = getSock();
        if (!sock || typeof sock.groupGetInviteInfo !== 'function') return null;
        try {
            const meta = await withTimeout(sock.groupGetInviteInfo(clean), 2500);
            const name = cleanDisplayName(meta?.subject || '') || '';
            const val = {
                name,
                groupJid: meta?.id ? String(meta.id) : null,
                size: typeof meta?.size === 'number' ? meta.size : null,
            };
            inviteInfoCache.set(clean, { ts: Date.now(), ok: true, value: val });
            return val;
        } catch (_) {
            inviteInfoCache.set(clean, { ts: Date.now(), ok: false, value: null });
            return null;
        }
    }

    async function hydrateGroupInvites(dtos) {
        if (!Array.isArray(dtos) || !dtos.length) return;
        const needCodes = [];
        for (const d of dtos) {
            if (d.groupInvite && d.groupInvite.code && !d.groupInvite.name) {
                if (!needCodes.includes(d.groupInvite.code)) needCodes.push(d.groupInvite.code);
            }
        }
        if (!needCodes.length) return;
        const toFetch = needCodes.slice(0, 6);
        const resolved = new Map();
        await Promise.race([
            Promise.allSettled(toFetch.map(async (code) => {
                const info = await resolveGroupInviteInfo(code);
                if (info) resolved.set(code, info);
            })),
            new Promise((r) => setTimeout(r, 1500)),
        ]);
        for (const d of dtos) {
            if (!d.groupInvite || !d.groupInvite.code) continue;
            const info = resolved.get(d.groupInvite.code) || inviteInfoCache.get(d.groupInvite.code)?.value;
            if (info) {
                d.groupInvite = {
                    ...d.groupInvite,
                    name: d.groupInvite.name || info.name || '',
                    groupJid: d.groupInvite.groupJid || info.groupJid || null,
                    size: info.size ?? d.groupInvite.size ?? null,
                };
            }
        }
    }

    // SSRF-safe OpenGraph / HTML Link Preview crawler (WhatsApp Web parity).
    // Used both when rendering messages whose protobuf lacks preview metadata AND when sending links.
    const linkPreviewCache = new Map(); // url -> { ts, ok, value: { title, description, url, domain, thumbnail, jpegBuf } | null }
    const LINK_PREVIEW_TTL = 60 * 60 * 1000;
    const LINK_PREVIEW_RETRY = 5 * 60 * 1000;

    function isPrivateIpAddress(ip) {
        const clean = String(ip || '').trim().toLowerCase();
        if (!clean) return true;
        if (clean.startsWith('::ffff:')) return isPrivateIpAddress(clean.slice(7));
        const kind = net.isIP(clean);
        if (kind === 4) {
            const p = clean.split('.').map(Number);
            if (p.length !== 4 || p.some((n) => !Number.isFinite(n))) return true;
            if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
            if (p[0] === 169 && p[1] === 254) return true;
            if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
            if (p[0] === 192 && p[1] === 168) return true;
            if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
            if (p[0] >= 224) return true;
            return false;
        }
        if (kind === 6) {
            if (clean === '::' || clean === '::1') return true;
            if (/^(fc|fd|fe8|fe9|fea|feb|ff)/i.test(clean)) return true;
            return false;
        }
        return true;
    }

    async function assertSafePublicUrl(urlStr) {
        let u;
        try { u = new URL(urlStr); } catch (_) { return null; }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
        const host = u.hostname.toLowerCase();
        if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
            return null;
        }
        if (net.isIP(host)) {
            return isPrivateIpAddress(host) ? null : u;
        }
        try {
            const addrs = await withTimeout(dns.lookup(host, { all: true }), 1500);
            if (!Array.isArray(addrs) || !addrs.length) return null;
            if (addrs.some((a) => isPrivateIpAddress(a.address))) return null;
            return u;
        } catch (_) {
            return null;
        }
    }

    async function safeFetchPublic(urlStr, { timeoutMs = 2500, maxBytes = 256 * 1024, accept = 'text/html,application/xhtml+xml,*/*;q=0.8' } = {}) {
        let cur = urlStr;
        for (let hops = 0; hops < 4; hops++) {
            const safe = await assertSafePublicUrl(cur);
            if (!safe) return null;
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
                const res = await fetch(safe.href, {
                    method: 'GET',
                    redirect: 'manual',
                    signal: ctrl.signal,
                    headers: {
                        'User-Agent': 'WhatsApp/2.24.20.78 A',
                        'Accept': accept,
                        'Accept-Language': 'en-US,en;q=0.9',
                    },
                });
                if (res.status >= 300 && res.status < 400) {
                    const loc = res.headers.get('location');
                    try { res.body?.cancel?.(); } catch (_) {}
                    if (!loc) return null;
                    cur = new URL(loc, safe.href).href;
                    continue;
                }
                if (!res.ok) {
                    try { res.body?.cancel?.(); } catch (_) {}
                    return null;
                }
                const ctype = String(res.headers.get('content-type') || '').toLowerCase();
                const chunks = [];
                let total = 0;
                if (res.body && typeof res.body.getReader === 'function') {
                    const reader = res.body.getReader();
                    try {
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            if (value && value.byteLength) {
                                const remaining = maxBytes - total;
                                if (remaining <= 0) break;
                                const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
                                chunks.push(Buffer.from(slice));
                                total += slice.byteLength;
                                if (total >= maxBytes) break;
                            }
                        }
                    } finally {
                        try { reader.cancel(); } catch (_) {}
                    }
                } else {
                    const ab = await res.arrayBuffer();
                    const buf = Buffer.from(ab);
                    chunks.push(buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf);
                }
                return { finalUrl: safe.href, contentType: ctype, buffer: Buffer.concat(chunks) };
            } catch (_) {
                return null;
            } finally {
                clearTimeout(timer);
            }
        }
        return null;
    }

    function decodeHtmlEntities(str) {
        return String(str || '')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#0*39;|&apos;/gi, "'")
            .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
                const cp = parseInt(h, 16);
                return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
            })
            .replace(/&#(\d+);/g, (_, d) => {
                const cp = parseInt(d, 10);
                return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
            })
            .replace(/\s+/g, ' ')
            .trim();
    }

    function parseHtmlLinkPreview(html, finalUrl) {
        const metas = new Map();
        const metaRe = /<meta\b[^>]*>/gi;
        let m;
        while ((m = metaRe.exec(html)) !== null) {
            const tag = m[0];
            const keyM = tag.match(/\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const valM = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            if (!keyM || !valM) continue;
            const k = (keyM[1] || keyM[2] || keyM[3] || '').trim().toLowerCase();
            const v = decodeHtmlEntities(valM[1] ?? valM[2] ?? valM[3] ?? '');
            if (k && v && !metas.has(k)) metas.set(k, v);
        }
        let pageTitle = '';
        const titleM = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
        if (titleM) pageTitle = decodeHtmlEntities(titleM[1]);

        const title = (metas.get('og:title') || metas.get('twitter:title') || pageTitle || '').slice(0, 180);
        const description = (metas.get('og:description') || metas.get('twitter:description') || metas.get('description') || '').slice(0, 320);

        let imageRaw = metas.get('og:image:secure_url') || metas.get('og:image') || metas.get('twitter:image') || metas.get('twitter:image:src') || '';
        if (!imageRaw) {
            const iconRe = /<link\b[^>]*rel\s*=\s*(?:"[^"]*(?:apple-touch-icon|icon)[^"]*"|'[^']*(?:apple-touch-icon|icon)[^']*')[^>]*>/gi;
            const iconM = html.match(iconRe);
            if (iconM && iconM.length) {
                for (const itag of iconM) {
                    const hrefM = itag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
                    const href = hrefM ? (hrefM[1] || hrefM[2] || hrefM[3] || '').trim() : '';
                    if (href && !href.endsWith('.svg')) { imageRaw = href; break; }
                }
            }
        }
        let imageUrl = '';
        if (imageRaw) {
            try { imageUrl = new URL(imageRaw, finalUrl).href; } catch (_) {}
        }
        let domain = '';
        try { domain = new URL(finalUrl).hostname.replace(/^www\./i, ''); } catch (_) {}
        if (!title && !description) return null;
        return {
            title: title || domain,
            description,
            url: finalUrl,
            domain,
            imageUrl,
        };
    }

    async function fetchThumbnailFromUrl(imgUrl) {
        if (!imgUrl) return null;
        const got = await safeFetchPublic(imgUrl, { timeoutMs: 1800, maxBytes: 512 * 1024, accept: 'image/jpeg,image/png,image/webp,image/*;q=0.8' });
        if (!got || !got.buffer || got.buffer.length < 32) return null;
        if (got.contentType && !got.contentType.startsWith('image/') && !got.contentType.includes('octet-stream')) return null;
        if (sharpMod) {
            try {
                const jpg = await sharpMod(got.buffer)
                    .resize(180, 180, { fit: 'cover', withoutEnlargement: true })
                    .jpeg({ quality: 76 })
                    .toBuffer();
                if (jpg && jpg.length >= 32 && jpg.length <= 96 * 1024) {
                    return { dataUri: `data:image/jpeg;base64,${jpg.toString('base64')}`, jpegBuf: jpg };
                }
            } catch (_) {}
        }
        if (got.buffer.length <= 96 * 1024) {
            const mime = got.contentType && got.contentType.startsWith('image/') ? got.contentType.split(';')[0] : 'image/jpeg';
            return {
                dataUri: `data:${mime};base64,${got.buffer.toString('base64')}`,
                jpegBuf: mime === 'image/jpeg' ? got.buffer : null,
            };
        }
        return null;
    }

    async function fetchUrlLinkPreview(rawUrl) {
        const clean = String(rawUrl || '').trim();
        if (!clean) return null;
        const hit = linkPreviewCache.get(clean);
        if (hit && Date.now() - hit.ts < (hit.ok ? LINK_PREVIEW_TTL : LINK_PREVIEW_RETRY)) return hit.value;
        if (linkPreviewCache.size > 500) {
            const firstKey = linkPreviewCache.keys().next().value;
            if (firstKey) linkPreviewCache.delete(firstKey);
        }
        try {
            const got = await safeFetchPublic(clean, { timeoutMs: 2500, maxBytes: 256 * 1024 });
            if (!got || !got.buffer || !got.buffer.length) {
                linkPreviewCache.set(clean, { ts: Date.now(), ok: false, value: null });
                return null;
            }
            if (got.contentType && !got.contentType.includes('html') && !got.contentType.includes('xml') && !got.contentType.includes('text/plain')) {
                linkPreviewCache.set(clean, { ts: Date.now(), ok: false, value: null });
                return null;
            }
            const parsed = parseHtmlLinkPreview(got.buffer.toString('utf8'), got.finalUrl);
            if (!parsed) {
                linkPreviewCache.set(clean, { ts: Date.now(), ok: false, value: null });
                return null;
            }
            const thumb = parsed.imageUrl ? await fetchThumbnailFromUrl(parsed.imageUrl) : null;
            const value = {
                title: parsed.title,
                description: parsed.description,
                url: parsed.url,
                domain: parsed.domain,
                thumbnail: thumb?.dataUri || null,
                jpegBuf: thumb?.jpegBuf || null,
            };
            linkPreviewCache.set(clean, { ts: Date.now(), ok: true, value });
            return value;
        } catch (_) {
            linkPreviewCache.set(clean, { ts: Date.now(), ok: false, value: null });
            return null;
        }
    }

    async function hydrateLinkPreviews(dtos, canonJid) {
        if (!Array.isArray(dtos) || !dtos.length) return;
        const targets = []; // { dto, url, thumbDirectPath }
        for (const d of dtos) {
            if (!d || d.deleted || d.media || d.groupInvite || d.callLog || d.poll || d.statusMention || d.viewOnce) continue;
            if (d.linkPreview) {
                if (!d.linkPreview.thumbnail && d.linkPreview.thumbnailDirectPath) {
                    targets.push({ dto: d, url: null, thumbDirectPath: d.linkPreview.thumbnailDirectPath });
                }
                continue;
            }
            const found = extractFirstLinkUrl(d.text);
            if (found) targets.push({ dto: d, url: found.url, thumbDirectPath: null });
        }
        if (!targets.length) return;

        // Prioritize newest messages on screen (last 6 link messages)
        const slice = targets.slice(-6);
        const uniqueUrls = Array.from(new Set(slice.map((t) => t.url).filter(Boolean)));
        let timedOut = false;

        const work = Promise.allSettled([
            ...uniqueUrls.map(async (u) => {
                const lp = await fetchUrlLinkPreview(u);
                if (!lp) return;
                const cleanLp = {
                    title: lp.title,
                    description: lp.description,
                    url: lp.url,
                    domain: lp.domain,
                    thumbnail: lp.thumbnail || null,
                };
                let updatedAny = false;
                for (const t of slice) {
                    if (t.url !== u) continue;
                    t.dto.linkPreview = cleanLp;
                    if (canonJid && t.dto.id) {
                        chatStore.setMsgMeta(canonJid, t.dto.id, { linkPreview: cleanLp });
                        updatedAny = true;
                    }
                }
                if (timedOut && updatedAny && canonJid) emitEvent('message', { jid: canonJid });
            }),
            ...slice.filter((t) => t.thumbDirectPath).map(async (t) => {
                const thumbUrl = `https://mmg.whatsapp.net${t.thumbDirectPath}`;
                const thumb = await fetchThumbnailFromUrl(thumbUrl);
                if (!thumb?.dataUri) return;
                t.dto.linkPreview = { ...t.dto.linkPreview, thumbnail: thumb.dataUri };
                delete t.dto.linkPreview.thumbnailDirectPath;
                if (canonJid && t.dto.id) {
                    chatStore.setMsgMeta(canonJid, t.dto.id, { linkPreview: t.dto.linkPreview });
                    if (timedOut) emitEvent('message', { jid: canonJid });
                }
            }),
        ]);

        await Promise.race([
            work,
            new Promise((r) => setTimeout(() => { timedOut = true; r(); }, 1800)),
        ]);
    }

    function resolvePinSenderLabel(chatJid, msg) {
        if (!msg) return '';
        if (msg.key?.fromMe || msg.fromMe) return 'You';
        const isGroup = String(chatJid || '').endsWith('@g.us');
        const sender = msg.key ? msgSenderOf(msg) : String(msg.sender || '');
        if (!isGroup) return '';
        if (!sender) return cleanDisplayName(msg.pushName || '') || '';
        const info = resolveGroupSenderInfo(sender, msg.pushName || '');
        if (info?.name) return info.isPush ? `~ ${info.name}` : info.name;
        return cleanDisplayName(msg.pushName || '') || '';
    }

    function lookupMessagePinInfo(chatJid, msgId) {
        if (!chatJid || !msgId) return { text: '', sender: '' };
        const id = String(msgId);
        const found = findStored(chatJid, id);
        if (found?.msg) {
            const txt = String(messageText(found.msg, { resolveName: resolveStubActorName }) || '').slice(0, 240);
            const sender = resolvePinSenderLabel(chatJid, found.msg);
            if (txt) return { text: txt, sender };
        }
        for (const rj of getJidMap().related(String(chatJid))) {
            const idx = chatStore.getIndexed?.(rj, id);
            if (idx) {
                const txt = String(idx.text || '').slice(0, 240);
                const sender = resolvePinSenderLabel(chatJid, idx);
                if (txt || sender) return { text: txt, sender };
            }
        }
        return { text: '', sender: '' };
    }

    // Track pin-in-chat control frames:
    // - Live / HistorySync `inner.pinInChatMessage`: `pinObj.key.id` is the TARGET message ID.
    // - HistorySync `msg.pinInChat`: attached ON the target message itself (`opts.targetMsg`),
    //   so `opts.targetMsg.key.id` is the target message ID while `pinObj.key` is the pin addon's own stanza ID.
    function recordPinInChat(chatJid, pinObj, fallbackTs, opts = {}) {
        try {
            const targetMsg = opts?.targetMsg || null;
            const canon = canonicalChat(chatJid || targetMsg?.key?.remoteJid || pinObj?.key?.remoteJid);
            const targetId = targetMsg?.key?.id
                ? String(targetMsg.key.id)
                : (pinObj?.key?.id ? String(pinObj.key.id) : '');
            if (!canon || !targetId) return;
            const rawType = pinObj?.type;
            const isPin = rawType === 1 || rawType === 'PIN_FOR_ALL';
            const isUnpin = rawType === 2 || rawType === 'UNPIN_FOR_ALL' || rawType === 0;
            const ts = toTsMs(pinObj?.senderTimestampMs) || toTsMs(pinObj?.serverTimestampMs) || fallbackTs || Date.now();
            if (isUnpin) {
                chatStore.clearPinnedMsg?.(canon, targetId);
                return;
            }
            if (!isPin) return;
            const durSec = Number(
                pinObj?.messageAddOnContextInfo?.messageAddOnDurationInSecs
                || opts?.durationSec
                || 0
            ) || 0;
            const expiresTs = durSec > 0 ? ts + durSec * 1000 : 0;
            let text = '';
            let sender = '';
            if (targetMsg) {
                text = String(messageText(targetMsg, { resolveName: resolveStubActorName }) || '').slice(0, 240);
                sender = resolvePinSenderLabel(canon, targetMsg);
            }
            if (!text) {
                const looked = lookupMessagePinInfo(canon, targetId);
                text = looked.text || '';
                if (!sender) sender = looked.sender || '';
            }
            chatStore.setPinnedMsg?.(canon, { msgId: targetId, sender, text, ts, expiresTs });
        } catch (_) {}
    }

    // One-time startup backfill: recover pinned messages from previously persisted webchat_raw
    // rows so already-paired databases display active pins immediately after upgrading.
    // Recorded in webchat_kv so large databases never full-scan webchat_raw on every restart.
    function recoverPinsFromRaw() {
        try {
            if (destroyed) return;
            if (chatStore.getKv?.('pins_backfilled_v1') === '1') return;
            const rows = chatStore.scanRawForPins?.(500) || [];
            if (rows.length) {
                inTx(() => {
                    for (const row of rows) {
                        try {
                            const msg = JSON.parse(row.body);
                            const inner = unwrapMessage(msg?.message || {});
                            const chatJid = row.chat_jid || msg?.key?.remoteJid;
                            const durSec = Number(msg?.message?.messageContextInfo?.messageAddOnDurationInSecs) || 0;
                            if (inner.pinInChatMessage) {
                                recordPinInChat(chatJid, inner.pinInChatMessage, msgTs(msg) || row.ts, { durationSec: durSec });
                            } else if (msg?.pinInChat) {
                                recordPinInChat(chatJid, msg.pinInChat, msgTs(msg) || row.ts, { targetMsg: msg, durationSec: durSec });
                            }
                            if (Array.isArray(msg?.messageAddOns)) {
                                for (const addon of msg.messageAddOns) {
                                    const pinM = addon?.messageAddOn?.pinInChatMessage;
                                    if (pinM) {
                                        recordPinInChat(
                                            chatJid,
                                            { ...pinM, messageAddOnContextInfo: addon.addOnContextInfo || pinM.messageAddOnContextInfo },
                                            toTsMs(addon.senderTimestampMs) || msgTs(msg) || row.ts,
                                            { durationSec: Number(addon?.addOnContextInfo?.messageAddOnDurationInSecs) || durSec }
                                        );
                                    }
                                }
                            }
                        } catch (_) {}
                    }
                });
            }
            chatStore.setKv?.('pins_backfilled_v1', '1');
        } catch (_) {}
    }
    if (chatStore.ready && typeof chatStore.ready.then === 'function') {
        chatStore.ready.then(() => recoverPinsFromRaw()).catch(() => {});
    } else {
        recoverPinsFromRaw();
    }

    // Fill missing ticks (status == null) on outgoing messages in self-chat and 1:1 DMs:
    // - Own "(You)" self-chat messages are always READ (blue ✓✓), matching WhatsApp Web.
    // - In a 1:1 DM, if a newer outgoing message is READ (or the contact sent a later reply),
    //   earlier outgoing messages with unknown status (e.g. synced before status persistence)
    //   were necessarily read too; never overrides an explicit non-null status.
    function applyDmStatusInference(dtos, jid) {
        if (!Array.isArray(dtos) || !dtos.length) return;
        const canon = canonicalChat(jid);
        if (ownChatLabel(canon)) {
            for (const d of dtos) {
                if (d.fromMe && !d.deleted && (d.status == null || (d.status >= 1 && d.status < STATUS.READ))) {
                    d.status = STATUS.READ;
                }
            }
            return;
        }
        if (canon.endsWith('@g.us') || canon.endsWith('@newsletter') || canon === 'status@broadcast') return;
        let seenRead = false;
        let seenDelivered = false;
        let newestIncomingTs = 0;
        for (let i = dtos.length - 1; i >= 0; i--) {
            const d = dtos[i];
            if (d.deleted || d.hidden) continue;
            if (!d.fromMe) {
                if ((d.ts || 0) > newestIncomingTs) newestIncomingTs = d.ts || 0;
                continue;
            }
            if (d.status != null) {
                if (d.status >= STATUS.READ) seenRead = true;
                else if (d.status >= STATUS.DELIVERY_ACK) seenDelivered = true;
                continue;
            }
            if (seenRead || (newestIncomingTs > 0 && (d.ts || 0) < newestIncomingTs)) {
                d.status = STATUS.READ;
            } else if (seenDelivered) {
                d.status = STATUS.DELIVERY_ACK;
            }
        }
    }

    function enrichQuotedNames(dtos, jids, canon, mine, chanMeta = null) {
        const isGroup = canon.endsWith('@g.us');
        const isChannel = canon.endsWith('@newsletter');
        const channelDisplayName = isChannel
            ? cleanDisplayName(chanMeta?.name || channelMeta.get(canon)?.name || channelNames.get(canon) || '')
            : '';
        const dmSavedName = (!isGroup && !isChannel) ? savedContactName(canon) : null;
        const memberLabels = isGroup ? (chatStore.getMemberLabels?.(canon) || new Map()) : null;
        for (const d of dtos) {
            // Never let a group JID (@g.us) leak as a group message sender or avatar.
            if (isGroup && d.sender && String(d.sender).endsWith('@g.us')) {
                d.sender = '';
                d.avatarJid = '';
            }
            if (isChannel && channelDisplayName && !d.fromMe) {
                d.pushName = channelDisplayName;
            }
            // Saved address-book contact names always win over raw WhatsApp pushNames
            // on both incoming sender labels and quoted reply cards.
            let senderInfo = null;
            if (!d.fromMe && !d.system) {
                if (isGroup) {
                    senderInfo = resolveGroupSenderInfo(d.sender, d.pushName);
                    if (senderInfo.name) d.pushName = senderInfo.name;
                    if (senderInfo.isPush) {
                        d.senderIsPush = true;
                        if (senderInfo.phonePretty) d.senderPhone = senderInfo.phonePretty;
                    }
                    if (d.sender) {
                        const senderCanon = canonicalChat(d.sender);
                        d.avatarJid = (senderCanon && !senderCanon.endsWith('@g.us')) ? senderCanon : d.sender;
                        if (!d.memberLabel && memberLabels && memberLabels.size) {
                            let lbl = memberLabels.get(senderCanon) || memberLabels.get(d.sender) || null;
                            if (!lbl) {
                                for (const rj of getJidMap().related(d.sender)) {
                                    if (memberLabels.has(rj)) { lbl = memberLabels.get(rj); break; }
                                }
                            }
                            if (lbl) d.memberLabel = lbl;
                        }
                    }
                } else if (dmSavedName) {
                    d.pushName = dmSavedName;
                }
            }
            if (d.statusMention) {
                const sm = { ...d.statusMention };
                if (d.fromMe) {
                    sm.posterLabel = 'Your status';
                } else if (isGroup) {
                    const who = (senderInfo?.isSaved && senderInfo.name)
                        ? senderInfo.name
                        : (senderInfo?.phonePretty || senderInfo?.name || d.pushName || '');
                    sm.posterLabel = who ? `${who}'s status` : 'Status update';
                    sm.posterJid = d.avatarJid || d.sender || '';
                } else {
                    const who = dmSavedName || chatDisplayName(canon, null) || formatPhonePretty(digits(canon));
                    sm.posterLabel = who ? `${who}'s status` : 'Status update';
                    sm.posterJid = canon;
                }
                if (!sm.thumbnail && sm.statusId) {
                    const rawStatus = chatStore.getRaw?.('status@broadcast', sm.statusId);
                    if (rawStatus) sm.hasStatusMedia = true;
                }
                d.statusMention = sm;
            }
            if (!d.system && !d.deleted && d.text) {
                const mm = buildMentionMap(d.text, d.mentions, mine);
                if (mm) d.mentionMap = mm;
            }
            if (d.quoted) {
                // Shallow-copy so we never mutate cached meta objects in place.
                d.quoted = { ...d.quoted };
                let qm = null;
                if (d.quoted.id) {
                    for (const j of jids) {
                        const found = store?.messages?.get(j)?.get(d.quoted.id);
                        if (found) { qm = found; break; }
                    }
                    if (!qm && d.quoted.fromMe == null) {
                        for (const j of jids) {
                            const idx = chatStore.getIndexed?.(j, d.quoted.id);
                            if (idx) {
                                d.quoted.fromMe = !!idx.fromMe;
                                if (!d.quoted.sender && idx.sender && !String(idx.sender).endsWith('@g.us')) {
                                    d.quoted.sender = idx.sender;
                                }
                                break;
                            }
                        }
                    }
                }
                if (qm) {
                    d.quoted.fromMe = !!qm.key?.fromMe;
                    if (!d.quoted.sender) d.quoted.sender = msgSenderOf(qm);
                    if (!d.quoted.pushName && qm.pushName) d.quoted.pushName = qm.pushName;
                }
                if (isGroup && d.quoted.sender && String(d.quoted.sender).endsWith('@g.us')) {
                    d.quoted.sender = '';
                }
                const quotedIsMe = !isChannel && (
                    d.quoted.fromMe === true ||
                    (d.quoted.fromMe !== false && !!d.quoted.sender && mine.has(digits(d.quoted.sender)))
                );
                if (isChannel) {
                    // Inside a WhatsApp Channel, replies quote the channel itself — show channel name,
                    // never the raw numeric newsletter ID (e.g. 120363402430393036).
                    d.quoted.pushName = channelDisplayName ||
                        cleanDisplayName(d.quoted.pushName) ||
                        'Channel';
                    d.quoted.fromMe = false;
                } else if (quotedIsMe) {
                    d.quoted.pushName = 'You';
                    d.quoted.fromMe = true;
                } else if (d.quoted.sender && String(d.quoted.sender).endsWith('@newsletter')) {
                    const qChan = String(d.quoted.sender);
                    d.quoted.pushName = cleanDisplayName(channelMeta.get(qChan)?.name || channelNames.get(qChan)) ||
                        cleanDisplayName(d.quoted.pushName) ||
                        'Channel';
                } else if (isGroup) {
                    const resolvedQ = resolveGroupSenderName(d.quoted.sender, d.quoted.pushName);
                    if (resolvedQ) {
                        d.quoted.pushName = resolvedQ;
                    } else if (!cleanDisplayName(d.quoted.pushName)) {
                        const targetJid = d.quoted.sender ? canonicalChat(d.quoted.sender) : '';
                        d.quoted.pushName = (targetJid && !targetJid.endsWith('@g.us'))
                            ? (chatDisplayName(targetJid, null) || String(d.quoted.sender).split('@')[0])
                            : 'Message';
                    }
                } else {
                    if (dmSavedName) {
                        d.quoted.pushName = dmSavedName;
                    } else if (!cleanDisplayName(d.quoted.pushName)) {
                        d.quoted.pushName = chatDisplayName(canon, null) ||
                            String(d.quoted.sender || canon).split('@')[0];
                    }
                }
                if (d.quoted.text && d.quoted.text.includes('@')) {
                    d.quoted.text = replaceMentionsInText(d.quoted.text, [], mine);
                }
            }
            if (d.question && d.question.kind === 'reply' && isChannel && !d.question.targetMsgId) {
                let targetId = null;
                if (d.question.serverQuestionId) {
                    const srv = String(d.question.serverQuestionId);
                    targetId = resolveChannelMsgIdByServerId(canon, srv);
                    if (!targetId) {
                        const hit = dtos.find((x) => x.serverId && String(x.serverId) === srv);
                        if (hit) targetId = hit.id;
                    }
                }
                if (!targetId && d.question.questionText) {
                    const normQ = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
                    const want = normQ(d.question.questionText);
                    if (want) {
                        const hitDto = dtos.find((x) => x.id !== d.id && normQ(x.text) === want)
                            || dtos.find((x) => x.id !== d.id && x.question?.kind === 'question' && normQ(x.text).includes(want.slice(0, 28)));
                        if (hitDto) {
                            targetId = hitDto.id;
                        } else {
                            try {
                                const recentRows = chatStore.pageBefore([canon], Number.MAX_SAFE_INTEGER, 200);
                                const hitRow = recentRows.find((r) => r.id !== d.id && normQ(r.text) === want)
                                    || recentRows.find((r) => r.id !== d.id && normQ(r.text).includes(want.slice(0, 28)));
                                if (hitRow) targetId = hitRow.id;
                            } catch (_) {}
                        }
                    }
                }
                if (targetId) {
                    d.question = { ...d.question, targetMsgId: targetId };
                }
            }
            if (d.deleted) {
                const origText = typeof d.text === 'string' ? d.text.trim() : '';
                const isPlaceholderText = !origText || /^(this message was deleted|you deleted this message|message deleted|· unsupported message ·)$/i.test(origText);
                const hasRecoverable = Boolean(
                    d.media ||
                    d.viewOnce ||
                    d.poll ||
                    d.event ||
                    (Array.isArray(d.contacts) && d.contacts.length) ||
                    d.callLog ||
                    d.groupInvite ||
                    d.statusMention ||
                    !isPlaceholderText
                );
                if (hasRecoverable) {
                    d.recovered = {
                        text: isPlaceholderText ? '' : (d.text || ''),
                        media: d.media || null,
                        viewOnce: d.viewOnce || null,
                        poll: d.poll || null,
                        event: d.event || null,
                        contacts: d.contacts || null,
                        quoted: d.quoted || null,
                        linkPreview: d.linkPreview || null,
                        groupInvite: d.groupInvite || null,
                        statusMention: d.statusMention || null,
                        callLog: d.callLog || null,
                        mentions: Array.isArray(d.mentions) ? d.mentions : [],
                        mentionMap: d.mentionMap || null,
                        forwarded: !!d.forwarded,
                        channel: d.channel || null,
                    };
                }
                d.text = 'This message was deleted';
                d.media = null;
                d.viewOnce = null;
                d.poll = null;
            }
        }
    }

    app.get('/api/messages', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid)) {
            return res.status(400).json({ ok: false, error: 'invalid jid' });
        }
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
        // Only spend time on live LID lookup when opening an unmapped @lid address (0ms for known chats!).
        if (jid.endsWith('@lid') && getJidMap().related(jid).length <= 1) {
            await Promise.race([
                withTimeout(getJidMap().enrich(jid, getSock()), 1500).catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, 60)),
            ]);
        } else if (jid.endsWith('@lid')) {
            getJidMap().enrich(jid, getSock()).catch(() => {});
        }
        subscribePresence(jid);
        const jids = getJidMap().related(jid);
        const canonJid = canonicalChat(jid);

        // Infinite scroll: older history from the SQLite index.
        const before = Number(req.query.before) || 0;
        let preloadedChanMeta = null;
        if (!before && jid.endsWith('@newsletter')) {
            const cachedCm = getCachedChannelMeta(jid);
            const hasLocalChan = Boolean(
                (store?.messages?.get(jid)?.size || 0) > 0 ||
                chatStore.pageBefore([jid], Number.MAX_SAFE_INTEGER, 1).length > 0
            );
            const metaFresh = Boolean(cachedCm?.ts && (Date.now() - cachedCm.ts) < channelMetaTtlMs(cachedCm));
            const feedFresh = (Date.now() - (channelSyncAt.get(jid) || 0)) < 20000;
            const metaTask = metaFresh ? Promise.resolve(cachedCm) : loadChannelMeta(jid).catch(() => cachedCm);
            const feedTask = feedFresh ? Promise.resolve(false) : syncChannelFeed(jid).catch(() => false);
            // If feedTask finishes after our fast-path timeout and pulls newer posts for the
            // currently opened channel, immediately mark them read + viewed too.
            feedTask.then((changed) => {
                if (!changed) return;
                const latest = chatStore.pageBefore([jid], Number.MAX_SAFE_INTEGER, 30);
                const latestMetas = chatStore.getMsgMetas(jid, latest.map((r) => r.id));
                markChatRead(jid, [], { dbRows: latest, metas: latestMetas });
            }).catch(() => {});
            if (hasLocalChan && feedFresh) {
                // Already prefetched/synced locally: 0ms wait — render immediately!
                preloadedChanMeta = cachedCm;
            } else if (hasLocalChan) {
                // Local posts exist: cap refresh wait to 120ms so cached channels open
                // almost instantaneously while still picking up fast local/network updates.
                const [cm] = await Promise.all([
                    metaFresh ? Promise.resolve(cachedCm) : Promise.race([metaTask, new Promise((resolve) => setTimeout(() => resolve(cachedCm), 120))]),
                    Promise.race([feedTask, new Promise((resolve) => setTimeout(resolve, 120))]),
                ]);
                preloadedChanMeta = cm || cachedCm;
            } else {
                // Cold channel with zero local posts: wait up to 850ms for Phase 1 posts
                // (never letting slow metadata stall initial posts beyond 300ms).
                const [cm] = await Promise.all([
                    metaFresh ? Promise.resolve(cachedCm) : Promise.race([metaTask, new Promise((resolve) => setTimeout(() => resolve(cachedCm), 300))]),
                    Promise.race([feedTask, new Promise((resolve) => setTimeout(resolve, 850))]),
                ]);
                preloadedChanMeta = cm || cachedCm;
            }
        }
        const beforeId = MSG_ID_RE.test(String(req.query.beforeId || '')) ? String(req.query.beforeId) : '';
        if (before) {
            // Ask for one extra row: it tells us exactly whether older history exists.
            const rows = chatStore.pageBefore(jids, before, limit + 1, beforeId);
            const hasMore = rows.length > limit;
            const page = hasMore ? rows.slice(rows.length - limit) : rows;
            const mineOld = myDigits();
            const oldMetas = new Map();
            const oldIds = page.map((r) => r.id);
            for (const j of jids) {
                for (const [id, meta] of chatStore.getMsgMetas(j, oldIds)) {
                    oldMetas.set(id, mergeMsgMeta(oldMetas.get(id), meta));
                }
            }
            const oldBestStatuses = chatStore.getBestStatusesByMsgIds?.(oldIds);
            if (oldBestStatuses && oldBestStatuses.size) {
                for (const [id, bestSt] of oldBestStatuses) {
                    const prev = oldMetas.get(id) || {};
                    const mergedSt = pickBestStatus(prev.status, bestSt);
                    if (mergedSt !== prev.status) oldMetas.set(id, { ...prev, status: mergedSt });
                }
            }
            const oldDtos = sortMessageDtos(
                page.map((r) => dbRowToDto(r, oldMetas.get(r.id) || {}, mineOld))
                    .filter((d) => !d.hidden)
            );
            if (jid.endsWith('@g.us')) await groupAccess(jid);
            // Never await the newsletter IQ here: it can take seconds and it is only
            // used for the header/name. Serve the cached copy and refresh behind.
            const oldChanMeta = jid.endsWith('@newsletter')
                ? (getCachedChannelMeta(jid) || null)
                : null;
            if (jid.endsWith('@newsletter') && !oldChanMeta) {
                loadChannelMeta(jid).catch(() => {});
            }
            applyDmStatusInference(oldDtos, canonJid);
            enrichQuotedNames(oldDtos, jids, canonJid, mineOld, oldChanMeta);
            await Promise.race([
                hydrateGroupInvites(oldDtos).catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, jid.endsWith('@newsletter') ? 150 : 500)),
            ]);
            return res.json({
                ok: true, jid, history: true, hasMore,
                messages: oldDtos,
            });
        }

        const allowedJids = new Set(jids.map((x) => stripDeviceJid(x)).filter(Boolean));
        if (canonJid) allowedJids.add(stripDeviceJid(canonJid));
        const byId = new Map();
        for (const j of jids) {
            const msgs = store?.messages?.get(j);
            if (!msgs) continue;
            for (const m of msgs.values()) {
                if (m?.message?.reactionMessage) continue; // reactions are noise here
                // Defense in depth: never return a message whose own remoteJid belongs to a different chat.
                const mRemote = stripDeviceJid(m?.key?.remoteJid || '');
                if (mRemote && !allowedJids.has(mRemote) && !allowedJids.has(canonicalChat(mRemote))) continue;
                if (m?.key?.id && !byId.has(m.key.id)) byId.set(m.key.id, m);
            }
        }
        const all = Array.from(byId.values()).sort((a, b) => {
            const dt = (msgTs(a) || 0) - (msgTs(b) || 0);
            if (dt !== 0) return dt;
            const sa = store?.getSeq?.(a?.key?.id) || 0;
            const sb = store?.getSeq?.(b?.key?.id) || 0;
            return (sa > 0 && sb > 0 && sa !== sb) ? (sa - sb) : 0;
        });
        const list = all.slice(-limit);
        // Always merge SQLite rows missing from memory (after a restart, or for
        // body-less rows like live <unavailable type="view_once"> and group stubs).
        const memIds = new Set(all.map((m) => m?.key?.id));
        const dbFill = chatStore.pageBefore(jids, Number.MAX_SAFE_INTEGER, limit)
            .filter((r) => !memIds.has(r.id));
        // Ticks/reactions/poll meta can be keyed under either address — merge every bucket
        // so higher delivery/read status under a LID never gets masked by SERVER_ACK under PN.
        const metas = new Map();
        const metaIds = list.map((m) => m?.key?.id).concat(dbFill.map((r) => r.id));
        // Also the addresses each message was stored under (LID or phone number), so
        // edits/deletes keyed by either address apply even before the JID link is known.
        const metaJids = new Set(jids);
        for (const m of list) {
            if (m?.key?.remoteJid) {
                metaJids.add(String(m.key.remoteJid));
                metaJids.add(stripDeviceJid(m.key.remoteJid));
            }
            if (m?.key?.remoteJidAlt && isSafeRemoteJidAlt(m.key)) {
                metaJids.add(String(m.key.remoteJidAlt));
                metaJids.add(stripDeviceJid(m.key.remoteJidAlt));
            }
        }
        for (const j of metaJids) {
            for (const [id, meta] of chatStore.getMsgMetas(j, metaIds)) {
                metas.set(id, mergeMsgMeta(metas.get(id), meta));
            }
        }
        const bestStatuses = chatStore.getBestStatusesByMsgIds?.(metaIds);
        if (bestStatuses && bestStatuses.size) {
            for (const [id, bestSt] of bestStatuses) {
                const prev = metas.get(id) || {};
                const mergedSt = pickBestStatus(prev.status, bestSt);
                if (mergedSt !== prev.status) metas.set(id, { ...prev, status: mergedSt });
            }
        }
        // Opening a chat marks it read → the sender sees blue ticks (and for @newsletter,
        // sends read-self + view receipts using both RAM and SQLite rows).
        markChatRead(jid, all, { dbRows: dbFill, metas });
        const dbSeqs = chatStore.getMsgSeqs?.(Array.from(metaJids), metaIds) || new Map();
        const mine = myDigits();
        const memDtos = list.map((m) => {
            const dto = slimMessage(m, metas.get(m?.key?.id), mine, { resolveName: resolveStubActorName });
            dto.seq = dbSeqs.get(dto.id) || store?.getSeq?.(dto.id) || 0;
            if (dto.system && dto.text) dto.text = normalizeStubNoticeText(dto.text);
            return dto;
        });
        const indexDtos = dbFill.map((r) => dbRowToDto(r, metas.get(r.id) || {}, mine));
        const dtos = sortMessageDtos(
            indexDtos.concat(memDtos).filter((d) => !d.hidden) // protocol rows are not shown; the target carries the state
        ).slice(-limit);
        const access = jid.endsWith('@g.us')
            ? await Promise.race([
                groupAccess(jid).catch(() => null),
                new Promise((resolve) => setTimeout(() => resolve(null), 400)),
            ])
            : null;
        const chanMeta = jid.endsWith('@newsletter') ? (preloadedChanMeta || getCachedChannelMeta(jid)) : null;
        applyDmStatusInference(dtos, canonJid);
        enrichQuotedNames(dtos, jids, canonJid, mine, chanMeta);
        // Fast-path budget: cached previews attach in 0ms; slow external sites finish
        // asynchronously in the background and push an SSE refresh without ever stalling chat open!
        const isNewsletterThread = jid.endsWith('@newsletter');
        let hydratedBeforeReply = false;
        const hydrateTask = Promise.all([
            hydrateGroupInvites(dtos).catch(() => {}),
            hydrateLinkPreviews(dtos, canonJid).catch(() => {}),
        ]).then(() => {
            if (hydratedBeforeReply) emitEvent('message', { jid: canonJid });
        });
        await Promise.race([
            hydrateTask,
            new Promise((resolve) => setTimeout(resolve, isNewsletterThread ? 60 : 80)),
        ]);
        hydratedBeforeReply = true;
        // Cursor = oldest message on screen. With nothing in memory, ask the
        // index for anything at all, so chats that only exist in SQLite still page.
        const cursorTs = dtos.length ? (dtos[0].ts || 0) : Number.MAX_SAFE_INTEGER;
        const cursorId = dtos.length ? dtos[0].id : '';
        const hasMore = all.length > list.length
            || (cursorTs > 0 && chatStore.pageBefore(jids, cursorTs, 1, cursorId).length > 0);
        const isDirectChat = !canonJid.endsWith('@g.us') && !canonJid.endsWith('@newsletter');
        if (isDirectChat && isBlockedChat(canonJid)) {
            // Re-verify against WhatsApp's authoritative blocklist (bounded to 450ms) so a
            // contact unblocked on the primary phone unlocks immediately when opened here.
            await Promise.race([
                refreshBlocklist(getSock(), { minIntervalMs: 10000 }).catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, 450)),
            ]);
        }
        const blocked = isDirectChat && isBlockedChat(canonJid);
        const isBusiness = isDirectChat && isBusinessChat(canonJid);
        const suspended = canonJid.endsWith('@g.us') && isSuspendedGroup(canonJid);
        let pendingRequestsCount = 0;
        if (jid.endsWith('@g.us') && access?.amAdmin && !suspended) {
            const pendingReqs = await Promise.race([
                getPendingJoinRequests(jid).catch(() => []),
                new Promise((resolve) => setTimeout(() => resolve([]), 250)),
            ]);
            pendingRequestsCount = Array.isArray(pendingReqs) ? pendingReqs.length : 0;
        }
        let channelInfo = null;
        if (chanMeta && (chanMeta.name || chanMeta.subscribers > 0 || chanMeta.role)) {
            channelInfo = {
                name: chanMeta.name || '',
                subscribers: chanMeta.subscribers || 0,
                role: chanMeta.role || '',
                canPost: !!chanMeta.canPost,
            };
        }
        let pinnedMessage = chatStore.getPinnedMsg?.(canonJid) || null;
        if (pinnedMessage && pinnedMessage.msgId && (!pinnedMessage.text || (canonJid.endsWith('@g.us') && !pinnedMessage.sender))) {
            const looked = lookupMessagePinInfo(canonJid, pinnedMessage.msgId);
            const nextText = pinnedMessage.text || looked.text || '';
            const nextSender = pinnedMessage.sender || looked.sender || '';
            if (nextText !== pinnedMessage.text || nextSender !== pinnedMessage.sender) {
                pinnedMessage = { ...pinnedMessage, text: nextText, sender: nextSender };
                chatStore.setPinnedMsg?.(canonJid, pinnedMessage);
            }
        }
        let contactAbout = '';
        if (isDirectChat && !blocked) {
            const cachedAbout = aboutCache.get(canonJid);
            if (cachedAbout && Date.now() - cachedAbout.ts < ABOUT_CACHE_TTL) {
                contactAbout = cachedAbout.about || '';
            } else {
                const sock = getSock();
                if (sock && typeof sock.fetchStatus === 'function') {
                    const p = fetchContactAbout(canonJid, sock);
                    let settled = false;
                    const fast = await Promise.race([
                        p.then((v) => { settled = true; return v || ''; }),
                        new Promise((resolve) => setTimeout(() => resolve(null), 80)),
                    ]);
                    if (fast !== null) {
                        contactAbout = fast;
                    } else {
                        contactAbout = cachedAbout?.about || '';
                        p.then((v) => {
                            if (!settled && v) emitEvent('presence', { jid: canonJid, about: v });
                        }).catch(() => {});
                    }
                }
            }
        }
        res.json({
            ok: true,
            jid,
            groupAccess: access ? {
                announce: access.announce,
                amAdmin: access.amAdmin,
                canSend: access.canSend,
                known: access.known,
                participantsPreview: access.participantsPreview || '',
            } : null,
            pendingRequestsCount,
            pinnedMessage,
            channelInfo,
            blocked,
            isBusiness,
            about: contactAbout,
            suspended,
            presence: getPresenceAny(jids),
            lastSeen: lastSeenAny(jids),
            messages: dtos,
            hasMore,
        });
    });

    // Zero-network local thread snapshot builder used by GET /api/chats/preload so the
    // browser can warm ALL chats in 1–3 ultra-fast batch requests without touching WhatsApp
    // read receipts or stalling on live presence/about IQs.
    function buildLocalThreadSnapshot(rawJid, limit = 35) {
        const jid = String(rawJid || '').trim();
        if (!JID_RE.test(jid)) return null;
        const jids = getJidMap().related(jid);
        const canonJid = canonicalChat(jid) || jid;
        const allowedJids = new Set(jids.map((x) => stripDeviceJid(x)).filter(Boolean));
        if (canonJid) allowedJids.add(stripDeviceJid(canonJid));

        const byId = new Map();
        for (const j of jids) {
            const msgs = store?.messages?.get(j);
            if (!msgs) continue;
            for (const m of msgs.values()) {
                if (m?.message?.reactionMessage) continue;
                const mRemote = stripDeviceJid(m?.key?.remoteJid || '');
                if (mRemote && !allowedJids.has(mRemote) && !allowedJids.has(canonicalChat(mRemote))) continue;
                if (m?.key?.id && !byId.has(m.key.id)) byId.set(m.key.id, m);
            }
        }
        const all = Array.from(byId.values()).sort((a, b) => {
            const dt = (msgTs(a) || 0) - (msgTs(b) || 0);
            if (dt !== 0) return dt;
            const sa = store?.getSeq?.(a?.key?.id) || 0;
            const sb = store?.getSeq?.(b?.key?.id) || 0;
            return (sa > 0 && sb > 0 && sa !== sb) ? (sa - sb) : 0;
        });
        const list = all.slice(-limit);
        const memIds = new Set(all.map((m) => m?.key?.id));
        const dbFill = chatStore.pageBefore(jids, Number.MAX_SAFE_INTEGER, limit)
            .filter((r) => !memIds.has(r.id));

        const metas = new Map();
        const metaIds = list.map((m) => m?.key?.id).concat(dbFill.map((r) => r.id)).filter(Boolean);
        const metaJids = new Set(jids);
        for (const m of list) {
            if (m?.key?.remoteJid) {
                metaJids.add(String(m.key.remoteJid));
                metaJids.add(stripDeviceJid(m.key.remoteJid));
            }
            if (m?.key?.remoteJidAlt && isSafeRemoteJidAlt(m.key)) {
                metaJids.add(String(m.key.remoteJidAlt));
                metaJids.add(stripDeviceJid(m.key.remoteJidAlt));
            }
        }
        for (const j of metaJids) {
            for (const [id, meta] of chatStore.getMsgMetas(j, metaIds)) {
                metas.set(id, mergeMsgMeta(metas.get(id), meta));
            }
        }
        const bestStatuses = chatStore.getBestStatusesByMsgIds?.(metaIds);
        if (bestStatuses && bestStatuses.size) {
            for (const [id, bestSt] of bestStatuses) {
                const prev = metas.get(id) || {};
                const mergedSt = pickBestStatus(prev.status, bestSt);
                if (mergedSt !== prev.status) metas.set(id, { ...prev, status: mergedSt });
            }
        }
        const dbSeqs = chatStore.getMsgSeqs?.(Array.from(metaJids), metaIds) || new Map();
        const mine = myDigits();
        const memDtos = list.map((m) => {
            const dto = slimMessage(m, metas.get(m?.key?.id), mine, { resolveName: resolveStubActorName });
            dto.seq = dbSeqs.get(dto.id) || store?.getSeq?.(dto.id) || 0;
            if (dto.system && dto.text) dto.text = normalizeStubNoticeText(dto.text);
            return dto;
        });
        const indexDtos = dbFill.map((r) => dbRowToDto(r, metas.get(r.id) || {}, mine));
        const dtos = sortMessageDtos(
            indexDtos.concat(memDtos).filter((d) => !d.hidden)
        ).slice(-limit);
        const chanMeta = jid.endsWith('@newsletter') ? getCachedChannelMeta(jid) : null;
        applyDmStatusInference(dtos, canonJid);
        enrichQuotedNames(dtos, jids, canonJid, mine, chanMeta);

        const cursorTs = dtos.length ? (dtos[0].ts || 0) : Number.MAX_SAFE_INTEGER;
        const cursorId = dtos.length ? dtos[0].id : '';
        const hasMore = all.length > list.length
            || (cursorTs > 0 && chatStore.pageBefore(jids, cursorTs, 1, cursorId).length > 0);
        const isDirectChat = !canonJid.endsWith('@g.us') && !canonJid.endsWith('@newsletter');
        const blocked = isDirectChat && isBlockedChat(canonJid);
        const isBusiness = isDirectChat && isBusinessChat(canonJid);
        const suspended = canonJid.endsWith('@g.us') && isSuspendedGroup(canonJid);
        const cachedAccess = jid.endsWith('@g.us') ? (groupAccessCache.get(jid)?.value || null) : null;
        const cachedAbout = (isDirectChat && !blocked) ? (aboutCache.get(canonJid)?.about || '') : '';
        const pinnedMessage = chatStore.getPinnedMsg?.(canonJid) || null;
        const channelInfo = (chanMeta && (chanMeta.name || chanMeta.subscribers > 0 || chanMeta.role))
            ? { name: chanMeta.name || '', subscribers: chanMeta.subscribers || 0, role: chanMeta.role || '', canPost: !!chanMeta.canPost }
            : null;
        return {
            jid: canonJid,
            messages: dtos,
            hasMore,
            blocked,
            isBusiness,
            about: cachedAbout,
            suspended,
            pinnedMessage,
            pendingRequestsCount: 0,
            channelInfo,
            groupAccess: cachedAccess ? {
                announce: cachedAccess.announce,
                amAdmin: cachedAccess.amAdmin,
                canSend: cachedAccess.canSend,
                known: cachedAccess.known,
                participantsPreview: cachedAccess.participantsPreview || '',
            } : null,
            presence: getPresenceAny(jids),
            lastSeen: lastSeenAny(jids),
        };
    }

    // Batch thread preloader: warms up to 60 chats per request in ~10ms from local RAM/SQLite
    // so tapping ANY chat opens its messages in 0ms with zero black-wallpaper skeleton wait!
    app.get('/api/chats/preload', requireAuth, (req, res) => {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 35, 5), 60);
        const rawJids = String(req.query.jids || '').trim();
        let targetJids = [];
        if (rawJids) {
            targetJids = Array.from(new Set(
                rawJids.split(',').map((s) => s.trim()).filter((s) => JID_RE.test(s))
            )).slice(0, 60);
        } else {
            const count = Math.min(Math.max(parseInt(req.query.count, 10) || 35, 1), 60);
            const fromDb = (chatStore.chatList?.(count * 2) || [])
                .map((c) => canonicalChat(c.jid))
                .filter((j) => j && JID_RE.test(j) && j !== 'status@broadcast' && !j.endsWith('@broadcast') && !isIsolatedBotJid(j));
            const seen = new Set();
            for (const j of fromDb) {
                if (seen.has(j)) continue;
                seen.add(j);
                targetJids.push(j);
                if (targetJids.length >= count) break;
            }
            if (targetJids.length < count && store?.messages) {
                for (const j of store.messages.keys()) {
                    if (!j || j === 'status@broadcast' || j.endsWith('@broadcast') || isIsolatedBotJid(j)) continue;
                    const c = canonicalChat(j);
                    if (!c || !JID_RE.test(c) || seen.has(c)) continue;
                    seen.add(c);
                    targetJids.push(c);
                    if (targetJids.length >= count) break;
                }
            }
        }
        const threads = {};
        for (const j of targetJids) {
            try {
                const snap = buildLocalThreadSnapshot(j, limit);
                if (snap) threads[j] = snap;
            } catch (_) {}
        }
        res.json({ ok: true, threads });
    });

    // Lightweight 1ms read-receipt trigger used when a live SSE message arrives directly
    // inside the user's currently open chat (avoids a full 200-message /api/messages refetch!).
    app.post('/api/chat/read', requireAuth, jsonParser, (req, res) => {
        const jid = String(req.body?.jid || '').trim();
        if (!JID_RE.test(jid)) {
            return res.status(400).json({ ok: false, error: 'invalid jid' });
        }
        const jids = getJidMap().related(jid);
        const all = [];
        for (const j of jids) {
            const msgs = store?.messages?.get(j);
            if (!msgs) continue;
            for (const m of msgs.values()) {
                if (m?.key && !m.key.fromMe && !m.message?.reactionMessage) all.push(m);
            }
        }
        const dbFill = jid.endsWith('@newsletter') ? chatStore.pageBefore([jid], Number.MAX_SAFE_INTEGER, 30) : [];
        const metas = jid.endsWith('@newsletter') ? chatStore.getMsgMetas(jid, dbFill.map((r) => r.id)) : null;
        markChatRead(jid, all.slice(-50), { dbRows: dbFill, metas });
        res.json({ ok: true });
    });

    app.get('/api/search', requireAuth, (req, res) => {
        const q = String(req.query.q || '').trim();
        if (!q) return res.status(400).json({ ok: false, error: 'empty query' });
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
        const seen = new Set();
        const results = [];
        const scopeRaw = req.query.jid ? String(req.query.jid) : '';
        if (scopeRaw && !JID_RE.test(scopeRaw)) return res.status(400).json({ ok: false, error: 'invalid jid' });
        const scope = scopeRaw ? getJidMap().related(getJidMap().canonical(scopeRaw)) : null;
        for (const r of chatStore.search(q, limit, scope)) {
            // LID ↔ PN: show one canonical chat per person.
            const cj = getJidMap().canonical(r.chatJid);
            const key = `${cj}|${r.msgId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            results.push({
                ...r,
                chatJid: cj,
                chatName: chatDisplayName(cj, { pushName: r.pushName }) || cj.split('@')[0],
                isGroup: cj.endsWith('@g.us'),
            });
        }
        refreshGroupNames(results.slice(0, MAX_GROUP_NAME_FETCHES));
        res.json({ ok: true, q, results });
    });

    app.get('/api/media', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        const msgId = String(req.query.id || '');
        if (!JID_RE.test(jid) && jid !== 'status@broadcast' && jid !== 'channel_status@broadcast') {
            return res.status(400).json({ ok: false, error: 'invalid jid' });
        }
        if (!MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid id' });
        try {
            const media = await resolveMedia(jid, msgId);
            if (media.error) return res.status(media.error).json({ ok: false, error: media.message });
            res.setHeader('Content-Type', media.mime);
            const isDownload = req.query.download === '1' || req.query.download === 'true';
            if (isDownload) {
                const extMap = {
                    'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png',
                    'image/webp': 'webp', 'image/gif': 'gif',
                    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
                    'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
                    'audio/aac': 'aac', 'audio/webm': 'webm',
                };
                const baseMime = String(media.mime || '').split(';')[0].trim().toLowerCase();
                const ext = extMap[baseMime] || (media.kind === 'video' ? 'mp4' : media.kind === 'audio' ? 'ogg' : 'jpg');
                const rawName = String(req.query.name || media.fileName || `status-${msgId}`)
                    .replace(/[^a-zA-Z0-9._ -]/g, '_')
                    .replace(/\s+/g, '_')
                    .slice(0, 80)
                    .trim() || `status-${msgId}`;
                const safeName = /\.[a-z0-9]{2,5}$/i.test(rawName) ? rawName : `${rawName}.${ext}`;
                res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
            } else if (media.kind === 'document' && media.fileName) {
                const safeName = String(media.fileName).replace(/["\\]/g, '_');
                res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
            } else {
                res.setHeader('Content-Disposition', 'inline');
            }
            res.setHeader('Cache-Control', 'private, max-age=3600');
            sendWithRange(req, res, media.buf);
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Real 64-bar audio waveform endpoint for voice notes whose WhatsApp protobuf
    // omitted audioMessage.waveform (or on browsers like iOS Safari without native
    // OGG/Opus Web Audio decodeAudioData). Persists the computed waveform in SQLite
    // msg meta so every subsequent load serves it in 0ms directly inside /api/messages.
    const waveformInFlight = new Map();
    app.get('/api/waveform', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        const msgId = String(req.query.id || '');
        if (!JID_RE.test(jid) && jid !== 'status@broadcast' && jid !== 'channel_status@broadcast') {
            return res.status(400).json({ ok: false, error: 'invalid jid' });
        }
        if (!MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid id' });
        const canon = canonicalChat(jid);
        const key = `${canon}|${msgId}`;
        try {
            // 1) Fast path: check SQLite msg meta first (0ms)
            for (const rj of getJidMap().related(jid)) {
                const metas = chatStore.getMsgMetas(rj, [msgId]);
                const saved = extractWaveform(metas.get(msgId)?.waveform);
                if (saved && saved.length) {
                    res.setHeader('Cache-Control', 'private, max-age=86400');
                    return res.json({ ok: true, waveform: saved });
                }
            }
            // 2) Fast path: check stored raw protobuf audioMessage.waveform (0ms)
            for (const rj of getJidMap().related(jid)) {
                const raw = chatStore.getRaw(rj, msgId);
                const inner = raw?.message ? unwrapMessage(raw.message) : null;
                const wf = extractWaveform(inner?.audioMessage?.waveform);
                if (wf && wf.length) {
                    res.setHeader('Cache-Control', 'private, max-age=86400');
                    return res.json({ ok: true, waveform: wf });
                }
            }
            // 3) Compute from the real audio bytes via ffmpeg (deduped in-flight)
            let task = waveformInFlight.get(key);
            if (!task) {
                task = (async () => {
                    const media = await resolveMedia(jid, msgId);
                    if (media.error || !media.buf) return null;
                    const wf = await extractWaveformFromAudioBuf(media.buf);
                    if (wf && wf.length) {
                        try { chatStore.setMsgMeta(canon, msgId, { waveform: wf }); } catch (_) {}
                    }
                    return wf;
                })().finally(() => waveformInFlight.delete(key));
                waveformInFlight.set(key, task);
            }
            const waveform = await task;
            if (!waveform || !waveform.length) {
                return res.status(404).json({ ok: false, error: 'waveform unavailable' });
            }
            res.setHeader('Cache-Control', 'private, max-age=86400');
            res.json({ ok: true, waveform });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.get('/api/avatar', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
        const size = req.query.size === 'full' ? 'full' : 'preview';
        const force = req.query.refresh === '1' || req.query.refresh === 'true';
        const isNewsletter = jid.endsWith('@newsletter');
        try {
            const avatar = await resolveAvatar(jid, { size, force });
            if (!avatar || !avatar.buf) {
                // Never cache a channel 404 for 1 hour in browser HTTP cache — channel
                // metadata/pictures may still be warming asynchronously.
                res.setHeader('Cache-Control', isNewsletter ? 'private, no-store' : 'private, max-age=300');
                return res.status(404).send('no avatar');
            }
            const etag = avatar.etag || avatarEtag(avatar.buf);
            res.setHeader('ETag', etag);
            res.setHeader('Cache-Control', 'private, max-age=86400, stale-while-revalidate=604800');
            res.setHeader('Vary', 'Cookie');
            const inm = String(req.headers['if-none-match'] || '').trim();
            if (inm && inm.split(',').some((t) => t.trim() === etag || t.trim() === '*')) {
                return res.status(304).end();
            }
            res.setHeader('Content-Type', avatar.mime);
            res.send(avatar.buf);
        } catch (e) {
            res.setHeader('Cache-Control', 'private, no-store');
            res.status(404).send('no avatar');
        }
    });

    app.post('/api/typing', requireAuth, jsonParser, async (req, res) => {
        const { jid, composing } = req.body || {};
        if (typeof jid !== 'string' || !JID_RE.test(jid)) {
            return res.status(400).json({ ok: false, error: 'invalid jid' });
        }
        const sock = getSock();
        if (!sock || typeof sock.sendPresenceUpdate !== 'function') {
            return res.status(503).json({ ok: false, error: 'bot is not connected' });
        }
        try {
            await sock.sendPresenceUpdate(composing ? 'composing' : 'paused', jid);
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.post('/api/react', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId, emoji } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) {
                return res.status(400).json({ ok: false, error: 'invalid msgId' });
            }
            if (typeof emoji !== 'string' || emoji.length > 32) {
                return res.status(400).json({ ok: false, error: 'invalid emoji' });
            }
            const text = normalizeReactionEmoji(emoji);
            if (text && (Array.from(text).length > 8 || !/\S/.test(text))) {
                return res.status(400).json({ ok: false, error: 'invalid emoji' });
            }
            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            if (jid.endsWith('@newsletter')) {
                const found = findStored(jid, msgId);
                const curMeta = chatStore.getMsgMeta(jid, msgId) || {};
                const rawSrv = found?.msg?.key?.server_id
                    || (found?.msg?.newsletterServerId ? toLongNumber(found.msg.newsletterServerId) : null)
                    || curMeta.serverId
                    || (/^\d+$/.test(msgId) ? msgId : null);
                const serverId = rawSrv ? String(rawSrv) : null;
                if (serverId && typeof sock.newsletterReactMessage === 'function') {
                    await sock.newsletterReactMessage(jid, serverId, text || undefined);
                } else if (found?.msg?.key) {
                    await sock.sendMessage(jid, { react: { text, key: { ...found.msg.key, ...(serverId ? { server_id: serverId } : {}) } } });
                } else {
                    return res.status(404).json({ ok: false, error: 'channel message server id unavailable — reopen channel to sync' });
                }
                const prevMy = normalizeReactionEmoji(typeof curMeta.myChannelReaction === 'string' ? curMeta.myChannelReaction : '');
                let nextList = Array.isArray(curMeta.channelReactions) ? curMeta.channelReactions.slice() : [];
                if (prevMy && prevMy !== text) {
                    nextList = applyChannelReactionDelta(nextList, prevMy, -1, { absolute: false, myEmoji: text || null });
                }
                if (text && text !== prevMy) {
                    nextList = applyChannelReactionDelta(nextList, text, 1, { absolute: false, myEmoji: text });
                } else if (!text && prevMy) {
                    nextList = applyChannelReactionDelta(nextList, prevMy, -1, { absolute: false, myEmoji: null });
                } else if (text === prevMy) {
                    nextList = applyChannelReactionDelta(nextList, '', 0, { absolute: false, myEmoji: text });
                }
                const nextMeta = {
                    ...(serverId ? { serverId } : {}),
                    channelReactions: nextList,
                    myChannelReaction: text || '',
                };
                chatStore.setMsgMeta(jid, msgId, nextMeta);
                emitEvent('message', { jid });
                return res.json({
                    ok: true,
                    id: msgId,
                    reactions: formatMetaReactions(nextMeta),
                });
            }
            // Recent store first, then the SQLite index (empty recent store after a restart).
            const found = findStored(jid, msgId);
            if (!found) {
                return res.status(404).json({ ok: false, error: 'message not in recent store' });
            }
            // An empty emoji removes our reaction (WhatsApp semantics).
            await sock.sendMessage(found.msg.key.remoteJid, { react: { text, key: found.msg.key } });
            const canonReact = canonicalChat(found.msg.key.remoteJid || jid);
            const reactions = applyReactionUpdate(canonReact, msgId, text, 'me', { fromMe: true });
            emitEvent('message', { jid: canonReact });
            res.json({
                ok: true,
                id: msgId,
                reactions: reactions.map((r) => ({ emoji: r.emoji, count: r.senders.length, byMe: r.senders.includes('me') })),
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Detailed list of who reacted to a message (for the WhatsApp-style reactions popup).
    app.get('/api/reactions', requireAuth, (req, res) => {
        try {
            const jid = String(req.query.jid || '');
            const msgId = String(req.query.msgId || '');
            if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (!MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });

            const canon = canonicalChat(jid);
            if (canon.endsWith('@newsletter')) {
                const meta = chatStore.getMsgMeta(canon, msgId) || {};
                const counts = formatMetaReactions(meta);
                const total = counts.reduce((acc, r) => acc + (r.count || 0), 0);
                return res.json({ ok: true, isChannel: true, total, counts, reactors: [] });
            }
            const related = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
            const mine = myDigits();
            const myJid = myPnJid() || myLidJid() || '';

            const activeStatusMap = buildActiveStatusMap(Date.now() - STATUS_WINDOW_MS);

            // Collect raw reaction buckets across related chat aliases (and fallback to in-memory msg.reactions).
            let rawList = [];
            for (const rj of related) {
                const meta = chatStore.getMsgMeta(rj, msgId);
                if (Array.isArray(meta?.reactions) && meta.reactions.length) {
                    rawList = meta.reactions;
                    break;
                }
            }
            if (!rawList.length) {
                const found = findStored(jid, msgId);
                const embedded = found?.msg?.reactions;
                if (Array.isArray(embedded) && embedded.length) {
                    const map = new Map();
                    for (const er of embedded) {
                        const em = normalizeReactionEmoji(typeof er?.text === 'string' ? er.text : '');
                        if (!em) continue;
                        const s = reactionSender(er.key);
                        if (!map.has(em)) map.set(em, []);
                        map.get(em).push(s);
                    }
                    rawList = Array.from(map.entries()).map(([emoji, senders]) => ({ emoji, senders }));
                }
            }

            // Deduplicate reactors across legacy LID/PN/me forms and resolve names/avatars.
            const seenReactor = new Set();
            const reactors = [];
            const emojiMap = new Map(); // emoji -> { emoji, count, byMe }

            for (const bucket of rawList) {
                const emoji = typeof bucket?.emoji === 'string' ? bucket.emoji.trim() : '';
                if (!emoji) continue;
                for (const rawSender of (bucket.senders || [])) {
                    const sStr = String(rawSender || '').trim();
                    if (!sStr) continue;
                    const fromMe = sStr === 'me' || (digits(sStr) && mine.has(digits(sStr)));
                    const resolvedJid = fromMe ? myJid : (canonicalChat(sStr) || sStr);
                    const dedupeKey = fromMe ? 'me' : (resolvedJid || sStr);
                    if (seenReactor.has(dedupeKey)) continue;
                    seenReactor.add(dedupeKey);

                    let name = 'You';
                    let isPush = false;
                    let phone = '';
                    let hasStatus = false;
                    let statusViewed = false;
                    let statusCount = 0;
                    let statusUnread = 0;
                    let statusSegments = null;
                    if (!fromMe) {
                        if (resolvedJid && resolvedJid !== 'unknown' && !resolvedJid.endsWith('@g.us')) {
                            const info = resolveGroupSenderInfo(resolvedJid, '');
                            name = info.name || formatPhonePretty(digits(resolvedJid)) || resolvedJid.split('@')[0];
                            isPush = !!info.isPush;
                            phone = info.phonePretty || (resolvedJid.endsWith('@s.whatsapp.net') ? formatPhonePretty(digits(resolvedJid)) : '');
                            const st = activeStatusMap.get(canonicalChat(resolvedJid));
                            hasStatus = !!st;
                            statusViewed = hasStatus && st.unread === 0;
                            statusCount = hasStatus ? (st.count || 1) : 0;
                            statusUnread = hasStatus ? (st.unread || 0) : 0;
                            statusSegments = hasStatus ? (st.segments || null) : null;
                        } else {
                            name = 'Participant';
                        }
                    }

                    reactors.push({
                        emoji,
                        fromMe,
                        jid: resolvedJid,
                        name,
                        isPush,
                        phone: (!fromMe && phone && phone !== name) ? phone : '',
                        hasStatus,
                        statusViewed,
                        statusCount,
                        statusUnread,
                        statusSegments,
                    });

                    const cur = emojiMap.get(emoji) || { emoji, count: 0, byMe: false };
                    cur.count++;
                    if (fromMe) cur.byMe = true;
                    emojiMap.set(emoji, cur);
                }
            }

            // WhatsApp order: You first, then alphabetical by display name.
            reactors.sort((a, b) => {
                if (a.fromMe !== b.fromMe) return a.fromMe ? -1 : 1;
                return String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
            });

            const counts = Array.from(emojiMap.values()).sort((a, b) => b.count - a.count);
            res.json({
                ok: true,
                msgId,
                total: reactors.length,
                counts,
                reactors,
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Find a message we hold in memory, under either address of its chat.
    function findStored(jid, msgId) {
        for (const j of getJidMap().related(String(jid))) {
            const msg = store?.messages?.get(j)?.get(String(msgId));
            if (msg) return { msg, chat: j };
        }
        // Last resort in memory: the id alone (WhatsApp message ids are unique), for
        // protocol keys that name a chat address we do not store the message under.
        if (store?.messages instanceof Map) {
            for (const [chatKey, byId] of store.messages) {
                const msg = byId?.get?.(String(msgId));
                if (msg) return { msg, chat: chatKey };
            }
        }
        // After a restart the recent in-memory store is empty: recover the full raw
        // protobuf from SQLite FIRST so replies to stickers/media quote the real message
        // (never falling back to synthetic `{ conversation: '🩹 Sticker' }` text!).
        for (const j of getJidMap().related(String(jid))) {
            const raw = chatStore.getRaw?.(j, msgId);
            if (raw && raw.message) return { msg: raw, chat: j };
        }
        // Last resort when no raw protobuf exists: synthesize a clean quote from the index.
        for (const j of getJidMap().related(String(jid))) {
            const row = chatStore.getIndexed(j, msgId);
            if (row) return { msg: quoteFromIndex(row), chat: row.chatJid };
        }
        return null;
    }

    // Build the minimal WhatsApp message shape a quote needs (id, sender, text/media).
    function quoteFromIndex(row) {
        const isGroup = String(row.chatJid).endsWith('@g.us');
        const rawText = String(row.text || '');
        let message;
        if (/^🩹\s*Sticker(?:\s+pack)?(?::\s*(.*))?$/iu.test(rawText)) {
            message = { stickerMessage: {} };
        } else if (/^🖼️\s*(?:Photo|Album)(?::\s*(.*))?$/iu.test(rawText)) {
            const cap = rawText.replace(/^🖼️\s*(?:Photo|Album)(?::\s*)?/iu, '').trim();
            message = { imageMessage: cap ? { caption: cap } : {} };
        } else if (/^🎬\s*(?:Video note|Video)(?::\s*(.*))?$/iu.test(rawText)) {
            const cap = rawText.replace(/^🎬\s*(?:Video note|Video)(?::\s*)?/iu, '').trim();
            message = { videoMessage: cap ? { caption: cap } : {} };
        } else if (/^🎵\s*(?:Voice message|Audio)(?::\s*(.*))?$/iu.test(rawText)) {
            message = { audioMessage: { ptt: /Voice message/i.test(rawText) } };
        } else if (/^📄\s*Document(?::\s*(.*))?$/iu.test(rawText)) {
            const fn = rawText.replace(/^📄\s*Document(?::\s*)?/iu, '').trim();
            message = { documentMessage: fn ? { fileName: fn } : {} };
        } else {
            const cleaned = rawText
                .replace(/^(?:🩹|🖼️|🎬|🎵|📄|📍|👤|📊|①|◎)\s*/u, '')
                .trim();
            message = { conversation: cleaned || rawText };
        }
        return {
            key: {
                remoteJid: row.chatJid,
                id: row.id,
                fromMe: row.fromMe,
                ...(isGroup && row.sender ? { participant: row.sender } : {}),
            },
            message,
            messageTimestamp: Math.floor((row.ts || 0) / 1000),
            pushName: row.fromMe ? '' : (chatStore.phonebookName(row.sender) || ''),
        };
    }

    function resolveQuotedTarget(jid, quotedMsgId, quotedAbout, { strictMissing = false } = {}) {
        if (quotedMsgId != null) {
            if (typeof quotedMsgId !== 'string' || !MSG_ID_RE.test(quotedMsgId)) {
                return { errorStatus: 400, error: 'invalid quotedMsgId' };
            }
            const found = findStored(jid, quotedMsgId);
            if (!found && strictMissing) {
                return { errorStatus: 404, error: 'quoted message not in recent store' };
            }
            return { quoted: found ? found.msg : null };
        }
        if (typeof quotedAbout === 'string' && quotedAbout.trim()) {
            const cleanAbout = quotedAbout.trim().slice(0, 500);
            const targetJid = canonicalChat(jid) || jid;
            return {
                quoted: {
                    key: {
                        remoteJid: targetJid,
                        fromMe: false,
                        id: `ABOUT-${crypto.randomBytes(8).toString('hex').toUpperCase()}`,
                    },
                    message: { conversation: cleanAbout },
                },
            };
        }
        return { quoted: null };
    }

    function afterOutgoing(jid, sent) {
        const canon = canonicalChat(jid);
        try { store?.storeMessage?.(canon || jid, sent, getJidMap().related(canon || jid)); } catch (_) {}
        try {
            if (canon && sent?.key?.remoteJid && sent.key.remoteJid !== canon) {
                chatStore.logMessage({ ...sent, key: { ...sent.key, remoteJid: canon } });
            } else {
                chatStore.logMessage(sent);
            }
        } catch (_) {}
        try {
            const msgId = sent?.key?.id;
            const initialStatus = ownChatLabel(canon) ? STATUS.READ : STATUS.SERVER_ACK;
            const bestAlready = msgId ? chatStore.getBestStatusByMsgId?.(msgId) : null;
            recordStatusMeta(canon, msgId, pickBestStatus(initialStatus, bestAlready));
        } catch (_) {}
        emitEvent('message', { jid: canon });
    }

    // Voice note: browser recording → OGG/Opus + duration + 64-bar waveform.
    app.post('/api/voice', requireAuth, sendParser, async (req, res) => {
        try {
            const { jid, audio, quotedMsgId, quotedAbout } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (typeof audio !== 'string' || !audio) {
                return res.status(400).json({ ok: false, error: 'missing audio' });
            }
            if (await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            const buf = Buffer.from(audio, 'base64');
            if (!buf.length || buf.length > MAX_VOICE_BYTES) {
                return res.status(400).json({ ok: false, error: `voice note too large (max ${MAX_VOICE_BYTES / 1024 / 1024}MB)` });
            }
            const qRes = resolveQuotedTarget(jid, quotedMsgId, quotedAbout, { strictMissing: true });
            if (qRes.error) return res.status(qRes.errorStatus === 404 ? 400 : qRes.errorStatus).json({ ok: false, error: qRes.error });
            const quoted = qRes.quoted;
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            let conv;
            try {
                conv = await convertAudio(buf);
            } catch (_) {
                return res.status(500).json({ ok: false, error: 'could not convert audio (is ffmpeg installed?)' });
            }
            const seconds = Math.max(1, Math.round(conv.pcm.length / 2 / 16000));
            const waveform = waveformFromPcm(conv.pcm);
            const waveformArr = Array.from(waveform);
            const sent = await sendVoice(sock, jid, conv.opus, { seconds, waveform, quoted });
            afterOutgoing(jid, sent);
            if (sent?.key?.id) {
                try { chatStore.setMsgMeta(canonicalChat(jid), String(sent.key.id), { waveform: waveformArr }); } catch (_) {}
            }
            if (sent?.key?.id && Buffer.isBuffer(conv.opus) && conv.opus.length) {
                cacheMedia(`${canonicalChat(jid)}|${sent.key.id}`, {
                    buf: conv.opus,
                    size: conv.opus.length,
                    mime: 'audio/ogg; codecs=opus',
                    fileName: `voice-${sent.key.id}.ogg`,
                    kind: 'audio',
                    ts: Date.now(),
                });
            }
            res.json({ ok: true, id: sent?.key?.id || null, seconds, waveform: waveformArr });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Delete message: supports BOTH "Delete for everyone" (`everyone: true`, own messages
    // within 48h) AND "Delete for me" (`everyone: false`, works on ANY message — incoming,
    // outgoing, older than 48h, history, or already-deleted stub — and syncs via WhatsApp
    // app-state `chatModify({ deleteForMe })`).
    app.post('/api/delete', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId, everyone } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });
            const forEveryone = everyone !== false;
            const found = findStored(jid, msgId);

            if (!forEveryone) {
                const sock = getSock();
                const targetJid = found?.msg?.key?.remoteJid || jid;
                if (sock && typeof sock.chatModify === 'function' && found?.msg?.key) {
                    const tsSec = Math.floor((msgTs(found.msg) || Date.now()) / 1000);
                    try {
                        await sock.chatModify({
                            deleteForMe: {
                                deleteMedia: true,
                                key: found.msg.key,
                                timestamp: tsSec,
                            },
                        }, targetJid);
                    } catch (_) {
                        // Still remove locally even if WhatsApp app-state sync fails for an old/stub msg.
                    }
                }
                removeDeletedForMe(targetJid, msgId, [jid, found?.chat]);
                return res.json({ ok: true, mode: 'me' });
            }

            if (!found) return res.status(404).json({ ok: false, error: 'message not in recent store' });
            const hours = (Date.now() - msgTs(found.msg)) / 3600000;
            if (found.msg.key.fromMe && hours > 48) {
                return res.status(400).json({ ok: false, error: 'delete for everyone is only allowed within 48 hours' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            await sock.sendMessage(found.msg.key.remoteJid, { delete: found.msg.key });
            markDeletedEverywhere(found.msg.key);
            const canon = canonicalChat(found.msg.key.remoteJid || jid);
            emitEvent('message', { jid: canon });
            emitEvent('chats', {});
            res.json({ ok: true, mode: 'everyone' });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Pin / unpin for everyone. WhatsApp keeps a pin for a fixed time; 24 hours here.
    app.post('/api/pin', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId, pin, time } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });
            if (typeof pin !== 'boolean') return res.status(400).json({ ok: false, error: 'pin must be true or false' });
            const found = findStored(jid, msgId);
            if (!found) return res.status(404).json({ ok: false, error: 'message not in recent store' });
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const ALLOWED_DURATIONS = new Set([86400, 604800, 2592000]);
            const durationSec = ALLOWED_DURATIONS.has(Number(time)) ? Number(time) : 604800;
            // Exact JuneX-baileys `AnyMessageContent` shape: `{ pin: WAMessageKey, type: 1|2, time?: secs }`.
            await sock.sendMessage(found.msg.key.remoteJid, pin
                ? { pin: found.msg.key, type: 1, time: durationSec }
                : { pin: found.msg.key, type: 2 }
            );
            const canonPin = canonicalChat(found.msg.key.remoteJid);
            if (pin) {
                const text = String(messageText(found.msg, { resolveName: resolveStubActorName }) || '').slice(0, 240);
                const sender = resolvePinSenderLabel(canonPin, found.msg);
                chatStore.setPinnedMsg?.(canonPin, {
                    msgId,
                    sender,
                    text,
                    ts: Date.now(),
                    expiresTs: Date.now() + durationSec * 1000,
                });
            } else {
                chatStore.clearPinnedMsg?.(canonPin, msgId);
            }
            emitEvent('message', { jid: canonPin });
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Accept a WhatsApp group invite link (`chat.whatsapp.com/<code>`) from a Group invite card.
    app.post('/api/group/join', requireAuth, jsonParser, async (req, res) => {
        try {
            const code = String(req.body?.code || '').trim();
            if (!/^[A-Za-z0-9]{15,30}$/.test(code)) {
                return res.status(400).json({ ok: false, error: 'invalid invite code' });
            }
            const sock = getSock();
            if (!sock || typeof sock.groupAcceptInvite !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const joinedJid = await withTimeout(sock.groupAcceptInvite(code), 10000);
            let name = '';
            if (joinedJid && typeof sock.groupMetadata === 'function') {
                try {
                    const meta = await withTimeout(sock.groupMetadata(joinedJid), 4000);
                    if (meta) {
                        handleGroups([meta], 'join');
                        name = cleanDisplayName(meta.subject || '') || '';
                    }
                } catch (_) {}
            }
            emitEvent('chats', { jid: joinedJid || '', action: 'join' });
            res.json({ ok: true, jid: joinedJid || null, name });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || 'Could not join group' });
        }
    });

    // Builds the lastMessages entry chatModify needs, or null when a field is missing.
    function lastMessageForSync(chatJid, id, fromMe, participant, tsMs) {
        if (!chatJid || !id || typeof fromMe !== 'boolean' || !tsMs || !Number.isFinite(Number(tsMs))) return null;
        const idStr = String(id).trim();
        // Never send synthetic local-only IDs (call logs / system placeholders) to WhatsApp app-state sync.
        if (!idStr || /^(call_|sys_|local_)/i.test(idStr)) return null;
        const sec = Math.floor(Number(tsMs) / 1000);
        if (!Number.isFinite(sec) || sec <= 0) return null;
        const isGroup = String(chatJid).endsWith('@g.us');
        if (isGroup && !fromMe && !participant) return null;
        const key = { remoteJid: String(chatJid), id: idStr, fromMe };
        // Only attach participant on incoming group messages (WhatsApp rejects participant on 1:1 DMs).
        if (isGroup && !fromMe && participant) key.participant = String(participant);
        return [{ key, messageTimestamp: sec }];
    }

    // Calls tab: newest first, with canonical peer JIDs, names, group flag, and status rings.
    app.get('/api/calls', requireAuth, (req, res) => {
        ensureCallsRepaired();
        // Soft background refresh from WhatsApp's `regular` App-State collection if stale.
        if (getSock() && (!callLogsSyncedAt || (Date.now() - callLogsSyncedAt) > 60000)) {
            syncCallLogsFromWhatsApp(getSock()).catch(() => {});
        }
        const mine = myDigits();
        const activeStatusMap = buildActiveStatusMap(Date.now() - STATUS_WINDOW_MS);
        const rows = [];
        const seen = new Set();
        for (const c of chatStore.listCalls(300)) {
            const canon = canonicalChat(c.jid) || c.jid;
            if (!canon || canon === 'status@broadcast' || canon.endsWith('@newsletter')) continue;
            // You cannot call yourself — filter out any legacy mirror rows attributed to self-chat.
            if (mine.size && mine.has(digits(canon))) continue;
            if (seen.has(c.id)) continue;
            seen.add(c.id);
            const isGroup = canon.endsWith('@g.us');
            let name = '';
            try { name = chatDisplayName(canon, null) || ''; } catch (_) {}
            if (!name && !isGroup && canon.endsWith('@s.whatsapp.net')) {
                name = formatPhonePretty(digits(canon));
            }
            // A call still "ringing" after 3 minutes never got a final event from WhatsApp.
            const outcome = c.outcome === 'ringing' && Date.now() - c.ts > 3 * 60 * 1000 ? 'ended' : c.outcome;
            const st = !isGroup ? activeStatusMap.get(canon) : null;
            rows.push({
                ...c,
                jid: canon,
                isGroup,
                outcome,
                name: name || canon.split('@')[0],
                number: canon.split('@')[0],
                hasStatus: !!st,
                statusViewed: !!st && st.unread === 0,
                statusCount: st ? (st.count || 1) : 0,
                statusUnread: st ? (st.unread || 0) : 0,
                statusSegments: st ? (st.segments || null) : null,
            });
            if (rows.length >= 250) break;
        }
        res.json({ ok: true, calls: rows });
    });

    // ─── Live WhatsApp Web Voice & Video Calling Engine (baileys-voip WASM) ───
    const voipBridge = createVoipBridge({
        getSock,
        canonicalChat: (j) => canonicalChat(j) || String(j || ''),
        displayNameFor: (j) => {
            try { return chatDisplayName(j, null) || formatPhonePretty(digits(j)) || String(j || '').split('@')[0]; }
            catch (_) { return String(j || '').split('@')[0]; }
        },
        voipRuntimeOverride: deps.voipRuntimeOverride || null,
        log: (msg) => log(msg, 'cyan'),
        onIncoming(entry) {
            try {
                const peerJid = canonicalChat(entry.peerJid) || entry.peerJid;
                if (!peerJid) return;
                const callId = String(entry.id || '');
                const ts = entry.ts || Date.now();
                const isVideo = Boolean(entry.isVideo);
                const isGroup = Boolean(entry.isGroup) || peerJid.endsWith('@g.us');
                const existing = activeCalls.get(callId) || {
                    peerJid,
                    dir: 'incoming',
                    isVideo,
                    isGroup,
                    accepted: false,
                    durationSecs: 0,
                    ts,
                    loggedMissed: false,
                    cardOutcome: null,
                    ringTimer: null,
                };
                existing.peerJid = peerJid;
                existing.isVideo = isVideo;
                existing.isGroup = isGroup;
                activeCalls.set(callId, existing);
                pruneCallMap(activeCalls);
                chatStore.recordCall(callId, peerJid, 'incoming', 'ringing', isVideo, ts, false, 0);
                if (!isGroup && existing.cardOutcome == null && !hasCallMsgInChat(peerJid, callId)) {
                    existing.cardOutcome = 'ringing';
                    upsertCallCard(peerJid, callId, false, isVideo, 5, 0, ts);
                }
                emitEvent('calls', {
                    jid: peerJid,
                    notify: {
                        id: callId,
                        jid: peerJid,
                        name: entry.name || chatDisplayName(peerJid) || formatPhonePretty(digits(peerJid)) || peerJid.split('@')[0],
                        isVideo,
                        incoming: true,
                    },
                });
            } catch (_) {}
        },
        onCallActive({ callId, peerJid: rawPeer, direction, isVideo, isGroup, ts }) {
            try {
                const peerJid = canonicalChat(rawPeer) || rawPeer;
                if (!peerJid || !callId) return;
                const entry = activeCalls.get(callId);
                if (entry?.ringTimer) {
                    clearTimeout(entry.ringTimer);
                    entry.ringTimer = null;
                }
                const outgoing = direction === 'outgoing';
                if (entry) {
                    entry.accepted = true;
                    entry.cardOutcome = 'in_call';
                }
                chatStore.recordCall(callId, peerJid, outgoing ? 'outgoing' : 'incoming', 'in_call', !!isVideo, ts || Date.now(), false, 0);
                if (!isGroup && !peerJid.endsWith('@g.us')) {
                    const existingCard = getExistingCallCard(peerJid, callId);
                    upsertCallCard(peerJid, callId, outgoing, !!isVideo, 8, 0, ts || Date.now(), {
                        targetMsgId: existingCard?.msgId || null,
                    });
                }
                emitEvent('calls', { jid: peerJid });
            } catch (_) {}
        },
        onCallEnded({ callId, peerJid: rawPeer, direction, isVideo, isGroup, durationSecs, wasActive, reason, ts }) {
            try {
                const peerJid = canonicalChat(rawPeer) || rawPeer;
                if (!peerJid || !callId) return;
                const entry = activeCalls.get(callId);
                if (entry?.ringTimer) {
                    clearTimeout(entry.ringTimer);
                    entry.ringTimer = null;
                }
                const outgoing = direction === 'outgoing';
                const dur = Math.max(0, Math.round(Number(durationSecs) || 0));
                const outcome = wasActive
                    ? 'answered'
                    : (reason === 'rejected' ? 'declined' : (outgoing ? 'no answer' : 'missed'));
                const callOutcomeCode = wasActive ? 0 : (reason === 'rejected' ? 3 : (outgoing ? 2 : 1));
                if (entry) {
                    entry.accepted = Boolean(wasActive);
                    entry.durationSecs = Math.max(entry.durationSecs || 0, dur);
                    entry.cardOutcome = outcome;
                    entry.loggedMissed = !wasActive;
                }
                chatStore.recordCall(callId, peerJid, outgoing ? 'outgoing' : 'incoming', outcome, !!isVideo, ts || Date.now(), true, dur);
                if (!isGroup && !peerJid.endsWith('@g.us')) {
                    const existingCard = getExistingCallCard(peerJid, callId);
                    upsertCallCard(peerJid, callId, outgoing, !!isVideo, callOutcomeCode, dur, ts || Date.now(), {
                        targetMsgId: existingCard?.msgId || null,
                    });
                }
                emitEvent('calls', { jid: peerJid });
            } catch (_) {}
        },
        onEndedElsewhere({ callId, peerJid: rawPeer, outcome }) {
            try {
                const entry = activeCalls.get(callId);
                const peerJid = canonicalChat(rawPeer || entry?.peerJid || '') || rawPeer || entry?.peerJid || '';
                if (!peerJid || !callId) return;
                if (entry?.ringTimer) {
                    clearTimeout(entry.ringTimer);
                    entry.ringTimer = null;
                }
                const isVideo = Boolean(entry?.isVideo);
                const isGroup = Boolean(entry?.isGroup) || peerJid.endsWith('@g.us');
                const ts = entry?.ts || Date.now();
                const accepted = outcome === 'accepted';
                const dbOutcome = accepted ? 'answered_elsewhere' : 'declined';
                const callOutcomeCode = accepted ? 4 : 3; // 4 = ACCEPTED_ELSEWHERE -> "Answered on another device"
                if (entry) {
                    entry.accepted = accepted;
                    entry.cardOutcome = dbOutcome;
                    entry.loggedMissed = !accepted;
                }
                chatStore.recordCall(callId, peerJid, 'incoming', dbOutcome, isVideo, ts, true, 0);
                if (!isGroup) {
                    const existingCard = getExistingCallCard(peerJid, callId);
                    upsertCallCard(peerJid, callId, false, isVideo, callOutcomeCode, 0, ts, {
                        targetMsgId: existingCard?.msgId || null,
                    });
                }
                emitEvent('calls', { jid: peerJid });
            } catch (_) {}
        },
        onMissed({ callId, peerJid: rawPeer }) {
            try {
                const entry = activeCalls.get(callId);
                const peerJid = canonicalChat(rawPeer || entry?.peerJid || '') || rawPeer || entry?.peerJid || '';
                if (!peerJid || !callId) return;
                if (entry?.ringTimer) {
                    clearTimeout(entry.ringTimer);
                    entry.ringTimer = null;
                }
                const isVideo = Boolean(entry?.isVideo);
                const isGroup = Boolean(entry?.isGroup) || peerJid.endsWith('@g.us');
                const ts = entry?.ts || Date.now();
                if (entry) {
                    entry.cardOutcome = 'missed';
                    entry.loggedMissed = true;
                }
                chatStore.recordCall(callId, peerJid, 'incoming', 'missed', isVideo, ts, true, 0);
                if (!isGroup) {
                    const existingCard = getExistingCallCard(peerJid, callId);
                    upsertCallCard(peerJid, callId, false, isVideo, 1, 0, ts, {
                        targetMsgId: existingCard?.msgId || null,
                    });
                }
                emitEvent('calls', { jid: peerJid });
            } catch (_) {}
        },
        onStateChange(snap) {
            emitEvent('voip', snap);
        },
    });

    app.get('/api/call/live', requireAuth, (req, res) => {
        res.json({ ok: true, ...voipBridge.snapshotState() });
    });

    app.post('/api/call/accept', requireAuth, jsonParser, async (req, res) => {
        try {
            const { callId, video } = req.body || {};
            const state = await voipBridge.acceptCall(callId ? String(callId) : undefined, { video: Boolean(video) });
            res.json({ ok: true, ...state });
        } catch (e) {
            res.status(409).json({ ok: false, error: e?.message || 'Unable to accept call' });
        }
    });

    app.post('/api/call/reject', requireAuth, jsonParser, async (req, res) => {
        try {
            const { callId } = req.body || {};
            const state = await voipBridge.rejectCall(callId ? String(callId) : undefined);
            res.json({ ok: true, ...state });
        } catch (e) {
            res.status(409).json({ ok: false, error: e?.message || 'Unable to decline call' });
        }
    });

    app.post('/api/call/place', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, video } = req.body || {};
            if (!jid || typeof jid !== 'string') {
                return res.status(400).json({ ok: false, error: 'jid is required' });
            }
            const state = await voipBridge.placeCall(jid, { video: Boolean(video) });
            res.json({ ok: true, ...state });
        } catch (e) {
            res.status(409).json({ ok: false, error: e?.message || 'Unable to place call' });
        }
    });

    app.post('/api/call/hangup', requireAuth, jsonParser, async (req, res) => {
        try {
            const { callId } = req.body || {};
            const state = await voipBridge.hangupCall(callId ? String(callId) : undefined);
            res.json({ ok: true, ...state });
        } catch (e) {
            res.status(409).json({ ok: false, error: e?.message || 'Unable to end call' });
        }
    });

    app.post('/api/call/mute', requireAuth, jsonParser, async (req, res) => {
        try {
            const { callId, muted } = req.body || {};
            const state = await voipBridge.setMuted(Boolean(muted), callId ? String(callId) : undefined);
            res.json({ ok: true, ...state });
        } catch (e) {
            res.status(409).json({ ok: false, error: e?.message || 'Unable to toggle mute' });
        }
    });

    // New chat and status picker: who I message most, and saved contacts with no chats yet.
    app.get('/api/people', requireAuth, (req, res) => {
        try {
            const sock = getSock();
            const me = new Set([digits(sock?.user?.id), digits(sock?.user?.lid)].filter(Boolean));
            const frequent = chatStore.outgoingCounts(40)
                .filter((r) => /@(s\.whatsapp\.net|lid)$/.test(r.jid) && !me.has(digits(r.jid)))
                .slice(0, 20)
                .map((r) => {
                    let name = '';
                    try { name = chatDisplayName(r.jid, null) || ''; } catch (_) {}
                    return { jid: r.jid, count: r.count, name: name || r.jid.split('@')[0] };
                });
            const messaged = new Set(chatStore.chatJidsWithMessages());
            const saved = chatStore.savedContacts()
                .filter((c) => !messaged.has(c.jid))
                .map((c) => ({ jid: c.jid, name: c.name, number: c.number }));
            res.json({ ok: true, frequent, saved });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // My posted statuses from the last day, hydrated with media/colors/fonts for the Status viewer.
    app.get('/api/status/mine', requireAuth, (req, res) => {
        const since = Date.now() - STATUS_WINDOW_MS;
        const me = getOwnStatusIdentity();
        const rawItems = chatStore.ownStatuses(since);
        res.json({
            ok: true,
            me,
            items: rawItems.map((it) => hydrateStatusItem({ ...it, sender: me.jid || 'me' })),
        });
    });

    // Post a Text, Photo, Video, or Voice Note to My status (status@broadcast).
    app.post('/api/status', requireAuth, sendParser, async (req, res) => {
        try {
            const { media, text, backgroundColor, font } = req.body || {};
            const hasMedia = media && typeof media === 'object' && typeof media.mime === 'string' && typeof media.data === 'string' && media.data.length > 0;
            const caption = typeof text === 'string' ? text.trim().slice(0, 700) : '';
            if (!hasMedia && !caption) {
                return res.status(400).json({ ok: false, error: 'enter status text or attach a photo, video, or voice note' });
            }

            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }

            const audience = buildStatusAudienceList();
            if (!audience.length) {
                return res.status(409).json({ ok: false, error: 'no contacts to show this status to yet' });
            }

            const bgHex = normalizeStatusBgColor(backgroundColor);
            const fontNum = Number.isInteger(Number(font)) ? Math.max(0, Math.min(5, Number(font))) : 0;
            const sendOpts = { statusJidList: audience };
            let payload;
            let mediaBuf = null;
            let mediaKind = '';
            let mediaMime = '';
            let previewLabel = caption;

            if (hasMedia) {
                const isImage = media.mime.startsWith('image/');
                const isVideo = media.mime.startsWith('video/');
                const isAudio = media.mime.startsWith('audio/');
                if (!isImage && !isVideo && !isAudio) {
                    return res.status(400).json({ ok: false, error: 'status supports text, photos, videos, and voice notes' });
                }
                mediaBuf = Buffer.from(media.data, 'base64');
                if (!mediaBuf.length || mediaBuf.length > MAX_MEDIA_BYTES) {
                    return res.status(400).json({ ok: false, error: `media too large (max ${MAX_MEDIA_BYTES / 1024 / 1024}MB)` });
                }
                mediaMime = media.mime;
                if (isImage) {
                    mediaKind = 'image';
                    payload = { image: mediaBuf, ...(caption ? { caption } : {}) };
                    previewLabel = caption || 'Photo';
                } else if (isVideo) {
                    mediaKind = 'video';
                    payload = { video: mediaBuf, ...(caption ? { caption } : {}) };
                    previewLabel = caption || 'Video';
                } else {
                    mediaKind = 'audio';
                    let voiceBuf = mediaBuf;
                    let voiceSecs;
                    let voiceWave;
                    try {
                        const conv = await convertAudio(mediaBuf);
                        if (conv?.opus?.length) {
                            voiceBuf = conv.opus;
                            mediaBuf = conv.opus;
                            mediaMime = 'audio/ogg; codecs=opus';
                        }
                        if (conv?.pcm?.length) {
                            voiceSecs = Math.max(1, Math.round(conv.pcm.length / 2 / 16000));
                            voiceWave = waveformFromPcm(conv.pcm);
                        }
                    } catch (_) {
                        if (!isValidOggOpus(mediaBuf)) {
                            return res.status(500).json({ ok: false, error: 'could not convert voice status audio (is ffmpeg installed?)' });
                        }
                        mediaMime = 'audio/ogg; codecs=opus';
                    }
                    payload = {
                        audio: voiceBuf,
                        mimetype: 'audio/ogg; codecs=opus',
                        ptt: true,
                        ...(voiceSecs ? { seconds: voiceSecs } : {}),
                        ...(voiceWave ? { waveform: voiceWave } : {}),
                    };
                    sendOpts.backgroundColor = bgHex;
                    previewLabel = 'Voice status';
                }
            } else {
                payload = { text: caption };
                sendOpts.backgroundColor = bgHex;
                sendOpts.font = fontNum;
                previewLabel = caption;
            }

            const sent = await sock.sendMessage('status@broadcast', payload, sendOpts);
            const nowTs = Date.now();
            const me = getOwnStatusIdentity();
            const id = String(sent?.key?.id || `ST_${nowTs}_${crypto.randomBytes(4).toString('hex')}`);

            // Build & store local raw message so viewing My Status works instantaneously (text colors, fonts, & media).
            const fallbackMsg = hasMedia
                ? (mediaKind === 'image'
                    ? { imageMessage: { mimetype: mediaMime, caption } }
                    : mediaKind === 'video'
                        ? { videoMessage: { mimetype: mediaMime, caption } }
                        : { audioMessage: { mimetype: mediaMime, ptt: true, backgroundArgb: hexToArgbInt(bgHex) } })
                : {
                    extendedTextMessage: {
                        text: caption,
                        backgroundArgb: hexToArgbInt(bgHex),
                        textArgb: 0xffffffff,
                        font: fontNum,
                    },
                };
            const synthRaw = {
                key: {
                    remoteJid: 'status@broadcast',
                    id,
                    fromMe: true,
                    ...(me.jid ? { participant: me.jid } : {}),
                },
                message: sent?.message || fallbackMsg,
                messageTimestamp: Math.floor(nowTs / 1000),
                pushName: me.name || 'Me',
            };
            store?.storeMessage?.('status@broadcast', synthRaw);
            chatStore.saveRaw?.('status@broadcast', id, nowTs, synthRaw);
            chatStore.recordOwnStatus(id, previewLabel, nowTs, me.name || 'Me', me.jid || 'me');
            if (me.jid) chatStore.setRead('status:' + me.jid, nowTs);
            if (mediaBuf && mediaKind) {
                mediaCache.set(`${canonicalChat('status@broadcast')}|${id}`, {
                    buf: mediaBuf,
                    mime: mediaMime,
                    fileName: `status-${id}`,
                    kind: mediaKind,
                    ts: nowTs,
                });
            }
            emitEvent('updates', { sender: me.jid || 'me', id, posted: true });
            res.json({ ok: true, id });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Delete / revoke one of my own personal statuses from status@broadcast.
    app.post('/api/status/delete', requireAuth, jsonParser, async (req, res) => {
        try {
            const id = String(req.body?.id || '').trim();
            if (!id) return res.status(400).json({ ok: false, error: 'status id is required' });
            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const me = getOwnStatusIdentity();
            const audience = buildStatusAudienceList();
            const key = {
                remoteJid: 'status@broadcast',
                id,
                fromMe: true,
                ...(me.jid ? { participant: me.jid } : {}),
            };
            await sock.sendMessage('status@broadcast', { delete: key }, audience.length ? { statusJidList: audience } : {});
            try { store?.messages?.get('status@broadcast')?.delete(id); } catch (_) {}
            chatStore.deleteStatusItem?.('status@broadcast', id);
            emitEvent('updates', { sender: me.jid || 'me', id, deleted: true });
            res.json({ ok: true, id });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Post a 24h Channel Status Update (Text, Photo, Video, or Voice Note) to an owned/admin WhatsApp Channel.
    // Uses JuneX-baileys native `newsletterSendStatus` (<status to="@newsletter"><plaintext>proto</plaintext></status>).
    app.post('/api/channel/status', requireAuth, sendParser, async (req, res) => {
        try {
            const { jid, media, text, backgroundColor, font, question } = req.body || {};
            if (typeof jid !== 'string' || !jid.endsWith('@newsletter') || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'a valid channel (@newsletter) jid is required' });
            }
            const hasMedia = media && typeof media === 'object' && typeof media.mime === 'string' && typeof media.data === 'string' && media.data.length > 0;
            const caption = typeof text === 'string' ? text.trim().slice(0, 700) : '';
            if (!hasMedia && !caption) {
                return res.status(400).json({ ok: false, error: 'enter channel status text or attach a photo, video, or voice note' });
            }

            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const sendFn = typeof sock.newsletterSendStatus === 'function'
                ? sock.newsletterSendStatus.bind(sock)
                : (typeof sock.sendChannelStatus === 'function' ? sock.sendChannelStatus.bind(sock) : null);
            if (!sendFn) {
                return res.status(501).json({ ok: false, error: 'channel status posting is not supported by this bot version' });
            }

            let meta = getCachedChannelMeta(jid);
            if (!meta?.role) {
                try { meta = (await withTimeout(loadChannelMeta(jid), 3500)) || meta; } catch (_) {}
            }
            if (meta?.role && !meta.canPost) {
                return res.status(403).json({ ok: false, error: 'only channel owners or admins can post channel status updates' });
            }

            const bgHex = normalizeStatusBgColor(backgroundColor);
            const fontNum = Number.isInteger(Number(font)) ? Math.max(0, Math.min(5, Number(font))) : 0;
            const isQuestion = Boolean(question);
            const opts = {};
            let content;
            let mediaBuf = null;
            let mediaKind = '';
            let mediaMime = '';

            if (hasMedia) {
                const isImage = media.mime.startsWith('image/');
                const isVideo = media.mime.startsWith('video/');
                const isAudio = media.mime.startsWith('audio/');
                if (!isImage && !isVideo && !isAudio) {
                    return res.status(400).json({ ok: false, error: 'channel status supports text, photos, videos, and voice notes' });
                }
                mediaBuf = Buffer.from(media.data, 'base64');
                if (!mediaBuf.length || mediaBuf.length > MAX_MEDIA_BYTES) {
                    return res.status(400).json({ ok: false, error: `media too large (max ${MAX_MEDIA_BYTES / 1024 / 1024}MB)` });
                }
                mediaMime = media.mime;
                if (isImage) {
                    mediaKind = 'image';
                    content = { image: mediaBuf, ...(caption ? { caption } : {}), ...(isQuestion ? { question: true } : {}) };
                } else if (isVideo) {
                    mediaKind = 'video';
                    content = { video: mediaBuf, ...(caption ? { caption } : {}), ...(isQuestion ? { question: true } : {}) };
                } else {
                    mediaKind = 'audio';
                    let voiceBuf = mediaBuf;
                    let voiceSecs;
                    let voiceWave;
                    try {
                        const conv = await convertAudio(mediaBuf);
                        if (conv?.opus?.length) {
                            voiceBuf = conv.opus;
                            mediaBuf = conv.opus;
                            mediaMime = 'audio/ogg; codecs=opus';
                        }
                        if (conv?.pcm?.length) {
                            voiceSecs = Math.max(1, Math.round(conv.pcm.length / 2 / 16000));
                            voiceWave = waveformFromPcm(conv.pcm);
                        }
                    } catch (_) {
                        if (!isValidOggOpus(mediaBuf)) {
                            return res.status(500).json({ ok: false, error: 'could not convert voice status audio (is ffmpeg installed?)' });
                        }
                        mediaMime = 'audio/ogg; codecs=opus';
                    }
                    content = {
                        audio: voiceBuf,
                        mimetype: 'audio/ogg; codecs=opus',
                        ptt: true,
                        ...(voiceSecs ? { seconds: voiceSecs } : {}),
                        ...(voiceWave ? { waveform: voiceWave } : {}),
                    };
                    opts.backgroundColor = bgHex;
                }
            } else {
                content = { text: caption, ...(isQuestion ? { question: true } : {}) };
                opts.backgroundColor = bgHex;
                opts.font = fontNum;
            }

            const sent = await sendFn(jid, content, opts);
            const nowTs = Date.now();
            const id = String(sent?.id || `CS_${nowTs}_${crypto.randomBytes(4).toString('hex')}`);
            const serverId = String(sent?.newsletterStatusServerId || sent?.serverId || '');
            const fallbackMsg = hasMedia
                ? (mediaKind === 'image'
                    ? { imageMessage: { mimetype: mediaMime, caption, ...(isQuestion ? { contextInfo: { isQuestion: true } } : {}) } }
                    : mediaKind === 'video'
                        ? { videoMessage: { mimetype: mediaMime, caption, ...(isQuestion ? { contextInfo: { isQuestion: true } } : {}) } }
                        : { audioMessage: { mimetype: mediaMime, ptt: true, backgroundArgb: hexToArgbInt(bgHex) } })
                : {
                    extendedTextMessage: {
                        text: caption,
                        backgroundArgb: hexToArgbInt(bgHex),
                        textArgb: 0xffffffff,
                        font: fontNum,
                        ...(isQuestion ? { contextInfo: { isQuestion: true } } : {}),
                    },
                };

            handleNewsletterStatus({
                channelJid: jid,
                id,
                serverId,
                type: hasMedia ? 'media' : 'text',
                text: caption,
                message: sent?.message || fallbackMsg,
                messageTimestamp: Math.floor(nowTs / 1000),
            });
            chatStore.setRead('chstatus:' + jid, nowTs);
            if (mediaBuf && mediaKind) {
                mediaCache.set(`${canonicalChat('channel_status@broadcast')}|${id}`, {
                    buf: mediaBuf,
                    mime: mediaMime,
                    fileName: `chstatus-${id}`,
                    kind: mediaKind,
                    ts: nowTs,
                });
            }
            res.json({ ok: true, id, serverId, channelJid: jid });
        } catch (e) {
            const code = Number(e?.output?.statusCode || e?.statusCode || 0);
            res.status(code >= 400 && code < 600 ? code : 500).json({ ok: false, error: e?.message || 'failed to post channel status' });
        }
    });

    // Revoke / delete an owned channel's 24h status update.
    app.post('/api/channel/status/delete', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, id, serverId } = req.body || {};
            if (typeof jid !== 'string' || !jid.endsWith('@newsletter') || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid channel jid' });
            }
            const cleanId = String(id || '').trim();
            if (!cleanId) return res.status(400).json({ ok: false, error: 'status id is required' });
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });

            const meta = getCachedChannelMeta(jid);
            if (meta?.role && !meta.canPost) {
                return res.status(403).json({ ok: false, error: 'only channel owners or admins can delete channel status updates' });
            }
            const raw = store?.messages?.get('channel_status@broadcast')?.get(cleanId)
                || chatStore.getRaw?.('channel_status@broadcast', cleanId);
            const effServerId = parsePositiveServerId(serverId || raw?.key?.server_id || '');
            if (effServerId && typeof sock.newsletterRevokeStatus === 'function') {
                await sock.newsletterRevokeStatus(jid, effServerId);
            }
            try { store?.messages?.get('channel_status@broadcast')?.delete(cleanId); } catch (_) {}
            chatStore.deleteStatusItem?.('channel_status@broadcast', cleanId);
            emitEvent('updates', { channelStatus: jid, id: cleanId, deleted: true });
            res.json({ ok: true, id: cleanId, serverId: effServerId });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || 'failed to delete channel status' });
        }
    });

    // Swipe actions on a chat row. Each one is synced to the phone with chatModify.
    app.post('/api/chat/action', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, action } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            const ACTIONS = ['archive', 'unarchive', 'pin', 'unpin', 'markRead', 'markUnread', 'favorite', 'unfavorite'];
            if (!ACTIONS.includes(action)) return res.status(400).json({ ok: false, error: 'unknown action' });
            // Favorite / unfavorite is persisted locally in SQLite so users can filter Favorites.
            if (action === 'favorite' || action === 'unfavorite') {
                const canonFav = getJidMap().canonical(jid);
                chatStore.setFlag(canonFav, 'favorite', action === 'favorite');
                emitEvent('chats', { jid: canonFav, action });
                return res.json({ ok: true, favorite: action === 'favorite' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.chatModify !== 'function') return res.status(501).json({ ok: false, error: 'chat actions are not supported by this bot version' });

            const canon = getJidMap().canonical(jid);
            if (!canon || canon.endsWith('@newsletter') || canon === 'status@broadcast') {
                return res.status(400).json({ ok: false, error: 'this action is not supported for channels or status' });
            }
            const relatedJids = getJidMap().related(canon);
            // WhatsApp needs the newest real message (matching canon remoteJid) to sync archive and read state safely.
            let lastMessages = null;
            if (['archive', 'unarchive', 'markRead', 'markUnread'].includes(action)) {
                // Pick the globally newest valid real message across all LID/PN aliases (memory + SQLite).
                let bestTs = -1;
                let bestCand = null;
                for (const k of relatedJids) {
                    const msgs = store?.messages?.get(k);
                    if (msgs && msgs.size) {
                        const arr = Array.from(msgs.values());
                        for (let i = arr.length - 1; i >= 0; i--) {
                            const m = arr[i];
                            if (!m?.key?.id || typeof m.key.fromMe !== 'boolean') continue;
                            const ts = msgTs(m);
                            if (ts <= bestTs) continue;
                            const part = m.key.participant || m.participant || m.key.participantAlt || null;
                            const cand = lastMessageForSync(canon, m.key.id, m.key.fromMe, part, ts);
                            if (cand) {
                                bestTs = ts;
                                bestCand = cand;
                                break;
                            }
                        }
                    }
                    const lk = chatStore.latestKey(k);
                    if (lk && lk.ts > bestTs) {
                        const participant = lk.sender && lk.sender !== k && !String(lk.sender).endsWith('@g.us') ? lk.sender : null;
                        const cand = lastMessageForSync(canon, lk.id, lk.fromMe, participant, lk.ts);
                        if (cand) {
                            bestTs = lk.ts;
                            bestCand = cand;
                        }
                    }
                }
                lastMessages = bestCand;
                if (!lastMessages) return res.status(409).json({ ok: false, error: 'not enough stored message data to sync this chat safely, so nothing was changed' });
            }

            const modify = {
                archive: { archive: true, lastMessages },
                unarchive: { archive: false, lastMessages },
                pin: { pin: true },
                unpin: { pin: false },
                markRead: { markRead: true, lastMessages },
                markUnread: { markRead: false, lastMessages },
            }[action];
            global.lastWebChatAction = `${action} @ ${new Date().toISOString()}`;
            await sock.chatModify(modify, canon);

            // Local state follows only after WhatsApp accepted the change.
            if (action === 'archive' || action === 'unarchive') {
                for (const k of relatedJids) chatStore.setArchived(k, action === 'archive');
                chatStore.setArchived(canon, action === 'archive');
            }
            if (action === 'pin' || action === 'unpin') chatStore.setFlag(canon, 'pinned', action === 'pin');
            if (action === 'markRead') {
                chatStore.setRead(canon, Date.now());
                chatStore.clearSyncedUnread?.(relatedJids);
                chatStore.setFlag(canon, 'manual_unread', false);
            }
            if (action === 'markUnread') chatStore.setFlag(canon, 'manual_unread', true);
            emitEvent('chats', { jid: canon, action });
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Block / unblock a 1:1 contact on WhatsApp and persist immediately in WebChat.
    app.post('/api/chat/block', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, blocked } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (typeof blocked !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'blocked must be true or false' });
            }
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter') || ownChatLabel(canon)) {
                return res.status(400).json({ ok: false, error: 'only direct contacts can be blocked or unblocked' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.updateBlockStatus !== 'function') {
                return res.status(501).json({ ok: false, error: 'blocking is not supported by this bot version' });
            }
            const action = blocked ? 'block' : 'unblock';
            const related = getJidMap().related(canon);
            // Unblocking with a LID avoids needing a PN lookup in signalRepository;
            // blocking prefers PN when available, falling back to any related address.
            const candidates = blocked
                ? Array.from(new Set([canon, jid, ...related]))
                : Array.from(new Set([...related.filter((r) => r.endsWith('@lid')), canon, jid, ...related]));
            let lastErr = null;
            let done = false;
            for (const target of candidates) {
                if (!/@(s\.whatsapp\.net|lid)$/.test(target)) continue;
                try {
                    await withTimeout(sock.updateBlockStatus(target, action), 15000);
                    done = true;
                    break;
                } catch (err) {
                    lastErr = err;
                }
            }
            if (!done) throw (lastErr || new Error('Could not update block status'));
            lastBlocklistSyncAt = Date.now();
            handleBlocklist(candidates, blocked ? 'add' : 'remove');
            res.json({ ok: true, jid: canon, blocked, isBusiness: isBusinessChat(canon) });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Delete a chat on WhatsApp (chatModify deleteChatAction) and purge its local index/memory rows.
    app.post('/api/chat/delete', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@newsletter') || ownChatLabel(canon)) {
                return res.status(400).json({ ok: false, error: 'this chat cannot be deleted here' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.chatModify !== 'function') {
                return res.status(501).json({ ok: false, error: 'deleting chats is not supported by this bot version' });
            }
            const related = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
            let lastMessages = null;
            for (const k of related) {
                const msgs = store?.messages?.get(k);
                if (!msgs || !msgs.size) continue;
                const last = Array.from(msgs.values()).filter((m) => m?.key).pop();
                const lastPart = last?.key?.participant || last?.participant || last?.key?.participantAlt || null;
                lastMessages = lastMessageForSync(k, last?.key?.id, last?.key?.fromMe, lastPart, msgTs(last));
                if (lastMessages) break;
            }
            if (!lastMessages) {
                for (const k of related) {
                    const lk = chatStore.latestKey(k);
                    if (!lk) continue;
                    const participant = lk.sender && lk.sender !== k && !String(lk.sender).endsWith('@g.us') ? lk.sender : null;
                    lastMessages = lastMessageForSync(k, lk.id, lk.fromMe, participant, lk.ts);
                    if (lastMessages) break;
                }
            }
            if (!lastMessages) {
                return res.status(409).json({ ok: false, error: 'not enough stored message data to delete this chat on WhatsApp safely, so nothing was changed' });
            }
            global.lastWebChatAction = `deleteChat @ ${new Date().toISOString()}`;
            await withTimeout(sock.chatModify({ delete: true, lastMessages }, canon), 15000);
            for (const k of related) {
                store?.messages?.delete(k);
            }
            chatStore.purgeChat?.(related);
            emitEvent('chats', { jid: canon, action: 'delete' });
            res.json({ ok: true, jid: canon });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    /* ── Contact / Group Info, Media Gallery, Starred, Mute, Clear & Group Actions ── */
    async function fetchContactAbout(jid, sock) {
        const canon = canonicalChat(jid);
        if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter')) return '';
        const hit = aboutCache.get(canon);
        if (hit && Date.now() - hit.ts < ABOUT_CACHE_TTL) return hit.about;
        if (!sock || typeof sock.fetchStatus !== 'function') return hit?.about || '';
        try {
            const raw = await withTimeout(sock.fetchStatus(canon), 2500);
            let text = '';
            const first = Array.isArray(raw) ? raw[0] : raw;
            if (typeof first === 'string') text = first;
            else if (typeof first?.status === 'string') text = first.status;
            else if (typeof first?.status?.status === 'string') text = first.status.status;
            const cleaned = cleanDisplayName(text).slice(0, 200);
            aboutCache.set(canon, { ts: Date.now(), about: cleaned });
            return cleaned;
        } catch (_) {
            aboutCache.set(canon, { ts: Date.now() - ABOUT_CACHE_TTL + 60 * 1000, about: hit?.about || '' });
            return hit?.about || '';
        }
    }

    const INFO_URL_RE = /https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+/gi;

    function collectChatMediaSummary(jids, limit = 120) {
        const media = [];
        const docs = [];
        const links = [];
        const seenRaw = new Set();
        const seenLink = new Set();

        const inspectMsg = (chatJid, id, ts, msg) => {
            if (!id || seenRaw.has(id)) return;
            const inner = unwrapMessage(msg?.message || {});
            const m = extractMedia(inner);
            if (!m) return;
            seenRaw.add(id);
            const c = m.content || {};
            if (m.kind === 'image' || m.kind === 'video') {
                media.push({
                    id,
                    chatJid,
                    kind: m.kind,
                    ts: Number(ts) || msgTs(msg) || 0,
                    caption: String(m.caption || '').slice(0, 140),
                    url: `/api/media?jid=${encodeURIComponent(chatJid)}&id=${encodeURIComponent(id)}`,
                });
            } else if (m.kind === 'document') {
                docs.push({
                    id,
                    chatJid,
                    kind: 'document',
                    ts: Number(ts) || msgTs(msg) || 0,
                    fileName: m.fileName || 'Document',
                    mime: m.mime || '',
                    size: toLongNumber(c.fileLength) || null,
                    pageCount: Number(c.pageCount) > 0 ? Number(c.pageCount) : null,
                    url: `/api/media?jid=${encodeURIComponent(chatJid)}&id=${encodeURIComponent(id)}`,
                });
            }
        };

        const addLinkRow = (chatJid, id, ts, text, senderName) => {
            if (!id || !text || seenLink.has(id)) return;
            const matches = String(text).match(INFO_URL_RE);
            if (!matches || !matches.length) return;
            seenLink.add(id);
            const rawUrl = matches[0];
            const href = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
            let host = '';
            try { host = new URL(href).hostname.replace(/^www\./, ''); } catch (_) {}
            links.push({
                id,
                chatJid,
                ts: Number(ts) || 0,
                url: href,
                host: host || rawUrl,
                text: String(text).slice(0, 200),
                sender: senderName || '',
            });
        };

        // In-memory recent messages first
        for (const k of jids) {
            const byId = store?.messages?.get(k);
            if (!byId) continue;
            for (const [id, msg] of byId) {
                const meta = chatStore.getMsgMeta(canonicalChat(k), id);
                if (meta?.deleted) continue;
                inspectMsg(k, id, msgTs(msg), msg);
                const txt = messageText(msg, { resolveName: resolveStubActorName });
                if (txt && /https?:\/\/|www\./i.test(txt)) {
                    addLinkRow(k, id, msgTs(msg), txt, msg.key?.fromMe ? 'You' : (msg.pushName || ''));
                }
            }
        }
        // Persistent SQLite raw & indexed rows
        const stored = chatStore.listChatMedia?.(jids, limit) || { rawRows: [], linkRows: [] };
        for (const r of stored.rawRows) {
            if (seenRaw.has(r.msg_id)) continue;
            try {
                inspectMsg(r.chat_jid, r.msg_id, r.ts, JSON.parse(r.body));
            } catch (_) {}
        }
        for (const r of stored.linkRows) {
            addLinkRow(r.chat_jid, r.msg_id, r.ts, r.text, r.from_me ? 'You' : (r.push_name || ''));
        }

        media.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        docs.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        links.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        return {
            media: media.slice(0, limit),
            docs: docs.slice(0, limit),
            links: links.slice(0, limit),
            totalCount: media.length + docs.length + links.length,
        };
    }

    async function ensureGroupMeta(jid, sock, force = false) {
        const hit = groupMetaRawCache.get(jid);
        if (!force && hit && Date.now() - hit.ts < GROUP_META_RAW_TTL && Array.isArray(hit.meta?.participants) && hit.meta.participants.length) {
            return hit.meta;
        }
        if (sock && typeof sock.groupMetadata === 'function') {
            try {
                const meta = await withTimeout(sock.groupMetadata(jid), 5000);
                if (meta) {
                    rememberGroupMeta(meta);
                    learnGroupParticipants(meta.participants);
                    return meta;
                }
            } catch (_) {}
        }
        return hit?.meta || null;
    }

    function buildGroupPreviewFromParticipants(participants, mine) {
        const names = [];
        for (const p of (participants || [])) {
            if (names.length >= 6) break;
            const ids = [p?.phoneNumber, p?.id, p?.lid].filter(Boolean).map(String);
            if (ids.some((x) => mine.has(digits(x)))) continue;
            const pick = ids.find((x) => x.endsWith('@s.whatsapp.net')) || ids[0];
            if (!pick) continue;
            const info = resolveGroupSenderInfo(pick, '');
            const lbl = info.isSaved ? info.name : (info.isPush ? `~ ${info.name}` : (info.phonePretty || info.name));
            if (lbl && !names.includes(lbl)) names.push(lbl);
        }
        return names.join(', ');
    }

    app.get('/api/chat/info', requireAuth, async (req, res) => {
        try {
            const jid = String(req.query.jid || '');
            if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            const canon = canonicalChat(jid);
            const jids = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
            const isGroup = canon.endsWith('@g.us');
            const isChannel = canon.endsWith('@newsletter');
            const sock = getSock();
            const mine = myDigits();

            const chatRow = (chatStore.listChats?.(500) || []).find((r) => canonicalChat(r.chatJid) === canon) || null;
            const muteEnd = Number(chatRow?.muteEnd || 0);
            const muted = muteEnd > Date.now();
            const archived = chatStore.isArchived(canon);
            const pinned = chatStore.getFlag(canon, 'pinned');
            const favorite = chatStore.getFlag(canon, 'favorite');
            const blocked = !isGroup && !isChannel && isBlockedChat(canon);
            const isBusiness = !isGroup && !isChannel && isBusinessChat(canon);
            const suspended = isGroup && isSuspendedGroup(canon);

            const mediaSummary = collectChatMediaSummary(jids, 60);
            const starred = chatStore.listStarred?.(jids, 100) || [];

            const activeStatusMap = buildActiveStatusMap(Date.now() - STATUS_WINDOW_MS);
            const selfStatus = (!isGroup && !isChannel && !blocked) ? activeStatusMap.get(canon) : null;

            const base = {
                ok: true,
                jid: canon,
                isGroup,
                isChannel,
                name: chatDisplayName(canon, null) || cleanDisplayName(chatRow?.name) || canon.split('@')[0],
                phone: (!isGroup && !isChannel) ? prettyPhoneFor(canon) : '',
                username: (!isGroup && !isChannel) ? usernameFor(canon) : '',
                muted,
                muteEnd: muted ? muteEnd : 0,
                archived,
                pinned,
                favorite,
                blocked,
                isBusiness,
                suspended,
                hasStatus: !!selfStatus,
                statusViewed: !!selfStatus && selfStatus.unread === 0,
                statusCount: selfStatus ? (selfStatus.count || 1) : 0,
                statusUnread: selfStatus ? (selfStatus.unread || 0) : 0,
                statusSegments: selfStatus ? (selfStatus.segments || null) : null,
                mediaCount: mediaSummary.totalCount,
                mediaPreview: mediaSummary.media.slice(0, 6),
                docsCount: mediaSummary.docs.length,
                linksCount: mediaSummary.links.length,
                starredCount: starred.length,
                disappearingDuration: chatStore.getDisappearing?.(canon) || 0,
            };

            if (isGroup) {
                const meta = await ensureGroupMeta(canon, sock);
                const parts = meta?.participants || [];
                const pnFor = sock ? await resolvePhoneNumbers(parts, sock).catch(() => new Map()) : new Map();
                const labels = chatStore.getMemberLabels?.(canon) || new Map();

                const members = [];
                let amAdmin = false;
                let myMemberLabel = '';

                for (const p of parts) {
                    const rawId = String(p?.id || '');
                    const pn = pnFor.get(rawId) || (p?.phoneNumber && String(p.phoneNumber).endsWith('@s.whatsapp.net') ? String(p.phoneNumber) : null) || (rawId.endsWith('@s.whatsapp.net') ? rawId : null);
                    const chatJid = pn || canonicalChat(rawId);
                    if (!chatJid || !JID_RE.test(chatJid)) continue;
                    const ids = [rawId, p?.lid, p?.phoneNumber, pn, chatJid].filter(Boolean).map(String);
                    const me = ids.some((x) => mine.has(digits(x)) || jidCandidates(x).some((c) => mine.has(digits(c))));
                    const isAdmin = p?.admin === 'admin' || p?.admin === 'superadmin';
                    if (me && isAdmin) amAdmin = true;

                    let memberLabel = '';
                    for (const cand of ids) {
                        const l = labels.get(cand) || labels.get(canonicalChat(cand));
                        if (l) { memberLabel = l; break; }
                    }
                    if (!memberLabel && p?.memberLabel) memberLabel = cleanDisplayName(p.memberLabel);
                    if (me && memberLabel) myMemberLabel = memberLabel;

                    const info = me
                        ? { name: 'You', isSaved: true, isPush: false, phonePretty: '' }
                        : resolveGroupSenderInfo(pn || rawId, '');
                    const phonePretty = (!me && pn) ? formatPhonePretty(digits(pn)) : (info.phonePretty || '');
                    const memberStatus = !me ? activeStatusMap.get(canonicalChat(chatJid)) : null;
                    const hasStatus = !!memberStatus;
                    const statusViewed = hasStatus && memberStatus.unread === 0;
                    const cachedAbout = aboutCache.get(canonicalChat(chatJid))?.about || '';
                    members.push({
                        jid: chatJid,
                        name: me ? 'You' : (info.name || phonePretty || 'Member'),
                        isPush: !me && !!info.isPush,
                        phone: phonePretty,
                        admin: isAdmin,
                        superadmin: p?.admin === 'superadmin',
                        me,
                        memberLabel,
                        about: cachedAbout,
                        hasStatus,
                        statusViewed,
                        statusCount: memberStatus ? (memberStatus.count || 1) : 0,
                        statusUnread: memberStatus ? (memberStatus.unread || 0) : 0,
                        statusSegments: memberStatus ? (memberStatus.segments || null) : null,
                    });
                }

                // Sort exactly like WhatsApp Web: You first, then Group Admins A-Z, then Members A-Z.
                members.sort((a, b) => {
                    if (a.me !== b.me) return a.me ? -1 : 1;
                    if (a.admin !== b.admin) return a.admin ? -1 : 1;
                    return String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
                });

                let createdBy = '';
                const ownerCand = meta?.ownerPn || meta?.owner || '';
                if (ownerCand) {
                    if (mine.has(digits(ownerCand))) createdBy = 'You';
                    else {
                        const oInfo = resolveGroupSenderInfo(ownerCand, '');
                        createdBy = oInfo.isPush ? `~ ${oInfo.name}` : (oInfo.name || formatPhonePretty(digits(ownerCand)));
                    }
                }

                return res.json({
                    ...base,
                    name: cleanDisplayName(meta?.subject) || base.name,
                    desc: String(meta?.desc || ''),
                    memberCount: Number(meta?.size) || members.length,
                    creation: Number(meta?.creation) ? Number(meta.creation) * 1000 : 0,
                    createdBy,
                    announce: !!meta?.announce,
                    restrict: !!meta?.restrict,
                    joinApprovalMode: !!meta?.joinApprovalMode,
                    disappearingDuration: Number(meta?.ephemeralDuration) || chatStore.getDisappearing?.(canon) || 0,
                    amAdmin,
                    canAddMembers: !suspended && (amAdmin || meta?.memberAddMode === true),
                    myMemberLabel,
                    members,
                });
            }

            if (isChannel) {
                const meta = await loadChannelMeta(canon);
                return res.json({
                    ...base,
                    name: meta?.name || base.name,
                    desc: meta?.description || '',
                });
            }

            // Direct Contact Info: fetch WhatsApp "About" bio + compute "N groups in common".
            const about = await fetchContactAbout(canon, sock);
            if (!groupMetaRawCache.size && sock && typeof sock.groupFetchAllParticipating === 'function') {
                try {
                    const allG = await withTimeout(sock.groupFetchAllParticipating(), 4500);
                    handleGroups(allG, 'info');
                } catch (_) {}
            }
            const targetDigits = new Set(jids.map((j) => digits(j)).filter(Boolean));
            const commonGroups = [];
            for (const [gid, entry] of groupMetaRawCache) {
                const meta = entry?.meta;
                if (!meta || !Array.isArray(meta.participants) || !meta.participants.length) continue;
                const found = meta.participants.some((p) => {
                    const pIds = [p?.id, p?.lid, p?.phoneNumber].filter(Boolean).map(String);
                    return pIds.some((x) => {
                        const d = digits(x);
                        if (d && targetDigits.has(d)) return true;
                        const c = canonicalChat(x);
                        return c && jids.includes(c);
                    });
                });
                if (found) {
                    commonGroups.push({
                        jid: gid,
                        name: cleanDisplayName(meta.subject) || groupNames.get(gid) || gid.split('@')[0],
                        participantsPreview: buildGroupPreviewFromParticipants(meta.participants, mine),
                    });
                }
            }
            commonGroups.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

            return res.json({
                ...base,
                about,
                commonGroups,
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    app.get('/api/chat/media', requireAuth, (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
        const canon = canonicalChat(jid);
        const jids = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 120, 1), 300);
        const summary = collectChatMediaSummary(jids, limit);
        res.json({ ok: true, ...summary });
    });

    app.get('/api/chat/starred', requireAuth, (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
        const canon = canonicalChat(jid);
        const jids = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
        const rows = chatStore.listStarred?.(jids, 100) || [];
        const items = rows.map((r) => ({
            ...r,
            senderName: r.fromMe ? 'You' : (resolvePinSenderLabel(canon, r) || r.pushName || (r.sender || '').split('@')[0]),
        }));
        res.json({ ok: true, items });
    });

    // Mute / unmute notifications for a chat (synced to WhatsApp via chatModify).
    app.post('/api/chat/mute', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, durationSec } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            const canon = canonicalChat(jid);
            const dur = Number(durationSec) || 0;
            const muteEndMs = dur === -1
                ? Date.now() + 10 * 365 * 24 * 60 * 60 * 1000
                : (dur > 0 ? Date.now() + dur * 1000 : null);
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (canon.endsWith('@newsletter')) {
                if (muteEndMs) {
                    if (typeof sock.newsletterMute === 'function') {
                        await withTimeout(sock.newsletterMute(canon), 12000);
                    }
                } else if (typeof sock.newsletterUnmute === 'function') {
                    await withTimeout(sock.newsletterUnmute(canon), 12000);
                }
                chatStore.setChatMute?.(canon, muteEndMs || 0);
                emitEvent('chats', { jid: canon, action: muteEndMs ? 'mute' : 'unmute' });
                emitEvent('updates', { jid: canon, action: muteEndMs ? 'mute' : 'unmute' });
                return res.json({ ok: true, jid: canon, muted: !!muteEndMs, muteEnd: muteEndMs || 0 });
            }
            if (typeof sock.chatModify !== 'function') {
                return res.status(501).json({ ok: false, error: 'muting chats is not supported by this bot version' });
            }
            await withTimeout(sock.chatModify({ mute: muteEndMs }, canon), 12000);
            chatStore.setChatMute?.(canon, muteEndMs || 0);
            emitEvent('chats', { jid: canon, action: muteEndMs ? 'mute' : 'unmute' });
            res.json({ ok: true, jid: canon, muted: !!muteEndMs, muteEnd: muteEndMs || 0 });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Set per-chat disappearing messages timer (Off / 24h / 7d / 90d) via Baileys disappearingMessagesInChat.
    const VALID_DISAPPEARING_SECS = new Set([0, 86400, 604800, 7776000]);
    app.post('/api/chat/disappearing', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, durationSec } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            const canon = canonicalChat(jid);
            if (canon.endsWith('@newsletter')) {
                return res.status(400).json({ ok: false, error: 'Disappearing messages are not supported in channels' });
            }
            const dur = Number(durationSec) || 0;
            if (!VALID_DISAPPEARING_SECS.has(dur)) {
                return res.status(400).json({ ok: false, error: 'Invalid duration (allowed: 0, 86400, 604800, 7776000)' });
            }
            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            await withTimeout(sock.sendMessage(canon, { disappearingMessagesInChat: dur > 0 ? dur : false }), 15000);
            chatStore.setDisappearing?.(canon, dur);
            if (canon.endsWith('@g.us') && groupMetaCache?.has?.(canon)) {
                const entry = groupMetaCache.get(canon);
                if (entry?.meta) entry.meta.ephemeralDuration = dur;
            }
            emitEvent('chats', { jid: canon, action: 'disappearing', disappearingDuration: dur });
            res.json({ ok: true, jid: canon, disappearingDuration: dur });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Clear all messages in a chat while keeping the chat row (synced via chatModify clear).
    app.post('/api/chat/clear', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@newsletter')) return res.status(400).json({ ok: false, error: 'cannot clear this chat' });
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const related = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
            let lastMessages = null;
            for (const k of related) {
                const msgs = store?.messages?.get(k);
                if (!msgs || !msgs.size) continue;
                const last = Array.from(msgs.values()).filter((m) => m?.key).pop();
                const lastPart = last?.key?.participant || last?.participant || last?.key?.participantAlt || null;
                lastMessages = lastMessageForSync(k, last?.key?.id, last?.key?.fromMe, lastPart, msgTs(last));
                if (lastMessages) break;
            }
            if (!lastMessages) {
                for (const k of related) {
                    const lk = chatStore.latestKey(k);
                    if (!lk) continue;
                    const participant = lk.sender && lk.sender !== k && !String(lk.sender).endsWith('@g.us') ? lk.sender : null;
                    lastMessages = lastMessageForSync(k, lk.id, lk.fromMe, participant, lk.ts);
                    if (lastMessages) break;
                }
            }
            if (lastMessages && typeof sock.chatModify === 'function') {
                await withTimeout(sock.chatModify({ clear: true, lastMessages }, canon), 15000);
            }
            for (const k of related) store?.messages?.delete(k);
            chatStore.clearChatMessages?.(related);
            emitEvent('message', { jid: canon });
            emitEvent('chats', { jid: canon, action: 'clear' });
            res.json({ ok: true, jid: canon });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Add / remove / promote / demote group participants.
    app.post('/api/group/participants', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, participants, action } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid) || !jid.endsWith('@g.us')) {
                return res.status(400).json({ ok: false, error: 'invalid group jid' });
            }
            const ALLOWED = new Set(['add', 'remove', 'promote', 'demote']);
            if (!ALLOWED.has(action)) return res.status(400).json({ ok: false, error: 'invalid action' });
            const rawList = Array.isArray(participants) ? participants : [participants];
            const cleanList = rawList
                .map((p) => {
                    const s = String(p || '').trim();
                    if (!s) return '';
                    if (s.includes('@')) return JID_RE.test(s) ? s : '';
                    const d = s.replace(/\D/g, '');
                    return d.length >= 7 && d.length <= 15 ? `${d}@s.whatsapp.net` : '';
                })
                .filter(Boolean);
            if (!cleanList.length) return res.status(400).json({ ok: false, error: 'no valid participants provided' });
            const sock = getSock();
            if (!sock || typeof sock.groupParticipantsUpdate !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const result = await withTimeout(sock.groupParticipantsUpdate(jid, cleanList, action), 15000);
            memberCache.delete(jid);
            groupAccessCache.delete(jid);
            groupMetaRawCache.delete(jid);
            emitEvent('message', { jid });
            emitEvent('chats', { jid });
            res.json({ ok: true, result });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Unfollow (leave) a WhatsApp Channel (@newsletter).
    app.post('/api/channel/unfollow', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid) || !jid.endsWith('@newsletter')) {
                return res.status(400).json({ ok: false, error: 'invalid channel jid' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.newsletterUnfollow === 'function') {
                await withTimeout(sock.newsletterUnfollow(jid), 15000);
            } else if (typeof sock.query === 'function') {
                const tag = typeof sock.generateMessageTag === 'function' ? sock.generateMessageTag() : `ch_unfollow_${Date.now()}`;
                await withTimeout(sock.query({
                    tag: 'iq',
                    attrs: { id: tag, type: 'get', to: 's.whatsapp.net', xmlns: 'w:mex' },
                    content: [{
                        tag: 'query',
                        attrs: { query_id: '9767147403369991' },
                        content: Buffer.from(JSON.stringify({ variables: { newsletter_id: jid } }), 'utf8'),
                    }],
                }), 15000);
            } else {
                return res.status(501).json({ ok: false, error: 'unfollowing channels is not supported by this bot version' });
            }
            channelMeta.delete(jid);
            channelMetaInFlight.delete(jid);
            channelNames.delete(jid);
            store?.messages?.delete?.(jid);
            chatStore.deleteChannel?.(jid);
            subscribedChannelsSyncedAt = 0;
            emitEvent('updates', { jid, action: 'unfollow' });
            emitEvent('chats', { jid, action: 'unfollow' });
            res.json({ ok: true, jid });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Exit (leave) a WhatsApp group.
    app.post('/api/group/leave', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid) || !jid.endsWith('@g.us')) {
                return res.status(400).json({ ok: false, error: 'invalid group jid' });
            }
            const sock = getSock();
            if (!sock || typeof sock.groupLeave !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            await withTimeout(sock.groupLeave(jid), 15000);
            memberCache.delete(jid);
            groupAccessCache.delete(jid);
            groupMetaRawCache.delete(jid);
            emitEvent('chats', { jid, action: 'leave' });
            emitEvent('message', { jid });
            res.json({ ok: true, jid });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Set or clear own member tag in a group (WhatsApp Web "Add member tag").
    app.post('/api/group/member-label', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, label } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid) || !jid.endsWith('@g.us')) {
                return res.status(400).json({ ok: false, error: 'invalid group jid' });
            }
            const clean = cleanDisplayName(String(label || '')).slice(0, 30);
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.updateMemberLabel === 'function') {
                await withTimeout(sock.updateMemberLabel(jid, clean), 12000);
            }
            const meJid = myPnJid() || myLidJid();
            if (meJid) recordMemberLabel(jid, meJid, clean, myLidJid());
            emitEvent('message', { jid });
            res.json({ ok: true, label: clean });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Star / unstar. Synced to the phone's starred messages (Baileys chatModify).
    app.post('/api/star', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId, star } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });
            if (typeof star !== 'boolean') return res.status(400).json({ ok: false, error: 'star must be true or false' });
            const found = findStored(jid, msgId);
            if (!found) return res.status(404).json({ ok: false, error: 'message not in recent store' });
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.star !== 'function') return res.status(501).json({ ok: false, error: 'starring is not supported by this bot version' });
            await sock.star(found.msg.key.remoteJid, [{ id: found.msg.key.id, fromMe: !!found.msg.key.fromMe }], star);
            const canonStar = canonicalChat(found.msg.key.remoteJid || jid);
            chatStore.setMsgMeta(canonStar, String(found.msg.key.id), { starred: star });
            emitEvent('message', { jid: canonStar });
            res.json({ ok: true, starred: star });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Edit (WhatsApp: own text messages within 15 minutes).
    app.post('/api/edit', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId, text } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });
            if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT_LEN) {
                return res.status(400).json({ ok: false, error: 'invalid text' });
            }
            const found = findStored(jid, msgId);
            if (!found) return res.status(404).json({ ok: false, error: 'message not in recent store' });
            if (!found.msg.key.fromMe) return res.status(403).json({ ok: false, error: 'you can only edit your own messages' });
            if (Date.now() - msgTs(found.msg) > 15 * 60 * 1000) {
                return res.status(400).json({ ok: false, error: 'WhatsApp only allows edits within 15 minutes' });
            }
            const inner = unwrapMessage(found.msg.message || {});
            if (!inner.conversation && !inner.extendedTextMessage) {
                return res.status(400).json({ ok: false, error: 'only text messages can be edited' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            await sock.sendMessage(found.msg.key.remoteJid, { text: text.trim(), edit: found.msg.key });
            const chat = canonicalChat(found.msg.key.remoteJid);
            chatStore.setMsgMeta(chat, msgId, { editText: text.trim(), edited: true });
            chatStore.updateIndexText(chat, msgId, text.trim());
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Forward one or more stored messages (or status updates) to another chat (max 10).
    app.post('/api/forward', requireAuth, jsonParser, async (req, res) => {
        try {
            const body = req.body || {};
            const jid = typeof body.jid === 'string' ? body.jid : (typeof body.fromJid === 'string' ? body.fromJid : '');
            const toJid = body.toJid;
            const stripCaption = Boolean(body.stripCaption);
            const msgIds = Array.isArray(body.msgIds)
                ? body.msgIds
                : (typeof body.msgId === 'string' && body.msgId ? [body.msgId] : []);
            const isStatusSrc = jid === 'status@broadcast' || jid === 'channel_status@broadcast';
            if (!isStatusSrc && !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof toJid !== 'string' || !JID_RE.test(toJid)) return res.status(400).json({ ok: false, error: 'invalid target jid' });
            if (!msgIds.length || msgIds.length > 10 || !msgIds.every((id) => typeof id === 'string' && MSG_ID_RE.test(id))) {
                return res.status(400).json({ ok: false, error: 'pick 1–10 valid messages' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (!isStatusSrc && await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            if (await blockedByAdminOnly(toJid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            let forwarded = 0, failed = 0;
            for (const id of msgIds) {
                try {
                    if (isStatusSrc) {
                        const raw = (store?.messages?.get(jid)?.get(id)) || (chatStore.getRaw?.(jid, id)) || null;
                        const inner = raw?.message ? unwrapMessage(raw.message) : null;
                        const media = inner ? extractMedia(inner) : null;
                        const indexed = chatStore.getIndexed?.(jid, id) || null;
                        const fwdCtx = { isForwarded: true };
                        let sent = null;
                        if (media && (media.kind === 'image' || media.kind === 'video' || media.kind === 'audio')) {
                            const resolved = await resolveMedia(jid, id);
                            if (resolved && !resolved.error && resolved.buf) {
                                const payload = {
                                    [media.kind]: resolved.buf,
                                    mimetype: resolved.mime || media.mime,
                                    contextInfo: fwdCtx,
                                };
                                if (media.kind !== 'audio') {
                                    const capText = stripCaption ? '' : (media.caption || '');
                                    if (capText) payload.caption = capText;
                                } else {
                                    payload.ptt = Boolean(inner?.audioMessage?.ptt);
                                }
                                sent = await sock.sendMessage(toJid, payload);
                            }
                        }
                        if (!sent) {
                            const origText = (
                                inner?.extendedTextMessage?.text ||
                                inner?.conversation ||
                                indexed?.text ||
                                ''
                            ).trim();
                            if (origText) {
                                sent = await sock.sendMessage(toJid, { text: origText, contextInfo: fwdCtx });
                            } else if (raw) {
                                sent = await sock.sendMessage(toJid, { forward: raw });
                            }
                        }
                        if (sent) {
                            afterOutgoing(toJid, sent);
                            forwarded++;
                        } else {
                            failed++;
                        }
                        continue;
                    }
                    const found = findStored(jid, id);
                    if (!found) { failed++; continue; }
                    let forwardMsg = found.msg;
                    if (stripCaption && forwardMsg?.message) {
                        try {
                            const cloned = JSON.parse(JSON.stringify(forwardMsg));
                            const m = cloned.message;
                            for (const k of ['imageMessage', 'videoMessage', 'documentMessage']) {
                                if (m[k] && typeof m[k].caption === 'string') m[k].caption = '';
                            }
                            if (m.ephemeralMessage?.message) {
                                for (const k of ['imageMessage', 'videoMessage', 'documentMessage']) {
                                    if (m.ephemeralMessage.message[k] && typeof m.ephemeralMessage.message[k].caption === 'string') {
                                        m.ephemeralMessage.message[k].caption = '';
                                    }
                                }
                            }
                            forwardMsg = cloned;
                        } catch (_) {}
                    }
                    const sent = await sock.sendMessage(toJid, { forward: forwardMsg });
                    afterOutgoing(toJid, sent);
                    forwarded++;
                } catch (_) { failed++; }
            }
            if (!forwarded && failed) {
                return res.status(404).json({ ok: false, error: 'Could not forward message', forwarded, failed });
            }
            res.json({ ok: true, forwarded, failed });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Create a poll (2–12 unique options). The message secret is kept so the
    // poll can be tallied and voted on from the web UI.
    app.post('/api/poll', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, name, options, selectableCount } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof name !== 'string' || !name.trim() || name.length > 255) {
                return res.status(400).json({ ok: false, error: 'poll question is required (max 255 chars)' });
            }
            if (!Array.isArray(options) || options.length < 2 || options.length > 12) {
                return res.status(400).json({ ok: false, error: 'a poll needs 2–12 options' });
            }
            if (await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            const opts = options.map((o) => (typeof o === 'string' ? o.trim() : '')).filter(Boolean);
            if (opts.length !== options.length || new Set(opts).size !== opts.length || opts.some((o) => o.length > 100)) {
                return res.status(400).json({ ok: false, error: 'options must be unique, non-empty and at most 100 chars' });
            }
            const sel = Number.isInteger(selectableCount) ? selectableCount : 1;
            if (sel < 0 || sel > opts.length) return res.status(400).json({ ok: false, error: 'invalid selectableCount' });
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const sent = await sock.sendMessage(jid, { poll: { name: name.trim(), values: opts, selectableCount: sel } });
            const secret = sent?.message?.messageContextInfo?.messageSecret;
            const chat = canonicalChat(jid);
            chatStore.setMsgMeta(chat, String(sent?.key?.id || ''), {
                poll: { name: name.trim(), selectableCount: sel, options: opts, votes: {} },
                pollSecret: secret ? toB64(secret) : null,
            });
            afterOutgoing(jid, sent);
            res.json({ ok: true, id: sent?.key?.id || null, voteable: !!secret });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Send one or more vCard contacts into a chat (matches WhatsApp Web Attachment -> Contact).
    app.post('/api/contact', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, contacts, quotedMsgId, quotedAbout } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (jid.endsWith('@newsletter')) {
                return res.status(400).json({ ok: false, error: 'Contacts cannot be shared in channels.' });
            }
            if (!jid.endsWith('@g.us') && isBlockedChat(jid)) {
                return res.status(403).json({ ok: false, error: 'You blocked this contact. Unblock to send a message.' });
            }
            if (jid.endsWith('@g.us') && isSuspendedGroup(jid)) {
                return res.status(403).json({ ok: false, error: 'This group is suspended' });
            }
            if (await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            if (!Array.isArray(contacts) || contacts.length < 1 || contacts.length > 20) {
                return res.status(400).json({ ok: false, error: 'select between 1 and 20 contacts' });
            }
            const qRes = resolveQuotedTarget(jid, quotedMsgId, quotedAbout);
            if (qRes.error) return res.status(qRes.errorStatus).json({ ok: false, error: qRes.error });
            const quoted = qRes.quoted;
            const clean = [];
            for (const c of contacts) {
                const phone = String(c?.phone || '').replace(/\D/g, '').slice(0, 16);
                const name = String(c?.name || '').trim().slice(0, 100);
                if (!phone || phone.length < 6) continue;
                const displayName = name || `+${phone}`;
                clean.push({ displayName, vcard: buildVcard(displayName, phone) });
            }
            if (!clean.length) {
                return res.status(400).json({ ok: false, error: 'each contact needs a valid phone number' });
            }
            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const displayName = clean.length === 1
                ? clean[0].displayName
                : `${clean[0].displayName} and ${clean.length - 1} other${clean.length - 1 === 1 ? '' : 's'}`;
            const sent = await sock.sendMessage(
                jid,
                { contacts: { displayName, contacts: clean } },
                quoted ? { quoted } : undefined
            );
            afterOutgoing(jid, sent);
            res.json({ ok: true, id: sent?.key?.id || null, count: clean.length });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not send contact' });
        }
    });

    // Create & send a WhatsApp Event (matches WhatsApp Web Attachment -> Event).
    app.post('/api/event', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, name, description, startTime, endTime, location, call, extraGuestsAllowed, quotedMsgId, quotedAbout } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (jid.endsWith('@newsletter')) {
                return res.status(400).json({ ok: false, error: 'Events cannot be created in channels.' });
            }
            if (!jid.endsWith('@g.us') && isBlockedChat(jid)) {
                return res.status(403).json({ ok: false, error: 'You blocked this contact. Unblock to send a message.' });
            }
            if (jid.endsWith('@g.us') && isSuspendedGroup(jid)) {
                return res.status(403).json({ ok: false, error: 'This group is suspended' });
            }
            if (await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });

            const evName = String(name || '').trim();
            if (!evName || evName.length > 100) {
                return res.status(400).json({ ok: false, error: 'event name is required (max 100 chars)' });
            }
            const startDate = new Date(startTime);
            if (!Number.isFinite(startDate.getTime())) {
                return res.status(400).json({ ok: false, error: 'valid start date & time is required' });
            }
            let endDate = null;
            if (endTime) {
                endDate = new Date(endTime);
                if (!Number.isFinite(endDate.getTime()) || endDate.getTime() <= startDate.getTime()) {
                    return res.status(400).json({ ok: false, error: 'end time must be after start time' });
                }
            }
            const qRes = resolveQuotedTarget(jid, quotedMsgId, quotedAbout);
            if (qRes.error) return res.status(qRes.errorStatus).json({ ok: false, error: qRes.error });
            const quoted = qRes.quoted;
            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const evPayload = {
                name: evName,
                description: String(description || '').trim().slice(0, 500),
                startDate,
                ...(endDate ? { endDate } : {}),
                ...(String(location || '').trim() ? { location: { name: String(location).trim().slice(0, 140) } } : {}),
                ...(call === 'audio' || call === 'video' ? { call, isScheduleCall: true } : {}),
                extraGuestsAllowed: Boolean(extraGuestsAllowed),
            };
            const sent = await sock.sendMessage(jid, { event: evPayload }, quoted ? { quoted } : undefined);
            afterOutgoing(jid, sent);
            res.json({ ok: true, id: sent?.key?.id || null });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not create event' });
        }
    });

    // Vote on a poll from the web UI.
    //  • @newsletter channels: sends an unencrypted <message type="poll"><meta polltype="vote"/><votes>...</votes>
    //    stanza via sock.newsletterSendPollVote (or raw sock.query when clearing a vote).
    //  • DM / group chats: encrypts the vote via webChatPoll.js and relays as pollUpdateMessage.
    app.post('/api/pollvote', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, pollId } = req.body || {};
            const options = Array.isArray(req.body?.options) ? req.body.options : req.body?.selected;
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof pollId !== 'string' || !MSG_ID_RE.test(pollId)) return res.status(400).json({ ok: false, error: 'invalid pollId' });
            if (!Array.isArray(options) || options.length > 12 || !options.every((o) => typeof o === 'string' && o.length > 0)) {
                return res.status(400).json({ ok: false, error: 'invalid options' });
            }
            const uniqueOptions = Array.from(new Set(options));
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });

            // ── WhatsApp Channel (@newsletter) poll vote (unencrypted SHA-256 hashes) ──
            if (jid.endsWith('@newsletter')) {
                const found = findStored(jid, pollId);
                const curMeta = chatStore.getMsgMeta(jid, pollId) || {};
                const inner = found?.msg?.message ? unwrapMessage(found.msg.message) : null;
                const pc = inner ? pollCreationOf(inner) : null;
                const validOpts = (curMeta.poll?.options?.length)
                    ? curMeta.poll.options
                    : (pc?.options || []).map((o) => o?.optionName || '').filter(Boolean);
                if (!validOpts.length) {
                    return res.status(404).json({ ok: false, error: 'poll options unavailable — reopen channel to sync' });
                }
                if (!uniqueOptions.every((o) => validOpts.includes(o))) {
                    return res.status(400).json({ ok: false, error: 'unknown option' });
                }
                const rawSel = pc?.selectableOptionsCount ?? pc?.selectableCount ?? curMeta.poll?.selectableCount;
                const max = (rawSel != null && Number.isFinite(Number(rawSel))) ? Math.max(0, Math.round(Number(rawSel))) : 1;
                if (max > 0 && uniqueOptions.length > max) {
                    return res.status(400).json({ ok: false, error: `pick at most ${max}` });
                }
                const rawSrv = found?.msg?.key?.server_id
                    || (found?.msg?.newsletterServerId ? toLongNumber(found.msg.newsletterServerId) : null)
                    || curMeta.serverId
                    || (/^\d+$/.test(pollId) ? pollId : null);
                const serverId = rawSrv ? String(rawSrv) : '';
                if (!serverId) {
                    return res.status(400).json({ ok: false, error: 'channel poll server id unavailable — reopen channel to sync' });
                }

                let voteMsgId = '';
                if (uniqueOptions.length > 0 && typeof sock.newsletterSendPollVote === 'function') {
                    const out = await sock.newsletterSendPollVote(jid, serverId, uniqueOptions);
                    voteMsgId = String(out?.id || newMsgId(sock));
                } else if (typeof sock.query === 'function') {
                    voteMsgId = typeof sock.generateMessageTag === 'function' ? sock.generateMessageTag() : newMsgId(sock);
                    await sock.query({
                        tag: 'message',
                        attrs: { to: jid, id: voteMsgId, type: 'poll', server_id: serverId },
                        content: [
                            { tag: 'meta', attrs: { polltype: 'vote' } },
                            {
                                tag: 'votes',
                                attrs: {},
                                content: uniqueOptions.map((name) => ({
                                    tag: 'vote',
                                    attrs: {},
                                    content: pollCrypto.optionHash(name),
                                })),
                            },
                        ],
                    });
                } else {
                    return res.status(501).json({ ok: false, error: 'channel poll voting is not supported by this socket' });
                }

                // Optimistically adjust per-option tallies so the UI reflects the vote immediately
                const prevMy = Array.isArray(curMeta.myChannelPollVote) ? curMeta.myChannelPollVote : [];
                const nextHashes = { ...(curMeta.channelPollHashes || {}) };
                const nextCounts = {
                    ...(curMeta.channelPollCounts || (mapPollHashesToCounts(validOpts, nextHashes) || {})),
                };
                for (const opt of validOpts) {
                    if (nextCounts[opt] == null) nextCounts[opt] = 0;
                }
                for (const removed of prevMy) {
                    if (!uniqueOptions.includes(removed) && validOpts.includes(removed)) {
                        const c = Math.max(0, (Number(nextCounts[removed]) || 0) - 1);
                        nextCounts[removed] = c;
                        nextHashes[pollCrypto.optionHash(removed).toString('hex')] = c;
                    }
                }
                for (const added of uniqueOptions) {
                    if (!prevMy.includes(added)) {
                        const c = Math.max(0, (Number(nextCounts[added]) || 0) + 1);
                        nextCounts[added] = c;
                        nextHashes[pollCrypto.optionHash(added).toString('hex')] = c;
                    }
                }
                chatStore.setMsgMeta(jid, pollId, {
                    serverId,
                    poll: curMeta.poll || { name: pc?.name || '', selectableCount: max, options: validOpts, votes: {} },
                    myChannelPollVote: uniqueOptions,
                    channelPollHashes: nextHashes,
                    channelPollCounts: nextCounts,
                });
                emitEvent('message', { jid });
                return res.json({ ok: true, id: voteMsgId, selected: uniqueOptions });
            }

            // ── Regular DM / Group E2EE poll vote ──
            const found = findStored(jid, pollId);
            if (!found) return res.status(404).json({ ok: false, error: 'poll not in recent store' });
            const chat = canonicalChat(found.chat);
            let meta = chatStore.getMsgMeta(chat, pollId);
            if ((!meta?.poll || !meta.pollSecret) && found.msg?.message) {
                rememberPollCreation(chat, found.msg, unwrapMessage(found.msg.message));
                meta = chatStore.getMsgMeta(chat, pollId);
            }
            if (!meta?.poll || !meta.pollSecret) {
                return res.status(400).json({ ok: false, error: 'this poll cannot be voted on from the web' });
            }
            if (!uniqueOptions.every((o) => meta.poll.options.includes(o))) {
                return res.status(400).json({ ok: false, error: 'unknown option' });
            }
            const max = meta.poll.selectableCount || 0;
            if (max && uniqueOptions.length > max) return res.status(400).json({ ok: false, error: `pick at most ${max}` });
            const voterPn = myPnJid();
            if (!voterPn) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const creatorRaw = found.msg.key.fromMe ? (myLidJid() || voterPn) : (msgSenderOf(found.msg) || found.msg.key.remoteJid);
            const creatorJid = creatorRaw.endsWith('@lid')
                ? creatorRaw
                : (jidCandidates(creatorRaw).find((j) => j.endsWith('@lid')) || creatorRaw);
            const { encPayload, encIv } = pollCrypto.encryptPollVote(
                { pollEncKey: meta.pollSecret, pollMsgId: pollId, pollCreatorJid: creatorJid, voterJid: voterPn },
                uniqueOptions
            );
            const id = newMsgId(sock);
            await sock.relayMessage(found.msg.key.remoteJid, {
                pollUpdateMessage: {
                    pollCreationMessageKey: found.msg.key,
                    vote: { encPayload, encIv },
                    senderTimestampMs: Date.now(),
                    metadata: {},
                },
            }, { messageId: id });
            applyVote(chat, pollId, voterPn, uniqueOptions, Date.now());
            emitEvent('message', { jid: chat });
            res.json({ ok: true, id, selected: uniqueOptions });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Group members for the @mention picker (cached 5 minutes).
    const memberCache = new Map(); // group jid -> { ts, list }
    // Phone-number address for each group participant, where we can work it out:
    // the participant's phoneNumber field, the id itself, the saved LID↔PN map,
    // then a short live lookup for LID-only members. Capped so big groups stay fast.
    async function resolvePhoneNumbers(parts, sock) {
        const isPn = (j) => /@s\.whatsapp\.net$/.test(j) && !!digits(j);
        const out = new Map();
        const needLive = [];
        for (const p of parts) {
            const id = String(p?.id || '');
            if (!id) continue;
            const field = String(p?.phoneNumber || '');
            const fromField = field ? (field.includes('@') ? field : digits(field) + '@s.whatsapp.net') : '';
            const pn = [fromField, id, canonicalChat(id)].find(isPn);
            if (pn) out.set(id, pn);
            else if (id.endsWith('@lid')) needLive.push(p);
        }
        // Same retrying lookup the bot uses for group members: Baileys learns
        // LID↔number pairs over a few seconds after a group is read.
        if (needLive.length && sock) {
            const jidHelper = require('./jidHelper');
            await withTimeout(
                jidHelper.preloadLidResolution(sock, needLive, { maxWaitMs: 4000, intervalMs: 800 }),
                6000,
            ).catch(() => {});
            for (const p of needLive) {
                const id = String(p.id);
                const pn = canonicalChat(id);
                if (isPn(pn)) out.set(id, pn);
            }
        }
        // Still unresolved: tell the caller, so the result is cached only briefly.
        out.unresolved = needLive.filter((p) => !out.has(String(p.id))).length;
        return out;
    }

    app.get('/api/groupmembers', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid) || !jid.endsWith('@g.us')) return res.status(400).json({ ok: false, error: 'invalid group jid' });
        const cached = memberCache.get(jid);
        if (cached && Date.now() - cached.ts < (cached.ttl || 5 * 60 * 1000)) return res.json({ ok: true, members: cached.list });
        const sock = getSock();
        if (!sock || typeof sock.groupMetadata !== 'function') return res.status(503).json({ ok: false, error: 'bot is not connected' });
        try {
            const meta = await withTimeout(sock.groupMetadata(jid), 6000);
            const mine = myDigits();
            const parts = meta?.participants || [];
            // Messages are stored under the phone-number (PN) address, so every
            // member is shown and opened by that address, never by a raw LID.
            const pnFor = await resolvePhoneNumbers(parts, sock);
            const list = parts
                .map((p) => {
                    const id = String(p?.id || '');
                    const pn = pnFor.get(id) || null;
                    const chatJid = pn || canonicalChat(id);
                    const name = (pn && chatStore.phonebookName(pn))
                        || chatStore.senderName(id)
                        || (pn ? '+' + digits(pn) : 'unknown number');
                    const me = mine.has(digits(id)) || [p?.lid, p?.phoneNumber].some((x) => x && mine.has(digits(x)));
                    return { jid: chatJid, name, admin: !!p?.admin, me };
                })
                .filter((m) => m.jid && JID_RE.test(m.jid));
            // Incomplete lists are re-checked soon, so names fill in as Baileys learns them.
            const ttl = pnFor.unresolved ? 30 * 1000 : 5 * 60 * 1000;
            memberCache.set(jid, { ts: Date.now(), list, ttl });
            res.json({ ok: true, members: list });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    /* ── Pending group join requests (admin review banner & modal) ────── */
    const joinRequestCache = new Map(); // group jid -> { ts, list }
    const JOIN_REQ_CACHE_TTL = 15 * 1000;
    const JOIN_REQ_WRAPPER_KEYS = ['participants', 'requests', 'pending', 'pendingRequests', 'data', 'results', 'items', 'list'];

    function invalidateJoinRequests(jid) {
        if (!jid) return;
        const s = String(jid);
        joinRequestCache.delete(s);
        const canon = canonicalChat(s);
        if (canon) joinRequestCache.delete(canon);
    }

    function unwrapPendingJoinList(raw, depth = 0) {
        if (Array.isArray(raw)) return raw;
        if (!raw || typeof raw !== 'object' || depth > 3) return [];
        for (const key of JOIN_REQ_WRAPPER_KEYS) {
            if (Array.isArray(raw[key])) return raw[key];
            if (raw[key] && typeof raw[key] === 'object') {
                const nested = unwrapPendingJoinList(raw[key], depth + 1);
                if (nested.length) return nested;
            }
        }
        return Object.values(raw).filter((v) => v && typeof v === 'object');
    }

    function normalizeRequesterJid(val) {
        if (val && typeof val === 'object') {
            if (typeof val._serialized === 'string') val = val._serialized;
            else if (val.user && val.server) val = `${val.user}@${val.server}`;
            else return null;
        }
        if (typeof val !== 'string' && typeof val !== 'number') return null;
        const s = String(val).trim();
        if (!s) return null;
        if (!s.includes('@')) {
            const d = s.replace(/\D/g, '');
            return d.length >= 7 && d.length <= 15 ? `${d}@s.whatsapp.net` : null;
        }
        const [uRaw, srvRaw] = s.split('@');
        const u = uRaw.split(':')[0].trim();
        const srv = String(srvRaw || '').trim().toLowerCase();
        if (!u || !srv || srv === 'g.us' || srv === 'broadcast' || srv === 'newsletter') return null;
        return `${u}@${srv}`;
    }

    function parsePendingJoinRequests(raw) {
        const rows = unwrapPendingJoinList(raw);
        const seen = new Set();
        const out = [];
        for (const item of rows) {
            const cands = [];
            const add = (v) => {
                const j = normalizeRequesterJid(v);
                if (j && !cands.includes(j)) cands.push(j);
            };
            let requestMethod = '';
            let requestTime = null;
            let username = '';
            let notify = '';
            if (typeof item === 'string' || typeof item === 'number') {
                add(item);
            } else if (item && typeof item === 'object') {
                for (const k of ['phoneNumber', 'phone_number', 'pn', 'participantPn', 'participant_pn']) add(item[k]);
                for (const k of ['jid', 'id', 'participant', 'user', 'author']) add(item[k]);
                for (const k of ['lid', 'participantLid', 'participant_lid']) add(item[k]);
                requestMethod = String(item.request_method || item.requestMethod || '').trim();
                const rt = Number(item.request_time || item.requestTime || item.timestamp || 0);
                if (Number.isFinite(rt) && rt > 0) requestTime = rt > 1e12 ? rt : rt * 1000;
                const u = cleanDisplayName(item.username || '');
                if (u) username = u.startsWith('@') ? u : `@${u}`;
                notify = cleanDisplayName(item.notify || item.pushName || item.name || '');
            }
            if (!cands.length) continue;
            const pnJid = cands.find((c) => c.endsWith('@s.whatsapp.net')) || null;
            const lidJid = cands.find((c) => c.endsWith('@lid')) || null;
            if (pnJid && lidJid) getJidMap().link(lidJid, pnJid);
            const jid = pnJid || cands[0];
            const altJid = (pnJid && lidJid) ? (jid === pnJid ? lidJid : pnJid) : (cands[1] || null);
            const canon = canonicalChat(jid);
            const dedupKey = canon || jid;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            const phone = canon.endsWith('@s.whatsapp.net')
                ? '+' + digits(canon)
                : (pnJid ? '+' + digits(pnJid) : '');
            const resolved = resolveStubActorName(canon) || (lidJid ? resolveStubActorName(lidJid) : null);
            let name = '';
            if (resolved?.name && !/^\d{6,15}$/.test(resolved.name)) {
                name = resolved.isPush ? `~ ${resolved.name.replace(/^~\s*/, '')}` : resolved.name;
            } else if (username) {
                name = username;
            } else if (notify) {
                name = `~ ${notify.replace(/^~\s*/, '')}`;
            } else if (phone) {
                name = phone;
            } else {
                name = String(jid).split('@')[0];
            }
            out.push({ jid, altJid, name, phone, requestMethod, requestTime });
        }
        out.sort((a, b) => (b.requestTime || 0) - (a.requestTime || 0));
        return out;
    }

    async function getPendingJoinRequests(jid, force = false) {
        if (!String(jid).endsWith('@g.us')) return [];
        if (!force) {
            const hit = joinRequestCache.get(jid);
            if (hit && Date.now() - hit.ts < JOIN_REQ_CACHE_TTL) return hit.list;
        }
        const sock = getSock();
        if (!sock || typeof sock.groupRequestParticipantsList !== 'function') return [];
        try {
            const raw = await withTimeout(sock.groupRequestParticipantsList(jid), 2500);
            const list = parsePendingJoinRequests(raw);
            joinRequestCache.set(jid, { ts: Date.now(), list });
            return list;
        } catch (_) {
            const hit = joinRequestCache.get(jid);
            if (hit && Date.now() - hit.ts < 60 * 1000) return hit.list;
            joinRequestCache.set(jid, { ts: Date.now(), list: [] });
            return [];
        }
    }

    app.get('/api/group/requests', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid) || !jid.endsWith('@g.us')) {
            return res.status(400).json({ ok: false, error: 'invalid group jid' });
        }
        const sock = getSock();
        if (!sock || typeof sock.groupRequestParticipantsList !== 'function') {
            return res.status(503).json({ ok: false, error: 'bot is not connected' });
        }
        try {
            const requests = await getPendingJoinRequests(jid, true);
            res.json({ ok: true, jid, requests });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not fetch join requests' });
        }
    });

    app.post('/api/group/requests', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, participants, action } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid) || !jid.endsWith('@g.us')) {
                return res.status(400).json({ ok: false, error: 'invalid group jid' });
            }
            if (action !== 'approve' && action !== 'reject') {
                return res.status(400).json({ ok: false, error: 'action must be approve or reject' });
            }
            if (!Array.isArray(participants) || !participants.length || participants.length > 50) {
                return res.status(400).json({ ok: false, error: 'participants must be a non-empty array (max 50)' });
            }
            const sock = getSock();
            if (!sock || typeof sock.groupRequestParticipantsUpdate !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const results = [];
            for (const entry of participants) {
                const primary = normalizeRequesterJid(typeof entry === 'object' ? entry?.jid : entry);
                const alt = typeof entry === 'object' && entry?.altJid ? normalizeRequesterJid(entry.altJid) : null;
                if (!primary) continue;
                try {
                    let resp = await withTimeout(sock.groupRequestParticipantsUpdate(jid, [primary], action), 8000);
                    let item = Array.isArray(resp) ? resp[0] : null;
                    let status = String(item?.status || '200');
                    if (status !== '200' && alt && alt !== primary) {
                        resp = await withTimeout(sock.groupRequestParticipantsUpdate(jid, [alt], action), 8000);
                        item = Array.isArray(resp) ? resp[0] : null;
                        status = String(item?.status || '200');
                    }
                    results.push({ jid: primary, status, ok: status === '200' });
                } catch (e) {
                    if (alt && alt !== primary) {
                        try {
                            const resp = await withTimeout(sock.groupRequestParticipantsUpdate(jid, [alt], action), 8000);
                            const item = Array.isArray(resp) ? resp[0] : null;
                            const status = String(item?.status || '200');
                            results.push({ jid: primary, status, ok: status === '200' });
                            continue;
                        } catch (_) {}
                    }
                    results.push({ jid: primary, status: 'error', ok: false, error: e?.message || 'failed' });
                }
            }
            invalidateJoinRequests(jid);
            const remaining = await getPendingJoinRequests(jid, true);
            emitEvent('message', { jid: canonicalChat(jid) });
            res.json({ ok: true, action, results, remainingCount: remaining.length, requests: remaining });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not update join requests' });
        }
    });

    app.post('/api/send', requireAuth, sendParser, async (req, res) => {
        try {
            const { jid, text, media, quotedMsgId, quotedAbout } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (jid.endsWith('@newsletter')) {
                const chanMeta = await loadChannelMeta(jid);
                if (!chanMeta?.canPost) {
                    return res.status(403).json({ ok: false, error: 'Only channel admins can post updates to this channel.' });
                }
            }
            if (!jid.endsWith('@g.us') && !jid.endsWith('@newsletter') && isBlockedChat(jid)) {
                return res.status(403).json({ ok: false, error: 'You blocked this contact. Unblock to send a message.' });
            }
            if (jid.endsWith('@g.us') && isSuspendedGroup(jid)) {
                return res.status(403).json({ ok: false, error: 'This group is suspended' });
            }
            if (await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            // Quoted reply: supports replying to an existing stored message OR quoting a contact's About!
            const qRes = resolveQuotedTarget(jid, quotedMsgId, quotedAbout, { strictMissing: true });
            if (qRes.error) return res.status(qRes.errorStatus).json({ ok: false, error: qRes.error });
            const quoted = qRes.quoted;
            const caption = typeof text === 'string' ? text : '';
            if (caption.length > MAX_TEXT_LEN) {
                return res.status(400).json({ ok: false, error: `message too long (max ${MAX_TEXT_LEN})` });
            }
            let payload;
            let outgoingLinkPreview = null;
            let outgoingViewOnceKind = null;
            let outgoingMediaCache = null;
            if (media && typeof media === 'object') {
                const { mime, data, fileName, kind, asDocument, viewOnce } = media;
                const wantViewOnce = viewOnce === true && !String(jid).endsWith('@newsletter');
                if (typeof mime !== 'string' || typeof data !== 'string') {
                    return res.status(400).json({ ok: false, error: 'invalid media' });
                }
                const buf = Buffer.from(data, 'base64');
                if (!buf.length || buf.length > MAX_MEDIA_BYTES) {
                    return res.status(400).json({ ok: false, error: `media too large (max ${MAX_MEDIA_BYTES / 1024 / 1024}MB)` });
                }
                const safeName = typeof fileName === 'string' && fileName ? fileName.slice(0, 120) : null;
                if (asDocument === true || kind === 'document') {
                    payload = {
                        document: buf,
                        mimetype: mime || 'application/octet-stream',
                        fileName: safeName || 'file',
                        ...(caption ? { caption } : {}),
                    };
                    outgoingMediaCache = { buf, mime: mime || 'application/octet-stream', fileName: safeName || 'file', kind: 'document' };
                } else if (kind === 'sticker') {
                    let webpBuf = buf;
                    if (!/^image\/webp\b/i.test(mime)) {
                        try {
                            webpBuf = await convertToWebpSticker(buf);
                        } catch (convErr) {
                            return res.status(400).json({ ok: false, error: 'could not convert image to WebP sticker' });
                        }
                    }
                    payload = { sticker: webpBuf };
                    outgoingMediaCache = { buf: webpBuf, mime: 'image/webp', fileName: 'sticker.webp', kind: 'sticker' };
                } else if (kind === 'audio') {
                    payload = { audio: buf, mimetype: mime || 'audio/mpeg', ptt: false };
                    outgoingMediaCache = { buf, mime: mime || 'audio/mpeg', fileName: safeName || 'audio.mp3', kind: 'audio' };
                } else if (mime.startsWith('image/')) {
                    payload = { image: buf, ...(caption ? { caption } : {}), ...(wantViewOnce ? { viewOnce: true } : {}) };
                    if (wantViewOnce) outgoingViewOnceKind = 'image';
                    else outgoingMediaCache = { buf, mime, fileName: safeName || 'photo.jpg', kind: 'image' };
                } else if (mime.startsWith('video/')) {
                    payload = { video: buf, ...(caption ? { caption } : {}), ...(wantViewOnce ? { viewOnce: true } : {}) };
                    if (wantViewOnce) outgoingViewOnceKind = 'video';
                    else outgoingMediaCache = { buf, mime, fileName: safeName || 'video.mp4', kind: 'video' };
                } else if (mime.startsWith('audio/')) {
                    payload = { audio: buf, mimetype: mime };
                    outgoingMediaCache = { buf, mime, fileName: safeName || 'audio', kind: 'audio' };
                } else {
                    payload = {
                        document: buf,
                        mimetype: mime || 'application/octet-stream',
                        fileName: safeName || 'file',
                        ...(caption ? { caption } : {}),
                    };
                    outgoingMediaCache = { buf, mime: mime || 'application/octet-stream', fileName: safeName || 'file', kind: 'document' };
                }
            } else {
                if (!caption.trim()) {
                    return res.status(400).json({ ok: false, error: 'empty message' });
                }
                payload = { text: caption };
                const foundLink = extractFirstLinkUrl(caption);
                if (foundLink) {
                    const lp = await Promise.race([
                        fetchUrlLinkPreview(foundLink.url).catch(() => null),
                        new Promise((r) => setTimeout(() => r(null), 2000)),
                    ]);
                    if (lp && lp.title) {
                        payload.linkPreview = {
                            'canonical-url': lp.url,
                            'matched-text': foundLink.matchedText,
                            title: lp.title,
                            description: lp.description || '',
                            ...(lp.jpegBuf ? { jpegThumbnail: lp.jpegBuf } : {}),
                        };
                        outgoingLinkPreview = {
                            title: lp.title,
                            description: lp.description || '',
                            url: lp.url,
                            domain: lp.domain || '',
                            thumbnail: lp.thumbnail || null,
                        };
                    }
                }
            }
            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const mentions = Array.isArray(req.body?.mentions)
                ? req.body.mentions.filter((j) => typeof j === 'string' && JID_RE.test(j)).slice(0, 50)
                : [];
            if (mentions.length && payload && typeof payload === 'object') payload.mentions = mentions;
            const sent = await sock.sendMessage(jid, payload, quoted ? { quoted } : undefined);
            if (outgoingLinkPreview && sent?.key?.id) {
                chatStore.setMsgMeta(canonicalChat(jid), String(sent.key.id), { linkPreview: outgoingLinkPreview });
            }
            if (outgoingViewOnceKind && sent?.key?.id) {
                chatStore.setMsgMeta(canonicalChat(jid), String(sent.key.id), {
                    viewOnce: { kind: outgoingViewOnceKind, opened: false, canView: false },
                });
            }
            // Keep our own outgoing message in the recent store + search index (under PN + LID aliases
            // so Baileys getMessage() always finds it if the recipient sends a <receipt type="retry">).
            const canonSend = canonicalChat(jid);
            if (outgoingMediaCache && sent?.key?.id && Buffer.isBuffer(outgoingMediaCache.buf) && outgoingMediaCache.buf.length) {
                cacheMedia(`${canonSend}|${sent.key.id}`, {
                    buf: outgoingMediaCache.buf,
                    size: outgoingMediaCache.buf.length,
                    mime: outgoingMediaCache.mime,
                    fileName: outgoingMediaCache.fileName,
                    kind: outgoingMediaCache.kind,
                    ts: Date.now(),
                });
            }
            try { store?.storeMessage?.(canonSend || jid, sent, getJidMap().related(canonSend || jid)); } catch (_) {}
            try {
                if (canonSend && sent?.key?.remoteJid && sent.key.remoteJid !== canonSend) {
                    chatStore.logMessage({ ...sent, key: { ...sent.key, remoteJid: canonSend } });
                } else {
                    chatStore.logMessage(sent);
                }
            } catch (_) {}
            try {
                const msgId = sent?.key?.id;
                const initialStatus = ownChatLabel(canonSend) ? STATUS.READ : STATUS.SERVER_ACK;
                const bestAlready = msgId ? chatStore.getBestStatusByMsgId?.(msgId) : null;
                recordStatusMeta(canonSend, msgId, pickBestStatus(initialStatus, bestAlready));
            } catch (_) {}
            try {
                const sentPreview = String(messageText(sent) || '').slice(0, 120);
                if (sentPreview) {
                    chatStore.upsertChat?.({
                        jid: canonSend,
                        isGroup: canonSend.endsWith('@g.us'),
                        lastTs: msgTs(sent) || Date.now(),
                        preview: sentPreview,
                        lastFromMe: true,
                        lastMsgId: sent?.key?.id ? String(sent.key.id) : undefined,
                        lastMedia: mediaKindOf(sent),
                        unreadCount: -1,
                        muteEnd: -1,
                    });
                    emitEvent('chats', { jid: canonSend });
                }
            } catch (_) {}
            if (quoted) {
                // Fallback descriptor if the sent echo lacks contextInfo.
                try {
                    if (!slimMessage(sent).quoted) {
                        const qd = quotedDescriptor(quoted);
                        if (qd.fromMe) {
                            qd.pushName = 'You';
                        } else {
                            const targetJid = canonSend.endsWith('@g.us') ? canonicalChat(qd.sender) : canonSend;
                            const saved = savedContactName(targetJid);
                            if (saved) qd.pushName = saved;
                        }
                        chatStore.setMsgMeta(canonSend, sent?.key?.id, { quoted: qd });
                    }
                } catch (_) {}
            }
            res.json({ ok: true, id: sent?.key?.id || null });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.post('/api/logout', requireAuth, (req, res) => {
        if (typeof deps?.onLogout === 'function') {
            return deps.onLogout(req, res);
        }
        const token = parseCookies(req)[SESSION_COOKIE];
        if (token) sessions.delete(token);
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
        res.json({ ok: true });
    });

    /* ── handle returned to index.js ────────────────────────────────────── */

    // Calls from the `call` event. Only unanswered incoming calls are kept, as a
    // "Missed voice call" row in the chat they came from.
    // chats.upsert / chats.update / chats.set — persist chat directory metadata & flags.
    function handleChats(list, source) {
        try {
            const items = Array.isArray(list) ? list : [];
            let flagged = 0, archived = 0, persisted = 0;
            for (const c of items) {
                if (!c?.id) continue;
                const rawId = String(c.id);
                if (rawId === 'status@broadcast' || rawId.endsWith('@broadcast')) continue;
                const rawDisplayName = cleanDisplayName(c.name || c.displayName || '');
                const dmName = isUsernameHandle(rawDisplayName) ? '' : rawDisplayName;
                const dmUsername = normalizeUsernameHandle(c.username || (isUsernameHandle(rawDisplayName) ? rawDisplayName : ''));
                const displayName = cleanDisplayName(c.name || c.displayName || c.username || '');
                if (rawId.endsWith('@newsletter')) {
                    const nlTs = toTsMs(c.conversationTimestamp || c.lastMessageRecvTimestamp || c.t || c.lastMsgTimestamp || 0);
                    recordDiscoveredChannel(rawId, {
                        name: displayName,
                        createdTs: nlTs,
                    });
                    if (typeof c.unreadCount === 'number' && Number.isFinite(c.unreadCount)) {
                        if (c.unreadCount === 0) {
                            markNewsletterRead(rawId, Math.max(Date.now(), nlTs), { emit: true });
                        } else if (c.unreadCount < 0) {
                            chatStore.setFlag(rawId, 'manual_unread', true);
                            emitEvent('updates', { channel: rawId, action: 'unread' });
                        } else if (source !== 'chats.update') {
                            const cnt = Math.floor(c.unreadCount);
                            chatStore.setChannelUnread?.(rawId, cnt);
                            const cachedNl = channelMeta.get(rawId);
                            if (cachedNl) cachedNl.unreadCount = cnt;
                            if (nlTs > 0) chatStore.setRead(rawId, Math.max(chatStore.getRead(rawId), nlTs));
                            emitEvent('updates', { channel: rawId });
                        }
                    }
                    if (c.markedAsUnread === true) {
                        chatStore.setFlag(rawId, 'manual_unread', true);
                        emitEvent('updates', { channel: rawId, action: 'unread' });
                    }
                    continue;
                }
                const canon = canonicalChat(rawId);
                const isGroup = canon.endsWith('@g.us');

                if (isGroup && rawDisplayName) groupNames.set(canon, rawDisplayName);
                else if (!isGroup && !isMetaAiJid(canon) && (dmName || dmUsername || c.lidJid || c.accountLid || c.pnJid)) {
                    handleContacts([{
                        id: rawId,
                        lid: c.lidJid || c.accountLid,
                        phoneNumber: c.pnJid,
                        ...(dmName ? { name: dmName } : {}),
                        ...(dmUsername ? { username: dmUsername } : {}),
                    }]);
                }

                if ('pinned' in c && c.pinned !== undefined) {
                    const isPinned = c.pinned === true || toTsMs(c.pinned) > 0;
                    for (const alias of getJidMap().related(canon)) {
                        chatStore.setFlag(alias, 'pinned', isPinned);
                    }
                }
                if (typeof c.archived === 'boolean') {
                    flagged++;
                    if (c.archived) archived++;
                    for (const alias of getJidMap().related(canon)) {
                        chatStore.setArchived(alias, c.archived);
                    }
                }

                let upsertUnread = -1;
                if (typeof c.unreadCount === 'number' && Number.isFinite(c.unreadCount)) {
                    if (c.unreadCount === 0) {
                        markChatReadAllAliases(canon, Date.now(), { emit: true });
                    } else if (c.unreadCount < 0) {
                        // Baileys app-state markChatAsReadAction(read: false) emits unreadCount: -1.
                        chatStore.setFlag(canon, 'manual_unread', true);
                    } else if (source !== 'chats.update') {
                        // Only chats.upsert / chats.set carry absolute unread counts.
                        // Baileys processMessage emits chats.update with unreadCount: 1 as a
                        // per-message +1 delta — overwriting webchat_chats.unread_count with 1
                        // would wipe the existing baseline (e.g. 103 -> 1). Live messages are
                        // already counted via countSince(lastRead).
                        upsertUnread = Math.floor(c.unreadCount);
                        const syncTs = toTsMs(c.conversationTimestamp || c.lastMessageRecvTimestamp || c.t || 0);
                        if (syncTs > 0) {
                            chatStore.setRead(canon, Math.max(chatStore.getRead(canon), syncTs), { keepSyncedUnread: true });
                        }
                    }
                }
                if (c.markedAsUnread === true) chatStore.setFlag(canon, 'manual_unread', true);
                if (isGroup && (c.suspended === true || c.terminated === true)) {
                    chatStore.setFlag(canon, 'suspended', true);
                } else if (isGroup && c.suspended === false) {
                    chatStore.setFlag(canon, 'suspended', false);
                }

                const lastTs = toTsMs(c.conversationTimestamp || c.lastMessageRecvTimestamp || c.t || 0);
                const muteEnd = c.muteEndTime !== undefined
                    ? (c.muteEndTime === null ? 0 : toTsMs(c.muteEndTime))
                    : -1;

                // Do not resurrect empty deleted chats from a bare pinAction (no timestamp/name/archive).
                const worthStoring = source === 'chats.upsert' || source === 'chats.set' ||
                    !!displayName || lastTs > 0 || c.archived === true ||
                    upsertUnread > 0 || c.unreadCount === -1 || c.markedAsUnread === true || muteEnd > 0;
                if (worthStoring) {
                    chatStore.upsertChat?.({
                        jid: canon,
                        name: displayName || null,
                        isGroup,
                        lastTs,
                        preview: null,
                        unreadCount: upsertUnread,
                        muteEnd,
                    });
                    persisted++;
                }
            }
            // Counts only (no chat IDs) routed through injectable logger (silent in multi-tenant worker).
            log(`[webchat] ${source || 'chats'} event: ${items.length} chats, ${persisted} synced, ${flagged} with archive flag, ${archived} archived`);
            if (items.length) {
                emitEvent('chats', { count: items.length });
                queueAvatarPrewarm(items.map((c) => c?.id).filter(Boolean));
            }
        } catch (_) {}
    }

    // Live call session tracking & raw <call> stanza metadata cache.
    // WhatsApp multi-device sends mirror <call from="YOUR_OWN_JID"> stanzas when you reject/accept/end
    // a call on your primary phone, and sends <terminate> (without reason="timeout") when the caller
    // hangs up before you pick up. Tracking raw attributes + offer state guarantees every call lands
    // in the real remote peer's chat (never self-chat) with the exact WhatsApp outcome.
    const rawCallMeta = new Map(); // callId -> { from, to, callCreator, callerPn, callee, groupJid, isVideo, isGroup, reason, duration, tag, ts }
    const activeCalls = new Map(); // callId -> { peerJid, outgoing, isVideo, isGroup, accepted, ts, loggedMissed }
    let callsRepairedForDigits = '';

    function pruneCallMap(map, maxSize = 200) {
        if (map.size <= maxSize) return;
        const drop = map.size - Math.floor(maxSize * 0.75);
        let n = 0;
        for (const k of map.keys()) {
            map.delete(k);
            if (++n >= drop) break;
        }
    }

    function ensureCallsRepaired() {
        try {
            const mine = myDigits();
            const sig = Array.from(mine).sort().join(',');
            if (callsRepairedForDigits && (!sig || callsRepairedForDigits === sig)) return;
            if (sig && chatStore.getKv?.('calls_repaired_v1') === sig) {
                callsRepairedForDigits = sig;
                return;
            }
            const rep = inTx(() => chatStore.repairCallsAndSelfChat?.(mine));
            if (sig) {
                callsRepairedForDigits = sig;
                chatStore.setKv?.('calls_repaired_v1', sig);
            } else if (!callsRepairedForDigits) {
                callsRepairedForDigits = 'no-me';
            }
            if (mine.size && store?.messages) {
                for (const [jid, bucket] of store.messages.entries()) {
                    if (!bucket || !mine.has(digits(jid))) continue;
                    for (const [mid, m] of Array.from(bucket.entries())) {
                        if (String(mid).startsWith('CALL-') || callLogInfoOf(m)) {
                            bucket.delete(mid);
                        }
                    }
                }
            }
            if (rep && (rep.removedCalls || rep.removedSelfMsgs || rep.backfilledCalls)) {
                log(`[webchat] Call history repair: removed ${rep.removedCalls} self calls, ${rep.removedSelfMsgs} self-chat call rows, backfilled ${rep.backfilledCalls} historical calls`);
            }
        } catch (_) {}
    }

    function isOwnCallJid(jid) {
        if (!jid) return false;
        const d = digits(jid);
        if (!d) return false;
        return myDigits().has(d);
    }

    function handleRawCall(node) {
        try {
            if (!node || node.tag !== 'call') return;
            const attrs = node.attrs || {};
            const children = Array.isArray(node.content) ? node.content : [];
            const infoChild = children.find((c) => c && typeof c === 'object' && c.attrs && (c.attrs['call-id'] || c.tag));
            if (!infoChild) return;
            const ca = infoChild.attrs || {};
            const callId = String(ca['call-id'] || '').trim();
            if (!callId) return;
            const prev = rawCallMeta.get(callId) || {};
            const callCreator = ca['call-creator'] || ca.from || prev.callCreator || '';
            const callerPn = ca['caller_pn'] || ca['caller-pn'] || prev.callerPn || '';
            const callee = ca.callee || ca['callee_pn'] || prev.callee || '';
            const groupJid = ca['group-jid'] || prev.groupJid || '';
            const hasVideoChild = Array.isArray(infoChild.content) && infoChild.content.some((x) => x?.tag === 'video');
            const isVideo = Boolean(hasVideoChild || ca.video === 'true' || prev.isVideo);
            const isGroup = Boolean(ca.type === 'group' || groupJid || prev.isGroup);
            const duration = ca.duration != null ? Number(ca.duration) : prev.duration;
            const reason = ca.reason != null ? String(ca.reason) : (infoChild.tag === 'terminate' ? '' : prev.reason);

            if (callCreator && callerPn && String(callCreator).includes('@lid') && String(callerPn).includes('@s.whatsapp.net')) {
                handleLidMapping({ lid: stripDeviceJid(callCreator), pn: stripDeviceJid(callerPn) });
            }

            rawCallMeta.set(callId, {
                from: attrs.from || prev.from || '',
                to: attrs.to || prev.to || '',
                callCreator,
                callerPn,
                callee,
                groupJid,
                isVideo,
                isGroup,
                reason: reason || '',
                duration: Number.isFinite(duration) ? duration : 0,
                tag: infoChild.tag || '',
                ts: attrs.t ? Number(attrs.t) * 1000 : (prev.ts || Date.now()),
            });
            pruneCallMap(rawCallMeta);
        } catch (_) {}
    }

    function pickRemoteCallPeer(candidates) {
        for (const raw of candidates) {
            if (!raw || typeof raw !== 'string') continue;
            const stripped = stripDeviceJid(raw);
            if (!stripped || !JID_RE.test(stripped)) continue;
            if (stripped === 'status@broadcast' || stripped.endsWith('@newsletter') || stripped.endsWith('@broadcast')) continue;
            if (isOwnCallJid(stripped)) continue;
            const canon = canonicalChat(stripped);
            if (!canon || !JID_RE.test(canon) || isOwnCallJid(canon)) continue;
            return canon;
        }
        return null;
    }

    function getExistingCallCard(chatJid, callId, matchOpts = null) {
        const rawId = String(callId || '').replace(/^CALL-/, '');
        if (!chatJid) return null;
        const related = getJidMap().related(chatJid);
        if (rawId) {
            const ids = ['CALL-' + rawId, rawId];
            for (const rj of related) {
                const bucket = store?.messages?.get(rj);
                if (bucket) {
                    for (const id of ids) {
                        const m = bucket.get(id);
                        if (m) {
                            const info = callLogInfoOf(m);
                            return { msgId: id, outcome: info?.outcome || null, durationSecs: info?.durationSecs || 0 };
                        }
                    }
                }
                for (const id of ids) {
                    const raw = chatStore.getRaw?.(rj, id);
                    if (raw) {
                        const info = callLogInfoOf(raw);
                        return { msgId: id, outcome: info?.outcome || null, durationSecs: info?.durationSecs || 0 };
                    }
                    const idx = chatStore.getIndexed?.(rj, id);
                    if (idx) {
                        const info = callLogInfoOf(idx, null, idx.text);
                        return { msgId: id, outcome: info?.outcome || null, durationSecs: info?.durationSecs || 0 };
                    }
                }
            }
        }
        // Timestamp + direction fallback (within ±90s) so an authoritative callLogAction
        // upgrades a live CALL-* card in-place even after a restart or missing callId.
        const ts = Number(matchOpts?.ts) || 0;
        if (ts > 0 && typeof matchOpts?.outgoing === 'boolean') {
            const wantOut = matchOpts.outgoing;
            for (const rj of related) {
                const bucket = store?.messages?.get(rj);
                if (!bucket) continue;
                for (const [id, m] of bucket.entries()) {
                    const info = callLogInfoOf(m);
                    if (!info) continue;
                    if ((info.direction === 'outgoing') !== wantOut) continue;
                    if (Math.abs((msgTs(m) || 0) - ts) <= 90 * 1000) {
                        return { msgId: id, outcome: info.outcome || null, durationSecs: info.durationSecs || 0 };
                    }
                }
            }
            const recent = chatStore.findRecentCallMsg?.(related, wantOut, ts, 90 * 1000);
            if (recent?.id) {
                const raw = chatStore.getRaw?.(recent.chatJid, recent.id);
                const info = raw ? callLogInfoOf(raw) : callLogInfoOf(recent, null, recent.text);
                return { msgId: recent.id, outcome: info?.outcome || null, durationSecs: info?.durationSecs || 0 };
            }
        }
        return null;
    }

    function hasCallMsgInChat(chatJid, callId) {
        return !!getExistingCallCard(chatJid, callId);
    }

    function upsertCallCard(peerJid, callId, outgoing, video, callOutcomeCode, durationSecs, ts, opts = {}) {
        if (!peerJid || !callId) return;
        const silent = opts?.silent === true;
        const skipPreviewBump = opts?.skipPreviewBump === true;
        const msgId = opts?.targetMsgId || ('CALL-' + String(callId).replace(/^CALL-/, ''));
        const dur = Math.max(0, Math.round(Number(durationSecs) || 0));
        const callMsg = {
            key: { id: msgId, remoteJid: peerJid, fromMe: !!outgoing },
            message: {
                callLogMessage: {
                    isVideo: !!video,
                    callOutcome: callOutcomeCode,
                    ...(dur > 0 ? { durationSecs: dur } : {}),
                },
            },
            messageTimestamp: Math.floor((ts || Date.now()) / 1000),
            pushName: '',
        };
        try {
            // Update across every related LID/PN memory bucket so reopening either alias shows latest outcome.
            const rel = getJidMap().related(peerJid);
            store?.storeMessage?.(peerJid, callMsg, rel);
            for (const rj of rel) {
                const bucket = store?.messages?.get(rj);
                if (bucket && bucket.has(msgId)) bucket.set(msgId, callMsg);
            }
        } catch (_) {}
        logMessage(callMsg, { silent, skipCallDedup: true });
        if (!skipPreviewBump) {
            const previewTxt = messageText(callMsg);
            if (previewTxt) {
                try {
                    for (const rj of getJidMap().related(peerJid)) {
                        chatStore.updateChatPreviewForMsg?.(rj, msgId, previewTxt);
                    }
                } catch (_) {}
            }
        }
        if (!silent) {
            emitEvent('message', { jid: peerJid });
            emitEvent('chats', { jid: peerJid });
        }
    }

    function logCall(call) {
        try {
            if (!call?.id) return;
            ensureCallsRepaired();
            const callId = String(call.id).trim();
            if (!callId) return;
            const raw = rawCallMeta.get(callId) || null;
            const prev = activeCalls.get(callId) || null;
            const dbRow = chatStore.getCall?.(callId) || null;

            // Learn LID <-> PN from callerPn whenever Baileys provides it.
            const creatorRaw = call.from || raw?.callCreator || '';
            const callerPnRaw = call.callerPn || raw?.callerPn || '';
            if (creatorRaw && callerPnRaw && String(creatorRaw).includes('@lid') && String(callerPnRaw).includes('@s.whatsapp.net')) {
                handleLidMapping({ lid: stripDeviceJid(creatorRaw), pn: stripDeviceJid(callerPnRaw) });
            }

            const groupJid = [call.groupJid, raw?.groupJid, call.chatId, raw?.from]
                .find((v) => typeof v === 'string' && v.endsWith('@g.us')) || null;
            const isGroup = Boolean(call.isGroup || raw?.isGroup || groupJid);

            // Direction: preserve from initial offer when available; otherwise check whether creator is me.
            let outgoing = false;
            if (prev && typeof prev.outgoing === 'boolean') {
                outgoing = prev.outgoing;
            } else if (dbRow && dbRow.direction) {
                outgoing = dbRow.direction === 'outgoing';
            } else if (creatorRaw) {
                outgoing = isOwnCallJid(creatorRaw);
            } else if (call.chatId && isOwnCallJid(call.chatId) && raw?.to && !isOwnCallJid(raw.to)) {
                outgoing = true;
            }
            const dir = outgoing ? 'outgoing' : 'incoming';

            // Resolve the REAL remote peer JID (NEVER self-chat!).
            // When you reject/accept/end a call on your primary phone, WhatsApp mirrors a
            // <call from="YOUR_OWN_JID"> stanza to linked devices, so call.chatId is SELF while
            // call.from / call.callerPn / cached offer holds the real caller.
            const peerJid = isGroup && groupJid
                ? canonicalChat(groupJid)
                : pickRemoteCallPeer(
                    outgoing
                        ? [call.chatId, call.to, raw?.to, raw?.callee, raw?.from, prev?.peerJid, dbRow?.jid]
                        : [callerPnRaw, creatorRaw, call.chatId, raw?.from, raw?.to, prev?.peerJid, dbRow?.jid]
                );
            if (!peerJid) return;

            const video = Boolean(call.isVideo || raw?.isVideo || prev?.isVideo || dbRow?.isVideo);
            const rawDate = call.date instanceof Date ? call.date.getTime() : Number(call.date);
            const ts = rawDate > 1e12 ? rawDate : (rawDate > 0 ? rawDate * 1000 : (prev?.ts || raw?.ts || Date.now()));

            const entry = prev || {
                peerJid,
                outgoing,
                isVideo: video,
                isGroup,
                accepted: dbRow?.outcome === 'answered',
                durationSecs: 0,
                ts,
                loggedMissed: false,
                cardOutcome: null,
                ringTimer: null,
            };
            entry.peerJid = peerJid;
            entry.isVideo = video;
            entry.isGroup = isGroup;
            activeCalls.set(callId, entry);
            pruneCallMap(activeCalls);

            const reason = String(call.reason || raw?.reason || '').toLowerCase();
            const durationSec = Math.max(0, Math.round(Number(call.duration ?? raw?.duration ?? 0) || 0));
            if (durationSec > (entry.durationSecs || 0)) entry.durationSecs = durationSec;
            const answeredElsewhere = reason === 'accepted_elsewhere'
                || reason === 'answered_elsewhere'
                || reason === 'accepted'
                || reason === 'accepted_on_other_device'
                || reason === 'elsewhere'
                || reason.includes('accept');
            const wasAccepted = Boolean(entry.accepted || dbRow?.outcome === 'answered' || answeredElsewhere || entry.durationSecs > 0);
            const alreadyFinal = dbRow && ['answered', 'missed', 'rejected', 'no answer', 'declined'].includes(dbRow.outcome);

            const isLiveWebCall = voipBridge.snapshotState().active?.id === callId;
            let finalOutcome = null;
            if (call.status === 'accept' && isLiveWebCall) {
                entry.accepted = true;
                entry.cardOutcome = 'in_call';
                if (entry.ringTimer) { clearTimeout(entry.ringTimer); entry.ringTimer = null; }
                return;
            } else if (call.status === 'accept' || answeredElsewhere) {
                entry.accepted = true;
                finalOutcome = 'answered';
            } else if (call.status === 'timeout') {
                finalOutcome = wasAccepted ? 'answered' : (outgoing ? 'no answer' : 'missed');
            } else if (call.status === 'reject') {
                // Distinguish caller-cancelled (missed) vs user-declined incoming calls.
                const wasCancelled = reason === 'cancel' || reason === 'cancelled' || reason === 'timeout';
                finalOutcome = wasAccepted ? 'answered' : (outgoing ? 'rejected' : (wasCancelled ? 'missed' : 'declined'));
            } else if (call.status === 'terminate') {
                if (wasAccepted) {
                    entry.accepted = true;
                    finalOutcome = 'answered';
                } else if (alreadyFinal) {
                    finalOutcome = dbRow.outcome;
                } else {
                    // Caller hung up or ring terminated before anyone answered -> missed / no answer!
                    finalOutcome = outgoing ? 'no answer' : 'missed';
                }
            }

            if (finalOutcome) {
                if (entry.ringTimer) {
                    clearTimeout(entry.ringTimer);
                    entry.ringTimer = null;
                }
                chatStore.recordCall(callId, peerJid, dir, finalOutcome, video, ts, true, entry.durationSecs || 0);
            } else if ((call.status === 'offer' || call.status === 'ringing') && !entry.accepted && entry.cardOutcome !== 'in_call' && !isLiveWebCall) {
                chatStore.recordCall(callId, peerJid, dir, 'ringing', video, ts, false, 0);
            }
            const callNotify = (!finalOutcome && !outgoing && (call.status === 'offer' || call.status === 'ringing'))
                ? {
                    id: String(callId || ''),
                    jid: peerJid,
                    name: chatDisplayName(peerJid) || formatPhonePretty(digits(peerJid)) || peerJid.split('@')[0],
                    isVideo: !!video,
                    incoming: true,
                }
                : null;
            emitEvent('calls', callNotify ? { jid: peerJid, notify: callNotify } : { jid: peerJid });

            if (peerJid.endsWith('@lid')) {
                Promise.resolve(getJidMap().enrich?.(peerJid, getSock())).catch(() => {});
            }

            if (isGroup) return;

            // 1) Live Ringing call card inside 1:1 chats (matches Main WhatsApp "Voice call · Ringing"!)
            if (!finalOutcome && (call.status === 'offer' || call.status === 'ringing')) {
                if (entry.cardOutcome == null && !hasCallMsgInChat(peerJid, callId)) {
                    entry.cardOutcome = 'ringing';
                    upsertCallCard(peerJid, callId, outgoing, video, 5, 0, entry.ts);
                    // Safety net: if WhatsApp drops the terminate stanza, auto-settle after 75s so
                    // a live card never stays stuck on "Ringing" indefinitely.
                    if (!entry.ringTimer) {
                        entry.ringTimer = setTimeout(() => {
                            entry.ringTimer = null;
                            if (entry.cardOutcome !== 'ringing') return;
                            const settled = outgoing ? 'no answer' : 'missed';
                            entry.cardOutcome = settled;
                            entry.loggedMissed = true;
                            chatStore.recordCall(callId, entry.peerJid, dir, settled, entry.isVideo, entry.ts, true);
                            upsertCallCard(entry.peerJid, callId, outgoing, entry.isVideo, outgoing ? 2 : 1, 0, entry.ts);
                            emitEvent('calls', { jid: entry.peerJid });
                        }, 75 * 1000);
                        entry.ringTimer.unref?.();
                    }
                }
                return;
            }

            // 2) Transition the live card (or create a final card) when the call is answered / missed / declined.
            if (!finalOutcome) return;
            if (finalOutcome === 'answered') {
                const existing = getExistingCallCard(peerJid, callId);
                const effDur = Math.max(entry.durationSecs || 0, existing?.durationSecs || 0);
                // Incoming call answered on primary phone (no Web audio session & no duration) ->
                // render official WhatsApp Web "Answered on another device" (callOutcome = 4).
                const isElsewhere = !outgoing && answeredElsewhere && effDur === 0;
                entry.cardOutcome = isElsewhere ? 'answered_elsewhere' : 'answered';
                upsertCallCard(peerJid, callId, outgoing, video, isElsewhere ? 4 : 0, effDur, entry.ts, {
                    targetMsgId: existing?.msgId || null,
                });
                return;
            }
            const shouldLogUnanswered = (
                (!outgoing && finalOutcome === 'missed') ||
                (outgoing && (finalOutcome === 'no answer' || finalOutcome === 'rejected'))
            );
            if (!shouldLogUnanswered) return;
            if (entry.loggedMissed) return;
            if (entry.cardOutcome !== 'ringing' && hasCallMsgInChat(peerJid, callId)) {
                entry.loggedMissed = true;
                return;
            }
            entry.loggedMissed = true;
            entry.cardOutcome = finalOutcome;
            const callOutcomeCode = !outgoing ? 1 : (finalOutcome === 'rejected' ? 3 : 2);
            upsertCallCard(peerJid, callId, outgoing, video, callOutcomeCode, 0, entry.ts);
        } catch (_) {}
    }

    function logMessage(msg, opts) {
        try {
            const silent = opts?.silent === true;
            // Strip any self-crossing remoteJidAlt (Baileys companion fromMe senderAlt bug)
            // before linking or indexing so outgoing phone messages never leak across chats.
            if (msg?.key?.remoteJidAlt && !isSafeRemoteJidAlt(msg.key)) {
                const cleanKey = { ...msg.key };
                delete cleanKey.remoteJidAlt;
                msg = { ...msg, key: cleanKey };
            }
            // Learn LID ↔ PN pairs from the message's alternate address.
            linkKey(msg?.key);
            if (msg?.participant && msg?.key?.participantAlt) getJidMap().link(msg.participant, msg.key.participantAlt);
            if (msg?.verifiedBizName && msg?.key?.remoteJid && !msg.key.remoteJid.endsWith('@g.us') && msg.key.remoteJid !== 'status@broadcast') {
                const bizChat = canonicalChat(msg.key.remoteJid);
                chatStore.setFlag(msg.key.remoteJid, 'business', true);
                if (bizChat) chatStore.setFlag(bizChat, 'business', true);
            }
            const inner = unwrapMessage(msg?.message || {});
            rememberSecret(msg, inner);
            // Track live & synced pin-in-chat updates (before silent control frames are dropped).
            const outerPinDur = Number(msg?.message?.messageContextInfo?.messageAddOnDurationInSecs) || 0;
            if (inner.pinInChatMessage) {
                recordPinInChat(msg?.key?.remoteJid, inner.pinInChatMessage, msgTs(msg), { durationSec: outerPinDur });
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
            } else if (msg?.pinInChat) {
                // HistorySync attaches `msg.pinInChat` directly onto the pinned target message itself!
                recordPinInChat(msg?.key?.remoteJid, msg.pinInChat, msgTs(msg), { targetMsg: msg, durationSec: outerPinDur });
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
            }
            if (Array.isArray(msg?.messageAddOns)) {
                for (const addon of msg.messageAddOns) {
                    const pinM = addon?.messageAddOn?.pinInChatMessage;
                    if (pinM) {
                        recordPinInChat(
                            msg?.key?.remoteJid,
                            { ...pinM, messageAddOnContextInfo: addon.addOnContextInfo || pinM.messageAddOnContextInfo },
                            toTsMs(addon.senderTimestampMs) || msgTs(msg),
                            { durationSec: Number(addon?.addOnContextInfo?.messageAddOnDurationInSecs) || outerPinDur }
                        );
                    }
                }
            }
            if (inner.protocolMessage && protoTypeOf(inner.protocolMessage) !== 25) {
                handleProtocol(inner, msg, { silent });
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
                return;
            }
            if (secretEditOf(inner)) {
                handleSecretEdit(msg, secretEditOf(inner), { silent });
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
                return;
            }
            if (inner.pollUpdateMessage) {
                handlePollVote(msg, inner.pollUpdateMessage);
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
                return;
            }
            // Some reactions arrive as ordinary messages. Apply them like messages.reaction
            // (applying the same reaction twice is harmless: one reaction per person).
            if (inner.reactionMessage) {
                const rm = inner.reactionMessage;
                const target = rm.key || {};
                handleReactions([{
                    key: { id: target.id, remoteJid: target.remoteJid || msg.key.remoteJid, fromMe: target.fromMe },
                    reaction: { text: rm.text, key: msg.key, senderTimestampMs: rm.senderTimestampMs || msgTs(msg) },
                    pushName: msg.pushName || '',
                }]);
                return;
            }
            // Drop silent control/key/pin/history frames before indexing so they
            // never turn into "· Unsupported message ·" ghost bubbles.
            if (isSilentRow(msg)) return;
            if (msg?.key?.remoteJid === 'status@broadcast') {
                // Only real displayable statuses (media or text) belong in status@broadcast;
                // ignore decryption stubs (messageStubType) and unsupported control frames so
                // ghost status bars never inflate a contact's status count!
                const statusInner = unwrapStatusPayload(msg.message) || inner;
                const hasStatusMedia = Boolean(extractMedia(statusInner));
                const hasStatusText = Boolean(
                    (typeof statusInner?.conversation === 'string' && statusInner.conversation.trim()) ||
                    (typeof statusInner?.extendedTextMessage?.text === 'string' && statusInner.extendedTextMessage.text.trim())
                );
                if (!msg.message || Number(msg.messageStubType) > 0 || (!hasStatusMedia && !hasStatusText)) {
                    return;
                }
                if (msg.key.id) {
                    chatStore.saveRaw('status@broadcast', msg.key.id, msgTs(msg), msg);
                }
            }
            // Index under the canonical chat so search + phonebook see one chat.
            let rawJid = msg?.key?.remoteJid ? String(msg.key.remoteJid) : '';
            let canon = rawJid ? canonicalChat(rawJid) : null;
            const callInfo = callLogInfoOf(msg, inner);
            if (callInfo && msg?.key?.id) {
                const rawCallId = String(msg.key.id).replace(/^CALL-/, '');
                // Guard against Baileys/WhatsApp attributing a mirror missed-call stub to self-chat.
                if (canon && isOwnCallJid(canon)) {
                    const recovered = pickRemoteCallPeer([
                        activeCalls.get(rawCallId)?.peerJid,
                        chatStore.getCall?.(rawCallId)?.jid,
                        msg.key?.participant,
                        msg.key?.participantAlt,
                    ]);
                    if (!recovered) return;
                    rawJid = recovered;
                    canon = recovered;
                    msg = { ...msg, key: { ...msg.key, remoteJid: recovered } };
                }
                // Deduplicate Baileys' CALL_MISSED_* stub (`id`) against logCall's `CALL-${id}` (and vice versa),
                // unless upsertCallCard is performing an authoritative in-place upgrade.
                if (canon && rawCallId) {
                    if (opts?.skipCallDedup !== true) {
                        const curId = String(msg.key.id);
                        const altId = curId.startsWith('CALL-') ? rawCallId : ('CALL-' + rawCallId);
                        let hasAlt = false;
                        for (const rj of getJidMap().related(canon)) {
                            if (chatStore.getIndexed?.(rj, altId)) { hasAlt = true; break; }
                        }
                        if (hasAlt) return;
                    }
                    // Backfill synced/incoming call-log messages & stubs into webchat_calls so the Calls tab stays complete.
                    if (canon !== 'status@broadcast' && !canon.endsWith('@newsletter') && !canon.endsWith('@broadcast')) {
                        chatStore.recordCall(rawCallId, canon, callInfo.direction, callInfo.outcome, callInfo.isVideo, msgTs(msg) || Date.now(), false, callInfo.durationSecs || 0);
                        if (!silent) emitEvent('calls', { jid: canon });
                    }
                }
            }
            const textOpts = { resolveName: resolveStubActorName };
            if (canon && canon !== rawJid) {
                chatStore.logMessage({ ...msg, key: { ...msg.key, remoteJid: canon } }, textOpts);
            } else {
                chatStore.logMessage(msg, textOpts);
            }
            if (canon && msg?.key?.id) {
                const msgId = String(msg.key.id);
                const msgStatus = extractMessageStatus(msg);
                if (msgStatus != null) {
                    recordStatusMeta(canon, msgId, msgStatus);
                } else if (msg.key.fromMe && ownChatLabel(canon)) {
                    recordStatusMeta(canon, msgId, STATUS.READ);
                }
                if (isViewOnceMsg(msg)) {
                    const existingVo = chatStore.getMsgMeta(canon, msgId)?.viewOnce;
                    const vo = viewOnceInfo(msg, existingVo ? { viewOnce: existingVo } : null);
                    if (vo) chatStore.setMsgMeta(canon, msgId, { viewOnce: vo });
                } else if (isSystemStub(msg)) {
                    chatStore.setMsgMeta(canon, msgId, { system: true });
                    if (canon.endsWith('@g.us')) invalidateJoinRequests(canon);
                }
                const fwdChan = forwardedNewsletterOf(inner);
                const fwdFlag = isForwardedMsg(inner);
                const msgMentions = extractMentions(inner);
                const mLabel = canon.endsWith('@g.us') ? memberLabelOf(inner) : null;
                const sMention = statusMentionOf(msg, inner);
                const gInvite = groupInviteOf(inner, messageText(msg, textOpts));
                const lPreview = (!extractMedia(inner) && !gInvite) ? linkPreviewOf(inner) : null;
                const qInfo = questionInfoOf(msg, inner);
                const rawSrvId = msg?.key?.server_id || (msg?.newsletterServerId ? toLongNumber(msg.newsletterServerId) : null);
                const srvId = rawSrvId ? String(rawSrvId) : null;
                if (srvId && canon.endsWith('@newsletter')) {
                    rememberChannelServerId(canon, srvId, msgId);
                }
                if (mLabel) {
                    const sJid = msg.key?.fromMe ? (myPnJid() || myLidJid()) : (msg.key?.participant || msg.participant);
                    if (sJid) recordMemberLabel(canon, sJid, mLabel, msg.key?.participantAlt);
                }
                const wasEditedWrap = Boolean(
                    msg?.message?.editedMessage ||
                    msg?.message?.ephemeralMessage?.message?.editedMessage ||
                    msg?.message?.deviceSentMessage?.message?.editedMessage
                );
                if (fwdChan || fwdFlag || msgMentions.length || mLabel || sMention || gInvite || lPreview || qInfo || srvId || msg?.starred || wasEditedWrap) {
                    const patch = {};
                    if (fwdFlag) patch.forwarded = true;
                    if (fwdChan) patch.channel = fwdChan;
                    if (msgMentions.length) patch.mentions = msgMentions;
                    if (mLabel) patch.memberLabel = mLabel;
                    if (sMention) patch.statusMention = sMention;
                    if (gInvite) patch.groupInvite = gInvite;
                    if (lPreview) patch.linkPreview = lPreview;
                    if (qInfo) patch.question = qInfo;
                    if (srvId) patch.serverId = srvId;
                    if (msg?.starred) patch.starred = true;
                    if (wasEditedWrap) patch.edited = true;
                    chatStore.setMsgMeta(canon, msgId, patch);
                }
                // Backfill pinned message text/sender when HistorySync delivers the target
                // message AFTER its newer pinInChatMessage control frame (newest-first order).
                const curPin = chatStore.getPinnedMsg?.(canon);
                if (curPin && curPin.msgId === msgId && (!curPin.text || (canon.endsWith('@g.us') && !curPin.sender))) {
                    const pinTxt = String(messageText(msg, textOpts) || '').slice(0, 240);
                    const pinSender = resolvePinSenderLabel(canon, msg);
                    if (pinTxt || pinSender) {
                        chatStore.setPinnedMsg?.(canon, {
                            ...curPin,
                            text: curPin.text || pinTxt,
                            sender: curPin.sender || pinSender,
                        });
                    }
                }
                const q = quotedFromContext(inner);
                if (q) {
                    chatStore.setMsgMeta(canon, msgId, { quoted: q });
                    // If a reply quotes a View-Once message whose media kind wasn't known on the
                    // linked web companion (<unavailable type="view_once">), learn the kind now.
                    if (q.viewOnce && q.id && q.mediaKind) {
                        for (const rj of getJidMap().related(canon)) {
                            const targetMeta = chatStore.getMsgMeta(rj, q.id);
                            if (targetMeta?.viewOnce && targetMeta.viewOnce.kind === 'media') {
                                const updated = { ...targetMeta.viewOnce, kind: q.mediaKind };
                                chatStore.setMsgMeta(rj, q.id, { viewOnce: updated });
                                if (!updated.opened) {
                                    chatStore.updateIndexText?.(rj, q.id, viewOnceLabel(updated));
                                }
                            }
                        }
                    }
                }
            }
            if (canon && !rawJid.endsWith('@newsletter') && rawJid !== 'status@broadcast' && !rawJid.endsWith('@broadcast')) {
                const skipChatUpsert = opts?.skipChatUpsert === true;
                const preview = skipChatUpsert ? '' : String(messageText(msg, textOpts) || '').slice(0, 120);
                const isStub = !msg.message && msg.messageStubType != null;
                const isGroup = canon.endsWith('@g.us');
                const fromMe = isStub ? false : !!msg.key?.fromMe;
                if (preview) {
                    const lastSender = (isGroup && !fromMe && !isStub && !isSystemNoticeText(preview))
                        ? (formatGroupPreviewSender(msg.key?.participant || msg.key?.participantAlt || msg.participant, msg.pushName) || null)
                        : null;
                    chatStore.upsertChat?.({
                        jid: canon,
                        isGroup,
                        lastTs: msgTs(msg) || Date.now(),
                        preview,
                        lastFromMe: fromMe,
                        lastMsgId: msg.key?.id ? String(msg.key.id) : undefined,
                        lastMedia: isStub ? null : mediaKindOf(msg),
                        lastSender,
                        unreadCount: -1,
                        muteEnd: -1,
                    });
                }
                // Sending a live reply from your primary phone (or any device) means you read all
                // messages in this chat up to your reply timestamp!
                if (!silent && fromMe && !isStub && !callInfo) {
                    markChatReadAllAliases(canon, msgTs(msg) || Date.now(), { emit: true });
                }
                // Track live @mentions of the owner in groups for the green @ badge.
                if (!silent && !msg.key?.fromMe && canon.endsWith('@g.us')) {
                    const mentions = extractMentions(inner);
                    if (mentions.length) {
                        const mine = myDigits();
                        if (mentions.some((mj) => mine.has(digits(mj)))) {
                            chatStore.incrementUnreadMentions?.(canon);
                        }
                    }
                }
                // Live message activity in a DM currently marked blocked means the contact
                // was unblocked from another device — reconcile against WhatsApp's blocklist.
                if (!silent && !isGroup && !isStub && isBlockedChat(canon)) {
                    const ageMs = Date.now() - (msgTs(msg) || Date.now());
                    if (!msg.key?.fromMe || ageMs < 120000) {
                        refreshBlocklist(getSock(), { minIntervalMs: 5000 }).catch(() => {});
                    }
                }
            }
            if (canon && msg.key.id) rememberPollCreation(canon, msg, inner);
            if (!silent) {
                if (rawJid === 'status@broadcast') {
                    const mTs = msgTs(msg) || Date.now();
                    const stSenderRaw = msg?.key?.participant || msg?.key?.participantAlt || msg?.participant || '';
                    const stSenderCanon = stSenderRaw ? (canonicalChat(stSenderRaw) || stripDeviceJid(stSenderRaw)) : '';
                    const isFresh = (Date.now() - mTs) < 120000;
                    const fromMe = !!msg?.key?.fromMe || (stSenderCanon && isOwnCallJid(stSenderCanon));
                    let stNotify = null;
                    if (!fromMe && stSenderCanon && isFresh && !isStatusHiddenFor([stSenderRaw, stSenderCanon])) {
                        const preview = String(messageText(msg, textOpts) || '').slice(0, 120) || 'New status update';
                        const subscribed = isStatusNotifyFor([stSenderRaw, stSenderCanon]);
                        stNotify = {
                            id: msg?.key?.id ? `st:${msg.key.id}` : `st:${stSenderCanon}:${mTs}`,
                            sender: stSenderCanon,
                            name: statusNameFor(stSenderCanon, msg?.pushName),
                            preview,
                            hidden: false,
                            subscribed,
                            isStatus: true,
                            ts: mTs,
                        };
                    }
                    emitEvent('updates', stNotify ? { notify: stNotify } : {});
                    if (stSenderCanon) emitEvent('chats', { statusUpdated: stSenderCanon });
                } else if (canon) {
                    const isChannel = rawJid.endsWith('@newsletter') || canon.endsWith('@newsletter');
                    const isGroup = canon.endsWith('@g.us');
                    const isStub = !msg.message && msg.messageStubType != null;
                    const fromMe = isStub ? false : !!msg.key?.fromMe;
                    const mTs = msgTs(msg) || Date.now();
                    const isFresh = (Date.now() - mTs) < 120000;
                    let notify = null;
                    if (!fromMe && !isStub && !callInfo && !isChannel && !rawJid.endsWith('@broadcast') && isFresh) {
                        const preview = String(messageText(msg, textOpts) || '').slice(0, 120);
                        if (preview && !isSystemNoticeText(preview)) {
                            const aliases = Array.from(new Set([canon, rawJid, ...getJidMap().related(canon)].filter(Boolean)));
                            const muted = (chatStore.getChatMuteEnd?.(aliases) || 0) > Date.now();
                            const archived = aliases.some((j) => chatStore.isArchived(j));
                            const name = chatDisplayName(canon, msg) || formatPhonePretty(digits(canon)) || canon.split('@')[0];
                            const sender = isGroup
                                ? (formatGroupPreviewSender(msg.key?.participant || msg.key?.participantAlt || msg.participant, msg.pushName) || null)
                                : null;
                            notify = {
                                id: msg.key?.id ? String(msg.key.id) : '',
                                jid: canon,
                                isGroup,
                                isChannel: false,
                                name,
                                sender,
                                preview,
                                muted,
                                archived,
                                ts: mTs,
                            };
                        }
                    }
                    // Build synchronous ready-to-render liveMsg + chatPatch directly inside the
                    // SSE event so June Web paints incoming/outgoing messages in ~0ms without
                    // waiting for a second HTTP round-trip to /api/chats or /api/messages!
                    let liveMsg = null;
                    let chatPatch = null;
                    try {
                        const msgIdStr = msg.key?.id ? String(msg.key.id) : '';
                        if (msgIdStr && !isSilentRow(msg) && !msg.message?.reactionMessage) {
                            const mine = myDigits();
                            const liveMeta = chatStore.getMsgMeta(canon, msgIdStr) || null;
                            const dto = slimMessage(msg, liveMeta, mine, { resolveName: resolveStubActorName });
                            if (dto && !dto.hidden) {
                                dto.seq = chatStore.getMsgSeq?.(canon, msgIdStr) || store?.getSeq?.(msgIdStr) || 0;
                                if (dto.system && dto.text) dto.text = normalizeStubNoticeText(dto.text);
                                const chanMeta = isChannel ? getCachedChannelMeta(canon) : null;
                                enrichQuotedNames([dto], getJidMap().related(canon), canon, mine, chanMeta);
                                liveMsg = dto;
                            }
                            if (!isChannel && !rawJid.endsWith('@broadcast')) {
                                const previewRaw = liveMeta?.editText != null
                                    ? String(liveMeta.editText)
                                    : (isStub
                                        ? String(messageText(msg, textOpts) || '')
                                        : String(dto?.text || messageText(msg, textOpts) || ''));
                                const livePreview = (liveMeta?.deleted ? 'This message was deleted' : previewRaw).slice(0, 120);
                                if (livePreview) {
                                    const safePreview = isSystemNoticeText(livePreview)
                                        ? normalizeStubNoticeText(livePreview)
                                        : (livePreview.includes('@') ? replaceMentionsInText(livePreview, [], mine) : livePreview);
                                    let lStatus = fromMe ? getMsgStatusAny(canon, msgIdStr, msg) : null;
                                    if (fromMe && ownChatLabel(canon) && (lStatus == null || (lStatus >= 1 && lStatus < STATUS.READ))) {
                                        lStatus = STATUS.READ;
                                    }
                                    chatPatch = {
                                        jid: canon,
                                        isGroup,
                                        name: cleanDisplayName(chatDisplayName(canon, msg)) || formatPhonePretty(digits(canon)) || canon.split('@')[0],
                                        number: canon.split('@')[0],
                                        preview: safePreview,
                                        lastTs: mTs,
                                        lastMsgId: msgIdStr,
                                        lastFromMe: fromMe,
                                        lastStatus: lStatus,
                                        lastMediaKind: isStub ? null : mediaKindOf(msg),
                                        lastSender: (isGroup && !fromMe && !isStub && !isSystemNoticeText(safePreview))
                                            ? (formatGroupPreviewSender(msg.key?.participant || msg.key?.participantAlt || msg.participant, msg.pushName) || null)
                                            : null,
                                        isReactionPreview: false,
                                        unreadDelta: (!fromMe && !isStub && !callInfo) ? 1 : 0,
                                        clearUnread: Boolean(fromMe && !isStub && !callInfo),
                                    };
                                }
                            }
                        }
                    } catch (_) {}
                    const evPayload = { jid: canon };
                    if (notify) evPayload.notify = notify;
                    if (liveMsg) evPayload.liveMsg = liveMsg;
                    if (chatPatch) evPayload.chatPatch = chatPatch;
                    emitEvent('message', evPayload);
                    if (canon) queueAvatarPrewarm(canon);
                }
            }
        } catch (_) {}
    }

    /* ── identity helpers (LID ↔ PN aware) ─────────────────────────────── */

    function canonicalChat(jid) {
        const s = stripDeviceJid(jid);
        if (isMetaAiJid(s)) {
            if (s !== META_AI_PN_JID) getJidMap().link(s, META_AI_PN_JID);
            return META_AI_PN_JID;
        }
        return stripDeviceJid(getJidMap().canonical(s));
    }

    function myPnJid() {
        const d = digits(getSock()?.user?.id || lastKnownMe?.id);
        return d ? `${d}@s.whatsapp.net` : null;
    }

    function myLidJid() {
        const d = digits(getSock()?.user?.lid || lastKnownMe?.lid);
        return d ? `${d}@lid` : null;
    }

    // Digits of our own addresses — used to mark our own poll votes.
    // ── admin-only groups ("announce" mode): who may send ─────────────────
    const ADMIN_ONLY_MSG = 'Only admins can send messages in this group';
    const groupAccessCache = new Map();   // group jid -> { ts, value }
    const groupLastKnown = new Map();     // group jid -> { announce, amAdmin } (survives lookup failures)
    const groupWarned = new Set();
    const GROUP_ACCESS_TTL = 60 * 1000;
    const GROUP_ACCESS_RETRY = 15 * 1000;

    // Fail closed: in an admin-only group we send only when we can confirm the
    // owner is an admin. If the group can't be read right now, the last known
    // state is used. Only a group we have never read is allowed through, and
    // WhatsApp itself refuses the send if it is restricted.
    async function groupAccess(jid) {
        if (!String(jid).endsWith('@g.us')) return { isGroup: false, known: false, announce: false, amAdmin: false, canSend: true };
        const hit = groupAccessCache.get(jid);
        if (hit && Date.now() - hit.ts < (hit.value.known ? GROUP_ACCESS_TTL : GROUP_ACCESS_RETRY)) return hit.value;
        let value = { isGroup: true, known: false, announce: false, amAdmin: false, canSend: true };
        const sock = getSock();
        if (sock && typeof sock.groupMetadata === 'function') {
            try {
                const meta = await withTimeout(sock.groupMetadata(jid), 4000);
                rememberGroupMeta(meta);
                learnGroupParticipants(meta?.participants);
                const mine = myDigits();
                const me = (meta?.participants || []).find((p) => {
                    const ids = [p?.id, p?.lid, p?.phoneNumber].filter(Boolean).map(String);
                    return ids.some((x) => mine.has(digits(x)) || jidCandidates(x).some((c) => mine.has(digits(c))));
                });
                const announce = !!meta?.announce;
                const amAdmin = !!me && (me.admin === 'admin' || me.admin === 'superadmin');
                if (announce && !me && !groupWarned.has(jid)) {
                    groupWarned.add(jid);
                    log(`[ WEB ] Admin-only group ${digits(jid)}: owner not found among members, sending blocked`, 'yellow');
                }
                // Build WhatsApp-style participant subtitle ("Ify Digital Agency, Maket Sell..., You").
                const previewNames = [];
                for (const p of (meta?.participants || [])) {
                    if (previewNames.length >= 6) break;
                    const pIds = [p?.phoneNumber, p?.id, p?.lid].filter(Boolean).map(String);
                    if (pIds.some((x) => mine.has(digits(x)))) continue;
                    const pick = pIds.find((x) => x.endsWith('@s.whatsapp.net')) || pIds[0];
                    if (!pick) continue;
                    const info = resolveGroupSenderInfo(pick, '');
                    const lbl = info.isSaved ? info.name : (info.isPush ? `~ ${info.name}` : (info.phonePretty || info.name));
                    if (lbl && !previewNames.includes(lbl)) previewNames.push(lbl);
                }
                if (me) previewNames.push('You');
                const participantsPreview = previewNames.join(', ');
                groupLastKnown.set(jid, { announce, amAdmin, participantsPreview });
                value = { isGroup: true, known: true, announce, amAdmin, canSend: !announce || amAdmin, participantsPreview };
            } catch (_) {
                const last = groupLastKnown.get(jid);
                if (last) value = { isGroup: true, known: false, announce: last.announce, amAdmin: last.amAdmin, canSend: !last.announce || last.amAdmin, participantsPreview: last.participantsPreview || '' };
            }
        }
        groupAccessCache.set(jid, { ts: Date.now(), value });
        return value;
    }

    async function blockedByAdminOnly(jid) {
        if (typeof jid === 'string' && jid.endsWith('@newsletter')) {
            const cm = await loadChannelMeta(jid);
            return !cm?.canPost;
        }
        const a = await groupAccess(jid);
        return a.isGroup && !a.canSend;
    }

    function myDigits() {
        return new Set([
            digits(getSock()?.user?.id),
            digits(getSock()?.user?.lid),
            digits(lastKnownMe?.id),
            digits(lastKnownMe?.lid),
        ].filter(Boolean));
    }

    // Every address a jid may be known by (its LID and its phone twin).
    function jidCandidates(raw) {
        const out = [];
        for (const j of getJidMap().related(String(raw || ''))) if (j && !out.includes(j)) out.push(j);
        return out;
    }

    function toB64(secret) {
        return typeof secret === 'string' ? secret : Buffer.from(secret).toString('base64');
    }

    /* ── protocol messages: delete-for-everyone and edits ──────────────── */

    function markDeletedEverywhere(key) {
        if (!key?.id || !key?.remoteJid) return;
        const chat = canonicalChat(key.remoteJid);
        chatStore.setMsgMeta(chat, String(key.id), { deleted: true });
        chatStore.markIndexDeleted(chat, String(key.id));
    }

    function removeDeletedForMe(jid, msgId, extraJids = []) {
        const id = String(msgId || '');
        if (!id) return;
        const addrs = addressesOf(jid, ...(Array.isArray(extraJids) ? extraJids : []));
        if (store?.messages instanceof Map) {
            for (const a of addrs) {
                store.messages.get(a)?.delete?.(id);
            }
            // Fallback scan in case message lived under an alternate LID/PN key.
            for (const byId of store.messages.values()) {
                if (byId?.has?.(id)) byId.delete(id);
            }
        }
        const canon = canonicalChat(jid);
        chatStore.deleteMessageForMe?.(canon, id, addrs);
        if (canon) emitEvent('message', { jid: canon });
        emitEvent('chats', {});
    }

    // Every address a chat can be keyed under (LID and phone number). Protocol keys
    // do not always use the address the message was stored under.
    function addressesOf(...jids) {
        const out = new Set();
        for (const j of jids) {
            if (!j) continue;
            out.add(canonicalChat(j));
            for (const r of getJidMap().related(String(j))) out.add(r);
        }
        return [...out];
    }

    // Keep the message secret: edits to this message are encrypted with it.
    function rememberSecret(msg, inner) {
        const key = msg?.key;
        if (!key?.id || !key.remoteJid || inner.protocolMessage) return;
        let secret = msg.message?.messageContextInfo?.messageSecret ?? inner.messageContextInfo?.messageSecret;
        if (!secret) return;
        if (typeof secret !== 'string') {
            secret = Buffer.isBuffer(secret) || secret instanceof Uint8Array
                ? Buffer.from(secret).toString('base64')
                : (Array.isArray(secret.data) ? Buffer.from(secret.data).toString('base64') : null);
            if (!secret) return;
        }
        chatStore.setMsgMeta(canonicalChat(key.remoteJid), String(key.id), { messageSecret: secret });
    }

    // Encrypted edit (secretEncryptedMessage, MESSAGE_EDIT): decrypt with the original
    // message's secret, then show the new text on the original message.
    function handleSecretEdit(msg, sem, opts = {}) {
        const target = sem?.targetMessageKey || {};
        if (!target.id) return;
        const id = String(target.id);
        const chats = addressesOf(target.remoteJid, msg?.key?.remoteJid);
        let secret = null;
        for (const c of chats) {
            const meta = chatStore.getMsgMetas(c, [id]).get(id);
            if (meta?.messageSecret) { secret = meta.messageSecret; break; }
        }
        if (!secret) {
            const found = findStored(target.remoteJid, id) || findStored(msg?.key?.remoteJid, id);
            const ms = found?.msg?.message?.messageContextInfo?.messageSecret;
            if (ms) secret = typeof ms === 'string' ? ms : Buffer.from(ms).toString('base64');
        }
        if (!secret) {
            return;
        }
        const editor = [msg?.key?.remoteJid, msg?.key?.remoteJidAlt, msg?.key?.participant]
            .filter((j) => j && !String(j).endsWith('@g.us'));
        const plain = decryptEdit({
            encPayload: sem.encPayload, encIv: sem.encIv, targetId: id, secret,
            origSenders: [...new Set([...editor, target.remoteJid].filter(Boolean))],
            modSenders: [...new Set(editor)],
        });
        if (!plain) {
            return;
        }
        const text = messageText({ message: waProto.Message.decode(plain) });
        for (const c of chats) {
            chatStore.setMsgMeta(c, id, { editText: text, edited: true });
            chatStore.updateIndexText(c, id, text);
            chatStore.updateChatPreviewForMsg?.(c, id, text);
            emitEvent('chats', { jid: c });
        }
        const primary = canonicalChat(target.remoteJid || msg?.key?.remoteJid || chats[0] || '');
        if (!opts?.silent && primary && text) emitEditedMessageNotification(primary, id, text, { key: target, msg });
    }

    function handleProtocol(inner, msg, opts = {}) {
        const proto = inner.protocolMessage;
        const type = protoTypeOf(proto);
        if (type === 30) { // GROUP_MEMBER_LABEL_CHANGE
            const gJid = msg?.key?.remoteJid;
            const pJid = msg?.key?.participant || (msg?.key?.fromMe ? (myPnJid() || myLidJid()) : null);
            if (gJid && pJid) {
                recordMemberLabel(gJid, pJid, proto?.memberLabel?.label || '', msg?.key?.participantAlt || '');
            }
            return;
        }
        const target = proto?.key;
        if (!target?.id) return;
        const chats = addressesOf(target.remoteJid, msg?.key?.remoteJid);
        const id = String(target.id);
        if (type === 0) { // REVOKE — "delete for everyone"
            let touchedStatus = false;
            for (const c of chats) {
                chatStore.setMsgMeta(c, id, { deleted: true });
                chatStore.markIndexDeleted(c, id);
                if (c === 'status@broadcast') {
                    touchedStatus = true;
                    try { store?.messages?.get('status@broadcast')?.delete(id); } catch (_) {}
                    try { chatStore.deleteStatusItem?.('status@broadcast', id); } catch (_) {}
                }
            }
            if (touchedStatus) {
                storeVersion++;
                if (!silent) {
                    emitEvent('updates', { id, deleted: true });
                    emitEvent('chats', { statusUpdated: true });
                }
            }
            return;
        }
        if (type === 14) { // MESSAGE_EDIT — the new text replaces the old one
            const text = editedTextFromProtocol(inner);
            if (text == null) return;
            for (const c of chats) {
                chatStore.setMsgMeta(c, id, { editText: text, edited: true });
                chatStore.updateIndexText(c, id, text);
                chatStore.updateChatPreviewForMsg?.(c, id, text);
                emitEvent('chats', { jid: c });
            }
            const primaryEdit = canonicalChat(target.remoteJid || msg?.key?.remoteJid || chats[0] || '');
            if (!opts?.silent && primaryEdit && text) emitEditedMessageNotification(primaryEdit, id, text, { key: target, msg });
            // If the original message wasn't in our local store yet (e.g. an edited Channel post
            // delivered only as its edited protocolMessage), synthesize and index the target row
            // so edited posts never disappear from the thread.
            const primaryChat = canonicalChat(target.remoteJid || msg?.key?.remoteJid || '');
            if (primaryChat && proto?.editedMessage) {
                const alreadyExists = chats.some((c) => Boolean(
                    store?.messages?.get(c)?.get(id) || chatStore.getIndexed?.(c, id)
                ));
                if (!alreadyExists) {
                    const synthesized = {
                        key: {
                            remoteJid: primaryChat,
                            id,
                            fromMe: Boolean(target.fromMe ?? msg?.key?.fromMe),
                            ...(target.participant || msg?.key?.participant
                                ? { participant: target.participant || msg?.key?.participant }
                                : {}),
                        },
                        message: proto.editedMessage,
                        messageTimestamp: msg?.messageTimestamp || Math.floor(Date.now() / 1000),
                        pushName: msg?.pushName || '',
                    };
                    const textOpts = { resolveName: resolveStubActorName };
                    chatStore.logMessage(synthesized, textOpts);
                    try { store?.storeMessage?.(primaryChat, synthesized, getJidMap().related(primaryChat)); } catch (_) {}
                }
            }
        }
    }

    function handleMessagesDelete(payload) {
        try {
            if (payload && Array.isArray(payload.keys)) {
                for (const k of payload.keys) {
                    if (k?.id && k?.remoteJid) removeDeletedForMe(k.remoteJid, k.id);
                }
            }
        } catch (_) {}
    }

    /* ── polls: remember secrets, decrypt votes, keep one vote per voter ── */

    // Poll creation seen on the wire: keep its options and message secret so
    // votes can be decrypted later. Never resets votes already recorded.
    function rememberPollCreation(chat, msg, inner) {
        const pc = pollCreationOf(inner);
        if (!pc) return;
        const id = String(msg.key.id);
        const existing = chatStore.getMsgMeta(chat, id);
        const options = (pc.options || []).map((o) => o?.optionName || '').filter(Boolean);
        if (!options.length) return;
        const rawSel = pc.selectableOptionsCount ?? pc.selectableCount;
        const selectableCount = (rawSel != null && Number.isFinite(Number(rawSel))) ? Math.max(0, Math.round(Number(rawSel))) : 1;
        const secret = msg.message?.messageContextInfo?.messageSecret || pc.encKey || null;
        if (existing?.poll) {
            const patch = {};
            if (existing.poll.selectableCount !== selectableCount || !existing.poll.name) {
                patch.poll = { ...existing.poll, name: existing.poll.name || pc.name || '', selectableCount };
            }
            if (!existing.pollSecret && secret) patch.pollSecret = toB64(secret);
            if (Object.keys(patch).length) chatStore.setMsgMeta(chat, id, patch);
            return;
        }
        chatStore.setMsgMeta(chat, id, {
            poll: { name: pc.name || '', selectableCount, options, votes: {} },
            pollSecret: secret ? toB64(secret) : null,
        });
    }

    // One vote per voter (keyed by phone digits so LID/PN twins collapse).
    // A newer vote replaces the old one; an empty selection withdraws it.
    function applyVote(chat, pollId, voterRaw, names, ts) {
        const meta = chatStore.getMsgMeta(chat, pollId);
        if (!meta?.poll) return false;
        const voter = digits(canonicalChat(voterRaw));
        if (!voter) return false;
        const votes = { ...(meta.poll.votes || {}) };
        const prev = votes[voter];
        if (prev && prev.ts > ts) return false; // out-of-order older vote never wins
        if (!names.length) delete votes[voter];
        else votes[voter] = { sel: names, ts };
        chatStore.setMsgMeta(chat, pollId, { poll: { ...meta.poll, votes } });
        return true;
    }

    function handlePollVote(msg, pu) {
        const creation = pu?.pollCreationMessageKey;
        if (!creation?.id || !creation?.remoteJid) return;
        const chat = canonicalChat(creation.remoteJid);
        const meta = chatStore.getMsgMeta(chat, String(creation.id));
        if (!meta?.poll || !meta.pollSecret) return;
        const voterRaw = msg.key.fromMe ? myPnJid() : (msgSenderOf(msg) || msg.key.remoteJid);
        if (!voterRaw) return;
        // Baileys #2342: WhatsApp encrypts with LID for the creator and PN for
        // the voter in 1:1 chats — try every known address combination.
        const creatorJids = creation.fromMe
            ? [myLidJid(), myPnJid()].filter(Boolean)
            : jidCandidates(creation.participant || creation.remoteJid);
        const found = pollCrypto.decryptPollVoteAny(pu.vote || {}, {
            pollEncKey: meta.pollSecret,
            pollMsgId: String(creation.id),
            creatorJids,
            voterJids: msg.key.fromMe ? [myPnJid(), myLidJid()].filter(Boolean) : jidCandidates(voterRaw),
        });
        if (!found) return;
        const names = pollCrypto.namesFromHashes(found.selected, meta.poll.options || []);
        const ts = Number(pu.senderTimestampMs) || msgTs(msg) || Date.now();
        applyVote(chat, String(creation.id), voterRaw, names, ts);
    }

    /* ── read receipts, reactions, edits etc. stay below ─────────────── */

    function flush() {
        try { chatStore.flush?.(); } catch (_) {}
    }

    function destroy() {
        destroyed = true;
        if (historySyncImmediate) { try { clearImmediate(historySyncImmediate); } catch (_) {} historySyncImmediate = null; }
        historySyncQueue.length = 0;
        historySyncRunning = false;
        try { clearInterval(sseHeartbeat); } catch (_) {}
        try { clearInterval(sessionSweepTimer); } catch (_) {}
        for (const res of [...sseClients]) {
            try { res.end(); } catch (_) {}
        }
        if (webOfflineTimer) { clearTimeout(webOfflineTimer); webOfflineTimer = null; }
        if (avatarPrewarmTimer) { clearTimeout(avatarPrewarmTimer); avatarPrewarmTimer = null; }
        webPresenceOnline = false;
        try { voipBridge.destroy?.(); } catch (_) {}
        sseClients.clear();
        pushedNotifTags.clear();
        mediaCache.clear();
        mediaCacheBytes = 0;
        avatarCache.clear();
        avatarInFlight.clear();
        avatarPrewarmQueue.clear();
        sessions.clear();
        groupNames.clear();
        presenceMap.clear();
        lastSeenMap.clear();
        subscribed.clear();
        readMarked.clear();
        try { channelViewedMarked.clear(); } catch (_) {}
        try { notifyNames.clear(); } catch (_) {}
        try { groupMetaRawCache.clear(); } catch (_) {}
        try { aboutCache.clear(); } catch (_) {}
        try { chatStore.flush?.(); } catch (_) {}
        try { chatStore.close?.(); } catch (_) {}
    }

    return {
        logMessage,
        logCall,
        handleRawCall,
        handleChats,
        handleGroups,
        handlePresenceUpdate,
        handleMessageUpdate,
        handleReactions,
        handleReceiptUpdate,
        handleRawReceipt,
        handleLidMapping,
        handleMessagesDelete,
        handleContacts,
        handleBlocklist,
        refreshBlocklist,
        handleHistorySync,
        handleHistoryStatuses,
        handleHistoryCalls,
        handleCallLogSync,
        handleSyncAction,
        handleHistoryStatus,
        handleMemberTagUpdate,
        handleNewsletterReaction,
        handleNewsletterView,
        handleNewsletterStatus,
        handleRawNewsletterNotification,
        handleRawServerSyncNotification,
        handleRawPictureNotification,
        prewarmAvatars,
        trimIdleCaches,
        handleUserStatusMute,
        syncStatusMutesFromWhatsApp,
        syncCallLogsFromWhatsApp,
        handleMetaAiSync,
        invalidateJoinRequests,
        bootstrapChats,
        onSocketOpen,
        rememberMe,
        notifyStatus,
        attachCallWs: (ws) => voipBridge.attachWs(ws),
        voipBridge,
        flush,
        destroy,
    };
}

module.exports = { attachChatUI, defaultConvertAudio, repacketizeOggOpusToCode3 };
