// @ts-nocheck
// Ported from June Ultra's Meta AI client; protocol behavior is intentionally preserved.
/**
 * Native WhatsApp Web Meta AI client (reverse-engineered from live WA Web cv=1060548577).
 *
 * Talks directly to Meta AI over the bot's existing WhatsApp Web socket — no API keys
 * or external servers required.
 *
 * Transport order (auto-cached per socket once a route succeeds):
 *   1. Modern FBID bot (`867051314767696@bot`) using WhatsApp's shared prekey bundle
 *      (`1@bot`, WAWebSharedPrekeyBundle) for a one-shot `pkmsg` + `<bot>` stanza node.
 *   2. Direct prekey fetch for `867051314767696@bot` if `1@bot` is unavailable.
 *   3. Legacy PN Meta AI (`13135550002@s.whatsapp.net`) via `sock.relayMessage` fallback.
 *
 * Response decryption:
 *   - Pre-stores the outgoing prompt's 32-byte `messageSecret` in both `sock.botStore`
 *     (indexed under all Meta AI JID aliases so Baileys' `getMessage()` finds it cleanly)
 *     and `rememberMessageSecret()`.
 *   - Tracks incoming `<message>` `<meta target_id>` + `<bot edit="first|inner|last|full"
 *     edit_target_id="...">` stanza attributes via `sock.ws.on('CB:message', ...)`.
 *   - Includes an independent WAWebBotMessageSecret (HKDF-SHA256 + AES-256-GCM) fallback
 *     decryptor for `<enc type="msmsg">` in case Baileys fails to emit `messages.upsert`.
 */
import * as crypto from 'node:crypto';
import * as baileysExports from '@whiskeysockets/baileys';
const { Curve } = baileysExports;
const META_AI_FBID_JID = '867051314767696@bot';
const META_AI_PN_JID = '13135550002@s.whatsapp.net';
const META_AI_CUS_JID = '13135550002@c.us';
const META_AI_LID_JID = '103242709127222@lid';
const META_AI_SIDECHAT_JID = '2942131436135992@bot';
const META_AI_SIDECHAT_LEGACY_JID = '867051314767696555@bot';
const META_AI_TEE_JID = '1273596044787272@bot';
const SHARED_PREKEY_BUNDLE_JID = '1@bot';
// Live WA Web WAWebBotUtils.isHiddenBotWid JIDs (hidden from chat list, search & notifications)
const HIDDEN_META_AI_JIDS = Object.freeze([
    META_AI_SIDECHAT_JID,
    META_AI_SIDECHAT_LEGACY_JID,
    META_AI_TEE_JID,
    META_AI_LID_JID,
]);
const HIDDEN_PROBE_REPLY_TIMEOUT_MS = 7000;
// Live WA Web META_AI_THREAD (WASS) & Canonical Auth GraphQL persisted query doc_ids (cv=1060548577/1060562084)
const META_AI_THREAD_REGISTER_DOC_ID = '28720664240963677'; // WAWebRegisterMetaAiThreadGQLMutation (wass_account_register)
const META_AI_THREAD_LIST_DOC_ID = '28867012999661268'; // WAWebFetchMetaAiThreadServerListGQLQuery (wass_account_list_profiles)
const META_AI_THREAD_DELETE_DOC_ID = '28761439030207634'; // WAWebDeleteMetaAiThreadGQLMutation (wass_delete_account)
const WA_WEB_MEX_CACHED_TOKEN_DOC_ID = '27013462064904056'; // WAWebMexCachedTokenJobMutation (xwa2_ent_trade_canonical_nonce_for_access_tokens)
const PEER_DATA_OP_CANONICAL_NONCE_FETCH = 9; // Message.PeerDataOperationRequestType.COMPANION_CANONICAL_USER_NONCE_FETCH
const CANONICAL_NONCE_TIMEOUT_MS = 10000;
const META_AI_THREAD_CAP_REACHED_CODE = 5171001;
const META_AI_DEFAULT_THREAD_NAME = 'JuneX Meta AI';
const WA_WEB_BASE_URL = 'https://web.whatsapp.com';
const WA_WEB_NOISE_ASSERT_PREFIX = 'WA:CLIENT:ASSERT:v1';
const WA_WEB_AUTH_TTL_MS = 25 * 60 * 1000;
const WA_WEB_HTTP_TIMEOUT_MS = 20000;
const WA_WEB_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';
const WA_WEB_BOOTSTRAP_HEADERS = Object.freeze({
    'User-Agent': WA_WEB_USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Ch-Ua': '"Chromium";v="136", "Google Chrome";v="136", "Not.A/Brand";v="99"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
});
const META_AI_JID_ALIASES = Object.freeze([
    META_AI_FBID_JID,
    META_AI_PN_JID,
    META_AI_LID_JID,
]);
const BOT_MESSAGE_HKDF_INFO = 'Bot Message';
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const MESSAGE_SECRET_LENGTH = 32;
const SHARED_PREKEY_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours (WA Web uses 36h)
const STANZA_META_TTL_MS = 10 * 60 * 1000;
const STANZA_META_MAX = 400;
const ACK_TIMEOUT_MS = 10000;
const STREAM_SETTLE_MS = 6500;
const FALLBACK_DECRYPT_DELAY_MS = 450;
const FINAL_EDIT_TYPES = new Set(['last', 'full']);
const TARGET_FIRST_EDIT_TYPES = new Set(['inner', 'last']);
// Access lazily so the library's exports have finished initialization.
function getBaileys() { return baileysExports; }
function debugLog(...args) {
    if (process.env.META_AI_DEBUG === '1' || process.env.META_AI_DEBUG === 'true') {
        console.log('[MetaAI]', ...args);
    }
}
function isMetaAiJid(jid) {
    if (typeof jid !== 'string' || !jid)
        return false;
    const trimmed = jid.trim();
    if (!trimmed)
        return false;
    if (trimmed.endsWith('@bot'))
        return true;
    const base = trimmed.split(':')[0];
    return (trimmed === META_AI_FBID_JID ||
        trimmed === META_AI_PN_JID ||
        trimmed === META_AI_CUS_JID ||
        trimmed === META_AI_LID_JID ||
        base === '13135550002' ||
        base === '867051314767696' ||
        base === '103242709127222');
}
function isSideChatBotJid(jid) {
    if (typeof jid !== 'string')
        return false;
    const t = jid.trim();
    return t === META_AI_SIDECHAT_JID || t === META_AI_SIDECHAT_LEGACY_JID;
}
function isTeeBotJid(jid) {
    if (typeof jid !== 'string')
        return false;
    const t = jid.trim();
    return t === META_AI_TEE_JID || isSideChatBotJid(t);
}
function isHiddenMetaAiJid(jid) {
    if (typeof jid !== 'string')
        return false;
    const t = jid.trim();
    return (t === META_AI_SIDECHAT_JID ||
        t === META_AI_SIDECHAT_LEGACY_JID ||
        t === META_AI_TEE_JID ||
        t === META_AI_LID_JID);
}
function normalizeBareUserJid(jid) {
    if (typeof jid !== 'string' || !jid)
        return '';
    const at = jid.indexOf('@');
    if (at < 0)
        return jid;
    const userPart = jid.slice(0, at).split(':')[0].split('_')[0];
    let server = jid.slice(at + 1);
    if (server === 'c.us')
        server = 's.whatsapp.net';
    return userPart && server ? `${userPart}@${server}` : jid;
}
function getChildNode(node, tag) {
    if (!node || !Array.isArray(node.content))
        return undefined;
    return node.content.find((child) => child && child.tag === tag);
}
function getChildNodes(node, tag) {
    if (!node || !Array.isArray(node.content))
        return [];
    return node.content.filter((child) => child && child.tag === tag);
}
function getChildBuffer(node, tag) {
    const child = getChildNode(node, tag);
    if (!child)
        return undefined;
    if (child.content instanceof Uint8Array || Buffer.isBuffer(child.content)) {
        return Buffer.from(child.content);
    }
    return undefined;
}
function getChildUInt(node, tag, byteLength) {
    const buf = getChildBuffer(node, tag);
    if (!buf || buf.length < byteLength)
        return undefined;
    let value = 0;
    for (let i = 0; i < byteLength; i++) {
        value = (value * 256) + buf[i];
    }
    return value;
}
// ── WAWebBotMessageSecret crypto (HKDF-SHA256 + AES-256-GCM) ──────────────
function hkdfSha256(ikm, info, length = 32) {
    return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(ikm), Buffer.alloc(32), Buffer.from(info, 'utf8'), length));
}
function deriveBotMessageKey(messageSecret, { msgId, targetSender, botJid }) {
    const secretBuf = Buffer.from(messageSecret);
    if (secretBuf.length !== MESSAGE_SECRET_LENGTH) {
        throw new Error(`Invalid messageSecret length: ${secretBuf.length}`);
    }
    const botSecret = hkdfSha256(secretBuf, BOT_MESSAGE_HKDF_INFO, 32);
    return hkdfSha256(botSecret, `${msgId}${targetSender}${botJid}`, 32);
}
function aesGcmDecrypt(key, iv, ciphertextAndTag, aad) {
    const ivBuf = Buffer.from(iv);
    const ctBuf = Buffer.from(ciphertextAndTag);
    if (ivBuf.length !== GCM_IV_LENGTH) {
        throw new Error(`Invalid IV length: ${ivBuf.length}`);
    }
    if (ctBuf.length < GCM_TAG_LENGTH) {
        throw new Error(`Ciphertext too short: ${ctBuf.length}`);
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuf);
    decipher.setAuthTag(ctBuf.subarray(ctBuf.length - GCM_TAG_LENGTH));
    if (aad) {
        decipher.setAAD(Buffer.from(aad, 'utf8'));
    }
    return Buffer.concat([
        decipher.update(ctBuf.subarray(0, ctBuf.length - GCM_TAG_LENGTH)),
        decipher.final(),
    ]);
}
function aesGcmEncrypt(key, iv, plaintext, aad) {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, Buffer.from(iv));
    if (aad) {
        cipher.setAAD(Buffer.from(aad, 'utf8'));
    }
    return Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final(), cipher.getAuthTag()]);
}
/**
 * Decrypt a Meta AI `<enc type="msmsg">` payload using WAWebBotMessageSecret.
 * Matches WAWebBotMessageSecret (`b_11.js`) and Baileys' `decryptBotMessageAddon`.
 */
