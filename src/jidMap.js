'use strict';

// Isolated per-user LID <-> Phone-Number JID canonicalization map.
// Never shares state across tenants!
function stripDevice(jid) {
    const s = String(jid || '').trim();
    const at = s.indexOf('@');
    if (at <= 0) return s;
    const user = s.slice(0, at);
    const domain = s.slice(at + 1);
    const colon = user.indexOf(':');
    return colon > 0 ? `${user.slice(0, colon)}@${domain}` : s;
}

function createJidMap() {
    const lidToPn = new Map();
    const pnToLid = new Map();

    function link(a, b) {
        if (!a || !b) return;
        const ja = stripDevice(a);
        const jb = stripDevice(b);
        if (ja.endsWith('@lid') && jb.endsWith('@s.whatsapp.net')) {
            lidToPn.set(ja, jb);
            pnToLid.set(jb, ja);
        } else if (jb.endsWith('@lid') && ja.endsWith('@s.whatsapp.net')) {
            lidToPn.set(jb, ja);
            pnToLid.set(ja, jb);
        }
    }

    function canonical(jid) {
        if (!jid) return '';
        const clean = stripDevice(jid);
        return lidToPn.get(clean) || clean;
    }

    function related(jid) {
        if (!jid) return [];
        const clean = stripDevice(jid);
        const pn = lidToPn.get(clean) || clean;
        const lid = pnToLid.get(pn);
        const out = [pn];
        if (lid && lid !== pn) out.push(lid);
        if (clean !== pn && clean !== lid) out.push(clean);
        return out;
    }

    function enrich(list) {
        if (!Array.isArray(list)) return list;
        return list.map((item) => {
            if (!item || typeof item !== 'object') return item;
            if (item.id && item.phoneNumber) link(item.id, item.phoneNumber);
            if (item.lid && item.id) link(item.lid, item.id);
            return item;
        });
    }

    function clear() {
        lidToPn.clear();
        pnToLid.clear();
    }

    return { link, canonical, related, enrich, clear };
}

module.exports = { createJidMap, stripDevice };
