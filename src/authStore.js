'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const USER_COOKIE = 'june_mini_session';
const ACCOUNTS_COOKIE = 'june_mini_accounts';
const ADMIN_COOKIE = 'june_mini_admin';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const ADMIN_TTL_MS = 2 * 60 * 60 * 1000;        // 2 hours
const MAX_SAVED_ACCOUNTS = 5;

function normalizePhone(input) {
    const digits = String(input || '').replace(/[^0-9]/g, '');
    return digits.startsWith('00') ? digits.slice(2) : digits;
}

function isValidPhone(phone) {
    return /^[1-9][0-9]{6,14}$/.test(phone);
}

function parseCookies(req) {
    const out = {};
    const raw = req?.headers?.cookie;
    if (!raw || typeof raw !== 'string') return out;
    for (const part of raw.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) out[k] = decodeURIComponent(v);
    }
    return out;
}

function safeEqual(a, b) {
    // Hash both sides first so timing does not leak the expected length.
    const ha = crypto.createHash('sha256').update(String(a || '')).digest();
    const hb = crypto.createHash('sha256').update(String(b || '')).digest();
    return Boolean(a) && Boolean(b) && crypto.timingSafeEqual(ha, hb);
}

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const COMMON_PASSWORDS = new Set(['password','password1','12345678','123456789','qwerty123','11111111','00000000','abcdefgh','iloveyou','whatsapp','junemini','admin123','letmein123']);
function validatePasswordStrength(password, phone = '') {
    const pwd = String(password || '');
    if (pwd.length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters (or leave blank to auto-generate).`;
    if (pwd.length > MAX_PASSWORD_LENGTH) return `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
    const lower = pwd.toLowerCase();
    if (COMMON_PASSWORDS.has(lower)) return 'That password is too common. Choose a stronger one.';
    if (/^(.)\1+$/.test(pwd)) return 'Password cannot be one repeated character.';
    if (phone && pwd === String(phone)) return 'Password cannot be your phone number.';
    return null;
}

// scrypt v2: N=32768, r=8, p=1, 64-byte key, 24-byte random salt.
// Stored as scrypt$N$r$p$<hex>; legacy bare-hex hashes still verify and are
// transparently upgraded on next successful login (see needsPasswordRehash).
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 128 * 1024 * 1024 };
function hashPassword(password, saltHex) {
    const salt = saltHex || crypto.randomBytes(24).toString('hex');
    const derived = crypto.scryptSync(String(password).slice(0, MAX_PASSWORD_LENGTH), salt, SCRYPT.keylen, SCRYPT).toString('hex');
    return { salt, hash: `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${derived}` };
}
function needsPasswordRehash(expectedHash) {
    return !String(expectedHash || '').startsWith(`scrypt$${SCRYPT.N}$`);
}
function verifyPasswordHash(password, salt, expectedHash) {
    if (!password || !salt || !expectedHash) return false;
    try {
        const pwd = String(password).slice(0, MAX_PASSWORD_LENGTH);
        const stored = String(expectedHash);
        if (stored.startsWith('scrypt$')) {
            const [, n, r, p, hex] = stored.split('$');
            const N = Number(n), R = Number(r), P = Number(p);
            if (![N, R, P].every(Number.isFinite) || N < 16384 || N > 131072 || !hex) return false;
            const actual = crypto.scryptSync(pwd, salt, hex.length / 2, { N, r: R, p: P, maxmem: 256 * 1024 * 1024 });
            const expected = Buffer.from(hex, 'hex');
            return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
        }
        const actual = crypto.scryptSync(pwd, salt, 32);
        const expected = Buffer.from(stored, 'hex');
        return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
    } catch (_) {
        return false;
    }
}
// Fixed dummy hash so unknown-phone logins cost the same scrypt work as real
// ones (no account-enumeration timing signal).
const DUMMY_SALT = '0'.repeat(48);
const DUMMY_HASH = (() => { try { return hashPassword('dummy-password-never-used', DUMMY_SALT).hash; } catch (_) { return ''; } })();
function verifyDummyPassword(password) {
    verifyPasswordHash(password || 'x', DUMMY_SALT, DUMMY_HASH);
    return false;
}