function decryptMsmsgPayload({ encBytes, messageSecret, stanzaId, editTargetId, editType, botJid, targetSenderJids = [], proto, }) {
    const p = proto || getBaileys().proto;
    if (!encBytes || !messageSecret) {
        throw new Error('Missing encBytes or messageSecret');
    }
    const envelope = p.MessageSecretMessage.decode(Buffer.from(encBytes));
    const encIv = envelope?.encIv;
    const encPayload = envelope?.encPayload;
    if (!encIv || !encPayload) {
        throw new Error('Invalid MessageSecretMessage envelope');
    }
    const normalizedBotJid = normalizeBareUserJid(botJid);
    const editFirst = Boolean(editTargetId && TARGET_FIRST_EDIT_TYPES.has(String(editType || '')));
    const msgIds = [...new Set((editFirst ? [editTargetId, stanzaId] : [stanzaId, editTargetId]).filter(Boolean))];
    const senders = [...new Set(targetSenderJids.map(normalizeBareUserJid).filter(Boolean))];
    if (!normalizedBotJid || !msgIds.length || !senders.length) {
        throw new Error('Incomplete candidate JIDs/IDs for msmsg decryption');
    }
    let lastErr = null;
    for (const targetSender of senders) {
        for (const msgId of msgIds) {
            try {
                const key = deriveBotMessageKey(messageSecret, {
                    msgId,
                    targetSender,
                    botJid: normalizedBotJid,
                });
                const plaintext = aesGcmDecrypt(key, encIv, encPayload, `${msgId}\0${normalizedBotJid}`);
                const decoded = p.Message.decode(plaintext);
                return { message: decoded, usedMsgId: msgId, usedSender: targetSender };
            }
            catch (err) {
                lastErr = err;
            }
        }
    }
    throw lastErr || new Error('Failed to decrypt msmsg payload');
}
// ── Rich Response & Unified Response extraction ────────────────────────────
function unwrapMessageLayers(message) {
    let current = message;
    const seen = new Set();
    while (current && typeof current === 'object' && !seen.has(current)) {
        seen.add(current);
        if (current.deviceSentMessage?.message) {
            current = current.deviceSentMessage.message;
            continue;
        }
        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
            continue;
        }
        if (current.viewOnceMessage?.message) {
            current = current.viewOnceMessage.message;
            continue;
        }
        if (current.viewOnceMessageV2?.message) {
            current = current.viewOnceMessageV2.message;
            continue;
        }
        if (current.viewOnceMessageV2Extension?.message) {
            current = current.viewOnceMessageV2Extension.message;
            continue;
        }
        if (current.editedMessage?.message) {
            current = current.editedMessage.message;
            continue;
        }
        if (current.protocolMessage?.editedMessage) {
            current = current.protocolMessage.editedMessage;
            continue;
        }
        if (current.botForwardedMessage?.message) {
            current = current.botForwardedMessage.message;
            continue;
        }
        if (current.botInvokeMessage?.message) {
            current = current.botInvokeMessage.message;
            continue;
        }
        break;
    }
    return current;
}
function formatRichTable(tableMetadata) {
    if (!tableMetadata || !Array.isArray(tableMetadata.rows) || !tableMetadata.rows.length) {
        return '';
    }
    const lines = [];
    if (tableMetadata.title) {
        lines.push(`*${String(tableMetadata.title).trim()}*`);
    }
    for (const row of tableMetadata.rows) {
        const cells = Array.isArray(row?.items) ? row.items.map((c) => String(c ?? '').trim()) : [];
        if (!cells.length)
            continue;
        const formatted = row.isHeading
            ? cells.map((c) => (c ? `*${c}*` : '')).join(' | ')
            : cells.join(' | ');
        lines.push(formatted);
    }
    return lines.join('\n');
}
function formatRichCode(codeMetadata) {
    if (!codeMetadata || !Array.isArray(codeMetadata.codeBlocks) || !codeMetadata.codeBlocks.length) {
        return '';
    }
    const lang = String(codeMetadata.codeLanguage || '').trim();
    const code = codeMetadata.codeBlocks
        .map((block) => String(block?.codeContent ?? block?.text ?? ''))
        .join('');
    if (!code.trim())
        return '';
    return `\`\`\`${lang}\n${code.replace(/\n+$/, '')}\n\`\`\``;
}
function collectUnifiedResponseFields(node, texts, imageUrls, seen = new Set()) {
    if (!node || typeof node !== 'object' || seen.has(node))
        return;
    seen.add(node);
    if (Array.isArray(node)) {
        for (const item of node)
            collectUnifiedResponseFields(item, texts, imageUrls, seen);
        return;
    }
    for (const key of ['markdown', 'text', 'message_text', 'messageText', 'body', 'plain_text']) {
        if (typeof node[key] === 'string' && node[key].trim()) {
            const val = node[key].trim();
            if (!texts.includes(val))
                texts.push(val);
        }
    }
    for (const key of ['image_high_res_url', 'imageHighResUrl', 'high_res_url', 'image_url', 'imageUrl', 'image_preview_url', 'imagePreviewUrl']) {
        if (typeof node[key] === 'string' && /^https?:\/\//i.test(node[key])) {
            if (!imageUrls.includes(node[key]))
                imageUrls.push(node[key]);
        }
    }
    for (const val of Object.values(node)) {
        if (val && typeof val === 'object') {
            collectUnifiedResponseFields(val, texts, imageUrls, seen);
        }
    }
}
function parseRichResponseMessage(rich) {
    if (!rich || typeof rich !== 'object')
        return { text: '', imageUrls: [] };
    const parts = [];
    const imageUrls = [];
    if (Array.isArray(rich.submessages)) {
        for (const sub of rich.submessages) {
            if (!sub)
                continue;
            const type = Number(sub.messageType);
            // 2 = AI_RICH_RESPONSE_TEXT
            if (type === 2 || (sub.messageText && type !== 4 && type !== 5)) {
                const t = String(sub.messageText || '').trim();
                if (t)
                    parts.push(t);
            }
            // 5 = AI_RICH_RESPONSE_CODE
            if (type === 5 || sub.codeMetadata) {
                const c = formatRichCode(sub.codeMetadata);
                if (c)
                    parts.push(c);
            }
            // 4 = AI_RICH_RESPONSE_TABLE
            if (type === 4 || sub.tableMetadata) {
                const tbl = formatRichTable(sub.tableMetadata);
                if (tbl)
                    parts.push(tbl);
            }
            // 8 = AI_RICH_RESPONSE_LATEX
            if (type === 8 || sub.latexMetadata) {
                const lx = String(sub.latexMetadata?.text || '').trim();
                if (lx)
                    parts.push(lx);
            }
            // 3 = AI_RICH_RESPONSE_INLINE_IMAGE
            if (sub.imageMetadata?.imageUrl) {
                const u = sub.imageMetadata.imageUrl.imageHighResUrl || sub.imageMetadata.imageUrl.imagePreviewUrl;
                if (u && !imageUrls.includes(u))
                    imageUrls.push(u);
            }
            // 1 = AI_RICH_RESPONSE_GRID_IMAGE
            if (sub.gridImageMetadata) {
                const list = Array.isArray(sub.gridImageMetadata.imageUrls) ? sub.gridImageMetadata.imageUrls : [];
                for (const item of list) {
                    const u = item?.imageHighResUrl || item?.imagePreviewUrl;
                    if (u && !imageUrls.includes(u))
                        imageUrls.push(u);
                }
                const single = sub.gridImageMetadata.gridImageUrl?.imageHighResUrl || sub.gridImageMetadata.gridImageUrl?.imagePreviewUrl;
                if (single && !imageUrls.includes(single))
                    imageUrls.push(single);
            }
        }
    }
    // UnifiedResponse UTF-8 JSON fallback (used when submessages are omitted or partial)
    if ((!parts.length || !imageUrls.length) && rich.unifiedResponse?.data) {
        try {
            const raw = Buffer.from(rich.unifiedResponse.data).toString('utf8');
            const parsed = JSON.parse(raw);
            const uTexts = [];
            const uImages = [];
            collectUnifiedResponseFields(parsed, uTexts, uImages);
            if (!parts.length && uTexts.length)
                parts.push(uTexts.join('\n\n'));
            for (const u of uImages) {
                if (!imageUrls.includes(u))
                    imageUrls.push(u);
            }
        }
        catch (_) {
            // Non-JSON or unsupported unifiedResponse format; ignore safely
        }
    }
    return {
        text: parts.join('\n\n').trim(),
        imageUrls,
    };
}
function extractSources(rawMessage, unwrapped) {
    const sources = unwrapped?.messageContextInfo?.botMetadata?.richResponseSourcesMetadata?.sources ||
        rawMessage?.messageContextInfo?.botMetadata?.richResponseSourcesMetadata?.sources ||
        [];
    if (!Array.isArray(sources) || !sources.length)
        return [];
    const out = [];
    for (const src of sources) {
        const url = typeof src?.url === 'string' ? src.url.trim() : '';
        const title = typeof src?.title === 'string' ? src.title.trim() : '';
        if (url && /^https?:\/\//i.test(url)) {
            out.push({ title: title || url, url });
        }
        if (out.length >= 4)
            break;
    }
    return out;
}
function extractMetaAiContent(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'object') {
        return { text: '', imageMessage: null, imageUrls: [], sources: [], isProgressOnly: false, editedTargetId: null };
    }
    const editedTargetId = rawMessage?.protocolMessage?.key?.id ||
        rawMessage?.editedMessage?.message?.protocolMessage?.key?.id ||
        null;
    const unwrapped = unwrapMessageLayers(rawMessage);
    const progressMeta = unwrapped?.messageContextInfo?.botMetadata?.progressIndicatorMetadata ||
        rawMessage?.messageContextInfo?.botMetadata?.progressIndicatorMetadata ||
        null;
    let text = '';
    let imageMessage = null;
    let imageUrls = [];
    if (unwrapped?.richResponseMessage) {
        const parsed = parseRichResponseMessage(unwrapped.richResponseMessage);
        text = parsed.text;
        imageUrls = parsed.imageUrls;
    }
    if (!text) {
        if (typeof unwrapped?.conversation === 'string') {
            text = unwrapped.conversation.trim();
        }
        else if (typeof unwrapped?.extendedTextMessage?.text === 'string') {
            text = unwrapped.extendedTextMessage.text.trim();
        }
        else if (typeof unwrapped?.imageMessage?.caption === 'string') {
            text = unwrapped.imageMessage.caption.trim();
        }
        else if (typeof unwrapped?.videoMessage?.caption === 'string') {
            text = unwrapped.videoMessage.caption.trim();
        }
    }
    if (unwrapped?.imageMessage) {
        imageMessage = unwrapped.imageMessage;
    }
    const sources = extractSources(rawMessage, unwrapped);
    const isProgressOnly = Boolean(progressMeta && !text && !imageMessage && imageUrls.length === 0);
    return {
        text,
        imageMessage,
        imageUrls,
        sources,
        isProgressOnly,
        editedTargetId,
    };
}
// ── Per-socket state management ────────────────────────────────────────────
const socketStates = new WeakMap();
function getSocketState(sock) {
    let state = socketStates.get(sock);
    if (!state) {
        state = {
            hookAttached: false,
            preferredRoute: null, // 'shared-bot' | 'shared-bot-direct' | 'direct-bot' | 'pn-relay'
            sharedPrekey: null, // { bundle, fetchedAt }
            waWebAuth: null, // { lsd, jazoest, rev, cookies: Map<string, string>, authenticatedAt, deviceLid }
            waWebAuthPromise: null,
            isolatedThreads: new Map(), // threadName -> { botFbid, jid, name, hcaEntrypointId, createdAt }
            pendingRequests: new Map(), // promptMsgId -> PendingRequest
            replyIdToPromptId: new Map(), // firstReplyId -> promptMsgId
            stanzaMeta: new Map(), // stanzaId -> { targetId, edit, editTargetId, from, timestampS, seenAt }
            handledStanzaIds: new Set(), // stanzaIds delivered via upsert so fallback doesn't double-fire
            sentBotPrompts: new Map(), // msgId -> { botJid, messageProto, extraEncAttrs, isImage, ts }
            externalPromptSecrets: new Map(), // promptMsgId -> { messageSecret, threadJid, ts } (phone-sent Meta AI prompts)
            outboundBotRecipients: new Map(), // msgId -> canonical @bot JID (from CB:message attrs.recipient before Baileys rewrites chatId=from)
            mutedWebOnlyThreads: new Set(), // canonical @bot JIDs already muted forever on WhatsApp for Web-Only mode
        };
        socketStates.set(sock, state);
    }
    return state;
}
function pruneStanzaMeta(state) {
    const now = Date.now();
    for (const [id, entry] of state.stanzaMeta) {
        if (now - entry.seenAt > STANZA_META_TTL_MS) {
            state.stanzaMeta.delete(id);
        }
    }
    while (state.stanzaMeta.size > STANZA_META_MAX) {
        const oldestKey = state.stanzaMeta.keys().next().value;
        if (oldestKey === undefined)
            break;
        state.stanzaMeta.delete(oldestKey);
    }
    if (state.handledStanzaIds.size > STANZA_META_MAX * 2) {
        const arr = [...state.handledStanzaIds];
        state.handledStanzaIds = new Set(arr.slice(-STANZA_META_MAX));
    }
    if (state.replyIdToPromptId.size > STANZA_META_MAX) {
        const oldestKey = state.replyIdToPromptId.keys().next().value;
        if (oldestKey !== undefined)
            state.replyIdToPromptId.delete(oldestKey);
    }
}
function resolvePendingRequest(state, { stanzaId, meta, content }) {
    // 1. Direct <meta target_id="..."> match (exact 1:1 with our prompt msgId!)
    if (meta?.targetId && state.pendingRequests.has(meta.targetId)) {
        const req = state.pendingRequests.get(meta.targetId);
        if (stanzaId)
            state.replyIdToPromptId.set(stanzaId, meta.targetId);
        if (meta.editTargetId)
            state.replyIdToPromptId.set(meta.editTargetId, meta.targetId);
        return req;
    }
    // 2. Match via editTargetId / protocolMessage.key.id
    const editKey = meta?.editTargetId || content?.editedTargetId;
    if (editKey && state.replyIdToPromptId.has(editKey)) {
        const promptId = state.replyIdToPromptId.get(editKey);
        if (state.pendingRequests.has(promptId)) {
            return state.pendingRequests.get(promptId);
        }
    }
    // 3. Single active pending request fallback (when server omits target_id on non-msmsg reply)
    if (state.pendingRequests.size === 1) {
        const req = state.pendingRequests.values().next().value;
        if (stanzaId && req)
            state.replyIdToPromptId.set(stanzaId, req.msgId);
        return req;
    }
    return null;
}
function deliverDecodedReply(sock, state, { stanzaId, message, fullMsg, meta }) {
    const content = extractMetaAiContent(message);
    const req = resolvePendingRequest(state, { stanzaId, meta, content });
    if (!req || req.settled)
        return false;
    const editType = String(meta?.edit || '').toLowerCase();
    debugLog(`reply chunk prompt=${req.msgId} stanza=${stanzaId} edit=${editType || 'none'} ` +
        `textLen=${content.text.length} hasImg=${Boolean(content.imageMessage)} urls=${content.imageUrls.length}`);
    // Track the canonical reply message ID (the first chunk's stanzaId / editTargetId) and
    // server timestamp so callers can cleanly target the reply for deleteForMe if needed.
    const canonicalReplyId = meta?.editTargetId || content.editedTargetId || stanzaId || null;
    if (canonicalReplyId && !req.firstReplyStanzaId) {
        req.firstReplyStanzaId = canonicalReplyId;
    }
    else if (meta?.editTargetId) {
        req.firstReplyStanzaId = meta.editTargetId;
    }
    const chunkTs = Number(meta?.timestampS) ||
        Number(fullMsg?.messageTimestamp?.low ?? fullMsg?.messageTimestamp) ||
        0;
    if (chunkTs > 0 && !req.replyTimestamp) {
        req.replyTimestamp = chunkTs;
    }
    // Remember latest non-empty response content
    if (content.text)
        req.latestText = content.text;
    if (content.imageMessage) {
        req.latestImageMessage = content.imageMessage;
        req.latestImageFullMsg = fullMsg || { key: { remoteJid: req.targetJid, id: stanzaId, fromMe: false }, message };
    }
    if (content.imageUrls.length) {
        for (const u of content.imageUrls) {
            if (!req.latestImageUrls.includes(u))
                req.latestImageUrls.push(u);
        }
    }
    if (content.sources.length) {
        req.latestSources = content.sources;
    }
    const hasPayload = Boolean(req.latestText || req.latestImageMessage || req.latestImageUrls.length);
    if (typeof req.onProgress === 'function' && content.text) {
        try {
            req.onProgress(content.text, { editType, isFinal: FINAL_EDIT_TYPES.has(editType) });
        }
        catch (_) { /* caller progress callback is best-effort */ }
    }
    // Final chunk? Resolve immediately if we have any payload!
    if (FINAL_EDIT_TYPES.has(editType) && hasPayload) {
        req.finish();
        return true;
    }
    // Image message arriving standalone (often no edit="last") or non-streaming direct reply:
    // arm/reset a short settle timer so streaming edits can finish or a single-shot reply resolves cleanly.
    if (hasPayload && !content.isProgressOnly) {
        const settleDelay = editType === 'first' || editType === 'inner'
            ? STREAM_SETTLE_MS
            : (req.latestImageMessage ? 1200 : 2800);
        req.armSettle(settleDelay);
    }
    return true;
}
function canonicalSyncBotJid(jid) {
    const bare = normalizeBareUserJid(jid);
    if (!bare)
        return '';
    if (bare === META_AI_FBID_JID || bare === META_AI_PN_JID || bare === META_AI_LID_JID || bare === META_AI_CUS_JID) {
        return META_AI_FBID_JID;
    }
    return bare;
}
function extractMessageSecretBytes(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'object')
        return null;
    const candidates = [
        rawMessage.messageContextInfo?.messageSecret,
        rawMessage.deviceSentMessage?.message?.messageContextInfo?.messageSecret,
        rawMessage.ephemeralMessage?.message?.messageContextInfo?.messageSecret,
        rawMessage.viewOnceMessage?.message?.messageContextInfo?.messageSecret,
        rawMessage.viewOnceMessageV2?.message?.messageContextInfo?.messageSecret,
    ];
    for (const c of candidates) {
        if (c && (Buffer.isBuffer(c) || c instanceof Uint8Array)) {
            const buf = Buffer.from(c);
            if (buf.length === MESSAGE_SECRET_LENGTH)
                return buf;
        }
        else if (typeof c === 'string' && c.length >= 40) {
            try {
                const buf = Buffer.from(c, 'base64');
                if (buf.length === MESSAGE_SECRET_LENGTH)
                    return buf;
            }
            catch (_) { }
        }
    }
    return null;
}
function emitMetaAiSyncMessage(sock, payload) {
    try {
        if (sock?.ev && typeof sock.ev.emit === 'function') {
            sock.ev.emit('meta-ai.sync-message', payload);
        }
    }
    catch (_) { }
}
function getOutboundBotRecipient(sock, msgId) {
    if (!sock || !msgId)
        return null;
    const state = socketStates.get(sock);
    return state?.outboundBotRecipients?.get(String(msgId)) || null;
}
function attachMetaAiHook(sock) {
    if (!sock || !sock.ws || typeof sock.ws.on !== 'function')
        return false;
    const state = getSocketState(sock);
    if (state.hookAttached)
        return true;
    state.hookAttached = true;
    // Receive replies within JuneX & mirror 2-way Meta AI messages sent from the primary phone.
    sock.ev?.on('messages.upsert', ({ messages = [] } = {}) => {
        for (const msg of messages) {
            const msgId = msg?.key?.id;
            // NOTE: Baileys' decodeMessageNode (`if (recipient && !isJidMetaAI(recipient))`) rewrites
            // companion deviceSentMessage stanzas targeting `@bot` so `msg.key.remoteJid` becomes our
            // OWN phone JID and `unwrapDeviceSentMessage()` strips `destinationJid`. Checking
            // `state.outboundBotRecipients` (captured from `CB:message` `attrs.recipient` beforehand)
            // recovers the exact Meta AI thread JID for every phone-sent prompt!
            const remoteJid = isMetaAiJid(msg?.key?.remoteJid)
                ? msg.key.remoteJid
                : (isMetaAiJid(msg?.message?.deviceSentMessage?.destinationJid)
                    ? msg.message.deviceSentMessage.destinationJid
                    : (msg?.key?.fromMe && msgId ? (state.outboundBotRecipients?.get(msgId) || null) : null));
            if (!remoteJid)
                continue;
            const threadJid = canonicalSyncBotJid(remoteJid);
            if (!threadJid || !msgId || !msg.message)
                continue;
            if (msg.key.fromMe) {
                // Phone or another linked device sent a prompt to Meta AI!
                const secret = extractMessageSecretBytes(msg.message);
                if (secret && state.externalPromptSecrets) {
                    state.externalPromptSecrets.set(msgId, {
                        messageSecret: secret,
                        threadJid,
                        ts: Date.now(),
                    });
                    while (state.externalPromptSecrets.size > 120) {
                        const oldest = state.externalPromptSecrets.keys().next().value;
                        if (oldest === undefined)
                            break;
                        state.externalPromptSecrets.delete(oldest);
                    }
                    try {
                        getBaileys().rememberMessageSecret?.(msg);
                    }
                    catch (_) { }
                }
                // Skip prompts originated from June Web's own askMetaAi() (already persisted by /api/meta-ai/ask)
                if (state.sentBotPrompts?.has(msgId))
                    continue;
                const extracted = extractMetaAiContent(msg.message);
                if (extracted.isProgressOnly)
                    continue;
                if (extracted.text || extracted.imageMessage) {
                    const tsSec = Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000);
                    emitMetaAiSyncMessage(sock, {
                        threadJid,
                        id: msgId,
                        role: 'user',
                        text: extracted.text || '',
                        imageMessage: extracted.imageMessage || null,
                        fullMsg: msg,
                        ts: tsSec,
                        isFinal: true,
                    });
                }
                continue;
            }
            // Incoming assistant reply from Meta AI
            const consumedByPending = handleIncomingMessage(sock, msg);
            if (!consumedByPending) {
                state.handledStanzaIds.add(msgId);
                const meta = state.stanzaMeta.get(msgId) || null;
                const extracted = extractMetaAiContent(msg.message);
                if (extracted.isProgressOnly)
                    continue;
                if (extracted.text || extracted.imageMessage || extracted.imageUrls.length > 0) {
                    const stableId = meta?.editTargetId || extracted.editedTargetId || msgId;
                    const tsSec = Number(meta?.timestampS || msg.messageTimestamp) || Math.floor(Date.now() / 1000);
                    emitMetaAiSyncMessage(sock, {
                        threadJid,
                        id: stableId,
                        role: 'assistant',
                        text: extracted.text || '',
                        sources: extracted.sources || [],
                        imageMessage: extracted.imageMessage || null,
                        imageUrls: extracted.imageUrls || [],
                        targetPromptId: meta?.targetId || null,
                        fullMsg: msg,
                        ts: tsSec,
                        isFinal: !meta?.edit || FINAL_EDIT_TYPES.has(String(meta.edit)),
                    });
                }
            }
        }
    });
    sock.ws.on('CB:message', (node) => {
        try {
            if (!node || !node.attrs)
                return;
            const from = node.attrs.from || '';
            const recipient = node.attrs.recipient || '';
            const stanzaId = node.attrs.id;
            // Capture phone-sent companion sync stanzas targeting Meta AI BEFORE Baileys'
            // decodeMessageNode rewrites remoteJid=from and strips deviceSentMessage.destinationJid!
            if (stanzaId && isMetaAiJid(recipient)) {
                state.outboundBotRecipients.set(stanzaId, canonicalSyncBotJid(recipient));
                while (state.outboundBotRecipients.size > 250) {
                    const oldest = state.outboundBotRecipients.keys().next().value;
                    if (oldest === undefined)
                        break;
                    state.outboundBotRecipients.delete(oldest);
                }
            }
            const encNode = getChildNode(node, 'enc');
            const isMsmsg = encNode?.attrs?.type === 'msmsg';
            if (!isMsmsg && !isMetaAiJid(from))
                return;
            const metaNode = getChildNode(node, 'meta');
            const botNode = getChildNode(node, 'bot');
            const meta = {
                targetId: metaNode?.attrs?.target_id || null,
                targetSenderJid: metaNode?.attrs?.target_sender_jid || null,
                targetChatJid: metaNode?.attrs?.target_chat_jid || null,
                edit: botNode?.attrs?.edit || null,
                editTargetId: botNode?.attrs?.edit_target_id || null,
                from,
                timestampS: node.attrs.t ? Number(node.attrs.t) || null : null,
                seenAt: Date.now(),
            };
            if (stanzaId) {
                state.stanzaMeta.set(stanzaId, meta);
                pruneStanzaMeta(state);
            }
            // Independent msmsg fallback decryptor: if Baileys' handleBotMessage ever fails
            // to emit messages.upsert (e.g. store eviction, race, or junexbaileys@1.5.1 secret wrapper),
            // decrypt using our own pending request's OR phone-sent prompt's 32-byte messageSecret.
            if (isMsmsg && stanzaId && encNode.content instanceof Uint8Array && meta.targetId) {
                const pending = state.pendingRequests.get(meta.targetId);
                if (pending && !pending.settled) {
                    const encCopy = Buffer.from(encNode.content);
                    setTimeout(() => {
                        if (pending.settled || state.handledStanzaIds.has(stanzaId))
                            return;
                        try {
                            const myId = sock.user?.id || sock.authState?.creds?.me?.id || '';
                            const myLid = sock.user?.lid || sock.authState?.creds?.me?.lid || '';
                            const preferLid = String(from).endsWith('@bot');
                            const senderCandidates = preferLid
                                ? [meta.targetSenderJid, myLid, myId]
                                : [meta.targetSenderJid, myId, myLid];
                            const { message } = decryptMsmsgPayload({
                                encBytes: encCopy,
                                messageSecret: pending.messageSecret,
                                stanzaId,
                                editTargetId: meta.editTargetId,
                                editType: meta.edit,
                                botJid: from,
                                targetSenderJids: senderCandidates,
                            });
                            state.handledStanzaIds.add(stanzaId);
                            debugLog(`fallback msmsg decrypt succeeded for stanza=${stanzaId}`);
                            deliverDecodedReply(sock, state, { stanzaId, message, fullMsg: null, meta });
                        }
                        catch (err) {
                            debugLog(`fallback msmsg decrypt skipped/failed for stanza=${stanzaId}: ${err.message}`);
                        }
                    }, FALLBACK_DECRYPT_DELAY_MS);
                }
                else {
                    const encCopy = Buffer.from(encNode.content);
                    setTimeout(() => {
                        if (state.handledStanzaIds.has(stanzaId))
                            return;
                        try {
                            const ext = state.externalPromptSecrets?.get(meta.targetId) || null;
                            let secretBuf = ext?.messageSecret || null;
                            if (!secretBuf && sock.botStore?.getMessageById) {
                                const stored = sock.botStore.getMessageById(meta.targetId);
                                secretBuf = extractMessageSecretBytes(stored?.message || stored);
                            }
                            if (!secretBuf) {
                                const rec = getBaileys().getMessageSecret?.(meta.targetId);
                                const raw = rec?.secret ?? rec;
                                if (raw && (Buffer.isBuffer(raw) || raw instanceof Uint8Array) && raw.length === MESSAGE_SECRET_LENGTH) {
                                    secretBuf = Buffer.from(raw);
                                }
                            }
                            if (!secretBuf)
                                return;
                            const myId = sock.user?.id || sock.authState?.creds?.me?.id || '';
                            const myLid = sock.user?.lid || sock.authState?.creds?.me?.lid || '';
                            const preferLid = String(from).endsWith('@bot');
                            const senderCandidates = preferLid
                                ? [meta.targetSenderJid, myLid, myId]
                                : [meta.targetSenderJid, myId, myLid];
                            const { message } = decryptMsmsgPayload({
                                encBytes: encCopy,
                                messageSecret: secretBuf,
                                stanzaId,
                                editTargetId: meta.editTargetId,
                                editType: meta.edit,
                                botJid: from,
                                targetSenderJids: senderCandidates,
                            });
                            state.handledStanzaIds.add(stanzaId);
                            const extracted = extractMetaAiContent(message);
                            if (extracted.isProgressOnly)
                                return;
                            if (extracted.text || extracted.imageMessage || extracted.imageUrls.length > 0) {
                                const stableId = meta.editTargetId || extracted.editedTargetId || stanzaId;
                                const tsSec = Number(meta.timestampS) || Math.floor(Date.now() / 1000);
                                debugLog(`2-way phone-sync msmsg decrypt succeeded for stanza=${stanzaId} (stableId=${stableId})`);
                                emitMetaAiSyncMessage(sock, {
                                    threadJid: canonicalSyncBotJid(from) || ext?.threadJid || META_AI_FBID_JID,
                                    id: stableId,
                                    role: 'assistant',
                                    text: extracted.text || '',
                                    sources: extracted.sources || [],
                                    imageMessage: extracted.imageMessage || null,
                                    imageUrls: extracted.imageUrls || [],
                                    targetPromptId: meta.targetId || null,
                                    ts: tsSec,
                                    isFinal: !meta.edit || FINAL_EDIT_TYPES.has(String(meta.edit)),
                                });
                            }
                        }
                        catch (err) {
                            debugLog(`2-way phone-sync msmsg decrypt failed for stanza=${stanzaId}: ${err.message}`);
                        }
                    }, FALLBACK_DECRYPT_DELAY_MS);
                }
            }
        }
        catch (_) {
            // Never crash the socket stanza loop
        }
    });
    // Invalidate cached 1@bot shared prekey bundle if server sends a retry receipt from a bot,
    // and fulfill Signal retry receipts from our own primary phone / companion devices for @bot prompts
    // (Baileys' generic relayMessage cannot resolve USync devices for @bot JIDs on device-0 retries).
    sock.ws.on('CB:receipt,type:retry', (node) => {
        try {
            const from = node?.attrs?.from || '';
            if (isMetaAiJid(from)) {
                state.sharedPrekey = null;
                debugLog(`invalidated cached 1@bot shared prekey bundle after retry receipt from ${from}`);
                return;
            }
            const msgId = node?.attrs?.id || '';
            const recipient = node?.attrs?.recipient || '';
            const saved = msgId ? state.sentBotPrompts?.get(msgId) : null;
            if (!saved || !from || (recipient && !isMetaAiJid(recipient) && !recipient.endsWith('@bot'))) {
                return;
            }
            const requesterJid = normalizeDeviceJid(node?.attrs?.participant || from);
            const mePn = normalizeBareUserJid(sock.user?.id || sock.authState?.creds?.me?.id || '');
            const meLid = normalizeBareUserJid(sock.user?.lid || sock.authState?.creds?.me?.lid || '');
            const reqBare = normalizeBareUserJid(requesterJid);
            if (!reqBare || (reqBare !== mePn && reqBare !== meLid)) {
                return;
            }
            const retryNode = getChildNode(node, 'retry');
            const retryCount = String(Number(retryNode?.attrs?.count) || 1);
            const b = getBaileys();
            const repo = sock.signalRepository;
            if (!repo || typeof sock.sendNode !== 'function') return;

            (async () => {
                try {
                    // Inject prekey bundle from retry receipt if present, otherwise force-refresh session
                    let injected = false;
                    if (typeof b.extractE2ESessionFromRetryReceipt === 'function') {
                        const bundle = b.extractE2ESessionFromRetryReceipt(node);
                        if (bundle) {
                            await repo.injectE2ESession({ jid: requesterJid, session: bundle });
                            injected = true;
                        }
                    }
                    if (!injected && typeof sock.assertSessions === 'function') {
                        await sock.assertSessions([requesterJid], true).catch(() => {});
                    }
                    const dsmMessage = wrapDeviceSentMessage(saved.messageProto, saved.botJid);
                    const encodedDsm = b.encodeWAMessage(dsmMessage);
                    const enc = await repo.encryptMessage({ jid: requesterJid, data: encodedDsm });
                    const retryContent = [
                        {
                            tag: 'enc',
                            attrs: { v: '2', type: enc.type, count: retryCount, ...(saved.extraEncAttrs || {}) },
                            content: enc.ciphertext,
                        },
                    ];
                    const account = sock.authState?.creds?.account;
                    if (account && typeof b.encodeSignedDeviceIdentity === 'function') {
                        retryContent.push({
                            tag: 'device-identity',
                            attrs: {},
                            content: b.encodeSignedDeviceIdentity(account, true),
                        });
                    }
                    await sock.sendNode({
                        tag: 'message',
                        attrs: {
                            id: msgId,
                            to: requesterJid,
                            type: saved.isImage ? 'media' : 'text',
                            device_fanout: 'false',
                        },
                        content: retryContent,
                    });
                    debugLog(`fulfilled own-device @bot retry receipt for ${msgId} -> ${requesterJid} (count=${retryCount})`);
                }
                catch (err) {
                    debugLog(`failed own-device @bot retry resend for ${msgId} -> ${requesterJid}: ${err?.message || err}`);
                }
            })();
        }
        catch (_) { }
    });
    return true;
}
function handleIncomingMessage(sock, msg) {
    if (!sock || !msg?.key?.id || !msg.message)
        return false;
    if (msg.key.fromMe)
        return false;
    const state = getSocketState(sock);
    const stanzaId = msg.key.id;
    state.handledStanzaIds.add(stanzaId);
    const meta = state.stanzaMeta.get(stanzaId) || null;
    return deliverDecodedReply(sock, state, {
        stanzaId,
        message: msg.message,
        fullMsg: msg,
        meta,
    });
}
// ── Prekey fetching & Signal encryption for @bot ───────────────────────────
function extractPrekeyBundleFromIq(iqResult, generateSignalPubKey) {
    const listNode = getChildNode(iqResult, 'list');
    const userNodes = getChildNodes(listNode, 'user');
    for (const userNode of userNodes) {
        if (getChildNode(userNode, 'error'))
            continue;
        const identity = getChildBuffer(userNode, 'identity');
        const skeyNode = getChildNode(userNode, 'skey');
        const registrationId = getChildUInt(userNode, 'registration', 4);
        if (!identity || !skeyNode || registrationId === undefined)
            continue;
        const skeyId = getChildUInt(skeyNode, 'id', 3);
        const skeyValue = getChildBuffer(skeyNode, 'value');
        const skeySig = getChildBuffer(skeyNode, 'signature');
        if (skeyId === undefined || !skeyValue || !skeySig)
            continue;
        const keyNode = getChildNode(userNode, 'key');
        let preKey;
        if (keyNode) {
            const preKeyId = getChildUInt(keyNode, 'id', 3);
            const preKeyValue = getChildBuffer(keyNode, 'value');
            if (preKeyId !== undefined && preKeyValue) {
                preKey = {
                    keyId: preKeyId,
                    publicKey: generateSignalPubKey(preKeyValue),
                };
            }
        }
        return {
            jid: userNode.attrs?.jid || '',
            registrationId,
            identityKey: generateSignalPubKey(identity),
            signedPreKey: {
                keyId: skeyId,
                publicKey: generateSignalPubKey(skeyValue),
                signature: skeySig,
            },
            preKey,
        };
    }
    return null;
}
async function fetchPrekeyBundle(sock, targetJid, baileys) {
    const b = baileys || getBaileys();
    const iqResult = await sock.query({
        tag: 'iq',
        attrs: {
            xmlns: 'encrypt',
            type: 'get',
            to: b.S_WHATSAPP_NET || 's.whatsapp.net',
        },
        content: [
            {
                tag: 'key',
                attrs: {},
                content: [{ tag: 'user', attrs: { jid: targetJid } }],
            },
        ],
    });
    return extractPrekeyBundleFromIq(iqResult, b.generateSignalPubKey);
}
function waitForMessageAck(sock, msgId, timeoutMs = ACK_TIMEOUT_MS) {
    return new Promise((resolve) => {
        if (!sock?.ws || typeof sock.ws.on !== 'function') {
            resolve({ ok: true, skipped: true });
            return;
        }
        const eventName = `CB:ack,class:message,id:${msgId}`;
        let done = false;
        const finish = (result) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            if (typeof sock.ws.off === 'function')
                sock.ws.off(eventName, onAck);
            else if (typeof sock.ws.removeListener === 'function')
                sock.ws.removeListener(eventName, onAck);
            resolve(result);
        };
        const onAck = (node) => {
            const errorCode = node?.attrs?.error ? Number(node.attrs.error) || node.attrs.error : null;
            const serverTimestamp = node?.attrs?.t ? Number(node.attrs.t) || null : null;
            finish({ ok: !errorCode, error: errorCode, serverTimestamp, node });
        };
        const timer = setTimeout(() => finish({ ok: true, timedOut: true }), timeoutMs);
        sock.ws.on(eventName, onAck);
    });
}
function buildBotStanzaNode(thinkHard, botJid = META_AI_FBID_JID) {
    if (typeof botJid === 'string' && botJid.endsWith('@lid')) {
        return null;
    }
    const attrs = {
        type: 'prompt',
        agent_engagement_type: 'direct_chat',
        mode_selection: thinkHard ? 'think_hard' : 'default',
    };
    // Live WA Web WAWebSimpleSignalPNToFBIDMigration.getFbidBotPersonaType omits persona_type
    // for SideChat hidden bot JIDs (2942131436135992@bot, 867051314767696555@bot).
    if (!isSideChatBotJid(botJid)) {
        attrs.persona_type = 'default';
    }
    return {
        tag: 'bot',
        attrs,
    };
}
function buildPromptProto(prompt, messageSecret, thinkHard, uploadedImageMessage) {
    const botMetadata = thinkHard
        ? { botModeSelectionMetadata: { mode: [1] } } // REASONING_MODE / THINK_HARD_MODE = 1
        : undefined;
    const messageContextInfo = {
        messageSecret,
        ...(botMetadata ? { botMetadata } : {}),
    };
    if (uploadedImageMessage) {
        return {
            imageMessage: {
                ...uploadedImageMessage,
                caption: prompt,
            },
            messageContextInfo,
        };
    }
    return {
        conversation: prompt,
        messageContextInfo,
    };
}
/**
 * Matches live WA Web `WAWebDeviceSentMessageProtoUtils.wrapDeviceSentMessage`:
 * lifts `messageContextInfo` (including `messageSecret`) to the top level of the
 * `deviceSentMessage` wrapper so the user's primary phone & other companion devices
 * both display the outgoing prompt cleanly AND store its `messageSecret` to decrypt
 * Meta AI's incoming `<enc type="msmsg">` replies (preventing "Waiting for this message").
 */
