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

function createMessageStore({ maxChats = 120, maxPerChat = 150 } = {}) {
    const messages = new Map(); // chatJid -> Map<msgId, WAMessage>
    const contacts = new Map(); // jid -> { id, name, notify }

    function storeMessage(jid, msg, additionalJids = []) {
        if (!msg?.key?.id) return;
        const id = String(msg.key.id);
        const aliasSet = new Set();
        const rawList = [
            jid,
            msg.key.remoteJid,
            msg.key.remoteJidAlt,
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