function createAuthStore(config) {
    const usersPath = path.join(config.dataDir, 'users.json');
    const users = new Map();         // phone -> user record
    const userTokens = new Map();    // tokenId -> { phone, exp }
    const adminTokens = new Map();   // tokenId -> exp

    function load() {
        try {
            if (!fs.existsSync(usersPath)) return;
            const parsed = JSON.parse(fs.readFileSync(usersPath, 'utf8'));
            if (parsed && typeof parsed === 'object') {
                for (const [phone, rec] of Object.entries(parsed)) {
                    if (isValidPhone(phone) && rec && typeof rec === 'object') {
                        users.set(phone, rec);
                    }
                }
            }
        } catch (_) {}
    }

    function persist() {
        try {
            const obj = {};
            for (const [k, v] of users.entries()) obj[k] = v;
            const tmp = `${usersPath}.tmp.${process.pid}`;
            fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
            fs.renameSync(tmp, usersPath);
        } catch (_) {}
    }

    load();

    const sweepTimer = setInterval(() => {
        const now = Date.now();
        for (const [tid, rec] of userTokens.entries()) if (rec.exp <= now) userTokens.delete(tid);
        for (const [tid, exp] of adminTokens.entries()) if (exp <= now) adminTokens.delete(tid);
    }, 10 * 60 * 1000);
    sweepTimer.unref?.();

    function signValue(payload) {
        const sig = crypto.createHmac('sha256', config.cookieSecret).update(payload).digest('base64url');
        return `${payload}.${sig}`;
    }

    function verifySignedValue(token) {
        if (!token || typeof token !== 'string') return null;
        const dot = token.lastIndexOf('.');
        if (dot <= 0) return null;
        const payload = token.slice(0, dot);
        const sig = token.slice(dot + 1);
        const expected = crypto.createHmac('sha256', config.cookieSecret).update(payload).digest('base64url');
        if (!safeEqual(sig, expected)) return null;
        return payload;
    }

    function upsertUser(rawPhone, password, extra = {}) {
        const phone = normalizePhone(rawPhone);
        if (!isValidPhone(phone)) throw new Error('Invalid phone number');
        const existing = users.get(phone);
        const now = Date.now();
        let passwordHash = existing?.passwordHash || '';
        let passwordSalt = existing?.passwordSalt || '';
        let generatedPassword = null;

        if (password && !validatePasswordStrength(String(password).trim(), phone)) {
            const h = hashPassword(String(password).trim());
            passwordHash = h.hash;
            passwordSalt = h.salt;
        } else if (!passwordHash) {
            generatedPassword = crypto.randomBytes(9).toString('base64url');
            const h = hashPassword(generatedPassword);
            passwordHash = h.hash;
            passwordSalt = h.salt;
        }

        const record = {
            phone,
            passwordHash,
            passwordSalt,
            createdAt: existing?.createdAt || now,
            updatedAt: now,
            lastLoginAt: existing?.lastLoginAt || now,
            botSettings: {
                ...(existing?.botSettings || {}),
                prefix: existing?.botSettings?.prefix !== undefined ? existing.botSettings.prefix : (config.botPrefix || '.'),
                mode: existing?.botSettings?.mode || config.defaultBotMode || 'private',
                autoStatus: existing?.botSettings?.autoStatus ?? false,
                antiDelete: existing?.botSettings?.antiDelete ?? false,
                antiLinkGroups: existing?.botSettings?.antiLinkGroups || {},
            },
            ...extra,
        };
        users.set(phone, record);
        persist();
        return { user: record, generatedPassword };
    }

    function getUser(rawPhone) {
        const phone = normalizePhone(rawPhone);
        return users.get(phone) || null;
    }

    function listUsers() {
        return Array.from(users.values());
    }

    function updateBotSettings(rawPhone, patch) {
        const phone = normalizePhone(rawPhone);
        const rec = users.get(phone);
        if (!rec) return null;
        rec.botSettings = { ...rec.botSettings, ...patch };
        rec.updatedAt = Date.now();
        persist();
        return rec.botSettings;
    }

    function deleteUser(rawPhone) {
        const phone = normalizePhone(rawPhone);
        const existed = users.delete(phone);
        for (const [tid, tok] of userTokens.entries()) {
            if (tok.phone === phone) userTokens.delete(tid);
        }
        if (existed) persist();
        return existed;
    }

    function verifyUserCredentials(rawPhone, password) {
        const phone = normalizePhone(rawPhone);
        const rec = users.get(phone);
        if (!rec) { verifyDummyPassword(password); return null; }
        if (!verifyPasswordHash(password, rec.passwordSalt, rec.passwordHash)) return null;
        if (needsPasswordRehash(rec.passwordHash)) {
            const h = hashPassword(String(password));
            rec.passwordHash = h.hash; rec.passwordSalt = h.salt;
        }
        rec.lastLoginAt = Date.now();
        persist();
        return rec;
    }

    function cookieFlags(req, sameSite = 'Lax') {
        const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
        const isHttps = Boolean(req?.secure) || proto === 'https';
        return `HttpOnly; SameSite=${sameSite}; Path=/${isHttps ? '; Secure' : ''}`;
    }

    function parseUserToken(raw) {
        const payload = verifySignedValue(raw);
        if (!payload) return null;
        const [phone, tid] = payload.split(':');
        if (!phone || !tid) return null;
        const tok = userTokens.get(tid);
        if (!tok || tok.phone !== phone || tok.exp <= Date.now()) {
            if (tok) userTokens.delete(tid);
            return null;
        }
        if (!users.has(phone)) return null;
        return { phone, tid, token: raw };
    }

    function readUserSession(req) {
        const raw = parseCookies(req)[USER_COOKIE];
        const parsed = parseUserToken(raw);
        if (!parsed) return null;
        return { phone: parsed.phone, tid: parsed.tid };
    }

    function readAccountSessions(req) {
        const cookies = parseCookies(req);
        const byPhone = new Map();
        const rawVault = cookies[ACCOUNTS_COOKIE];
        if (rawVault && typeof rawVault === 'string') {
            for (const part of rawVault.split('|')) {
                const parsed = parseUserToken(part.trim());
                if (parsed) byPhone.set(parsed.phone, parsed);
            }
        }
        const activeParsed = parseUserToken(cookies[USER_COOKIE]);
        if (activeParsed && !byPhone.has(activeParsed.phone)) {
            byPhone.set(activeParsed.phone, activeParsed);
        }
        const accounts = Array.from(byPhone.values()).slice(-MAX_SAVED_ACCOUNTS);
        return {
            activePhone: activeParsed?.phone || null,
            accounts,
        };
    }

    function writeAccountsCookie(req, res, entries) {
        const trimmed = entries.slice(-MAX_SAVED_ACCOUNTS);
        if (!trimmed.length) {
            res.append('Set-Cookie', `${ACCOUNTS_COOKIE}=; ${cookieFlags(req)}; Max-Age=0`);
            return;
        }
        const joined = trimmed.map((e) => e.token).join('|');
        res.append('Set-Cookie', `${ACCOUNTS_COOKIE}=${encodeURIComponent(joined)}; ${cookieFlags(req)}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
    }

    function issueUserCookie(req, res, rawPhone) {
        const phone = normalizePhone(rawPhone);
        const tid = crypto.randomBytes(18).toString('hex');
        const exp = Date.now() + SESSION_TTL_MS;
        userTokens.set(tid, { phone, exp });
        if (userTokens.size > 5000) userTokens.delete(userTokens.keys().next().value);
        const signed = signValue(`${phone}:${tid}`);
        res.append('Set-Cookie', `${USER_COOKIE}=${encodeURIComponent(signed)}; ${cookieFlags(req)}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);

        const { accounts } = readAccountSessions(req);
        const next = accounts.filter((a) => a.phone !== phone);
        next.push({ phone, tid, token: signed });
        writeAccountsCookie(req, res, next);
        return signed;
    }

    function switchUserAccount(req, res, rawPhone) {
        const phone = normalizePhone(rawPhone);
        if (!isValidPhone(phone)) return null;
        const { accounts } = readAccountSessions(req);
        const found = accounts.find((a) => a.phone === phone);
        if (!found) return null;
        issueUserCookie(req, res, phone);
        return { phone };
    }

    function removeUserAccount(req, res, rawPhone) {
        const phone = normalizePhone(rawPhone);
        const { activePhone, accounts } = readAccountSessions(req);
        const target = accounts.find((a) => a.phone === phone);
        if (target?.tid) userTokens.delete(target.tid);
        const remaining = accounts.filter((a) => a.phone !== phone);
        if (activePhone === phone) {
            res.append('Set-Cookie', `${USER_COOKIE}=; ${cookieFlags(req)}; Max-Age=0`);
        }
        writeAccountsCookie(req, res, remaining);
        return { removed: Boolean(target), activeCleared: activePhone === phone, remainingPhones: remaining.map((a) => a.phone) };
    }

    function revokeUserCookie(req, res) {
        const cur = readUserSession(req);
        if (cur) userTokens.delete(cur.tid);
        res.append('Set-Cookie', `${USER_COOKIE}=; ${cookieFlags(req)}; Max-Age=0`);
        if (cur?.phone) {
            const { accounts } = readAccountSessions(req);
            const remaining = accounts.filter((a) => a.phone !== cur.phone);
            writeAccountsCookie(req, res, remaining);
        }
    }

    function verifyAdminPassword(password) {
        return safeEqual(password, config.adminPassword);
    }

    function issueAdminCookie(req, res) {
        const tid = crypto.randomBytes(20).toString('hex');
        adminTokens.set(tid, Date.now() + ADMIN_TTL_MS);
        if (adminTokens.size > 200) adminTokens.delete(adminTokens.keys().next().value);
        const signed = signValue(`admin:${tid}`);
        res.append('Set-Cookie', `${ADMIN_COOKIE}=${encodeURIComponent(signed)}; ${cookieFlags(req, 'Strict')}; Max-Age=${Math.floor(ADMIN_TTL_MS / 1000)}`);
        return signed;
    }

    function isAdminRequest(req) {
        // Also allow x-admin-password header for scripts/automation.
        const hdr = req?.headers?.['x-admin-password'];
        if (hdr && verifyAdminPassword(hdr)) return true;
        const raw = parseCookies(req)[ADMIN_COOKIE];
        const payload = verifySignedValue(raw);
        if (!payload || !payload.startsWith('admin:')) return false;
        const tid = payload.slice(6);
        const exp = adminTokens.get(tid);
        if (!exp || exp <= Date.now()) {
            if (exp) adminTokens.delete(tid);
            return false;
        }
        return true;
    }

    function revokeAdminCookie(req, res) {
        const raw = parseCookies(req)[ADMIN_COOKIE];
        const payload = verifySignedValue(raw);
        if (payload && payload.startsWith('admin:')) adminTokens.delete(payload.slice(6));
        res.append('Set-Cookie', `${ADMIN_COOKIE}=; ${cookieFlags(req, 'Strict')}; Max-Age=0`);
    }

    function destroy() {
        try { clearInterval(sweepTimer); } catch (_) {}
        userTokens.clear();
        adminTokens.clear();
    }

    return {
        USER_COOKIE,
        ADMIN_COOKIE,
        normalizePhone,
        isValidPhone,
        parseCookies,
        upsertUser,
        getUser,
        listUsers,
        updateBotSettings,
        deleteUser,
        verifyUserCredentials,
        issueUserCookie,
        readUserSession,
        readAccountSessions,
        switchUserAccount,
        removeUserAccount,
        revokeUserCookie,
        verifyAdminPassword,
        validatePasswordStrength,
        issueAdminCookie,
        isAdminRequest,
        revokeAdminCookie,
        destroy,
    };
}

module.exports = { createAuthStore, normalizePhone, isValidPhone, parseCookies, validatePasswordStrength, hashPassword, verifyPasswordHash };
