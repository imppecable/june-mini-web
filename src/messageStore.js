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
    const seqById = new Map();  // msgId -> monotonic first-seen arrival sequence
    let seqCounter = 0;
    const maxSeqEntries = Math.max(5000, maxChats * maxPerChat * 2);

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

        if (!seqById.has(id)) {
            seqById.set(id, ++seqCounter);
            if (seqById.size > maxSeqEntries) {
                const oldestId = seqById.keys().next().value;
                if (oldestId !== undefined) seqById.delete(oldestId);
            }
        }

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
            // Update in place if already present so re-storing an outgoing command
            // (e.g. POST /api/send after messages.upsert + bot reply) NEVER moves it
            // behind messages that arrived after it. Also never overwrite an already
            // captured message body with an empty revoke/stub frame.
            const prev = bucket.get(id);
            if (!(prev?.message && !msg?.message)) {
                bucket.set(id, msg);
            }
            while (bucket.size > maxPerChat) {
                const drop = bucket.keys().next().value;
                if (drop) bucket.delete(drop);
                else break;
            }
        }
    }

    function getSeq(id) {
        if (!id) return 0;
        return seqById.get(String(id)) || 0;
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

    function trimIdle({ maxChats: keepChats = 20, maxPerChat: keepPerChat = 20, maxContacts = 1500 } = {}) {
        const chatCap = Math.max(5, Number(keepChats) || 20);
        const msgCap = Math.max(5, Number(keepPerChat) || 20);
        const contactCap = Math.max(100, Number(maxContacts) || 1500);
        while (messages.size > chatCap) {
            const oldestKey = messages.keys().next().value;
            if (oldestKey === undefined) break;
            messages.delete(oldestKey);
        }
        for (const bucket of messages.values()) {
            while (bucket.size > msgCap) {
                const drop = bucket.keys().next().value;
                if (drop === undefined) break;
                bucket.delete(drop);
            }
        }
        while (contacts.size > contactCap) {
            const oldest = contacts.keys().next().value;
            if (oldest === undefined) break;
            contacts.delete(oldest);
        }
        const seqCap = Math.max(1000, chatCap * msgCap * 2);
        while (seqById.size > seqCap) {
            const oldestId = seqById.keys().next().value;
            if (oldestId === undefined) break;
            seqById.delete(oldestId);
        }
    }

    function clear() {
        messages.clear();
        contacts.clear();
        seqById.clear();
        seqCounter = 0;
    }

    return {
        messages,
        contacts,
        storeMessage,
        getSeq,
        getMessage,
        getMessageById,
        loadMessage,
        trimIdle,
        clear,
    };
}

module.exports = { createMessageStore };
