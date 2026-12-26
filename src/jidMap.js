'use strict';

const fs = require('fs');
const path = require('path');

// Isolated, persistent per-user LID <-> Phone-Number JID canonicalization map.
// Auto-loads Baileys' own `auth/lid-mapping-*.json` files on boot AND persists
// newly learned mappings into `lid_map.json` so restarts never split chats!
function stripDevice(jid) {
    const s = String(jid || '').trim();
    const at = s.indexOf('@');
    if (at <= 0) return s;
    const user = s.slice(0, at);
    let domain = s.slice(at + 1);
    if (domain === 'c.us') domain = 's.whatsapp.net';
    const colon = user.indexOf(':');
    return colon > 0 ? `${user.slice(0, colon)}@${domain}` : `${user}@${domain}`;
}

function isLidJid(jid) {
    const s = stripDevice(jid);
    return s.endsWith('@lid') || s.endsWith('@hosted.lid');
}

function isPnJid(jid) {
    const s = stripDevice(jid);
    return s.endsWith('@s.whatsapp.net') || s.endsWith('@hosted');
}

function normalizePn(raw) {
    const s = stripDevice(raw);
    if (!s) return null;
    if (isPnJid(s)) return s.replace(/@hosted$/, '@s.whatsapp.net');
    const digits = s.replace(/[^0-9]/g, '');
    return digits.length >= 7 && digits.length <= 16 ? `${digits}@s.whatsapp.net` : null;
}

function normalizeLid(raw) {
    const s = stripDevice(raw);
    if (!s) return null;
    if (isLidJid(s)) return s.replace(/@hosted\.lid$/, '@lid');
    const digits = s.replace(/[^0-9]/g, '');
    return digits.length >= 7 && digits.length <= 22 ? `${digits}@lid` : null;
}

function createJidMap({ filePath = null, authDir = null } = {}) {
    const lidToPn = new Map();
    const pnToLid = new Map();
    let dirty = false;
    let saveTimer = null;

    function recordPair(lidRaw, pnRaw, { persist = true } = {}) {
        const lid = normalizeLid(lidRaw);
        const pn = normalizePn(pnRaw);
        if (!lid || !pn) return false;
        const changed = lidToPn.get(lid) !== pn || pnToLid.get(pn) !== lid;
        lidToPn.set(lid, pn);
        pnToLid.set(pn, lid);
        if (changed && persist && filePath) scheduleSave();
        return changed;
    }

    function scheduleSave() {
        dirty = true;
        if (saveTimer || !filePath) return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            flush();
        }, 1500);
        saveTimer.unref?.();
    }

    function flush() {
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        if (!dirty || !filePath) return;
        dirty = false;
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            const obj = Object.fromEntries(lidToPn.entries());
            const tmp = `${filePath}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
            fs.renameSync(tmp, filePath);
        } catch (_) {}
    }

    // 1. Load our persisted lid_map.json if present.
    if (filePath && fs.existsSync(filePath)) {
        try {
            const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (raw && typeof raw === 'object') {
                for (const [lid, pn] of Object.entries(raw)) {
                    recordPair(lid, pn, { persist: false });
                }
            }
        } catch (_) {}
    }

    // 2. Auto-seed from Baileys' own `auth/lid-mapping-*.json` files so existing
    //    sessions recover every LID <-> PN pair immediately on restart!
    if (authDir && fs.existsSync(authDir)) {
        try {
            for (const name of fs.readdirSync(authDir)) {
                if (!name.startsWith('lid-mapping-') || !name.endsWith('.json')) continue;
                const full = path.join(authDir, name);
                let val = null;
                try { val = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (_) { continue; }
                const target = typeof val === 'string' ? val : (val?.pn || val?.lid || '');
                if (!target) continue;
                if (name.endsWith('_reverse.json')) {
                    const lidUser = name.slice('lid-mapping-'.length, -'_reverse.json'.length);
                    recordPair(`${lidUser}@lid`, target, { persist: false });
                } else {
                    const pnUser = name.slice('lid-mapping-'.length, -'.json'.length);
                    recordPair(target, `${pnUser}@s.whatsapp.net`, { persist: false });
                }
            }
        } catch (_) {}
    }

    function link(a, b) {
        if (!a || !b) return;
        const ja = stripDevice(a);
        const jb = stripDevice(b);
        if (isLidJid(ja) && isPnJid(jb)) {
            recordPair(ja, jb);
        } else if (isLidJid(jb) && isPnJid(ja)) {
            recordPair(jb, ja);
        }
    }

    function pnForLid(lid) {
        const clean = normalizeLid(lid);
        return clean ? (lidToPn.get(clean) || null) : null;
    }

    function lidForPn(pn) {
        const clean = normalizePn(pn);
        return clean ? (pnToLid.get(clean) || null) : null;
    }

    function canonical(jid) {
        if (!jid) return '';
        const clean = stripDevice(jid);
        if (isLidJid(clean)) return pnForLid(clean) || clean;
        return clean;
    }

    function related(jid) {
        if (!jid) return [];
        const clean = stripDevice(jid);
        const out = [clean];
        if (isLidJid(clean)) {
            const pn = pnForLid(clean);
            if (pn && !out.includes(pn)) out.push(pn);
        } else if (isPnJid(clean)) {
            const lid = lidForPn(clean);
            if (lid && !out.includes(lid)) out.push(lid);
        }
        return out;
    }

    // Matches wdp-web's async enrich(jid, sock) contract: live lookup in Baileys'
    // signalRepository.lidMapping + persists into lid_map.json!
    async function enrich(jid, sock) {
        try {
            if (!jid) return;
            if (Array.isArray(jid)) {
                for (const item of jid) {
                    if (!item || typeof item !== 'object') continue;
                    if (item.id && item.phoneNumber) link(item.id, item.phoneNumber);
                    if (item.lid && item.id) link(item.lid, item.id);
                }
                return;
            }
            const clean = stripDevice(jid);
            const lm = sock?.signalRepository?.lidMapping;
            if (!lm) return;
            if (isLidJid(clean) && typeof lm.getPNForLID === 'function') {
                const pn = await lm.getPNForLID(clean);
                if (pn) link(clean, pn);
            } else if (isPnJid(clean) && typeof lm.getLIDForPN === 'function') {
                const lid = await lm.getLIDForPN(clean);
                if (lid) link(lid, clean);
            }
        } catch (_) {}
    }

    function clear() {
        flush();
        lidToPn.clear();
        pnToLid.clear();
    }

    return { link, pnForLid, lidForPn, canonical, related, enrich, flush, clear };
}

module.exports = { createJidMap, stripDevice };
