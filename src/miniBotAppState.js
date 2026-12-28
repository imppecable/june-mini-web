'use strict';

// Guarded WhatsApp App-State (`sock.chatModify`) patcher & all 14 June-X Ultra
// App-State commands for June Mini Web:
//   archive, unarchive, chatmute, chatunmute, clearchat, deletechat,
//   label, unlabel, markunread, pin, unpin, pushname, star, unstar

const NEEDS_LAST_MESSAGES = new Set(['archive', 'delete', 'clear', 'markRead']);

const FORBIDS_LAST_MESSAGES = new Set([
    'pin', 'mute', 'star', 'pushNameSetting', 'deleteForMe',
    'addChatLabel', 'removeChatLabel', 'addMessageLabel', 'removeMessageLabel',
]);

const DEFAULT_LAST_MESSAGES = 2;

const APP_STATE_COLLECTIONS = [
    'critical_block',
    'critical_unblock_low',
    'regular_high',
    'regular_low',
    'regular',
];

const OP_COLLECTION = {
    mute: 'regular_high',
    clear: 'regular_high',
    delete: 'regular_high',
    deleteForMe: 'regular_high',
    archive: 'regular_low',
    markRead: 'regular_low',
    pin: 'regular_low',
    star: 'regular_low',
    pushNameSetting: 'critical_block',
    addChatLabel: 'regular',
    removeChatLabel: 'regular',
    addMessageLabel: 'regular',
    removeMessageLabel: 'regular',
};

const MUTE_FOREVER = -1;
const PUSHNAME_MAX_LEN = 25;

const MUTE_OFFSETS = {
    '8h': { ms: 8 * 60 * 60 * 1000, label: '8 hours' },
    '1d': { ms: 24 * 60 * 60 * 1000, label: '24 hours' },
    '1w': { ms: 7 * 24 * 60 * 60 * 1000, label: '1 week' },
    '30d': { ms: 30 * 24 * 60 * 60 * 1000, label: '30 days' },
};

const MUTE_ALIASES = {
    '8h': '8h', '8hours': '8h', '8hour': '8h', '8': '8h',
    '1d': '1d', '1day': '1d', '24h': '1d', '24hours': '1d',
    '1w': '1w', '1week': '1w', '7d': '1w', '7days': '1w', week: '1w',
    '30d': '30d', '30days': '30d', '1m': '30d',
    always: 'always', forever: 'always', never: 'always', inf: 'always', '0': 'always',
};

function isChatModifySupported(sock) {
    return typeof sock?.chatModify === 'function';
}

function toLastMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const key = msg.key;
    if (!key || typeof key !== 'object' || !key.id || !key.remoteJid) return null;

    let ts = msg.messageTimestamp;
    if (ts && typeof ts.toNumber === 'function') ts = ts.toNumber();
    ts = Number(ts);
    if (!Number.isFinite(ts) || ts <= 0) return null;

    return {
        key: {
            remoteJid: key.remoteJid,
            fromMe: Boolean(key.fromMe),
            id: key.id,
            ...(key.participant ? { participant: key.participant } : {}),
        },
        messageTimestamp: ts,
    };
}

function collectLastMessages(sock, jid, { limit = DEFAULT_LAST_MESSAGES, store = null, fallbackMsg = null } = {}) {
    const map = store?.messages || sock?.botStore?.messages;
    const chat = map?.get?.(jid);
    const out = [];
    const seen = new Set();

    if (chat && chat.size) {
        const entries = [...chat.values()];
        for (let i = entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
            const normalised = toLastMessage(entries[i]);
            if (normalised && !seen.has(normalised.key.id)) {
                seen.add(normalised.key.id);
                out.push(normalised);
            }
        }
    }

    if (!out.length && fallbackMsg) {
        const normalised = toLastMessage(fallbackMsg);
        if (normalised && normalised.key.remoteJid === jid) out.push(normalised);
    }

    return out;
}

