'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { unwrapMessage, messageText, digits } = require('./webchat/webChatText');

const MENU_BANNER_PATH = path.join(__dirname, 'assets', 'menu-banner.jpg');
let cachedMenuBanner = undefined;
function getMenuBannerBuffer() {
    if (cachedMenuBanner !== undefined) return cachedMenuBanner;
    try {
        cachedMenuBanner = fs.existsSync(MENU_BANNER_PATH) ? fs.readFileSync(MENU_BANNER_PATH) : null;
    } catch (_) {
        cachedMenuBanner = null;
    }
    return cachedMenuBanner;
}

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
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const parts = [];
    if (d > 0) parts.push(`${d}d`);
    if (h > 0 || d > 0) parts.push(`${h}h`);
    if (m > 0 || h > 0 || d > 0) parts.push(`${m}m`);
    parts.push(`${rem}s`);
    return parts.join(' ');
}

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

const COMMAND_CATALOG = [
    // General
    { name: 'menu', aliases: ['menulist', 'fullmenu', 'cmds'], category: 'general', desc: 'Show all available commands', usage: 'menu' },
    { name: 'help', aliases: ['commands', 'cmdhelp'], category: 'general', desc: 'Show help for a command or category', usage: 'help [command|category]' },
    { name: 'ping', aliases: ['pong', 'p', 'speed'], category: 'general', desc: 'Check bot response speed', usage: 'ping' },
    { name: 'alive', aliases: ['ali', 'botcheck', 'online'], category: 'general', desc: 'Check if the bot is alive and running', usage: 'alive' },
    { name: 'uptime', aliases: ['up', 'runtime', 'botuptime'], category: 'general', desc: 'Show how long the bot has been running', usage: 'uptime' },
    { name: 'web', aliases: ['dashboard'], category: 'general', desc: 'Get your June Web login link', usage: 'web' },
    // Media & Privacy
    { name: 'vv', aliases: ['viewonce', 'vo', 'rvo'], category: 'media', desc: 'Reveal quoted view-once media to self-chat', usage: 'vv (reply to view-once media)' },
    { name: 'sticker', aliases: ['s'], category: 'media', desc: 'Convert a photo or short video into a sticker', usage: 'sticker (reply to image/video)' },
    // Owner
    { name: 'mode', aliases: ['botmode', 'setmode'], category: 'owner', desc: 'Set bot operating mode (public / private)', usage: 'mode <public|private>' },
    { name: 'setprefix', aliases: ['prefix', 'spre', 'changeprefix'], category: 'owner', desc: 'Change bot command prefix', usage: 'setprefix <symbol>' },
    { name: 'autostatus', aliases: ['autostatusview', 'asv', 'statusview'], category: 'owner', desc: 'Auto-view WhatsApp statuses', usage: 'autostatus <on|off|get>' },
    { name: 'antidelete', aliases: ['adel', 'antidel'], category: 'owner', desc: 'Recover deleted messages to your self-chat', usage: 'antidelete <on|off|status>' },
    // Group
    { name: 'groupinfo', aliases: ['gi', 'ginfo', 'gcinfo'], category: 'group', desc: 'Show group information', usage: 'groupinfo' },
    { name: 'tagall', aliases: ['ta', 'mentionall', 'everyone'], category: 'group', desc: 'Tag all group members', usage: 'tagall [message]' },
    { name: 'hidetag', aliases: ['ht'], category: 'group', desc: 'Silently tag all group members', usage: 'hidetag [message]' },
    { name: 'antilink', aliases: ['al', 'nolink', 'stoplink'], category: 'group', desc: 'Block WhatsApp group invite links', usage: 'antilink <on|off|status>' },
    { name: 'kick', aliases: ['remove', 'out'], category: 'group', desc: 'Kick mentioned or replied members', usage: 'kick @user' },
    { name: 'promote', aliases: [], category: 'group', desc: 'Promote a member to group admin', usage: 'promote @user' },
    { name: 'demote', aliases: [], category: 'group', desc: 'Demote an admin back to member', usage: 'demote @user' },
];

