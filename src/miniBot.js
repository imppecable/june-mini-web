'use strict';

const fs = require('fs');
const { spawn } = require('child_process');
const { unwrapMessage, messageText, digits } = require('./webchat/webChatText');

function resolveFfmpegBin() {
    try {
        const bin = require('ffmpeg-static');
        if (typeof bin === 'string' && fs.existsSync(bin)) return bin;
    } catch (_) {}
    return 'ffmpeg';
}

function toWebpSticker(inputBuf, isVideo) {
    return new Promise((resolve, reject) => {
        const bin = resolveFfmpegBin();
        const args = isVideo
            ? [
                '-y', '-i', 'pipe:0',
                '-t', '6',
                '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=12,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
                '-vcodec', 'libwebp', '-loop', '0', '-preset', 'default', '-an', '-vsync', '0',
                '-f', 'webp', 'pipe:1',
            ]
            : [
                '-y', '-i', 'pipe:0',
                '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
                '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '75',
                '-f', 'webp', 'pipe:1',
            ];
        const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        const out = [];
        let err = '';
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (_) {}
            reject(new Error('Sticker conversion timed out'));
        }, 25000);
        child.stdout.on('data', (d) => out.push(d));
        child.stderr.on('data', (d) => { if (err.length < 1000) err += d.toString(); });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0 || !out.length) return reject(new Error(err || `ffmpeg exited ${code}`));
            resolve(Buffer.concat(out));
        });
        child.stdin.end(inputBuf);
    });
}