function unsyncedCollection(err) {
    const message = String(err?.message || err || '');
    if (!/never been synced locally/i.test(message)) return null;
    const named = message.match(/app state\s+"([^"]+)"/i)?.[1];
    return APP_STATE_COLLECTIONS.includes(named) ? named : '';
}

const resyncInFlight = new WeakMap();

function resyncOne(sock, collection) {
    let perSock = resyncInFlight.get(sock);
    if (!perSock) {
        perSock = new Map();
        resyncInFlight.set(sock, perSock);
    }
    let pending = perSock.get(collection);
    if (!pending) {
        pending = Promise.resolve()
            .then(async () => {
                let isInitial = false;
                try {
                    if (typeof sock?.authState?.keys?.get === 'function') {
                        const res = await sock.authState.keys.get('app-state-sync-version', [collection]);
                        const ver = Number(res?.[collection]?.version || 0);
                        isInitial = !ver;
                    }
                } catch (_) {}
                return sock.resyncAppState([collection], isInitial);
            })
            .finally(() => {
                if (perSock.get(collection) === pending) perSock.delete(collection);
            });
        perSock.set(collection, pending);
    }
    return pending;
}

async function ensureAppStateSynced(sock, collections = APP_STATE_COLLECTIONS) {
    if (typeof sock?.resyncAppState !== 'function') {
        throw new Error('resyncAppState unavailable');
    }
    const wanted = [...new Set(
        (Array.isArray(collections) ? collections : [collections])
            .filter((name) => APP_STATE_COLLECTIONS.includes(name))
    )];
    for (const collection of wanted) {
        await resyncOne(sock, collection);
    }
    return wanted;
}

async function applyChatPatch(sock, jid, patch, { lastMessages, store = null, fallbackMsg = null } = {}) {
    if (!jid) return { ok: false, reason: 'no-chat' };
    if (!isChatModifySupported(sock)) return { ok: false, reason: 'unsupported' };
    if (!patch || typeof patch !== 'object') return { ok: false, reason: 'empty-patch' };

    const op = Object.keys(patch).find((k) => NEEDS_LAST_MESSAGES.has(k));
    if (op) {
        const messages = Array.isArray(lastMessages) && lastMessages.length
            ? lastMessages.filter(toLastMessage)
            : collectLastMessages(sock, jid, { store, fallbackMsg });

        if (!messages.length) return { ok: false, reason: 'no-last-message' };
        patch = { ...patch, lastMessages: messages };
    }

    const forbidden = Object.keys(patch).find((k) => FORBIDS_LAST_MESSAGES.has(k));
    if (forbidden && 'lastMessages' in patch) {
        const { lastMessages: _drop, ...rest } = patch;
        patch = rest;
    }

    try {
        await sock.chatModify(patch, jid);
        return { ok: true };
    } catch (err) {
        const unsynced = unsyncedCollection(err);
        if (unsynced === null) throw err;

        const opKey = Object.keys(patch).find((k) => OP_COLLECTION[k]);
        const collections = unsynced
            ? [unsynced]
            : (opKey ? [OP_COLLECTION[opKey]] : APP_STATE_COLLECTIONS);

        try {
            await ensureAppStateSynced(sock, collections);
        } catch (_) {
            return { ok: false, reason: 'app-state-unsynced' };
        }

        try {
            await sock.chatModify(patch, jid);
            return { ok: true };
        } catch (retryErr) {
            if (unsyncedCollection(retryErr) !== null) {
                return { ok: false, reason: 'app-state-unsynced' };
            }
            throw retryErr;
        }
    }
}

