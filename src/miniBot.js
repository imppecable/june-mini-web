'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { unwrapMessage, messageText, digits } = require('./webchat/webChatText');
const { handleAppStateCommand } = require('./miniBotAppState');
const { resolvePlayAudio, resolveJunexMedia, resolveVideo, resolveLyrics, safePlayTitle, fetchProfilePicture } = require('./miniBotMedia');
const { readAbout, writeAbout, parseDuration, humanDuration, MAX_LEN: ABOUT_MAX_LEN, DEFAULT_DURATION_SEC } = require('./miniBotAbout');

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

const ANTICALL_PRESETS = [
    { id: 1, emoji: '📵', message: "Sorry, I don't accept WhatsApp calls. Please send a message." },
    { id: 2, emoji: '💬', message: "I'm currently unavailable. Kindly text me instead." },
    { id: 3, emoji: '🚫', message: 'Calls are disabled. Please chat with me here.' },
    { id: 4, emoji: '🤖', message: "This account doesn't accept calls. Send a message to continue." },
    { id: 5, emoji: '🌙', message: "Do Not Disturb. I'll reply when available." },
];

const AUTOREAD_MODES = ['off', 'pm', 'gc', 'all', 'contacts'];
const AUTOREAD_LABELS = {
    off: '❌ Auto-read: off',
    pm: '📩 Auto-read: pm',
    gc: '💬 Auto-read: gc',
    all: '✅ Auto-read: all',
    contacts: '👥 Auto-read: contacts',
};

const READMORE = String.fromCharCode(8206).repeat(4001);

// ── Mathematical Bold Italic Serif font converter ────────────────────────────
// Matches June-X Ultra's `serifbolditalic` style (U+1D468..U+1D481 uppercase,
// U+1D482..U+1D49B lowercase). Preserves URLs, @mentions, JIDs, code spans,
// numbers, punctuation, emojis, and WhatsApp markdown (*, _, ~).
const UPPER_BI = Array.from('𝑨𝑩𝑪𝑫𝑬𝑭𝑮𝑯𝑰𝑱𝑲𝑳𝑴𝑵𝑶𝑷𝑸𝑹𝑺𝑻𝑼𝑽𝑾𝑿𝒀𝒁');
const LOWER_BI = Array.from('𝒂𝒃𝒄𝒅𝒆𝒇𝒈𝒉𝒊𝒋𝒌𝒍𝒎𝒏𝒐𝒑𝒒𝒓𝒔𝒕𝒖𝒗𝒘𝒙𝒚𝒛');

