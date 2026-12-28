'use strict';

// WhatsApp redesigned "About" note helper (ported from June-X Ultra utils/aboutTextStatus.js).
// Primary write: GraphQL w:mex mutation `xwa2_update_text_status` (query_id 9152604461510864).
// Readback: USync `text_status` protocol against device-free self JID.
// Secondary fallback: legacy `sock.updateProfileStatus` / `sock.fetchStatus` when mex/USync unavailable.

const UPDATE_TEXT_STATUS_QUERY_ID = '9152604461510864';
const UPDATE_TEXT_STATUS_PATH = 'xwa2_update_text_status';
const MAX_LEN = 50;
const DEFAULT_DURATION_SEC = 86400; // 24 hours

function normalizeUserJid(jid) {
    const raw = String(jid || '');
    const at = raw.indexOf('@');
    if (at === -1) return raw.split(':')[0];
    return `${raw.slice(0, at).split(':')[0]}${raw.slice(at)}`;
}

function selfJid(sock) {
    const raw = sock?.user?.id || sock?.user?.jid;
    if (!raw) return null;
    return normalizeUserJid(raw);
}

function parseDuration(input) {
    const match = String(input || '')
        .match(/(?:^|\s)(\d+)\s*(m|min|mins|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i);
    if (!match) return null;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unit = match[2].toLowerCase();
    const perUnit = unit.startsWith('m')
        ? 60
        : unit.startsWith('h')
            ? 3600
            : unit.startsWith('d')
                ? 86400
                : 604800;
    return {
        seconds: amount * perUnit,
        text: String(input).slice(0, match.index).trim(),
        label: `${amount}${unit[0]}`,
    };
}

function humanDuration(seconds) {
    if (!seconds) return 'permanent';
    if (seconds >= 604800 && seconds % 604800 === 0) return `${seconds / 604800} week(s)`;
    if (seconds >= 86400 && seconds % 86400 === 0) return `${seconds / 86400} day(s)`;
    if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600} hour(s)`;
    if (seconds % 60 === 0) return `${seconds / 60} minute(s)`;
    return `${seconds}s`;
}

function buildInput(text, seconds) {
    const trimmed = text && String(text).trim().length > 0 ? String(text).trim() : null;
    const isClearing = !trimmed;
    return {
        text: trimmed,
        ephemeral_duration_sec: isClearing ? 0 : (seconds || DEFAULT_DURATION_SEC),
    };
}

function findChild(node, tag) {
    if (!node || typeof node !== 'object') return null;
    if (node.tag === tag) return node;
    if (Array.isArray(node.content)) {
        for (const child of node.content) {
            const found = findChild(child, tag);
            if (found) return found;
        }
    }
    return null;
}

class AboutWriteError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'AboutWriteError';
        this.code = code;
    }
}

async function writeAbout(sock, text, seconds) {
    const input = buildInput(text, seconds);

    if (typeof sock?.query === 'function' && typeof sock?.generateMessageTag === 'function') {
        const result = await sock.query({
            tag: 'iq',
            attrs: {
                id: sock.generateMessageTag(),
                type: 'get',
                to: 's.whatsapp.net',
                xmlns: 'w:mex',
            },
            content: [
                {
                    tag: 'query',
                    attrs: { query_id: UPDATE_TEXT_STATUS_QUERY_ID },
                    content: Buffer.from(JSON.stringify({ variables: { input } }), 'utf-8'),
                },
            ],
        });

        const resultNode = findChild(result, 'result');
        if (!resultNode) {
            throw new AboutWriteError('no <result> in the response — the query id may have rotated', 'unverified');
        }
        let parsed;
        try {
            parsed = JSON.parse(resultNode.content.toString());
        } catch {
            throw new AboutWriteError('the response was not JSON — the query id may have rotated', 'unverified');
        }
        if (parsed?.errors?.length) {
            const first = parsed.errors[0];
            const detail = first?.message || first?.extensions?.error_code || first?.extensions?.error_message || 'GraphQL rejected the mutation';
            throw new AboutWriteError(String(detail), 'rejected');
        }
        const payload = parsed?.data?.[UPDATE_TEXT_STATUS_PATH];
        if (payload === undefined || payload === null) {
            throw new AboutWriteError(`the response did not include ${UPDATE_TEXT_STATUS_PATH}`, 'unverified');
        }

        // Best-effort legacy slot sync for older clients
        if (typeof sock?.updateProfileStatus === 'function') {
            sock.updateProfileStatus(input.text || '').catch(() => {});
        }
        return { data: payload, queryId: UPDATE_TEXT_STATUS_QUERY_ID };
    }

    if (typeof sock?.updateProfileStatus === 'function') {
        await sock.updateProfileStatus(input.text || '');
        return { data: { legacy: true }, queryId: null };
    }

    throw new AboutWriteError('this socket does not support updating About', 'unsupported');
}

async function readAbout(sock) {
    const jid = selfJid(sock);
    if (!jid) return { ok: false, reason: 'the socket has no user id yet' };

    if (typeof sock?.executeUSyncQuery === 'function') {
        try {
            const { USyncQuery, USyncUser } = require('@whiskeysockets/baileys');
            if (USyncQuery && USyncUser) {
                const query = new USyncQuery();
                query.protocols.push({
                    name: 'text_status',
                    getQueryElement: () => ({ tag: 'text_status', attrs: {} }),
                    getUserElement: () => null,
                    parser: (node) => {
                        if (node?.tag !== 'text_status') return undefined;
                        if (findChild(node, 'error')) return undefined;
                        return {
                            text: node.attrs?.text,
                            emoji: findChild(node, 'emoji')?.attrs?.content,
                            ephemeralDurationSeconds: node.attrs?.ephemeral_duration_sec
                                ? Number(node.attrs.ephemeral_duration_sec)
                                : undefined,
                            lastUpdateTime: node.attrs?.last_update_time
                                ? new Date(Number(node.attrs.last_update_time) * 1000)
                                : undefined,
                        };
                    },
                });
                query.withUser(new USyncUser().withId(jid));
                const result = await sock.executeUSyncQuery(query);
                const entry = result?.list?.find((item) => item?.text_status !== undefined);
                const data = entry?.text_status;
                return {
                    ok: true,
                    text: data?.text || '',
                    emoji: data?.emoji || '',
                    duration: data?.ephemeralDurationSeconds,
                    updatedAt: data?.lastUpdateTime,
                };
            }
        } catch (_) {}
    }

    // Legacy fallback via fetchStatus
    if (typeof sock?.fetchStatus === 'function') {
        try {
            const raw = await sock.fetchStatus(jid);
            const first = Array.isArray(raw) ? raw[0] : raw;
            const statusText = typeof first?.status === 'string'
                ? first.status
                : (typeof first?.status?.status === 'string' ? first.status.status : '');
            return { ok: true, text: statusText || '', emoji: '', duration: undefined, updatedAt: undefined };
        } catch (err) {
            return { ok: false, reason: err?.message || 'fetchStatus failed' };
        }
    }

    return { ok: false, reason: 'read-back unavailable on this socket' };
}

module.exports = {
    readAbout,
    writeAbout,
    buildInput,
    parseDuration,
    humanDuration,
    AboutWriteError,
    MAX_LEN,
    DEFAULT_DURATION_SEC,
};