function explain(reason) {
    switch (reason) {
        case 'unsupported':
            return '❌ This Baileys runtime does not support chat modification (no `chatModify`).';
        case 'no-chat':
            return '❌ Could not resolve which chat this refers to.';
        case 'no-last-message':
            return '❌ This chat has no message in memory yet, and this operation cannot be sent without one.\n\nSend any message in the chat, then try again.';
        case 'empty-patch':
            return '❌ Internal error: empty patch. Nothing was sent.';
        case 'app-state-unsynced':
            return '❌ WhatsApp app state has not synced to this device yet, so that change could not be sent.\n\nWait a moment after connecting (open WhatsApp on your phone if needed), then try again.';
        default:
            return `❌ Could not apply that change (${reason || 'unknown reason'}).`;
    }
}

function resolveMuteDuration(args) {
    const raw = String((Array.isArray(args) ? args[0] : args) || '').trim().toLowerCase();
    if (!raw) return null;
    const key = MUTE_ALIASES[raw] || raw;
    if (key === 'always') return { kind: 'always' };
    if (MUTE_OFFSETS[key]) return { kind: 'offset', ...MUTE_OFFSETS[key] };
    const hours = Number(raw);
    if (Number.isFinite(hours) && hours >= 1 && hours <= 8760) {
        return {
            kind: 'offset',
            ms: Math.round(hours * 60 * 60 * 1000),
            label: `${hours} hour${hours === 1 ? '' : 's'}`,
        };
    }
    return null;
}

function readLabels(sock) {
    try {
        const raw = sock?.labels || sock?.labelList || sock?.store?.labels || null;
        if (!raw) return null;
        if (raw instanceof Map) return [...raw.values()];
        if (Array.isArray(raw)) return raw;
        if (typeof raw === 'object') return Object.values(raw);
        return null;
    } catch (_) {
        return null;
    }
}

function labelIdAndName(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const id = entry.id ?? entry.labelId ?? entry.ID;
    const name = entry.name ?? entry.label ?? entry.text ?? entry.color;
    if (id === undefined || id === null) return null;
    return { id: String(id), name: name === undefined ? '' : String(name) };
}

function extractContextInfo(msg) {
    const m = msg?.message;
    if (!m || typeof m !== 'object') return {};
    return (
        m.extendedTextMessage?.contextInfo ||
        m.imageMessage?.contextInfo ||
        m.videoMessage?.contextInfo ||
        m.audioMessage?.contextInfo ||
        m.documentMessage?.contextInfo ||
        m.stickerMessage?.contextInfo ||
        {}
    );
}

function resolveQuotedStarEntry(sock, msg, chatId, store, selfDigits) {
    const ctx = extractContextInfo(msg);
    const stanzaId = ctx?.stanzaId;
    if (!stanzaId) return null;
    const stored = store?.loadMessage?.(chatId, stanzaId) || sock?.botStore?.loadMessage?.(chatId, stanzaId);
    if (stored?.key?.id) {
        return {
            id: stored.key.id,
            fromMe: Boolean(stored.key.fromMe),
            ...(stored.key.participant ? { participant: stored.key.participant } : {}),
        };
    }
    const part = ctx.participant || '';
    const partDigits = String(part).split('@')[0].split(':')[0].replace(/\D/g, '');
    const fromMe = Boolean(selfDigits && partDigits && partDigits === selfDigits);
    return {
        id: stanzaId,
        fromMe,
        ...(chatId.endsWith('@g.us') && part ? { participant: part } : {}),
    };
}

function recentStarKeys(sock, jid, count, store) {
    const map = store?.messages || sock?.botStore?.messages;
    const chat = map?.get?.(jid);
    if (!chat || !chat.size) return [];
    const out = [];
    const entries = [...chat.values()];
    for (let i = entries.length - 1; i >= 0 && out.length < count; i -= 1) {
        const key = entries[i]?.key;
        if (!key?.id) continue;
        out.push({
            id: key.id,
            fromMe: Boolean(key.fromMe),
            ...(key.participant ? { participant: key.participant } : {}),
        });
    }
    return out;
}