const PROTECTED_TOKEN_RE = /(```[\s\S]*?```|`[^`\n]+`|https?:\/\/\S+|www\.\S+|@\S+|\S+@(?:s\.whatsapp\.net|g\.us|lid|newsletter|broadcast))/gi;

function convertWordToSerifBoldItalic(str) {
    let out = '';
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code >= 65 && code <= 90) out += UPPER_BI[code - 65];
        else if (code >= 97 && code <= 122) out += LOWER_BI[code - 97];
        else out += str[i];
    }
    return out;
}

function toSerifBoldItalic(text) {
    if (typeof text !== 'string' || !text) return text;
    let out = '';
    let last = 0;
    PROTECTED_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = PROTECTED_TOKEN_RE.exec(text)) !== null) {
        if (m.index > last) out += convertWordToSerifBoldItalic(text.slice(last, m.index));
        out += m[0];
        last = m.index + m[0].length;
    }
    if (last < text.length) out += convertWordToSerifBoldItalic(text.slice(last));
    return out;
}

// Reverse-map Mathematical Bold Italic Serif back to plain ASCII so even if a
// user copy-pastes a styled command from .menu/.help, it still triggers cleanly
// while normal ASCII commands remain the standard input.
function fromSerifBoldItalic(text) {
    if (typeof text !== 'string' || !text) return '';
    let out = '';
    for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (cp >= 0x1D468 && cp <= 0x1D481) out += String.fromCharCode(65 + (cp - 0x1D468));
        else if (cp >= 0x1D482 && cp <= 0x1D49B) out += String.fromCharCode(97 + (cp - 0x1D482));
        else out += ch;
    }
    return out;
}

// ── Single source of truth for all Mini-Bot commands ─────────────────────────
const COMMAND_CATALOG = [
    // GENERAL-CMD
    {
        name: 'menu',
        aliases: ['menulist', 'fullmenu', 'cmds'],
        category: 'general',
        usage: '{p}menu',
        desc: 'Show the full bot command menu',
    },
    {
        name: 'help',
        aliases: ['commands', 'cmdhelp'],
        category: 'general',
        usage: '{p}help [command|category]',
        desc: 'List all commands or view help for one command',
    },
    {
        name: 'ping',
        aliases: ['pong', 'p', 'speed'],
        category: 'general',
        usage: '{p}ping',
        desc: 'Check bot response speed',
    },
    {
        name: 'alive',
        aliases: ['ali', 'botcheck', 'online'],
        category: 'general',
        usage: '{p}alive',
        desc: 'Check bot status, uptime, platform & memory',
    },
    {
        name: 'uptime',
        aliases: ['up', 'runtime', 'botuptime'],
        category: 'general',
        usage: '{p}uptime',
        desc: 'Show how long the bot has been running',
    },
    {
        name: 'getpp',
        aliases: ['gp', 'getpic', 'getdp', 'profilepic', 'pp', 'pfp'],
        category: 'general',
        usage: '{p}getpp [phone | @user | reply]',
        desc: 'Get profile picture of a user',
    },
    {
        name: 'web',
        aliases: ['dashboard'],
        category: 'general',
        usage: '{p}web',
        desc: 'Get your June Web login link & details',
    },

    // MEDIA-CMD
    {
        name: 'play',
        aliases: ['song', 'yta', 'ytmp3', 'playsong'],
        category: 'media',
        usage: '{p}play <song name or YouTube URL>',
        desc: 'Download audio from YouTube',
    },
    {
        name: 'ytaudio',
        aliases: ['youtubeaudio'],
        category: 'media',
        usage: '{p}ytaudio <song name or YouTube URL>',
        desc: 'YouTube audio as a playable MP3 + document copy',
    },
    {
        name: 'ytvideo',
        aliases: ['youtubevideo'],
        category: 'media',
        usage: '{p}ytvideo <video name or YouTube URL>',
        desc: 'YouTube video as a playable MP4 with its title',
    },
    {
        name: 'vv',
        aliases: ['viewonce', 'vo', 'rvo'],
        category: 'media',
        usage: '{p}vv (reply to view-once)',
        desc: 'Reveal a view-once photo, video or audio',
    },
    { name: 'video', aliases: ['ytmp4', 'ytv', 'mp4'], category: 'media', usage: '{p}video <link or video name>', desc: 'Download video by link or search query (Junex)' },
    { name: 'tiktok', aliases: ['tt', 'ttdl'], category: 'media', usage: '{p}tiktok <link>', desc: 'Download TikTok video (Junex)' },
    { name: 'tiktokaudio', aliases: ['ttaudio', 'ttmp3'], category: 'media', usage: '{p}tiktokaudio <link>', desc: 'Download TikTok audio (Junex)' },
    { name: 'instagram', aliases: ['ig', 'igdl'], category: 'media', usage: '{p}instagram <link>', desc: 'Download Instagram media 360p (Junex)' },
    { name: 'facebook', aliases: ['fb', 'fbdl'], category: 'media', usage: '{p}facebook <link>', desc: 'Download Facebook video (Junex)' },
    { name: 'twitter', aliases: ['x', 'tw', 'xdl'], category: 'media', usage: '{p}twitter <link>', desc: 'Download X/Twitter media (Junex)' },
    { name: 'lyrics', aliases: ['lyric'], category: 'media', usage: '{p}lyrics <song title>', desc: 'Get song lyrics by title (Junex)' },

    // STICKER-CMD (light)
    { name: 'sticker', aliases: ['s', 'stiker'], category: 'sticker', usage: '{p}sticker (reply image/video)', desc: 'Image or short video to sticker' },
    { name: 'take', aliases: ['steal', 'takes'], category: 'sticker', usage: '{p}take [Pack|Author] (reply sticker)', desc: 'Retake sticker with your pack name' },
    { name: 'crop', aliases: ['cropsticker'], category: 'sticker', usage: '{p}crop (reply image/video)', desc: 'Square-crop sticker 512x512' },
    { name: 'toimg', aliases: ['toimage', 'stickertoimg'], category: 'sticker', usage: '{p}toimg (reply sticker)', desc: 'Convert sticker to image' },
    { name: 'setsticker', aliases: ['setpack'], category: 'sticker', usage: '{p}setsticker Pack|Author', desc: 'Set sticker pack & author', ownerOnly: true },
    { name: 'stickeraudio', aliases: ['as', 'audiosticker', 'soundsticker'], category: 'sticker', usage: '{p}as [Pack|Author] (reply video/image/audio)', desc: 'Sound sticker, audio up to 10s' },

    // OWNER-CMD
    {
        name: 'mode',
        aliases: ['botmode', 'setmode'],
        category: 'owner',
        usage: '{p}mode <public|private>',
        desc: 'Switch between public and private bot mode',
        ownerOnly: true,
    },
    {
        name: 'setprefix',
        aliases: ['prefix', 'spre', 'changeprefix'],
        category: 'owner',
        usage: '{p}setprefix <symbol|none>',
        desc: 'Change or view the command prefix',
        ownerOnly: true,
    },
    {
        name: 'setpp',
        aliases: ['setbotpp', 'sbp', 'setppbot', 'botpp'],
        category: 'owner',
        usage: '{p}setpp (reply to image or sticker)',
        desc: 'Set bot profile picture from image or sticker',
        ownerOnly: true,
    },
    {
        name: 'autostatusview',
        aliases: ['asv', 'autostatus', 'viewstatus', 'statusview', 'viewstatuses'],
        category: 'owner',
        usage: '{p}autostatusview <on|off|get>',
        desc: 'Auto-view WhatsApp statuses',
        ownerOnly: true,
    },
    {
        name: 'autostatusreact',
        aliases: ['asr', 'statusreact', 'reactstatus'],
        category: 'owner',
        usage: '{p}autostatusreact <on|off|get|emoji <emojis>>',
        desc: 'Auto-react to WhatsApp statuses',
        ownerOnly: true,
    },
    {
        name: 'autoread',
        aliases: ['read', 'autoreadmsgs', 'readmsgs'],
        category: 'owner',
        usage: '{p}autoread <off|pm|gc|all|contacts>',
        desc: 'Auto-read incoming messages',
        ownerOnly: true,
    },
    {
        name: 'autotyping',
        aliases: ['aut', 'autotext', 'faketyping', 'typingpresence'],
        category: 'owner',
        usage: '{p}autotyping <pm|gc|all|off>',
        desc: 'Show fake typing presence in PMs or groups',
        ownerOnly: true,
    },
    {
        name: 'autorecording',
        aliases: ['ari', 'autorecord', 'record', 'fakerecording'],
        category: 'owner',
        usage: '{p}autorecording <pm|gc|all|off>',
        desc: 'Show fake audio-recording presence in PMs or groups',
        ownerOnly: true,
    },
    {
        name: 'autorecordtype',
        aliases: ['art', 'recordtype', 'fakerecordtype', 'recordtyping'],
        category: 'owner',
        usage: '{p}autorecordtype <pm|gc|all|off>',
        desc: 'Show fake recording-then-typing presence',
        ownerOnly: true,
    },
    {
        name: 'about',
        aliases: ['bio', 'autobio', 'setabout', 'setbio', 'aboutnote'],
        category: 'owner',
        usage: '{p}about [text [duration] | clear]',
        desc: 'Read, set, or clear your WhatsApp About note',
        ownerOnly: true,
    },
    {
        name: 'autovv',
        aliases: ['auv', 'antivv', 'antiviewonce', 'antivo', 'viewonceauto'],
        category: 'owner',
        usage: '{p}autovv <on|off|private|public>',
        desc: 'Auto-reveal detected view-once media',
        ownerOnly: true,
    },
    {
        name: 'antidelete',
        aliases: ['adel', 'antidel', 'deletedmsg'],
        category: 'owner',
        usage: '{p}antidelete <on|chat|private|off|status>',
        desc: 'Recover deleted messages',
        ownerOnly: true,
    },
    {
        name: 'antiedit',
        aliases: ['ae', 'antieditmsg', 'editdetect', 'editedmsg'],
        category: 'owner',
        usage: '{p}antiedit <on|pm|chat|off|status>',
        desc: 'Detect and reveal edited messages',
        ownerOnly: true,
    },
    {
        name: 'anticall',
        aliases: ['ac', 'callblock', 'blockcalls'],
        category: 'owner',
        usage: '{p}anticall <off|decline|block|on>',
        desc: 'Decline or block incoming WhatsApp calls',
        ownerOnly: true,
    },
    {
        name: 'anticallmsg',
        aliases: ['acm', 'acmsg', 'am', 'anticall-message', 'callmsg'],
        category: 'owner',
        usage: '{p}anticallmsg <set|view|reset|off|presets|preset|test>',
        desc: 'Manage anti-call auto-reply messages',
        ownerOnly: true,
    },

    { name: 'setbotname', aliases: ['botname', 'setname'], category: 'owner', usage: '{p}setbotname <name>', desc: 'Set bot name (menu + CONNECTED card)', ownerOnly: true },
    { name: 'settings', aliases: ['botsettings', 'mysettings'], category: 'owner', usage: '{p}settings', desc: 'Show your bot settings', ownerOnly: true },
    { name: 'block', aliases: ['blockuser'], category: 'owner', usage: '{p}block @user|reply|number', desc: 'Block a user', ownerOnly: true },
    { name: 'unblock', aliases: ['unblockuser'], category: 'owner', usage: '{p}unblock @user|reply|number', desc: 'Unblock a user', ownerOnly: true },
    { name: 'delete', aliases: ['del', 'dlt'], category: 'owner', usage: '{p}delete (reply to bot message)', desc: 'Delete a bot message for everyone', ownerOnly: true },
    { name: 'react', aliases: ['reaction'], category: 'owner', usage: '{p}react <emoji> (reply)', desc: 'React to a message', ownerOnly: true },
    { name: 'leave', aliases: ['leavegroup', 'exitgroup'], category: 'owner', usage: '{p}leave', desc: 'Leave this group', ownerOnly: true, groupOnly: true },
    { name: 'setmenustyle', aliases: ['menustyle'], category: 'owner', usage: '{p}setmenustyle <1|2|3>', desc: 'Menu style: 1 current, 2 simple text + Ping & Repo buttons, 3 interactive', ownerOnly: true },
    { name: 'setmenuimage', aliases: ['menuimage', 'setmenuimg'], category: 'owner', usage: '{p}setmenuimage (reply image | url | reset)', desc: 'Set menu banner image', ownerOnly: true },
    { name: 'setprofile', aliases: ['setmyprofile', 'myprofilepic'], category: 'owner', usage: '{p}setprofile (reply to image)', desc: 'Set your profile picture', ownerOnly: true },
    { name: 'getprofile', aliases: ['myprofile', 'getmyprofile'], category: 'owner', usage: '{p}getprofile', desc: 'Get your profile picture', ownerOnly: true },
    { name: 'addsudo', aliases: ['sudoadd', 'setsudo'], category: 'owner', usage: '{p}addsudo @user|reply|number', desc: 'Add sudo user (can use owner cmds)', ownerOnly: true },
    { name: 'delsudo', aliases: ['removesudo', 'unsudo', 'sudo del'], category: 'owner', usage: '{p}delsudo @user|reply|number', desc: 'Remove sudo user', ownerOnly: true },
    { name: 'sudolist', aliases: ['listsudo', 'sudo', 'sudos'], category: 'owner', usage: '{p}sudolist', desc: 'List sudo users', ownerOnly: true },
    { name: 'setowner', aliases: ['setownername', 'ownername'], category: 'owner', usage: '{p}setowner <name|reset>', desc: 'Set owner display name (menu + CONNECTED)', ownerOnly: true },

    // APP-STATE-CMD (all 14 June-X Ultra app-state commands)
    {
        name: 'archive',
        aliases: ['arch', 'archivechat', 'chatarchive'],
        category: 'appstate',
        usage: '{p}archive',
        desc: 'Archive the current chat (app state)',
    },
    {
        name: 'unarchive',
        aliases: ['una', 'unarch', 'restorechat'],
        category: 'appstate',
        usage: '{p}unarchive',
        desc: 'Unarchive the current chat (app state)',
    },
    {
        name: 'chatmute',
        aliases: ['cm', 'cmute', 'mutechat', 'mutenotifications'],
        category: 'appstate',
        usage: '{p}chatmute <8h|1w|always|1d|30d|hours>',
        desc: 'Mute this chat for a chosen duration',
    },
    {
        name: 'chatunmute',
        aliases: ['cu', 'cunmute', 'unmutechat', 'unmutenotifications'],
        category: 'appstate',
        usage: '{p}chatunmute',
        desc: 'Unmute notifications for this chat',
    },
    {
        name: 'clearchat',
        aliases: ['cc', 'clearconversation', 'clearchatmsgs'],
        category: 'appstate',
        usage: '{p}clearchat',
        desc: 'Clear all messages from this chat',
    },
    {
        name: 'deletechat',
        aliases: ['dc', 'removechat', 'chatremove'],
        category: 'appstate',
        usage: '{p}deletechat',
        desc: 'Delete this chat from your chat list',
    },
    {
        name: 'label',
        aliases: ['lab', 'addlabel', 'labelchat'],
        category: 'appstate',
        usage: '{p}label <labelId>',
        desc: 'Attach an existing label to this chat',
    },
    {
        name: 'unlabel',
        aliases: ['unl', 'removelabel', 'unlabelchat'],
        category: 'appstate',
        usage: '{p}unlabel <labelId>',
        desc: 'Detach a label from this chat',
    },
    {
        name: 'markunread',
        aliases: ['mr', 'unread', 'unreadchat', 'markasunread'],
        category: 'appstate',
        usage: '{p}markunread',
        desc: 'Mark this chat unread',
    },
    {
        name: 'pin',
        aliases: ['pinchat', 'pintop', 'pinthis'],
        category: 'appstate',
        usage: '{p}pin [international number]',
        desc: 'Pin this chat or a phone-number chat',
        ownerOnly: true,
    },
    {
        name: 'unpin',
        aliases: ['unp', 'unpinchat', 'unpinthis'],
        category: 'appstate',
        usage: '{p}unpin [international number]',
        desc: 'Unpin this chat or a phone-number chat',
        ownerOnly: true,
    },
    {
        name: 'pushname',
        aliases: ['pn', 'setpushname', 'namepush'],
        category: 'appstate',
        usage: '{p}pushname <new name>',
        desc: 'Change your WhatsApp push name',
        ownerOnly: true,
    },
    {
        name: 'star',
        aliases: ['favourite', 'favorite', 'starchat'],
        category: 'appstate',
        usage: '{p}star (reply) | {p}star <count>',
        desc: 'Star a replied message or last N messages',
    },
    {
        name: 'unstar',
        aliases: ['uns', 'unfavourite', 'unfavorite', 'unfav'],
        category: 'appstate',
        usage: '{p}unstar (reply) | {p}unstar <count>',
        desc: 'Unstar a replied message or last N messages',
    },

    // GROUP-CMD
    {
        name: 'groupinfo',
        aliases: ['gi', 'ginfo', 'gcinfo'],
        category: 'group',
        usage: '{p}groupinfo',
        desc: 'Show full group information & admins',
        groupOnly: true,
    },
    {
        name: 'tagall',
        aliases: ['ta', 'mentionall', 'everyone'],
        category: 'group',
        usage: '{p}tagall [message]',
        desc: 'Mention all group members',
        groupOnly: true,
    },
    {
        name: 'hidetag',
        aliases: ['ht'],
        category: 'group',
        usage: '{p}hidetag [message]',
        desc: 'Silently mention all group members',
        groupOnly: true,
    },
    {
        name: 'antilink',
        aliases: ['al', 'nolink', 'stoplink'],
        category: 'group',
        usage: '{p}antilink <on|off>',
        desc: 'Delete WhatsApp invite links in group',
        groupOnly: true,
    },
    {
        name: 'kick',
        aliases: ['remove', 'out'],
        category: 'group',
        usage: '{p}kick @user | reply',
        desc: 'Remove a member from the group',
        groupOnly: true,
    },
    {
        name: 'promote',
        aliases: [],
        category: 'group',
        usage: '{p}promote @user | reply',
        desc: 'Promote a member to group admin',
        groupOnly: true,
    },
    {
        name: 'demote',
        aliases: [],
        category: 'group',
        usage: '{p}demote @user | reply',
        desc: 'Demote an admin to regular member',
        groupOnly: true,
    },
    { name: 'grouplink', aliases: ['invite', 'gclink', 'linkgroup'], category: 'group', usage: '{p}grouplink', desc: 'Get group invite link', groupOnly: true },
    { name: 'setgroupname', aliases: ['setsubject', 'groupname'], category: 'group', usage: '{p}setgroupname <name>', desc: 'Change group name (admin)', groupOnly: true },
    { name: 'setgroupdesc', aliases: ['setdesc', 'groupdesc'], category: 'group', usage: '{p}setgroupdesc <text>', desc: 'Change group description (admin)', groupOnly: true },
    { name: 'groupopen', aliases: ['open', 'opengroup'], category: 'group', usage: '{p}groupopen', desc: 'Open group, everyone can send (admin)', groupOnly: true },
    { name: 'groupclose', aliases: ['close', 'closegroup'], category: 'group', usage: '{p}groupclose', desc: 'Close group, admins only send (admin)', groupOnly: true },
    { name: 'getgprofile', aliases: ['getgroupprofile', 'gprofile', 'grouppp'], category: 'group', usage: '{p}getgprofile', desc: 'Get group profile picture', groupOnly: true },
    { name: 'setgprofile', aliases: ['setgroupprofile', 'setgrouppp'], category: 'group', usage: '{p}setgprofile (reply to image)', desc: 'Set group profile picture (admin)', groupOnly: true },
    { name: 'removegprofile', aliases: ['removegroupprofile', 'delgprofile', 'removegrouppp'], category: 'group', usage: '{p}removegprofile', desc: 'Remove group profile picture (admin)', groupOnly: true },

    // TOOLS-CMD (simple, JuneX Ultra style, light/local)
    { name: 'repo', aliases: ['repository', 'source'], category: 'tools', usage: '{p}repo', desc: 'Bot repo & official links' },
    { name: 'ownerinfo', aliases: ['owner', 'creator'], category: 'tools', usage: '{p}ownerinfo', desc: 'Show bot owner info' },
    { name: 'time', aliases: ['clock'], category: 'tools', usage: '{p}time', desc: 'Current time (Africa/Nairobi)' },
    { name: 'date', aliases: ['today'], category: 'tools', usage: '{p}date', desc: 'Current date (Africa/Nairobi)' },
    { name: 'myid', aliases: ['jid', 'myjid'], category: 'tools', usage: '{p}myid', desc: 'Show your number & chat ID' },
    { name: 'botinfo', aliases: ['info', 'aboutbot'], category: 'tools', usage: '{p}botinfo', desc: 'Bot name, version, commands & platform' },
    { name: 'memory', aliases: ['ram', 'mem'], category: 'tools', usage: '{p}memory', desc: 'Show memory usage' },
    { name: 'version', aliases: ['ver', 'botversion'], category: 'tools', usage: '{p}version', desc: 'Show bot version' },
    { name: 'calc', aliases: ['calculate', 'math'], category: 'tools', usage: '{p}calc 12*8+5', desc: 'Simple calculator' },
    { name: 'reverse', aliases: ['rev'], category: 'tools', usage: '{p}reverse <text>', desc: 'Reverse text' },
    { name: 'uppercase', aliases: ['upper', 'caps'], category: 'tools', usage: '{p}uppercase <text>', desc: 'Text to UPPERCASE' },
    { name: 'lowercase', aliases: ['lower'], category: 'tools', usage: '{p}lowercase <text>', desc: 'Text to lowercase' },
    { name: 'repeat', aliases: ['say', 'echo'], category: 'tools', usage: '{p}repeat <text>', desc: 'Bot repeats your text' },
    { name: 'wordcount', aliases: ['count', 'words'], category: 'tools', usage: '{p}wordcount <text>', desc: 'Count words & characters' },
    { name: 'genpass', aliases: ['password', 'genpassword'], category: 'tools', usage: '{p}genpass [length]', desc: 'Generate a strong password' },
    { name: 'qrcode', aliases: ['qr', 'makeqr'], category: 'tools', usage: '{p}qrcode <text or link>', desc: 'Make a QR code image' },
    { name: 'encode', aliases: ['base64', 'b64'], category: 'tools', usage: '{p}encode <text>', desc: 'Encode text to base64' },
    { name: 'decode', aliases: ['unbase64', 'db64'], category: 'tools', usage: '{p}decode <base64>', desc: 'Decode base64 text' },

    // FUN-CMD (simple, JuneX Ultra style, light/local)
    { name: 'coinflip', aliases: ['flip', 'coin'], category: 'fun', usage: '{p}coinflip', desc: 'Flip a coin' },
    { name: 'dice', aliases: ['roll', 'rolldice'], category: 'fun', usage: '{p}dice', desc: 'Roll a dice' },
    { name: 'random', aliases: ['rand', 'randomnumber'], category: 'fun', usage: '{p}random [max]', desc: 'Random number' },
    { name: 'choose', aliases: ['pick', 'choice'], category: 'fun', usage: '{p}choose a, b, c', desc: 'Bot chooses one option' },
    { name: 'eightball', aliases: ['8ball', 'magicball'], category: 'fun', usage: '{p}eightball <question>', desc: 'Magic 8-ball answer' },
    { name: 'joke', aliases: ['jokes', 'funny'], category: 'fun', usage: '{p}joke', desc: 'Random joke' },
    { name: 'quote', aliases: ['quotes', 'motivation'], category: 'fun', usage: '{p}quote', desc: 'Random motivational quote' },
    { name: 'fact', aliases: ['facts', 'didyouknow'], category: 'fun', usage: '{p}fact', desc: 'Random interesting fact' },
    { name: 'advice', aliases: ['advise', 'tip'], category: 'fun', usage: '{p}advice', desc: 'Random advice' },
    { name: 'truth', aliases: ['truths'], category: 'fun', usage: '{p}truth', desc: 'Truth question' },
    { name: 'dare', aliases: ['dares'], category: 'fun', usage: '{p}dare', desc: 'Dare challenge' },
    { name: 'ship', aliases: ['love', 'shipcheck'], category: 'fun', usage: '{p}ship name1 name2', desc: 'Love/ship percentage' },
    { name: 'rate', aliases: ['rating', 'howmuch'], category: 'fun', usage: '{p}rate <thing>', desc: 'Rate something 0-100%' },
];

const CATEGORY_ORDER = [
    { key: 'general', menuLabel: 'GENERAL-CMD', title: 'General' },
    { key: 'media', menuLabel: 'MEDIA-CMD', title: 'Media' },
    { key: 'sticker', menuLabel: 'STICKER-CMD', title: 'Sticker' },
    { key: 'owner', menuLabel: 'OWNER-CMD', title: 'Owner' },
    { key: 'appstate', menuLabel: 'APP-STATE-CMD', title: 'App-State' },
    { key: 'group', menuLabel: 'GROUP-CMD', title: 'Group' },
    { key: 'tools', menuLabel: 'TOOLS-CMD', title: 'Tools' },
    { key: 'fun', menuLabel: 'FUN-CMD', title: 'Fun' },
];

const COMMAND_ALIAS_MAP = new Map();
for (const entry of COMMAND_CATALOG) {
    COMMAND_ALIAS_MAP.set(entry.name, entry.name);
    for (const a of entry.aliases || []) COMMAND_ALIAS_MAP.set(a, entry.name);
}

// ── Shared formatting helpers (matching June-X Ultra) ────────────────────────
function fmtUptime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const parts = [];
    if (d) parts.push(`${d}d`);
    if (h) parts.push(`${h}h`);
    if (m) parts.push(`${m}m`);
    parts.push(`${sec}s`);
    return parts.join(' ');
}

function formatMemory(bytes) {
    const mb = bytes / (1024 * 1024);
    return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

function progressBar(used, total, size = 10) {
    const pct = total > 0 ? Math.min(100, Math.max(0, Math.round((used / total) * 100))) : 0;
    const filled = Math.round((pct / 100) * size);
    return `${'▓'.repeat(filled)}${'░'.repeat(size - filled)} ${pct}%`;
}

function detectPlatform() {
    if (process.env.P_SERVER_UUID || process.env.SERVER_MEMORY || process.env.PTERODACTYL_SERVER_UUID) return 'Pterodactyl';
    if (process.env.RENDER) return 'Render';
    if (process.env.RAILWAY_ENVIRONMENT) return 'Railway';
    if (process.env.HEROKU_APP_NAME) return 'Heroku';
    if (process.env.KOYEB_APP_NAME) return 'Koyeb';
    if (process.env.FLY_APP_NAME) return 'Fly.io';
    if (process.env.REPL_ID) return 'Replit';
    const plat = os.platform();
    return plat === 'linux' ? 'Linux VPS' : plat === 'win32' ? 'Windows' : plat === 'darwin' ? 'macOS' : plat;
}

function extractEmojis(str) {
    const matches = String(str || '').match(/\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu);
    return matches ? [...new Set(matches)] : [];
}

function trimSet(set, max = 500) {
    while (set.size > max) {
        const first = set.values().next().value;
        if (first === undefined) break;
        set.delete(first);
    }
}

function extractText(msgOrInner) {
    if (!msgOrInner || typeof msgOrInner !== 'object') return '';
    return messageText(msgOrInner.message ? msgOrInner : { message: msgOrInner });
}

// Id of a tapped button (native-flow / buttons / template reply), so a
// menu button like 📍 Ping Bot runs its command id (.ping), not its label.
function getButtonReplyId(msg) {
    const inner = unwrapMessage(msg?.message) || {};
    const paramsJson = inner.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
    if (paramsJson) {
        try {
            const params = typeof paramsJson === 'string' ? JSON.parse(paramsJson) : paramsJson;
            if (params?.id || params?.selectedId || params?.selected_id) return String(params.id || params.selectedId || params.selected_id);
        } catch (_) { /* fall through */ }
    }
    return inner.buttonsResponseMessage?.selectedButtonId
        || inner.templateButtonReplyMessage?.selectedId
        || inner.listResponseMessage?.singleSelectReply?.selectedRowId
        || '';
}

function getQuotedContext(msg) {
    // Deep contextInfo search (JuneX Ultra viewOnce.js): quoted info can sit
    // under wrappers / button / interactive replies, not just the top node.
    const queue = [msg?.message];
    const seen = new Set();
    let fallback = null;
    while (queue.length) {
        const current = queue.shift();
        if (!current || typeof current !== 'object' || seen.has(current)) continue;
        seen.add(current);
        if (current.contextInfo && typeof current.contextInfo === 'object') {
            if (current.contextInfo.quotedMessage || current.contextInfo.stanzaId) return current.contextInfo;
            fallback = fallback || current.contextInfo;
        }
        for (const [key, value] of Object.entries(current)) {
            if (key === 'quotedMessage' || key === 'contextInfo') continue;
            if (value && typeof value === 'object') queue.push(value);
        }
    }
    return fallback || {};
}

const VO_WRAPPERS = ['ephemeralMessage', 'viewOnceMessageV2Extension', 'viewOnceMessageV2', 'viewOnceMessage', 'documentWithCaptionMessage', 'lottieStickerMessage'];
const VO_MEDIA = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', stickerMessage: 'sticker', documentMessage: 'document' };

function unwrapViewOnceInner(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'object') return null;
    let current = rawMessage;
    let sawViewOnce = false;
    for (let depth = 0; depth < 5; depth++) {
        const wrapper = VO_WRAPPERS.find((key) => current[key]?.message);
        if (!wrapper) break;
        if (wrapper.startsWith('viewOnce')) sawViewOnce = true;
        current = current[wrapper].message;
    }
    if (sawViewOnce) return current;
    if (Object.keys(VO_MEDIA).some((key) => current[key]?.viewOnce === true)) return current;
    return null;
}

function isViewOnceMessage(rawMessage) {
    const inner = unwrapViewOnceInner(rawMessage);
    if (!inner) return false;
    return Object.keys(VO_MEDIA).some((key) => inner[key]);
}

function voMediaInfo(message) {
    const inner = unwrapViewOnceInner(message) || unwrapMessage(message) || {};
    for (const [messageType, mediaType] of Object.entries(VO_MEDIA)) {
        if (inner[messageType]) return { messageType, mediaType, content: inner[messageType], inner };
    }
    return null;
}

function extractEditedInner(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'object') return null;
    const m = rawMessage.ephemeralMessage?.message || rawMessage;
    if (m.protocolMessage?.editedMessage) {
        return {
            editedMessage: m.protocolMessage.editedMessage,
            targetKey: m.protocolMessage.key || null,
        };
    }
    if (m.editedMessage?.message?.protocolMessage?.editedMessage) {
        return {
            editedMessage: m.editedMessage.message.protocolMessage.editedMessage,
            targetKey: m.editedMessage.message.protocolMessage.key || null,
        };
    }
    if (m.editedMessage?.message) {
        return {
            editedMessage: m.editedMessage.message,
            targetKey: null,
        };
    }
    return null;
}

// ffmpeg candidates: bundled ffmpeg-static first, system ffmpeg as fallback
// (and vice versa if the first one fails to run on the host, e.g. Panel).
let cachedFfmpegPath = null;
function ffmpegCandidates() {
    const list = [];
    if (cachedFfmpegPath) list.push(cachedFfmpegPath);
    try {
        const p = require('ffmpeg-static');
        if (typeof p === 'string' && p && !list.includes(p)) {
            try { fs.accessSync(p, fs.constants.X_OK); list.push(p); } catch (_) {}
        }
    } catch (_) {}
    if (!list.includes('ffmpeg')) list.push('ffmpeg');
    return list;
}

// Short, user-safe ffmpeg error: last real stderr line only, never the
// version/configuration banner dump.
function shortFfmpegError(stderr, code) {
    const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
        .filter((l) => !/^(ffmpeg version|built with|configuration:|lib(av|sw|postproc)|Copyright)/i.test(l));
    const last = lines.length ? lines[lines.length - 1].replace(/\s+/g, ' ').slice(0, 140) : '';
    return new Error(last ? `sticker conversion failed: ${last}` : `sticker conversion failed (ffmpeg exited ${code})`);
}

function runFfmpegWebp(bin, args, buf) {
    return new Promise((resolve, reject) => {
        let ff;
        try { ff = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] }); }
        catch (err) { reject(err); return; }
        const chunks = [];
        let stderr = '';
        let settled = false;
        const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val); } };
        const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch (_) {} done(reject, new Error('sticker conversion timed out')); }, 30000);
        ff.stdout.on('data', (c) => chunks.push(c));
        // Keep the TAIL of stderr (the actual error), not the banner head.
        ff.stderr.on('data', (c) => { stderr = (stderr + c.toString()).slice(-2000); });
        ff.on('error', (err) => done(reject, err));
        ff.on('close', (code) => {
            if (code === 0 && chunks.length) done(resolve, Buffer.concat(chunks));
            else done(reject, shortFfmpegError(stderr, code));
        });
        ff.stdin.on('error', () => {});
        ff.stdin.end(buf);
    });
}

async function imageBufferToWebp(buf, { animated = false, crop = false } = {}) {
    const vf = crop
        ? 'crop=min(iw\\,ih):min(iw\\,ih),scale=512:512'
        : 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';
    // -hide_banner/-loglevel error: no version dump in stderr or user errors.
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', 'pipe:0'];
    if (animated) args.push('-t', '6', '-vf', `fps=10,${vf}`, '-loop', '0', '-an');
    else args.push('-frames:v', '1', '-vf', vf);
    args.push('-c:v', 'libwebp', '-lossless', '0', '-q:v', '70', '-f', 'webp', 'pipe:1');
    let lastErr = null;
    for (const bin of ffmpegCandidates()) {
        try {
            const out = await runFfmpegWebp(bin, args, buf);
            cachedFfmpegPath = bin;
            return out;
        } catch (err) {
            lastErr = err;
            // Binary missing/not runnable on this host: try the next candidate.
            // A real conversion error from a working binary is final.
            if (!['ENOENT', 'EACCES', 'ENOEXEC'].includes(err?.code)) throw err;
        }
    }
    throw lastErr || new Error('sticker conversion failed: ffmpeg not found');
}


// ── Audio sticker (.as / .take with sound) ─────────────────────────────
// junexbaileys@1.5.1 native API: { audioSticker: { sticker, audio, seconds } }
// with audio <= 10s. There is no { sticker, sound } shape in junexbaileys.
const MAX_STICKER_SOUND_BYTES = 1000000;
const MAX_STICKER_SOUND_SECONDS = 10;

async function prepareStickerSound(buf, knownSeconds = 0) {
    const secs = Number(knownSeconds || 0);
    const isOggOpus = buf.toString('latin1', 0, 4) === 'OggS' && buf.subarray(0, 512).includes('OpusHead');
    const isMp4 = buf.toString('latin1', 4, 8) === 'ftyp';
    if ((isOggOpus || isMp4) && buf.length <= MAX_STICKER_SOUND_BYTES && secs > 0 && secs <= MAX_STICKER_SOUND_SECONDS) {
        return { data: buf, seconds: Math.max(1, Math.ceil(secs)) };
    }
    // 9.5 not 10: -t 10 can yield a 10.01s container WhatsApp rejects.
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', 'pipe:0',
        '-map', '0:a:0', '-vn', '-t', '9.5', '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', '-ar', '48000',
        '-f', 'ogg', 'pipe:1'];
    let lastErr = null;
    for (const bin of ffmpegCandidates()) {
        try {
            const data = await runFfmpegWebp(bin, args, buf);
            if (data.length < 200) throw new Error('audio is empty or too short');
            cachedFfmpegPath = bin;
            const measured = secs > 0 ? Math.min(secs, 9.5) : 9.5;
            return { data, seconds: Math.max(1, Math.min(10, Math.ceil(measured))) };
        } catch (err) {
            lastErr = err;
            if (!['ENOENT', 'EACCES', 'ENOEXEC'].includes(err?.code)) throw err;
        }
    }
    throw lastErr || new Error('audio conversion failed: ffmpeg not found');
}

// Waveform visual for .as on audio alone.
async function audioVisualWebp(buf) {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', 'pipe:0',
        '-filter_complex', '[0:a]showwavespic=s=512x512:colors=0x38bdf8[fg];color=c=black:s=512x512[bg];[bg][fg]overlay=format=auto,format=yuv420p[v]',
        '-map', '[v]', '-frames:v', '1', '-c:v', 'libwebp', '-lossless', '0', '-q:v', '70', '-f', 'webp', 'pipe:1'];
    let lastErr = null;
    for (const bin of ffmpegCandidates()) {
        try {
            const out = await runFfmpegWebp(bin, args, buf);
            cachedFfmpegPath = bin;
            return out;
        } catch (err) {
            lastErr = err;
            if (!['ENOENT', 'EACCES', 'ENOEXEC'].includes(err?.code)) throw err;
        }
    }
    throw lastErr || new Error('waveform failed: ffmpeg not found');
}

function stickerHashKey(fileSha256) {
    if (!fileSha256) return '';
    try {
        if (Buffer.isBuffer(fileSha256) || fileSha256 instanceof Uint8Array) {
            return Buffer.from(fileSha256).toString('hex');
        }
        const s = String(fileSha256);
        // base64 (proto JSON) or hex
        return /^[0-9a-f]{64}$/i.test(s) ? s.toLowerCase() : Buffer.from(s, 'base64').toString('hex');
    } catch (_) { return ''; }
}

// Light WebP EXIF pack/author (no extra deps): insert EXIF chunk, wrap VP8X if needed.
function addStickerExif(webp, pack, author) {
    try {
        if (!Buffer.isBuffer(webp) || webp.toString('ascii', 0, 4) !== 'RIFF') return webp;
        const json = Buffer.from(JSON.stringify({
            'sticker-pack-id': 'junex-mini-' + String(pack || 'mini').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40),
            'sticker-pack-name': String(pack || 'June Mini').slice(0, 60),
            'sticker-pack-publisher': String(author || 'June Mini').slice(0, 60),
            emojis: ['🙂'],
        }), 'utf8');
        const header = Buffer.from([0x49,0x49,0x2a,0x00,0x08,0x00,0x00,0x00,0x01,0x00,0x41,0x57,0x07,0x00,0x00,0x00,0x00,0x00,0x16,0x00,0x00,0x00]);
        header.writeUIntLE(json.length, 14, 4);
        const exifBody = Buffer.concat([header, json]);
        const chunk = (type, body) => {
            const h = Buffer.alloc(8); h.write(type, 0, 'ascii'); h.writeUInt32LE(body.length, 4);
            return Buffer.concat([h, body, body.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
        };
        // Parse existing chunks
        const chunks = []; let off = 12; let width = 512, height = 512, hasAlpha = false, hasAnim = false;
        while (off + 8 <= webp.length) {
            const type = webp.toString('ascii', off, off + 4);
            const len = webp.readUInt32LE(off + 4);
            const body = webp.subarray(off + 8, off + 8 + len);
            if (type === 'VP8X' && body.length >= 10) {
                hasAlpha = Boolean(body[0] & 0x10); hasAnim = Boolean(body[0] & 0x02);
                width = body.readUIntLE(4, 3) + 1; height = body.readUIntLE(7, 3) + 1;
                chunks.push({ type, body: Buffer.from(body) });
            } else if (type !== 'EXIF') chunks.push({ type, body });
            if (type === 'VP8L' && body.length >= 5) {
                const b = body.readUInt32LE(1); width = (b & 0x3fff) + 1; height = ((b >> 14) & 0x3fff) + 1; hasAlpha = true;
            }
            off += 8 + len + (len % 2);
        }
        let vp8x = chunks.find((c) => c.type === 'VP8X');
        if (!vp8x) {
            const body = Buffer.alloc(10);
            body[0] = (hasAlpha ? 0x10 : 0) | 0x08;
            body.writeUIntLE(Math.max(0, width - 1), 4, 3);
            body.writeUIntLE(Math.max(0, height - 1), 7, 3);
            vp8x = { type: 'VP8X', body }; chunks.unshift(vp8x);
        } else vp8x.body[0] |= 0x08;
        const payload = Buffer.concat([Buffer.from('WEBP'), ...chunks.map((c) => chunk(c.type, c.body)), chunk('EXIF', exifBody)]);
        const riff = Buffer.alloc(8); riff.write('RIFF', 0, 'ascii'); riff.writeUInt32LE(payload.length, 4);
        return Buffer.concat([riff, payload]);
    } catch (_) { return webp; }
}

// Per-user lightweight Mini-Bot (June-X Ultra command styles + Bold Italic Serif).
function createMiniBot({
    phone,
    config,
    authStore,
    store,
    chatStore = null,
    jidMap = null,
    getSock,
    getConnectedAt,
    fetchImpl = globalThis.fetch,
}) {
    const recentMsgs = new Map(); // msgId -> { jid, sender, text, ts }
    const RECENT_CAP = 300;
    const viewedStatusIds = new Set();
    const reactedStatusIds = new Set();
    const autoVvHandledIds = new Set();
    const editDedup = new Set();
    const revokeDedup = new Set();

    function getSettings() {
        const rec = authStore.getUser(phone);
        const s = rec?.botSettings || {};
        // Normalize antiDeleteMode: legacy boolean true -> 'private', false -> 'off'
        const rawAdMode = s.antiDeleteMode;
        const antiDeleteMode = ['chat', 'private', 'off'].includes(rawAdMode)
            ? rawAdMode
            : (s.antiDelete ? 'private' : 'off');
        const rawAeMode = s.antiEditMode;
        const antiEditMode = ['chat', 'pm', 'off'].includes(rawAeMode) ? rawAeMode : 'off';
        const rawAutoRead = s.autoReadMode;
        const autoReadMode = AUTOREAD_MODES.includes(rawAutoRead) ? rawAutoRead : 'off';
        const validPresence = new Set(['off', 'typing', 'recording', 'recordtype']);
        const presencePm = validPresence.has(s.presencePm) ? s.presencePm : 'off';
        const presenceGroup = validPresence.has(s.presenceGroup) ? s.presenceGroup : 'off';
        const rawAutoVvMode = s.autoVvMode;
        const autoVvMode = rawAutoVvMode === 'public' ? 'public' : 'private';

        return {
            prefix: s.prefix !== undefined ? s.prefix : (config.botPrefix || '.'),
            mode: s.mode || config.defaultBotMode || 'private',
            autoStatus: Boolean(s.autoStatus),
            autoStatusReact: Boolean(s.autoStatusReact),
            autoStatusEmoji: typeof s.autoStatusEmoji === 'string' && s.autoStatusEmoji ? s.autoStatusEmoji : '💙',
            autoStatusEmojiPool: Array.isArray(s.autoStatusEmojiPool) ? s.autoStatusEmojiPool : [],
            autoStatusRandomEmoji: Boolean(s.autoStatusRandomEmoji),
            antiDelete: antiDeleteMode !== 'off',
            antiDeleteMode,
            antiEditMode,
            // Owner's own edits/deletes are never reported (default ON).
            antiIgnoreOwner: s.antiIgnoreOwner !== false,
            antiCall: Boolean(s.antiCall),
            antiCallAction: s.antiCallAction === 'decline' ? 'decline' : 'block',
            antiCallMessage: typeof s.antiCallMessage === 'string' ? s.antiCallMessage : '',
            antiCallNotify: s.antiCallNotify !== false,
            autoReadMode,
            presencePm,
            presenceGroup,
            autoVv: Boolean(s.autoVv),
            autoVvMode,
            antiLinkGroups: s.antiLinkGroups || {},
            botName: typeof s.botName === 'string' && s.botName ? s.botName : (config.brandName || 'June Mini'),
            stickerPack: typeof s.stickerPack === 'string' ? s.stickerPack : '',
            stickerAuthor: typeof s.stickerAuthor === 'string' ? s.stickerAuthor : '',
            menuStyle: ['1', '2', '3'].includes(String(s.menuStyle)) ? String(s.menuStyle) : '3',
            menuImageFile: typeof s.menuImageFile === 'string' ? s.menuImageFile : '',
            menuImageUrl: typeof s.menuImageUrl === 'string' ? s.menuImageUrl : '',
            ownerName: typeof s.ownerName === 'string' ? s.ownerName.slice(0, 40) : '',
            sudoUsers: Array.isArray(s.sudoUsers)
                ? [...new Set(s.sudoUsers.map((x) => digits(x)).filter((x) => x.length >= 7 && x.length <= 15))].slice(0, 20)
                : [],
        };
    }

    function setSettings(patch) {
        return authStore.updateBotSettings(phone, patch);
    }

    function inspectRecoverableMedia(rawMessage) {
        if (!rawMessage || typeof rawMessage !== 'object') return null;
        const vo = unwrapViewOnceInner(rawMessage);
        const inner = vo || unwrapMessage(rawMessage);
        if (!inner || typeof inner !== 'object') return null;
        if (inner.imageMessage) {
            return {
                kind: 'image',
                node: inner.imageMessage,
                caption: String(inner.imageMessage.caption || ''),
                inner: { imageMessage: inner.imageMessage },
                isViewOnce: !!vo,
            };
        }
        if (inner.videoMessage) {
            return {
                kind: 'video',
                node: inner.videoMessage,
                caption: String(inner.videoMessage.caption || ''),
                inner: { videoMessage: inner.videoMessage },
                isViewOnce: !!vo,
            };
        }
        if (inner.audioMessage) {
            return {
                kind: 'audio',
                node: inner.audioMessage,
                caption: '',
                inner: { audioMessage: inner.audioMessage },
                isViewOnce: !!vo,
            };
        }
        if (inner.stickerMessage) {
            return {
                kind: 'sticker',
                node: inner.stickerMessage,
                caption: '',
                inner: { stickerMessage: inner.stickerMessage },
                isViewOnce: false,
            };
        }
        if (inner.documentMessage) {
            return {
                kind: 'document',
                node: inner.documentMessage,
                caption: String(inner.documentMessage.caption || ''),
                inner: { documentMessage: inner.documentMessage },
                isViewOnce: false,
            };
        }
        return null;
    }

    function rememberMessage(msg) {
        if (!msg?.key?.id) return;
        const jid = msg.key.remoteJid;
        if (!jid || jid === 'status@broadcast') return;
        const media = inspectRecoverableMedia(msg.message);
        const text = media ? media.caption : extractText(msg);
        if (!media && !text) return;
        const id = String(msg.key.id);
        const isGroup = jid.endsWith('@g.us');
        const sender = msg.key.participant || jid;
        learnJidPairs(msg.key.participant, msg.key.participantAlt);
        if (!isGroup) learnJidPairs(jid, msg.key.remoteJidAlt);
        const senderPn = resolvePhoneJid(
            msg.key.participantAlt,
            msg.key.participant,
            !isGroup ? msg.key.remoteJidAlt : '',
            !isGroup ? jid : ''
        );
        if (recentMsgs.has(id)) recentMsgs.delete(id);
        recentMsgs.set(id, {
            jid,
            remoteJidAlt: msg.key.remoteJidAlt || '',
            participantAlt: msg.key.participantAlt || '',
            sender,
            senderPn,
            pushName: msg.pushName || '',
            text,
            media,
            rawKey: msg.key,
            ts: Date.now(),
        });
        while (recentMsgs.size > RECENT_CAP) {
            const first = recentMsgs.keys().next().value;
            recentMsgs.delete(first);
        }
    }


    // Audio-sticker sound cache by sticker hash: WhatsApp strips the nested
    // audioMessage from quoted stickers, so .take/.as can only keep the
    // sound if it was cached when the audiosticker was first seen (like wdp).
    const audioStickerCache = new Map(); // hash|msgId -> { audioMessage, audioBuffer, seconds, ts }
    const asSessions = new Map(); // jid:sender -> { webp, pack, author, expires }
    const AUDIO_STICKER_MAX_ENTRIES = config?.highDensity ? 12 : 24;
    const AUDIO_STICKER_MAX_BYTES = (config?.highDensity ? 2 : 4) * 1024 * 1024;
    function trimAudioStickerCache() {
        while (audioStickerCache.size > AUDIO_STICKER_MAX_ENTRIES) {
            const first = audioStickerCache.keys().next().value;
            if (first === undefined) break;
            audioStickerCache.delete(first);
        }
        let totalBytes = 0;
        const counted = new Set();
        for (const v of audioStickerCache.values()) {
            if (v && !counted.has(v) && Buffer.isBuffer(v.audioBuffer)) {
                counted.add(v);
                totalBytes += v.audioBuffer.length;
            }
        }
        while (totalBytes > AUDIO_STICKER_MAX_BYTES && audioStickerCache.size > 0) {
            const first = audioStickerCache.keys().next().value;
            if (first === undefined) break;
            const dropped = audioStickerCache.get(first);
            audioStickerCache.delete(first);
            if (dropped && Buffer.isBuffer(dropped.audioBuffer)) {
                // Only subtract once no remaining alias points to the same entry.
                let stillUsed = false;
                for (const v of audioStickerCache.values()) {
                    if (v === dropped) { stillUsed = true; break; }
                }
                if (!stillUsed) totalBytes -= dropped.audioBuffer.length;
            }
        }
    }
    function cacheAudioStickerEntry(keys, entry) {
        for (const k of keys.filter(Boolean)) {
            if (audioStickerCache.has(k)) audioStickerCache.delete(k);
            audioStickerCache.set(k, entry);
        }
        trimAudioStickerCache();
    }
    function cacheAudioStickerFromMessage(sock, msg) {
        try {
            const inner = unwrapMessage(msg.message);
            const sticker = inner?.stickerMessage;
            const audioMessage = sticker?.audioMessage;
            if (!sticker || !audioMessage) return;
            const entry = {
                audioMessage,
                audioBuffer: null,
                seconds: Number(audioMessage.seconds || 0),
                ts: Date.now(),
            };
            cacheAudioStickerEntry([stickerHashKey(sticker.fileSha256), String(msg.key?.id || '')], entry);
            // Cache the sound bytes now; the quoted proto later loses them.
            const { downloadMediaMessage } = require('@whiskeysockets/baileys');
            downloadMediaMessage({ key: msg.key, message: { audioMessage } }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage })
                .then((buf) => {
                    if (buf && buf.length <= 2 * 1024 * 1024) {
                        entry.audioBuffer = buf;
                        trimAudioStickerCache();
                    }
                })
                .catch(() => {});
        } catch (_) {}
    }
    async function resolveStickerSound(sock, msg, src, ctx) {
        const sticker = src?.stickerMessage;
        const downloadAudio = async (audioMessage) => {
            const { downloadMediaMessage } = require('@whiskeysockets/baileys');
            const buf = await downloadMediaMessage(
                { key: msg.key, message: { audioMessage } }, 'buffer', {},
                { reuploadRequest: sock.updateMediaMessage });
            return { buf, seconds: Number(audioMessage.seconds || 0) };
        };
        if (sticker?.audioMessage) {
            try { return await downloadAudio(sticker.audioMessage); } catch (_) {}
        }
        const entry = audioStickerCache.get(stickerHashKey(sticker?.fileSha256))
            || audioStickerCache.get(String(ctx?.stanzaId || ''));
        if (!entry) return null;
        if (entry.audioBuffer) return { buf: entry.audioBuffer, seconds: entry.seconds };
        if (entry.audioMessage) {
            try {
                const got = await downloadAudio(entry.audioMessage);
                entry.audioBuffer = got.buf;
                return got;
            } catch (_) { return null; }
        }
        return null;
    }
    async function sendAudioSticker(sock, jid, webp, audio, seconds, msg) {
        const secs = Math.max(1, Math.min(10, Math.ceil(Number(seconds || 1))));
        const cacheSent = (id) => {
            const crypto = require('crypto');
            const hash = crypto.createHash('sha256').update(webp).digest('hex');
            cacheAudioStickerEntry([hash, String(id || '')], {
                audioMessage: null, audioBuffer: audio, seconds: secs, ts: Date.now(),
            });
        };
        // 1) Native junexbaileys@1.5.1 { audioSticker: { sticker, audio, seconds } }
        try {
            const sent = await sock.sendMessage(jid, { audioSticker: { sticker: webp, audio, seconds: secs } }, { quoted: msg });
            if (!sent?.key?.id) throw new Error('native audioSticker returned no message id');
            const sentInner = sent.message?.audioStickerMessage?.message || sent.message;
            if (sent.message && !sentInner?.stickerMessage?.audioMessage) {
                throw new Error('native audioSticker sent without sound');
            }
            cacheSent(sent.key.id);
            return true;
        } catch (_) {}
        // 2) Manual audioStickerMessage relay fallback (proven live on wdp)
        try {
            const baileys = require('@whiskeysockets/baileys');
            const prepareWAMessageMedia = baileys.prepareWAMessageMedia;
            const generateWAMessageFromContent = baileys.generateWAMessageFromContent;
            if (typeof prepareWAMessageMedia === 'function'
                && typeof generateWAMessageFromContent === 'function'
                && typeof sock.waUploadToServer === 'function'
                && typeof sock.relayMessage === 'function') {
                const upload = sock.waUploadToServer;
                const [preparedSticker, preparedAudio] = await Promise.all([
                    prepareWAMessageMedia({ sticker: webp }, { upload, jid, logger: sock.logger }),
                    prepareWAMessageMedia({
                        audio,
                        mimetype: audio.toString('latin1', 4, 8) === 'ftyp' ? 'audio/mp4' : 'audio/ogg; codecs=opus',
                        seconds: secs,
                        ptt: false,
                    }, { upload, jid, logger: sock.logger }),
                ]);
                const stickerMessage = preparedSticker.stickerMessage;
                stickerMessage.audioMessage = preparedAudio.audioMessage;
                const full = generateWAMessageFromContent(
                    jid, { audioStickerMessage: { message: { stickerMessage } } },
                    { quoted: msg, userJid: sock.user?.id });
                await sock.relayMessage(jid, full.message, { messageId: full.key.id });
                cacheSent(full.key.id);
                return true;
            }
        } catch (_) {}
        // 3) Never lose the sticker over its sound.
        await sock.sendMessage(jid, { sticker: webp }, { quoted: msg });
        return false;
    }

    function getSelfDigits(sock) {
        return digits(sock?.user?.id || phone) || phone;
    }

    function getSelfJid(sock) {
        return `${getSelfDigits(sock)}@s.whatsapp.net`;
    }

    /**
     * True when an event (edit / revoke) was caused by the bot's own account.
     * In this multi-session setup the paired WhatsApp account IS the owner, so
     * the owner's own edits and deletions must never be reported back to him.
     */
    function isSelfActor(sock, key) {
        if (!key) return false;
        if (key.fromMe) return true;
        const selfDigits = getSelfDigits(sock);
        if (!selfDigits) return false;
        const selfJid = `${selfDigits}@s.whatsapp.net`;
        return [key.participantAlt, key.participant, key.remoteJidAlt, key.remoteJid]
            .some((a) => a && sameUser(a, selfJid));
    }

    function isKnownContact(senderJid) {
        if (!senderJid) return false;
        const clean = String(senderJid).replace(/:\d+(?=@)/, '');
        if (store?.contacts?.has?.(clean) || store?.contacts?.has?.(senderJid)) return true;
        if (chatStore?.getContact?.(clean)) return true;
        return false;
    }

    function pickStatusEmoji(settings) {
        if (settings.autoStatusRandomEmoji && settings.autoStatusEmojiPool.length) {
            const pool = settings.autoStatusEmojiPool;
            return pool[Math.floor(Math.random() * pool.length)];
        }
        return settings.autoStatusEmoji || '💙';
    }

    // ── @lid identity resolution (whole bot) ─────────────────────────────
    // A @lid user-part is NOT a phone number: never print it with a + or as
    // a phone. Resolve PN from participantAlt/remoteJidAlt, jidMap, group
    // participant phoneNumber, then Baileys lidMapping. Only when no PN is
    // known do we fall back to a native @lid mention (WhatsApp renders the
    // contact name for @<lid> + mentions:[lidJid]).
    function cleanJid(v) {
        if (!v || typeof v !== 'string') return '';
        const clean = v.trim().replace(/:\d+(?=@)/, '');
        return clean
            .replace(/@c\.us$/i, '@s.whatsapp.net')
            .replace(/@hosted$/i, '@s.whatsapp.net')
            .replace(/@hosted\.lid$/i, '@lid');
    }
    const isLidJid = (v) => /@lid$/i.test(cleanJid(v));
    const isPnJid = (v) => /@s\.whatsapp\.net$/i.test(cleanJid(v));

    function learnJidPairs(...candidates) {
        const list = candidates.map(cleanJid).filter(Boolean);
        const lid = list.find(isLidJid);
        const pn = list.find(isPnJid);
        if (lid && pn) { try { jidMap?.link?.(lid, pn); } catch (_) {} }
        return { lid: lid || '', pn: pn || '' };
    }

    function resolvePhoneJid(candidate, ...alts) {
        const list = [candidate, ...alts].map(cleanJid).filter(Boolean);
        learnJidPairs(...list);
        for (const v of list) if (isPnJid(v)) return v;
        for (const v of list) {
            try {
                const pn = jidMap?.pnForLid?.(v);
                if (pn && isPnJid(pn)) return cleanJid(pn);
            } catch (_) {}
            if (jidMap?.related) {
                for (const rel of jidMap.related(v) || []) {
                    const clean = cleanJid(rel);
                    if (isPnJid(clean)) return clean;
                }
            }
        }
        return '';
    }

    function sameUser(a, b) {
        const ca = cleanJid(a);
        const cb = cleanJid(b);
        if (!ca || !cb) return false;
        if (ca === cb) return true;
        const pa = resolvePhoneJid(ca);
        const pb = resolvePhoneJid(cb);
        if (pa && pb) return pa === pb;
        try {
            const relA = new Set((jidMap?.related?.(ca) || [ca]).map(cleanJid));
            return (jidMap?.related?.(cb) || [cb]).some((r) => relA.has(cleanJid(r)));
        } catch (_) { return false; }
    }

    const lidMissCache = new Map(); // lid -> ts of last failed lidMapping lookup
    async function resolveMentionTarget(sock, ...candidates) {
        let groupJid = '';
        let groupMeta = null;
        const flat = [];
        for (const c of candidates) {
            if (!c) continue;
            if (typeof c === 'object') {
                if (c.groupJid) groupJid = c.groupJid;
                if (c.groupMeta) groupMeta = c.groupMeta;
                if (c.id || c.phoneNumber || c.lid) flat.push(c.phoneNumber, c.id, c.lid);
                continue;
            }
            flat.push(c);
        }
        const cleaned = flat.map(cleanJid).filter((v) => v && !v.endsWith('@g.us') && v !== 'status@broadcast');
        learnJidPairs(...cleaned);

        // 1. Real phone JID directly / via jidMap (participantAlt lands here)
        const directPn = resolvePhoneJid(...cleaned);
        if (directPn) return { jid: directPn, tag: digits(directPn), isPhone: true };

        const lid = cleaned.find(isLidJid) || '';

        // 2. Group participant record: id=@lid + phoneNumber=@s.whatsapp.net
        if (lid && (groupMeta || (groupJid && typeof sock?.groupMetadata === 'function'))) {
            try {
                const meta = groupMeta || await sock.groupMetadata(groupJid);
                const parts = meta?.participants || [];
                try { await jidMap?.enrich?.(parts, sock); } catch (_) {}
                const part = parts.find((x) => sameUser(x.id, lid) || sameUser(x.lid, lid));
                const pn = resolvePhoneJid(part?.phoneNumber, part?.id, lid);
                if (pn) return { jid: pn, tag: digits(pn), isPhone: true };
            } catch (_) {}
        }

        // 3. Baileys native lidMapping store LID -> PN (misses cached 5 min)
        if (lid && Date.now() - (lidMissCache.get(lid) || 0) > 5 * 60 * 1000) {
            try {
                await jidMap?.enrich?.(lid, sock);
                const pn = resolvePhoneJid(lid);
                if (pn) return { jid: pn, tag: digits(pn), isPhone: true };
            } catch (_) {}
            const lidGetter = sock?.signalRepository?.lidMapping?.getPNForLID;
            if (typeof lidGetter === 'function') {
                try {
                    const pnRaw = await lidGetter.call(sock.signalRepository.lidMapping, lid);
                    const pn = pnRaw
                        ? (String(pnRaw).includes('@') ? cleanJid(pnRaw) : `${digits(pnRaw)}@s.whatsapp.net`)
                        : '';
                    if (pn && isPnJid(pn)) {
                        learnJidPairs(lid, pn);
                        return { jid: pn, tag: digits(pn), isPhone: true };
                    }
                } catch (_) {}
            }
            lidMissCache.set(lid, Date.now());
            if (lidMissCache.size > 500) lidMissCache.delete(lidMissCache.keys().next().value);
        }

        // 4. No PN known: native @lid mention (renders contact name, never a
        //    fake +phone). Tag must stay the lid user-part for WA to match it.
        const fallback = lid || cleaned[0] || '';
        if (fallback) return { jid: fallback, tag: fallback.split('@')[0], isPhone: false };
        return { jid: '', tag: 'unknown', isPhone: false };
    }

    // Sender mention for a message: participantAlt (group) / remoteJidAlt
    // (DM) carry the PN when the primary address is @lid.
    async function senderMention(sock, msg, sender, jid, isGroup) {
        return resolveMentionTarget(
            sock,
            msg?.key?.participantAlt,
            !isGroup ? msg?.key?.remoteJidAlt : '',
            sender,
            !isGroup ? jid : '',
            isGroup ? { groupJid: jid } : null
        );
    }

    // Resolve a participant list (tagall/groupinfo/hidetag) to mentions.
    async function participantMentions(sock, participants, groupMeta = null) {
        try { await jidMap?.enrich?.(participants, sock); } catch (_) {}
        const out = [];
        for (let i = 0; i < participants.length; i += 20) {
            const chunk = participants.slice(i, i + 20);
            out.push(...await Promise.all(chunk.map((part) =>
                resolveMentionTarget(sock, part?.phoneNumber, part?.id, part?.lid, groupMeta ? { groupMeta } : null)
            )));
        }
        return out;
    }

    async function formatChatLabel(sock, originChat, targetJid, mention) {
        const chat = String(originChat || '');
        if (chat.endsWith('@g.us')) {
            try {
                const meta = typeof sock?.groupMetadata === 'function' ? await sock.groupMetadata(chat) : null;
                if (meta?.subject) return `👥 *${meta.subject}*`;
            } catch (_) {}
            return '👥 Group';
        }
        // Never print raw `1234567890@lid` — use Private Chat in-thread or clickable @mention in Saved Messages!
        if (!targetJid || chat === targetJid) {
            return '💬 Private Chat';
        }
        return mention?.tag ? `💬 DM (@${mention.tag})` : '💬 Private Chat';
    }

    async function handleRevoke(sock, settings, jid, deletedId, actorJid, extraKey = null) {
        if (settings.antiDeleteMode === 'off' || !deletedId) return;
        // Never report the owner's own deletions back to the owner.
        if (settings.antiIgnoreOwner && isSelfActor(sock, extraKey)) return;
        const revokeKey = `${jid}:${deletedId}`;
        if (revokeDedup.has(revokeKey)) return;
        revokeDedup.add(revokeKey);
        trimSet(revokeDedup, 300);

        const saved = recentMsgs.get(deletedId) || (() => {
            const m = store?.getMessage?.(jid, deletedId)
                || store?.getMessageById?.(deletedId)
                || chatStore?.getRaw?.(jid, deletedId);
            if (!m) return null;
            const media = inspectRecoverableMedia(m.message);
            return {
                jid: m.key?.remoteJid || jid,
                remoteJidAlt: m.key?.remoteJidAlt || '',
                participantAlt: m.key?.participantAlt || '',
                sender: m.key?.participant || m.key?.remoteJid || jid,
                senderPn: resolvePhoneJid(m.key?.participantAlt, m.key?.participant, m.key?.remoteJidAlt, m.key?.remoteJid),
                text: media ? media.caption : extractText(m),
                media,
                rawKey: m.key || { remoteJid: jid, id: deletedId },
            };
        })();
        if (!saved || (!saved.media && !saved.text)) return;

        const originChat = saved.jid || jid;
        const targetJid = settings.antiDeleteMode === 'chat' ? originChat : getSelfJid(sock);
        const isGroup = String(originChat).endsWith('@g.us');
        const mention = await resolveMentionTarget(
            sock,
            saved.senderPn,
            saved.participantAlt,
            !isGroup ? saved.remoteJidAlt : '',
            extraKey?.participantAlt,
            !isGroup ? extraKey?.remoteJidAlt : '',
            saved.sender,
            actorJid,
            !isGroup ? originChat : ''
        );
        const mentions = mention.jid ? [mention.jid] : [];
        const chatLabel = await formatChatLabel(sock, originChat, targetJid, mention);

        // Keep `@<mention.tag>` exact ASCII (never mutated) + pass `mentions` so WhatsApp renders a clickable @mention!
        const fromLine = mention.jid
            ? `${toSerifBoldItalic('• *From:* ')}@${mention.tag}\n`
            : `${toSerifBoldItalic(`• *From:* ${mention.tag}`)}\n`;
        const chatLine = chatLabel.includes(`@${mention.tag}`)
            ? `${toSerifBoldItalic('• *Chat:* 💬 DM (')}@${mention.tag})`
            : `${toSerifBoldItalic(`• *Chat:* ${chatLabel}`)}`;
        const headerBase = `${toSerifBoldItalic('🗑️ *Anti-Delete Recovered*\n')}${fromLine}${chatLine}`;

        if (saved.media) {
            const { kind, node, caption, inner } = saved.media;
            const fullCaption = caption ? `${headerBase}\n\n${caption}` : headerBase;
            let buf = null;
            try {
                const msgForDl = { key: saved.rawKey || { remoteJid: originChat, id: deletedId }, message: inner };
                if (typeof sock?.downloadMediaMessage === 'function') {
                    buf = await sock.downloadMediaMessage(msgForDl);
                } else {
                    const { downloadMediaMessage } = require('@whiskeysockets/baileys');
                    buf = await downloadMediaMessage(
                        msgForDl,
                        'buffer',
                        {},
                        { reuploadRequest: sock.updateMediaMessage }
                    );
                }
            } catch (_) {
                buf = null;
            }

            if (Buffer.isBuffer(buf) && buf.length) {
                if (kind === 'image') {
                    await sock.sendMessage(targetJid, {
                        image: buf,
                        caption: fullCaption,
                        mimetype: node?.mimetype || 'image/jpeg',
                        mentions,
                    }).catch(() => {});
                    return;
                }
                if (kind === 'video') {
                    await sock.sendMessage(targetJid, {
                        video: buf,
                        caption: fullCaption,
                        mimetype: node?.mimetype || 'video/mp4',
                        ...(node?.gifPlayback ? { gifPlayback: true } : {}),
                        ...(node?.ptv ? { ptv: true } : {}),
                        mentions,
                    }).catch(() => {});
                    return;
                }
                if (kind === 'document') {
                    await sock.sendMessage(targetJid, {
                        document: buf,
                        fileName: node?.fileName || 'file',
                        mimetype: node?.mimetype || 'application/octet-stream',
                        caption: fullCaption,
                        mentions,
                    }).catch(() => {});
                    return;
                }
                if (kind === 'audio') {
                    await sock.sendMessage(targetJid, {
                        text: headerBase,
                        mentions,
                    }).catch(() => {});
                    await sock.sendMessage(targetJid, {
                        audio: buf,
                        ptt: node?.ptt === true,
                        mimetype: node?.mimetype || 'audio/ogg; codecs=opus',
                    }).catch(() => {});
                    return;
                }
                if (kind === 'sticker') {
                    await sock.sendMessage(targetJid, {
                        text: headerBase,
                        mentions,
                    }).catch(() => {});
                    await sock.sendMessage(targetJid, {
                        sticker: buf,
                        mimetype: node?.mimetype || 'image/webp',
                    }).catch(() => {});
                    return;
                }
            }

            // Fallback if WhatsApp CDN media expired / download failed
            const fallbackNote = toSerifBoldItalic('⚠️ Media could not be downloaded (expired).');
            const fallbackBody = caption ? `${fallbackNote}\n\n${caption}` : fallbackNote;
            await sock.sendMessage(targetJid, {
                text: `${headerBase}\n\n${fallbackBody}`,
                mentions,
            }).catch(() => {});
            return;
        }

        // Keep the recovered original message text completely verbatim.
        await sock.sendMessage(targetJid, {
            text: `${headerBase}\n\n${saved.text}`,
            mentions,
        }).catch(() => {});
    }

    async function handleEditEvent(sock, settings, key, rawMessage) {
        if (settings.antiEditMode === 'off') return;
        const extracted = extractEditedInner(rawMessage);
        if (!extracted) return;

        const targetKey = extracted.targetKey || key || {};
        const origId = String(targetKey.id || key?.id || '');
        const chatId = targetKey.remoteJid || key?.remoteJid || '';
        if (!origId || !chatId || chatId === 'status@broadcast') return;

        // Never report the owner's own edits back to the owner.
        if (settings.antiIgnoreOwner && (isSelfActor(sock, key) || isSelfActor(sock, targetKey))) return;

        const newText = extractText(extracted.editedMessage);
        const dedupKey = `${origId}:${newText}`;
        if (editDedup.has(dedupKey)) return;
        editDedup.add(dedupKey);
        trimSet(editDedup, 300);

        const prev = recentMsgs.get(origId) || (() => {
            const m = store?.getMessage?.(chatId, origId) || store?.getMessageById?.(origId);
            if (!m) return null;
            return {
                jid: m.key?.remoteJid || chatId,
                remoteJidAlt: m.key?.remoteJidAlt || '',
                participantAlt: m.key?.participantAlt || '',
                sender: m.key?.participant || m.key?.remoteJid || chatId,
                senderPn: resolvePhoneJid(m.key?.participantAlt, m.key?.participant, m.key?.remoteJidAlt, m.key?.remoteJid),
                text: extractText(m),
            };
        })();

        const originalText = prev ? prev.text : null;
        // Update stored text so subsequent edits diff against the latest version
        if (newText) {
            recentMsgs.set(origId, {
                jid: chatId,
                remoteJidAlt: prev?.remoteJidAlt || targetKey.remoteJidAlt || key?.remoteJidAlt || '',
                participantAlt: prev?.participantAlt || targetKey.participantAlt || key?.participantAlt || '',
                sender: prev?.sender || targetKey.participant || key?.participant || chatId,
                senderPn: prev?.senderPn || '',
                text: newText,
                ts: Date.now(),
            });
        }

        const isGroup = chatId.endsWith('@g.us');
        const mention = await resolveMentionTarget(
            sock,
            prev?.senderPn,
            prev?.participantAlt,
            !isGroup ? prev?.remoteJidAlt : '',
            targetKey.participantAlt,
            key?.participantAlt,
            !isGroup ? (targetKey.remoteJidAlt || key?.remoteJidAlt) : '',
            prev?.sender,
            targetKey.participant,
            key?.participant,
            !isGroup ? chatId : ''
        );
        const mentions = mention.jid ? [mention.jid] : [];
        const targetJid = settings.antiEditMode === 'pm' ? getSelfJid(sock) : chatId;
        const chatLabel = await formatChatLabel(sock, chatId, targetJid, mention);
        const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

        const senderLine = mention.jid
            ? `${toSerifBoldItalic('👤 *Sender:* ')}@${mention.tag}\n`
            : `${toSerifBoldItalic(`👤 *Sender:* ${mention.tag}`)}\n`;
        const chatLine = chatLabel.includes(`@${mention.tag}`)
            ? `${toSerifBoldItalic('📌 *Chat:* 💬 DM (')}@${mention.tag})\n`
            : `${toSerifBoldItalic(`📌 *Chat:* ${chatLabel}`)}\n`;
        const styledHeader =
            `${toSerifBoldItalic('✏️ *EDITED MESSAGE* ✏️\n━━━━━━━━━━━━━━━━━━━━\n')}` +
            `${senderLine}${chatLine}` +
            `${toSerifBoldItalic(`🕐 *Time:* ${timeStr}\n━━━━━━━━━━━━━━━━━━━━\n${READMORE}\n`)}`;
        const origLabel = toSerifBoldItalic('📝 *Original:*\n');
        const editLabel = toSerifBoldItalic('\n\n📝 *Edited to:*\n');
        const footer = '\n━━━━━━━━━━━━━━━━━━━━';

        const origBody = originalText === null
            ? toSerifBoldItalic('_Not cached_')
            : (originalText || toSerifBoldItalic('_Empty_'));
        const editBody = newText || toSerifBoldItalic('_Empty_');

        await sock.sendMessage(targetJid, {
            text: `${styledHeader}${origLabel}${origBody}${editLabel}${editBody}${footer}`,
            mentions,
        }).catch(() => {});
    }

    async function revealViewOnceMedia(sock, targetJid, rawMsg, { quoted = null, prefixLabel = '🔓 Revealed view-once media.', ctx = null, mentions = [] } = {}) {
        // JuneX Ultra reveal fallbacks: try cached original (quoted copy may
        // have URL/directPath stripped), then quoted/raw payloads; per
        // candidate updateMediaMessage reupload request, then
        // downloadMediaMessage, then downloadContentFromMessage stream.
        const sources = [];
        const stanzaId = ctx?.stanzaId || rawMsg?.key?.id;
        const cached = stanzaId ? recentMsgs.get(String(stanzaId)) : null;
        if (cached?.media?.inner) sources.push({ message: cached.media.inner, key: cached.rawKey || rawMsg.key });
        if (rawMsg?.message) sources.push({ message: rawMsg.message, key: rawMsg.key });
        if (ctx?.quotedMessage) {
            sources.push({
                message: ctx.quotedMessage,
                key: {
                    remoteJid: ctx.remoteJid || rawMsg?.key?.remoteJid,
                    remoteJidAlt: ctx.remoteJidAlt || rawMsg?.key?.remoteJidAlt,
                    participant: ctx.participant,
                    id: ctx.stanzaId,
                },
            });
        }
        const candidates = [];
        let mediaType = null;
        for (const source of sources) {
            const info = voMediaInfo(source.message);
            if (!info) continue;
            if (!mediaType) mediaType = info.mediaType;
            if (info.mediaType !== mediaType) continue;
            const hasLocation = Boolean(info.content.url || info.content.directPath || info.content.mediaKey);
            if (!hasLocation && !source.key?.id) continue;
            if (candidates.some((c) => c.content === info.content)) continue;
            candidates.push({ ...info, fullMessage: info.inner, key: source.key });
        }
        if (!candidates.length) return false;

        const baileys = require('@whiskeysockets/baileys');
        const CAP = 64 * 1024 * 1024;
        let buf = null;
        let used = null;
        let lastError = null;
        for (const cand of candidates) {
            try {
                const full = { key: cand.key, message: cand.fullMessage };
                if (!cand.content.url && !cand.content.directPath && cand.content.mediaKey
                    && cand.key?.id && typeof sock.updateMediaMessage === 'function') {
                    await sock.updateMediaMessage(full).catch((e) => { lastError = e; });
                }
                try {
                    const b = await baileys.downloadMediaMessage(full, 'buffer', {}, {
                        reuploadRequest: sock.updateMediaMessage,
                    });
                    if (Buffer.isBuffer(b) && b.length) buf = b;
                } catch (e) { lastError = e; }
                if (!buf && typeof baileys.downloadContentFromMessage === 'function') {
                    const stream = await baileys.downloadContentFromMessage(cand.content, cand.mediaType);
                    const chunks = [];
                    let total = 0;
                    for await (const chunk of stream) {
                        total += chunk.length;
                        if (total > CAP) throw new Error('View-once media too large (max 64MB)');
                        chunks.push(chunk);
                    }
                    if (total) buf = Buffer.concat(chunks);
                }
                if (buf) { used = cand; break; }
            } catch (e) { lastError = e; buf = null; }
        }
        if (!buf || !used) throw new Error(lastError?.message || 'All view-once payloads failed to download');
        if (buf.length > CAP) throw new Error('View-once media too large (max 64MB)');

        const cap = used.content.caption || '';
        const styledCap = toSerifBoldItalic(cap ? `${prefixLabel}\n${cap}` : prefixLabel);
        const sendOpts = quoted ? { quoted } : {};
        const mentionOpts = mentions.length ? { mentions } : {};
        if ((used.mediaType === 'audio' || used.mediaType === 'sticker') && mentions.length) {
            // No caption support: send the attribution header first.
            await sock.sendMessage(targetJid, { text: toSerifBoldItalic(prefixLabel), mentions }, sendOpts).catch(() => {});
        }
        if (used.mediaType === 'image') {
            await sock.sendMessage(targetJid, { image: buf, caption: styledCap, ...mentionOpts }, sendOpts);
        } else if (used.mediaType === 'video') {
            await sock.sendMessage(targetJid, {
                video: buf, caption: styledCap, ...mentionOpts,
                mimetype: used.content.mimetype || 'video/mp4',
                gifPlayback: Boolean(used.content.gifPlayback),
            }, sendOpts);
        } else if (used.mediaType === 'audio') {
            await sock.sendMessage(targetJid, {
                audio: buf,
                mimetype: used.content.mimetype || 'audio/ogg; codecs=opus',
                ptt: Boolean(used.content.ptt),
            }, sendOpts);
        } else if (used.mediaType === 'sticker') {
            await sock.sendMessage(targetJid, { sticker: buf }, sendOpts);
        } else {
            await sock.sendMessage(targetJid, {
                document: buf, caption: styledCap, ...mentionOpts,
                mimetype: used.content.mimetype || 'application/octet-stream',
                fileName: used.content.fileName || 'viewonce.bin',
            }, sendOpts);
        }
        return true;
    }

    async function onMessageUpdate(updates) {
        const sock = getSock();
        if (!sock || !Array.isArray(updates) || !updates.length) return;
        const settings = getSettings();
        for (const item of updates) {
            try {
                const key = item?.key;
                const update = item?.update;
                if (!key || !update) continue;

                // Anti-Edit via messages.update
                if (settings.antiEditMode !== 'off' && update.message) {
                    const edited = extractEditedInner(update.message);
                    if (edited) {
                        await handleEditEvent(sock, settings, key, update.message);
                        continue;
                    }
                }

                // Anti-Delete via messages.update (revoke protocolMessage or stubType 1)
                const proto = update.message?.protocolMessage;
                if (settings.antiDeleteMode !== 'off' && proto && (proto.type === 0 || proto.type === 'REVOKE')) {
                    const deletedId = String(proto.key?.id || key.id || '');
                    await handleRevoke(sock, settings, key.remoteJid, deletedId, key.participant || key.remoteJid, key);
                } else if (settings.antiDeleteMode !== 'off' && update.message === null && update.messageStubType === 1 && key.id) {
                    await handleRevoke(sock, settings, key.remoteJid, String(key.id), key.participant || key.remoteJid, key);
                }
            } catch (_) {}
        }
    }

    async function onCall(calls) {
        const sock = getSock();
        if (!sock || !Array.isArray(calls) || !calls.length) return;
        const settings = getSettings();
        if (!settings.antiCall) return;

        const defaultMessage = ANTICALL_PRESETS[0].message;

        for (const call of calls) {
            try {
                if (!call?.id || !call?.from) continue;
                if (call.status !== 'offer') continue;
                const isGroupCall = [call.groupJid, call.groupId, call.chatId, call.to, call.from]
                    .some((v) => typeof v === 'string' && v.endsWith('@g.us'));
                if (isGroupCall) continue;

                await sock.rejectCall?.(call.id, call.from).catch(() => {});

                if (settings.antiCallNotify !== false) {
                    const callMessage = settings.antiCallMessage || defaultMessage;
                    const caller = await resolveMentionTarget(sock, call.fromAlt, call.participantAlt, call.participant, call.caller, call.peerJid, call.from);
                    const tag = `@${caller.tag}`;
                    const taggedMessage = /\{user\}|\{tag\}|@user\b/i.test(callMessage)
                        ? callMessage.replace(/\{user\}|\{tag\}|@user\b/gi, tag)
                        : `${tag} ${callMessage}`;
                    await sock.sendMessage(call.from, {
                        text: toSerifBoldItalic(taggedMessage),
                        mentions: caller.jid ? [caller.jid] : [],
                    }).catch(() => {});
                }

                if (settings.antiCallAction === 'block') {
                    await sock.updateBlockStatus?.(call.from, 'block').catch(() => {});
                }
            } catch (_) {}
        }
    }

    async function onMessage(msg) {
        const sock = getSock();
        if (!sock || !msg?.key?.remoteJid) return;
        const jid = msg.key.remoteJid;
        const settings = getSettings();

        // 1. Auto status view + auto status react
        if (jid === 'status@broadcast') {
            if (msg.key.fromMe) return;
            const statusTs = Number(msg.messageTimestamp?.toNumber ? msg.messageTimestamp.toNumber() : msg.messageTimestamp) || 0;
            const ageMs = statusTs > 0 ? Math.abs(Date.now() - statusTs * 1000) : 0;
            const isFresh = statusTs === 0 || ageMs < 5 * 60 * 1000;
            if (!isFresh) return;

            const receiptPart = msg.key.participant || msg.participant || '';

            if (settings.autoStatus && msg.key.id && !viewedStatusIds.has(msg.key.id)) {
                viewedStatusIds.add(msg.key.id);
                trimSet(viewedStatusIds, 500);
                try {
                    if (typeof sock.sendReceipt === 'function' && receiptPart) {
                        await sock.sendReceipt('status@broadcast', receiptPart, [msg.key.id], 'read');
                    } else {
                        await sock.readMessages([msg.key]);
                    }
                } catch (_) {
                    try { await sock.readMessages([msg.key]); } catch (_) {}
                }
            }

            if (settings.autoStatusReact && msg.key.id && receiptPart && !reactedStatusIds.has(msg.key.id)) {
                const posterPhone = resolvePhoneJid(msg.key.participantAlt, msg.key.participant, receiptPart);
                const ownPhone = getSelfJid(sock);
                if (posterPhone && ownPhone) {
                    reactedStatusIds.add(msg.key.id);
                    trimSet(reactedStatusIds, 500);
                    const emoji = pickStatusEmoji(settings);
                    const reactKey = {
                        ...msg.key,
                        remoteJid: 'status@broadcast',
                        id: msg.key.id,
                        participant: msg.key.participant || receiptPart,
                        fromMe: false,
                    };
                    await sock.sendMessage(
                        'status@broadcast',
                        { react: { key: reactKey, text: emoji } },
                        { statusJidList: [...new Set([posterPhone, ownPhone])] }
                    ).catch(() => {});
                }
            }
            return;
        }

        const isGroup = jid.endsWith('@g.us');
        const isNewsletter = jid.endsWith('@newsletter');
        const sender = msg.key.participant || jid;
        const fromMe = Boolean(msg.key.fromMe);
        const selfDigits = getSelfDigits(sock);
        learnJidPairs(msg.key.participant, msg.key.participantAlt);
        if (!isGroup) learnJidPairs(jid, msg.key.remoteJidAlt);
        const isRealOwner = fromMe
            || sameUser(sender, `${selfDigits}@s.whatsapp.net`)
            || sameUser(msg.key.participantAlt, `${selfDigits}@s.whatsapp.net`);
        let senderMentionPromise = null;
        const getSenderMention = () => {
            if (!senderMentionPromise) senderMentionPromise = senderMention(sock, msg, sender, jid, isGroup);
            return senderMentionPromise;
        };
        // Sudo users (per-user, set by real owner via .addsudo) can use owner
        // commands + private mode, except .addsudo/.delsudo/.sudolist/.setowner.
        let isSudo = false;
        if (!isRealOwner && settings.sudoUsers.length) {
            const senderPn = resolvePhoneJid(msg.key.participantAlt, !isGroup ? msg.key.remoteJidAlt : '', sender, !isGroup ? jid : '');
            if (senderPn) isSudo = settings.sudoUsers.includes(digits(senderPn));
            else if (isLidJid(sender)) {
                const mention = await getSenderMention().catch(() => null);
                if (mention?.isPhone) isSudo = settings.sudoUsers.includes(digits(mention.jid));
            }
        }
        const isOwner = isRealOwner || isSudo;

        // 2. Auto-read incoming messages
        if (!fromMe && !isNewsletter && settings.autoReadMode !== 'off') {
            const m = settings.autoReadMode;
            const shouldRead =
                m === 'all' ||
                (m === 'pm' && !isGroup) ||
                (m === 'gc' && isGroup) ||
                (m === 'contacts' && !isGroup && isKnownContact(sender));
            if (shouldRead) {
                sock.readMessages?.([msg.key]).catch(() => {});
            }
        }

        // 2b. Auto-presence (autotyping / autorecording / autorecordtype)
        if (!fromMe && !isNewsletter && typeof sock.sendPresenceUpdate === 'function') {
            const pmMode = isGroup ? settings.presenceGroup : settings.presencePm;
            if (pmMode === 'recordtype') {
                sock.sendPresenceUpdate('recording', jid).catch(() => {});
                const t = setTimeout(() => {
                    sock.sendPresenceUpdate('composing', jid).catch(() => {});
                }, 1500);
                t.unref?.();
            } else if (pmMode === 'recording') {
                sock.sendPresenceUpdate('recording', jid).catch(() => {});
            } else if (pmMode === 'typing') {
                sock.sendPresenceUpdate('composing', jid).catch(() => {});
            }
        }

        // 3. Anti-Edit detection (edits arriving via messages.upsert)
        if (settings.antiEditMode !== 'off' && extractEditedInner(msg.message)) {
            await handleEditEvent(sock, settings, msg.key, msg.message);
            return;
        }

        // 4. Anti-Delete revoke recovery
        const proto = msg.message?.protocolMessage;
        if (proto && (proto.type === 0 || proto.type === 'REVOKE')) {
            const deletedId = String(proto.key?.id || '');
            await handleRevoke(sock, settings, jid, deletedId, sender, msg.key);
            return;
        }

        rememberMessage(msg);
        cacheAudioStickerFromMessage(sock, msg);

        // Parse text & check whether it is a command before running Auto-VV / Anti-Link
        const rawBody = (getButtonReplyId(msg) || extractText(msg)).trim();
        const prefix = settings.prefix;
        const hasPrefix = prefix === '' ? true : rawBody.startsWith(prefix);

        let cmd = null;
        let rawArg = '';
        let args = [];
        if (rawBody && hasPrefix) {
            const afterPrefix = prefix ? rawBody.slice(prefix.length).trim() : rawBody;
            const rawParts = afterPrefix.split(/\s+/);
            const rawCmdToken = rawParts[0] || '';
            const candidate = fromSerifBoldItalic(rawCmdToken).toLowerCase();
            if (COMMAND_ALIAS_MAP.has(candidate)) {
                cmd = COMMAND_ALIAS_MAP.get(candidate);
                rawArg = afterPrefix.slice(rawCmdToken.length).trim();
                args = rawParts.slice(1).map((a) => fromSerifBoldItalic(a));
            }
        }

        // 5. Auto View-Once (skip if message caption itself invokes a command)
        if (!cmd && settings.autoVv && !fromMe && isViewOnceMessage(msg.message)) {
            const vid = String(msg.key.id || '');
            if (!vid || !autoVvHandledIds.has(vid)) {
                if (vid) {
                    autoVvHandledIds.add(vid);
                    trimSet(autoVvHandledIds, 400);
                }
                const targetJid = settings.autoVvMode === 'public' ? jid : getSelfJid(sock);
                const mention = settings.autoVvMode === 'public' ? null : await getSenderMention();
                const label = settings.autoVvMode === 'public'
                    ? '🔓 Auto View-Once revealed.'
                    : `🔓 Auto View-Once from @${mention.tag}`;
                await revealViewOnceMedia(sock, targetJid, msg, {
                    quoted: settings.autoVvMode === 'public' ? msg : null,
                    prefixLabel: label,
                    mentions: mention?.jid ? [mention.jid] : [],
                }).catch(() => {});
            }
        }

        // 6. Group anti-link
        if (isGroup && !isOwner && settings.antiLinkGroups?.[jid]) {
            if (/https?:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]+/i.test(rawBody)) {
                try {
                    await sock.sendMessage(jid, { delete: msg.key });
                    const mention = await getSenderMention();
                    await sock.sendMessage(jid, {
                        text: toSerifBoldItalic(`🚫 @${mention.tag} links are not allowed in this group!`),
                        mentions: mention.jid ? [mention.jid] : [],
                    });
                } catch (_) {}
                return;
            }
        }

        if (!cmd) return;

        // Private mode: only owner can run commands
        if (settings.mode === 'private' && !isOwner) return; // owner + sudo only

        const reply = (text, extra = {}) =>
            sock.sendMessage(jid, { text: toSerifBoldItalic(text), ...extra }, { quoted: msg });
        const react = (emoji) =>
            sock.sendMessage(jid, { react: { text: emoji, key: msg.key } }).catch(() => {});

        try {
            // ── .ping (June-X Ultra exact edit-in-place style) ───────────────
            if (cmd === 'ping') {
                const start = performance.now();
                const sent = await sock.sendMessage(
                    jid,
                    { text: toSerifBoldItalic('🏓 Ping...') },
                    { quoted: msg }
                );
                const ping = Math.max(1, Math.round(performance.now() - start));
                const resultText = toSerifBoldItalic(`🔹 ${config.brandName} speed: ${ping} ms`);
                if (sent?.key) {
                    await sock.sendMessage(jid, { text: resultText, edit: sent.key });
                } else {
                    await sock.sendMessage(jid, { text: resultText }, { quoted: msg });
                }
                return;
            }

            // ── .alive (June-X Ultra exact style) ────────────────────────────
            if (cmd === 'alive') {
                const uptimeMs = Date.now() - (getConnectedAt() || Date.now());
                const mem = process.memoryUsage();
                const memUsed = (mem.heapUsed / 1024 / 1024).toFixed(2);
                const memTotal = (mem.heapTotal / 1024 / 1024).toFixed(2);
                await reply([
                    'Bot is online.',
                    `⏱️ Uptime: ${fmtUptime(uptimeMs)}`,
                    `☁️ Platform: ${detectPlatform()}`,
                    `🗄️ Memory: ${memUsed} MB / ${memTotal} MB`,
                ].join('\n'));
                return;
            }

            // ── .uptime / .up (June-X Ultra exact style) ─────────────────────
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
                const url = 'https://minibot.junex.space/login';
                await reply(
                    `🌐 *June Mini Dashboard*\n\n` +
                    `${url}\n\n` +
                    `• *Number:* ${phone}\n` +
                    `• *Password:* the password you chose while pairing`
                );
                return;
            }

            // ── .getpp (June-X Ultra exact style) ────────────────────────────
            if (cmd === 'getpp') {
                const ctx = getQuotedContext(msg);
                let targetUser = null;
                if (Array.isArray(ctx.mentionedJid) && ctx.mentionedJid.length) {
                    targetUser = ctx.mentionedJid[0];
                }
                if (!targetUser && args[0] && !args[0].startsWith('@')) {
                    const num = digits(args[0]);
                    if (num.length >= 6) targetUser = `${num}@s.whatsapp.net`;
                }
                if (!targetUser && ctx.quotedMessage) {
                    if (ctx.participant) targetUser = ctx.participant;
                    else if (!isGroup && jid.endsWith('@s.whatsapp.net')) targetUser = jid;
                }
                if (!targetUser) targetUser = sender;

                if (!targetUser) {
                    await reply(
                        `❌ Could not identify target user.\n\nUsage:\n` +
                        `• ${prefix}getpp 2348012345678\n` +
                        `• ${prefix}getpp @user\n` +
                        `• Reply to a message with ${prefix}getpp`
                    );
                    return;
                }

                const groupMeta = isGroup ? await sock.groupMetadata(jid).catch(() => null) : null;
                const mention = await resolveMentionTarget(sock, targetUser, groupMeta ? { groupMeta } : null);
                const tag = mention.tag;

                let fetched;
                try {
                    fetched = await fetchProfilePicture(sock, targetUser, { groupMeta, jidMap, fetchImpl });
                } catch (e) {
                    const code = e?.output?.statusCode;
                    const m = String(e?.message || '').toLowerCase();
                    if (code === 401 || m.includes('forbidden') || m.includes('unauthorized')) {
                        await reply(`❌ @${tag}'s profile picture is private.`, { mentions: mention.jid ? [mention.jid] : [] });
                        return;
                    }
                    if (code === 404 || code === 500 || m.includes('not found') || m.includes('item-not-found')) {
                        await reply(`❌ No profile picture set for @${tag}.`, { mentions: mention.jid ? [mention.jid] : [] });
                        return;
                    }
                    await reply(`❌ Could not fetch profile picture for @${tag}.`, { mentions: mention.jid ? [mention.jid] : [] });
                    return;
                }

                if (!fetched?.buffer) {
                    await reply(`❌ No profile picture found for @${tag}.`, { mentions: mention.jid ? [mention.jid] : [] });
                    return;
                }

                await sock.sendMessage(
                    jid,
                    {
                        image: fetched.buffer,
                        caption: toSerifBoldItalic(`👤 Profile picture of @${tag}`),
                        mentions: mention.jid ? [mention.jid] : [],
                    },
                    { quoted: msg }
                );
                return;
            }

            // ── .setpp / .setbotpp (June-X Ultra exact style) ────────────────
            if (cmd === 'setpp') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const ctx = getQuotedContext(msg);
                const quotedMsg = ctx.quotedMessage || null;
                const directImg = unwrapMessage(msg.message)?.imageMessage || null;
                const targetMediaMsg = quotedMsg
                    ? (quotedMsg.imageMessage ? { imageMessage: quotedMsg.imageMessage }
                        : quotedMsg.stickerMessage ? { stickerMessage: quotedMsg.stickerMessage } : null)
                    : (directImg ? { imageMessage: directImg } : null);

                if (!quotedMsg && !directImg) {
                    await reply(`⚠️ Please reply to an image or sticker with the ${prefix}setpp command!`);
                    return;
                }
                if (!targetMediaMsg) {
                    await reply('❌ The replied message must contain an image or sticker!');
                    return;
                }
                try {
                    const { downloadMediaMessage } = require('@whiskeysockets/baileys');
                    const buf = await downloadMediaMessage(
                        { key: msg.key, message: targetMediaMsg },
                        'buffer',
                        {},
                        { reuploadRequest: sock.updateMediaMessage }
                    );
                    if (buf.length > 10 * 1024 * 1024) {
                        await reply(`❌ File too large: ${(buf.length / 1024 / 1024).toFixed(2)}MB (max: 10MB)`);
                        return;
                    }
                    await sock.updateProfilePicture(getSelfJid(sock), buf);
                    await reply('✅ Successfully updated bot profile picture!');
                } catch (_) {
                    await reply('❌ Failed to update profile picture!');
                }
                return;
            }

            // ── .play / .ytaudio (June-X Ultra exact style) ──────────────────
            if (cmd === 'play' || cmd === 'ytaudio') {
                const searchQuery = String(rawArg || '').trim();
                if (!searchQuery) {
                    await reply('🎵 Please provide a song name or YouTube URL.');
                    return;
                }
                react('🎼');
                try {
                    const { buffer, title } = await resolvePlayAudio(searchQuery, { fetchImpl });
                    const fileName = `${safePlayTitle(title)}.mp3`;
                    await sock.sendMessage(
                        jid,
                        { audio: buffer, mimetype: 'audio/mpeg', fileName, ptt: false },
                        { quoted: msg }
                    );
                    try {
                        await sock.sendMessage(
                            jid,
                            { document: buffer, mimetype: 'audio/mpeg', fileName },
                            { quoted: msg }
                        );
                    } catch (_) {}
                } catch (err) {
                    await reply(err?.userText || '❌ Download failed. Please try again later.');
                }
                return;
            }

            // ── .ytvideo — playable MP4 captioned with the video title ──────
            if (cmd === 'ytvideo') {
                const input = String(rawArg || '').trim();
                if (!input) { await reply('🎬 Please provide a video name or YouTube URL.'); return; }
                react('🎬');
                try {
                    const r = await resolveVideo(input, { fetchImpl });
                    // strip Junex's trailing " (240p, h264)" technical suffix
                    const title = String(r.title || r.caption || '').split('\n')[0]
                        .replace(/\s*\(\d{3,4}p(?:\s*,\s*[a-z0-9.]+)*\)\s*$/i, '')
                        .trim() || 'Unknown Title';
                    const video = r.media.find((m) => m.type === 'video');
                    if (!video) { await reply('❌ No video stream found for that link.'); return; }
                    await sock.sendMessage(jid, {
                        video: { url: video.url },
                        mimetype: 'video/mp4',
                        fileName: `${safePlayTitle(title)}.mp4`,
                        caption: `_${title.slice(0, 200)}_`,
                    }, { quoted: msg });
                } catch (err) {
                    await reply(err?.userText || '❌ Video download failed. Please try again later.');
                }
                return;
            }


            // ── Simple Tools + Fun (JuneX Ultra style, light/local) ─────────
            if (['repo','ownerinfo','time','date','myid','botinfo','memory','version','calc','reverse','uppercase','lowercase','repeat','wordcount','genpass','qrcode','encode','decode','coinflip','dice','random','choose','eightball','joke','quote','fact','advice','truth','dare','ship','rate'].includes(cmd)) {
                const input = String(rawArg || '').trim();
                const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
                const rawReply = (text) => sock.sendMessage(jid, { text }, { quoted: msg });
                const needText = async () => { if (!input) { await reply(`❌ Usage: ${prefix}${cmd} <text>`); return true; } return false; };
                if (cmd === 'repo') { await reply(`🤖 *${settings.botName}*\n🌐 https://minibot.junex.space\n📡 APIs: https://apisite.junex.space\n👑 By Supreme | JuneX`); return; }
                if (cmd === 'ownerinfo') { await reply(`👑 *Owner:* ${settings.ownerName || sock?.user?.name || `@${phone}`}\n📱 @${phone}\n🤖 *Bot:* ${settings.botName}\n🌐 https://minibot.junex.space`, { mentions: [`${phone}@s.whatsapp.net`] }); return; }
                if (cmd === 'time') { await reply(`🕐 ${new Date().toLocaleTimeString('en-GB', { timeZone: 'Africa/Nairobi' })} (Africa/Nairobi)`); return; }
                if (cmd === 'date') { await reply(`📅 ${new Date().toLocaleDateString('en-GB', { timeZone: 'Africa/Nairobi', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`); return; }
                if (cmd === 'myid') {
                    const mention = await getSenderMention();
                    const chatLabel = isGroup ? jid : (mention.isPhone ? mention.jid : 'Private Chat');
                    await reply(`🆔 *You:* @${mention.tag}\n💬 *Chat:* ${chatLabel}`, { mentions: mention.jid ? [mention.jid] : [] });
                    return;
                }
                if (cmd === 'botinfo') { await reply(`🤖 *${settings.botName}*\n┃ Version: v${process.env.BOT_VERSION || '1.0.0'}\n┃ Commands: ${COMMAND_CATALOG.length}\n┃ Prefix: [ ${prefix || 'none'} ]\n┃ Mode: ${settings.mode}\n┃ Platform: ${detectPlatform()}\n🌐 https://minibot.junex.space`); return; }
                if (cmd === 'memory') { const m = process.memoryUsage(); await reply(`💾 *Memory:* ${(m.rss/1048576).toFixed(1)} MB RSS · ${(m.heapUsed/1048576).toFixed(1)}/${(m.heapTotal/1048576).toFixed(1)} MB heap`); return; }
                if (cmd === 'version') { await reply(`🤖 ${settings.botName} v${process.env.BOT_VERSION || '1.0.0'} · ${COMMAND_CATALOG.length} commands`); return; }
                if (cmd === 'calc') {
                    if (await needText()) return;
                    const expr = input.replace(/\^/g, '**');
                    if (!/^[0-9+\-*/().%\s*]+$/.test(expr) || expr.length > 100) { await reply('❌ Numbers and + - * / ( ) % only.'); return; }
                    try { const v = Function(`"use strict"; return (${expr})`)(); if (!Number.isFinite(v)) throw 0; await reply(`🧮 ${input} = *${Math.round(v * 1e10) / 1e10}*`); }
                    catch (_) { await reply('❌ Invalid calculation.'); }
                    return;
                }
                if (cmd === 'reverse') { if (await needText()) return; await rawReply([...input].reverse().join('')); return; }
                if (cmd === 'uppercase') { if (await needText()) return; await rawReply(input.toUpperCase()); return; }
                if (cmd === 'lowercase') { if (await needText()) return; await rawReply(input.toLowerCase()); return; }
                if (cmd === 'repeat') { if (await needText()) return; await rawReply(input.slice(0, 1000)); return; }
                if (cmd === 'wordcount') { if (await needText()) return; await reply(`📝 Words: *${input.split(/\s+/).filter(Boolean).length}* · Characters: *${input.length}*`); return; }
                if (cmd === 'genpass') {
                    const len = Math.min(64, Math.max(8, parseInt(input, 10) || 16));
                    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%';
                    const { randomInt } = require('crypto');
                    let pw = ''; for (let i = 0; i < len; i++) pw += chars[randomInt(chars.length)];
                    await reply(`🔐 *Generated password (${len}):*\n\`\`\`${pw}\`\`\``); return;
                }
                if (cmd === 'qrcode') {
                    if (await needText()) return;
                    await sock.sendMessage(jid, { image: { url: `https://api.qrserver.com/v1/create-qr-code/?size=512x512&data=${encodeURIComponent(input.slice(0, 500))}` }, caption: toSerifBoldItalic('📷 QR Code') }, { quoted: msg });
                    return;
                }
                if (cmd === 'encode') { if (await needText()) return; await rawReply(Buffer.from(input, 'utf8').toString('base64')); return; }
                if (cmd === 'decode') { if (await needText()) return; try { await rawReply(Buffer.from(input, 'base64').toString('utf8') || '❌ Invalid base64.'); } catch (_) { await reply('❌ Invalid base64.'); } return; }
                if (cmd === 'coinflip') { await reply(`🪙 *${Math.random() < 0.5 ? 'Heads' : 'Tails'}*`); return; }
                if (cmd === 'dice') { await reply(`🎲 You rolled *${1 + Math.floor(Math.random() * 6)}*`); return; }
                if (cmd === 'random') { const max = Math.min(1000000, Math.max(2, parseInt(input, 10) || 100)); await reply(`🎲 Random 1-${max}: *${1 + Math.floor(Math.random() * max)}*`); return; }
                if (cmd === 'choose') {
                    const opts = input.split(/[,|]/).map((x) => x.trim()).filter(Boolean);
                    if (opts.length < 2) { await reply(`❌ Usage: ${prefix}choose pizza, burger, chips`); return; }
                    await reply(`🤔 I choose: *${pick(opts)}*`); return;
                }
                if (cmd === 'eightball') { if (await needText()) return; await reply(`🎱 ${pick(['Yes bro ✅','No bro ❌','Maybe 🤔','Ask again later ⏳','Definitely 🔥','Unlikely 😅','Signs point to yes ✨','Don\'t count on it 🚫'])}`); return; }
                if (cmd === 'joke') { await reply(`😂 ${pick(['Why did the phone go to the doctor? It had a virus!','I told my Wi-Fi we needed space. Now it keeps disconnecting.','Why do programmers prefer dark mode? Because light attracts bugs.','My battery and I have one thing in common: we both die at 1%.','Why did the bot cross the road? To reply faster.'])}`); return; }
                if (cmd === 'quote') { await reply(`✨ ${pick(['Small steps every day beat big plans someday.','Discipline is choosing what you want most over what you want now.','Your only limit is the story you keep telling yourself.','Work in silence, let success make the noise.','Consistency turns average into excellence.'])}`); return; }
                if (cmd === 'fact') { await reply(`🤔 ${pick(['Honey never spoils; 3000-year-old honey is still edible.','Octopuses have three hearts.','Bananas are berries, but strawberries are not.','There are more possible chess games than atoms in the observable universe.','Sea otters hold hands while sleeping so they don\'t drift apart.'])}`); return; }
                if (cmd === 'advice') { await reply(`💡 ${pick(['Drink water and take a short walk bro.','Back up your important files today.','Sleep on big decisions, answer tomorrow.','Learn one small thing daily, it compounds.','Protect your peace, not every message needs a reply.'])}`); return; }
                if (cmd === 'truth') { await reply(`🤫 *Truth:* ${pick(['What is your biggest fear?','Who was your first crush?','What is the most embarrassing thing you have done?','What secret have you never told anyone here?','Who do you text the most?'])}`); return; }
                if (cmd === 'dare') { await reply(`🔥 *Dare:* ${pick(['Send a voice note singing your favourite song.','Change your profile picture for 1 hour.','Text your crush hi right now.','Do 20 push-ups and send proof.','Speak in an accent for the next 5 messages.'])}`); return; }
                if (cmd === 'ship' || cmd === 'rate') {
                    if (await needText()) return;
                    let h = 0; for (const ch of input.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) % 101;
                    await reply(cmd === 'ship' ? `❤️ *${input}* ship: *${h}%* ${h >= 80 ? '🔥' : h >= 50 ? '✨' : '😅'}` : `⭐ *${input}* rating: *${h}%*`);
                    return;
                }
                return;
            }

            // ── Light Junex media: video/tiktok/ig/fb/twitter/lyrics ───────
            if (['video','tiktok','tiktokaudio','instagram','facebook','twitter','lyrics'].includes(cmd)) {
                const input = String(rawArg || '').trim();
                if (!input) { await reply(`❌ Usage: ${prefix}${cmd} ${cmd === 'lyrics' ? '<song title>' : cmd === 'video' ? '<link or video name>' : '<link>'}`); return; }
                react('⏳');
                try {
                    if (cmd === 'lyrics') {
                        const r = await resolveLyrics(input, { fetchImpl });
                        await reply(`🎵 *${r.title}*${r.artist ? ` — ${r.artist}` : ''}\n\n${r.lyrics}`);
                        return;
                    }
                    if (cmd !== 'video' && !/^https?:\/\//i.test(input)) { await reply('❌ Send a valid link.'); return; }
                    const kind = cmd === 'tiktokaudio' ? 'tiktokAudio' : cmd;
                    const r = cmd === 'video' ? await resolveVideo(input, { fetchImpl }) : await resolveJunexMedia(kind, input, { fetchImpl });
                    const cap = toSerifBoldItalic((r.caption || r.title || settings.botName).slice(0, 900));
                    for (let i = 0; i < r.media.length; i++) {
                        const m = r.media[i];
                        const payload = m.type === 'image' ? { image: { url: m.url } }
                            : m.type === 'audio' ? { audio: { url: m.url }, mimetype: 'audio/mpeg', ptt: false }
                            : { video: { url: m.url }, mimetype: 'video/mp4' };
                        if (i === 0 && m.type !== 'audio') payload.caption = cap;
                        await sock.sendMessage(jid, payload, { quoted: msg });
                    }
                    react('✅');
                } catch (err) { react('❌'); await reply(err?.userText || '❌ Download failed. Check link / try again.'); }
                return;
            }

            // ── Important owner commands (per-user owner = paired number) ──
            if (['setbotname','settings','block','unblock','delete','react','leave','setsticker','setmenustyle','setmenuimage','setprofile','getprofile','addsudo','delsudo','sudolist','setowner'].includes(cmd)) {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                if (['addsudo','delsudo','sudolist','setowner'].includes(cmd) && !isRealOwner) {
                    await reply('❌ Real owner only. Sudo cannot manage sudo/owner name.'); return;
                }
                if (cmd === 'setowner') {
                    const name = String(rawArg || '').trim().slice(0, 40);
                    if (!name) { await reply(`👑 Owner name: *${settings.ownerName || sock?.user?.name || phone}*\nUsage: ${prefix}setowner <name>\n${prefix}setowner reset`); return; }
                    if (['reset', 'off', 'default', 'remove'].includes(name.toLowerCase())) {
                        setSettings({ ownerName: '' }); await reply('✅ Owner name reset to WhatsApp name.'); return;
                    }
                    setSettings({ ownerName: name }); await reply(`✅ Owner name set: *${name}*`); return;
                }
                if (cmd === 'sudolist') {
                    if (!settings.sudoUsers.length) { await reply(`👑 *Sudo users:* none\nAdd: ${prefix}addsudo @user|reply|number`); return; }
                    await reply(`👑 *Sudo users (${settings.sudoUsers.length}):*\n` + settings.sudoUsers.map((n, i) => `${i + 1}. @${n}`).join('\n'),
                        { mentions: settings.sudoUsers.map((n) => `${n}@s.whatsapp.net`) });
                    return;
                }
                if (cmd === 'addsudo' || cmd === 'delsudo') {
                    const ctx = getQuotedContext(msg);
                    let target = ctx?.mentionedJid?.[0] || ctx?.participant || null;
                    if (!target && args[0]) { const n = String(args[0]).replace(/\D/g, ''); if (n.length >= 7) target = `${n}@s.whatsapp.net`; }
                    if (!target && !isGroup && !sameUser(jid, `${phone}@s.whatsapp.net`)) target = jid;
                    if (!target) { await reply(`❌ Usage: ${prefix}${cmd} @user | reply | number`); return; }
                    const mention = await resolveMentionTarget(sock, target, isGroup ? { groupJid: jid } : null);
                    if (!mention.isPhone) { await reply(`❌ Could not resolve real number. Use ${prefix}${cmd} <number with country code>`); return; }
                    const num = digits(mention.jid);
                    if (num === digits(phone)) { await reply('❌ Owner is already owner, no sudo needed.'); return; }
                    const list = [...settings.sudoUsers];
                    if (cmd === 'addsudo') {
                        if (list.includes(num)) { await reply(`ℹ️ @${num} is already sudo.`, { mentions: [mention.jid] }); return; }
                        if (list.length >= 20) { await reply('❌ Sudo limit reached (20). Remove one first.'); return; }
                        list.push(num); setSettings({ sudoUsers: list });
                        await reply(`✅ @${num} added as sudo.\nThey can use owner commands (except addsudo/delsudo/setowner).`, { mentions: [mention.jid] }); return;
                    }
                    if (!list.includes(num)) { await reply(`ℹ️ @${num} is not sudo.`, { mentions: [mention.jid] }); return; }
                    setSettings({ sudoUsers: list.filter((n) => n !== num) });
                    await reply(`✅ @${num} removed from sudo.`, { mentions: [mention.jid] }); return;
                }
                if (cmd === 'setmenustyle') {
                    const style = String(args[0] || '').trim();
                    if (!['1', '2', '3'].includes(style)) {
                        await reply(`📋 *Menu Style:* ${settings.menuStyle}\n\n*1* — Current (banner + boxed)\n*2* — Simple text + Ping & Repo buttons\n*3* — Interactive menu\n\nUsage: ${prefix}setmenustyle <1|2|3>`);
                        return;
                    }
                    setSettings({ menuStyle: style });
                    await reply(`✅ Menu style set to *${style}*${style === '1' ? ' (current)' : style === '2' ? ' (simple text + buttons)' : ' (interactive)'}. Try ${prefix}menu`);
                    return;
                }
                if (cmd === 'setmenuimage') {
                    const arg = String(rawArg || '').trim();
                    if (['reset', 'off', 'default', 'remove'].includes(arg.toLowerCase())) {
                        setSettings({ menuImageFile: '', menuImageUrl: '' });
                        await reply('✅ Menu image reset to default banner.'); return;
                    }
                    if (/^https?:\/\//i.test(arg)) {
                        setSettings({ menuImageUrl: arg.slice(0, 500), menuImageFile: '' });
                        await reply('✅ Menu image set from link. Try ' + prefix + 'menu'); return;
                    }
                    const ctx = getQuotedContext(msg);
                    const src = ctx?.quotedMessage?.imageMessage ? { imageMessage: ctx.quotedMessage.imageMessage }
                        : unwrapMessage(msg.message)?.imageMessage ? { imageMessage: unwrapMessage(msg.message).imageMessage } : null;
                    if (!src) { await reply(`🖼️ Reply to an image with ${prefix}setmenuimage, or ${prefix}setmenuimage <image url>, or ${prefix}setmenuimage reset`); return; }
                    const { downloadMediaMessage } = require('@whiskeysockets/baileys');
                    const buf = await downloadMediaMessage({ key: msg.key, message: src }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
                    if (!buf?.length || buf.length > 5 * 1024 * 1024) { await reply('❌ Image too large (max 5MB).'); return; }
                    const dir = path.join(config.dataDir || process.cwd(), 'menu-images');
                    fs.mkdirSync(dir, { recursive: true });
                    const file = `${digits(phone)}.jpg`;
                    fs.writeFileSync(path.join(dir, file), buf);
                    setSettings({ menuImageFile: file, menuImageUrl: '' });
                    await reply('✅ Menu image saved. Try ' + prefix + 'menu'); return;
                }
                if (cmd === 'getprofile') {
                    try {
                        const fetched = await fetchProfilePicture(sock, getSelfJid(sock), { fetchImpl });
                        if (!fetched?.buffer) { await reply('❌ No profile picture set.'); return; }
                        await sock.sendMessage(jid, { image: fetched.buffer, caption: toSerifBoldItalic(`👤 Your profile picture @${phone}`), mentions: [`${phone}@s.whatsapp.net`] }, { quoted: msg });
                    } catch (_) { await reply('❌ No profile picture set / could not fetch.'); }
                    return;
                }
                if (cmd === 'setprofile') {
                    const ctx = getQuotedContext(msg);
                    const q = ctx?.quotedMessage;
                    const src = q?.imageMessage ? { imageMessage: q.imageMessage }
                        : q?.stickerMessage ? { stickerMessage: q.stickerMessage }
                        : unwrapMessage(msg.message)?.imageMessage ? { imageMessage: unwrapMessage(msg.message).imageMessage } : null;
                    if (!src) { await reply(`⚠️ Reply to an image or sticker with ${prefix}setprofile`); return; }
                    const { downloadMediaMessage } = require('@whiskeysockets/baileys');
                    const buf = await downloadMediaMessage({ key: msg.key, message: src }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
                    if (!buf?.length || buf.length > 10 * 1024 * 1024) { await reply('❌ File too large (max 10MB).'); return; }
                    await sock.updateProfilePicture(getSelfJid(sock), buf);
                    await reply('✅ Profile picture updated!'); return;
                }
                if (cmd === 'setbotname') {
                    const name = String(rawArg || '').trim().slice(0, 40);
                    if (!name) { await reply(`🤖 Bot name: *${settings.botName}*\nUsage: ${prefix}setbotname <name>`); return; }
                    setSettings({ botName: name }); await reply(`✅ Bot name set: *${name}*`); return;
                }
                if (cmd === 'setsticker') {
                    const [pack, author] = String(rawArg || '').split('|').map((x) => x.trim().slice(0, 60));
                    if (!pack) { await reply(`🏷️ Pack: *${settings.stickerPack || settings.botName}* | Author: *${settings.stickerAuthor || settings.botName}*\nUsage: ${prefix}setsticker Pack|Author`); return; }
                    setSettings({ stickerPack: pack, stickerAuthor: author || settings.botName });
                    await reply(`✅ Sticker pack: *${pack}* | Author: *${author || settings.botName}*`); return;
                }
                if (cmd === 'settings') {
                    await reply([
                        `⚙️ *${settings.botName} Settings*`,
                        `┃ Prefix: [ ${prefix || 'none'} ]`, `┃ Mode: ${settings.mode}`,
                        `┃ Owner: ${settings.ownerName || sock?.user?.name || phone} (@${phone})`, `┃ Platform: ${detectPlatform()}`,
                        `┃ Sudo: ${settings.sudoUsers.length ? settings.sudoUsers.map((n) => '@' + n).join(', ') : 'none'}`, 
                        `┃ Sticker: ${settings.stickerPack || settings.botName} | ${settings.stickerAuthor || settings.botName}`,
                        `┃ Menu style: ${settings.menuStyle} · Menu image: ${settings.menuImageFile || settings.menuImageUrl ? 'custom' : 'default'}`,
                        `┃ Antidelete: ${settings.antiDeleteMode} · Antiedit: ${settings.antiEditMode}`,
                        `┃ Anticall: ${settings.antiCall ? settings.antiCallAction : 'off'} · Autoread: ${settings.autoReadMode}`,
                        `┃ Uptime: ${fmtUptime(Date.now() - (getConnectedAt() || Date.now()))}`,
                    ].join('\n'), { mentions: [`${phone}@s.whatsapp.net`, ...settings.sudoUsers.map((n) => `${n}@s.whatsapp.net`)] });
                    return;
                }
                if (cmd === 'leave') {
                    if (!isGroup) { await reply('❌ Groups only.'); return; }
                    await reply('👋 Leaving group bro.'); await sock.groupLeave(jid); return;
                }
                if (cmd === 'react') {
                    const ctx = getQuotedContext(msg);
                    const emoji = extractEmojis(rawArg)[0];
                    if (!ctx?.stanzaId || !emoji) { await reply(`❌ Reply to a message: ${prefix}react ❤️`); return; }
                    await sock.sendMessage(jid, { react: { text: emoji, key: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant, fromMe: sameUser(ctx.participant, `${phone}@s.whatsapp.net`) } } });
                    return;
                }
                if (cmd === 'delete') {
                    const ctx = getQuotedContext(msg);
                    if (!ctx?.stanzaId) { await reply(`❌ Reply to a bot message: ${prefix}delete`); return; }
                    await sock.sendMessage(jid, { delete: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant, fromMe: true } });
                    return;
                }
                // block / unblock
                const ctx = getQuotedContext(msg);
                let target = ctx?.mentionedJid?.[0] || ctx?.participant || null;
                if (!target && args[0]) { const n = digits(args[0]); if (n.length >= 6) target = `${n}@s.whatsapp.net`; }
                if (!target && !isGroup) target = jid;
                if (!target || sameUser(target, `${phone}@s.whatsapp.net`)) { await reply(`❌ Usage: ${prefix}${cmd} @user | reply | number`); return; }
                const mention = await resolveMentionTarget(sock, target, isGroup ? { groupJid: jid } : null);
                await sock.updateBlockStatus(mention.isPhone ? mention.jid : target, cmd === 'block' ? 'block' : 'unblock');
                await reply(`${cmd === 'block' ? '🚫 Blocked' : '✅ Unblocked'} @${mention.tag}`, { mentions: mention.jid ? [mention.jid] : [] });
                return;
            }

            // ── .menu (June-X Ultra header + banner + readmore + category boxes)
            if (cmd === 'menu') {
                const msgTsMs = msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now();
                const diff = Date.now() - msgTsMs;
                const speed = (diff > 0 && diff < 60000) ? diff : 1;
                const ownerName = settings.ownerName || sock?.user?.name || phone;
                const totalMem = os.totalmem();
                const botMem = process.memoryUsage().rss;
                const sysUsed = totalMem - os.freemem();

                let out = `┏━━❐◈  ${settings.botName} ◈\n`;
                out += `┃ *Prefix:* [ ${prefix || 'none'} ]\n`;
                out += `┃ *Owner:* ${ownerName}\n`;
                out += `┃ *Mode:* ${settings.mode}\n`;
                out += `┃ *Platform:* ${detectPlatform()}\n`;
                out += `┃ *Speed:* ${speed} ms\n`;
                out += `┃ *Uptime:* ${fmtUptime(Date.now() - (getConnectedAt() || Date.now()))}\n`;
                out += `┃ *Menustyle:* ${settings.menuStyle}\n`;
                out += `┃ *Usage:* ${formatMemory(botMem)} of ${formatMemory(totalMem)}\n`;
                out += `┃ *RAM:* ${progressBar(sysUsed, totalMem)}\n`;
                out += `┃ *Commands:* ${COMMAND_CATALOG.length}\n`;
                out += `┗❐\n${READMORE}\n`;

                let sectionIndex = 0;
                for (const cat of CATEGORY_ORDER) {
                    const cmds = COMMAND_CATALOG.filter((c) => c.category === cat.key);
                    if (!cmds.length) continue;
                    out += `┏━━❐◈  ${cat.menuLabel} ◈\n`;
                    for (const c of cmds) out += `┃◈${c.name}\n`;
                    out += `┗❐\n`;
                    sectionIndex++;
                    out += sectionIndex % 3 === 0 ? `${READMORE}\n` : '\n';
                }
                out += `> ${config.brandName}`;
                const styledMenu = toSerifBoldItalic(out);
                if (settings.menuStyle === '2') {
                    // JuneX Ultra menu style 2: simple text + Ping & Repo buttons,
                    // whole menu in ONE message with read-more, "Powered by" footer only.
                    // Button labels bold (𝗣𝗶𝗻𝗴 𝗕𝗼𝘁 / 𝗢𝗽𝗲𝗻 𝗥𝗲𝗽𝗼) like .repo, id unfonted.
                    const footer = `Powered by ${ownerName}`;
                    try {
                        await sock.sendMessage(jid, {
                            text: styledMenu,
                            footer,
                            mentions: [(await getSenderMention()).jid].filter(Boolean),
                            nativeFlow: [
                                { id: `${prefix}ping`, text: '📍 𝗣𝗶𝗻𝗴 𝗕𝗼𝘁' },
                                {
                                    name: 'cta_url',
                                    buttonParamsJson: JSON.stringify({
                                        display_text: '🔗 𝗢𝗽𝗲𝗻 𝗥𝗲𝗽𝗼',
                                        url: 'https://github.com/imppecable/june-mini-web',
                                    }),
                                },
                            ],
                        }, { quoted: msg });
                    } catch (_) {
                        // Fallback: plain text menu if buttons fail, never lose the menu
                        await sock.sendMessage(jid, { text: `${styledMenu}\n\n${footer}`, mentions: [(await getSenderMention()).jid].filter(Boolean) }, { quoted: msg });
                    }
                    return;
                }
                if (settings.menuStyle === '3') {
                    // Interactive menu (JuneX Ultra menu style 5): viewOnce interactiveMessage, menu in footer
                    try {
                        const { generateWAMessageFromContent } = require('@whiskeysockets/baileys');
                        const massage = generateWAMessageFromContent(jid, {
                            viewOnceMessage: { message: { interactiveMessage: {
                                body: { text: null },
                                footer: { text: styledMenu },
                                nativeFlowMessage: { buttons: [{ text: null }] },
                                contextInfo: { stanzaId: msg.key.id, participant: msg.key.participant || msg.key.remoteJid, remoteJid: msg.key.remoteJid, quotedMessage: msg.message, mentionedJid: [sender] },
                            } } },
                        }, { quoted: msg, userJid: sock.user?.id });
                        await sock.relayMessage(jid, massage.message, { messageId: massage.key.id });
                        return;
                    } catch (_) {
                        await sock.sendMessage(jid, { text: styledMenu }, { quoted: msg });
                        return;
                    }
                }
                // Style 1 (current): banner image (custom via .setmenuimage) + boxed caption
                let banner = null;
                if (settings.menuImageUrl) banner = { url: settings.menuImageUrl };
                else if (settings.menuImageFile) {
                    try { banner = fs.readFileSync(path.join(config.dataDir || process.cwd(), 'menu-images', path.basename(settings.menuImageFile))); } catch (_) { banner = null; }
                }
                if (!banner) banner = getMenuBannerBuffer();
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

            // ── .help [command | category] (June-X Ultra exact style) ────────
            if (cmd === 'help') {
                const query = (args[0] || '').toLowerCase();
                if (query) {
                    const resolvedName = COMMAND_ALIAS_MAP.get(query);
                    if (resolvedName) {
                        const entry = COMMAND_CATALOG.find((c) => c.name === resolvedName);
                        const lines = [`*${prefix}${entry.name}*`];
                        if (entry.desc) lines.push(entry.desc);
                        if (entry.usage) lines.push(`Usage: ${entry.usage.replace(/\{p\}/g, prefix)}`);
                        if (entry.aliases?.length) lines.push(`Aliases: ${entry.aliases.map((a) => `${prefix}${a}`).join(', ')}`);
                        if (entry.ownerOnly) lines.push('Owner only.');
                        if (entry.groupOnly) lines.push('Groups only.');
                        await reply(lines.join('\n'));
                        return;
                    }
                    const cat = CATEGORY_ORDER.find(
                        (c) => c.key === query || c.title.toLowerCase() === query || c.menuLabel.toLowerCase() === query
                    );
                    if (cat) {
                        const cmds = COMMAND_CATALOG.filter((c) => c.category === cat.key);
                        let txt = `*${cat.title}* (${cmds.length})\n`;
                        for (const c of cmds) txt += `${prefix}${c.name} - ${c.desc}\n`;
                        await reply(txt.trimEnd());
                        return;
                    }
                    await reply(`Command not found: ${query}\nUse ${prefix}help to list commands.`);
                    return;
                }

                const lines = [
                    `Commands (${COMMAND_CATALOG.length})`,
                    `Prefix: ${prefix || 'none'} | ${prefix}help <command>`,
                    '',
                ];
                for (const cat of CATEGORY_ORDER) {
                    const cmds = COMMAND_CATALOG.filter((c) => c.category === cat.key);
                    if (!cmds.length) continue;
                    lines.push(`*${cat.title}* (${cmds.length})`);
                    for (const c of cmds) lines.push(`${prefix}${c.name} - ${c.desc}`);
                    lines.push('');
                }
                await reply(lines.join('\n').trimEnd());
                return;
            }

            // ── .mode (June-X Ultra exact style) ─────────────────────────────
            if (cmd === 'mode') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const target = (args[0] || '').toLowerCase();
                if (!target) {
                    const isPub = settings.mode === 'public';
                    await reply(
                        `🤖 *Bot Mode*\n\n` +
                        `Current: ${isPub ? '🌐 PUBLIC' : '🔒 PRIVATE'}\n\n` +
                        `${prefix}mode public — everyone can use commands\n` +
                        `${prefix}mode private — only owner can use commands`
                    );
                    return;
                }
                if (target === 'public' || target === 'private') {
                    setSettings({ mode: target });
                    await reply(
                        target === 'public'
                            ? '🌐 *Bot mode changed to PUBLIC*\nEveryone can now use bot commands.'
                            : '🔒 *Bot mode changed to PRIVATE*\nOnly owner can now use bot commands.'
                    );
                    return;
                }
                await reply(`⚠️ Usage: ${prefix}mode <public | private>`);
                return;
            }

            // ── .setprefix / .prefix (June-X Ultra exact style) ──────────────
            if (cmd === 'setprefix') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                if (!args[0]) {
                    const current = prefix === '' ? '(no prefix)' : prefix;
                    await reply(
                        `📌 Current prefix: ${current}\n\n` +
                        `Usage: ${prefix || '.'}setprefix <symbol | none>\n` +
                        `Examples:\n• ${prefix || '.'}setprefix !\n• ${prefix || '.'}setprefix .\n• ${prefix || '.'}setprefix none`
                    );
                    return;
                }
                const next = args[0].toLowerCase() === 'none' ? '' : args[0].slice(0, 3);
                setSettings({ prefix: next });
                await reply(next === '' ? '✅ Prefix removed — bot now responds to no-prefix commands.' : `✅ Prefix changed to: ${next}`);
                return;
            }

            // ── .autostatusview (June-X Ultra exact style) ───────────────────
            if (cmd === 'autostatusview') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const opt = (args[0] || '').toLowerCase();
                const statusLine = (en) => `👁️ Auto Status View: *${en ? '✅ ON' : '❌ OFF'}*`;
                if (!opt) {
                    await reply(
                        `${statusLine(settings.autoStatus)}\n` +
                        ` ✧ ${prefix}autostatusview on\n` +
                        ` ✧ ${prefix}autostatusview off\n` +
                        ` ✧ ${prefix}autostatusview get`
                    );
                    return;
                }
                if (opt === 'on') {
                    setSettings({ autoStatus: true });
                    await reply('👁️ *Auto Status View turned ON*');
                    return;
                }
                if (opt === 'off') {
                    setSettings({ autoStatus: false });
                    await reply('👁️ *Auto Status View turned OFF*');
                    return;
                }
                if (opt === 'get') {
                    await reply(statusLine(settings.autoStatus));
                    return;
                }
                await reply(`⚠️ Use ${prefix}autostatusview <on/off/get>`);
                return;
            }

            // ── .autostatusreact (June-X Ultra exact style) ──────────────────
            if (cmd === 'autostatusreact') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const opt = (args[0] || '').toLowerCase();
                if (opt === 'on') {
                    setSettings({ autoStatusReact: true });
                    const emojiInfo = settings.autoStatusRandomEmoji && settings.autoStatusEmojiPool.length
                        ? `🎲 Random pool: ${settings.autoStatusEmojiPool.join('  ')}`
                        : `Emoji: ${settings.autoStatusEmoji}`;
                    await reply(`💙 *Status React turned ON*\n${emojiInfo}`);
                    return;
                }
                if (opt === 'off') {
                    setSettings({ autoStatusReact: false });
                    await reply('❌ *Status React turned OFF*');
                    return;
                }
                if (opt === 'get') {
                    await reply(`${settings.autoStatusReact ? '💙' : '❌'} React: *${settings.autoStatusReact ? 'ON' : 'OFF'}*`);
                    return;
                }
                if (opt === 'emoji') {
                    const pool = extractEmojis(rawArg.slice(opt.length).trim());
                    if (!pool.length) {
                        await reply(`⚠️ No valid emojis found.\nExample: ${prefix}autostatusreact emoji 💙 ✅ 💕`);
                        return;
                    }
                    if (pool.length === 1) {
                        setSettings({ autoStatusEmoji: pool[0], autoStatusRandomEmoji: false });
                        await reply(`✅ *React emoji set to:* ${pool[0]}\n_(Random mode turned OFF)_`);
                    } else {
                        setSettings({ autoStatusEmojiPool: pool, autoStatusRandomEmoji: true });
                        await reply(`✅ *Emoji pool set & random mode ON*\nPool (${pool.length}): ${pool.join('  ')}`);
                    }
                    return;
                }
                await reply(`⚠️ Use ${prefix}autostatusreact <on/off/get>`);
                return;
            }

            // ── .autoread (June-X Ultra exact style) ─────────────────────────
            if (cmd === 'autoread') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const opt = (args[0] || '').toLowerCase();
                const usage = `Usage: ${prefix}autoread <off|pm|gc|all|contacts>`;
                if (!opt) {
                    await reply(`${AUTOREAD_LABELS[settings.autoReadMode]}\n${usage}`);
                    return;
                }
                if (!AUTOREAD_MODES.includes(opt)) {
                    await reply(usage);
                    return;
                }
                setSettings({ autoReadMode: opt });
                react(opt === 'off' ? '❌' : '✅');
                await reply(AUTOREAD_LABELS[opt]);
                return;
            }

            // ── .autotyping / .autorecording / .autorecordtype (June-X Ultra exact style)
            if (cmd === 'autotyping' || cmd === 'autorecording' || cmd === 'autorecordtype') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const PRESENCE_META = {
                    autotyping: { mode: 'typing', emoji: '⌨️', label: 'Auto Typing' },
                    autorecording: { mode: 'recording', emoji: '🎙️', label: 'Auto Recording' },
                    autorecordtype: { mode: 'recordtype', emoji: '🎙️⌨️', label: 'Auto Record+Type' },
                };
                const PRESENCE_LABELS = {
                    off: 'off',
                    typing: '⌨️ typing',
                    recording: '🎙️ recording',
                    recordtype: '🎙️⌨️ record+type',
                };
                const { mode, emoji, label } = PRESENCE_META[cmd];
                const scopeArg = (args[0] || '').toLowerCase();
                if (!scopeArg) {
                    await reply(
                        `${emoji} *${label}*\n\n` +
                        `📱 PM       : ${PRESENCE_LABELS[settings.presencePm] || 'off'}\n` +
                        `👥 Group    : ${PRESENCE_LABELS[settings.presenceGroup] || 'off'}\n\n` +
                        `Usage:\n` +
                        `• ${prefix}${cmd} pm     → PM only\n` +
                        `• ${prefix}${cmd} gc     → Groups only\n` +
                        `• ${prefix}${cmd} all    → PM + Groups\n` +
                        `• ${prefix}${cmd} off    → Disable\n` +
                        `_(aliases: dms = pm, group = gc)_`
                    );
                    return;
                }
                let newPm;
                let newGroup;
                let scopeText;
                if (scopeArg === 'off') {
                    newPm = 'off'; newGroup = 'off'; scopeText = 'everywhere';
                } else if (scopeArg === 'all') {
                    newPm = mode; newGroup = mode; scopeText = 'PM + Groups';
                } else if (scopeArg === 'pm' || scopeArg === 'dms') {
                    newPm = mode; newGroup = 'off'; scopeText = 'PM only';
                } else if (scopeArg === 'group' || scopeArg === 'gc') {
                    newPm = 'off'; newGroup = mode; scopeText = 'Groups only';
                } else {
                    await reply(`⚠️ Usage: ${prefix}${cmd} pm|gc|all|off`);
                    return;
                }
                setSettings({ presencePm: newPm, presenceGroup: newGroup });
                if (scopeArg === 'off') {
                    await reply(`${emoji} *${label}* disabled ${scopeText}.`);
                } else {
                    await reply(`${emoji} *${label}* enabled for *${scopeText}* (${PRESENCE_LABELS[mode]}).`);
                }
                return;
            }

            // ── .about / .bio (June-X Ultra WhatsApp About text_status style)
            if (cmd === 'about') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const input = String(rawArg || '').trim();
                if (!input) {
                    const live = await readAbout(sock);
                    const lines = [
                        '📝 *WHATSAPP ABOUT*',
                        '',
                        live?.ok && live.text
                            ? `${live.emoji ? `${live.emoji} ` : ''}_"${live.text}"_`
                            : '_nothing set_',
                    ];
                    if (live?.ok && live.duration) {
                        lines.push(`⏱️ Duration: ${humanDuration(live.duration)}`);
                    }
                    lines.push(
                        '',
                        'Usage:',
                        `• ${prefix}about <text> — set About (24h)`,
                        `• ${prefix}about <text> 8h — set with duration`,
                        `• ${prefix}about clear — clear your About`,
                        `_(max ${ABOUT_MAX_LEN} characters)_`
                    );
                    await reply(lines.join('\n'));
                    return;
                }
                if (input.toLowerCase() === 'clear') {
                    try {
                        await writeAbout(sock, '', 0);
                        await reply('✅ *About cleared.*');
                    } catch (err) {
                        await reply(`❌ *Could not clear About.*\n\n_${err?.message || err}_`);
                    }
                    return;
                }
                const parsedDur = parseDuration(input);
                const bodyText = parsedDur && parsedDur.text ? parsedDur.text : input;
                const seconds = parsedDur && parsedDur.text ? parsedDur.seconds : DEFAULT_DURATION_SEC;
                if (!bodyText) {
                    await reply(`❌ Give some text for your About.\n\nExample: ${prefix}about Free to chat 8h`);
                    return;
                }
                if (bodyText.length > ABOUT_MAX_LEN) {
                    await reply(`❌ *Too long.*\n\n_${bodyText.length} characters, the limit is ${ABOUT_MAX_LEN}._`);
                    return;
                }
                try {
                    await writeAbout(sock, bodyText, seconds);
                    await reply(`✅ *About updated.*\n\n_"${bodyText}"_\n_Expires in ${humanDuration(seconds)}._`);
                } catch (err) {
                    await reply(`❌ *Could not update About.*\n\n_${err?.message || err}_`);
                }
                return;
            }

            // ── .autovv (June-X Ultra exact style) ───────────────────────────
            if (cmd === 'autovv') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const action = (args[0] || '').toLowerCase();
                const usage = `Usage: ${prefix}autovv <on|off|private|public>`;
                if (!action) {
                    await reply(`Auto view-once: *${settings.autoVv ? 'ON' : 'OFF'}* (delivery: *${settings.autoVvMode}*).\n${usage}`);
                    return;
                }
                if (action === 'on') {
                    setSettings({ autoVv: true });
                    await reply(`✅ Auto view-once is *ON* (delivery: *${settings.autoVvMode}*).`);
                    return;
                }
                if (action === 'off') {
                    setSettings({ autoVv: false });
                    await reply('✅ Auto view-once is *OFF*.');
                    return;
                }
                if (action === 'private' || action === 'public') {
                    setSettings({ autoVv: true, autoVvMode: action });
                    const dest = action === 'private' ? "the owner's DM" : 'the same chat';
                    await reply(`✅ Auto view-once is *ON*; detected media will be sent to ${dest}.`);
                    return;
                }
                await reply(usage);
                return;
            }

            // ── .antidelete (June-X Ultra exact style) ───────────────────────
            if (cmd === 'antidelete') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const sub = (args[0] || '').toLowerCase();
                const statusLabel = settings.antiDeleteMode === 'chat'
                    ? '✅ ON — Chat'
                    : settings.antiDeleteMode === 'private'
                        ? '✅ ON — Private'
                        : '❌ OFF';
                if (!sub || sub === 'status') {
                    await reply(`🗑️ Anti-Delete: *${statusLabel}*\n\n${prefix}antidelete on | chat | private | off | status`);
                    return;
                }
                if (sub === 'on') {
                    const mode = settings.antiDeleteMode === 'chat' ? 'chat' : 'private';
                    setSettings({ antiDelete: true, antiDeleteMode: mode });
                    await reply(
                        mode === 'private'
                            ? '🗑️ Anti-Delete is *ON* (Private). Deleted msgs go to owner DM.'
                            : '🗑️ Anti-Delete is *ON* (Chat). Deleted msgs show in each chat.'
                    );
                    return;
                }
                if (sub === 'chat') {
                    setSettings({ antiDelete: true, antiDeleteMode: 'chat' });
                    await reply('🗑️ Anti-Delete set to *Chat*. Deleted msgs show in each chat.');
                    return;
                }
                if (sub === 'private') {
                    setSettings({ antiDelete: true, antiDeleteMode: 'private' });
                    await reply('🗑️ Anti-Delete set to *Private*. Deleted msgs go to owner DM.');
                    return;
                }
                if (sub === 'off') {
                    setSettings({ antiDelete: false, antiDeleteMode: 'off' });
                    await reply('🗑️ Anti-Delete set to *OFF*.');
                    return;
                }
                await reply(`⚠️ Usage: ${prefix}antidelete on | chat | private | off | status`);
                return;
            }

            // ── .antiedit (June-X Ultra exact style) ─────────────────────────
            if (cmd === 'antiedit') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const sub = (args[0] || '').toLowerCase();
                const statusLabel = settings.antiEditMode === 'chat'
                    ? '✅ ON — Chat'
                    : settings.antiEditMode === 'pm'
                        ? '✅ ON — PM'
                        : '❌ OFF';
                if (!sub || sub === 'status') {
                    await reply(`✏️ Anti-Edit: *${statusLabel}*\n\n${prefix}antiedit on | pm | chat | off`);
                    return;
                }
                if (sub === 'on' || sub === 'chat') {
                    setSettings({ antiEditMode: 'chat' });
                    await reply('✏️ Anti-Edit set to *ON* — edits revealed in chat.');
                    return;
                }
                if (sub === 'pm') {
                    setSettings({ antiEditMode: 'pm' });
                    await reply('✏️ Anti-Edit set to *Private* — edits sent to bot self-chat.');
                    return;
                }
                if (sub === 'off') {
                    setSettings({ antiEditMode: 'off' });
                    await reply('✏️ Anti-Edit set to *OFF*.');
                    return;
                }
                await reply(`⚠️ Usage: ${prefix}antiedit on | pm | chat | off | status`);
                return;
            }

            // ── .anticall (June-X Ultra exact style) ─────────────────────────
            if (cmd === 'anticall') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const option = (args[0] || '').toLowerCase();
                if (!option) {
                    const current = settings.antiCall ? `ENABLED (${settings.antiCallAction.toUpperCase()})` : 'DISABLED';
                    await reply(
                        `📵 *Anti-Call System: ${current}*\n\n` +
                        `*Toggle Commands:*\n` +
                        `• \`${prefix}anticall off\` - Disable anti-call\n` +
                        `• \`${prefix}anticall decline\` - Decline calls only\n` +
                        `• \`${prefix}anticall block\` - Decline & block caller\n` +
                        `• \`${prefix}anticall on\` - Enable (same as block)\n\n` +
                        `_Type \`${prefix}anticallmsg\` for all message options._`
                    );
                    return;
                }
                if (!['off', 'decline', 'block', 'on'].includes(option)) {
                    await reply(`⚠️ Usage: \`${prefix}anticall off | decline | block | on\``);
                    return;
                }
                const enabled = option !== 'off';
                const action = option === 'decline' ? 'decline' : 'block';
                setSettings({ antiCall: enabled, antiCallAction: action });
                const replies = {
                    off: '✅ 📵 Anti-Call *OFF*\n\nCalls will be accepted normally.',
                    decline: `✅ 📵 Anti-Call: *Decline Mode*\n\nIncoming calls will be automatically declined.\n_Manage messages with \`${prefix}anticallmsg\`_`,
                    block: `✅ 🚫 Anti-Call: *Block Mode*\n\nIncoming calls will be declined and caller blocked.\n_Customize message with \`${prefix}anticallmsg set\`_`,
                    on: `✅ 🚫 Anti-Call: *Block Mode* (Enabled)\n\nIncoming calls will be declined and caller blocked.\n_Use \`${prefix}anticallmsg\` to manage messages._`,
                };
                await reply(replies[option]);
                return;
            }

            // ── .anticallmsg (June-X Ultra exact style) ──────────────────────
            if (cmd === 'anticallmsg') {
                if (!isOwner) { await reply('❌ Owner only.'); return; }
                const sub = (args[0] || '').toLowerCase();
                if (!sub) {
                    await reply(
                        '📵 *Anti-Call Message Manager*\n\n' +
                        `\`${prefix}anticallmsg set <text>\` - Set custom message\n` +
                        `\`${prefix}anticallmsg view\` - View current message\n` +
                        `\`${prefix}anticallmsg reset\` - Use default message\n` +
                        `\`${prefix}anticallmsg off\` - Disable message sending\n` +
                        `\`${prefix}anticallmsg presets\` - Show preset messages\n` +
                        `\`${prefix}anticallmsg preset <id>\` - Use a preset\n` +
                        `\`${prefix}anticallmsg test\` - Send test message\n\n` +
                        `_Example: \`${prefix}anticallmsg set Sorry, I don't take calls!\`_\n` +
                        `_Aliases: \`${prefix}acmsg\`, \`${prefix}am\`_`
                    );
                    return;
                }
                if (sub === 'set') {
                    const customMessage = rawArg.slice(sub.length).trim();
                    if (!customMessage) {
                        await reply(`❌ Please provide a message.\n\nExample: \`${prefix}anticallmsg set Sorry, I don't accept calls!\``);
                        return;
                    }
                    if (customMessage.length > 500) {
                        await reply('❌ Message is too long. Maximum 500 characters.');
                        return;
                    }
                    setSettings({ antiCallMessage: customMessage, antiCallNotify: true });
                    await reply(`✅ *Custom message set!*\n\n"${customMessage}"`);
                    return;
                }
                if (sub === 'view') {
                    if (!settings.antiCallNotify) {
                        await reply(`📵 *Message sending is disabled.*\n\nUse \`${prefix}anticallmsg reset\` to enable.`);
                        return;
                    }
                    if (settings.antiCallMessage) {
                        await reply(`📝 *Current Custom Message:*\n\n"${settings.antiCallMessage}"`);
                        return;
                    }
                    const p0 = ANTICALL_PRESETS[0];
                    await reply(`📝 *Current Message (Default Preset):*\n\n${p0.emoji} "${p0.message}"`);
                    return;
                }
                if (sub === 'reset') {
                    setSettings({ antiCallMessage: '', antiCallNotify: true });
                    await reply(`✅ *Message reset to default preset.*\n\n📵 "${ANTICALL_PRESETS[0].message}"`);
                    return;
                }
                if (sub === 'off') {
                    setSettings({ antiCallNotify: false });
                    await reply('✅ *Message sending disabled.*\n\nCalls will be declined without sending a message.');
                    return;
                }
                if (sub === 'presets') {
                    let list = '📋 *Available Presets:*\n\n';
                    for (const p of ANTICALL_PRESETS) list += `*${p.id}.* ${p.emoji} "${p.message}"\n\n`;
                    list += `_Use: \`${prefix}anticallmsg preset <id>\`_\n_Example: \`${prefix}anticallmsg preset 3\`_`;
                    await reply(list);
                    return;
                }
                if (sub === 'preset') {
                    const id = parseInt(args[1], 10);
                    const found = ANTICALL_PRESETS.find((p) => p.id === id);
                    if (!found) {
                        await reply(`❌ Invalid preset ID. Choose 1-${ANTICALL_PRESETS.length}.`);
                        return;
                    }
                    setSettings({ antiCallMessage: found.message, antiCallNotify: true });
                    await reply(`✅ *Preset #${id} activated!*\n\n${found.emoji} "${found.message}"`);
                    return;
                }
                if (sub === 'test') {
                    if (!settings.antiCallNotify) {
                        await reply(`📵 *Message sending is disabled.*\n\nEnable it first with \`${prefix}anticallmsg reset\` or \`${prefix}anticallmsg set\`.`);
                        return;
                    }
                    const testMessage = settings.antiCallMessage || ANTICALL_PRESETS[0].message;
                    const mention = await getSenderMention();
                    const tag = `@${mention.tag}`;
                    const taggedMessage = /\{user\}|\{tag\}|@user\b/i.test(testMessage)
                        ? testMessage.replace(/\{user\}|\{tag\}|@user\b/gi, tag)
                        : `${tag} ${testMessage}`;
                    await sock.sendMessage(jid, {
                        text: toSerifBoldItalic(`🧪 *Test Message Preview:*\n\n"${taggedMessage}"`),
                        mentions: mention.jid ? [mention.jid] : [],
                    });
                    await reply('✅ Test message sent! Check the chat above.');
                    return;
                }
                await reply(`❌ Unknown subcommand. Use \`${prefix}anticallmsg\` for help.`);
                return;
            }

            // ── .vv / .viewonce (June-X Ultra style) ─────────────────────────
            if (cmd === 'vv') {
                const ctx = getQuotedContext(msg);
                const quoted = ctx?.quotedMessage;
                if (!quoted) {
                    await reply(`❌ Reply to a view-once message with ${prefix}vv.`);
                    return;
                }
                const cachedVo = ctx.stanzaId ? recentMsgs.get(String(ctx.stanzaId)) : null;
                if (!isViewOnceMessage(quoted) && !cachedVo?.media?.isViewOnce) {
                    await reply('❌ The replied message is not a view-once image, video or audio.');
                    return;
                }
                react('⏳');
                try {
                    const ok = await revealViewOnceMedia(sock, jid, { key: msg.key, message: quoted }, {
                        quoted: msg,
                        prefixLabel: '🔓 Revealed view-once media.',
                        ctx,
                    });
                    if (!ok) await reply('❌ No downloadable view-once media found (it may have expired).');
                    else react('✅');
                } catch (e) {
                    await reply(`❌ View-once reveal failed: ${String(e?.message || e).slice(0, 140)}`);
                }
                return;
            }

            // ── Light sticker cmds: sticker/take/crop/toimg/stickeraudio ──
            if (['sticker','take','crop','toimg','stickeraudio'].includes(cmd)) {
                const inner = unwrapMessage(msg.message);
                const ctx = getQuotedContext(msg);
                const quoted = ctx?.quotedMessage;
                const src = unwrapMessage(quoted || inner);
                const kind = src?.imageMessage ? 'image' : src?.videoMessage ? 'video'
                    : src?.stickerMessage ? 'sticker' : src?.audioMessage ? 'audio' : null;
                const node = kind ? src[`${kind}Message`] : null;
                const [argPack, argAuthor] = String(rawArg || '').split('|').map((x) => x.trim().slice(0, 60));
                // .take/.as pack = sender display name, author = DB stickerAuthor/botName
                const pack = argPack || msg.pushName || settings.stickerPack || settings.botName;
                const author = argAuthor || settings.stickerAuthor || settings.botName;
                const sessionKey = `${jid}:${sender}`;
                const downloadSrc = async () => {
                    const { downloadMediaMessage } = require('@whiskeysockets/baileys');
                    const buf = await downloadMediaMessage({ key: msg.key, message: src }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
                    if (buf.length > 16 * 1024 * 1024) throw new Error('Media too large (max 16MB light).');
                    return buf;
                };

                if (cmd === 'stickeraudio') {
                    if (/^cancel$/i.test(String(rawArg || '').trim())) {
                        asSessions.delete(sessionKey);
                        await reply('✅ Sound-sticker session cancelled.');
                        return;
                    }
                    const session = asSessions.get(sessionKey);
                    const active = session && session.expires > Date.now() ? session : null;
                    if (!active) asSessions.delete(sessionKey);
                    if (!kind) {
                        await reply(active
                            ? `🔊 Sticker ready! Reply to an audio / voice note with ${prefix}as within 60s.\nCancel: ${prefix}as cancel`
                            : `🔊 *Sound Sticker*\n➤ Reply to a *video* with ${prefix}as — sticker + its sound\n➤ Reply to an *image/sticker* with ${prefix}as, then reply to an *audio* with ${prefix}as\n➤ Reply to an *audio* with ${prefix}as — waveform sticker\n◷ Sound limit: 10 seconds · Pack: ${prefix}as Pack|Author`);
                        return;
                    }
                    react('⏳');
                    const buf = await downloadSrc();
                    // Staged image/sticker + this audio/video sound
                    if (active && (kind === 'audio' || kind === 'video')) {
                        const sound = await prepareStickerSound(buf, node?.seconds);
                        const ok = await sendAudioSticker(sock, jid, active.webp, sound.data, sound.seconds, msg);
                        asSessions.delete(sessionKey);
                        if (!ok) await reply('⚠️ Sound could not attach, sent plain sticker.');
                        react('✅');
                        return;
                    }
                    if (kind === 'video') {
                        const webp = addStickerExif(await imageBufferToWebp(buf, { animated: true }), pack, author);
                        const sound = await prepareStickerSound(buf, node?.seconds);
                        const ok = await sendAudioSticker(sock, jid, webp, sound.data, sound.seconds, msg);
                        if (!ok) await reply('⚠️ Sound could not attach, sent plain sticker.');
                        react('✅');
                        return;
                    }
                    if (kind === 'audio') {
                        const webp = addStickerExif(await audioVisualWebp(buf), pack, author);
                        const sound = await prepareStickerSound(buf, node?.seconds);
                        const ok = await sendAudioSticker(sock, jid, webp, sound.data, sound.seconds, msg);
                        if (!ok) await reply('⚠️ Sound could not attach, sent plain sticker.');
                        react('✅');
                        return;
                    }
                    // image/sticker: keep its own sound if it is an audiosticker
                    if (kind === 'sticker') {
                        const own = await resolveStickerSound(sock, msg, src, ctx);
                        if (own) {
                            const webp = addStickerExif(buf, pack, author);
                            const sound = await prepareStickerSound(own.buf, own.seconds);
                            const ok = await sendAudioSticker(sock, jid, webp, sound.data, sound.seconds, msg);
                            if (!ok) await reply('⚠️ Sound could not attach, sent plain sticker.');
                            react('✅');
                            return;
                        }
                    }
                    const webp = addStickerExif(
                        kind === 'sticker' ? buf : await imageBufferToWebp(buf, {}), pack, author);
                    asSessions.set(sessionKey, { webp, pack, author, expires: Date.now() + 60000 });
                    await reply(`🔊 Sticker staged! Now reply to an audio / voice note with ${prefix}as within 60s.\nCancel: ${prefix}as cancel`);
                    return;
                }

                if (!kind || kind === 'audio' || (cmd === 'toimg' && kind !== 'sticker')) {
                    await reply(cmd === 'toimg' ? `❌ Reply to a sticker with ${prefix}toimg.`
                        : `❌ Reply to an image, short video or sticker with ${prefix}${cmd}.`);
                    return;
                }
                react('⏳');
                const buf = await downloadSrc();
                if (cmd === 'toimg') {
                    await sock.sendMessage(jid, { image: buf, caption: toSerifBoldItalic(settings.botName) }, { quoted: msg });
                    return;
                }
                let webp = kind === 'sticker' && cmd === 'take' ? buf
                    : await imageBufferToWebp(buf, { animated: kind === 'video', crop: cmd === 'crop' });
                const usePack = cmd === 'take' ? pack : (argPack || settings.stickerPack || msg.pushName || settings.botName);
                webp = addStickerExif(webp, usePack, author);
                // .take keeps an audiosticker's sound (cached by hash at receipt)
                if (cmd === 'take' && kind === 'sticker') {
                    const own = await resolveStickerSound(sock, msg, src, ctx);
                    if (own) {
                        const sound = await prepareStickerSound(own.buf, own.seconds);
                        const ok = await sendAudioSticker(sock, jid, webp, sound.data, sound.seconds, msg);
                        if (!ok) await reply('⚠️ Sound could not attach, sent plain sticker.');
                        react('✅');
                        return;
                    }
                }
                await sock.sendMessage(jid, { sticker: webp }, { quoted: msg });
                react('✅');
                return;
            }

            // ── All 14 App-State Commands (June-X Ultra exact style) ─────────
            let isGroupAdmin = false;
            if (isGroup && (cmd === 'clearchat' || cmd === 'deletechat')) {
                const meta = await sock.groupMetadata(jid).catch(() => null);
                const part = meta?.participants?.find((p) => sameUser(p.id, sender) || sameUser(p.phoneNumber, sender));
                isGroupAdmin = Boolean(part && (part.admin === 'admin' || part.admin === 'superadmin'));
            }
            const handledAppState = await handleAppStateCommand({
                cmd,
                args,
                rawArg,
                sock,
                msg,
                jid,
                isGroup,
                fromMe,
                isOwner,
                isGroupAdmin,
                prefix,
                store,
                selfDigits,
                reply,
            });
            if (handledAppState) return;

            // ── Group commands (June-X Ultra exact styles) ───────────────────
            if (['groupinfo', 'tagall', 'hidetag', 'antilink', 'kick', 'promote', 'demote', 'grouplink', 'setgroupname', 'setgroupdesc', 'groupopen', 'groupclose', 'getgprofile', 'setgprofile', 'removegprofile'].includes(cmd)) {
                if (!isGroup) { await reply('❌ This command only works in groups.'); return; }
                const meta = await sock.groupMetadata(jid);
                const participants = meta?.participants || [];
                const admins = participants.filter((p) => p.admin === 'admin' || p.admin === 'superadmin');
                const senderIsAdmin = isOwner || admins.some((p) => sameUser(p.id, sender) || sameUser(p.phoneNumber, sender));

                if (cmd === 'groupinfo') {
                    const desc = meta.desc || 'No description';
                    const createdDate = meta.creation ? new Date(meta.creation * 1000).toLocaleDateString() : 'Unknown';
                    const antilinkOn = Boolean(settings.antiLinkGroups?.[jid]);
                    let info = `📋 *GROUP INFORMATION*\n\n`;
                    info += `🏷️ *Name:* ${meta.subject || 'Unknown'}\n`;
                    info += `🆔 *ID:* ${meta.id}\n`;
                    info += `👥 *Members:* ${participants.length}\n`;
                    info += `👑 *Admins:* ${admins.length}\n`;
                    info += `📝 *Description:*\n${desc}\n\n`;
                    info += `🔒 *Restricted:* ${meta.restrict ? 'Yes' : 'No'}\n`;
                    info += `📢 *Announce Only:* ${meta.announce ? 'Yes' : 'No'}\n`;
                    info += `📅 *Created:* ${createdDate}\n`;
                    info += `🔗 *Antilink:* ${antilinkOn ? 'ON' : 'OFF'}\n\n`;
                    info += `👑 *Admins List:*\n`;
                    const adminMentions = await participantMentions(sock, admins, meta);
                    adminMentions.forEach((m, i) => {
                        info += `${i + 1}. @${m.tag}\n`;
                    });
                    await reply(info.trimEnd(), { mentions: adminMentions.map((m) => m.jid).filter(Boolean) });
                    return;
                }

                if (cmd === 'grouplink') {
                    const code = await sock.groupInviteCode(jid);
                    await reply(`🔗 *${meta.subject || 'Group'} invite link*\nhttps://chat.whatsapp.com/${code}`);
                    return;
                }
                if (cmd === 'getgprofile') {
                    try {
                        const fetched = await fetchProfilePicture(sock, jid, { fetchImpl });
                        if (!fetched?.buffer) { await reply('❌ No group profile picture set.'); return; }
                        await sock.sendMessage(jid, { image: fetched.buffer, caption: toSerifBoldItalic(`👥 ${meta.subject || 'Group'} profile picture`) }, { quoted: msg });
                    } catch (_) { await reply('❌ No group profile picture set / could not fetch.'); }
                    return;
                }
                if (!senderIsAdmin) { await reply('❌ Admins or owner only.'); return; }
                if (cmd === 'setgprofile') {
                    const ctx = getQuotedContext(msg);
                    const q = ctx?.quotedMessage;
                    const src = q?.imageMessage ? { imageMessage: q.imageMessage }
                        : q?.stickerMessage ? { stickerMessage: q.stickerMessage }
                        : unwrapMessage(msg.message)?.imageMessage ? { imageMessage: unwrapMessage(msg.message).imageMessage } : null;
                    if (!src) { await reply(`⚠️ Reply to an image or sticker with ${prefix}setgprofile`); return; }
                    const { downloadMediaMessage } = require('@whiskeysockets/baileys');
                    const buf = await downloadMediaMessage({ key: msg.key, message: src }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
                    if (!buf?.length || buf.length > 10 * 1024 * 1024) { await reply('❌ File too large (max 10MB).'); return; }
                    await sock.updateProfilePicture(jid, buf);
                    await reply('✅ Group profile picture updated!'); return;
                }
                if (cmd === 'removegprofile') {
                    if (typeof sock.removeProfilePicture !== 'function') { await reply('❌ Remove profile picture not supported by this Baileys build.'); return; }
                    await sock.removeProfilePicture(jid);
                    await reply('✅ Group profile picture removed!'); return;
                }
                if (cmd === 'setgroupname') {
                    if (!rawArg) { await reply(`❌ Usage: ${prefix}setgroupname <name>`); return; }
                    await sock.groupUpdateSubject(jid, rawArg.slice(0, 100));
                    await reply('✅ Group name updated.'); return;
                }
                if (cmd === 'setgroupdesc') {
                    if (!rawArg) { await reply(`❌ Usage: ${prefix}setgroupdesc <text>`); return; }
                    await sock.groupUpdateDescription(jid, rawArg.slice(0, 512));
                    await reply('✅ Group description updated.'); return;
                }
                if (cmd === 'groupopen' || cmd === 'groupclose') {
                    await sock.groupSettingUpdate(jid, cmd === 'groupopen' ? 'not_announcement' : 'announcement');
                    await reply(cmd === 'groupopen' ? '🔓 Group opened, everyone can send.' : '🔒 Group closed, admins only can send.'); return;
                }

                if (cmd === 'antilink') {
                    const opt = (args[0] || '').toLowerCase();
                    const currentlyOn = Boolean(settings.antiLinkGroups?.[jid]);
                    if (!opt) {
                        await reply(
                            `🔗 *Antilink*\n` +
                            `Status: *${currentlyOn ? '✅ ON' : '❌ OFF'}* | Action: *🗑️ Delete message*\n\n` +
                            `• ${prefix}antilink on — Enable\n` +
                            `• ${prefix}antilink off — Disable`
                        );
                        return;
                    }
                    if (opt === 'on' || opt === 'off') {
                        const map = { ...settings.antiLinkGroups, [jid]: opt === 'on' };
                        setSettings({ antiLinkGroups: map });
                        react(opt === 'on' ? '🔗' : '❌');
                        await reply(opt === 'on' ? '🔗 *Antilink ON* ✅' : '🔗 *Antilink OFF* ❌');
                        return;
                    }
                    await reply(`❌ Unknown option.\n\nUse ${prefix}antilink on | off`);
                    return;
                }

                if (cmd === 'tagall') {
                    const resolved = await participantMentions(sock, participants, meta);
                    const mentions = resolved.map((m) => m.jid).filter(Boolean);
                    const note = rawArg || 'Attention everyone!';
                    let out = `📢 *GROUP ANNOUNCEMENT*\n\n`;
                    out += `💬 *Message:* ${note}\n\n`;
                    out += `👥 *Tagged Members:*\n`;
                    resolved.forEach((m, i) => {
                        out += `${i + 1}. @${m.tag}\n`;
                    });
                    await sock.sendMessage(jid, { text: toSerifBoldItalic(out.trimEnd()), mentions }, { quoted: msg });
                    return;
                }

                if (cmd === 'hidetag') {
                    const mentions = (await participantMentions(sock, participants, meta)).map((m) => m.jid).filter(Boolean);
                    const note = rawArg || 'Attention everyone!';
                    await sock.sendMessage(jid, { text: toSerifBoldItalic(note), mentions }, { quoted: msg });
                    return;
                }

                // kick / promote / demote
                const ctx = getQuotedContext(msg);
                const targets = [];
                if (Array.isArray(ctx?.mentionedJid)) targets.push(...ctx.mentionedJid);
                if (!targets.length && ctx?.participant) targets.push(ctx.participant);
                if (!targets.length) {
                    await reply(`❌ Mention a user or reply to their message.\n\nUsage: ${prefix}${cmd} @user`);
                    return;
                }
                const action = cmd === 'kick' ? 'remove' : cmd;
                await sock.groupParticipantsUpdate(jid, targets, action);
                const label = cmd === 'kick' ? 'removed from the group' : cmd === 'promote' ? 'promoted to admin' : 'demoted from admin';
                const targetMentions = await Promise.all(targets.map((t) => resolveMentionTarget(sock, t, { groupMeta: meta })));
                await reply(`✅ ${targetMentions.map((m) => `@${m.tag}`).join(', ')} has been ${label}!`, { mentions: targetMentions.map((m) => m.jid).filter(Boolean) });
                return;
            }
        } catch (err) {
            await reply(`❌ Error: ${String(err?.message || 'command failed').split('\n')[0].slice(0, 180)}`).catch(() => {});
        }
    }

    return {
        onMessage,
        onMessageUpdate,
        onCall,
        getSettings,
    };
}

module.exports = {
    createMiniBot,
    toSerifBoldItalic,
    fromSerifBoldItalic,
    COMMAND_CATALOG,
    ANTICALL_PRESETS,
    addStickerExif,
};