function wrapDeviceSentMessage(messageProto, destinationJid) {
    const mci = messageProto?.messageContextInfo;
    if (!mci) {
        return {
            deviceSentMessage: {
                destinationJid,
                message: messageProto,
            },
        };
    }
    const inner = { ...messageProto };
    delete inner.messageContextInfo;
    return {
        messageContextInfo: { ...mci },
        deviceSentMessage: {
            destinationJid,
            message: inner,
        },
    };
}
function normalizeDeviceJid(jid) {
    if (!jid || typeof jid !== 'string')
        return '';
    const atIdx = jid.indexOf('@');
    if (atIdx === -1)
        return jid;
    const left = jid.slice(0, atIdx);
    const server = jid.slice(atIdx + 1);
    const colonIdx = left.indexOf(':');
    if (colonIdx === -1)
        return `${left}@${server}`;
    const user = left.slice(0, colonIdx);
    const dev = left.slice(colonIdx + 1);
    if (!dev || dev === '0')
        return `${user}@${server}`;
    return `${user}:${dev}@${server}`;
}
/**
 * Resolve our own other devices (primary phone + any other linked devices,
 * excluding our exact sender device) using own LID first (matching WAWebSendUserMsgJob's
 * `getMeDeviceLidOrThrow()`), falling back to own PN if LID is unavailable.
 */