const CATEGORY_ORDER = [
    { key: 'general', menuLabel: 'GENERAL-CMD', title: 'General' },
    { key: 'media', menuLabel: 'MEDIA-CMD', title: 'Media' },
    { key: 'owner', menuLabel: 'OWNER-CMD', title: 'Owner' },
    { key: 'group', menuLabel: 'GROUP-CMD', title: 'Group' },
];

const ALIAS_TO_CANON = new Map();
const CATALOG_BY_NAME = new Map();
for (const entry of COMMAND_CATALOG) {
    CATALOG_BY_NAME.set(entry.name, entry);
    ALIAS_TO_CANON.set(entry.name, entry.name);
    for (const al of entry.aliases) ALIAS_TO_CANON.set(al, entry.name);
}

// Pure, zero-global per-user Mini-Bot command handler (June-X Ultra style + Mathematical Bold Italic Serif font).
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
                    `🗑️ *Anti-Delete*\n` +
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

        // Normal ASCII commands work natively; copy-pasted styled commands are normalized too.
        const rawBody = text.slice(prefix.length).trim();
        if (!rawBody) return;
        const rawParts = rawBody.split(/\s+/);
        const rawCmd = fromSerifBoldItalic(rawParts[0]).toLowerCase();
        const cmd = ALIAS_TO_CANON.get(rawCmd) || rawCmd;
        const arg = rawBody.slice(rawParts[0].length).trim();
        const normArg = fromSerifBoldItalic(arg);
        const normArgs = normArg ? normArg.split(/\s+/) : [];

        const reply = (outText, extra = {}) =>
            sock.sendMessage(jid, { text: toSerifBoldItalic(outText), ...extra }, { quoted: msg });

        const react = (emoji) =>
            sock.sendMessage(jid, { react: { text: emoji, key: msg.key } }).catch(() => {});

        try {
            // ── .ping (June-X Ultra exact edit-in-place latency check) ───────
            if (cmd === 'ping') {
                const start = performance.now();
                const sentMsg = await sock.sendMessage(
                    jid,
                    { text: toSerifBoldItalic('🏓 Ping...') },
                    { quoted: msg },
                );
                const ping = Math.max(1, Math.round(performance.now() - start));
                const speedText = toSerifBoldItalic(`🔹 ${config.brandName} speed: ${ping} ms`);
                if (sentMsg?.key) {
                    await sock.sendMessage(jid, { text: speedText, edit: sentMsg.key }, { quoted: msg });
                } else {
                    await sock.sendMessage(jid, { text: speedText }, { quoted: msg });
                }
                return;
            }

            // ── .alive (June-X Ultra style) ──────────────────────────────────
            if (cmd === 'alive') {
                const uptimeMs = Date.now() - (getConnectedAt() || Date.now());
                const mem = process.memoryUsage();
                const memUsed = (mem.heapUsed / 1024 / 1024).toFixed(1);
                const memTotal = (mem.heapTotal / 1024 / 1024).toFixed(1);
                await reply([
                    'Bot is online.',
                    `⏱️ Uptime: ${fmtUptime(uptimeMs)}`,
                    `☁️ Platform: ${detectPlatform()}`,
                    `🗄️ Memory: ${memUsed} MB / ${memTotal} MB`,
                ].join('\n'));
                return;
            }

            // ── .uptime / .up (June-X Ultra style) ───────────────────────────
            if (cmd === 'uptime') {
                const uptimeMs = Date.now() - (getConnectedAt() || Date.now());
                const mem = process.memoryUsage();
                const memUsed = (mem.heapUsed / 1024 / 1024).toFixed(1);
                const memTotal = (mem.heapTotal / 1024 / 1024).toFixed(1);
                await reply([
                    `⏰ Running on *✓${detectPlatform()}✓* for:`,
                    `  *${fmtUptime(uptimeMs)}*`,
                    `💾 *Memory:* ${memUsed}MB / ${memTotal}MB`,
                ].join('\n'));
                return;
            }

            // ── .web ─────────────────────────────────────────────────────────
            if (cmd === 'web') {
                const base = config.publicUrl || config.coordinatorUrl || '';
                const url = base ? `${base}/login` : 'Open your June Web URL and log in with your number & password.';
                await reply(
                    `🌐 *June Web Dashboard*\n\n` +
                    `${url}\n\n` +
                    `• *Number:* ${phone}\n` +
                    `• *Password:* the password you chose while pairing`
                );
                return;
            }

            // ── .menu (June-X Ultra exact header & category boxes) ───────────
            if (cmd === 'menu') {
                const msgTsMs = msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now();
                const diff = Date.now() - msgTsMs;
                const speed = (diff > 0 && diff < 60000) ? diff : 1;
                const ownerName = sock?.user?.name || phone;
                const totalMem = os.totalmem();
                const botMem = process.memoryUsage().rss;
                const sysUsed = totalMem - os.freemem();

                const readmore = String.fromCharCode(8206).repeat(4001);

                let out = `┏━━❐◈  ${config.brandName} ◈\n`;
                out += `┃ *Prefix:* [ ${prefix} ]\n`;
                out += `┃ *Owner:* ${ownerName}\n`;
                out += `┃ *Mode:* ${settings.mode}\n`;
                out += `┃ *Platform:* ${detectPlatform()}\n`;
                out += `┃ *Speed:* ${speed} ms\n`;
                out += `┃ *Uptime:* ${fmtUptime(Date.now() - (getConnectedAt() || Date.now()))}\n`;
                out += `┃ *Usage:* ${formatMemory(botMem)} of ${formatMemory(totalMem)}\n`;
                out += `┃ *RAM:* ${progressBar(sysUsed, totalMem)}\n`;
                out += `┃ *Commands:* ${COMMAND_CATALOG.length}\n`;
                out += `┗❐\n${readmore}\n`;

                for (const cat of CATEGORY_ORDER) {
                    const cmds = COMMAND_CATALOG.filter((c) => c.category === cat.key);
                    if (!cmds.length) continue;
                    out += `┏━━❐◈  ${cat.menuLabel} ◈\n`;
                    for (const c of cmds) out += `┃◈${c.name}\n`;
                    out += `┗❐\n\n`;
                }
                out += `> ${config.brandName}`;
                const styledMenu = toSerifBoldItalic(out);
                const banner = getMenuBannerBuffer();
                if (banner) {
                    try {
                        await sock.sendMessage(jid, { image: banner, caption: styledMenu }, { quoted: msg });
                        return;
                    } catch (_) {
                        // Fall back to text-only menu if image upload fails
                    }
                }
                await sock.sendMessage(jid, { text: styledMenu }, { quoted: msg });
                return;
            }

            // ── .help [command|category] (June-X Ultra style) ────────────────
            if (cmd === 'help') {
                const wanted = normArgs[0] ? normArgs[0].toLowerCase().replace(/^\.+/, '') : '';
                if (wanted) {
                    const resolved = ALIAS_TO_CANON.get(wanted);
                    const entry = resolved ? CATALOG_BY_NAME.get(resolved) : null;
                    if (entry) {
                        const lines = [
                            `*${prefix}${entry.name}*`,
                            entry.desc,
                            '',
                            `*Usage:* ${prefix}${entry.usage}`,
                        ];
                        if (entry.aliases.length) {
                            lines.push(`*Aliases:* ${entry.aliases.map((a) => prefix + a).join(', ')}`);
                        }
                        await reply(lines.join('\n'));
                        return;
                    }
                    const cat = CATEGORY_ORDER.find((c) => c.key === wanted || c.title.toLowerCase() === wanted);
                    if (cat) {
                        const list = COMMAND_CATALOG.filter((c) => c.category === cat.key);
                        const lines = [
                            `${cat.title} commands`,
                            `Use ${prefix}help <command> to see how to use a command.`,
                            '',
                            ...list.map((c) => `${prefix}${c.name} - ${c.desc}`),
                        ];
                        await reply(lines.join('\n'));
                        return;
                    }
                    await reply(`No command or category found for: ${wanted}\nUse ${prefix}menu to see all commands.`);
                    return;
                }

                const lines = [
                    `Commands (${COMMAND_CATALOG.length})`,
                    `Use ${prefix}help <command> to see how to use a command.`,
                    `Use ${prefix}help <category> to see one category only.`,
                    '',
                ];
                for (const cat of CATEGORY_ORDER) {
                    const list = COMMAND_CATALOG.filter((c) => c.category === cat.key);
                    lines.push(`${cat.title}:`);
                    for (const c of list) lines.push(`${prefix}${c.name} - ${c.desc}`);
                    lines.push('');
                }
                await reply(lines.join('\n').trim());
                return;
            }

            // ── .mode (June-X Ultra style) ───────────────────────────────────
            if (cmd === 'mode') {
                if (!owner) return;
                const rawMode = (normArgs[0] || '').toLowerCase();
                if (!rawMode) {
                    await reply(
                        `🤖 *Bot Mode*\n\n` +
                        `Current Mode: *${settings.mode.toUpperCase()}*\n\n` +
                        `*Available Modes:*\n` +
                        `  🌐 *${prefix}mode public*  — everyone can use commands (groups & DMs)\n` +
                        `  🔒 *${prefix}mode private* — only owner can use commands`
                    );
                    return;
                }
                const modeAliases = { pub: 'public', priv: 'private', silent: 'private', restricted: 'private' };
                const next = modeAliases[rawMode] || rawMode;
                if (next !== 'public' && next !== 'private') {
                    await reply(`❌ *Invalid mode:* _${rawMode}_\n\nChoose one of: *public, private*`);
                    return;
                }
                if (next === settings.mode) {
                    await reply(`ℹ️ Bot is already in *${settings.mode.toUpperCase()}* mode.`);
                    return;
                }
                authStore.updateBotSettings(phone, { mode: next });
                const icon = next === 'public' ? '🌐' : '🔒';
                const desc = next === 'public'
                    ? 'Everyone can use commands in groups and DMs.'
                    : 'Only owner can use commands.';
                await reply(`${icon} *Bot mode changed to ${next.toUpperCase()}*\n\n${desc}`);
                return;
            }

            // ── .setprefix / .prefix (June-X Ultra style) ────────────────────
            if (cmd === 'setprefix') {
                if (!owner) return;
                const next = (normArgs[0] || '').trim();
                if (!next) {
                    await reply(
                        `📌 Current prefix: ${prefix}\n\n` +
                        `Usage: ${prefix}setprefix <new prefix>`
                    );
                    return;
                }
                const charLen = Array.from(next).length;
                if (charLen > 3 || /\s/.test(next)) {
                    await reply('❌ Prefix must be 1-3 characters long!');
                    return;
                }
                authStore.updateBotSettings(phone, { prefix: next });
                await reply(`✅ Prefix changed to: ${next}\n\nNew command format: ${next}command`);
                return;
            }

            // ── .autostatus / .autostatusview (June-X Ultra style) ───────────
            if (cmd === 'autostatus') {
                if (!owner) return;
                const opt = (normArgs[0] || '').toLowerCase();
                const statusLine = `👁️ Auto Status View: *${settings.autoStatus ? '✅ ON' : '❌ OFF'}*`;
                if (!opt) {
                    await reply(
                        `${statusLine}\n` +
                        ` ✧ ${prefix}autostatus on\n` +
                        ` ✧ ${prefix}autostatus off\n` +
                        ` ✧ ${prefix}autostatus get`
                    );
                    return;
                }
                if (opt === 'get' || opt === 'status') {
                    await reply(statusLine);
                    return;
                }
                if (opt === 'on') {
                    authStore.updateBotSettings(phone, { autoStatus: true });
                    await reply('👁️ *Auto Status View turned ON*');
                    return;
                }
                if (opt === 'off') {
                    authStore.updateBotSettings(phone, { autoStatus: false });
                    await reply('👁️ *Auto Status View turned OFF*');
                    return;
                }
                await reply(`⚠️ Use ${prefix}autostatus <on/off/get>`);
                return;
            }

            // ── .antidelete (June-X Ultra style) ─────────────────────────────
            if (cmd === 'antidelete') {
                if (!owner) return;
                const sub = (normArgs[0] || '').toLowerCase();
                const usage = `${prefix}antidelete on | off | status`;
                if (!sub || sub === 'status') {
                    await reply(`🗑️ Anti-Delete: *${settings.antiDelete ? '✅ ON' : '❌ OFF'}*\n\n${usage}`);
                    return;
                }
                if (sub === 'on') {
                    authStore.updateBotSettings(phone, { antiDelete: true });
                    await reply('🗑️ Anti-Delete is *ON*. Deleted msgs go to your self-chat.');
                    return;
                }
                if (sub === 'off') {
                    authStore.updateBotSettings(phone, { antiDelete: false });
                    await reply('🗑️ Anti-Delete set to *OFF*.');
                    return;
                }
                await reply(`⚠️ Usage: ${usage}`);
                return;
            }

            // ── .vv / .viewonce (June-X Ultra style) ─────────────────────────
            if (cmd === 'vv') {
                if (!owner) return;
                const q = getQuotedMessage(inner);
                if (!q) {
                    await reply(`Reply to a view-once image, video, or audio message with ${prefix}vv, ${prefix}vo, or ${prefix}rvo.`);
                    return;
                }
                const qInner = unwrapMessage(q.quoted);
                const img = qInner?.imageMessage;
                const vid = qInner?.videoMessage;
                const aud = qInner?.audioMessage;
                if (!img && !vid && !aud) {
                    await reply(`Reply to a view-once image, video, or audio message with ${prefix}vv, ${prefix}vo, or ${prefix}rvo.`);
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
                if (jid !== target) await reply('✅ View-once media sent to your self-chat.');
                return;
            }

            // ── .sticker / .s ────────────────────────────────────────────────
            if (cmd === 'sticker') {
                const q = getQuotedMessage(inner);
                const targetInner = q ? unwrapMessage(q.quoted) : inner;
                const img = targetInner?.imageMessage;
                const vid = targetInner?.videoMessage;
                if (!img && !vid) {
                    await reply(`Send or reply to a photo or short video with ${prefix}sticker.`);
                    return;
                }
                const buf = await downloadBuffer(img || vid, img ? 'image' : 'video');
                const webp = await toWebpSticker(buf, !!vid);
                await sock.sendMessage(jid, { sticker: webp }, { quoted: msg });
                return;
            }

            // ── Group commands (June-X Ultra exact styles) ───────────────────
            if (['groupinfo', 'tagall', 'hidetag', 'antilink', 'kick', 'promote', 'demote'].includes(cmd)) {
                if (!jid.endsWith('@g.us')) {
                    await reply('❌ This command can only be used in groups.');
                    return;
                }
                const meta = await sock.groupMetadata(jid);
                const participants = meta?.participants || [];

                if (cmd === 'groupinfo') {
                    const admins = participants.filter((p) => p.admin === 'admin' || p.admin === 'superadmin');
                    let info = `📋 *GROUP INFORMATION*\n\n`;
                    info += `🏷️ Name: ${meta.subject || 'Group'}\n`;
                    info += `🆔 ID: ${meta.id || jid}\n`;
                    info += `👥 Members: ${participants.length}\n`;
                    info += `👑 Admins: ${admins.length}\n`;
                    info += `📝 Description: ${meta.desc ? String(meta.desc).slice(0, 300) : 'No description'}\n`;
                    info += `🔒 Restricted: ${meta.restrict ? 'Yes' : 'No'}\n`;
                    info += `📢 Announce: ${meta.announce ? 'Yes' : 'No'}\n`;
                    if (meta.creation) {
                        info += `📅 Created: ${new Date(meta.creation * 1000).toLocaleDateString()}\n`;
                    }
                    info += `🔗 Antilink: ${settings.antiLinkGroups?.[jid] ? 'ON' : 'OFF'}\n`;
                    if (admins.length) {
                        info += `\n👑 *Admins:*\n`;
                        admins.forEach((a, i) => {
                            info += `${i + 1}. @${String(a.id || '').split('@')[0]}\n`;
                        });
                    }
                    await reply(info.trim(), { mentions: admins.map((a) => a.id).filter(Boolean) });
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
                    const sub = (normArgs[0] || '').toLowerCase();
                    const isOn = !!settings.antiLinkGroups?.[jid];
                    if (!sub || sub === 'status') {
                        await reply(
                            `🔗 *Antilink*\n` +
                            `Status: *${isOn ? '✅ ON' : '❌ OFF'}* | Action: *🗑️ Delete message*\n\n` +
                            `${prefix}antilink on | off | status`
                        );
                        return;
                    }
                    if (sub === 'on') {
                        if (isOn) { await reply('ℹ️ Antilink is already *ON*.'); return; }
                        authStore.updateBotSettings(phone, { antiLinkGroups: { ...(settings.antiLinkGroups || {}), [jid]: true } });
                        await react('✅');
                        await reply('🔗 *Antilink ON* ✅\nAction: *delete*');
                        return;
                    }
                    if (sub === 'off') {
                        authStore.updateBotSettings(phone, { antiLinkGroups: { ...(settings.antiLinkGroups || {}), [jid]: false } });
                        await react('❌');
                        await reply('🔗 *Antilink OFF* ❌\nLinks are now allowed in this group.');
                        return;
                    }
                    await reply(`⚠️ Usage: ${prefix}antilink on | off | status`);
                    return;
                }

                if (cmd === 'tagall') {
                    const message = arg || 'Everyone!';
                    const mentions = participants.map((p) => p.id).filter(Boolean);
                    let out = `📢 *GROUP ANNOUNCEMENT*\n\n`;
                    out += `${message}\n\n`;
                    out += `👥 Tagged Members:\n`;
                    mentions.forEach((m, i) => { out += `${i + 1}. @${m.split('@')[0]}\n`; });
                    await reply(out.trim(), { mentions });
                    return;
                }

                if (cmd === 'hidetag') {
                    const mentions = participants.map((p) => p.id).filter(Boolean);
                    await sock.sendMessage(jid, { text: toSerifBoldItalic(arg || '📢 Attention everyone!'), mentions });
                    return;
                }

                if (cmd === 'kick' || cmd === 'promote' || cmd === 'demote') {
                    const ctx = inner?.extendedTextMessage?.contextInfo || {};
                    const targets = [];
                    if (Array.isArray(ctx.mentionedJid) && ctx.mentionedJid.length) targets.push(...ctx.mentionedJid);
                    else if (ctx.participant) targets.push(ctx.participant);
                    if (!targets.length) {
                        await reply(`👤 Mention or reply to the user you want to ${cmd}.`);
                        return;
                    }
                    const action = cmd === 'kick' ? 'remove' : cmd;
                    await sock.groupParticipantsUpdate(jid, targets, action);
                    const tags = targets.map((t) => '@' + t.split('@')[0]).join(', ');
                    if (cmd === 'kick') await reply(`✅ Removed ${tags} from the group.`, { mentions: targets });
                    else if (cmd === 'promote') await reply(`👑 Promoted ${tags} to group admin.`, { mentions: targets });
                    else await reply(`⬇️ Demoted ${tags} from group admin.`, { mentions: targets });
                    return;
                }
            }
        } catch (err) {
            try { await reply(`❌ Error: ${err?.message || 'failed'}`); } catch (_) {}
        }
    }

    return { onMessage };
}

module.exports = { createMiniBot, toSerifBoldItalic, fromSerifBoldItalic, COMMAND_CATALOG };
