'use strict';

const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { unwrapMessage, messageText, digits } = require('./webchat/webChatText');

const NORMAL_LOWER = 'abcdefghijklmnopqrstuvwxyz';
const NORMAL_UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SERIF_BI_LOWER = [...'𝒂𝒃𝒄𝒅𝒆𝒇𝒈𝒉𝒊𝒋𝒌𝒍𝒎𝒏𝒐𝒑𝒒𝒓𝒔𝒕𝒖𝒗𝒘𝒙𝒚𝒛'];
const SERIF_BI_UPPER = [...'𝑨𝑩𝑪𝑫𝑬𝑭𝑮𝑯𝑰𝑱𝑲𝑳𝑴𝑵𝑶𝑷𝑸𝑹𝑺𝑻𝑼𝑽𝑾𝑿𝒀𝒁'];

const SERIF_TO_ASCII = new Map();
for (let i = 0; i < 26; i++) {
    SERIF_TO_ASCII.set(SERIF_BI_LOWER[i], NORMAL_LOWER[i]);
    SERIF_TO_ASCII.set(SERIF_BI_UPPER[i], NORMAL_UPPER[i]);
}

// Keep URLs, @mentions, JIDs/emails, and code spans plain ASCII so links remain clickable
// and WhatsApp @tags still notify people.
const PRESERVE_RE =
    /```[\s\S]*?```|`[^`\n]+`|https?:\/\/[^\s]+|www\.[^\s]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|@[A-Za-z0-9_][\w.-]*/g;

function convertToSerifBoldItalic(segment) {
    let out = '';
    for (const ch of segment) {
        const l = NORMAL_LOWER.indexOf(ch);
        if (l !== -1) { out += SERIF_BI_LOWER[l]; continue; }
        const u = NORMAL_UPPER.indexOf(ch);
        if (u !== -1) { out += SERIF_BI_UPPER[u]; continue; }
        out += ch;
    }
    return out;
}

function toSerifBoldItalic(text) {
    if (typeof text !== 'string' || !text) return text;
    let out = '';
    let last = 0;
    let m;
    PRESERVE_RE.lastIndex = 0;
    while ((m = PRESERVE_RE.exec(text)) !== null) {
        out += convertToSerifBoldItalic(text.slice(last, m.index));
        out += m[0];
        last = m.index + m[0].length;
    }
    out += convertToSerifBoldItalic(text.slice(last));
    return out;
}

// Normalize copy-pasted Mathematical Bold Italic Serif command text back to plain ASCII.
function fromSerifBoldItalic(text) {
    if (typeof text !== 'string' || !text) return '';
    let out = '';
    for (const ch of text) {
        out += SERIF_TO_ASCII.get(ch) || ch;
    }
    return out;
}

const DIVIDER = '━━━━━━━━━━━━━━━';

function formatMemory(bytes) {
    const gb = bytes / (1024 * 1024 * 1024);
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function progressBar(used, total, size = 10) {
    const ratio = total > 0 ? Math.min(1, Math.max(0, used / total)) : 0;
    const filled = Math.round(ratio * size);
    const pct = Math.round(ratio * 100);
    return `${'▓'.repeat(filled)}${'░'.repeat(size - filled)} ${pct}%`;
}

function detectPlatform() {
    if (process.env.RENDER) return 'Render';
    if (process.env.PTERODACTYL || process.env.SERVER_IP || process.env.P_SERVER_UUID) return 'Pterodactyl';
    if (process.env.RAILWAY_ENVIRONMENT) return 'Railway';
    if (process.env.HEROKU_APP_NAME) return 'Heroku';
    const p = os.platform();
    if (p === 'linux') return 'Linux';
    if (p === 'darwin') return 'macOS';
    if (p === 'win32') return 'Windows';
    return p;
}

function statusPanel({ icon, title, statusText, isOn, desc, usages }) {
    const badge = statusText || (isOn ? '✅ ON' : '❌ OFF');
    const lines = [
        `${icon} *${title}*`,
        DIVIDER,
        `📌 Status: *${badge}*`,
        '',
        desc,
        '',
        '*Commands Usage:*',
        ...usages.map((u) => `  ${u}`),
    ];
    return lines.join('\n');
}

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
            text:
                toSerifBoldItalic(
                    `🗑️ *Anti-Delete Caught*\n${DIVIDER}\n` +
                    `• *From:* ${who}\n` +
                    `• *Chat:* ${where}\n` +
                    `• *Message:* `
                ) + origText,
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
                text: toSerifBoldItalic(`🚫 Group links are not allowed here, @${sd}.`),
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

        // Normal ASCII commands work natively; also normalize copy-pasted styled letters.
        const rawBody = text.slice(prefix.length).trim();
        if (!rawBody) return;
        const rawParts = rawBody.split(/\s+/);
        const cmd = fromSerifBoldItalic(rawParts[0]).toLowerCase();
        const arg = rawBody.slice(rawParts[0].length).trim();
        const normArg = fromSerifBoldItalic(arg);

        const reply = (outText, extra = {}) =>
            sock.sendMessage(jid, { text: toSerifBoldItalic(outText), ...extra }, { quoted: msg });

        try {
            if (cmd === 'ping') {
                const msgTsMs = msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now();
                const speed = Math.max(1, Math.min(9999, Math.abs(Date.now() - msgTsMs) < 60000 ? Math.max(1, Date.now() - msgTsMs) : 1));
                await reply(`🏓 *Pong!* ${speed} ms · Uptime: ${fmtUptime(Date.now() - (getConnectedAt() || Date.now()))}`);
                return;
            }

            if (cmd === 'alive' || cmd === 'up' || cmd === 'uptime') {
                const memMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
                await reply(
                    `⚡ *${config.brandName}*\n${DIVIDER}\n` +
                    `📌 Status: *✅ ONLINE*\n` +
                    `• *Node:* ${config.nodeId}\n` +
                    `• *Mode:* ${settings.mode}\n` +
                    `• *Prefix:* ${prefix}\n` +
                    `• *Uptime:* ${fmtUptime(Date.now() - (getConnectedAt() || Date.now()))}\n` +
                    `• *RAM:* ${memMB} MB`
                );
                return;
            }

            if (cmd === 'web') {
                const base = config.publicUrl || config.coordinatorUrl || '';
                const url = base ? `${base}/login` : 'Open your June Web URL and log in with your number & password.';
                await reply(
                    `🌐 *June Web Dashboard*\n${DIVIDER}\n` +
                    `${url}\n\n` +
                    `• *Number:* ${phone}\n` +
                    `• *Password:* the password you chose while pairing`
                );
                return;
            }

            if (cmd === 'menu' || cmd === 'menulist' || cmd === 'cmds') {
                const msgTsMs = msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now();
                const speed = Math.max(1, Math.abs(Date.now() - msgTsMs) < 60000 ? Math.max(1, Date.now() - msgTsMs) : 1);
                const ownerName = sock?.user?.name || phone;
                const totalMem = os.totalmem();
                const botMem = process.memoryUsage().rss;
                const sysUsed = totalMem - os.freemem();
                const sections = [
                    { label: 'GENERAL-CMD', cmds: ['menu', 'help', 'ping', 'alive', 'web'] },
                    { label: 'MEDIA-CMD', cmds: ['vv', 'sticker'] },
                    { label: 'OWNER-CMD', cmds: ['mode', 'prefix', 'autostatus', 'antidelete'] },
                    { label: 'GROUP-CMD', cmds: ['groupinfo', 'tagall', 'hidetag', 'antilink', 'kick', 'promote', 'demote'] },
                ];
                const totalCmds = sections.reduce((sum, s) => sum + s.cmds.length, 0);

                let out = `┏━━❐◈  ${config.brandName} ◈\n`;
                out += `┃ *Prefix:* [ ${prefix} ]\n`;
                out += `┃ *Owner:* ${ownerName}\n`;
                out += `┃ *Mode:* ${settings.mode}\n`;
                out += `┃ *Platform:* ${detectPlatform()}\n`;
                out += `┃ *Node:* ${config.nodeId}\n`;
                out += `┃ *Speed:* ${speed} ms\n`;
                out += `┃ *Uptime:* ${fmtUptime(Date.now() - (getConnectedAt() || Date.now()))}\n`;
                out += `┃ *Usage:* ${formatMemory(botMem)} of ${formatMemory(totalMem)}\n`;
                out += `┃ *RAM:* ${progressBar(sysUsed, totalMem)}\n`;
                out += `┃ *Commands:* ${totalCmds}\n`;
                out += `┗❐\n\n`;

                for (const sec of sections) {
                    out += `┏━━❐◈  ${sec.label} ◈\n`;
                    for (const c of sec.cmds) out += `┃◈${c}\n`;
                    out += `┗❐\n\n`;
                }
                out += `> Type ${prefix}help for command descriptions`;
                await reply(out);
                return;
            }

            if (cmd === 'help') {
                const p = prefix;
                await reply(
                    `📖 *${config.brandName} Help*\n${DIVIDER}\n` +
                    `📌 Mode: *${settings.mode}*  |  Prefix: *${p}*\n\n` +
                    `*General*\n` +
                    `  ${p}menu — Compact command menu\n` +
                    `  ${p}help — Detailed command guide\n` +
                    `  ${p}ping — Check response speed\n` +
                    `  ${p}alive — Bot & node status\n` +
                    `  ${p}web — June Web login link\n\n` +
                    `*Media & Privacy*\n` +
                    `  ${p}vv — Recover view-once media\n` +
                    `  ${p}sticker (${p}s) — Convert photo/video to sticker\n\n` +
                    `*Owner Controls*\n` +
                    `  ${p}mode private|public — Who can use commands\n` +
                    `  ${p}prefix <symbol> — Change command prefix\n` +
                    `  ${p}autostatus on|off — Auto-view statuses\n` +
                    `  ${p}antidelete on|off — Save deleted messages\n\n` +
                    `*Group Admin*\n` +
                    `  ${p}groupinfo — Group details\n` +
                    `  ${p}tagall [msg] — Tag all members\n` +
                    `  ${p}hidetag [msg] — Silent tag all\n` +
                    `  ${p}antilink on|off — Auto-delete group links\n` +
                    `  ${p}kick / ${p}promote / ${p}demote — Manage members`
                );
                return;
            }

            if (cmd === 'mode') {
                if (!owner) return;
                const next = normArg.toLowerCase();
                if (next !== 'public' && next !== 'private') {
                    await reply(statusPanel({
                        icon: '🔐',
                        title: 'Bot Mode',
                        statusText: settings.mode === 'public' ? '🌍 PUBLIC' : '🔒 PRIVATE',
                        desc: 'Controls who can run bot commands',
                        usages: [
                            `${prefix}mode private — owner only`,
                            `${prefix}mode public — everyone`,
                        ],
                    }));
                    return;
                }
                authStore.updateBotSettings(phone, { mode: next });
                await reply(`✅ *Bot Mode* switched to *${next.toUpperCase()}*.`);
                return;
            }

            if (cmd === 'prefix') {
                if (!owner) return;
                const next = normArg.trim();
                if (!next || next.length > 3 || /\s/.test(next)) {
                    await reply(statusPanel({
                        icon: '⚙️',
                        title: 'Command Prefix',
                        statusText: prefix,
                        desc: 'Changes the symbol before every command (1-3 characters)',
                        usages: [
                            `${prefix}prefix . — default dot`,
                            `${prefix}prefix ! — exclamation mark`,
                        ],
                    }));
                    return;
                }
                authStore.updateBotSettings(phone, { prefix: next });
                await reply(`✅ *Prefix* updated to *${next}*`);
                return;
            }

            if (cmd === 'autostatus') {
                if (!owner) return;
                const next = normArg.toLowerCase();
                if (next !== 'on' && next !== 'off') {
                    await reply(statusPanel({
                        icon: '👁️',
                        title: 'Auto Status View',
                        isOn: !!settings.autoStatus,
                        desc: 'Automatically views incoming WhatsApp statuses',
                        usages: [
                            `${prefix}autostatus on  — activate`,
                            `${prefix}autostatus off — deactivate`,
                        ],
                    }));
                    return;
                }
                authStore.updateBotSettings(phone, { autoStatus: next === 'on' });
                await reply(`✅ *Auto Status* is now *${next.toUpperCase()}*.`);
                return;
            }

            if (cmd === 'antidelete') {
                if (!owner) return;
                const next = normArg.toLowerCase();
                if (next !== 'on' && next !== 'off') {
                    await reply(statusPanel({
                        icon: '🗑️',
                        title: 'Anti-Delete',
                        isOn: !!settings.antiDelete,
                        desc: 'Forwards deleted messages to your self-chat',
                        usages: [
                            `${prefix}antidelete on  — activate`,
                            `${prefix}antidelete off — deactivate`,
                        ],
                    }));
                    return;
                }
                authStore.updateBotSettings(phone, { antiDelete: next === 'on' });
                await reply(`✅ *Anti-Delete* is now *${next.toUpperCase()}* (deleted messages forward to your self-chat).`);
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
                    await reply('❌ Replied message does not contain recoverable photo, video, or audio.');
                    return;
                }
                const target = selfJid(sock);
                if (img) {
                    const buf = await downloadBuffer(img, 'image');
                    await sock.sendMessage(target, { image: buf, caption: img.caption || toSerifBoldItalic('🔓 View-once recovered') });
                } else if (vid) {
                    const buf = await downloadBuffer(vid, 'video');
                    await sock.sendMessage(target, { video: buf, caption: vid.caption || toSerifBoldItalic('🔓 View-once recovered') });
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
                    await reply(`Send or reply to a photo or short video with *${prefix}sticker*.`);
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
                        `👥 *${meta.subject || 'Group'}*\n${DIVIDER}\n` +
                        `• *Members:* ${participants.length}\n` +
                        `• *Admins:* ${admins}\n` +
                        `• *Anti-Link:* ${settings.antiLinkGroups?.[jid] ? '✅ ON' : '❌ OFF'}` +
                        (meta.desc ? `\n\n_${String(meta.desc).slice(0, 300)}_` : '')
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
                    const next = normArg.toLowerCase();
                    if (next !== 'on' && next !== 'off') {
                        await reply(statusPanel({
                            icon: '🔗',
                            title: 'Anti-Link',
                            isOn: !!settings.antiLinkGroups?.[jid],
                            desc: 'Auto-deletes WhatsApp group invite links from non-admins',
                            usages: [
                                `${prefix}antilink on  — activate`,
                                `${prefix}antilink off — deactivate`,
                            ],
                        }));
                        return;
                    }
                    const map = { ...(settings.antiLinkGroups || {}), [jid]: next === 'on' };
                    authStore.updateBotSettings(phone, { antiLinkGroups: map });
                    await reply(`✅ *Anti-Link* is now *${next.toUpperCase()}* in this group.`);
                    return;
                }

                if (cmd === 'tagall' || cmd === 'hidetag') {
                    const mentions = participants.map((p) => p.id).filter(Boolean);
                    if (cmd === 'hidetag') {
                        await sock.sendMessage(jid, { text: toSerifBoldItalic(arg || '📢 Attention everyone!'), mentions });
                    } else {
                        const header = arg ? `📢 *${arg}*\n\n` : '📢 *Group Tag*\n\n';
                        const lines = mentions.map((m) => `@${m.split('@')[0]}`).join(' ');
                        await sock.sendMessage(jid, { text: toSerifBoldItalic(header) + lines, mentions });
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
                    await reply(`✅ Done (*${cmd}*) for ${targets.map((t) => '@' + t.split('@')[0]).join(', ')}.`, { mentions: targets });
                    return;
                }
            }
        } catch (err) {
            try { await reply(`⚠️ Command error: ${err?.message || 'failed'}`); } catch (_) {}
        }
    }

    return { onMessage };
}

module.exports = { createMiniBot, toSerifBoldItalic, fromSerifBoldItalic };