async function resolveOwnCompanionDevices(sock) {
    const myId = normalizeDeviceJid(sock.user?.id || sock.authState?.creds?.me?.id || '');
    const myLid = normalizeDeviceJid(sock.user?.lid || sock.authState?.creds?.me?.lid || '');
    const primaryIdentity = myLid ? normalizeBareUserJid(myLid) : (myId ? normalizeBareUserJid(myId) : '');
    if (!primaryIdentity)
        return [];
    let candidates = [];
    if (typeof sock.getUSyncDevices === 'function') {
        try {
            const devices = await sock.getUSyncDevices([primaryIdentity], true, false);
            if (Array.isArray(devices) && devices.length) {
                candidates = devices
                    .map((d) => normalizeDeviceJid(d?.jid || (d?.user && d?.server ? `${d.user}:${d.device || 0}@${d.server}` : '')))
                    .filter(Boolean);
            }
        }
        catch (err) {
            debugLog(`getUSyncDevices failed for own companion devices: ${err?.message || err}`);
        }
    }
    if (!candidates.length) {
        candidates = [primaryIdentity];
    }
    const unique = [];
    const seen = new Set();
    for (const jid of candidates) {
        if (!jid || seen.has(jid))
            continue;
        // Never fan out to our own exact sender device
        if (jid === myLid || jid === myId)
            continue;
        seen.add(jid);
        unique.push(jid);
    }
    return unique;
}
/**
 * Build `<to jid="{ownDevice}"><enc .../></to>` fan-out nodes carrying
 * `deviceSentMessage` (with the prompt's `messageSecret`) for our own primary
 * phone and other linked devices. Best-effort: never blocks sending to `@bot`.
 */
async function buildOwnDeviceFanoutNodes(sock, { botJid, messageProto, extraEncAttrs, baileys }) {
    const b = baileys || getBaileys();
    const repo = sock.signalRepository;
    if (!repo)
        return { nodes: [], jids: [], shouldIncludeDeviceIdentity: false };
    const encExtra = extraEncAttrs && typeof extraEncAttrs === 'object' ? extraEncAttrs : {};
    const work = async () => {
        const ownDeviceJids = await resolveOwnCompanionDevices(sock);
        if (!ownDeviceJids.length)
            return { nodes: [], jids: [], shouldIncludeDeviceIdentity: false };
        // Ensure Signal sessions exist for our own devices
        if (typeof sock.assertSessions === 'function') {
            try {
                await sock.assertSessions(ownDeviceJids);
            }
            catch (_) { }
        }
        else if (typeof repo.validateSession === 'function' && typeof sock.query === 'function') {
            for (const ownJid of ownDeviceJids) {
                try {
                    const valid = await repo.validateSession(ownJid);
                    if (!valid?.exists) {
                        const bundle = await fetchPrekeyBundle(sock, ownJid, b);
                        if (bundle) {
                            await repo.injectE2ESession({ jid: ownJid, session: bundle });
                        }
                    }
                }
                catch (err) {
                    debugLog(`session assert skipped for own device ${ownJid}: ${err?.message || err}`);
                }
            }
        }
        const dsmMessage = wrapDeviceSentMessage(messageProto, botJid);
        // Prefer Baileys' own createParticipantNodes (uses its encryptionMutex & patchMessageBeforeSending)
        if (typeof sock.createParticipantNodes === 'function') {
            try {
                const res = await sock.createParticipantNodes(ownDeviceJids, dsmMessage, encExtra, undefined, true);
                if (Array.isArray(res?.nodes) && res.nodes.length) {
                    return {
                        nodes: res.nodes,
                        jids: res.nodes.map((n) => n?.attrs?.jid).filter(Boolean),
                        shouldIncludeDeviceIdentity: Boolean(res.shouldIncludeDeviceIdentity),
                    };
                }
            }
            catch (err) {
                debugLog(`createParticipantNodes own-device fan-out failed, trying direct encrypt: ${err?.message || err}`);
            }
        }
        // Direct fallback encryption via signalRepository
        const nodes = [];
        const jids = [];
        let shouldIncludeDeviceIdentity = false;
        const encodedDsm = b.encodeWAMessage(dsmMessage);
        for (const ownJid of ownDeviceJids) {
            try {
                const enc = await repo.encryptMessage({ jid: ownJid, data: encodedDsm });
                if (enc?.type === 'pkmsg')
                    shouldIncludeDeviceIdentity = true;
                nodes.push({
                    tag: 'to',
                    attrs: { jid: ownJid },
                    content: [
                        {
                            tag: 'enc',
                            attrs: { v: '2', type: enc.type, ...encExtra },
                            content: enc.ciphertext,
                        },
                    ],
                });
                jids.push(ownJid);
            }
            catch (err) {
                debugLog(`own-device encrypt skipped for ${ownJid}: ${err?.message || err}`);
            }
        }
        return { nodes, jids, shouldIncludeDeviceIdentity };
    };
    let timer;
    try {
        return await Promise.race([
            work(),
            new Promise((resolve) => {
                timer = setTimeout(() => {
                    debugLog('own-device fan-out timed out after 8000ms, continuing bot-only');
                    resolve({ nodes: [], jids: [], shouldIncludeDeviceIdentity: false });
                }, 8000);
            }),
        ]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
function preStorePromptSecret(sock, targetJid, msgId, messageProto, baileys) {
    const b = baileys || getBaileys();
    const fullMsg = {
        key: { remoteJid: targetJid, fromMe: true, id: msgId },
        message: messageProto,
    };
    const aliases = META_AI_JID_ALIASES.includes(targetJid)
        ? META_AI_JID_ALIASES
        : [targetJid, ...META_AI_JID_ALIASES];
    // 1. Store under ALL Meta AI JID aliases (plus any custom @bot thread JID) in sock.botStore
    try {
        sock.botStore?.storeMessage?.(targetJid, fullMsg, aliases);
    }
    catch (_) { }
    // 2. Also populate Baileys' MessageSecretStore for immediate addon lookups
    try {
        b.rememberMessageSecret?.(fullMsg);
    }
    catch (_) { }
}
// ── Option 2: Dedicated META_AI_THREAD (WASS) + WAWebCanonicalNoiseAuthClient ──
function normalizeBotThreadJid(jidOrFbid) {
    if (typeof jidOrFbid !== 'string')
        return '';
    const trimmed = jidOrFbid.trim();
    if (!trimmed)
        return '';
    if (trimmed.endsWith('@bot'))
        return trimmed;
    if (/^\d+$/.test(trimmed))
        return `${trimmed}@bot`;
    return trimmed;
}
function extractBotFbid(jidOrFbid) {
    if (typeof jidOrFbid !== 'string')
        return '';
    const trimmed = jidOrFbid.trim();
    if (!trimmed)
        return '';
    const at = trimmed.indexOf('@');
    const user = at >= 0 ? trimmed.slice(0, at) : trimmed;
    return user.split(':')[0].trim();
}
function computeJazoest(token) {
    let sum = 0;
    const s = String(token || '');
    for (let i = 0; i < s.length; i++)
        sum += s.charCodeAt(i);
    return `2${sum}`;
}
function normalizeKeyBytes(raw) {
    if (!raw)
        return null;
    if (Buffer.isBuffer(raw))
        return raw;
    if (raw instanceof Uint8Array)
        return Buffer.from(raw);
    if (ArrayBuffer.isView(raw))
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (raw instanceof ArrayBuffer)
        return Buffer.from(raw);
    if (typeof raw === 'object' && raw.type === 'Buffer' && Array.isArray(raw.data)) {
        return Buffer.from(raw.data);
    }
    if (typeof raw === 'string' && raw.length > 0) {
        try {
            return Buffer.from(raw, 'base64');
        }
        catch (_) {
            return null;
        }
    }
    return null;
}
/**
 * Extract the companion device LID (`<lid>:<device>@lid`) and 32-byte Curve25519
 * Noise static key pair required by WAWebCanonicalNoiseAuthClient.
 */
function extractCompanionNoiseCredentials(sock) {
    const creds = sock?.authState?.creds;
    const rawLid = String(creds?.me?.lid || sock?.user?.lid || '').trim();
    // WAWebCanonicalNoiseAuthClient.makeNoiseProofKey requires e.isLid() && e.isCompanion()
    if (!rawLid || !/^[^:@]+:[1-9]\d*@lid$/.test(rawLid))
        return null;
    const pubKey = normalizeKeyBytes(creds?.noiseKey?.public);
    const privKey = normalizeKeyBytes(creds?.noiseKey?.private);
    if (!pubKey || pubKey.length !== 32 || !privKey || privKey.length !== 32)
        return null;
    return { deviceLid: rawLid, publicKey: pubKey, privateKey: privKey };
}
function parseXControllerJson(text) {
    if (typeof text !== 'string')
        return null;
    const cleaned = text.replace(/^for\s*\(\s*;;\s*\)\s*;\s*/, '').trim();
    if (!cleaned)
        return null;
    try {
        return JSON.parse(cleaned);
    }
    catch (_) {
        // Handle progressive NDJSON responses (WAWebRelayEnvironment)
        const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (lines.length < 2)
            return null;
        try {
            return lines.map((l) => JSON.parse(l));
        }
        catch (__) {
            return null;
        }
    }
}
function mergeResponseCookies(cookieJar, headers) {
    if (!headers)
        return;
    let setCookies = [];
    if (typeof headers.getSetCookie === 'function') {
        setCookies = headers.getSetCookie() || [];
    }
    else if (typeof headers.get === 'function') {
        const raw = headers.get('set-cookie');
        if (raw) {
            // Split multiple Set-Cookie headers while preserving Expires=Day, DD-Mon-YYYY commas
            setCookies = raw.split(/,(?=\s*[^;=,\s]+=[^;,]*)/);
        }
    }
    for (const header of setCookies) {
        const firstPair = String(header || '').split(';')[0].trim();
        const eq = firstPair.indexOf('=');
        if (eq > 0) {
            const name = firstPair.slice(0, eq).trim();
            const val = firstPair.slice(eq + 1).trim();
            if (name)
                cookieJar.set(name, val);
        }
    }
}
function serializeCookieJar(cookieJar) {
    if (!cookieJar || cookieJar.size === 0)
        return '';
    return [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}
function extractLsTokenFromHtml(html) {
    const m1 = html.match(/\["LSD",\[\],\{"token":"([^"]+)"\}/);
    if (m1?.[1])
        return m1[1];
    const m2 = html.match(/"lsd"\s*:\s*"([^"]+)"/);
    if (m2?.[1])
        return m2[1];
    const m3 = html.match(/name="lsd"\s+value="([^"]+)"/);
    return m3?.[1] || '';
}
function extractClientRevisionFromHtml(html) {
    const m = html.match(/"client_revision"\s*:\s*(\d+)/);
    return m?.[1] || '';
}
async function fetchWithTimeout(fetchImpl, url, init, timeoutMs = WA_WEB_HTTP_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetchImpl(url, { ...init, signal: controller.signal });
    }
    finally {
        clearTimeout(timer);
    }
}
/**
 * Perform WhatsApp Web's native Noise key HTTP assertion handshake
 * (`WAWebCanonicalNoiseAuthClient`: `/auth/noise/challenge/` -> Curve25519 sign ->
 * `/auth/noise/token/`) to obtain an authenticated cookie session for
 * `https://web.whatsapp.com/graphql/`.
 */
async function authenticateWhatsAppWebNoise(sock, options = {}) {
    const state = getSocketState(sock);
    const creds = extractCompanionNoiseCredentials(sock);
    if (!creds) {
        throw new Error('Socket lacks companion LID (<lid>:<device>@lid) or 32-byte Noise static keypair for WhatsApp Web Noise auth');
    }
    const now = Date.now();
    if (!options.forceRefresh &&
        state.waWebAuth &&
        state.waWebAuth.deviceLid === creds.deviceLid &&
        now - state.waWebAuth.authenticatedAt < WA_WEB_AUTH_TTL_MS) {
        return state.waWebAuth;
    }
    if (!options.forceRefresh && state.waWebAuthPromise) {
        return state.waWebAuthPromise;
    }
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
        throw new Error('Global fetch API is unavailable for WhatsApp Web GraphQL authentication');
    }
    const baseUrl = String(options.baseUrl || WA_WEB_BASE_URL).replace(/\/+$/, '');
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : WA_WEB_HTTP_TIMEOUT_MS;
    const run = async () => {
        const cookies = new Map();
        // Step 1: Bootstrap web.whatsapp.com to acquire LSD CSRF token, client_revision, and wa_ul cookie
        const pageRes = await fetchWithTimeout(fetchImpl, `${baseUrl}/`, {
            method: 'GET',
            headers: WA_WEB_BOOTSTRAP_HEADERS,
        }, timeoutMs);
        mergeResponseCookies(cookies, pageRes.headers);
        const html = await pageRes.text();
        const lsd = extractLsTokenFromHtml(html);
        if (!lsd) {
            throw new Error(`Could not extract LSD token from ${baseUrl} (HTTP ${pageRes.status})`);
        }
        const rev = extractClientRevisionFromHtml(html);
        const jazoest = computeJazoest(lsd);
        const postXController = async (path, params) => {
            const form = new URLSearchParams();
            form.set('__user', '0');
            form.set('__a', '1');
            if (rev)
                form.set('__rev', rev);
            form.set('lsd', lsd);
            form.set('jazoest', jazoest);
            for (const [k, v] of Object.entries(params)) {
                if (v !== undefined && v !== null)
                    form.set(k, String(v));
            }
            const headers = {
                'User-Agent': WA_WEB_USER_AGENT,
                'Content-Type': 'application/x-www-form-urlencoded',
                'Accept': '*/*',
                'Accept-Language': 'en-US,en;q=0.9',
                'Origin': baseUrl,
                'Referer': `${baseUrl}/`,
                'X-FB-LSD': lsd,
                'Sec-Fetch-Dest': 'empty',
                'Sec-Fetch-Mode': 'cors',
                'Sec-Fetch-Site': 'same-origin',
            };
            const cookieHeader = serializeCookieJar(cookies);
            if (cookieHeader)
                headers['Cookie'] = cookieHeader;
            const res = await fetchWithTimeout(fetchImpl, `${baseUrl}${path}`, { method: 'POST', headers, body: form.toString() }, timeoutMs);
            mergeResponseCookies(cookies, res.headers);
            const rawText = await res.text();
            return { res, rawText, json: parseXControllerJson(rawText) };
        };
        // Step 2: Request Noise auth challenge for our companion LID + Noise static public key
        const pubKeyB64Url = Buffer.from(creds.publicKey).toString('base64url');
        const challengeResp = await postXController('/auth/noise/challenge/', {
            jid: creds.deviceLid,
            public_key: pubKeyB64Url,
        });
        if (!challengeResp.res.ok) {
            throw new Error(`Noise auth challenge failed (HTTP ${challengeResp.res.status})`);
        }
        const challengePayload = challengeResp.json?.payload ?? challengeResp.json;
        const challenge = challengePayload?.challenge;
        if (typeof challenge !== 'string' || !challenge) {
            throw new Error(`Noise auth challenge returned malformed payload: ${challengeResp.rawText.slice(0, 200)}`);
        }
        // Step 3: Sign "WA:CLIENT:ASSERT:v1" + challenge with our Curve25519 Noise static private key
        const msgBytes = Buffer.from(`${WA_WEB_NOISE_ASSERT_PREFIX}${challenge}`, 'utf8');
        const sigBytes = Buffer.from(Curve.sign(creds.privateKey, msgBytes));
        if (sigBytes.length !== 64 || !Curve.verify(creds.publicKey, msgBytes, sigBytes)) {
            throw new Error('Local Curve25519 signature self-verification failed for Noise auth challenge');
        }
        const sigB64Url = sigBytes.toString('base64url');
        // Step 4: Exchange signed proof for authenticated session cookie(s)
        const tokenResp = await postXController('/auth/noise/token/', {
            challenge,
            signature: sigB64Url,
        });
        if (!tokenResp.res.ok) {
            throw new Error(`Noise auth token exchange failed (HTTP ${tokenResp.res.status})`);
        }
        const tokenPayload = tokenResp.json?.payload ?? tokenResp.json;
        if (tokenPayload?.error || tokenPayload?.errors) {
            const msg = tokenPayload.error?.message || tokenPayload.errors?.[0]?.message || JSON.stringify(tokenPayload.error || tokenPayload.errors);
            throw new Error(`Noise auth token rejected: ${msg}`);
        }
        const auth = {
            lsd,
            jazoest,
            rev,
            cookies,
            baseUrl,
            deviceLid: creds.deviceLid,
            authenticatedAt: Date.now(),
        };
        state.waWebAuth = auth;
        debugLog(`WhatsApp Web Noise auth succeeded for ${creds.deviceLid} (${cookies.size} cookies)`);
        return auth;
    };
    state.waWebAuthPromise = run().finally(() => {
        state.waWebAuthPromise = null;
    });
    return state.waWebAuthPromise;
}
/**
 * Extract the companion device numeric ID (e.g. `4` from `79887280914666:4@lid`
 * or `2348158109977:4@s.whatsapp.net`) needed by `WAWebCanonicalTokenExchange`.
 */
function extractCompanionDeviceId(sock) {
    const candidates = [
        sock?.authState?.creds?.me?.lid,
        sock?.user?.lid,
        sock?.authState?.creds?.me?.id,
        sock?.user?.id,
    ];
    for (const raw of candidates) {
        if (typeof raw !== 'string' || !raw)
            continue;
        const match = raw.match(/:(\d+)@/);
        if (match?.[1]) {
            const id = Number(match[1]);
            if (Number.isInteger(id) && id > 0)
                return id;
        }
    }
    return null;
}
/**
 * Matches live WA Web `WAWebAccountLinkingCryptoUtils`:
 * 2048-bit RSA-OAEP (SHA-1) with SPKI PEM formatted as a single base64 body line.
 */
function generateRsaOaepKeyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicExponent: 0x10001,
    });
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
    const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spkiDer).toString('base64')}\n-----END PUBLIC KEY-----\n`;
    return { publicKey, privateKey, pem };
}
/**
 * Matches live WA Web `WAWebAccountLinkingCryptoUtils.decryptRSAEncryptedPayload`:
 * RSA-OAEP(SHA-1) unwraps the 256-bit AES-GCM key, then AES-256-GCM decrypts `(data, iv=nonce, authTag=tag)`.
 */
function decryptRsaOaepAesGcmPayload(privateKey, encrypted) {
    if (!encrypted?.key || !encrypted?.data || !encrypted?.nonce || !encrypted?.tag) {
        throw new Error('Encrypted canonical token payload missing required fields');
    }
    const wrappedKey = Buffer.from(encrypted.key, 'base64');
    const dataBuf = Buffer.from(encrypted.data, 'base64');
    const nonceBuf = Buffer.from(encrypted.nonce, 'base64');
    const tagBuf = Buffer.from(encrypted.tag, 'base64');
    const aesKey = crypto.privateDecrypt({
        key: privateKey,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha1',
    }, wrappedKey);
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, nonceBuf);
    decipher.setAuthTag(tagBuf);
    const plaintext = Buffer.concat([decipher.update(dataBuf), decipher.final()]).toString('utf8');
    const outer = JSON.parse(plaintext);
    // Live WA Web WAWebAccountLinkingCryptoUtils.re() wraps the inner JSON string inside `{ data: "..." }`
    if (outer && typeof outer === 'object' && typeof outer.data === 'string') {
        return JSON.parse(outer.data);
    }
    return outer;
}
/**
 * Path 1 of live WA Web `WAWebCanonicalRecoveryActions.fetchCachedNonce`:
 * calls `WAWebMexCachedTokenJobMutation` (`query_id: 27013462064904056`) over XMPP `w:mex`
 * and decrypts the RSA-OAEP + AES-GCM `{ access_token, fbid }` payload.
 */
async function fetchCachedCanonicalTokenViaMex(sock) {
    if (typeof sock?.query !== 'function') {
        throw new Error('Socket lacks query() for MEX cached canonical token');
    }
    const { privateKey, pem } = generateRsaOaepKeyPair();
    const clientPubKeyB64 = Buffer.from(pem, 'utf8').toString('base64');
    const requestId = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : crypto.randomBytes(16).toString('hex');
    const payload = await executeMetaAiThreadGraphQLOverMex(sock, {
        docId: WA_WEB_MEX_CACHED_TOKEN_DOC_ID,
        variables: {
            input: {
                client_pub_key: clientPubKeyB64,
                request_id: requestId,
            },
        },
    });
    const encrypted = payload?.data?.xwa2_ent_trade_canonical_nonce_for_access_tokens?.encrypted_access_tokens;
    if (!encrypted) {
        throw new Error(`MEX cached canonical token response missing encrypted_access_tokens: ${JSON.stringify(payload).slice(0, 200)}`);
    }
    const decrypted = decryptRsaOaepAesGcmPayload(privateKey, encrypted);
    const accessToken = decrypted?.access_token;
    const fbid = decrypted?.fbid;
    if (typeof accessToken !== 'string' || !accessToken || (typeof fbid !== 'number' && typeof fbid !== 'string')) {
        throw new Error('Decrypted MEX cached canonical token missing access_token or fbid');
    }
    debugLog(`fetched cached canonical token via MEX (fbid=${fbid})`);
    return { accessToken, fbid: String(fbid) };
}
/**
 * Path 2 of live WA Web `WAWebCanonicalRecoveryActions.requestNonceFromPrimary`:
 * sends `COMPANION_CANONICAL_USER_NONCE_FETCH` (enum 9) peer data operation request to
 * the primary phone and awaits `companionCanonicalUserNonceFetchRequestResponse` (`{ nonce, waFbid }`).
 */
async function requestCanonicalNonceFromPrimary(sock, options = {}) {
    if (typeof sock?.sendPeerDataOperationMessage !== 'function') {
        throw new Error('Socket lacks sendPeerDataOperationMessage() for primary nonce recovery');
    }
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : CANONICAL_NONCE_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer;
        const cleanup = () => {
            if (timer)
                clearTimeout(timer);
            if (sock?.ev) {
                if (typeof sock.ev.off === 'function') {
                    sock.ev.off('canonical-nonce.received', onCanonicalEvent);
                    sock.ev.off('messages.upsert', onUpsert);
                }
                else if (typeof sock.ev.removeListener === 'function') {
                    sock.ev.removeListener('canonical-nonce.received', onCanonicalEvent);
                    sock.ev.removeListener('messages.upsert', onUpsert);
                }
            }
        };
        const finish = (data) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            debugLog(`received canonical nonce from primary phone (waFbid=${data.fbid})`);
            resolve(data);
        };
        const fail = (err) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            reject(err);
        };
        const onCanonicalEvent = (evt) => {
            if (evt?.nonce && evt?.waFbid) {
                finish({ nonce: String(evt.nonce), fbid: String(evt.waFbid) });
            }
        };
        const onUpsert = ({ messages = [] } = {}) => {
            const b = getBaileys();
            for (const msg of messages) {
                const unwrapped = (typeof b.normalizeMessageContent === 'function' ? b.normalizeMessageContent(msg?.message) : null) || msg?.message;
                const pdoResp = unwrapped?.protocolMessage?.peerDataOperationRequestResponseMessage
                    || msg?.message?.protocolMessage?.peerDataOperationRequestResponseMessage;
                const results = pdoResp?.peerDataOperationResult;
                if (!Array.isArray(results))
                    continue;
                for (const r of results) {
                    const item = r?.companionCanonicalUserNonceFetchRequestResponse;
                    if (item?.nonce && item?.waFbid) {
                        finish({ nonce: String(item.nonce), fbid: String(item.waFbid) });
                        return;
                    }
                }
            }
        };
        if (sock?.ev && typeof sock.ev.on === 'function') {
            sock.ev.on('canonical-nonce.received', onCanonicalEvent);
            sock.ev.on('messages.upsert', onUpsert);
        }
        timer = setTimeout(() => {
            fail(new Error(`Timed out after ${timeoutMs}ms waiting for primary phone canonical nonce response`));
        }, timeoutMs);
        debugLog('requesting canonical nonce from primary phone via COMPANION_CANONICAL_USER_NONCE_FETCH');
        Promise.resolve(sock.sendPeerDataOperationMessage({
            peerDataOperationRequestType: PEER_DATA_OP_CANONICAL_NONCE_FETCH,
        })).catch((err) => fail(new Error(`Failed to send COMPANION_CANONICAL_USER_NONCE_FETCH: ${err?.message || err}`)));
    });
}
/**
 * Matches live WA Web `WAWebCanonicalTokenExchange`:
 * bootstraps `https://web.whatsapp.com/` for LSD + `wa_ul` cookie, then POSTs to
 * `/auth/token/?user_id=...&device_id=...&access_token=...` (or `&nonce=...`) to
 * obtain authenticated canonical WhatsApp Web session cookies for `/graphql/`.
 */