async function downloadBuffer(content, mediaType) {
    const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
    const stream = await downloadContentFromMessage(content, mediaType);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

function fmtUptime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}h ${m}m ${rem}s`;
    if (m > 0) return `${m}m ${rem}s`;
    return `${rem}s`;
}

// Pure, zero-global per-user Mini-Bot command handler.
function createMiniBot({ phone, config, authStore, store, getSock, getConnectedAt }) {
    const recentHandled = new Set();

    function getSettings() {
        return authStore.getUser(phone)?.botSettings || {
            prefix: config.botPrefix || '.',
            mode: config.defaultBotMode || 'private',
            autoStatus: false,
            antiDelete: false,
            antiLinkGroups: {},
        };
    }

    function selfJid(sock) {
        const raw = sock?.user?.id || `${phone}@s.whatsapp.net`;
        const clean = String(raw).replace(/:[0-9]+(?=@)/, '');
        return clean.includes('@') ? clean : `${phone}@s.whatsapp.net`;
    }

    function isOwner(msg, sock) {
        if (msg?.key?.fromMe) return true;
        const sender = msg?.key?.participant || msg?.key?.remoteJid || '';
        const sd = digits(sender);
        if (!sd) return false;
        const mySet = new Set([digits(phone), digits(sock?.user?.id), digits(sock?.user?.lid)].filter(Boolean));
        return mySet.has(sd);
    }

    function extractText(inner) {
        if (!inner) return '';
        return (
            inner.conversation ||
            inner.extendedTextMessage?.text ||
            inner.imageMessage?.caption ||
            inner.videoMessage?.caption ||
            ''
        ).trim();
    }

    function getQuotedMessage(inner) {
        const ctx =
            inner?.extendedTextMessage?.contextInfo ||
            inner?.imageMessage?.contextInfo ||
            inner?.videoMessage?.contextInfo ||
            null;
        return ctx?.quotedMessage ? { quoted: ctx.quotedMessage, participant: ctx.participant, stanzaId: ctx.stanzaId } : null;
    }

    async function handleAntiDelete(msg, inner, sock) {
        const settings = getSettings();
        if (!settings.antiDelete) return;
        const proto = inner?.protocolMessage;
        if (!proto || (proto.type !== 0 && proto.type !== 'REVOKE')) return;
        const targetId = proto.key?.id;
        const remoteJid = proto.key?.remoteJid || msg?.key?.remoteJid;
        if (!targetId || !remoteJid) return;
        const orig = store.getMessage(remoteJid, targetId) || store.loadMessage({ id: targetId, remoteJid });
        if (!orig || orig.key?.fromMe) return;
        const origText = messageText(orig) || '[Media / non-text message]';
        const who = orig.pushName || (orig.key?.participant || remoteJid).split('@')[0];
        const where = remoteJid.endsWith('@g.us') ? `Group (${remoteJid.split('@')[0]})` : 'DM';
        await sock.sendMessage(selfJid(sock), {
            text: `🗑️ *Anti-Delete Caught*\n• *From:* ${who}\n• *Chat:* ${where}\n• *Message:* ${origText}`,
        });
    }

    async function handleAntiLink(msg, text, sock) {
        const jid = msg?.key?.remoteJid || '';
        if (!jid.endsWith('@g.us') || msg?.key?.fromMe) return false;
        const settings = getSettings();
        if (!settings.antiLinkGroups?.[jid]) return false;
        if (!/https?:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]+/i.test(text)) return false;
        try {
            const meta = await sock.groupMetadata(jid);
            const sender = msg.key?.participant || '';
            const sd = digits(sender);
            const isAdmin = (meta?.participants || []).some((p) => p.admin && digits(p.id) === sd);
            if (isAdmin) return false;
            await sock.sendMessage(jid, { delete: msg.key });
            await sock.sendMessage(jid, {
                text: `🚫 Group links are not allowed here, @${sd}.`,
                mentions: sender ? [sender] : [],
            });
            return true;
        } catch (_) {
            return false;
        }
    }

    async function onMessage(msg) {
        const sock = getSock();
        if (!sock || !msg?.key) return;
        const msgId = msg.key.id;
        if (msgId) {
            if (recentHandled.has(msgId)) return;
            recentHandled.add(msgId);
            if (recentHandled.size > 400) recentHandled.delete(recentHandled.values().next().value);
        }

        const jid = msg.key.remoteJid || '';
        const settings = getSettings();

        // Auto-view WhatsApp statuses if enabled.
        if (jid === 'status@broadcast') {
            if (settings.autoStatus && !msg.key.fromMe) {
                try { await sock.readMessages([msg.key]); } catch (_) {}
            }
            return;
        }

        const rawMsg = msg.message || {};
        const inner = unwrapMessage(rawMsg);

        // Anti-delete hook runs on revoke frames before text parsing.
        if (inner?.protocolMessage) {
            try { await handleAntiDelete(msg, inner, sock); } catch (_) {}
            return;
        }

        const text = extractText(inner);
        if (!text) return;

        // Anti-link moderation check in groups.
        if (await handleAntiLink(msg, text, sock)) return;

        const prefix = settings.prefix || '.';
        if (!text.startsWith(prefix)) return;

        const owner = isOwner(msg, sock);
        if (settings.mode !== 'public' && !owner) return;

        const body = text.slice(prefix.length).trim();
        if (!body) return;
        const parts = body.split(/\s+/);
        const cmd = parts[0].toLowerCase();
        const arg = body.slice(parts[0].length).trim();

        const reply = (outText, extra = {}) =>
            sock.sendMessage(jid, { text: outText, ...extra }, { quoted: msg });

        try {
            if (cmd === 'ping') {
                const start = Date.now();
                await reply(`🏓 *Pong!* (${Math.max(1, Date.now() - start)} ms)\n⏱️ Session uptime: ${fmtUptime(Date.now() - (getConnectedAt() || Date.now()))}`);
                return;
            }

            if (cmd === 'alive' || cmd === 'up' || cmd === 'uptime') {
                const memMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
                await reply(
                    `⚡ *${config.brandName}* is online!\n` +
                    `• *Node:* ${config.nodeId}\n` +
                    `• *Mode:* ${settings.mode}\n` +
                    `• *Prefix:* \`${prefix}\`\n` +
                    `• *Uptime:* ${fmtUptime(Date.now() - (getConnectedAt() || Date.now()))}\n` +
                    `• *Server RAM:* ${memMB} MB`
                );
                return;
            }

            if (cmd === 'web') {
                const base = config.publicUrl || config.coordinatorUrl || '';
                const url = base ? `${base}/login` : 'Open your June Mini Web URL and log in with your number & password.';
                await reply(`🌐 *Your June Web Dashboard*\n${url}\n\nLog in with:\n• *Number:* ${phone}\n• *Password:* the password you chose while pairing`);
                return;
            }

            if (cmd === 'menu' || cmd === 'help') {
                const p = prefix;
                await reply(
                    `╭━━━〔 *${config.brandName}* 〕━━━╮\n` +
                    `│ Mode: *${settings.mode}*  |  Prefix: *${p}*\n` +
                    `╰━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `*General*\n` +
                    `• ${p}menu — Show this command list\n` +
                    `• ${p}ping — Check response speed\n` +
                    `• ${p}alive — Bot & node status\n` +
                    `• ${p}web — Get your June Web login link\n\n` +
                    `*Media & Privacy*\n` +
                    `• ${p}vv — Reply to a view-once photo/video/voice to recover it\n` +
                    `• ${p}sticker (${p}s) — Reply to photo/video to create a sticker\n\n` +
                    `*Owner Controls*\n` +
                    `• ${p}mode private|public — Who can use commands\n` +
                    `• ${p}prefix <symbol> — Change command prefix\n` +
                    `• ${p}autostatus on|off — Auto-view WhatsApp statuses\n` +
                    `• ${p}antidelete on|off — Save deleted messages to (You)\n\n` +
                    `*Group Admin*\n` +
                    `• ${p}groupinfo — Group details\n` +
                    `• ${p}tagall [msg] — Tag all members\n` +
                    `• ${p}hidetag [msg] — Silent tag all\n` +
                    `• ${p}antilink on|off — Auto-delete group invite links\n` +
                    `• ${p}kick / ${p}promote / ${p}demote — Reply or mention a user`
                );
                return;
            }

            if (cmd === 'mode') {
                if (!owner) return;
                const next = arg.toLowerCase();
                if (next !== 'public' && next !== 'private') {
                    await reply(`Usage: *${prefix}mode private* or *${prefix}mode public* (current: *${settings.mode}*)`);
                    return;
                }
                authStore.updateBotSettings(phone, { mode: next });
                await reply(`✅ Bot mode switched to *${next}*.`);
                return;
            }

            if (cmd === 'prefix') {
                if (!owner) return;
                const next = arg.trim();
                if (!next || next.length > 3 || /\s/.test(next)) {
                    await reply(`Usage: *${prefix}prefix .* (1–3 non-space characters)`);
                    return;
                }
                authStore.updateBotSettings(phone, { prefix: next });
                await reply(`✅ Prefix updated to *${next}*`);
                return;
            }

            if (cmd === 'autostatus') {
                if (!owner) return;
                const next = arg.toLowerCase();
                if (next !== 'on' && next !== 'off') {
                    await reply(`Usage: *${prefix}autostatus on* or *${prefix}autostatus off* (current: *${settings.autoStatus ? 'on' : 'off'}*)`);
                    return;
                }
                authStore.updateBotSettings(phone, { autoStatus: next === 'on' });
                await reply(`✅ Auto status viewer is now *${next.toUpperCase()}*.`);
                return;
            }

            if (cmd === 'antidelete') {
                if (!owner) return;
                const next = arg.toLowerCase();
                if (next !== 'on' && next !== 'off') {
                    await reply(`Usage: *${prefix}antidelete on* or *${prefix}antidelete off* (current: *${settings.antiDelete ? 'on' : 'off'}*)`);
                    return;
                }
                authStore.updateBotSettings(phone, { antiDelete: next === 'on' });
                await reply(`✅ Anti-delete saver is now *${next.toUpperCase()}* (deleted messages forward to your self-chat).`);
                return;
            }

            if (cmd === 'vv') {
                if (!owner) return;
                const q = getQuotedMessage(inner);
                if (!q) {
                    await reply(`Reply to a view-once photo, video, or voice note with *${prefix}vv*.`);
                    return;
                }
                const qInner = unwrapMessage(q.quoted);
                const img = qInner?.imageMessage;
                const vid = qInner?.videoMessage;
                const aud = qInner?.audioMessage;
                if (!img && !vid && !aud) {
                    await reply('❌ Replied message does not contain recoverable photo/video/audio.');
                    return;
                }
                const target = selfJid(sock);
                if (img) {
                    const buf = await downloadBuffer(img, 'image');
                    await sock.sendMessage(target, { image: buf, caption: img.caption || '🔓 View-once recovered' });
                } else if (vid) {
                    const buf = await downloadBuffer(vid, 'video');
                    await sock.sendMessage(target, { video: buf, caption: vid.caption || '🔓 View-once recovered' });
                } else if (aud) {
                    const buf = await downloadBuffer(aud, 'audio');
                    await sock.sendMessage(target, { audio: buf, mimetype: aud.mimetype || 'audio/ogg; codecs=opus', ptt: !!aud.ptt });
                }
                if (jid !== target) await reply('✅ View-once media saved to your self-chat.');
                return;
            }

            if (cmd === 'sticker' || cmd === 's') {
                const q = getQuotedMessage(inner);
                const targetInner = q ? unwrapMessage(q.quoted) : inner;
                const img = targetInner?.imageMessage;
                const vid = targetInner?.videoMessage;
                if (!img && !vid) {
                    await reply(`Send or reply to a photo/short video with *${prefix}sticker*.`);
                    return;
                }
                const buf = await downloadBuffer(img || vid, img ? 'image' : 'video');
                const webp = await toWebpSticker(buf, !!vid);
                await sock.sendMessage(jid, { sticker: webp }, { quoted: msg });
                return;
            }

            // ─── Group commands ───────────────────────────────────────────────
            if (['groupinfo', 'tagall', 'hidetag', 'antilink', 'kick', 'promote', 'demote'].includes(cmd)) {
                if (!jid.endsWith('@g.us')) {
                    await reply('❌ This command only works in group chats.');
                    return;
                }
                const meta = await sock.groupMetadata(jid);
                const participants = meta?.participants || [];

                if (cmd === 'groupinfo') {
                    const admins = participants.filter((p) => p.admin).length;
                    await reply(
                        `👥 *${meta.subject || 'Group'}*\n` +
                        `• *Members:* ${participants.length}\n` +
                        `• *Admins:* ${admins}\n` +
                        `• *Anti-link:* ${settings.antiLinkGroups?.[jid] ? 'ON' : 'OFF'}\n` +
                        (meta.desc ? `\n_${String(meta.desc).slice(0, 300)}_` : '')
                    );
                    return;
                }

                // Admin / owner check for remaining group commands
                const senderDigits = digits(msg.key.participant || '');
                const senderIsAdmin = owner || participants.some((p) => p.admin && digits(p.id) === senderDigits);
                if (!senderIsAdmin) {
                    await reply('❌ Only group admins or the bot owner can run this command.');
                    return;
                }

                if (cmd === 'antilink') {
                    const next = arg.toLowerCase();
                    if (next !== 'on' && next !== 'off') {
                        await reply(`Usage: *${prefix}antilink on* or *${prefix}antilink off*`);
                        return;
                    }
                    const map = { ...(settings.antiLinkGroups || {}), [jid]: next === 'on' };
                    authStore.updateBotSettings(phone, { antiLinkGroups: map });
                    await reply(`✅ Anti-link is now *${next.toUpperCase()}* in this group.`);
                    return;
                }

                if (cmd === 'tagall' || cmd === 'hidetag') {
                    const mentions = participants.map((p) => p.id).filter(Boolean);
                    if (cmd === 'hidetag') {
                        await sock.sendMessage(jid, { text: arg || '📢 Attention everyone!', mentions });
                    } else {
                        const header = arg ? `📢 *${arg}*\n\n` : '📢 *Group Tag*\n\n';
                        const lines = mentions.map((m) => `@${m.split('@')[0]}`).join(' ');
                        await sock.sendMessage(jid, { text: header + lines, mentions });
                    }
                    return;
                }

                if (cmd === 'kick' || cmd === 'promote' || cmd === 'demote') {
                    const ctx = inner?.extendedTextMessage?.contextInfo || {};
                    const targets = [];
                    if (Array.isArray(ctx.mentionedJid) && ctx.mentionedJid.length) targets.push(...ctx.mentionedJid);
                    else if (ctx.participant) targets.push(ctx.participant);
                    if (!targets.length) {
                        await reply(`Reply to or mention a member to *${cmd}*.`);
                        return;
                    }
                    const action = cmd === 'kick' ? 'remove' : cmd;
                    await sock.groupParticipantsUpdate(jid, targets, action);
                    await reply(`✅ Done (${cmd}) for ${targets.map((t) => '@' + t.split('@')[0]).join(', ')}.`, { mentions: targets });
                    return;
                }
            }
        } catch (err) {
            try { await reply(`⚠️ Command error: ${err?.message || 'failed'}`); } catch (_) {}
        }
    }

    return { onMessage };
}

module.exports = { createMiniBot };
