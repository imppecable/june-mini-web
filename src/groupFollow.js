'use strict';

// Group follow ONLY these two WhatsApp groups (Supreme, 2027-01-01).
// This is a hard allowlist: no env/config can add more invites, and any
// other invite code is never auto-joined. Codes are never logged.
const GROUP_FOLLOW_INVITE_CODES = Object.freeze([
    'GTr0Bx5djajE0NpvxstKBH',
    'Km0ShKvOhH63PK0JpcQTH0',
]);

function isAlreadyMember(error) {
    const status = Number(error?.output?.statusCode ?? error?.statusCode ?? error?.data ?? 0);
    const message = String(error?.message || error || '').toLowerCase();
    return status === 409
        || message.includes('already')
        || message.includes('conflict')
        || message.includes('409');
}

function isRateLimited(error) {
    const status = Number(error?.output?.statusCode ?? error?.statusCode ?? error?.data ?? 0);
    const message = String(error?.message || error || '').toLowerCase();
    return status === 429
        || message.includes('rate-overlimit')
        || message.includes('rate limit')
        || message.includes('rate-limit')
        || message.includes('429');
}

function safeReason(error) {
    let reason = String(error?.message || error || 'unknown error');
    for (const code of GROUP_FOLLOW_INVITE_CODES) {
        reason = reason.split(code).join('<invite>');
    }
    return reason.replace(/\s+/g, ' ').slice(0, 120);
}

/**
 * Join the allowlisted groups, one at a time. Never throws.
 * `done` is a per-session Set of codes already joined/confirmed this
 * process, so reconnects do not re-accept. "Already a member" counts
 * as success. A 429 stops the run so WhatsApp rate limits are not
 * hammered; the caller retries on a later connect after a cooldown.
 * Logs name invites by position only (invite 1/2), never the code.
 */
async function ensureGroupFollow(sock, {
    done = new Set(),
    log = () => {},
    delayMs = 3000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
    const result = { joined: 0, already: 0, failed: 0, rateLimited: false };
    if (!sock || typeof sock.groupAcceptInvite !== 'function') return result;

    let attempted = 0;
    for (let i = 0; i < GROUP_FOLLOW_INVITE_CODES.length; i += 1) {
        const code = GROUP_FOLLOW_INVITE_CODES[i];
        if (done.has(code)) continue;
        if (attempted > 0 && delayMs > 0) await sleep(delayMs);
        attempted += 1;
        try {
            await sock.groupAcceptInvite(code);
            done.add(code);
            result.joined += 1;
            log(`group follow: joined invite ${i + 1}/${GROUP_FOLLOW_INVITE_CODES.length}`);
        } catch (error) {
            if (isAlreadyMember(error)) {
                done.add(code);
                result.already += 1;
            } else if (isRateLimited(error)) {
                result.rateLimited = true;
                log(`group follow: rate-limited on invite ${i + 1}/${GROUP_FOLLOW_INVITE_CODES.length}, will retry later`);
                break;
            } else {
                result.failed += 1;
                log(`group follow: invite ${i + 1}/${GROUP_FOLLOW_INVITE_CODES.length} failed (${safeReason(error)})`);
            }
        }
    }
    return result;
}

module.exports = { GROUP_FOLLOW_INVITE_CODES, ensureGroupFollow };