async function exchangeCanonicalAuthToken(sock, { userId, deviceId, accessToken = '', nonce = '', fetchImpl, baseUrl, timeoutMs }) {
    const fetchFn = fetchImpl || globalThis.fetch;
    if (typeof fetchFn !== 'function') {
        throw new Error('Global fetch API is unavailable for canonical token exchange');
    }
    const rootUrl = String(baseUrl || WA_WEB_BASE_URL).replace(/\/+$/, '');
    const httpTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : WA_WEB_HTTP_TIMEOUT_MS;
    const cookies = new Map();
    // Step 1: Bootstrap web.whatsapp.com to acquire LSD CSRF token, client_revision, and wa_ul cookie
    const pageRes = await fetchWithTimeout(fetchFn, `${rootUrl}/`, {
        method: 'GET',
        headers: WA_WEB_BOOTSTRAP_HEADERS,
    }, httpTimeout);
    mergeResponseCookies(cookies, pageRes.headers);
    const html = await pageRes.text();
    const lsd = extractLsTokenFromHtml(html);
    if (!lsd) {
        throw new Error(`Could not extract LSD token from ${rootUrl} (HTTP ${pageRes.status})`);
    }
    const rev = extractClientRevisionFromHtml(html);
    const jazoest = computeJazoest(lsd);
    // Step 2: Build WAXWhatsAppWebAuthControllerRouteBuilder URL (/auth/token/?...)
    const query = new URLSearchParams();
    if (accessToken)
        query.set('access_token', String(accessToken));
    if (nonce)
        query.set('nonce', String(nonce));
    query.set('user_id', String(userId));
    query.set('device_id', String(deviceId));
    const form = new URLSearchParams();
    form.set('__user', '0');
    form.set('__a', '1');
    if (rev)
        form.set('__rev', rev);
    form.set('lsd', lsd);
    form.set('jazoest', jazoest);
    const headers = {
        'User-Agent': WA_WEB_USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Origin': rootUrl,
        'Referer': `${rootUrl}/`,
        'X-FB-LSD': lsd,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
    };
    const cookieHeader = serializeCookieJar(cookies);
    if (cookieHeader)
        headers['Cookie'] = cookieHeader;
    const tokenRes = await fetchWithTimeout(fetchFn, `${rootUrl}/auth/token/?${query.toString()}`, { method: 'POST', headers, body: form.toString() }, httpTimeout);
    mergeResponseCookies(cookies, tokenRes.headers);
    const rawText = await tokenRes.text();
    const parsed = parseXControllerJson(rawText);
    const payload = parsed?.payload ?? parsed;
    if (!tokenRes.ok || payload?.status !== 'success') {
        const errDetail = payload?.error || payload?.status || rawText.slice(0, 200);
        throw new Error(`Canonical /auth/token/ exchange failed (HTTP ${tokenRes.status}): ${errDetail}`);
    }
    const state = getSocketState(sock);
    const auth = {
        lsd,
        jazoest,
        rev,
        cookies,
        baseUrl: rootUrl,
        deviceLid: String(sock?.authState?.creds?.me?.lid || sock?.user?.lid || ''),
        userId: String(userId),
        deviceId: Number(deviceId),
        authenticatedAt: Date.now(),
    };
    state.waWebAuth = auth;
    debugLog(`canonical /auth/token/ exchange succeeded (user_id=${userId}, device_id=${deviceId}, ${cookies.size} cookies)`);
    return auth;
}
/**
 * Authenticate a WhatsApp Web GraphQL session (`https://web.whatsapp.com/graphql/`)
 * using live WA Web's real Canonical Auth recovery flows:
 *   1. Fast path: `WAWebMexCachedTokenJob` (`query_id: 27013462064904056`) -> `/auth/token/`
 *   2. Peer path: `COMPANION_CANONICAL_USER_NONCE_FETCH` (primary phone nonce) -> `/auth/token/`
 *   3. Optional fallback: `WAWebCanonicalNoiseAuthClient` (`/auth/noise/challenge/` -> `/auth/noise/token/`)
 */
