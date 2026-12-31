/**
 * June-X Ultra — Web Chat text/media helpers (utils/webChatText.js)
 *
 * Pure functions shared by the web chat server (webChat.js) and the
 * search/phonebook store (webChatStore.js). No I/O in here.
 */
'use strict';

const crypto = require('crypto');

// Unicode text-default emoji (Emoji=Yes, Emoji_Presentation=No) sent without U+FE0F
// by WhatsApp servers (most notably bare U+2764 "❤") render as flat monochrome glyphs
// in browsers and split into duplicate reaction buckets alongside "❤️" (U+2764 + U+FE0F).
// Normalize them to emoji-presentation form so every reaction renders in full color and
// merges identical emojis cleanly.
const TEXT_DEFAULT_EMOJI_RE = /(?:(?![0-9#*])(?=\p{Emoji})(?!\p{Emoji_Presentation})(?!\p{Emoji_Component})\p{Emoji})(?!\uFE0F|[\u{1F3FB}-\u{1F3FF}])/gu;

function normalizeReactionEmoji(raw) {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (!s) return '';
    return s
        .replace(/\uFE0E/g, '')
        .replace(/([0-9#*])\u20E3/g, '$1\uFE0F\u20E3')
        .replace(TEXT_DEFAULT_EMOJI_RE, '$&\uFE0F')
        .replace(/\uFE0F+/g, '\uFE0F');
}

function pollOptionHashHex(name) {
    return crypto.createHash('sha256').update(String(name || ''), 'utf8').digest('hex');
}

function pollCreationOf(inner) {
    if (!inner || typeof inner !== 'object') return null;
    return inner.pollCreationMessage
        || inner.pollCreationMessageV2
        || inner.pollCreationMessageV3
        || inner.pollCreationMessageV5
        || inner.pollCreationMessageV6
        || null;
}

const MEDIA_MAP = {
    imageMessage: 'image',
    videoMessage: 'video',
    ptvMessage: 'video',
    audioMessage: 'audio',
    stickerMessage: 'sticker',
    documentMessage: 'document',
};

const MEDIA_LABELS = {
    imageMessage: '🖼️ Photo',
    videoMessage: '🎬 Video',
    audioMessage: '🎵 Audio',
    stickerMessage: '🩹 Sticker',
    documentMessage: '📄 Document',
    locationMessage: '📍 Location',
    liveLocationMessage: '📍 Live location',
    contactMessage: '👤 Contact',
    contactsArrayMessage: '👤 Contacts',
    pollCreationMessage: '📊 Poll',
    pollCreationMessageV2: '📊 Poll',
    pollCreationMessageV3: '📊 Poll',
    pollUpdateMessage: '📊 Poll vote',
    reactionMessage: '❤️ Reaction',
    editedMessage: '✏️ Edited message',
};

const DEFAULT_MIME = {
    image: 'image/jpeg',
    video: 'video/mp4',
    audio: 'audio/ogg',
    sticker: 'image/webp',
    document: 'application/octet-stream',
};

// WhatsApp message status (proto.WebMessageInfo.Status) — drives the
// ✓ / ✓✓ / blue ✓✓ ticks on our own messages.
const STATUS = {
    ERROR: 0,
    PENDING: 1,
    SERVER_ACK: 2,
    DELIVERY_ACK: 3,
    READ: 4,
    PLAYED: 5,
};

const STATUS_NAMES = {
    ERROR: 0,
    PENDING: 1,
    SERVER_ACK: 2,
    DELIVERY_ACK: 3,
    READ: 4,
    PLAYED: 5,
};

function normalizeStatus(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 5) return Math.floor(raw);
    if (typeof raw === 'string') {
        const key = raw.trim().toUpperCase();
        if (key in STATUS_NAMES) return STATUS_NAMES[key];
        const num = Number(key);
        if (Number.isFinite(num) && num >= 0 && num <= 5) return Math.floor(num);
    }
    return null;
}

// Convert protobufjs Long (live instance or JSON-deserialized { low, high, unsigned }),
// numeric string, or number into a JS number. Returns 0 when absent/unparseable.
function toLongNumber(v) {
    if (v == null) return 0;
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'string') {
        const n = Number(v);
        return Number.isFinite(n) ? n : 0;
    }
    if (typeof v === 'object') {
        if (typeof v.toNumber === 'function') {
            const n = v.toNumber();
            return Number.isFinite(n) ? n : 0;
        }
        if (typeof v.low === 'number' && typeof v.high === 'number') {
            const low = v.low >>> 0;
            const high = v.unsigned ? (v.high >>> 0) : (v.high | 0);
            const n = high * 4294967296 + low;
            return Number.isFinite(n) ? n : 0;
        }
    }
    return 0;
}

// Derive outgoing tick status from a WebMessageInfo (checks both msg.status
// and msg.userReceipt timestamps, returning the highest known status).
function extractMessageStatus(msg) {
    if (!msg || typeof msg !== 'object') return null;
    let best = normalizeStatus(msg.status);
    if (Array.isArray(msg.userReceipt) && msg.userReceipt.length) {
        for (const r of msg.userReceipt) {
            if (!r || typeof r !== 'object') continue;
            let st = null;
            if (toLongNumber(r.playedTimestamp) > 0) st = STATUS.PLAYED;
            else if (toLongNumber(r.readTimestamp) > 0) st = STATUS.READ;
            else if (toLongNumber(r.receiptTimestamp) > 0) st = STATUS.DELIVERY_ACK;
            if (st != null && (best == null || st > best)) best = st;
        }
    }
    return best;
}

// Strip invisible Unicode fillers (Hangul Filler U+3164, Braille Blank U+2800,
// zero-width spaces/marks, bidi/format controls) so contacts whose profile name
// is an invisible character never render as completely blank chat rows.
const INVISIBLE_EDGE_RE = /^[\s\u00A0\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFEFF\uFFA0]+|[\s\u00A0\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFEFF\uFFA0]+$/g;
const INVISIBLE_ALL_RE = /[\s\u00A0\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFEFF\uFFA0\p{Cc}\p{Cf}]+/gu;

function cleanDisplayName(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.replace(INVISIBLE_EDGE_RE, '').trim();
    if (!trimmed || trimmed === '~') return '';
    const visible = trimmed.replace(INVISIBLE_ALL_RE, '');
    if (!visible || visible === '~') return '';
    return trimmed;
}

// WhatsApp username handles look like "@tristancage" (letters, digits, '.', '_' — 3..35 chars).
// They are secondary handles, NOT address-book saved contact names, and must never overwrite
// a saved contact name or profile push name.
const USERNAME_HANDLE_RE = /^@[a-z0-9._]{3,35}$/i;
const USERNAME_BODY_RE = /^[a-z0-9._]{3,35}$/i;
function isUsernameHandle(name) {
    if (typeof name !== 'string') return false;
    const trimmed = name.trim();
    return USERNAME_HANDLE_RE.test(trimmed);
}
function normalizeUsernameHandle(raw) {
    const clean = cleanDisplayName(raw);
    if (!clean) return '';
    const body = clean.startsWith('@') ? clean.slice(1) : clean;
    if (!USERNAME_BODY_RE.test(body)) return '';
    return `@${body}`;
}

// Unwrap ephemeral / view-once / document-with-caption / bot / group-status wrappers.
function unwrapMessage(m) {
    let inner = m || {};
    for (let i = 0; i < 6 && inner; i++) {
        const next =
            inner.deviceSentMessage?.message ||
            inner.ephemeralMessage?.message ||
            inner.viewOnceMessage?.message ||
            inner.viewOnceMessageV2?.message ||
            inner.viewOnceMessageV2Extension?.message ||
            inner.documentWithCaptionMessage?.message ||
            inner.editedMessage?.message ||
            inner.lottieStickerMessage?.message ||
            inner.audioStickerMessage?.message ||
            inner.botForwardedMessage?.message ||
            inner.botInvokeMessage?.message ||
            inner.associatedChildMessage?.message ||
            inner.groupMentionedMessage?.message ||
            inner.limitSharingMessage?.message ||
            inner.questionMessage?.message ||
            inner.questionReplyMessage?.message ||
            inner.pollCreationMessageV4?.message ||
            inner.commentMessage?.message ||
            inner.groupStatusMessage?.message ||
            inner.groupStatusMessageV2?.message;
        if (!next) break;
        inner = next;
    }
    return inner;
}

function collectUnifiedText(node, out, depth = 0) {
    if (!node || depth > 8 || out.length >= 20) return;
    if (typeof node === 'string') return;
    if (Array.isArray(node)) {
        for (const item of node) collectUnifiedText(item, out, depth + 1);
        return;
    }
    if (typeof node !== 'object') return;
    for (const key of ['messageText', 'text', 'markdown', 'content', 'body']) {
        const v = node[key];
        if (typeof v === 'string' && v.trim()) out.push(v.trim());
    }
    for (const v of Object.values(node)) {
        if (v && typeof v === 'object') collectUnifiedText(v, out, depth + 1);
    }
}

// Extract text from Meta AI AIRichResponseMessage payloads.
function extractRichResponseText(rich) {
    if (!rich || typeof rich !== 'object') return '';
    const parts = [];
    if (Array.isArray(rich.submessages)) {
        for (const sub of rich.submessages) {
            if (!sub || typeof sub !== 'object') continue;
            if (typeof sub.messageText === 'string' && sub.messageText.trim()) {
                parts.push(sub.messageText.trim());
            }
            if (Array.isArray(sub.codeMetadata?.codeBlocks)) {
                const code = sub.codeMetadata.codeBlocks.map((b) => b?.codeContent || '').join('').trim();
                if (code) parts.push(code);
            }
            if (typeof sub.latexMetadata?.text === 'string' && sub.latexMetadata.text.trim()) {
                parts.push(sub.latexMetadata.text.trim());
            }
        }
    }
    if (!parts.length && rich.unifiedResponse?.data) {
        try {
            const raw = Buffer.from(rich.unifiedResponse.data).toString('utf8');
            const parsed = JSON.parse(raw);
            collectUnifiedText(parsed, parts, 0);
        } catch (_) {}
    }
    return parts.join('\n').trim();
}

const STUB_TYPE_NAMES = {
    REVOKE: 1,
    GROUP_CREATE: 20,
    GROUP_CHANGE_SUBJECT: 21,
    GROUP_CHANGE_ICON: 22,
    GROUP_CHANGE_INVITE_LINK: 23,
    GROUP_CHANGE_DESCRIPTION: 24,
    GROUP_PARTICIPANT_ADD: 27,
    GROUP_PARTICIPANT_REMOVE: 28,
    GROUP_PARTICIPANT_PROMOTE: 29,
    GROUP_PARTICIPANT_DEMOTE: 30,
    GROUP_PARTICIPANT_INVITE: 31,
    GROUP_PARTICIPANT_LEAVE: 32,
    CALL_MISSED_VOICE: 40,
    CALL_MISSED_VIDEO: 41,
    GROUP_DELETE: 43,
    CALL_MISSED_GROUP_VOICE: 45,
    CALL_MISSED_GROUP_VIDEO: 46,
    GROUP_PARTICIPANT_ADD_REQUEST_JOIN: 71,
    BLOCK_CONTACT: 122,
    GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST: 144,
    GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD: 172,
    GROUP_DEACTIVATED: 203,
    STATUS_MENTION: 210,
};

// Group & contact lifecycle stubs rendered as centered system pills in the thread (matches WhatsApp).
const GROUP_SYSTEM_STUB_CODES = new Set([20, 21, 22, 23, 24, 27, 28, 29, 30, 31, 32, 43, 71, 122, 144, 172, 203]);

const SYSTEM_NOTICE_TEXT_RE = /^(?:You left\.|.+ left\.|.+ joined|.+ requested to join\.|.+ canceled their request to join\.|.+ request to join was declined\.|.+ was removed|.+ is now an admin|.+ is no longer an admin|Group admin updated|Created this group|Changed the group name.*|Changed this group's icon|Reset the group invite link|Changed the group description|This group is suspended|This group was deleted|You (?:blocked|unblocked) this (?:contact|person|business).*)$/s;

function isSystemNoticeText(text) {
    if (typeof text !== 'string') return false;
    const s = text.trim();
    if (!s || s.length > 240) return false;
    return SYSTEM_NOTICE_TEXT_RE.test(s);
}

// Normalize legacy persisted stub rows from older SQLite indices (e.g.
// "27612382466 requested to join." -> "+27612382466 requested to join.",
// "~NI KUCHAT TUU left." -> "~ NI KUCHAT TUU left.") without requiring a re-sync.
const LEGACY_BARE_PHONE_STUB_RE = /^(\d{7,15})(\s+(?:requested to join\.|canceled their request to join\.|left\.|joined|was removed|is now an admin|is no longer an admin))/;
function normalizeStubNoticeText(text) {
    if (typeof text !== 'string' || !text) return text;
    let s = text;
    if (LEGACY_BARE_PHONE_STUB_RE.test(s)) {
        s = '+' + s;
    } else if (/^~([^\s~])/.test(s)) {
        s = '~ ' + s.slice(1);
    }
    return s;
}

// Detect View-Once wrapper or viewOnce flag anywhere inside a raw message payload.
const VO_MEDIA_KEYS = ['imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage', 'documentMessage'];

function isViewOnceContent(m) {
    let cur = m;
    for (let i = 0; i < 6 && cur && typeof cur === 'object'; i++) {
        // A viewOnceMessage wrapper only means "view once" when it actually wraps
        // view-once media. Bots abuse the same wrapper to ship interactive menus
        // (text in footer/body + native-flow buttons), which are ordinary messages
        // — classifying those made the whole menu render as an "Opened" card.
        const wrapped =
            cur.viewOnceMessage?.message ||
            cur.viewOnceMessageV2?.message ||
            cur.viewOnceMessageV2Extension?.message;
        if (wrapped) {
            const inner = unwrapMessage(wrapped);
            if (VO_MEDIA_KEYS.some((k) => inner?.[k])) return true;
            cur = wrapped;
            continue;
        }
        if (
            cur.imageMessage?.viewOnce ||
            cur.videoMessage?.viewOnce ||
            cur.ptvMessage?.viewOnce ||
            cur.audioMessage?.viewOnce ||
            cur.documentMessage?.viewOnce ||
            cur.extendedTextMessage?.viewOnce
        ) {
            return true;
        }
        cur =
            cur.ephemeralMessage?.message ||
            cur.documentWithCaptionMessage?.message ||
            cur.editedMessage?.message ||
            cur.botForwardedMessage?.message ||
            cur.botInvokeMessage?.message ||
            cur.associatedChildMessage?.message ||
            cur.groupStatusMessage?.message ||
            cur.groupStatusMessageV2?.message ||
            null;
    }
    return false;
}

// Live Web companions receive <unavailable type="view_once"/> as msg.key.isViewOnce === true
// with no msg.message body; wrapped/history rows carry viewOnceMessage* or *.viewOnce === true.
function isViewOnceMsg(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.key?.isViewOnce === true) return true;
    return isViewOnceContent(msg.message);
}

function viewOnceLabel(vo) {
    if (!vo) return '';
    if (vo.opened) return '① Opened';
    if (vo.kind === 'image') return '① Photo';
    if (vo.kind === 'video') return '① Video';
    if (vo.kind === 'audio') return '① Voice message';
    return '① View once';
}

function viewOnceInfo(msg, meta) {
    const stored = meta?.viewOnce && typeof meta.viewOnce === 'object' ? meta.viewOnce : null;
    const isVo = isViewOnceMsg(msg) || !!stored;
    if (!isVo) return null;
    const inner = unwrapMessage(msg?.message || {});
    const media = extractMedia(inner);
    const kind = media?.kind || stored?.kind || 'media';
    const hasDownloadLoc = !!(media && (media.content?.url || media.content?.directPath || media.content?.mediaKey));
    const st = (meta && meta.status != null) ? meta.status : extractMessageStatus(msg);
    const strippedBody = !msg?.key?.isViewOnce && isViewOnceContent(msg?.message) && !hasDownloadLoc;
    const opened = !!(stored?.opened || st === STATUS.PLAYED || strippedBody);
    const canView = hasDownloadLoc && !opened;
    return { kind, opened, canView };
}

function stubCodeOf(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string') {
        const up = raw.trim().toUpperCase();
        if (up in STUB_TYPE_NAMES) return STUB_TYPE_NAMES[up];
        const n = Number(up);
        if (Number.isFinite(n)) return n;
    }
    return NaN;
}

function parseStubActor(param, resolveName, fallbackPushName = '') {
    if (!param && !fallbackPushName) return { label: '', isPush: false };
    let raw = param ? String(param).trim() : '';
    let jid = '';
    let embeddedName = '';
    let username = '';
    if (raw.startsWith('{') && raw.endsWith('}')) {
        try {
            const parsed = JSON.parse(raw);
            jid = String(parsed.pn || parsed.phoneNumber || parsed.id || parsed.lid || '').trim();
            embeddedName = cleanDisplayName(parsed.displayName || parsed.name || parsed.notify || '');
            const u = cleanDisplayName(parsed.username || '');
            if (u) username = u.startsWith('@') ? u : `@${u}`;
        } catch (_) {}
    } else if (raw.includes('@')) {
        if (/^@[A-Za-z0-9._-]{2,}$/.test(raw)) username = raw;
        else jid = raw;
    } else if (/^\+?\d{6,15}$/.test(raw)) {
        jid = `${raw.replace(/^\+/, '')}@s.whatsapp.net`;
    } else if (raw) {
        embeddedName = cleanDisplayName(raw);
    }
    if (jid && typeof resolveName === 'function') {
        const info = resolveName(jid);
        if (info && typeof info === 'object' && info.name) {
            const cleaned = cleanDisplayName(info.name);
            if (cleaned) {
                if (/^\d{6,15}$/.test(cleaned)) return { label: `+${cleaned}`, isPush: false };
                return { label: cleaned, isPush: !!info.isPush };
            }
        }
        if (typeof info === 'string' && cleanDisplayName(info)) {
            const cleaned = cleanDisplayName(info);
            if (/^\d{6,15}$/.test(cleaned)) return { label: `+${cleaned}`, isPush: false };
            return { label: cleaned, isPush: false };
        }
    }
    if (username) return { label: username, isPush: false };
    if (embeddedName) {
        if (/^\d{6,15}$/.test(embeddedName)) return { label: `+${embeddedName}`, isPush: false };
        return { label: embeddedName, isPush: true };
    }
    const pushFallback = cleanDisplayName(fallbackPushName || '');
    if (pushFallback && !/^\d{6,15}$/.test(pushFallback)) {
        return { label: pushFallback, isPush: true };
    }
    if (jid) {
        const bare = jid.split('@')[0].split(':')[0];
        if (jid.endsWith('@s.whatsapp.net') && /^\d{6,}$/.test(bare)) {
            return { label: `+${bare}`, isPush: false };
        }
        return { label: bare, isPush: false };
    }
    return { label: '', isPush: false };
}

// Human-readable text for WhatsApp WebMessageInfo.messageStubType notifications
// (e.g. "~ zerow left." on group leave). Silent encryption/verification stubs
// return '' so they never pollute chat previews or create empty chats.
function formatStubText(msg, resolveName) {
    if (!msg || msg.messageStubType == null) return '';
    const code = stubCodeOf(msg.messageStubType);
    const params = Array.isArray(msg.messageStubParameters) ? msg.messageStubParameters : [];
    const fallbackPush = msg?.pushName || '';
    const first = parseStubActor(params[0] || msg?.participant || msg?.key?.participant, resolveName, fallbackPush);
    const rawLabel = first.label;
    const who = rawLabel
        ? (first.isPush && !rawLabel.startsWith('~') && !rawLabel.startsWith('+') && !rawLabel.startsWith('@')
            ? `~ ${rawLabel}`
            : (rawLabel.startsWith('~') ? `~ ${rawLabel.replace(/^~\s*/, '')}` : rawLabel))
        : '';
    switch (code) {
        case 32: // GROUP_PARTICIPANT_LEAVE
            return msg.key?.fromMe ? 'You left.' : (who ? `${who} left.` : 'A participant left.');
        case 27: // GROUP_PARTICIPANT_ADD
        case 31: // GROUP_PARTICIPANT_INVITE
            return who ? `${who} joined` : 'A participant joined';
        case 28: // GROUP_PARTICIPANT_REMOVE
            return who ? `${who} was removed` : 'A participant was removed';
        case 29: // GROUP_PARTICIPANT_PROMOTE
            return who ? `${who} is now an admin` : 'Group admin updated';
        case 30: // GROUP_PARTICIPANT_DEMOTE
            return who ? `${who} is no longer an admin` : 'Group admin updated';
        case 20: // GROUP_CREATE
            return 'Created this group';
        case 21: // GROUP_CHANGE_SUBJECT
            return params[0] ? `Changed the group name to "${cleanDisplayName(String(params[0])) || String(params[0]).trim()}"` : 'Changed the group name';
        case 22: // GROUP_CHANGE_ICON
            return "Changed this group's icon";
        case 23: // GROUP_CHANGE_INVITE_LINK
            return 'Reset the group invite link';
        case 24: // GROUP_CHANGE_DESCRIPTION
            return 'Changed the group description';
        case 40: // CALL_MISSED_VOICE
            return '📞 Missed voice call';
        case 41: // CALL_MISSED_VIDEO
            return '📞 Missed video call';
        case 45: // CALL_MISSED_GROUP_VOICE
            return '📞 Missed group voice call';
        case 46: // CALL_MISSED_GROUP_VIDEO
            return '📞 Missed group voice call'.replace('voice', 'video');
        case 43: // GROUP_DELETE
            return 'This group was deleted';
        case 203: // GROUP_DEACTIVATED
            return 'This group is suspended';
        case 71: // GROUP_PARTICIPANT_ADD_REQUEST_JOIN
        case 144: // GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST
        case 172: { // GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD
            const action = String(params[1] || '').trim().toLowerCase();
            if (action === 'revoked') {
                return who ? `${who} canceled their request to join.` : 'A join request was canceled.';
            }
            if (action === 'rejected') {
                return who ? `${who}'s request to join was declined.` : 'A join request was declined.';
            }
            return who ? `${who} requested to join.` : 'Someone requested to join.';
        }
        case 122: // BLOCK_CONTACT
            return String(params[0] || '').toLowerCase() === 'unblock'
                ? 'You unblocked this contact'
                : 'You blocked this contact';
        case 1: // REVOKE
            return 'This message was deleted';
        default:
            return '';
    }
}

// Mathematical Bold Italic letters (𝑻𝒉𝒆 𝒎𝒆𝒔𝒔𝒂𝒈𝒆), used for June's own notices.
function boldItalic(text) {
    return String(text).replace(/[A-Za-z]/g, (c) => {
        const code = c.charCodeAt(0);
        return c <= 'Z'
            ? String.fromCodePoint(0x1D468 + code - 65)
            : String.fromCodePoint(0x1D482 + code - 97);
    });
}

// Protocol types arrive as numbers (0, 14, 25, 30) or as enum names.
const PROTO_TYPE_NAMES = { REVOKE: 0, MESSAGE_EDIT: 14, STATUS_MENTION_MESSAGE: 25, GROUP_MEMBER_LABEL_CHANGE: 30 };
function protoTypeOf(proto) {
    const t = proto?.type;
    if (typeof t === 'number') return t;
    if (typeof t === 'string' && t in PROTO_TYPE_NAMES) return PROTO_TYPE_NAMES[t];
    return NaN;
}

// Convert a small protobuf jpegThumbnail (Buffer, Uint8Array, base64 string, or plain
// numeric-keyed object) into a compact data URI (<= 32 KB). Returns null if absent/invalid.
function tinyThumbDataUri(raw, maxBytes = 32768) {
    if (!raw) return null;
    try {
        let buf = null;
        if (Buffer.isBuffer(raw)) buf = raw;
        else if (raw instanceof Uint8Array) buf = Buffer.from(raw);
        else if (typeof raw === 'string' && raw.length > 16) {
            if (raw.startsWith('data:image/')) return raw.length <= Math.ceil(maxBytes * 1.45) ? raw : null;
            buf = Buffer.from(raw, 'base64');
        } else if (typeof raw === 'object' && raw.type === 'Buffer' && Array.isArray(raw.data)) {
            buf = Buffer.from(raw.data);
        } else if (typeof raw === 'object') {
            const vals = Object.values(raw);
            if (vals.length > 16 && vals.length <= maxBytes && vals.every((n) => typeof n === 'number')) {
                buf = Buffer.from(vals);
            }
        }
        if (!buf || buf.length < 16 || buf.length > maxBytes) return null;
        return `data:image/jpeg;base64,${buf.toString('base64')}`;
    } catch (_) {
        return null;
    }
}

// Detect all 4 WhatsApp encodings of a status-mention message (in groups or 1:1 DMs):
// 1. groupStatusMentionMessage / groupStatusMentionMessageV2
// 2. statusMentionMessage / statusMentionMessageV2
// 3. bare protocolMessage { type: 25 (STATUS_MENTION_MESSAGE) }
// 4. HistorySync WebMessageInfo { messageStubType: 210 (STATUS_MENTION) } or statusMentionMessageInfo
function statusMentionOf(msg, innerArg) {
    if (!msg && !innerArg) return null;
    const inner = innerArg || (msg?.message ? unwrapMessage(msg.message) : {});
    const grpWrap = inner.groupStatusMentionMessage || inner.groupStatusMentionMessageV2 || null;
    const dmWrap = inner.statusMentionMessage || inner.statusMentionMessageV2 || null;
    const bareProto = inner.protocolMessage && protoTypeOf(inner.protocolMessage) === 25 ? inner.protocolMessage : null;
    const stubIsMention = stubCodeOf(msg?.messageStubType) === 210;
    const info = msg?.statusMentionMessageInfo || null;
    if (!grpWrap && !dmWrap && !bareProto && !stubIsMention && !info) return null;

    const proto = grpWrap?.message?.protocolMessage || dmWrap?.message?.protocolMessage || bareProto || null;
    const remote = String(msg?.key?.remoteJid || '');
    const isGroup = !!(grpWrap || remote.endsWith('@g.us'));
    const statusId = proto?.key?.id ? String(proto.key.id) : null;
    let thumbnail = null;
    let statusText = '';
    if (info?.quotedStatus && typeof info.quotedStatus === 'object') {
        const qs = unwrapMessage(info.quotedStatus);
        const qThumb = qs.imageMessage?.jpegThumbnail || qs.videoMessage?.jpegThumbnail || qs.extendedTextMessage?.jpegThumbnail || null;
        thumbnail = tinyThumbDataUri(qThumb);
        statusText = cleanDisplayName(qs.conversation || qs.extendedTextMessage?.text || qs.imageMessage?.caption || qs.videoMessage?.caption || '').slice(0, 120);
    }
    return {
        isGroup,
        statusId,
        thumbnail,
        statusText,
    };
}

const GROUP_INVITE_URL_RE = /https?:\/\/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{15,30})(?:[/?#][^\s<>"'`]*)?/i;

// Extract a WhatsApp group invite card from either a native groupInviteMessage,
// an extendedTextMessage carrying a chat.whatsapp.com invite link, or plain text.
function groupInviteOf(inner, fallbackText = '') {
    if (inner?.groupInviteMessage) {
        const gi = inner.groupInviteMessage;
        const code = String(gi.inviteCode || '').trim();
        const name = cleanDisplayName(gi.groupName || '') || '';
        const groupJid = gi.groupJid ? String(gi.groupJid) : null;
        if (code || name) {
            return {
                code: code || null,
                name,
                groupJid,
                thumbnail: tinyThumbDataUri(gi.jpegThumbnail),
                urlOnly: !cleanDisplayName(gi.caption || ''),
            };
        }
    }
    const ext = inner?.extendedTextMessage || null;
    const text = String(ext?.text || inner?.conversation || fallbackText || '');
    const m = text.match(GROUP_INVITE_URL_RE) || String(ext?.matchedText || '').match(GROUP_INVITE_URL_RE);
    if (!m) return null;
    const matchedUrl = m[0];
    const code = m[1];
    let title = cleanDisplayName(ext?.title || '') || '';
    if (/^whatsapp group invite$/i.test(title)) title = '';
    const trimmed = text.trim();
    const urlOnly = !!trimmed && trimmed === matchedUrl;
    return {
        code,
        name: title,
        groupJid: null,
        thumbnail: tinyThumbDataUri(ext?.jpegThumbnail),
        urlOnly,
    };
}

// The encrypted-edit block (secretEncryptedMessage) can sit under any wrapper
// (ephemeral, edited, etc.), so search the body a few levels deep.
function findSecretEnc(body, depth = 0) {
    if (!body || typeof body !== 'object' || depth > 4) return null;
    if (body.secretEncryptedMessage) return body.secretEncryptedMessage;
    for (const k of Object.keys(body)) {
        const v = body[k];
        if (!v || typeof v !== 'object' || Buffer.isBuffer(v) || v instanceof Uint8Array) continue;
        const found = findSecretEnc(v, depth + 1);
        if (found) return found;
    }
    return null;
}

// Edit whose new text is encrypted (secretEncryptedMessage, secretEncType MESSAGE_EDIT = 2).
function secretEditOf(inner) {
    const sem = findSecretEnc(inner);
    return sem && (sem.secretEncType === 2 || sem.secretEncType === 'MESSAGE_EDIT') ? sem : null;
}

const NOTICE_TEXT = {
    deleted: boldItalic('The message above was deleted but June x got you covered') + ' 😂',
    edited: boldItalic('The message above was edited but June x got you covered') + ' ✏️',
};

function isSystemStub(msg) {
    if (!msg || msg.message || msg.messageStubType == null) return false;
    const code = stubCodeOf(msg.messageStubType);
    if (!GROUP_SYSTEM_STUB_CODES.has(code)) return false;
    return !!formatStubText(msg);
}

function messageText(msg, opts) {
    if (!msg) return '';
    if (isViewOnceMsg(msg)) {
        return viewOnceLabel(viewOnceInfo(msg));
    }
    const sm = statusMentionOf(msg);
    if (sm) {
        if (sm.isGroup) return '◎ @ This group was mentioned in a status';
        return msg.key?.fromMe
            ? '◎ @ You mentioned them in a status'
            : '◎ @ Mentioned you in a status';
    }
    if (!msg.message) {
        return msg.messageStubType != null ? formatStubText(msg, opts?.resolveName) : '';
    }
    const inner = unwrapMessage(msg.message);
    if (inner.conversation) return String(inner.conversation);
    if (inner.extendedTextMessage?.text) return String(inner.extendedTextMessage.text);
    if (inner.questionResponseMessage?.text) return String(inner.questionResponseMessage.text);
    if (inner.statusQuestionAnswerMessage?.text) return String(inner.statusQuestionAnswerMessage.text);
    if (inner.richResponseMessage) {
        const richText = extractRichResponseText(inner.richResponseMessage);
        if (richText) return richText;
    }
    if (inner.ptvMessage) return '🎬 Video note';
    if (inner.eventMessage) {
        const evName = cleanDisplayName(inner.eventMessage.name || '');
        return evName ? `📅 ${evName}` : '📅 Event';
    }
    if (inner.albumMessage) return '🖼️ Album';
    const pollCreation = pollCreationOf(inner);
    if (pollCreation) {
        const pn = cleanDisplayName(pollCreation.name || '');
        return pn ? `📊 ${pn}` : '📊 Poll';
    }
    for (const [key, label] of Object.entries(MEDIA_LABELS)) {
        if (inner[key]) {
            const caption = inner[key].caption;
            return caption ? `${label}: ${caption}` : label;
        }
    }
    if (inner.interactiveMessage) {
        const im = inner.interactiveMessage;
        const txt = im.body?.text || im.header?.title || im.footer?.text || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.buttonsMessage) {
        const bm = inner.buttonsMessage;
        const txt = bm.contentText || bm.caption || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.templateMessage) {
        const tm = inner.templateMessage;
        const txt = tm.hydratedTemplate?.hydratedContentText || tm.hydratedFourRowTemplate?.hydratedContentText || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.listMessage) {
        const lm = inner.listMessage;
        const txt = lm.description || lm.title || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.buttonsResponseMessage) {
        const txt = inner.buttonsResponseMessage.selectedDisplayText || inner.buttonsResponseMessage.selectedButtonId || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.listResponseMessage) {
        const txt = inner.listResponseMessage.title || inner.listResponseMessage.description || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.templateButtonReplyMessage) {
        const txt = inner.templateButtonReplyMessage.selectedDisplayText || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.interactiveResponseMessage) {
        const txt = inner.interactiveResponseMessage.body?.text || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.groupInviteMessage) {
        const gn = cleanDisplayName(inner.groupInviteMessage.groupName || '');
        return gn ? `🔗 Group invite: ${gn}` : '🔗 Group invite';
    }
    if (inner.stickerPackMessage) {
        const sn = cleanDisplayName(inner.stickerPackMessage.name || '');
        return sn ? `🩹 Sticker pack: ${sn}` : '🩹 Sticker pack';
    }
    if (inner.productMessage) {
        const pn = cleanDisplayName(inner.productMessage.product?.title || '');
        return pn ? `🛍️ ${pn}` : '🛍️ Product';
    }
    if (inner.orderMessage) {
        const on = cleanDisplayName(inner.orderMessage.orderTitle || inner.orderMessage.message || '');
        return on ? `🛍️ ${on}` : '🛍️ Order';
    }
    if (inner.pollCreationMessageV5) return '📊 Poll';
    if (inner.pollResultSnapshotMessage || inner.pollResultSnapshotMessageV3) {
        const snap = inner.pollResultSnapshotMessage || inner.pollResultSnapshotMessageV3;
        const pn = cleanDisplayName(snap.name || '');
        return pn ? `📊 Poll results: ${pn}` : '📊 Poll results';
    }
    if (inner.scheduledCallCreationMessage) {
        const ct = cleanDisplayName(inner.scheduledCallCreationMessage.title || '');
        return ct ? `📞 Scheduled call: ${ct}` : '📞 Scheduled call';
    }
    if (inner.newsletterAdminInviteMessage || inner.newsletterFollowerInviteMessageV2) {
        const ni = inner.newsletterAdminInviteMessage || inner.newsletterFollowerInviteMessageV2;
        const nn = cleanDisplayName(ni.newsletterName || '');
        return nn ? `📢 Channel invite: ${nn}` : '📢 Channel invite';
    }
    if (inner.callLogMessage || inner.callLogMesssage) {
        const info = callLogInfoOf(msg, inner);
        if (info) {
            const kind = info.isVideo ? 'video' : 'voice';
            if (info.outcome === 'in_call') {
                return `📞 ${info.isVideo ? 'Video' : 'Voice'} call · In call`;
            }
            if (info.outcome === 'ringing') {
                return `📞 ${info.isVideo ? 'Video' : 'Voice'} call · Ringing`;
            }
            if (info.outcome === 'answered_elsewhere') {
                return `📞 ${info.isVideo ? 'Video' : 'Voice'} call · Answered on another device`;
            }
            if (info.outcome === 'answered') {
                const dur = formatCallDurationLabel(info.durationSecs);
                return dur
                    ? `📞 ${info.isVideo ? 'Video' : 'Voice'} call · ${dur}`
                    : `📞 ${info.isVideo ? 'Video' : 'Voice'} call`;
            }
            if (info.outcome === 'declined') {
                return `📞 Declined ${kind} call`;
            }
            if (info.outcome === 'no answer') {
                return `📞 Unanswered ${kind} call`;
            }
            return `📞 Missed ${kind} call`;
        }
        const c = inner.callLogMessage || inner.callLogMesssage;
        return `📞 Missed ${c.isVideo ? 'video' : 'voice'} call`;
    }
    if (inner.protocolMessage) {
        // Delete-for-everyone and edit notices read as June notes, not system messages.
        const t = protoTypeOf(inner.protocolMessage);
        if (t === 0) return NOTICE_TEXT.deleted;
        if (t === 14) return NOTICE_TEXT.edited;
        return '⚙️ System message';
    }
    if (secretEditOf(inner)) return NOTICE_TEXT.edited;
    if (msg.messageStubType != null) return formatStubText(msg, opts?.resolveName);
    if (isSilentRow(msg)) return '';
    return '· Unsupported message ·';
}

// Media kind for chat-list preview icons (distinguishes voice notes from music audio).
function mediaKindOf(msg) {
    if (!msg) return null;
    if (isViewOnceMsg(msg)) return 'viewonce';
    if (statusMentionOf(msg)) return 'statusMention';
    if (!msg.message) return null;
    const inner = unwrapMessage(msg.message);
    if (inner.imageMessage || inner.albumMessage) return 'image';
    if (inner.videoMessage || inner.ptvMessage) return 'video';
    if (inner.audioMessage) return inner.audioMessage.ptt ? 'ptt' : 'audio';
    if (inner.stickerMessage) return 'sticker';
    if (inner.documentMessage) return 'document';
    if (inner.locationMessage || inner.liveLocationMessage) return 'location';
    if (inner.contactMessage || inner.contactsArrayMessage) return 'contact';
    if (pollCreationOf(inner) || inner.pollResultSnapshotMessage || inner.pollResultSnapshotMessageV3) return 'poll';
    return null;
}

// Normalize WhatsApp's 64-byte audioMessage.waveform from any shape (Buffer, Uint8Array,
// number[], { type:'Buffer', data }, base64 string, or numeric byte map) into 0..100 ints.
function extractWaveform(raw) {
    if (!raw) return null;
    let bytes = null;
    if (Buffer.isBuffer(raw)) {
        bytes = raw;
    } else if (ArrayBuffer.isView(raw)) {
        bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    } else if (Array.isArray(raw)) {
        if (!raw.length) return null;
        const nums = raw.map((v) => Number(v));
        if (nums.some((n) => !Number.isFinite(n))) return null;
        bytes = nums;
    } else if (typeof raw === 'string') {
        const s = raw.trim();
        if (!s || !/^[A-Za-z0-9+/=_-]+$/.test(s)) return null;
        try {
            const b = Buffer.from(s, 'base64');
            if (b.length) bytes = b;
        } catch (_) {
            return null;
        }
    } else if (typeof raw === 'object') {
        if (raw.type === 'Buffer' && Array.isArray(raw.data) && raw.data.length) {
            bytes = raw.data;
        } else {
            const keys = Object.keys(raw);
            if (keys.length && keys.length <= 256) {
                const arr = [];
                let ok = true;
                for (let i = 0; i < keys.length; i++) {
                    const n = Number(raw[String(i)]);
                    if (!Number.isFinite(n)) { ok = false; break; }
                    arr.push(n);
                }
                if (ok && arr.length) bytes = arr;
            }
        }
    }
    if (!bytes || !bytes.length) return null;
    const out = new Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
        const v = Number(bytes[i]) || 0;
        out[i] = Math.max(0, Math.min(255, Math.round(v)));
    }
    return out;
}

// Find downloadable media in an (already unwrapped) message body.
function extractMedia(inner) {
    for (const [key, kind] of Object.entries(MEDIA_MAP)) {
        const content = inner?.[key];
        if (content) {
            return {
                kind,
                ptv: key === 'ptvMessage' || Boolean(content.ptv),
                ptt: key === 'audioMessage' ? Boolean(content.ptt) : false,
                mime: content.mimetype || DEFAULT_MIME[kind],
                fileName: content.fileName || null,
                caption: content.caption || '',
                content,
            };
        }
    }
    return null;
}

function msgTs(m) {
    const raw = toLongNumber(m?.messageTimestamp);
    if (!raw || raw <= 0) return 0;
    return raw > 1e12 ? raw : raw * 1000;
}

function digits(v) {
    return String(v || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

// Apply one reaction update to a reactions list ([{ emoji, senders: [] }]).
// WhatsApp allows a single reaction per user: a new emoji replaces their
// previous one, and an empty emoji removes it. Returns a new list.
function applyReaction(reactions, emoji, sender) {
    const byEmoji = new Map();
    for (const r of (Array.isArray(reactions) ? reactions : [])) {
        const norm = normalizeReactionEmoji(r?.emoji);
        if (!norm) continue;
        const set = byEmoji.get(norm) || new Set();
        for (const s of (r.senders || [])) {
            if (s && s !== sender) set.add(s);
        }
        if (set.size > 0) byEmoji.set(norm, set);
    }
    const target = normalizeReactionEmoji(emoji);
    if (target) {
        const set = byEmoji.get(target) || new Set();
        set.add(sender);
        byEmoji.set(target, set);
    }
    return Array.from(byEmoji.entries()).map(([em, set]) => ({ emoji: em, senders: Array.from(set) }));
}

// First contextInfo found on any message node (replies, mentions, forwards).
function firstContext(inner) {
    for (const value of Object.values(inner || {})) {
        const ctx = value && typeof value === 'object' ? value.contextInfo : null;
        if (ctx) return ctx;
    }
    return null;
}

// Quoted-reply descriptor from a message node's contextInfo (incoming
// replies carry stanzaId + participant + quotedMessage on the node).
function quotedFromContext(inner) {
    const ctx = firstContext(inner);
    if (!ctx || (!ctx.stanzaId && !ctx.quotedMessage)) return null;
    const qm = ctx.quotedMessage || {};
    const viewOnce = isViewOnceContent(qm);
    const media = extractMedia(unwrapMessage(qm));
    const statusReply = ctx.remoteJid === 'status@broadcast';
    const mediaSeconds = media && Number(media.content?.seconds) > 0 ? Math.round(Number(media.content.seconds)) : undefined;
    const mediaFileName = media?.kind === 'document' && media.fileName ? String(media.fileName).slice(0, 120) : undefined;
    return {
        id: String(ctx.stanzaId || ''),
        sender: ctx.participant || '',
        pushName: '',
        text: media ? (media.caption || '') : (viewOnce ? '' : messageText({ message: qm })),
        mediaKind: media ? media.kind : null,
        mediaSeconds,
        mediaFileName,
        viewOnce: viewOnce || undefined,
        statusReply: statusReply || undefined,
        fromMe: null,
    };
}

// True sender JID of a message.
// WhatsApp HistorySync WebMessageInfo puts the group sender on top-level
// `m.participant` (leaving `m.key.participant` undefined); live messages set
// `m.key.participant` (and Baileys v7 may also set `m.key.participantAlt`).
// Never fall back to a group JID (`@g.us`) as the sender when no participant
// is present — an unknown group sender stays empty instead of showing the
// group's own numeric ID and avatar.
function msgSenderOf(m) {
    const part = m?.key?.participant || m?.participant || m?.key?.participantAlt || '';
    if (part) return String(part);
    const remote = String(m?.key?.remoteJid || '');
    if (remote.endsWith('@g.us')) return '';
    return remote;
}

// Quoted-reply descriptor from a full message (fallback for sent echoes
// that do not carry contextInfo).
function quotedDescriptor(msg) {
    const inner = unwrapMessage(msg?.message || {});
    const viewOnce = isViewOnceMsg(msg);
    const media = extractMedia(inner);
    const mediaSeconds = media && Number(media.content?.seconds) > 0 ? Math.round(Number(media.content.seconds)) : undefined;
    const mediaFileName = media?.kind === 'document' && media.fileName ? String(media.fileName).slice(0, 120) : undefined;
    return {
        id: msg?.key?.id || '',
        sender: msgSenderOf(msg),
        pushName: msg?.pushName || '',
        text: media ? (media.caption || '') : (viewOnce ? '' : messageText(msg)),
        mediaKind: media ? media.kind : null,
        mediaSeconds,
        mediaFileName,
        viewOnce: viewOnce || undefined,
        fromMe: !!msg?.key?.fromMe,
    };
}

// @mentioned JIDs of an incoming message (contextInfo.mentionedJid).
function extractMentions(inner) {
    const ctx = firstContext(inner);
    const list = ctx?.mentionedJid;
    return Array.isArray(list) ? list.map(String).filter(Boolean) : [];
}

// Forwarded channel/newsletter metadata (contextInfo.forwardedNewsletterMessageInfo).
function forwardedNewsletterOf(inner) {
    const ctx = firstContext(inner);
    const info = ctx?.forwardedNewsletterMessageInfo;
    if (!info || !info.newsletterJid) return null;
    const jid = String(info.newsletterJid).trim();
    if (!jid) return null;
    return {
        jid,
        name: cleanDisplayName(info.newsletterName || '') || '',
        serverMessageId: info.serverMessageId != null ? Number(info.serverMessageId) : null,
    };
}

// Forwarded label (contextInfo.forwardingScore / isForwarded / forwardedNewsletterMessageInfo).
function isForwardedMsg(inner) {
    const ctx = firstContext(inner);
    return !!(ctx && (
        Number(ctx.forwardingScore) > 0 ||
        ctx.isForwarded === true ||
        ctx.forwardedNewsletterMessageInfo?.newsletterJid
    ));
}

// Poll card: creation info from the message + votes from the meta store
// (supports both encrypted DM/group polls and server-tallied @newsletter channel polls,
// plus read-only pollResultSnapshotMessage cards).
// `meJids` (optional Set) marks the bot's own votes.
function pollDto(inner, meta, meJids, opts) {
    const safeInner = inner && typeof inner === 'object' ? inner : {};
    const snap = safeInner.pollResultSnapshotMessage || safeInner.pollResultSnapshotMessageV3 || null;
    if (snap && Array.isArray(snap.pollVotes) && snap.pollVotes.length) {
        const name = String(snap.name || '');
        const options = snap.pollVotes.map((v) => {
            const text = String(v?.optionName || '');
            const count = Math.max(0, Math.round(toLongNumber(v?.optionVoteCount) || Number(v?.optionVoteCount) || 0));
            return { text, name: text, count, votes: count, voters: [], byMe: false, mine: false };
        }).filter((o) => o.text);
        if (!options.length) return null;
        const totalVotes = options.reduce((acc, o) => acc + o.count, 0);
        const maxVotes = options.reduce((acc, o) => Math.max(acc, o.count), 0);
        return {
            name,
            question: name,
            selectableCount: 0,
            multi: true,
            isChannel: !!opts?.isChannel,
            readOnly: true,
            options,
            totalVotes,
            totalVoters: totalVotes,
            maxVotes,
            myVote: [],
        };
    }

    const creation = pollCreationOf(safeInner);
    const stored = meta?.poll || null;
    if (!creation && !stored) return null;
    const name = String(creation?.name || stored?.name || '');
    const baseOptions = (creation?.options || []).map((o) => o?.optionName || '').filter(Boolean);
    const optionTexts = baseOptions.length ? baseOptions : (Array.isArray(stored?.options) ? stored.options : []);
    if (!optionTexts.length) return null;

    const rawSel = creation?.selectableOptionsCount ?? creation?.selectableCount ?? stored?.selectableCount;
    const selectableCount = (rawSel != null && Number.isFinite(Number(rawSel))) ? Math.max(0, Math.round(Number(rawSel))) : 1;
    const multi = selectableCount !== 1;
    const isChannel = Boolean(opts?.isChannel || meta?.channelPollCounts || meta?.channelPollHashes);

    if (isChannel) {
        const hashCounts = (meta?.channelPollHashes && typeof meta.channelPollHashes === 'object') ? meta.channelPollHashes : null;
        const nameCounts = (meta?.channelPollCounts && typeof meta.channelPollCounts === 'object') ? meta.channelPollCounts : null;
        const mySel = Array.isArray(meta?.myChannelPollVote) ? meta.myChannelPollVote.filter((x) => typeof x === 'string') : [];
        const options = optionTexts.map((text) => {
            let count = 0;
            if (nameCounts && Number.isFinite(Number(nameCounts[text]))) {
                count = Math.max(0, Math.round(Number(nameCounts[text])));
            } else if (hashCounts) {
                const h = pollOptionHashHex(text);
                if (Number.isFinite(Number(hashCounts[h]))) {
                    count = Math.max(0, Math.round(Number(hashCounts[h])));
                }
            }
            const byMe = mySel.includes(text);
            return { text, name: text, count, votes: count, voters: [], byMe, mine: byMe };
        });
        const totalVotes = options.reduce((acc, o) => acc + o.count, 0);
        const maxVotes = options.reduce((acc, o) => Math.max(acc, o.count), 0);
        return {
            name,
            question: name,
            selectableCount,
            multi,
            isChannel: true,
            readOnly: false,
            options,
            totalVotes,
            totalVoters: totalVotes,
            maxVotes,
            myVote: mySel,
        };
    }

    const votes = stored?.votes || {};
    const isMe = (jid) => !meJids || meJids.has(String(jid));
    const options = optionTexts.map((text) => {
        const voters = Object.keys(votes).filter((jid) => (votes[jid]?.sel || []).includes(text));
        const byMe = voters.some(isMe);
        return { text, name: text, count: voters.length, votes: voters.length, voters, byMe, mine: byMe };
    });
    const myEntry = Object.entries(votes).find(([jid]) => isMe(jid));
    const totalVotes = Object.keys(votes).length;
    const maxVotes = options.reduce((acc, o) => Math.max(acc, o.count), 0);
    return {
        name,
        question: name,
        selectableCount,
        multi,
        isChannel: false,
        readOnly: false,
        options,
        totalVotes,
        totalVoters: totalVotes,
        maxVotes,
        myVote: myEntry ? (myEntry[1].sel || []) : [],
    };
}

// Incoming edit (protocolMessage.editedMessage or editedMessage.message) — returns the new text.
function editedTextFromProtocol(inner) {
    const proto = inner?.protocolMessage;
    if (proto?.editedMessage) return messageText({ message: proto.editedMessage });
    if (inner?.editedMessage?.message) return messageText({ message: inner.editedMessage.message });
    return null;
}

// Incoming delete-for-everyone (protocolMessage REVOKE) — returns the key of
// the message that was deleted.
function revokedTargetKey(inner) {
    const proto = inner?.protocolMessage;
    if (!proto || protoTypeOf(proto) !== 0 || !proto.key) return null;
    return proto.key;
}

// Delete / edit notice: which message it is about (the quote target).
function noticeOf(inner, outerKey) {
    const senderChat = String(outerKey?.remoteJid || '');
    const sem = secretEditOf(inner);
    if (sem && sem.targetMessageKey?.id) {
        return {
            kind: 'edited',
            targetId: String(sem.targetMessageKey.id),
            targetChat: String(sem.targetMessageKey.remoteJid || ''),
            senderChat,
        };
    }
    const proto = inner?.protocolMessage;
    if (!proto || !proto.key?.id) return null;
    const t = protoTypeOf(proto);
    if (t !== 0 && t !== 14) return null;
    return {
        kind: t === 0 ? 'deleted' : 'edited',
        targetId: String(proto.key.id),
        targetChat: String(proto.key.remoteJid || ''),
        senderChat,
    };
}

// Group member label/tag attached to contextInfo (e.g. "JuneX" pill next to sender name).
function memberLabelOf(inner) {
    const ctx = firstContext(inner);
    const raw = ctx?.memberLabel?.label;
    if (typeof raw !== 'string') return null;
    const clean = cleanDisplayName(raw).slice(0, 30);
    return clean || null;
}

// Non-chat control/key/metadata frames that never render as visible bubbles on WhatsApp.
// Note: senderKeyDistributionMessage & messageContextInfo frequently ride alongside a real
// message (e.g. conversation), so a row is only silent when EVERY present key is silent.
const SILENT_ONLY_KEYS = new Set([
    'senderKeyDistributionMessage',
    'fastRatchetKeySenderKeyDistributionMessage',
    'messageContextInfo',
    'protocolMessage',
    'keepInChatMessage',
    'pinInChatMessage',
    'encReactionMessage',
    'encEventResponseMessage',
    'encCommentMessage',
    'stickerSyncRmrMessage',
    'placeholderMessage',
    'messageHistoryBundle',
    'messageHistoryNotice',
    'statusNotificationMessage',
    'pollUpdateMessage',
    'reactionMessage',
    'call',
    'bcallMessage',
    'requestPhoneNumberMessage',
]);

// Protocol rows (deletes, edits, key distributions, pin/keep control frames, and other
// device-to-device messages) are never shown as chat bubbles.
function isSilentRow(m) {
    if (!m || !m.message || typeof m.message !== 'object') return false;
    const inner = unwrapMessage(m.message);
    if (statusMentionOf(m, inner)) return false;
    if (inner.protocolMessage || findSecretEnc(inner)) return true;
    const keys = Object.keys(inner).filter((k) => inner[k] != null);
    if (!keys.length) return m.messageStubType == null && !isViewOnceMsg(m);
    return keys.every((k) => SILENT_ONLY_KEYS.has(k));
}

function formatCallDurationLabel(secs) {
    const s = Math.max(0, Math.floor(Number(secs) || 0));
    if (!s) return '';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
    if (m > 0) return `${m} min`;
    return `${rem} sec`;
}

function parseCallDurationText(text) {
    if (typeof text !== 'string' || !text) return 0;
    let total = 0;
    const h = text.match(/(\d+)\s*hr\b/i);
    const m = text.match(/(\d+)\s*min\b/i);
    const s = text.match(/(\d+)\s*sec\b/i);
    if (h) total += Number(h[1]) * 3600;
    if (m) total += Number(m[1]) * 60;
    if (s) total += Number(s[1]);
    return Number.isFinite(total) && total > 0 ? total : 0;
}

// Structured call-log descriptor for rendering WhatsApp-style call cards inside chat
// threads and populating the Calls tab from live/synced call messages & stubs.
function callLogInfoOf(msg, innerOpt, fallbackText) {
    const inner = innerOpt || unwrapMessage(msg?.message || {});
    const isGroup = String(msg?.key?.remoteJid || '').endsWith('@g.us');
    const c = inner?.callLogMessage || inner?.callLogMesssage;
    if (c) {
        const rawOut = c.callOutcome;
        let outcome = 'missed';
        if (rawOut === 4 || rawOut === 'ACCEPTED_ELSEWHERE') {
            outcome = 'answered_elsewhere';
        } else if (rawOut === 0 || rawOut === 'CONNECTED') {
            outcome = 'answered';
        } else if (rawOut === 2 || rawOut === 'FAILED') {
            outcome = 'no answer';
        } else if (rawOut === 3 || rawOut === 'REJECTED') {
            outcome = 'declined';
        } else if (rawOut === 5 || rawOut === 'ONGOING') {
            outcome = 'ringing';
        } else if (rawOut === 8 || rawOut === 'IN_CALL') {
            outcome = 'in_call';
        } else if (rawOut === 1 || rawOut === 'MISSED' || rawOut === 6 || rawOut === 'SILENCED_BY_DND' || rawOut === 7 || rawOut === 'SILENCED_UNKNOWN_CALLER' || rawOut == null) {
            outcome = 'missed';
        }
        const durationSecs = Math.max(0, Math.round(toLongNumber(c.durationSecs) || 0));
        if (durationSecs > 0 && outcome !== 'answered') outcome = 'answered';
        const direction = msg?.key?.fromMe ? 'outgoing' : 'incoming';
        return {
            isVideo: !!c.isVideo,
            isGroup,
            outcome,
            direction,
            durationSecs,
            missed: outcome === 'missed' || outcome === 'no answer' || outcome === 'declined',
        };
    }
    const stubCode = typeof msg?.messageStubType === 'string'
        ? STUB_TYPE_NAMES[msg.messageStubType]
        : Number(msg?.messageStubType);
    if (stubCode === 40 || stubCode === 41 || stubCode === 45 || stubCode === 46) {
        return {
            isVideo: stubCode === 41 || stubCode === 46,
            isGroup: isGroup || stubCode === 45 || stubCode === 46,
            outcome: 'missed',
            direction: 'incoming',
            durationSecs: 0,
            missed: true,
        };
    }
    if (typeof fallbackText === 'string' && fallbackText.startsWith('📞 ')) {
        const lower = fallbackText.toLowerCase();
        if (lower.includes('scheduled call')) return null;
        const isVideo = lower.includes('video');
        const groupHint = isGroup || lower.includes('group');
        if (lower.includes('missed')) {
            return { isVideo, isGroup: groupHint, outcome: 'missed', direction: 'incoming', durationSecs: 0, missed: true };
        }
        if (lower.includes('declined')) {
            return { isVideo, isGroup: groupHint, outcome: 'declined', direction: msg?.fromMe ? 'outgoing' : 'incoming', durationSecs: 0, missed: true };
        }
        if (lower.includes('unanswered') || lower.includes('no answer')) {
            return { isVideo, isGroup: groupHint, outcome: 'no answer', direction: 'outgoing', durationSecs: 0, missed: true };
        }
        if (lower.includes('in call')) {
            return { isVideo, isGroup: groupHint, outcome: 'in_call', direction: msg?.fromMe ? 'outgoing' : 'incoming', durationSecs: 0, missed: false };
        }
        if (lower.includes('ringing')) {
            return { isVideo, isGroup: groupHint, outcome: 'ringing', direction: msg?.fromMe ? 'outgoing' : 'incoming', durationSecs: 0, missed: false };
        }
        if (lower.includes('answered on another device')) {
            return { isVideo, isGroup: groupHint, outcome: 'answered_elsewhere', direction: msg?.fromMe ? 'outgoing' : 'incoming', durationSecs: 0, missed: false };
        }
        if (lower.includes('voice call') || lower.includes('video call')) {
            const durationSecs = parseCallDurationText(fallbackText);
            return { isVideo, isGroup: groupHint, outcome: 'answered', direction: msg?.fromMe ? 'outgoing' : 'incoming', durationSecs, missed: false };
        }
    }
    return null;
}

function extractSafeHttpUrl(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) {
        if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(s)) s = 'https://' + s;
        else return '';
    }
    try {
        const u = new URL(s);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
        return u.href;
    } catch (_) {
        return '';
    }
}

function extractFirstLinkUrl(text) {
    if (typeof text !== 'string' || !text) return null;
    const matches = text.match(/https?:\/\/[^\s<>"'`]+/gi);
    if (!matches) return null;
    for (let raw of matches) {
        while (raw.length > 0 && '.,;:!?)'.includes(raw[raw.length - 1])) {
            if (raw[raw.length - 1] === ')' && raw.split('(').length >= raw.split(')').length) break;
            raw = raw.slice(0, -1);
        }
        const safe = extractSafeHttpUrl(raw);
        if (!safe) continue;
        try {
            const host = new URL(safe).hostname.toLowerCase();
            if (host === 'chat.whatsapp.com') continue; // handled by group invite card
            return { url: safe, matchedText: raw };
        } catch (_) {}
    }
    return null;
}

// Extract WhatsApp rich Link Preview metadata embedded in extendedTextMessage
// (title, description, canonicalUrl/matchedText, domain, jpegThumbnail).
function linkPreviewOf(inner) {
    const ext = inner?.extendedTextMessage;
    if (!ext || typeof ext !== 'object') return null;
    const title = String(ext.title || '').trim().slice(0, 180);
    const description = String(ext.description || '').trim().slice(0, 320);
    const thumb = tinyThumbDataUri(ext.jpegThumbnail, 96 * 1024);
    const thumbPath = typeof ext.thumbnailDirectPath === 'string' && ext.thumbnailDirectPath.startsWith('/')
        ? ext.thumbnailDirectPath
        : null;
    if (!title && !description && !thumb) return null;
    let url = extractSafeHttpUrl(ext.canonicalUrl) || extractSafeHttpUrl(ext.matchedText);
    if (!url && typeof ext.text === 'string') {
        const found = extractFirstLinkUrl(ext.text);
        if (found) url = found.url;
    }
    if (!url) return null;
    let domain = '';
    try { domain = new URL(url).hostname.replace(/^www\./i, ''); } catch (_) {}
    return {
        title: title || domain,
        description,
        url,
        domain,
        thumbnail: thumb || null,
        ...(thumbPath && !thumb ? { thumbnailDirectPath: thumbPath } : {}),
    };
}

// Extract WhatsApp Channel Question post / Question Reply metadata BEFORE unwrapMessage
// strips questionMessage / questionReplyMessage wrappers (plus contextInfo fields).
function questionInfoOf(msg, innerOpt) {
    const raw = msg?.message || {};
    let sawQuestionWrapper = false;
    let sawQuestionReplyWrapper = false;
    let foundQr = null;
    let foundIsQuestion = false;

    // Walk every wrapper layer (deviceSentMessage -> ephemeralMessage -> questionMessage/questionReplyMessage -> inner)
    let cur = raw;
    for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
        if (cur.questionMessage) sawQuestionWrapper = true;
        if (cur.questionReplyMessage) sawQuestionReplyWrapper = true;
        const c = firstContext(cur);
        if (c?.questionReplyQuotedMessage && !foundQr) foundQr = c.questionReplyQuotedMessage;
        if (c?.isQuestion === true) foundIsQuestion = true;
        const next =
            cur.deviceSentMessage?.message ||
            cur.ephemeralMessage?.message ||
            cur.viewOnceMessage?.message ||
            cur.viewOnceMessageV2?.message ||
            cur.viewOnceMessageV2Extension?.message ||
            cur.editedMessage?.message ||
            cur.questionMessage?.message ||
            cur.questionReplyMessage?.message ||
            cur.commentMessage?.message;
        if (!next) break;
        cur = next;
    }
    const inner = innerOpt || unwrapMessage(raw);
    const innerCtx = firstContext(inner);
    if (innerCtx?.questionReplyQuotedMessage && !foundQr) foundQr = innerCtx.questionReplyQuotedMessage;
    if (innerCtx?.isQuestion === true) foundIsQuestion = true;

    // 1. Question Reply (e.g. Channel admin replying to a follower's answer to a Question post)
    if (foundQr && typeof foundQr === 'object') {
        const cleanQText = (node, max) => {
            if (!node) return '';
            const t = String(messageText({ message: node }) || '').trim();
            return (!t || t === '· Unsupported message ·') ? '' : t.slice(0, max);
        };
        const questionText = cleanQText(foundQr.quotedQuestion, 200);
        const responseText = cleanQText(foundQr.quotedResponse, 260);
        if (questionText || responseText) {
            return {
                kind: 'reply',
                questionText,
                responseText,
                serverQuestionId: foundQr.serverQuestionId ? String(foundQr.serverQuestionId) : null,
            };
        }
    }
    if (sawQuestionReplyWrapper && innerCtx?.quotedMessage) {
        const responseText = String(messageText({ message: innerCtx.quotedMessage }) || '').trim().slice(0, 260);
        if (responseText) {
            return {
                kind: 'reply',
                questionText: '',
                responseText,
                serverQuestionId: null,
            };
        }
    }

    // 2. Question Post itself (allows followers to respond in official WhatsApp Channels)
    if (sawQuestionWrapper || foundIsQuestion) {
        return { kind: 'question' };
    }

    return null;
}

// Parse WhatsApp eventMessage into a clean UI descriptor.
function eventInfoOf(inner) {
    const ev = inner?.eventMessage;
    if (!ev || typeof ev !== 'object') return null;
    const rawStart = toLongNumber(ev.startTime);
    const rawEnd = toLongNumber(ev.endTime);
    const startTime = rawStart > 0 ? (rawStart > 1e12 ? rawStart : rawStart * 1000) : null;
    const endTime = rawEnd > 0 ? (rawEnd > 1e12 ? rawEnd : rawEnd * 1000) : null;
    const loc = ev.location && typeof ev.location === 'object'
        ? String(ev.location.name || ev.location.address || '').trim().slice(0, 180)
        : '';
    return {
        name: String(ev.name || 'Event').trim().slice(0, 140),
        description: String(ev.description || '').trim().slice(0, 500),
        startTime,
        endTime,
        location: loc || null,
        joinLink: typeof ev.joinLink === 'string' && /^https?:\/\//i.test(ev.joinLink) ? ev.joinLink.trim() : null,
        isCanceled: Boolean(ev.isCanceled),
        extraGuestsAllowed: Boolean(ev.extraGuestsAllowed),
    };
}

// Parse WhatsApp contactMessage / contactsArrayMessage vCards into clean contact cards.
function parseVcardPhone(vcard) {
    const raw = String(vcard || '');
    const waid = raw.match(/waid=(\d{6,16})/i);
    if (waid) return waid[1];
    const tel = raw.match(/^TEL[^:]*:([^\r\n]+)/im);
    if (tel) return tel[1].replace(/\D/g, '').slice(0, 16);
    return '';
}

function parseVcardName(vcard) {
    const raw = String(vcard || '');
    const fn = raw.match(/^FN[^:]*:([^\r\n]+)/im);
    return fn ? fn[1].trim().slice(0, 100) : '';
}

function contactsInfoOf(inner) {
    if (inner?.contactMessage) {
        const cm = inner.contactMessage;
        const phone = parseVcardPhone(cm.vcard);
        const name = String(cm.displayName || parseVcardName(cm.vcard) || (phone ? `+${phone}` : 'Contact')).trim().slice(0, 100);
        return [{ name, phone }];
    }
    if (inner?.contactsArrayMessage && Array.isArray(inner.contactsArrayMessage.contacts) && inner.contactsArrayMessage.contacts.length) {
        return inner.contactsArrayMessage.contacts.slice(0, 20).map((cm) => {
            const phone = parseVcardPhone(cm?.vcard);
            const name = String(cm?.displayName || parseVcardName(cm?.vcard) || (phone ? `+${phone}` : 'Contact')).trim().slice(0, 100);
            return { name, phone };
        });
    }
    return null;
}

// Format reactions for the UI: supports both per-sender DM/group reactions (`meta.reactions`)
// and aggregated WhatsApp Channel reaction counts (`meta.channelReactions`).
function formatMetaReactions(meta) {
    if (Array.isArray(meta?.channelReactions) && meta.channelReactions.length) {
        const myEmoji = normalizeReactionEmoji(typeof meta.myChannelReaction === 'string' ? meta.myChannelReaction : '');
        const merged = new Map();
        for (const r of meta.channelReactions) {
            if (!r || !r.emoji) continue;
            const cnt = Math.round(Number(r.count) || 0);
            if (cnt <= 0) continue;
            const em = normalizeReactionEmoji(String(r.emoji));
            if (!em) continue;
            const prev = merged.get(em);
            const byMe = Boolean(r.byMe || (myEmoji && myEmoji === em) || prev?.byMe);
            merged.set(em, { emoji: em, count: (prev ? prev.count : 0) + cnt, byMe });
        }
        return Array.from(merged.values())
            .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
    }
    const list = Array.isArray(meta?.reactions) ? meta.reactions : [];
    const merged = new Map();
    for (const r of list) {
        const em = normalizeReactionEmoji(r?.emoji);
        if (!em) continue;
        const set = merged.get(em) || new Set();
        for (const s of (r.senders || [])) {
            if (s) set.add(s);
        }
        if (set.size > 0) merged.set(em, set);
    }
    return Array.from(merged.entries()).map(([emoji, set]) => ({
        emoji,
        count: set.size,
        byMe: set.has('me'),
    }));
}

// Slim DTO sent to the browser. Media messages carry a descriptor so the page
// can render them via /api/media (the text is the caption, not a label).
// `meta` (optional) attaches status ticks, reactions, quoted blocks, polls
// and edited/deleted flags. `meJids` (optional Set) marks the bot's own votes.
function slimMessage(m, meta, meJids, opts) {
    const inner = unwrapMessage(m?.message || {});
    const media = extractMedia(inner);
    const vo = viewOnceInfo(m, meta);
    const exposeMedia = media && (!vo || vo.canView);
    const statusMention = statusMentionOf(m, inner) || meta?.statusMention || null;
    const system = !statusMention && !!(meta?.system || isSystemStub(m));
    const channel = forwardedNewsletterOf(inner) || meta?.channel || null;
    const forwarded = isForwardedMsg(inner) || !!meta?.forwarded || !!channel;
    const memberLabel = memberLabelOf(inner) || meta?.memberLabel || null;
    const text = meta?.editText != null ? meta.editText : (vo ? viewOnceLabel(vo) : (media ? media.caption : messageText(m, opts)));
    const groupInvite = groupInviteOf(inner, text) || meta?.groupInvite || null;
    const callLog = callLogInfoOf(m, inner, text);
    const linkPreview = (!media && !groupInvite) ? (linkPreviewOf(inner) || meta?.linkPreview || null) : null;
    const question = questionInfoOf(m, inner) || meta?.question || null;
    const event = eventInfoOf(inner);
    const contacts = contactsInfoOf(inner);
    const rawSrvId = m?.key?.server_id || (m?.newsletterServerId ? toLongNumber(m.newsletterServerId) : null) || meta?.serverId || null;
    return {
        id: m?.key?.id || '',
        fromMe: !!m?.key?.fromMe,
        sender: msgSenderOf(m),
        pushName: m?.pushName || '',
        memberLabel,
        text,
        ts: msgTs(m) || null,
        media: exposeMedia ? {
            kind: media.kind,
            ptv: !!media.ptv,
            ptt: !!media.ptt,
            mime: media.mime,
            fileName: media.fileName,
            size: toLongNumber(media.content?.fileLength) || null,
            pageCount: Number(media.content?.pageCount) || null,
            seconds: typeof media.content?.seconds === 'number' ? media.content.seconds : null,
            waveform: extractWaveform(media.content?.waveform) || extractWaveform(meta?.waveform) || null,
            thumbnail: media.ptv ? tinyThumbDataUri(media.content?.jpegThumbnail, 48 * 1024) : null,
        } : null,
        viewOnce: vo,
        system,
        statusMention,
        groupInvite,
        callLog,
        event,
        contacts,
        linkPreview,
        question,
        channelViews: typeof meta?.channelViews === 'number' && meta.channelViews > 0 ? meta.channelViews : null,
        channelResponses: typeof meta?.channelResponses === 'number' && meta.channelResponses > 0 ? meta.channelResponses : null,
        channelForwards: typeof meta?.channelForwards === 'number' && meta.channelForwards > 0 ? meta.channelForwards : null,
        serverId: rawSrvId ? String(rawSrvId) : null,
        status: (meta && meta.status != null) ? meta.status : extractMessageStatus(m),
        reactions: formatMetaReactions(meta),
        quoted: quotedFromContext(inner) || (meta && meta.quoted) || null,
        edited: !!(meta && meta.edited),
        deleted: !!(meta && meta.deleted),
        mentions: extractMentions(inner),
        forwarded,
        channel,
        poll: pollDto(inner, meta, meJids, { isChannel: String(m?.key?.remoteJid || '').endsWith('@newsletter') }),
        notice: noticeOf(inner, m?.key),
        hidden: isSilentRow(m),
        history: false,
    };
}

function sortMessageDtos(list) {
    if (!Array.isArray(list) || list.length <= 1) return Array.isArray(list) ? list : [];
    // 1) Chronological sort: ts -> first-seen monotonic seq (SQLite rowid / RAM arrival) -> id fallback
    const arr = list.slice().sort((a, b) => {
        const dt = (a?.ts || 0) - (b?.ts || 0);
        if (dt !== 0) return dt;
        const sa = Number(a?.seq) || 0;
        const sb = Number(b?.seq) || 0;
        if (sa > 0 && sb > 0 && sa !== sb) return sa - sb;
        return String(a?.id || '').localeCompare(String(b?.id || ''));
    });

    // 2) Causal quote-order repair: a reply quoting message X within the same-second / clock-skew
    // window (±10s) must NEVER appear above X. Heals both live rapid bot replies and pre-existing
    // reversed command/reply rows already stored in SQLite.
    const MAX_QUOTE_SKEW_MS = 10_000;
    const maxPasses = Math.min(arr.length, 48);
    for (let pass = 0; pass < maxPasses; pass++) {
        let moved = false;
        const pos = new Map();
        for (let i = 0; i < arr.length; i++) {
            const id = arr[i]?.id;
            if (id) pos.set(String(id), i);
        }
        for (let i = 0; i < arr.length; i++) {
            const m = arr[i];
            const qid = m?.quoted?.id ? String(m.quoted.id) : '';
            if (!qid || qid === String(m?.id || '')) continue;
            const pIdx = pos.get(qid);
            if (pIdx == null || pIdx <= i) continue;
            const parent = arr[pIdx];
            if (Math.abs((m.ts || 0) - (parent.ts || 0)) > MAX_QUOTE_SKEW_MS) continue;
            arr.splice(i, 1);
            arr.splice(pIdx, 0, m);
            moved = true;
            break;
        }
        if (!moved) break;
    }
    return arr;
}

module.exports = {
    MEDIA_MAP,
    MEDIA_LABELS,
    DEFAULT_MIME,
    STATUS,
    normalizeStatus,
    toLongNumber,
    extractMessageStatus,
    cleanDisplayName,
    unwrapMessage,
    extractRichResponseText,
    formatStubText,
    normalizeStubNoticeText,
    isSystemStub,
    isSystemNoticeText,
    isViewOnceContent,
    isViewOnceMsg,
    viewOnceInfo,
    viewOnceLabel,
    messageText,
    mediaKindOf,
    extractMedia,
    extractWaveform,
    msgTs,
    digits,
    msgSenderOf,
    applyReaction,
    quotedFromContext,
    quotedDescriptor,
    extractMentions,
    forwardedNewsletterOf,
    memberLabelOf,
    statusMentionOf,
    groupInviteOf,
    callLogInfoOf,
    formatCallDurationLabel,
    parseCallDurationText,
    eventInfoOf,
    contactsInfoOf,
    extractFirstLinkUrl,
    linkPreviewOf,
    questionInfoOf,
    formatMetaReactions,
    normalizeReactionEmoji,
    pollCreationOf,
    tinyThumbDataUri,
    isForwardedMsg,
    pollDto,
    editedTextFromProtocol,
    revokedTargetKey,
    noticeOf,
    isSilentRow,
    protoTypeOf,
    secretEditOf,
    toLongNumber,
    slimMessage,
    sortMessageDtos,
    isUsernameHandle,
    normalizeUsernameHandle,
};
