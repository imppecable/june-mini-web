'use strict';

// Alias-aware, strictly capped per-user in-memory message store.
// Indexes each message under every known address (LID, PN, remoteJidAlt, additionalJids)
// so WebChat threads, Signal decryption retries, and anti-delete work seamlessly
// even when WhatsApp mixes @lid and @s.whatsapp.net addresses.
function stripDevice(jid) {
    const s = String(jid || '');
    const at = s.indexOf('@');
    if (at <= 0) return s;
    const colon = s.indexOf(':');
    return colon > 0 && colon < at ? `${s.slice(0, colon)}@${s.slice(at + 1)}` : s;
}

function jidDigits(jid) {
    const clean = stripDevice(jid);
    const at = clean.indexOf('@');
    return (at > 0 ? clean.slice(0, at) : clean).replace(/[^0-9]/g, '');
}

function createMessageStore({ maxChats = 120, maxPerChat = 150, getSelfJids = null } = {}) {
    const messages = new Map(); // chatJid -> Map<msgId, WAMessage>
    const contacts = new Map(); // jid -> { id, name, notify }

    function canIndexRemoteJidAlt(primaryJid, msg) {
        const altRaw = msg?.key?.remoteJidAlt;
        if (typeof altRaw !== 'string' || !altRaw) return false;
        const primary = stripDevice(primaryJid || msg?.key?.remoteJid || '');
        const alt = stripDevice(altRaw);
        if (!primary || !alt || primary === alt) return false;
        if (primary.endsWith('@g.us') || primary.endsWith('@broadcast') || primary.endsWith('@newsletter')) return false;
        const selfRaw = typeof getSelfJids === 'function' ? (getSelfJids() || []) : [];
        const selfClean = selfRaw.map(stripDevice).filter(Boolean);
        if (selfClean.length) {
            const selfDigits = new Set(selfClean.map(jidDigits).filter(Boolean));
            const hasOwnLid = selfClean.some((j) => j.endsWith('@lid') || j.endsWith('@hosted.lid'));
            const primaryIsSelf = selfDigits.has(jidDigits(primary));
            const altIsSelf = selfDigits.has(jidDigits(alt));
            // Never index a contact's message under our own PN/LID bucket (or vice versa).
            if (primaryIsSelf !== altIsSelf) return false;
            // On companion fromMe stanzas, Baileys sets remoteJidAlt to senderAlt (our own LID);
            // if our own LID is not yet known, never gamble on a @lid remoteJidAlt.
            if (msg?.key?.fromMe && !primaryIsSelf && (alt.endsWith('@lid') || alt.endsWith('@hosted.lid')) && !hasOwnLid) {
                return false;
            }
        }
        return true;
    }

    function storeMessage(jid, msg, additionalJids = []) {
        if (!msg?.key?.id) return;
        const id = String(msg.key.id);
        const aliasSet = new Set();
        const safeAlt = canIndexRemoteJidAlt(jid || msg.key.remoteJid, msg) ? msg.key.remoteJidAlt : null;
        const rawList = [
            jid,
            msg.key.remoteJid,
            safeAlt,
            ...(Array.isArray(additionalJids) ? additionalJids : [additionalJids]),
        ];
        for (const r of rawList) {
            if (typeof r !== 'string' || !r) continue;
            const clean = stripDevice(r);
            if (clean) aliasSet.add(clean);
        }
        if (!aliasSet.size) return;

        for (const chatJid of aliasSet) {
            let bucket = messages.get(chatJid);
            if (!bucket) {
                if (messages.size >= maxChats) {
                    const oldestKey = messages.keys().next().value;
                    if (oldestKey) messages.delete(oldestKey);
                }
                bucket = new Map();
                messages.set(chatJid, bucket);
            } else {
                messages.delete(chatJid);
                messages.set(chatJid, bucket);
            }
            if (bucket.has(id)) bucket.delete(id);
            bucket.set(id, msg);
            while (bucket.size > maxPerChat) {
                const drop = bucket.keys().next().value;
                if (drop) bucket.delete(drop);
                else break;
            }
        }
    }

    function getMessage(jid, id) {
        if (!jid || !id) return null;
        const clean = stripDevice(jid);
        return messages.get(clean)?.get(String(id)) || messages.get(String(jid))?.get(String(id)) || null;
    }

    function getMessageById(id) {
        if (!id) return null;
        const key = String(id);
        for (const bucket of messages.values()) {
            const hit = bucket.get(key);
            if (hit) return hit;
        }
        return null;
    }

    function loadMessage(keyOrJid, maybeId) {
        const key = (typeof keyOrJid === 'object' && keyOrJid)
            ? keyOrJid
            : { remoteJid: keyOrJid, id: maybeId };
        if (!key?.id) return null;
        if (key.remoteJid) {
            const direct = getMessage(key.remoteJid, key.id);
            if (direct) return direct;
        }
        return getMessageById(key.id);
    }

    function clear() {
        messages.clear();
        contacts.clear();
    }

    return {
        messages,
        contacts,
        storeMessage,
        getMessage,
        getMessageById,
        loadMessage,
        clear,
    };
}

module.exports = { createMessageStore };