async function authenticateWhatsAppWebCanonical(sock, options = {}) {
    const state = getSocketState(sock);
    const deviceId = extractCompanionDeviceId(sock);
    const now = Date.now();
    if (!options.forceRefresh &&
        state.waWebAuth &&
        now - state.waWebAuth.authenticatedAt < WA_WEB_AUTH_TTL_MS) {
        return state.waWebAuth;
    }
    if (!options.forceRefresh && state.waWebCanonicalAuthPromise) {
        return state.waWebCanonicalAuthPromise;
    }
    const run = async () => {
        const errors = [];
        if (deviceId !== null) {
            // Path 1: MEX cached canonical token (single IQ, no phone roundtrip)
            if (typeof sock?.query === 'function') {
                try {
                    const { accessToken, fbid } = await fetchCachedCanonicalTokenViaMex(sock);
                    return await exchangeCanonicalAuthToken(sock, {
                        userId: fbid,
                        deviceId,
                        accessToken,
                        fetchImpl: options.fetchImpl,
                        baseUrl: options.baseUrl,
                        timeoutMs: options.timeoutMs,
                    });
                }
                catch (err) {
                    errors.push(`mex-cached-token: ${err?.message || err}`);
                    debugLog(`canonical Path 1 (MEX cached token) failed: ${err?.message || err}`);
                }
            }
            // Path 2: Request fresh canonical nonce from primary phone via peer data op
            if (typeof sock?.sendPeerDataOperationMessage === 'function') {
                try {
                    const { nonce, fbid } = await requestCanonicalNonceFromPrimary(sock, {
                        timeoutMs: Math.min(Number(options.timeoutMs) || CANONICAL_NONCE_TIMEOUT_MS, CANONICAL_NONCE_TIMEOUT_MS),
                    });
                    return await exchangeCanonicalAuthToken(sock, {
                        userId: fbid,
                        deviceId,
                        nonce,
                        fetchImpl: options.fetchImpl,
                        baseUrl: options.baseUrl,
                        timeoutMs: options.timeoutMs,
                    });
                }
                catch (err) {
                    errors.push(`primary-nonce: ${err?.message || err}`);
                    debugLog(`canonical Path 2 (primary phone nonce) failed: ${err?.message || err}`);
                }
            }
        }
        // Path 3: Optional Noise assertion fallback (when enabled or explicitly requested)
        if (options.allowNoiseFallback !== false && extractCompanionNoiseCredentials(sock)) {
            try {
                return await authenticateWhatsAppWebNoise(sock, { ...options, forceRefresh: true });
            }
            catch (err) {
                errors.push(`noise-auth: ${err?.message || err}`);
            }
        }
        throw new Error(`WhatsApp Web canonical auth failed (${errors.join(' | ') || 'no companion credentials'})`);
    };
    state.waWebCanonicalAuthPromise = run().finally(() => {
        state.waWebCanonicalAuthPromise = null;
    });
    return state.waWebCanonicalAuthPromise;
}
function normalizeGraphQlErrors(errors) {
    if (!Array.isArray(errors) || errors.length === 0)
        return null;
    const first = errors[0] || {};
    const code = first.code ?? first.error_code ?? first.extensions?.error_code ?? null;
    const msg = first.message || first.description || JSON.stringify(first);
    const err = new Error(`WhatsApp GraphQL error${code != null ? ` (${code})` : ''}: ${msg}`);
    err.code = code;
    err.errors = errors;
    err.isCapReached = errors.some((e) => Number(e?.code ?? e?.error_code) === META_AI_THREAD_CAP_REACHED_CODE);
    err.isUnauthorized = errors.some((e) => {
        const c = Number(e?.code ?? e?.error_code);
        const m = String(e?.message || '').toLowerCase();
        return c === 401 || c === 1675002 || c === 1675004 || m.includes('unauthorized') || m.includes('not logged in');
    });
    return err;
}
async function executeMetaAiThreadGraphQLOverWeb(sock, { docId, variables = {}, friendlyName, fetchImpl, baseUrl, timeoutMs }) {
    const fetchFn = fetchImpl || globalThis.fetch;
    if (typeof fetchFn !== 'function') {
        throw new Error('Global fetch API is unavailable');
    }
    const state = getSocketState(sock);
    const attempt = async (forceRefresh) => {
        const auth = await authenticateWhatsAppWebCanonical(sock, { forceRefresh, fetchImpl: fetchFn, baseUrl, timeoutMs });
        const form = new URLSearchParams();
        form.set('__user', '0');
        form.set('__a', '1');
        if (auth.rev)
            form.set('__rev', auth.rev);
        form.set('lsd', auth.lsd);
        form.set('jazoest', auth.jazoest);
        form.set('locale', 'en_US');
        form.set('doc_id', String(docId));
        form.set('variables', JSON.stringify(variables));
        if (friendlyName)
            form.set('fb_api_req_friendly_name', friendlyName);
        const headers = {
            'User-Agent': WA_WEB_USER_AGENT,
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': '*/*',
            'Accept-Language': 'en-US,en;q=0.9',
            'Origin': auth.baseUrl,
            'Referer': `${auth.baseUrl}/`,
            'X-FB-LSD': auth.lsd,
            'Sec-Fetch-Dest': 'empty',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
        };
        const cookieHeader = serializeCookieJar(auth.cookies);
        if (cookieHeader)
            headers['Cookie'] = cookieHeader;
        const res = await fetchWithTimeout(fetchFn, `${auth.baseUrl}/graphql/`, { method: 'POST', headers, body: form.toString() }, Number(timeoutMs) > 0 ? Number(timeoutMs) : WA_WEB_HTTP_TIMEOUT_MS);
        mergeResponseCookies(auth.cookies, res.headers);
        const rawText = await res.text();
        const parsed = parseXControllerJson(rawText);
        const payload = Array.isArray(parsed)
            ? (parsed.find((item) => item?.data || item?.payload?.data) || parsed[0])
            : (parsed?.payload ?? parsed);
        if (!res.ok) {
            const gqlErr = payload?.error ? normalizeGraphQlErrors([payload.error]) : null;
            if (gqlErr) {
                gqlErr.httpStatus = res.status;
                if (res.status === 401 || res.status === 403)
                    gqlErr.isUnauthorized = true;
                throw gqlErr;
            }
            const err = new Error(`WhatsApp Web GraphQL HTTP ${res.status}`);
            err.httpStatus = res.status;
            err.isUnauthorized = res.status === 401 || res.status === 403;
            throw err;
        }
        if (!payload || typeof payload !== 'object') {
            throw new Error(`WhatsApp Web GraphQL returned unparsable payload: ${rawText.slice(0, 200)}`);
        }
        if (Array.isArray(payload.errors) && payload.errors.length > 0 && !payload.data) {
            throw normalizeGraphQlErrors(payload.errors);
        }
        return payload;
    };
    try {
        return await attempt(false);
    }
    catch (err) {
        if (err?.isUnauthorized) {
            state.waWebAuth = null;
            debugLog('WhatsApp Web GraphQL unauthorized, refreshing Noise auth session and retrying once');
            return await attempt(true);
        }
        throw err;
    }
}
async function executeMetaAiThreadGraphQLOverMex(sock, { docId, variables = {} }) {
    if (typeof sock?.query !== 'function') {
        throw new Error('Socket lacks query() for w:mex GraphQL');
    }
    const iqId = typeof sock.generateMessageTag === 'function'
        ? sock.generateMessageTag()
        : `metaai-mex-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const res = await sock.query({
        tag: 'iq',
        attrs: {
            id: iqId,
            type: 'get',
            to: 's.whatsapp.net',
            xmlns: 'w:mex',
        },
        content: [
            {
                tag: 'query',
                attrs: { query_id: String(docId) },
                content: Buffer.from(JSON.stringify({ variables }), 'utf8'),
            },
        ],
    });
    const resultNode = getChildNode(res, 'result');
    if (!resultNode?.content) {
        throw new Error('w:mex IQ returned no <result> node');
    }
    const rawBuf = Buffer.isBuffer(resultNode.content) || resultNode.content instanceof Uint8Array
        ? Buffer.from(resultNode.content)
        : Buffer.from(String(resultNode.content), 'utf8');
    const rawText = rawBuf.toString('utf8');
    const start = rawText.indexOf('{');
    const end = rawText.lastIndexOf('}');
    const jsonText = start >= 0 && end > start ? rawText.slice(start, end + 1) : rawText;
    let parsed;
    try {
        parsed = JSON.parse(jsonText);
    }
    catch (err) {
        throw new Error(`w:mex non-JSON result (${rawBuf.length}B, hex=${rawBuf.subarray(0, 24).toString('hex')}): ${err?.message || err}`);
    }
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0 && !parsed?.data) {
        throw normalizeGraphQlErrors(parsed.errors);
    }
    return parsed;
}
/**
 * Execute a META_AI_THREAD WASS GraphQL operation.
 * Default transport `'auto'` uses WhatsApp Web's Noise-authenticated `/graphql/`
 * controller (`WAWebRegisterMetaAiThreadGQLAction` / `environmentType: "whatsapp_web"`)
 * and falls back to XMPP `w:mex` IQ if HTTP fails.
 */
async function executeMetaAiThreadGraphQL(sock, { docId, variables = {}, friendlyName, transport = 'auto', fetchImpl, baseUrl, timeoutMs }) {
    if (transport === 'web') {
        return executeMetaAiThreadGraphQLOverWeb(sock, { docId, variables, friendlyName, fetchImpl, baseUrl, timeoutMs });
    }
    if (transport === 'mex') {
        return executeMetaAiThreadGraphQLOverMex(sock, { docId, variables });
    }
    // 'auto': prefer WA Web HTTP controller when companion auth credentials exist, with w:mex fallback
    let webErr = null;
    if (extractCompanionDeviceId(sock) !== null || extractCompanionNoiseCredentials(sock)) {
        try {
            return await executeMetaAiThreadGraphQLOverWeb(sock, { docId, variables, friendlyName, fetchImpl, baseUrl, timeoutMs });
        }
        catch (err) {
            webErr = err;
            // Preserve domain-level GraphQL errors like cap-reached (5171001) immediately
            if (err?.isCapReached)
                throw err;
            debugLog(`META_AI_THREAD web GraphQL (${friendlyName || docId}) failed, trying w:mex fallback: ${err?.message || err}`);
        }
    }
    try {
        return await executeMetaAiThreadGraphQLOverMex(sock, { docId, variables });
    }
    catch (mexErr) {
        if (webErr) {
            const combined = new Error(`META_AI_THREAD GraphQL failed [web: ${webErr.message}] [mex: ${mexErr.message}]`);
            combined.webError = webErr;
            combined.mexError = mexErr;
            throw combined;
        }
        throw mexErr;
    }
}
function normalizeMetaAiThreadProfile(raw) {
    if (!raw || !raw.bot_fbid)
        return null;
    const botFbid = String(raw.bot_fbid).trim();
    if (!botFbid)
        return null;
    return {
        botFbid,
        jid: `${botFbid}@bot`,
        name: typeof raw.name === 'string' ? raw.name : '',
        isDeprecated: Boolean(raw.is_deprecated),
        generatedEmoji: raw.generated_emoji ?? null,
        profilePicThumbUrl: raw.profile_pic_thumb_url ?? null,
        profilePicFullUrl: raw.profile_pic_full_url ?? null,
        profilePicState: raw.profile_pic_state ?? null,
        hcaEntrypointId: raw.hca_entrypoint_id ?? null,
    };
}
/**
 * List existing dedicated Meta AI threads (`META_AI_THREAD` WASS profiles) for this account.
 */
async function listMetaAiThreads(sock, options = {}) {
    const payload = await executeMetaAiThreadGraphQL(sock, {
        docId: META_AI_THREAD_LIST_DOC_ID,
        variables: {},
        friendlyName: 'WAWebFetchMetaAiThreadServerListGQLQuery',
        ...options,
    });
    const list = payload?.data?.wass_account_list_profiles;
    if (!Array.isArray(list))
        return [];
    return list.map(normalizeMetaAiThreadProfile).filter(Boolean);
}
/**
 * Register a brand-new dedicated Meta AI thread (`{bot_fbid}@bot`) via
 * `WAWebRegisterMetaAiThreadGQLMutation` (`wass_account_register`).
 */
async function createMetaAiThread(sock, options = {}) {
    const name = String(options.name || META_AI_DEFAULT_THREAD_NAME).trim() || META_AI_DEFAULT_THREAD_NAME;
    const payload = await executeMetaAiThreadGraphQL(sock, {
        docId: META_AI_THREAD_REGISTER_DOC_ID,
        variables: {
            input: {
                product: 'META_AI_THREAD',
                reg_profile: {
                    name,
                    profile_pic: options.profilePic ?? null,
                },
            },
        },
        friendlyName: 'WAWebRegisterMetaAiThreadGQLMutation',
        ...options,
    });
    const reg = payload?.data?.wass_account_register;
    if (!reg?.bot_fbid) {
        if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
            throw normalizeGraphQlErrors(payload.errors);
        }
        throw new Error(`wass_account_register returned no bot_fbid: ${JSON.stringify(payload).slice(0, 200)}`);
    }
    const profile = {
        botFbid: String(reg.bot_fbid),
        jid: `${reg.bot_fbid}@bot`,
        name,
        isDeprecated: false,
        generatedEmoji: null,
        profilePicThumbUrl: null,
        profilePicFullUrl: null,
        profilePicState: null,
        hcaEntrypointId: reg.hca_entrypoint_id ?? null,
    };
    const state = getSocketState(sock);
    state.isolatedThreads.set(name.toLowerCase(), profile);
    debugLog(`created dedicated META_AI_THREAD "${name}" -> ${profile.jid}`);
    return profile;
}
/**
 * Delete a dedicated Meta AI thread (`META_AI_THREAD`) via `WAWebDeleteMetaAiThreadGQLMutation`.
 */
async function deleteMetaAiThread(sock, botFbidOrJid, options = {}) {
    const botFbid = extractBotFbid(botFbidOrJid);
    if (!botFbid)
        throw new Error('Invalid botFbid or @bot JID');
    const payload = await executeMetaAiThreadGraphQL(sock, {
        docId: META_AI_THREAD_DELETE_DOC_ID,
        variables: { bot_fbid: botFbid },
        friendlyName: 'WAWebDeleteMetaAiThreadGQLMutation',
        ...options,
    });
    const ok = Boolean(payload?.data?.wass_delete_account);
    if (ok) {
        const state = getSocketState(sock);
        for (const [k, v] of state.isolatedThreads) {
            if (v.botFbid === botFbid)
                state.isolatedThreads.delete(k);
        }
    }
    return ok;
}
/**
 * Resolve (or create and cache) a dedicated `META_AI_THREAD` (`{bot_fbid}@bot`) for this
 * socket so prompts & replies stay completely isolated from the user's main
 * `867051314767696@bot` Meta AI chat.
 */
async function getOrCreateMetaAiThread(sock, options = {}) {
    const name = String(options.name || META_AI_DEFAULT_THREAD_NAME).trim() || META_AI_DEFAULT_THREAD_NAME;
    const cacheKey = name.toLowerCase();
    const state = getSocketState(sock);
    if (!options.forceRefresh && state.isolatedThreads.has(cacheKey)) {
        return state.isolatedThreads.get(cacheKey);
    }
    let existingThreads = [];
    try {
        existingThreads = await listMetaAiThreads(sock, options);
    }
    catch (err) {
        debugLog(`listMetaAiThreads failed before create: ${err?.message || err}`);
    }
    const activeThreads = existingThreads.filter((t) => !t.isDeprecated);
    const exactMatch = activeThreads.find((t) => String(t.name || '').trim().toLowerCase() === cacheKey);
    if (exactMatch) {
        state.isolatedThreads.set(cacheKey, exactMatch);
        debugLog(`reusing existing META_AI_THREAD "${exactMatch.name}" -> ${exactMatch.jid}`);
        return exactMatch;
    }
    if (options.reuseAnyExisting && activeThreads.length > 0) {
        state.isolatedThreads.set(cacheKey, activeThreads[0]);
        return activeThreads[0];
    }
    try {
        return await createMetaAiThread(sock, { ...options, name });
    }
    catch (err) {
        // Error 5171001 = account reached META_AI_THREAD cap; reuse an existing active thread if one exists!
        if (err?.isCapReached && activeThreads.length > 0) {
            debugLog(`META_AI_THREAD cap reached (5171001); reusing active thread ${activeThreads[0].jid}`);
            state.isolatedThreads.set(cacheKey, activeThreads[0]);
            return activeThreads[0];
        }
        throw err;
    }
}
/**
 * Option 1 helper: delete the outgoing prompt and/or Meta AI's reply for the current
 * account via WhatsApp's native `deleteMessageForMe` app-state sync (`sock.chatModify`).
 */
async function deleteMetaAiExchangeForMe(sock, { targetJid, promptMsgId, promptTimestamp, replyMsgId, replyTimestamp, deleteMedia = true, }) {
    const summary = {
        promptDeleted: false,
        replyDeleted: false,
        errors: [],
    };
    if (typeof sock?.chatModify !== 'function' || !targetJid) {
        summary.errors.push('Socket lacks chatModify() or targetJid is missing');
        return summary;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (replyMsgId) {
        try {
            await sock.chatModify({
                deleteForMe: {
                    deleteMedia: Boolean(deleteMedia),
                    key: { id: replyMsgId, remoteJid: targetJid, fromMe: false },
                    timestamp: Number(replyTimestamp) > 0 ? Number(replyTimestamp) : nowSec,
                },
            }, targetJid);
            summary.replyDeleted = true;
        }
        catch (err) {
            summary.errors.push(`reply: ${err?.message || err}`);
        }
    }
    if (promptMsgId) {
        try {
            await sock.chatModify({
                deleteForMe: {
                    deleteMedia: Boolean(deleteMedia),
                    key: { id: promptMsgId, remoteJid: targetJid, fromMe: true },
                    timestamp: Number(promptTimestamp) > 0 ? Number(promptTimestamp) : nowSec,
                },
            }, targetJid);
            summary.promptDeleted = true;
        }
        catch (err) {
            summary.errors.push(`prompt: ${err?.message || err}`);
        }
    }
    return summary;
}
/**
 * Web-Only mode for isolated Canonical META_AI_THREAD chats (`{bot_fbid}@bot`):
 * mutes notifications forever on WhatsApp and sends a native `deleteChatAction`
 * app-state sync so the chat row is removed from Main WhatsApp while June Web
 * keeps full history in SQLite and Meta's server keeps full AI memory.
 * Never touches Main Meta AI (`867051314767696@bot`).
 */
async function hideCanonicalThreadOnWhatsApp(sock, { targetJid, promptMsgId, promptTimestamp, replyMsgId, replyTimestamp, muteOnly = false, deleteMedia = true, } = {}) {
    const summary = {
        skipped: false,
        muted: false,
        chatDeleted: false,
        fallbackDeleted: null,
        errors: [],
    };
    const canonJid = normalizeBotThreadJid(targetJid);
    if (!canonJid || !canonJid.endsWith('@bot') || canonJid === META_AI_FBID_JID) {
        summary.skipped = true;
        return summary;
    }
    if (typeof sock?.chatModify !== 'function') {
        summary.errors.push('Socket lacks chatModify()');
        return summary;
    }
    const state = getSocketState(sock);
    if (!state.mutedWebOnlyThreads)
        state.mutedWebOnlyThreads = new Set();
    if (!state.mutedWebOnlyThreads.has(canonJid)) {
        try {
            const muteEndMs = Date.now() + 10 * 365 * 24 * 60 * 60 * 1000;
            await sock.chatModify({ mute: muteEndMs }, canonJid);
            state.mutedWebOnlyThreads.add(canonJid);
            summary.muted = true;
        }
        catch (err) {
            summary.errors.push(`mute: ${err?.message || err}`);
        }
    }
    else {
        summary.muted = true;
    }
    if (muteOnly) {
        return summary;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const toSec = (v, fallback) => {
        const n = Number(v) || 0;
        if (n <= 0)
            return fallback;
        return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    };
    const promptTs = toSec(promptTimestamp, nowSec);
    const replyTs = toSec(replyTimestamp, Math.max(promptTs, nowSec));
    const lastMessages = [];
    if (promptMsgId) {
        lastMessages.push({
            key: { id: String(promptMsgId), remoteJid: canonJid, fromMe: true },
            messageTimestamp: promptTs,
        });
    }
    if (replyMsgId) {
        lastMessages.push({
            key: { id: String(replyMsgId), remoteJid: canonJid, fromMe: false },
            messageTimestamp: Math.max(replyTs, promptTs),
        });
    }
    lastMessages.sort((a, b) => a.messageTimestamp - b.messageTimestamp);
    if (lastMessages.length > 0) {
        try {
            await sock.chatModify({ delete: true, lastMessages }, canonJid);
            summary.chatDeleted = true;
        }
        catch (err) {
            summary.errors.push(`deleteChat: ${err?.message || err}`);
            try {
                summary.fallbackDeleted = await deleteMetaAiExchangeForMe(sock, {
                    targetJid: canonJid,
                    promptMsgId,
                    promptTimestamp: promptTs,
                    replyMsgId,
                    replyTimestamp: replyTs,
                    deleteMedia,
                });
            }
            catch (err2) {
                summary.errors.push(`deleteForMe: ${err2?.message || err2}`);
            }
        }
    }
    return summary;
}
async function sendViaBotFbid(sock, state, { botJid = META_AI_FBID_JID, msgId, messageProto, thinkHard, useSharedBundle, includeOwnFanout = true, baileys }) {
    const b = baileys || getBaileys();
    const repo = sock.signalRepository;
    if (!repo || typeof sock.query !== 'function' || typeof sock.sendNode !== 'function') {
        throw new Error('Socket lacks signalRepository/query/sendNode');
    }
    const targetBotJid = normalizeBotThreadJid(botJid) || META_AI_FBID_JID;
    const isImage = Boolean(messageProto?.imageMessage);
    const extraEncAttrs = isImage ? { mediatype: 'image' } : {};
    let encResult;
    if (useSharedBundle) {
        // WAWebSharedPrekeyBundle: fetch/cache 1@bot bundle, create one-shot session (preKey=undefined)
        // Works for BOTH main 867051314767696@bot AND dedicated META_AI_THREAD {bot_fbid}@bot JIDs!
        let cached = state.sharedPrekey;
        if (!cached || Date.now() - cached.fetchedAt > SHARED_PREKEY_TTL_MS) {
            const bundle = await fetchPrekeyBundle(sock, SHARED_PREKEY_BUNDLE_JID, b);
            if (!bundle)
                throw new Error('Server returned no shared prekey bundle for 1@bot');
            cached = { bundle, fetchedAt: Date.now() };
            state.sharedPrekey = cached;
        }
        const oneShotSession = {
            registrationId: cached.bundle.registrationId,
            identityKey: cached.bundle.identityKey,
            signedPreKey: cached.bundle.signedPreKey,
            preKey: undefined, // WAWebSharedPrekeyBundle explicitly sets oneTimeKey: null
        };
        // Clear any stale session before injecting one-shot shared prekey bundle
        try {
            await repo.deleteSession?.([targetBotJid]);
        }
        catch (_) { }
        await repo.injectE2ESession({ jid: targetBotJid, session: oneShotSession });
        try {
            const encoded = b.encodeWAMessage(messageProto);
            encResult = await repo.encryptMessage({ jid: targetBotJid, data: encoded });
        }
        finally {
            // Remove one-shot session so next send starts clean with the shared bundle
            try {
                await repo.deleteSession?.([targetBotJid]);
            }
            catch (_) { }
        }
    }
    else {
        // Direct prekey session for targetBotJid
        const valid = await repo.validateSession(targetBotJid);
        if (!valid?.exists) {
            const bundle = await fetchPrekeyBundle(sock, targetBotJid, b);
            if (!bundle)
                throw new Error(`Server returned no prekey bundle for ${targetBotJid}`);
            await repo.injectE2ESession({ jid: targetBotJid, session: bundle });
        }
        const encoded = b.encodeWAMessage(messageProto);
        encResult = await repo.encryptMessage({ jid: targetBotJid, data: encoded });
    }
    // Optional own-device fan-out: sends deviceSentMessage (with messageSecret) to our own
    // primary phone & other companion devices so Meta AI's msmsg replies decrypt there too.
    // NOTE: Live WA Web (WAWebSendMsgCreateFanoutStanza) NEVER sets `phash` on `<message>`.
    const ownFanout = includeOwnFanout
        ? await buildOwnDeviceFanoutNodes(sock, {
            botJid: targetBotJid,
            messageProto,
            extraEncAttrs,
            baileys: b,
        }).catch(() => ({ nodes: [], jids: [], shouldIncludeDeviceIdentity: false }))
        : { nodes: [], jids: [], shouldIncludeDeviceIdentity: false };
    const participantNodes = [
        ...ownFanout.nodes,
        {
            tag: 'to',
            attrs: { jid: targetBotJid },
            content: [
                {
                    tag: 'enc',
                    attrs: { v: '2', type: encResult.type, ...extraEncAttrs },
                    content: encResult.ciphertext,
                },
            ],
        },
    ];
    const content = [
        {
            tag: 'participants',
            attrs: {},
            content: participantNodes,
        },
    ];
    const account = sock.authState?.creds?.account;
    const needDeviceIdentity = encResult.type === 'pkmsg' || ownFanout.shouldIncludeDeviceIdentity;
    if (needDeviceIdentity && account && typeof b.encodeSignedDeviceIdentity === 'function') {
        content.push({
            tag: 'device-identity',
            attrs: {},
            content: b.encodeSignedDeviceIdentity(account, true),
        });
    }
    const botNode = buildBotStanzaNode(thinkHard, targetBotJid);
    if (botNode)
        content.push(botNode);
    const stanza = {
        tag: 'message',
        attrs: {
            id: msgId,
            to: targetBotJid,
            type: isImage ? 'media' : 'text',
        },
        content,
    };
    if (state.sentBotPrompts) {
        state.sentBotPrompts.set(msgId, {
            botJid: targetBotJid,
            messageProto,
            extraEncAttrs,
            isImage,
            ts: Date.now(),
        });
        while (state.sentBotPrompts.size > 100) {
            const oldestKey = state.sentBotPrompts.keys().next().value;
            if (oldestKey === undefined) break;
            state.sentBotPrompts.delete(oldestKey);
        }
    }
    preStorePromptSecret(sock, targetBotJid, msgId, messageProto, b);
    const ackPromise = waitForMessageAck(sock, msgId);
    await sock.sendNode(stanza);
    const ack = await ackPromise;
    if (!ack.ok) {
        throw new Error(`Meta AI server rejected @bot stanza to ${targetBotJid} (ack error ${ack.error}, ownDevices=${ownFanout.jids.length})`);
    }
    return { targetJid: targetBotJid, ack, ownDevices: ownFanout.jids.length };
}
async function sendViaPnRelay(sock, { msgId, messageProto, thinkHard, baileys }) {
    const b = baileys || getBaileys();
    if (typeof sock.relayMessage !== 'function') {
        throw new Error('Socket lacks relayMessage');
    }
    preStorePromptSecret(sock, META_AI_PN_JID, msgId, messageProto, b);
    const ackPromise = waitForMessageAck(sock, msgId);
    await sock.relayMessage(META_AI_PN_JID, messageProto, {
        messageId: msgId,
        additionalNodes: [buildBotStanzaNode(thinkHard, META_AI_PN_JID)],
    });
    const ack = await ackPromise;
    if (!ack.ok) {
        throw new Error(`Meta AI server rejected PN stanza (ack error ${ack.error})`);
    }
    return { targetJid: META_AI_PN_JID, ack };
}
async function sendViaLidRelay(sock, { msgId, messageProto, baileys }) {
    const b = baileys || getBaileys();
    if (typeof sock.relayMessage !== 'function') {
        throw new Error('Socket lacks relayMessage');
    }
    preStorePromptSecret(sock, META_AI_LID_JID, msgId, messageProto, b);
    const ackPromise = waitForMessageAck(sock, msgId);
    await sock.relayMessage(META_AI_LID_JID, messageProto, {
        messageId: msgId,
    });
    const ack = await ackPromise;
    if (!ack.ok) {
        throw new Error(`Meta AI server rejected LID stanza (ack error ${ack.error})`);
    }
    return { targetJid: META_AI_LID_JID, ack };
}
/**
 * Probe WhatsApp's 4 built-in hidden Meta AI JIDs (`WAWebBotUtils.isHiddenBotWid`):
 *   1. `2942131436135992@bot` (META_BOT_SIDECHAT_FBID_WID)
 *   2. `867051314767696555@bot` (META_BOT_SIDECHAT_LEGACY_FBID_WID)
 *   3. `1273596044787272@bot` (META_BOT_TEE_FBID_WID)
 *   4. `103242709127222@lid` (META_BOT_LID_WID)
 *
 * Uses `includeOwnFanout: false` so nothing fans out to the primary phone.
 * Logs per-JID results and returns immediately on the first hidden JID that replies.
 */
async function probeHiddenMetaAiJids(sock, prompt, options = {}) {
    const baileys = options.baileys || getBaileys();
    const cleanPrompt = String(prompt || 'hi').trim();
    const thinkHard = Boolean(options.thinkHard);
    const uploadedImageMessage = options.uploadedImageMessage || null;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const perAttemptTimeoutMs = Number(options.perAttemptTimeoutMs) > 0
        ? Number(options.perAttemptTimeoutMs)
        : HIDDEN_PROBE_REPLY_TIMEOUT_MS;
    const candidates = Array.isArray(options.jids) && options.jids.length
        ? options.jids
        : [...HIDDEN_META_AI_JIDS];
    attachMetaAiHook(sock);
    const state = getSocketState(sock);
    const log = (...args) => {
        if (!options.quiet)
            console.log('[MetaAI][hidden-probe]', ...args);
    };
    const meId = sock.user?.id || sock.authState?.creds?.me?.id || '';
    const generateId = () => typeof baileys.generateMessageIDV2 === 'function'
        ? baileys.generateMessageIDV2(meId)
        : `3EB0${crypto.randomBytes(9).toString('hex').toUpperCase()}`;
    const results = [];
    log(`starting probe across ${candidates.length} hidden Meta AI JIDs (timeout=${perAttemptTimeoutMs}ms/accepted-send)`);
    for (const jid of candidates) {
        const routes = jid.endsWith('@lid')
            ? ['direct-lid', 'lid-relay']
            : ['direct-bot', 'shared-bot-direct'];
        for (const route of routes) {
            const msgId = generateId();
            const messageSecret = crypto.randomBytes(MESSAGE_SECRET_LENGTH);
            const messageProto = buildPromptProto(cleanPrompt, messageSecret, thinkHard, uploadedImageMessage);
            let resolveReply;
            let rejectReply;
            const replyPromise = new Promise((res, rej) => {
                resolveReply = res;
                rejectReply = rej;
            });
            replyPromise.catch(() => { });
            const req = {
                msgId,
                messageSecret,
                targetJid: jid,
                onProgress,
                latestText: '',
                latestImageMessage: null,
                latestImageFullMsg: null,
                latestImageUrls: [],
                latestSources: [],
                firstReplyStanzaId: null,
                promptTimestamp: Math.floor(Date.now() / 1000),
                replyTimestamp: null,
                settled: false,
                settleTimer: null,
                hardTimer: null,
                startHardTimer() {
                    if (this.settled)
                        return;
                    if (this.hardTimer)
                        clearTimeout(this.hardTimer);
                    this.hardTimer = setTimeout(() => {
                        if (this.latestText || this.latestImageMessage || this.latestImageUrls.length) {
                            this.finish();
                        }
                        else {
                            this.fail(new Error(`no reply within ${perAttemptTimeoutMs}ms`));
                        }
                    }, perAttemptTimeoutMs);
                },
                armSettle(ms) {
                    if (this.settled)
                        return;
                    if (this.settleTimer)
                        clearTimeout(this.settleTimer);
                    this.settleTimer = setTimeout(() => this.finish(), ms);
                },
                cleanup() {
                    if (this.settleTimer)
                        clearTimeout(this.settleTimer);
                    if (this.hardTimer)
                        clearTimeout(this.hardTimer);
                    state.pendingRequests.delete(this.msgId);
                },
                finish() {
                    if (this.settled)
                        return;
                    this.settled = true;
                    this.cleanup();
                    resolveReply({
                        text: this.latestText,
                        imageMessage: this.latestImageMessage,
                        imageFullMsg: this.latestImageFullMsg,
                        imageUrls: this.latestImageUrls,
                        sources: this.latestSources,
                        targetJid: this.targetJid,
                        promptMsgId: this.msgId,
                        replyMsgId: this.firstReplyStanzaId,
                        promptTimestamp: this.promptTimestamp,
                        replyTimestamp: this.replyTimestamp,
                    });
                },
                fail(err) {
                    if (this.settled)
                        return;
                    this.settled = true;
                    this.cleanup();
                    rejectReply(err);
                },
            };
            state.pendingRequests.set(msgId, req);
            const startedAt = Date.now();
            try {
                let sendRes;
                if (route === 'direct-bot' || route === 'direct-lid') {
                    sendRes = await sendViaBotFbid(sock, state, {
                        botJid: jid,
                        msgId,
                        messageProto,
                        thinkHard,
                        useSharedBundle: false,
                        includeOwnFanout: false,
                        baileys,
                    });
                }
                else if (route === 'shared-bot-direct') {
                    sendRes = await sendViaBotFbid(sock, state, {
                        botJid: jid,
                        msgId,
                        messageProto,
                        thinkHard,
                        useSharedBundle: true,
                        includeOwnFanout: false,
                        baileys,
                    });
                }
                else {
                    sendRes = await sendViaLidRelay(sock, { msgId, messageProto, baileys });
                }
                if (sendRes?.ack?.serverTimestamp) {
                    req.promptTimestamp = sendRes.ack.serverTimestamp;
                }
                log(`SENT ok jid=${jid} route=${route} id=${msgId} (${Date.now() - startedAt}ms) — waiting for reply...`);
                req.startHardTimer();
                const reply = await replyPromise;
                const entry = { jid, route, status: 'replied', elapsedMs: Date.now() - startedAt, textLen: (reply.text || '').length };
                results.push(entry);
                state.workingHiddenBotJid = { jid, route };
                log(`SUCCESS jid=${jid} route=${route} textLen=${entry.textLen} (${entry.elapsedMs}ms)`);
                return { matched: entry, reply, results };
            }
            catch (err) {
                req.settled = true;
                req.cleanup();
                const reason = err?.message || String(err);
                const entry = { jid, route, status: 'failed', elapsedMs: Date.now() - startedAt, reason };
                results.push(entry);
                log(`FAILED jid=${jid} route=${route} (${entry.elapsedMs}ms): ${reason}`);
            }
        }
    }
    log(`summary: none of the ${candidates.length} hidden JIDs replied (${results.map((r) => `${r.jid}[${r.route}]=${r.reason}`).join(' ; ')})`);
    return { matched: null, reply: null, results };
}
// ── Public API: askMetaAi ──────────────────────────────────────────────────
/**
 * Send a prompt (text or image + caption) directly to Meta AI via WhatsApp Web's
 * native protocol and wait for its decrypted response (text, richResponse, code,
 * tables, and/or generated images).
 *
 * Option 2 (`useIsolatedThread`, enabled by default when companion Noise auth
 * credentials are available) creates/reuses a dedicated `META_AI_THREAD`
 * (`{bot_fbid}@bot`) so prompts & replies never pollute the user's main
 * `867051314767696@bot` Meta AI chat. Set `useIsolatedThread: false` (or
 * `META_AI_ISOLATED_THREAD=0`) to talk to the main Meta AI chat, or pass
 * `targetBotJid` to target a specific `{bot_fbid}@bot` thread directly.
 */
async function askMetaAi(sock, prompt, options = {}) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt)
        throw new Error('Prompt cannot be empty.');
    if (!sock)
        throw new Error('WhatsApp socket is not connected.');
    const baileys = options.baileys || getBaileys();
    const thinkHard = Boolean(options.thinkHard);
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : (thinkHard ? 90000 : 50000);
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const includeOwnFanout = options.includeOwnFanout !== false;
    const fallbackToMain = options.fallbackToMainOnThreadError !== false;
    attachMetaAiHook(sock);
    const state = getSocketState(sock);
    // If the caller attached an image buffer, upload it once via WhatsApp media CDN
    let uploadedImageMessage = null;
    if (Buffer.isBuffer(options.imageBuffer) &&
        options.imageBuffer.length > 0 &&
        typeof baileys.prepareWAMessageMedia === 'function' &&
        typeof sock.waUploadToServer === 'function') {
        try {
            const prepared = await baileys.prepareWAMessageMedia({ image: options.imageBuffer, caption: cleanPrompt }, { upload: sock.waUploadToServer });
            if (prepared?.imageMessage) {
                uploadedImageMessage = prepared.imageMessage;
            }
        }
        catch (err) {
            debugLog(`input image upload failed, falling back to text-only prompt: ${err?.message || err}`);
        }
    }
    // Resolve target bot JID: explicit targetBotJid -> hidden bot JID probe -> dedicated META_AI_THREAD -> main META_AI_FBID_JID
    const explicitTargetJid = normalizeBotThreadJid(options.targetBotJid || process.env.META_AI_TARGET_JID || '');
    const envIsolated = process.env.META_AI_ISOLATED_THREAD;
    const envTryHidden = process.env.META_AI_TRY_HIDDEN;
    const hasLiveCompanionCreds = Boolean(extractCompanionNoiseCredentials(sock) ||
        (extractCompanionDeviceId(sock) !== null && typeof sock?.sendPeerDataOperationMessage === 'function'));
    const wantsHiddenProbe = !explicitTargetJid && (options.tryHiddenBotJids === true ||
        (options.tryHiddenBotJids === undefined &&
            envTryHidden !== '0' &&
            envTryHidden !== 'false' &&
            !options.fetchImpl &&
            hasLiveCompanionCreds &&
            typeof sock?.sendPeerDataOperationMessage === 'function'));
    let hiddenProbeResults = null;
    let activeBotJid = explicitTargetJid || META_AI_FBID_JID;
    let hiddenBotUsed = Boolean(explicitTargetJid && isHiddenMetaAiJid(explicitTargetJid));
    if (wantsHiddenProbe) {
        if (state.workingHiddenBotJid?.jid) {
            activeBotJid = state.workingHiddenBotJid.jid;
            hiddenBotUsed = true;
        }
        else if (!state.hiddenProbeDone) {
            const probe = await probeHiddenMetaAiJids(sock, cleanPrompt, {
                thinkHard,
                uploadedImageMessage,
                onProgress,
                perAttemptTimeoutMs: options.hiddenProbeTimeoutMs || HIDDEN_PROBE_REPLY_TIMEOUT_MS,
                baileys,
            });
            hiddenProbeResults = probe.results;
            state.hiddenProbeDone = true;
            state.hiddenProbeSummary = probe.results;
            if (probe.matched && probe.reply) {
                const res = probe.reply;
                res.route = probe.matched.route;
                res.hiddenBotUsed = true;
                res.hiddenProbeResults = probe.results;
                res.isolatedThreadUsed = false;
                res.threadName = null;
                res.threadError = null;
                res.autoDeleted = null;
                return res;
            }
        }
    }
    const explicitUseIsolated = typeof options.useIsolatedThread === 'boolean';
    const wantsIsolatedThread = (explicitTargetJid || hiddenBotUsed)
        ? false
        : (explicitUseIsolated
            ? Boolean(options.useIsolatedThread)
            : (envIsolated !== '0' && envIsolated !== 'false' && hasLiveCompanionCreds));
    let isolatedThreadUsed = Boolean(explicitTargetJid && explicitTargetJid !== META_AI_FBID_JID && !hiddenBotUsed);
    let resolvedThreadName = options.threadName ? String(options.threadName).trim() : null;
    let threadError = null;
    const threadCooldownActive = !explicitUseIsolated && state.isolatedThreadCooldownUntil && Date.now() < state.isolatedThreadCooldownUntil;
    if (wantsIsolatedThread && !threadCooldownActive) {
        try {
            const thread = await getOrCreateMetaAiThread(sock, {
                name: options.threadName || META_AI_DEFAULT_THREAD_NAME,
                transport: options.threadTransport || 'auto',
                fetchImpl: options.fetchImpl,
            });
            if (thread?.jid) {
                activeBotJid = thread.jid;
                isolatedThreadUsed = thread.jid !== META_AI_FBID_JID;
                resolvedThreadName = thread.name || resolvedThreadName || META_AI_DEFAULT_THREAD_NAME;
                state.isolatedThreadCooldownUntil = 0;
            }
        }
        catch (err) {
            threadError = err?.message || String(err);
            debugLog(`isolated META_AI_THREAD resolution failed: ${threadError}`);
            if (!fallbackToMain) {
                throw err;
            }
            if (!explicitUseIsolated) {
                state.isolatedThreadCooldownUntil = Date.now() + 5 * 60 * 1000;
            }
            activeBotJid = META_AI_FBID_JID;
            isolatedThreadUsed = false;
        }
    }
    else if (wantsIsolatedThread && threadCooldownActive) {
        threadError = 'Skipped isolated META_AI_THREAD during cooldown after prior failure';
    }
    const meId = sock.user?.id || sock.authState?.creds?.me?.id || '';
    const generateId = () => typeof baileys.generateMessageIDV2 === 'function'
        ? baileys.generateMessageIDV2(meId)
        : `3EB0${crypto.randomBytes(9).toString('hex').toUpperCase()}`;
    const createPending = (msgId, messageSecret, targetJid) => {
        let resolvePromise;
        let rejectPromise;
        const promise = new Promise((res, rej) => {
            resolvePromise = res;
            rejectPromise = rej;
        });
        const req = {
            msgId,
            messageSecret,
            targetJid,
            onProgress,
            latestText: '',
            latestImageMessage: null,
            latestImageFullMsg: null,
            latestImageUrls: [],
            latestSources: [],
            firstReplyStanzaId: null,
            promptTimestamp: Math.floor(Date.now() / 1000),
            replyTimestamp: null,
            settled: false,
            settleTimer: null,
            hardTimer: null,
            startHardTimer() {
                if (this.settled)
                    return;
                if (this.hardTimer)
                    clearTimeout(this.hardTimer);
                this.hardTimer = setTimeout(() => {
                    if (this.latestText || this.latestImageMessage || this.latestImageUrls.length) {
                        this.finish();
                    }
                    else {
                        this.fail(new Error('Meta AI did not reply in time. Make sure Meta AI is available on the bot\'s WhatsApp account and you have sent at least one message to Meta AI on the linked phone to accept its terms.'));
                    }
                }, timeoutMs);
            },
            armSettle(ms) {
                if (this.settled)
                    return;
                if (this.settleTimer)
                    clearTimeout(this.settleTimer);
                this.settleTimer = setTimeout(() => this.finish(), ms);
            },
            cleanup() {
                if (this.settleTimer)
                    clearTimeout(this.settleTimer);
                if (this.hardTimer)
                    clearTimeout(this.hardTimer);
                state.pendingRequests.delete(this.msgId);
            },
            finish() {
                if (this.settled)
                    return;
                this.settled = true;
                this.cleanup();
                resolvePromise({
                    text: this.latestText,
                    imageMessage: this.latestImageMessage,
                    imageFullMsg: this.latestImageFullMsg,
                    imageUrls: this.latestImageUrls,
                    sources: this.latestSources,
                    targetJid: this.targetJid,
                    promptMsgId: this.msgId,
                    replyMsgId: this.firstReplyStanzaId,
                    promptTimestamp: this.promptTimestamp,
                    replyTimestamp: this.replyTimestamp,
                });
            },
            fail(err) {
                if (this.settled)
                    return;
                this.settled = true;
                this.cleanup();
                rejectPromise(err);
            },
        };
        state.pendingRequests.set(msgId, req);
        return { req, promise };
    };
    const buildRouteOrderForBot = (botJid) => {
        const isMainBot = botJid === META_AI_FBID_JID;
        const base = includeOwnFanout
            ? (isMainBot ? ['shared-bot', 'shared-bot-direct', 'direct-bot', 'pn-relay'] : ['shared-bot', 'shared-bot-direct', 'direct-bot'])
            : (isMainBot ? ['shared-bot-direct', 'direct-bot', 'pn-relay'] : ['shared-bot-direct', 'direct-bot']);
        return state.preferredRoute && base.includes(state.preferredRoute)
            ? [state.preferredRoute, ...base.filter((r) => r !== state.preferredRoute)]
            : base;
    };
    const trySendToBot = async (botJid) => {
        const routeOrder = buildRouteOrderForBot(botJid);
        const errors = [];
        for (const route of routeOrder) {
            const msgId = generateId();
            const messageSecret = crypto.randomBytes(MESSAGE_SECRET_LENGTH);
            const messageProto = buildPromptProto(cleanPrompt, messageSecret, thinkHard, uploadedImageMessage);
            const targetJid = route === 'pn-relay' ? META_AI_PN_JID : botJid;
            const { req, promise } = createPending(msgId, messageSecret, targetJid);
            // Attach a noop catch so an aborted attempt never triggers unhandledRejection
            promise.catch(() => { });
            try {
                debugLog(`sending prompt via route=${route} to=${targetJid} id=${msgId} thinkHard=${thinkHard} hasImg=${Boolean(uploadedImageMessage)}`);
                let sendRes;
                if (route === 'shared-bot') {
                    sendRes = await sendViaBotFbid(sock, state, {
                        botJid, msgId, messageProto, thinkHard, useSharedBundle: true, includeOwnFanout: true, baileys,
                    });
                }
                else if (route === 'shared-bot-direct') {
                    sendRes = await sendViaBotFbid(sock, state, {
                        botJid, msgId, messageProto, thinkHard, useSharedBundle: true, includeOwnFanout: false, baileys,
                    });
                }
                else if (route === 'direct-bot') {
                    sendRes = await sendViaBotFbid(sock, state, {
                        botJid, msgId, messageProto, thinkHard, useSharedBundle: false, includeOwnFanout: false, baileys,
                    });
                }
                else {
                    sendRes = await sendViaPnRelay(sock, { msgId, messageProto, thinkHard, baileys });
                }
                if (sendRes?.ack?.serverTimestamp) {
                    req.promptTimestamp = sendRes.ack.serverTimestamp;
                }
                req.startHardTimer();
                state.preferredRoute = route;
                return { req, promise, winningRoute: route, errors };
            }
            catch (err) {
                debugLog(`route=${route} to=${targetJid} failed: ${err.message}`);
                errors.push(`${route}: ${err.message}`);
                req.settled = true;
                req.cleanup();
                if (route === state.preferredRoute)
                    state.preferredRoute = null;
            }
        }
        return { req: null, promise: null, winningRoute: null, errors };
    };
    let sent = await trySendToBot(activeBotJid);
    // If sending to a newly selected isolated META_AI_THREAD failed at stanza ack time and
    // fallbackToMain is enabled, clear that cached thread and retry the main Meta AI chat.
    if (!sent.req && isolatedThreadUsed && !explicitTargetJid && fallbackToMain) {
        threadError = `Dedicated thread ${activeBotJid} rejected stanza (${sent.errors.join(' | ')})`;
        debugLog(`${threadError}; falling back to main ${META_AI_FBID_JID}`);
        for (const [k, v] of state.isolatedThreads) {
            if (v.jid === activeBotJid)
                state.isolatedThreads.delete(k);
        }
        activeBotJid = META_AI_FBID_JID;
        isolatedThreadUsed = false;
        sent = await trySendToBot(META_AI_FBID_JID);
    }
    if (!sent.req || !sent.promise) {
        throw new Error(`Could not reach Meta AI over WhatsApp (${sent.errors.join(' | ')})`);
    }
    const result = await sent.promise;
    result.route = sent.winningRoute;
    result.isolatedThreadUsed = isolatedThreadUsed;
    result.threadName = isolatedThreadUsed ? resolvedThreadName : null;
    result.threadError = threadError;
    result.autoDeleted = null;
    const shouldAutoDelete = Boolean(options.autoDelete) ||
        (Boolean(options.autoDeleteOnFallback) && wantsIsolatedThread && !isolatedThreadUsed);
    if (shouldAutoDelete) {
        result.autoDeleted = await deleteMetaAiExchangeForMe(sock, {
            targetJid: result.targetJid,
            promptMsgId: result.promptMsgId,
            promptTimestamp: result.promptTimestamp,
            replyMsgId: result.replyMsgId,
            replyTimestamp: result.replyTimestamp || Math.floor(Date.now() / 1000),
            deleteMedia: true,
        });
    }
    return result;
}
export { META_AI_FBID_JID, META_AI_PN_JID, META_AI_CUS_JID, META_AI_LID_JID, META_AI_SIDECHAT_JID, META_AI_SIDECHAT_LEGACY_JID, META_AI_TEE_JID, HIDDEN_META_AI_JIDS, SHARED_PREKEY_BUNDLE_JID, META_AI_THREAD_REGISTER_DOC_ID, META_AI_THREAD_LIST_DOC_ID, META_AI_THREAD_DELETE_DOC_ID, WA_WEB_MEX_CACHED_TOKEN_DOC_ID, PEER_DATA_OP_CANONICAL_NONCE_FETCH, META_AI_THREAD_CAP_REACHED_CODE, META_AI_DEFAULT_THREAD_NAME, isMetaAiJid, isSideChatBotJid, isTeeBotJid, isHiddenMetaAiJid, probeHiddenMetaAiJids, normalizeBareUserJid, normalizeBotThreadJid, extractBotFbid, computeJazoest, extractCompanionDeviceId, extractCompanionNoiseCredentials, generateRsaOaepKeyPair, decryptRsaOaepAesGcmPayload, fetchCachedCanonicalTokenViaMex, requestCanonicalNonceFromPrimary, exchangeCanonicalAuthToken, authenticateWhatsAppWebCanonical, deriveBotMessageKey, aesGcmEncrypt, aesGcmDecrypt, decryptMsmsgPayload, extractMetaAiContent, parseRichResponseMessage, extractPrekeyBundleFromIq, wrapDeviceSentMessage, normalizeDeviceJid, resolveOwnCompanionDevices, authenticateWhatsAppWebNoise, executeMetaAiThreadGraphQL, listMetaAiThreads, createMetaAiThread, deleteMetaAiThread, getOrCreateMetaAiThread, deleteMetaAiExchangeForMe, hideCanonicalThreadOnWhatsApp, getOutboundBotRecipient, attachMetaAiHook, handleIncomingMessage, askMetaAi, };