function parseStarCount(raw) {
    if (raw === undefined || raw === null || raw === '') return 1;
    const n = Number(String(raw).trim());
    if (!Number.isFinite(n) || n < 1) return 1;
    return Math.min(Math.floor(n), 50);
}

/**
 * Handles all 14 June-X Ultra App-State commands.
 * Returns true if `cmd` was handled, false otherwise.
 */
async function handleAppStateCommand({
    cmd,
    args,
    rawArg,
    sock,
    msg,
    jid,
    isGroup,
    fromMe,
    isOwner,
    isGroupAdmin,
    prefix,
    store,
    selfDigits,
    reply,
}) {
    const patchOpts = { store, fallbackMsg: msg };

    // ── .archive / .unarchive ────────────────────────────────────────────────
    if (cmd === 'archive' || cmd === 'unarchive') {
        const shouldArchive = cmd === 'archive';
        try {
            const result = await applyChatPatch(sock, jid, { archive: shouldArchive }, patchOpts);
            if (!result.ok) { await reply(explain(result.reason)); return true; }
            await reply(shouldArchive ? '📥 Chat archived.' : '📤 Chat unarchived.');
        } catch (err) {
            await reply(`❌ Failed to ${shouldArchive ? 'archive' : 'unarchive'} this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
        return true;
    }

    // ── .chatmute ────────────────────────────────────────────────────────────
    if (cmd === 'chatmute') {
        const choice = resolveMuteDuration(args);
        if (!choice) {
            await reply(
                '🔕 *Pick how long to mute this chat.*\n\n' +
                `*Usage:* \`${prefix}chatmute 8h\`\n\n` +
                '*Options:*\n' +
                '• `8h` — 8 hours\n' +
                '• `1w` — 1 week\n' +
                '• `always` — until you unmute\n' +
                `• \`1d\` / \`30d\` — or any number of hours, e.g. \`${prefix}chatmute 3\`\n\n` +
                '_No default: a mute with the wrong duration expires without telling you._'
            );
            return true;
        }
        try {
            const value = choice.kind === 'always' ? MUTE_FOREVER : Date.now() + choice.ms;
            const result = await applyChatPatch(sock, jid, { mute: value }, patchOpts);
            if (!result.ok) { await reply(explain(result.reason)); return true; }
            if (choice.kind === 'always') {
                await reply('🔕 Chat muted until you unmute it.');
            } else {
                const until = new Date(value);
                await reply(`🔕 Chat muted for ${choice.label} (until ${until.toISOString().replace('T', ' ').slice(0, 16)} UTC).`);
            }
        } catch (err) {
            await reply(`❌ Failed to mute this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
        return true;
    }

    // ── .chatunmute ──────────────────────────────────────────────────────────
    if (cmd === 'chatunmute') {
        try {
            const result = await applyChatPatch(sock, jid, { mute: null }, patchOpts);
            if (!result.ok) { await reply(explain(result.reason)); return true; }
            await reply('🔔 Chat unmuted.');
        } catch (err) {
            await reply(`❌ Failed to unmute this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
        return true;
    }

    // ── .clearchat ───────────────────────────────────────────────────────────
    if (cmd === 'clearchat') {
        if (isGroup && !isOwner && !isGroupAdmin) {
            await reply('❌ Only group admins or bot owner can clear this chat.');
            return true;
        }
        if (!isGroup && !isOwner && !fromMe) {
            await reply('❌ Only the bot owner can clear DM chats.');
            return true;
        }
        try {
            const result = await applyChatPatch(sock, jid, { clear: true }, patchOpts);
            if (!result.ok) { await reply(explain(result.reason)); return true; }
            await reply(`_To remove the chat itself_ use ${prefix}deletechat.`);
        } catch (err) {
            await reply(`❌ Failed to clear this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
        return true;
    }

    // ── .deletechat ──────────────────────────────────────────────────────────
    if (cmd === 'deletechat') {
        if (isGroup && !isOwner && !isGroupAdmin) {
            await reply('❌ Only group admins or bot owner can delete this chat.');
            return true;
        }
        if (!isGroup && !isOwner && !fromMe) {
            await reply('❌ Only the bot owner can delete DM chats.');
            return true;
        }
        try {
            const result = await applyChatPatch(sock, jid, { delete: true }, patchOpts);
            if (!result.ok) { await reply(explain(result.reason)); return true; }
            // Stay silent on success so WhatsApp does not re-create the deleted chat.
        } catch (err) {
            await reply(`❌ Failed to delete this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
        return true;
    }

    // ── .label / .unlabel ────────────────────────────────────────────────────
    if (cmd === 'label' || cmd === 'unlabel') {
        const shouldAdd = cmd === 'label';
        const op = shouldAdd ? 'addChatLabel' : 'removeChatLabel';
        const labelId = String(args[0] || '').trim();
        if (!labelId) {
            await reply(
                `*Usage:* \`${prefix}${cmd} <labelId>\`\n\n` +
                `*Example:* \`${prefix}label 2\`\n\n` +
                '_Labels must be created on your phone first — a linked device cannot make one._\n' +
                '_Find the id on your phone: Settings -> Chats -> Labels._'
            );
            return true;
        }
        const known = readLabels(sock);
        if (known) {
            const byName = known
                .map(labelIdAndName)
                .filter(Boolean)
                .find((l) => l.name.toLowerCase() === labelId.toLowerCase());
            if (byName) {
                await reply(
                    `❌ *"${labelId}" is a label name, not an id.*\n\n` +
                    `Use \`${prefix}${cmd} ${byName.id}\` instead.\n\n` +
                    '_Find the id on your phone: Settings -> Chats -> Labels._'
                );
                return true;
            }
        }
        try {
            const result = await applyChatPatch(sock, jid, { [op]: { labelId } }, patchOpts);
            if (!result.ok) { await reply(explain(result.reason)); return true; }
            await reply(shouldAdd ? `🏷️ Label ${labelId} added.` : `🏷️ Label ${labelId} removed.`);
        } catch (err) {
            await reply(
                `❌ Failed to ${shouldAdd ? 'add' : 'remove'} that label.\n\n_${err?.message || 'unknown error'}_\n\n` +
                '_If the id is right, check the label still exists on your phone._'
            );
        }
        return true;
    }

    // ── .markunread ──────────────────────────────────────────────────────────
    if (cmd === 'markunread') {
        try {
            const result = await applyChatPatch(sock, jid, { markRead: false }, patchOpts);
            if (!result.ok) { await reply(explain(result.reason)); return true; }
            await reply('🟢 Chat marked unread.');
        } catch (err) {
            await reply(`❌ Failed to mark this chat unread.\n\n_${err?.message || 'unknown error'}_`);
        }
        return true;
    }

    // ── .pin / .unpin ────────────────────────────────────────────────────────
    if (cmd === 'pin' || cmd === 'unpin') {
        const shouldPin = cmd === 'pin';
        if (!isOwner) { await reply('🔒 This command is owner-only.'); return true; }
        if (args.length > 1 || (args.length === 1 && !/^\+?[1-9]\d{6,14}$/.test(args[0]))) {
            await reply(`❌ Use ${prefix}${cmd} or ${prefix}${cmd} 2348012345678 (international number).`);
            return true;
        }
        const targetJid = args.length
            ? `${args[0].replace(/^\+/, '')}@s.whatsapp.net`
            : jid;
        try {
            const result = await applyChatPatch(sock, targetJid, { pin: shouldPin }, patchOpts);
            if (!result.ok) { await reply(explain(result.reason)); return true; }
            await reply(shouldPin ? '📌 Chat pinned.' : '📍 Chat unpinned.');
        } catch (err) {
            await reply(`❌ Failed to ${cmd} this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
        return true;
    }

    // ── .pushname ────────────────────────────────────────────────────────────
    if (cmd === 'pushname') {
        if (!isOwner) { await reply('🔒 This command is owner-only.'); return true; }
        const name = String(rawArg || '').trim();
        if (!name) {
            await reply(
                '❌ *Give the new push name.*\n\n' +
                `*Usage:* \`${prefix}pushname June Web\`\n\n` +
                `_Max ${PUSHNAME_MAX_LEN} characters._\n` +
                '_This is the name shown to people who have not saved your number._'
            );
            return true;
        }
        if (name.length > PUSHNAME_MAX_LEN) {
            await reply(`❌ Too long — ${name.length}/${PUSHNAME_MAX_LEN} characters.`);
            return true;
        }
        try {
            const result = await applyChatPatch(sock, jid, { pushNameSetting: name }, patchOpts);
            if (!result.ok) { await reply(explain(result.reason)); return true; }
            await reply(`✅ Push name set: ${name}`);
        } catch (err) {
            await reply(`❌ Failed to change the push name.\n\n_${err?.message || 'unknown error'}_`);
        }
        return true;
    }

    // ── .star / .unstar ──────────────────────────────────────────────────────
    if (cmd === 'star' || cmd === 'unstar') {
        const shouldStar = cmd === 'star';
        const verb = shouldStar ? 'starred' : 'unstarred';
        try {
            let messages = [];
            const quotedEntry = resolveQuotedStarEntry(sock, msg, jid, store, selfDigits);
            if (quotedEntry) {
                messages = [quotedEntry];
            } else {
                const wantsBatch = String(args[0] || '').trim() !== '';
                if (!wantsBatch) {
                    await reply(
                        `❌ *Reply to the message you want to ${cmd}.*\n\n` +
                        `*Usage:* \`${prefix}star\` / \`${prefix}unstar\` as a reply\n` +
                        `*Batch:* \`${prefix}star 3\` stars the last 3 messages in this chat\n\n` +
                        '_Starred messages are visible only to you, in your own app state._'
                    );
                    return true;
                }
                messages = recentStarKeys(sock, jid, parseStarCount(args[0]), store);
            }
            if (!messages.length) {
                await reply(
                    `❌ No messages are in memory for this chat, so there is nothing to ${cmd}.\n\n` +
                    '_Reply to a specific message instead._'
                );
                return true;
            }
            let done = 0;
            let firstFailure = null;
            let firstFailureIsReason = false;
            for (const entry of messages) {
                try {
                    const result = await applyChatPatch(sock, jid, {
                        star: { messages: [entry], star: shouldStar },
                    }, patchOpts);
                    if (result.ok) done += 1;
                    else if (!firstFailure) {
                        firstFailure = result.reason;
                        firstFailureIsReason = true;
                    }
                } catch (err) {
                    if (!firstFailure) firstFailure = err?.message || 'unknown error';
                }
            }
            if (!done) {
                await reply(explain(firstFailure || 'unknown reason'));
                return true;
            }
            const failureText = firstFailureIsReason
                ? explain(firstFailure).split('\n')[0].replace(/^❌\s*/, '')
                : firstFailure;
            const partial = done < messages.length
                ? `\n\n_${messages.length - done} of ${messages.length} failed${failureText ? ': ' + failureText : ''}_`
                : '';
            await reply(`${shouldStar ? '⭐' : '☆'} ${done} message${done === 1 ? '' : 's'} ${verb}.${partial}`);
        } catch (err) {
            await reply(`❌ Failed to ${cmd}.\n\n_${err?.message || 'unknown error'}_`);
        }
        return true;
    }

    return false;
}

module.exports = {
    applyChatPatch,
    collectLastMessages,
    ensureAppStateSynced,
    isChatModifySupported,
    explain,
    resolveMuteDuration,
    handleAppStateCommand,
};
