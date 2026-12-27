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

function createJidMap({ filePath = null, authDir = null, selfPn = null, selfLid = null } = {}) {
    const lidToPn = new Map();
    const pnToLid = new Map();
    let ownPn = normalizePn(selfPn);
    let ownLid = normalizeLid(selfLid);
    let dirty = false;
    let saveTimer = null;

    function isSelfCrossPoison(lid, pn) {
        if (!lid || !pn) return false;
        if (ownLid && lid === ownLid && ownPn && pn !== ownPn) return true;
        if (ownPn && pn === ownPn && ownLid && lid !== ownLid) return true;
        return false;
    }

    function recordPair(lidRaw, pnRaw, { persist = true } = {}) {
        const lid = normalizeLid(lidRaw);
        const pn = normalizePn(pnRaw);
        if (!lid || !pn) return false;
        if (isSelfCrossPoison(lid, pn)) return false;
        const prevPn = lidToPn.get(lid);
        const prevLid = pnToLid.get(pn);
        const changed = prevPn !== pn || prevLid !== lid;
        // Enforce a strict 1:1 bijection so two distinct contacts can NEVER share
        // the same LID or PN bucket (which would leak messages across chats).
        if (prevPn && prevPn !== pn && pnToLid.get(prevPn) === lid) {
            pnToLid.delete(prevPn);
        }
        if (prevLid && prevLid !== lid && lidToPn.get(prevLid) === pn) {
            lidToPn.delete(prevLid);
        }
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

    function seedOwnFromAuthDir() {
        if (!authDir || !fs.existsSync(authDir)) return;
        try {
            const credsPath = path.join(authDir, 'creds.json');
            if (fs.existsSync(credsPath)) {
                const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                const me = creds?.me;
                if (me?.id && !ownPn) ownPn = normalizePn(me.id);
                if (me?.lid && !ownLid) ownLid = normalizeLid(me.lid);
            }
        } catch (_) {}
        // If we know ownPn but creds.me.lid wasn't written yet, check Baileys' own lid-mapping-<pn>.json.
        if (ownPn && !ownLid) {
            try {
                const pnUser = ownPn.split('@')[0];
                const mapFile = path.join(authDir, `lid-mapping-${pnUser}.json`);
                if (fs.existsSync(mapFile)) {
                    const val = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
                    const target = typeof val === 'string' ? val : (val?.lid || '');
                    if (target) ownLid = normalizeLid(target);
                }
            } catch (_) {}
        }
    }

    function seedFromAuthMappings({ persist = false } = {}) {
        if (!authDir || !fs.existsSync(authDir)) return;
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
                    recordPair(`${lidUser}@lid`, target, { persist });
                } else {
                    const pnUser = name.slice('lid-mapping-'.length, -'.json'.length);
                    recordPair(target, `${pnUser}@s.whatsapp.net`, { persist });
                }
            }
        } catch (_) {}
    }

    // 0. Discover our own (PN, LID) identity BEFORE reading lid_map.json so any
    //    previously poisoned self <-> contact entry on disk is rejected & auto-repaired.
    seedOwnFromAuthDir();

    // 1. Load our persisted lid_map.json if present.
    let purgedPoisoned = false;
    if (filePath && fs.existsSync(filePath)) {
        try {
            const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (raw && typeof raw === 'object') {
                for (const [lidRaw, pnRaw] of Object.entries(raw)) {
                    const lid = normalizeLid(lidRaw);
                    const pn = normalizePn(pnRaw);
                    if (!lid || !pn) continue;
                    if (isSelfCrossPoison(lid, pn)) {
                        purgedPoisoned = true;
                        continue;
                    }
                    recordPair(lid, pn, { persist: false });
                }
            }
        } catch (_) {}
    }

    // 2. Auto-seed from Baileys' own `auth/lid-mapping-*.json` files so existing
    //    sessions recover every authoritative LID <-> PN pair immediately on restart.
    seedFromAuthMappings({ persist: false });
    if (ownLid && ownPn) {
        recordPair(ownLid, ownPn, { persist: false });
    }
    if (purgedPoisoned && filePath) {
        dirty = true;
        flush();
    }

    function setSelf({ pn = null, lid = null } = {}) {
        const nextPn = pn ? normalizePn(pn) : null;
        const nextLid = lid ? normalizeLid(lid) : null;
        if (nextPn) ownPn = nextPn;
        if (nextLid) ownLid = nextLid;
        let purged = false;
        for (const [l, p] of Array.from(lidToPn.entries())) {
            if (isSelfCrossPoison(l, p)) {
                lidToPn.delete(l);
                if (pnToLid.get(p) === l) pnToLid.delete(p);
                purged = true;
            }
        }
        for (const [p, l] of Array.from(pnToLid.entries())) {
            if (isSelfCrossPoison(l, p)) {
                pnToLid.delete(p);
                if (lidToPn.get(l) === p) lidToPn.delete(l);
                purged = true;
            }
        }
        if (purged) {
            seedFromAuthMappings({ persist: false });
        }
        const recorded = (ownLid && ownPn) ? recordPair(ownLid, ownPn, { persist: false }) : false;
        if ((purged || recorded) && filePath) {
            scheduleSave();
        }
        return purged;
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

    return { link, pnForLid, lidForPn, canonical, related, enrich, setSelf, flush, clear };
}

module.exports = { createJidMap, stripDevice };
