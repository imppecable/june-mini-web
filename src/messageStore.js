'use strict';

// Lightweight, strictly capped per-user in-memory message store.
// Holds recent hot messages for fast WebChat rendering, retries & anti-delete;
// older chat history is served directly from each user's SQLite webchat.db.
function createMessageStore({ maxChats = 120, maxPerChat = 150 } = {}) {
    const messages = new Map(); // chatJid -> Map<msgId, WAMessage>
    const contacts = new Map(); // jid -> { id, name, notify }

    function storeMessage(jid, msg) {
        if (!jid || !msg?.key?.id) return;
        const chatJid = String(jid);
        const id = String(msg.key.id);
        let bucket = messages.get(chatJid);
        if (!bucket) {
            if (messages.size >= maxChats) {
                const oldestKey = messages.keys().next().value;
                if (oldestKey) messages.delete(oldestKey);
            }
            bucket = new Map();
            messages.set(chatJid, bucket);
        } else {
            // Refresh LRU order so active chats stay hot in RAM.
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

    function getMessage(jid, id) {
        if (!jid || !id) return null;
        return messages.get(String(jid))?.get(String(id)) || null;
    }

    function loadMessage(key) {
        if (!key?.id) return null;
        if (key.remoteJid) {
            const direct = messages.get(String(key.remoteJid))?.get(String(key.id));
            if (direct) return direct;
        }
        for (const bucket of messages.values()) {
            const hit = bucket.get(String(key.id));
            if (hit) return hit;
        }
        return null;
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
        loadMessage,
        clear,
    };
}

module.exports = { createMessageStore };
