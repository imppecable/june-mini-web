/**
 * June-X Ultra — Web Chat persistence (utils/webChatStore.js)
 *
 * Four jobs:
 *   1. Message search index — every message is written to a small SQLite
 *      database (better-sqlite3, already a project dependency) so the web
 *      chat can search and page through history that survives restarts.
 *   2. Phonebook — number → WhatsApp profile name (pushName), persisted to a
 *      JSON file, so the chat list shows "Amaka" instead of 2348111111111.
 *   3. Message meta — per-message status (✓/✓✓ ticks), reactions, quoted
 *      blocks, edits, deletes and poll state.
 *   4. Read state — per-chat last-read timestamp that drives unread badges.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { openWebChatDb } = require('./sqliteDriver');
const {
    messageText,
    msgTs,
    digits,
    msgSenderOf,
    unwrapMessage,
    cleanDisplayName,
    isUsernameHandle,
    normalizeUsernameHandle,
    formatCallDurationLabel,
    parseCallDurationText,
} = require('./webChatText');

const MAX_ROWS = 500000;
const RETENTION_MS = 365 * 24 * 60 * 60 * 1000; // keep a year of indexed history, like WhatsApp
const DEFAULT_RAW_RETENTION_DAYS = 30;          // keep 30 days of raw JSON payloads (deleted media recovery, media re-fetch)

function createWebChatStore({ dbPath, phonebookPath, log, sqliteCacheKb } = {}) {
    try { fs.mkdirSync(path.dirname(dbPath), { recursive: true }); } catch (_) {}
    try { fs.mkdirSync(path.dirname(phonebookPath), { recursive: true }); } catch (_) {}

    const db = openWebChatDb(dbPath, { log, cacheSizeKb: sqliteCacheKb });
    db.exec(`
        CREATE TABLE IF NOT EXISTS webchat_messages (
            chat_jid  TEXT NOT NULL,
            msg_id    TEXT NOT NULL,
            from_me   INTEGER NOT NULL,
            sender    TEXT,
            push_name TEXT,
            text      TEXT,
            ts        INTEGER NOT NULL,
            PRIMARY KEY (chat_jid, msg_id)
        );
        CREATE INDEX IF NOT EXISTS idx_webchat_text ON webchat_messages(text);
        CREATE INDEX IF NOT EXISTS idx_webchat_ts ON webchat_messages(ts);
        CREATE INDEX IF NOT EXISTS idx_webchat_chat_ts ON webchat_messages(chat_jid, ts);
        CREATE INDEX IF NOT EXISTS idx_webchat_messages_msgid ON webchat_messages(msg_id);
        CREATE TABLE IF NOT EXISTS webchat_meta (
            chat_jid   TEXT NOT NULL,
            msg_id     TEXT NOT NULL,
            status     INTEGER,
            reactions  TEXT,
            edited     INTEGER DEFAULT 0,
            deleted    INTEGER DEFAULT 0,
            quoted     TEXT,
            updated_ts INTEGER NOT NULL,
            PRIMARY KEY (chat_jid, msg_id)
        );
        CREATE INDEX IF NOT EXISTS idx_webchat_meta_msgid ON webchat_meta(msg_id);
        CREATE TABLE IF NOT EXISTS webchat_raw (
            chat_jid TEXT NOT NULL,
            msg_id   TEXT NOT NULL,
            ts       INTEGER NOT NULL,
            body     TEXT NOT NULL,
            PRIMARY KEY (chat_jid, msg_id)
        );
        CREATE TABLE IF NOT EXISTS webchat_read (
            chat_jid     TEXT PRIMARY KEY,
            last_read_ts INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS webchat_archived (
            chat_jid TEXT PRIMARY KEY,
            archived INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS webchat_calls (
            call_id   TEXT PRIMARY KEY,
            chat_jid  TEXT NOT NULL,
            direction TEXT NOT NULL,
            outcome   TEXT NOT NULL,
            is_video  INTEGER NOT NULL,
            ts        INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS webchat_flags (
            chat_jid      TEXT PRIMARY KEY,
            pinned        INTEGER NOT NULL DEFAULT 0,
            manual_unread INTEGER NOT NULL DEFAULT 0,
            blocked       INTEGER NOT NULL DEFAULT 0,
            business      INTEGER NOT NULL DEFAULT 0,
            suspended     INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS webchat_chats (
            chat_jid        TEXT PRIMARY KEY,
            name            TEXT,
            is_group        INTEGER NOT NULL DEFAULT 0,
            last_ts         INTEGER NOT NULL DEFAULT 0,
            preview         TEXT,
            unread_count    INTEGER NOT NULL DEFAULT 0,
            mute_end        INTEGER NOT NULL DEFAULT 0,
            updated_ts      INTEGER NOT NULL DEFAULT 0,
            last_from_me    INTEGER NOT NULL DEFAULT 0,
            last_msg_id     TEXT,
            last_media      TEXT,
            unread_mentions INTEGER NOT NULL DEFAULT 0,
            last_reaction   TEXT,
            last_sender     TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_webchat_chats_ts ON webchat_chats(last_ts DESC);
        CREATE TABLE IF NOT EXISTS webchat_member_labels (
            group_jid  TEXT NOT NULL,
            member_jid TEXT NOT NULL,
            label      TEXT NOT NULL,
            updated_ts INTEGER NOT NULL,
            PRIMARY KEY (group_jid, member_jid)
        );
        CREATE TABLE IF NOT EXISTS webchat_pinned_msgs (
            chat_jid   TEXT PRIMARY KEY,
            msg_id     TEXT NOT NULL,
            sender     TEXT NOT NULL DEFAULT '',
            text       TEXT NOT NULL DEFAULT '',
            ts         INTEGER NOT NULL,
            expires_ts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS webchat_channels (
            chat_jid     TEXT PRIMARY KEY,
            name         TEXT NOT NULL DEFAULT '',
            description  TEXT NOT NULL DEFAULT '',
            picture_url  TEXT NOT NULL DEFAULT '',
            subscribers  INTEGER NOT NULL DEFAULT 0,
            role         TEXT NOT NULL DEFAULT '',
            can_post     INTEGER NOT NULL DEFAULT 0,
            created_ts   INTEGER NOT NULL DEFAULT 0,
            unread_count INTEGER NOT NULL DEFAULT 0,
            updated_ts   INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS webchat_meta_ai_threads (
            thread_jid  TEXT PRIMARY KEY,
            name        TEXT NOT NULL DEFAULT '',
            emoji       TEXT NOT NULL DEFAULT '',
            isolated    INTEGER NOT NULL DEFAULT 0,
            created_ts  INTEGER NOT NULL DEFAULT 0,
            updated_ts  INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS webchat_meta_ai_messages (
            msg_id       TEXT PRIMARY KEY,
            thread_jid   TEXT NOT NULL,
            role         TEXT NOT NULL,
            text         TEXT NOT NULL DEFAULT '',
            image_data   TEXT NOT NULL DEFAULT '',
            image_mime   TEXT NOT NULL DEFAULT '',
            sources_json TEXT NOT NULL DEFAULT '[]',
            route        TEXT NOT NULL DEFAULT '',
            think_hard   INTEGER NOT NULL DEFAULT 0,
            ts           INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_meta_ai_msg_thread_ts
            ON webchat_meta_ai_messages (thread_jid, ts);
        CREATE TABLE IF NOT EXISTS webchat_status_mutes (
            jid        TEXT PRIMARY KEY,
            muted      INTEGER NOT NULL DEFAULT 1,
            updated_ts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS webchat_status_notify (
            jid        TEXT PRIMARY KEY,
            enabled    INTEGER NOT NULL DEFAULT 1,
            updated_ts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS webchat_avatars (
            jid        TEXT PRIMARY KEY,
            mime       TEXT NOT NULL DEFAULT 'image/jpeg',
            data_b64   TEXT NOT NULL DEFAULT '',
            etag       TEXT NOT NULL DEFAULT '',
            missing    INTEGER NOT NULL DEFAULT 0,
            updated_ts INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_webchat_avatars_ts ON webchat_avatars(updated_ts);
        CREATE INDEX IF NOT EXISTS idx_webchat_raw_ts ON webchat_raw(ts);
        CREATE TABLE IF NOT EXISTS webchat_kv (
            k TEXT PRIMARY KEY,
            v TEXT NOT NULL DEFAULT ''
        );
    `);

    function runInTransaction(fn) {
        if (typeof db.runInTransaction === 'function') {
            return db.runInTransaction(fn);
        }
        return fn();
    }

    const getKvStmt = db.prepare('SELECT v FROM webchat_kv WHERE k = ?');
    const setKvStmt = db.prepare(
        'INSERT INTO webchat_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
    );
    function getKv(key) {
        try {
            const row = getKvStmt.get(String(key));
            return row ? String(row.v) : null;
        } catch (_) {
            return null;
        }
    }
    function setKv(key, val) {
        try {
            setKvStmt.run(String(key), String(val ?? ''));
        } catch (_) {}
    }

    // Self-heal legacy group rows whose sender was stored as the group's own @g.us JID
    // (earlier builds ignored top-level HistorySync `msg.participant`). Recover real
    // senders from saved raw frames when available, then clear any remaining @g.us senders.
    function repairLegacyGroupSenders() {
        try {
            const badRaw = db.prepare(
                `SELECT m.chat_jid, m.msg_id, r.body
                   FROM webchat_messages m
                   JOIN webchat_raw r ON r.chat_jid = m.chat_jid AND r.msg_id = m.msg_id
                  WHERE m.chat_jid LIKE '%@g.us' AND m.sender LIKE '%@g.us'`
            ).all();
            if (badRaw.length) {
                const fixStmt = db.prepare(
                    `UPDATE webchat_messages
                        SET sender = ?, push_name = CASE WHEN push_name = '' AND ? <> '' THEN ? ELSE push_name END
                      WHERE chat_jid = ? AND msg_id = ?`
                );
                runInTransaction(() => {
                    for (const row of badRaw) {
                        try {
                            const parsed = JSON.parse(row.body);
                            const realSender = msgSenderOf(parsed);
                            if (realSender && !realSender.endsWith('@g.us')) {
                                const realPush = cleanDisplayName(parsed?.pushName || '');
                                fixStmt.run(realSender, realPush, realPush, row.chat_jid, row.msg_id);
                            }
                        } catch (_) {}
                    }
                });
            }
            db.prepare(`UPDATE webchat_messages SET sender = '' WHERE chat_jid LIKE '%@g.us' AND sender LIKE '%@g.us'`).run();
        } catch (_) {}
    }

    function runOneTimeDataMigrations() {
        if (getKv('schema_migrated_v2') === '1') return;
        const hasAnyMsgs = Boolean(db.prepare('SELECT 1 FROM webchat_messages LIMIT 1').get());
        if (hasAnyMsgs) {
            runInTransaction(() => {
                // Reaction rows and silent-control "· Unsupported message ·" rows written by earlier builds
                // show up as ghost bubbles that do not exist on WhatsApp. Remove them.
                try { db.prepare('DELETE FROM webchat_messages WHERE text = ?').run('❤️ Reaction'); } catch (_) {}
                try { db.prepare('DELETE FROM webchat_messages WHERE text = ?').run('· Unsupported message ·'); } catch (_) {}
                repairLegacyGroupSenders();
                // Prune blank non-group ghost rows created by stale app-state pin actions (no messages, no timestamp, no preview).
                try {
                    db.prepare(
                        `DELETE FROM webchat_chats
                          WHERE is_group = 0 AND last_ts = 0 AND (preview IS NULL OR preview = '')
                            AND chat_jid NOT IN (SELECT DISTINCT chat_jid FROM webchat_messages)
                            AND chat_jid NOT IN (SELECT chat_jid FROM webchat_archived WHERE archived = 1)`
                    ).run();
                } catch (_) {}
            });
        }
        setKv('schema_migrated_v2', '1');
    }

    const alreadyMigrated = db.driver !== 'sql.js' && getKv('schema_migrated_v2') === '1';
    if (!alreadyMigrated) {
        // Forward-only migrations for databases created by earlier phases.
        for (const sql of [
            'ALTER TABLE webchat_meta ADD COLUMN quoted TEXT',
            'ALTER TABLE webchat_meta ADD COLUMN extra TEXT',
            'ALTER TABLE webchat_messages ADD COLUMN deleted INTEGER DEFAULT 0',
            'ALTER TABLE webchat_chats ADD COLUMN last_from_me INTEGER NOT NULL DEFAULT 0',
            'ALTER TABLE webchat_chats ADD COLUMN last_msg_id TEXT',
            'ALTER TABLE webchat_chats ADD COLUMN last_media TEXT',
            'ALTER TABLE webchat_chats ADD COLUMN unread_mentions INTEGER NOT NULL DEFAULT 0',
            'ALTER TABLE webchat_chats ADD COLUMN last_reaction TEXT',
            'ALTER TABLE webchat_chats ADD COLUMN last_sender TEXT',
            'ALTER TABLE webchat_flags ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0',
            'ALTER TABLE webchat_flags ADD COLUMN business INTEGER NOT NULL DEFAULT 0',
            'ALTER TABLE webchat_flags ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0',
            'ALTER TABLE webchat_flags ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0',
            'ALTER TABLE webchat_flags ADD COLUMN disappearing_sec INTEGER NOT NULL DEFAULT 0',
            "ALTER TABLE webchat_pinned_msgs ADD COLUMN sender TEXT NOT NULL DEFAULT ''",
            'ALTER TABLE webchat_channels ADD COLUMN created_ts INTEGER NOT NULL DEFAULT 0',
            'ALTER TABLE webchat_calls ADD COLUMN duration_secs INTEGER NOT NULL DEFAULT 0',
        ]) {
            try { db.exec(sql); } catch (_) {}
        }
        // One-time upgrade migration for existing DBs: add webchat_channels.unread_count and
        // anchor legacy @newsletter read cursors (earlier builds blocked webchat_read for
        // @newsletter, leaving every historical channel post counted as unread / 99+).
        try {
            const chCols = db.prepare('PRAGMA table_info(webchat_channels)').all().map((c) => c.name);
            if (chCols.length && !chCols.includes('unread_count')) {
                db.exec('ALTER TABLE webchat_channels ADD COLUMN unread_count INTEGER NOT NULL DEFAULT 0');
                db.exec(`
                    INSERT OR IGNORE INTO webchat_read (chat_jid, last_read_ts)
                    SELECT chat_jid, MAX(ts)
                      FROM webchat_messages
                     WHERE chat_jid LIKE '%@newsletter' AND deleted = 0
                     GROUP BY chat_jid
                `);
            }
        } catch (_) {}
    }

    let storeReady;
    if (db.driver === 'sql.js' && db.ready && typeof db.ready.then === 'function') {
        storeReady = db.ready.then(() => { runOneTimeDataMigrations(); }).catch(() => {});
    } else {
        if (!alreadyMigrated) runOneTimeDataMigrations();
        storeReady = db.ready || Promise.resolve();
    }

    const insertStmt = db.prepare(
        `INSERT INTO webchat_messages (chat_jid, msg_id, from_me, sender, push_name, text, ts, deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(chat_jid, msg_id) DO UPDATE SET
            from_me   = excluded.from_me,
            sender    = CASE WHEN excluded.sender <> '' THEN excluded.sender ELSE webchat_messages.sender END,
            push_name = CASE WHEN excluded.push_name <> '' THEN excluded.push_name ELSE webchat_messages.push_name END,
            text      = CASE
                            WHEN excluded.text <> ''
                             AND NOT (webchat_messages.text <> '' AND excluded.text = 'This message was deleted')
                            THEN excluded.text
                            ELSE webchat_messages.text
                        END,
            ts        = CASE WHEN webchat_messages.ts > 0 THEN webchat_messages.ts ELSE excluded.ts END`
    );
    const searchStmt = db.prepare(
        `SELECT chat_jid, msg_id, from_me, sender, push_name, text, ts
           FROM webchat_messages
          WHERE text LIKE ? ESCAPE '\\' AND deleted = 0 AND chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast'
          ORDER BY ts DESC
          LIMIT ?`
    );
    const pruneStmt = db.prepare('DELETE FROM webchat_messages WHERE ts < ?');
    const pruneMetaStmt = db.prepare('DELETE FROM webchat_meta WHERE updated_ts < ?');
    const countStmt = db.prepare('SELECT COUNT(*) AS c FROM webchat_messages');
    const pruneOverflowStmt = db.prepare(
        'DELETE FROM webchat_messages WHERE ts < (SELECT ts FROM webchat_messages ORDER BY ts DESC LIMIT 1 OFFSET ?)'
    );
    const getMetaStmt = db.prepare(
        'SELECT status, reactions, edited, deleted, quoted, extra FROM webchat_meta WHERE chat_jid = ? AND msg_id = ?'
    );
    const upsertMetaStmt = db.prepare(
        `INSERT INTO webchat_meta (chat_jid, msg_id, status, reactions, edited, deleted, quoted, extra, updated_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid, msg_id) DO UPDATE SET
            status = excluded.status,
            reactions = excluded.reactions,
            edited = excluded.edited,
            deleted = excluded.deleted,
            quoted = excluded.quoted,
            extra = excluded.extra,
            updated_ts = excluded.updated_ts`
    );
    const metasStmtCache = new Map();
    const getMetasStmt = (n) => {
        if (!metasStmtCache.has(n)) {
            if (metasStmtCache.size >= 32) {
                const oldest = metasStmtCache.keys().next().value;
                if (oldest !== undefined) metasStmtCache.delete(oldest);
            }
            metasStmtCache.set(n, db.prepare(
                `SELECT msg_id, status, reactions, edited, deleted, quoted, extra
                   FROM webchat_meta
                  WHERE chat_jid = ? AND msg_id IN (${Array(n).fill('?').join(',')})`
            ));
        }
        return metasStmtCache.get(n);
    };
    const setReadStmt = db.prepare(
        'INSERT INTO webchat_read (chat_jid, last_read_ts) VALUES (?, ?) ON CONFLICT(chat_jid) DO UPDATE SET last_read_ts = excluded.last_read_ts'
    );
    const getReadStmt = db.prepare('SELECT last_read_ts FROM webchat_read WHERE chat_jid = ?');
    const setArchivedStmt = db.prepare('INSERT OR REPLACE INTO webchat_archived (chat_jid, archived) VALUES (?, ?)');
    const getArchivedStmt = db.prepare('SELECT archived FROM webchat_archived WHERE chat_jid = ?');

    function setArchived(chatJid, archived) {
        try { setArchivedStmt.run(String(chatJid), archived ? 1 : 0); } catch (_) {}
    }
    function isArchived(chatJid) {
        try { return getArchivedStmt.get(String(chatJid))?.archived === 1; } catch (_) { return false; }
    }
    const updateTextStmt = db.prepare('UPDATE webchat_messages SET text = ? WHERE chat_jid = ? AND msg_id = ?');
    const markDeletedStmt = db.prepare('UPDATE webchat_messages SET deleted = 1 WHERE chat_jid = ? AND msg_id = ?');
    const upsertChatInsertStmt = db.prepare(
        `INSERT OR IGNORE INTO webchat_chats
            (chat_jid, name, is_group, last_ts, preview, unread_count, mute_end, updated_ts, last_from_me, last_msg_id, last_media, unread_mentions, last_sender)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const upsertChatUpdateStmt = db.prepare(
        `UPDATE webchat_chats SET
            name = CASE WHEN ? IS NOT NULL AND ? <> '' THEN ? ELSE name END,
            is_group = CASE WHEN ? = 1 THEN 1 ELSE is_group END,
            last_from_me = CASE WHEN ? >= 0 AND ? >= last_ts THEN ? ELSE last_from_me END,
            last_msg_id = CASE WHEN ? IS NOT NULL AND ? <> '' AND ? >= last_ts THEN ? ELSE last_msg_id END,
            last_media = CASE WHEN ? >= 0 AND ? >= last_ts THEN ? ELSE last_media END,
            last_sender = CASE WHEN ? >= 0 AND ? >= last_ts THEN ? ELSE last_sender END,
            preview = CASE
                WHEN ? IS NOT NULL AND ? <> '' AND ? >= last_ts THEN ?
                WHEN (preview IS NULL OR preview = '') AND ? IS NOT NULL AND ? <> '' THEN ?
                ELSE preview
            END,
            last_ts = CASE WHEN ? > last_ts THEN ? ELSE last_ts END,
            unread_count = CASE WHEN ? >= 0 THEN ? ELSE unread_count END,
            unread_mentions = CASE WHEN ? >= 0 THEN ? ELSE unread_mentions END,
            mute_end = CASE WHEN ? >= 0 THEN ? ELSE mute_end END,
            updated_ts = ?
         WHERE chat_jid = ?`
    );
    const clearChatUnreadStmt = db.prepare('UPDATE webchat_chats SET unread_count = 0, unread_mentions = 0 WHERE chat_jid = ?');
    const incMentionStmt = db.prepare('UPDATE webchat_chats SET unread_mentions = unread_mentions + 1 WHERE chat_jid = ?');
    const getLastReactionStmt = db.prepare('SELECT last_reaction FROM webchat_chats WHERE chat_jid = ?');
    const setLastReactionStmt = db.prepare('UPDATE webchat_chats SET last_reaction = ?, updated_ts = ? WHERE chat_jid = ?');
    const updatePreviewByMsgStmt = db.prepare('UPDATE webchat_chats SET preview = ?, updated_ts = ? WHERE chat_jid = ? AND last_msg_id = ?');
    const deleteChatStmt = db.prepare('DELETE FROM webchat_chats WHERE chat_jid = ?');
    const listChatsStmt = db.prepare(
        `SELECT chat_jid, name, is_group, last_ts, preview, unread_count, mute_end,
                last_from_me, last_msg_id, last_media, unread_mentions, last_reaction, last_sender
           FROM webchat_chats
          WHERE chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast' AND chat_jid NOT LIKE '%@broadcast'
          ORDER BY last_ts DESC, updated_ts DESC
          LIMIT ?`
    );
    const chatCountStmt = db.prepare(
        `SELECT COUNT(*) AS c FROM webchat_chats
          WHERE chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast' AND chat_jid NOT LIKE '%@broadcast'`
    );

    /* ── phonebook ─────────────────────────────────────────────────────── */
    let phonebook = {};
    try {
        phonebook = JSON.parse(fs.readFileSync(phonebookPath, 'utf8')) || {};
    } catch (_) {}
    let phonebookDirty = false;
    const healPushStmt = db.prepare(
        `SELECT push_name FROM webchat_messages
          WHERE from_me = 0 AND push_name <> ''
            AND (sender LIKE ? OR chat_jid LIKE ?)
          ORDER BY ts DESC LIMIT 8`
    );
    const healedPending = [];
    for (const [k, v] of Object.entries(phonebook)) {
        const cleaned = cleanDisplayName(v?.name || '');
        const existingUser = normalizeUsernameHandle(v?.username || '');
        if (!cleaned && !existingUser) {
            delete phonebook[k];
            phonebookDirty = true;
            continue;
        }
        // Auto-heal legacy entries poisoned when WhatsApp's `Conversation.username`
        // (e.g. "@tristancage") was stored as a saved address-book contact name.
        if (cleaned && isUsernameHandle(cleaned)) {
            const handle = normalizeUsernameHandle(cleaned) || existingUser;
            phonebook[k] = {
                username: handle,
                saved: false,
                updated: v?.updated || Date.now(),
            };
            healedPending.push(k);
            phonebookDirty = true;
        } else if (cleaned !== (v?.name || '') || (existingUser && existingUser !== v?.username)) {
            phonebook[k] = {
                ...v,
                ...(cleaned ? { name: cleaned } : {}),
                ...(existingUser ? { username: existingUser } : {}),
            };
            phonebookDirty = true;
        }
    }
    function recoverHealedPhonebookNames() {
        if (!healedPending.length) return;
        for (const k of healedPending) {
            const cur = phonebook[k];
            if (!cur || (cur.name && !isUsernameHandle(cur.name))) continue;
            try {
                const pat = `${k}@%`;
                const rows = healPushStmt.all(pat, pat);
                for (const row of rows) {
                    const candidate = cleanDisplayName(row?.push_name || '');
                    if (candidate && !isUsernameHandle(candidate)) {
                        phonebook[k] = { ...cur, name: candidate, saved: false };
                        phonebookDirty = true;
                        break;
                    }
                }
            } catch (_) {}
        }
    }
    if (db.driver === 'sql.js' && storeReady && typeof storeReady.then === 'function') {
        storeReady = storeReady.then(() => { recoverHealedPhonebookNames(); }).catch(() => {});
    } else {
        recoverHealedPhonebookNames();
    }

    let phonebookWriting = false;
    function savePhonebookSync() {
        if (!phonebookDirty) return;
        phonebookDirty = false;
        try {
            const tmp = `${phonebookPath}.tmp-${process.pid}`;
            fs.writeFileSync(tmp, JSON.stringify(phonebook));
            fs.renameSync(tmp, phonebookPath);
        } catch (_) {}
    }
    function savePhonebook() {
        if (!phonebookDirty || phonebookWriting) return;
        phonebookDirty = false;
        phonebookWriting = true;
        let payload = '';
        try { payload = JSON.stringify(phonebook); } catch (_) { phonebookWriting = false; return; }
        const tmp = `${phonebookPath}.tmp-${process.pid}-${Date.now()}`;
        fs.promises.writeFile(tmp, payload)
            .then(() => fs.promises.rename(tmp, phonebookPath))
            .catch(() => { try { fs.unlinkSync(tmp); } catch (_) {} })
            .finally(() => {
                phonebookWriting = false;
                if (phonebookDirty) savePhonebook();
            });
    }
    const phonebookTimer = setInterval(savePhonebook, 30 * 1000);
    phonebookTimer.unref?.();

    /* ── message index ─────────────────────────────────────────────────── */
    function logMessage(msg, opts) {
        try {
            if (!msg?.key?.id || !msg?.key?.remoteJid) return;
            const jid = msg.key.remoteJid;
            // Reactions are not messages. They update the reacted-to message's meta
            // (webchat_meta.reactions), so they must never become rows of their own.
            if (unwrapMessage(msg.message || {}).reactionMessage) return;
            const text = messageText(msg, opts);
            if (!text) return;
            const push = cleanDisplayName(msg.pushName || '');
            const sender = msgSenderOf(msg);
            insertStmt.run(
                jid,
                String(msg.key.id),
                msg.key.fromMe ? 1 : 0,
                sender,
                push,
                text,
                msgTs(msg) || Date.now()
            );
            // Keep the full body of media & call-log messages so /api/media and call card
            // durations still work after the in-memory recent store drops them on restart.
            const inner = unwrapMessage(msg.message || {});
            if (['imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage', 'documentMessage', 'stickerMessage', 'callLogMessage', 'callLogMesssage', 'eventMessage', 'contactMessage', 'contactsArrayMessage'].some((k) => inner[k])) {
                saveRaw(jid, String(msg.key.id), msgTs(msg) || Date.now(), msg);
            }
            // Phonebook: remember the WhatsApp profile name of incoming senders (both 1:1 DMs
            // and group participants), never attributing a member's pushName to a group JID.
            const hasParticipant = !!(msg.key.participant || msg.participant || msg.key.participantAlt);
            if (!msg.key.fromMe && push) {
                const targetJid = hasParticipant ? sender : (!jid.endsWith('@g.us') ? jid : '');
                const num = targetJid ? digits(targetJid) : '';
                if (num) {
                    if (isUsernameHandle(push)) {
                        setUsername(targetJid, push);
                    } else {
                        const prev = phonebook[num];
                        const hasRealSaved = Boolean(prev?.saved && prev?.name && !isUsernameHandle(prev.name));
                        // A saved contact name (from the address book) always wins over a profile name.
                        if (!hasRealSaved && prev?.name !== push) {
                            phonebook[num] = {
                                ...(prev?.username ? { username: prev.username } : {}),
                                name: push,
                                updated: Date.now(),
                            };
                            phonebookDirty = true;
                        }
                    }
                }
            }
        } catch (_) {}
    }

    // Optional chat scope: `jids` restricts the search to those chat addresses.
    function search(q, limit = 50, jids = null) {
        // Escape LIKE wildcards so user input can't break out of the pattern.
        const escaped = String(q).replace(/[\\%_]/g, (ch) => '\\' + ch);
        const pattern = `%${escaped}%`;
        let rows;
        if (jids && jids.length) {
            const placeholders = jids.map(() => '?').join(',');
            rows = db.prepare(
                `SELECT chat_jid, msg_id, from_me, sender, push_name, text, ts
                   FROM webchat_messages
                  WHERE text LIKE ? ESCAPE '\\' AND deleted = 0 AND chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast' AND chat_jid IN (${placeholders})
                  ORDER BY ts DESC LIMIT ?`
            ).all(pattern, ...jids, limit);
        } else {
            rows = searchStmt.all(pattern, limit);
        }
        return rows.map((r) => ({
            chatJid: r.chat_jid,
            msgId: r.msg_id,
            fromMe: !!r.from_me,
            sender: r.sender,
            pushName: r.push_name,
            text: r.text,
            ts: r.ts,
        }));
    }

    // Older history for infinite scroll: rows strictly before `beforeTs`.
    // Ties on the same WhatsApp 1-second timestamp are broken by SQLite rowid
    // (true arrival/send order, preserved across updates via ON CONFLICT DO UPDATE).
    // Returned oldest-first with `seq` (= rowid).
    function pageBefore(jids, beforeTs, limit = 50, beforeId = '') {
        const list = (jids || []).filter(Boolean);
        if (!list.length) return [];
        const placeholders = list.map(() => '?').join(',');
        let cursorSeq = 0;
        if (beforeId) {
            try {
                const cRow = db.prepare(
                    `SELECT MIN(rowid) AS seq FROM webchat_messages WHERE chat_jid IN (${placeholders}) AND msg_id = ?`
                ).get(...list, String(beforeId));
                cursorSeq = Number(cRow?.seq) || 0;
            } catch (_) {}
        }
        const cond = beforeId
            ? (cursorSeq > 0 ? '(ts < ? OR (ts = ? AND rowid < ?))' : '(ts < ? OR (ts = ? AND msg_id < ?))')
            : 'ts < ?';
        const params = beforeId
            ? [...list, beforeTs, beforeTs, cursorSeq > 0 ? cursorSeq : String(beforeId), limit]
            : [...list, beforeTs, limit];
        // Revoked messages keep their row (deleted = 1) so the client can render the
        // "This message was deleted" placeholder — exactly like WhatsApp does. Only
        // channels/status drop them, where a revoke should remove the post entirely.
        return db.prepare(
            `SELECT rowid AS seq, chat_jid, msg_id, from_me, sender, push_name, text, ts
               FROM webchat_messages
              WHERE chat_jid IN (${placeholders}) AND ${cond}
                AND (deleted = 0 OR (chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast'))
              ORDER BY ts DESC, rowid DESC, msg_id DESC LIMIT ?`
        ).all(...params).reverse().map((r) => ({
            id: r.msg_id,
            seq: Number(r.seq) || 0,
            chatJid: r.chat_jid,
            fromMe: !!r.from_me,
            sender: r.sender,
            pushName: r.push_name,
            text: r.text,
            ts: r.ts,
        }));
    }

    // Batch-read first-seen SQLite rowid sequence for a chat's message IDs.
    function getMsgSeqs(jids, msgIds) {
        const out = new Map();
        const jList = Array.from(new Set((Array.isArray(jids) ? jids : [jids]).filter(Boolean)));
        const idList = Array.from(new Set((msgIds || []).filter(Boolean).map(String)));
        if (!jList.length || !idList.length) return out;
        try {
            const jPh = jList.map(() => '?').join(',');
            const iPh = idList.map(() => '?').join(',');
            const rows = db.prepare(
                `SELECT msg_id, MIN(rowid) AS seq
                   FROM webchat_messages
                  WHERE chat_jid IN (${jPh}) AND msg_id IN (${iPh})
                  GROUP BY msg_id`
            ).all(...jList, ...idList);
            for (const r of rows) {
                const s = Number(r?.seq) || 0;
                if (r?.msg_id && s > 0) out.set(String(r.msg_id), s);
            }
        } catch (_) {}
        return out;
    }

    function getMsgSeq(chatJid, msgId) {
        if (!chatJid || !msgId) return 0;
        try {
            const row = db.prepare(
                'SELECT rowid AS seq FROM webchat_messages WHERE chat_jid = ? AND msg_id = ?'
            ).get(String(chatJid), String(msgId));
            return Number(row?.seq) || 0;
        } catch (_) {
            return 0;
        }
    }

    // Statuses (status@broadcast), grouped by poster (other contacts), newest first.
    function statusPosters(sinceTs) {
        return db.prepare(
            `SELECT sender, MAX(push_name) AS push_name, COUNT(*) AS n, MAX(ts) AS last_ts
               FROM webchat_messages
              WHERE chat_jid = 'status@broadcast' AND from_me = 0 AND sender != '' AND sender != 'status@broadcast' AND deleted = 0 AND ts > ?
              GROUP BY sender ORDER BY last_ts DESC LIMIT 200`
        ).all(Number(sinceTs) || 0).map((r) => ({
            sender: r.sender, pushName: r.push_name || '', count: r.n, lastTs: r.last_ts,
        }));
    }

    // One poster's statuses, oldest first. Accepts a single JID or an array of related JIDs (LID <-> PN).
    function statusItems(senderOrList, sinceTs) {
        const list = (Array.isArray(senderOrList) ? senderOrList : [senderOrList])
            .map((s) => String(s || '')).filter(Boolean);
        if (!list.length) return [];
        const placeholders = list.map(() => '?').join(',');
        return db.prepare(
            `SELECT msg_id, sender, text, ts, push_name FROM webchat_messages
              WHERE chat_jid = 'status@broadcast' AND sender IN (${placeholders}) AND from_me = 0 AND deleted = 0 AND ts > ?
              ORDER BY ts ASC, msg_id ASC LIMIT 100`
        ).all(...list, Number(sinceTs) || 0).map((r) => ({
            id: r.msg_id, sender: r.sender || list[0], text: r.text || '', ts: r.ts, pushName: r.push_name || '',
        }));
    }

    function countStatusesSince(senderOrList, sinceTs) {
        const list = (Array.isArray(senderOrList) ? senderOrList : [senderOrList])
            .map((s) => String(s || '')).filter(Boolean);
        if (!list.length) return 0;
        const placeholders = list.map(() => '?').join(',');
        const row = db.prepare(
            `SELECT COUNT(*) AS n FROM webchat_messages
              WHERE chat_jid = 'status@broadcast' AND sender IN (${placeholders}) AND from_me = 0 AND deleted = 0 AND ts > ?`
        ).get(...list, Number(sinceTs) || 0);
        return row ? row.n : 0;
    }

    // How often I message each chat (my outgoing messages), most messaged first.
    function outgoingCounts(limit = 30) {
        return db.prepare(
            `SELECT chat_jid, COUNT(*) AS n FROM webchat_messages
              WHERE from_me = 1 AND deleted = 0 AND chat_jid != 'status@broadcast'
                AND (chat_jid LIKE '%@s.whatsapp.net' OR chat_jid LIKE '%@lid')
              GROUP BY chat_jid ORDER BY n DESC LIMIT ?`
        ).all(Number(limit) || 30).map((r) => ({ jid: r.chat_jid, count: r.n }));
    }

    // Saved address-book contacts (name and number), from the phonebook.
    function savedContacts() {
        return Object.entries(phonebook)
            .filter(([, v]) => v && v.saved && v.name)
            .map(([num, v]) => ({ jid: num + '@s.whatsapp.net', number: num, name: v.name }));
    }

    // Every chat that has at least one stored message.
    function chatJidsWithMessages() {
        try {
            return db.prepare(`SELECT DISTINCT chat_jid FROM webchat_messages WHERE chat_jid != 'status@broadcast'`)
                .all().map((r) => r.chat_jid);
        } catch (_) { return []; }
    }

    // Statuses I posted, kept so the Status viewer & Updates strip can show them immediately.
    function recordOwnStatus(msgId, text, ts, pushName, senderJid) {
        try {
            db.prepare(
                `INSERT OR REPLACE INTO webchat_messages (chat_jid, msg_id, from_me, sender, push_name, text, ts, deleted)
                 VALUES ('status@broadcast', ?, 1, ?, ?, ?, ?, 0)`
            ).run(String(msgId), String(senderJid || 'me'), pushName || '', text || '', Number(ts) || Date.now());
        } catch (_) {}
    }
    function deleteStatusItem(chatJid, msgId) {
        if (!chatJid || !msgId) return false;
        try {
            const info = db.prepare(
                `UPDATE webchat_messages SET deleted = 1 WHERE chat_jid = ? AND msg_id = ?`
            ).run(String(chatJid), String(msgId));
            return Number(info?.changes || 0) > 0;
        } catch (_) {
            return false;
        }
    }
    function ownStatuses(sinceTs) {
        return db.prepare(
            `SELECT msg_id, text, ts, push_name FROM webchat_messages
              WHERE chat_jid = 'status@broadcast' AND from_me = 1 AND deleted = 0 AND ts > ?
              ORDER BY ts ASC LIMIT 100`
        ).all(Number(sinceTs) || 0).map((r) => ({ id: r.msg_id, text: r.text || '', ts: r.ts, pushName: r.push_name || '' }));
    }

    // Channels (newsletters): include both channels with messages and subscribed/discovered
    // channels in webchat_channels that haven't posted a regular feed message yet (e.g. newly created channels).
    function channelList(limit = 100) {
        return db.prepare(
            `SELECT chat_jid, MAX(last_ts) AS last_ts FROM (
                SELECT chat_jid, MAX(ts) AS last_ts
                  FROM webchat_messages
                 WHERE chat_jid LIKE '%@newsletter' AND deleted = 0
                 GROUP BY chat_jid
                UNION ALL
                SELECT chat_jid,
                       CASE WHEN created_ts > 0 THEN created_ts ELSE updated_ts END AS last_ts
                  FROM webchat_channels
                 WHERE chat_jid LIKE '%@newsletter'
                   AND chat_jid NOT IN (
                       SELECT DISTINCT chat_jid FROM webchat_messages
                        WHERE chat_jid LIKE '%@newsletter' AND deleted = 0
                   )
            )
            GROUP BY chat_jid
            ORDER BY last_ts DESC
            LIMIT ?`
        ).all(limit).map((r) => ({ jid: r.chat_jid, lastTs: Number(r.last_ts) || 0 }));
    }

    function upsertChannelStatus(channelJid, msgId, tsMs, text, pushName) {
        if (!channelJid || !msgId) return;
        try {
            db.prepare(
                `INSERT OR REPLACE INTO webchat_messages
                 (chat_jid, msg_id, from_me, sender, push_name, text, ts, deleted)
                 VALUES ('channel_status@broadcast', ?, 0, ?, ?, ?, ?, 0)`
            ).run(String(msgId), String(channelJid), String(pushName || ''), String(text || ''), Number(tsMs) || Date.now());
        } catch (_) {}
    }

    function channelStatusItems(channelJid, sinceTs) {
        if (!channelJid) return [];
        try {
            return db.prepare(
                `SELECT msg_id, sender, push_name, text, ts FROM webchat_messages
                  WHERE chat_jid = 'channel_status@broadcast' AND sender = ? AND deleted = 0 AND ts > ?
                  ORDER BY ts ASC LIMIT 50`
            ).all(String(channelJid), Number(sinceTs) || 0).map((r) => ({
                id: r.msg_id,
                sender: r.sender || String(channelJid),
                pushName: r.push_name || '',
                text: r.text || '',
                ts: Number(r.ts) || 0,
            }));
        } catch (_) { return []; }
    }

    function channelStatusSummary(sinceTs) {
        const out = new Map();
        try {
            const rows = db.prepare(
                `SELECT sender, msg_id, ts FROM webchat_messages
                  WHERE chat_jid = 'channel_status@broadcast' AND deleted = 0 AND ts > ? AND sender <> ''
                  ORDER BY ts ASC`
            ).all(Number(sinceTs) || 0);
            for (const r of rows) {
                const jid = String(r.sender);
                let arr = out.get(jid);
                if (!arr) { arr = []; out.set(jid, arr); }
                arr.push({ id: r.msg_id, ts: Number(r.ts) || 0 });
            }
        } catch (_) {}
        return out;
    }

    // Raw message JSON (Buffers / Uint8Arrays / protobuf Longs kept), so media
    // and timestamps survive restarts intact — and self-heal older rows where a
    // Uint8Array was previously serialized as a plain {"0":...} object.
    const RAW_BUF = '__buf64';
    const BINARY_MEDIA_KEYS = new Set([
        'mediaKey', 'fileSha256', 'fileEncSha256', 'jpegThumbnail', 'pngThumbnail',
        'firstFrameSidecar', 'scansSidecar', 'midQualityFileSha256',
        'streamingSidecar', 'waveform', 'messageSecret', 'encIv', 'encPayload',
    ]);
    function byteMapToBuffer(obj) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Buffer.isBuffer(obj)) return null;
        const keys = Object.keys(obj);
        if (!keys.length || keys.length > 65536) return null;
        const arr = new Uint8Array(keys.length);
        for (let i = 0; i < keys.length; i++) {
            const val = obj[String(i)];
            if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 255) return null;
            arr[i] = val;
        }
        return Buffer.from(arr);
    }
    function rawReplacer(k, v) {
        if (v && v.type === 'Buffer' && Array.isArray(v.data)) return { [RAW_BUF]: Buffer.from(v.data).toString('base64') };
        if (ArrayBuffer.isView(v)) {
            return { [RAW_BUF]: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') };
        }
        if (v && typeof v === 'object' && typeof v.low === 'number' && typeof v.high === 'number' &&
            (typeof v.unsigned === 'boolean' || typeof v.toNumber === 'function')) {
            const low = v.low >>> 0;
            const high = v.unsigned ? (v.high >>> 0) : (v.high | 0);
            return high * 4294967296 + low;
        }
        return v;
    }
    function rawReviver(k, v) {
        if (v && typeof v === 'object' && typeof v[RAW_BUF] === 'string') return Buffer.from(v[RAW_BUF], 'base64');
        if (k && BINARY_MEDIA_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v)) {
            const healed = byteMapToBuffer(v);
            if (healed) return healed;
        }
        return v;
    }
    const saveRawStmt = db.prepare(
        'INSERT OR REPLACE INTO webchat_raw (chat_jid, msg_id, ts, body) VALUES (?, ?, ?, ?)'
    );
    const getRawStmt = db.prepare(
        'SELECT body FROM webchat_raw WHERE chat_jid = ? AND msg_id = ?'
    );
    const getRawByMsgIdStmt = db.prepare(
        'SELECT chat_jid, body FROM webchat_raw WHERE msg_id = ? LIMIT 1'
    );
    const getIndexedStmt = db.prepare(
        'SELECT chat_jid, msg_id, from_me, sender, text, ts FROM webchat_messages WHERE chat_jid = ? AND msg_id = ? AND deleted = 0'
    );
    const latestPerChatStmt = db.prepare(
        `SELECT w.chat_jid, w.msg_id, w.from_me, w.sender, w.push_name, w.text, w.ts
           FROM (SELECT chat_jid, MAX(ts) AS mts FROM webchat_messages WHERE chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast' GROUP BY chat_jid) m
           JOIN webchat_messages w ON w.chat_jid = m.chat_jid AND w.ts = m.mts
          GROUP BY w.chat_jid
          ORDER BY w.ts DESC LIMIT ?`
    );

    function saveRaw(chatJid, msgId, ts, msg) {
        try {
            saveRawStmt.run(String(chatJid), String(msgId), Number(ts) || Date.now(), JSON.stringify(msg, rawReplacer));
        } catch (_) {}
    }
    function getRaw(chatJid, msgId) {
        try {
            const row = getRawStmt.get(String(chatJid), String(msgId));
            return row ? JSON.parse(row.body, rawReviver) : null;
        } catch (_) { return null; }
    }
    function getRawByMsgId(msgId) {
        try {
            const row = getRawByMsgIdStmt.get(String(msgId));
            return row ? JSON.parse(row.body, rawReviver) : null;
        } catch (_) { return null; }
    }

    // One indexed message by id (used to quote a message after a restart).
    function getIndexed(chatJid, msgId) {
        const row = getIndexedStmt.get(String(chatJid), String(msgId));
        return row ? { chatJid: row.chat_jid, id: row.msg_id, fromMe: !!row.from_me, sender: row.sender, text: row.text || '', ts: row.ts } : null;
    }

    // Newest indexed message of every chat — chats that exist only in SQLite (after a restart).
    function latestPerChat(limit = 200) {
        // Newest timestamp per chat (index-backed), then the row at that timestamp.
        // Revoked rows are kept (deleted = 1) so the list can preview
        // "This message was deleted" instead of silently falling back to an older message.
        return latestPerChatStmt.all(limit).map((r) => ({
            chatJid: r.chat_jid, id: r.msg_id, fromMe: !!r.from_me,
            sender: r.sender, pushName: r.push_name, text: r.text, ts: r.ts,
        }));
    }

    // Incoming messages newer than sinceTs — the unread count for a chat.
    function countSince(chatJids, sinceTs) {
        const list = (chatJids || []).filter(Boolean);
        if (!list.length) return 0;
        const placeholders = list.map(() => '?').join(',');
        const row = db.prepare(
            `SELECT COUNT(*) AS n FROM webchat_messages
              WHERE chat_jid IN (${placeholders}) AND from_me = 0 AND deleted = 0 AND ts > ?`
        ).get(...list, Number(sinceTs) || 0);
        return row ? row.n : 0;
    }

    function updateIndexText(chatJid, msgId, text) {
        try { updateTextStmt.run(String(text), chatJid, String(msgId)); } catch (_) {}
    }

    function markIndexDeleted(chatJid, msgId) {
        try { markDeletedStmt.run(chatJid, String(msgId)); } catch (_) {}
    }

    function deleteMessageForMe(chatJid, msgId, relatedJids = []) {
        const id = String(msgId || '');
        if (!id) return;
        const jids = new Set([String(chatJid || ''), ...(Array.isArray(relatedJids) ? relatedJids : [])].filter(Boolean));
        const delMsg = db.prepare('DELETE FROM webchat_messages WHERE chat_jid = ? AND msg_id = ?');
        const delRaw = db.prepare('DELETE FROM webchat_raw WHERE chat_jid = ? AND msg_id = ?');
        const delMeta = db.prepare('DELETE FROM webchat_meta WHERE chat_jid = ? AND msg_id = ?');
        const delPin = db.prepare('DELETE FROM webchat_pinned_msgs WHERE chat_jid = ? AND msg_id = ?');
        for (const j of jids) {
            try { delMsg.run(j, id); } catch (_) {}
            try { delRaw.run(j, id); } catch (_) {}
            try { delMeta.run(j, id); } catch (_) {}
            try { delPin.run(j, id); } catch (_) {}
        }
    }

    // WhatsApp username handle (e.g. "@tristancage"): stored separately so it never
    // overwrites a saved address-book name or profile push name, and only serves as fallback.
    function setUsername(jid, username) {
        const num = digits(jid);
        const handle = normalizeUsernameHandle(username);
        if (!num || !handle) return;
        const prev = phonebook[num] || {};
        if (prev.username === handle) return;
        phonebook[num] = { ...prev, username: handle, updated: Date.now() };
        phonebookDirty = true;
    }

    // Saved contact name from WhatsApp's address book (contacts.upsert / contacts.update).
    function setContactName(jid, name) {
        const num = digits(jid);
        const clean = cleanDisplayName(name);
        if (!num || !clean) return;
        // Never allow a WhatsApp "@username" handle to masquerade as a saved contact name.
        if (isUsernameHandle(clean)) {
            setUsername(jid, clean);
            return;
        }
        const prev = phonebook[num] || {};
        if (prev.saved && prev.name === clean) return;
        phonebook[num] = {
            ...(prev.username ? { username: prev.username } : {}),
            name: clean,
            saved: true,
            updated: Date.now(),
        };
        phonebookDirty = true;
    }

    // Profile push name (PUSH_NAME history sync or contacts.update): never overwrites a saved address-book name.
    function setPushName(jid, name) {
        const num = digits(jid);
        const clean = cleanDisplayName(name);
        if (!num || !clean) return;
        if (isUsernameHandle(clean)) {
            setUsername(jid, clean);
            return;
        }
        const prev = phonebook[num] || {};
        if (prev.saved && prev.name && !isUsernameHandle(prev.name)) return;
        if (prev.name === clean) return;
        phonebook[num] = {
            ...(prev.username ? { username: prev.username } : {}),
            name: clean,
            updated: Date.now(),
        };
        phonebookDirty = true;
    }

    function phonebookSize() {
        return Object.keys(phonebook).length;
    }

    function normTsMs(v) {
        if (v == null) return 0;
        const n = typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
    }

    function upsertChat(chat) {
        try {
            const jid = String(chat?.jid || '').trim();
            if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return;
            const name = cleanDisplayName(chat.name);
            const isGroup = (chat.isGroup === true || jid.endsWith('@g.us')) ? 1 : 0;
            const lastTs = normTsMs(chat.lastTs);
            const preview = typeof chat.preview === 'string' ? chat.preview.slice(0, 140) : '';
            const unread = (typeof chat.unreadCount === 'number' && Number.isFinite(chat.unreadCount) && chat.unreadCount >= 0)
                ? Math.floor(chat.unreadCount) : -1;
            const unreadMentions = (typeof chat.unreadMentions === 'number' && Number.isFinite(chat.unreadMentions) && chat.unreadMentions >= 0)
                ? Math.floor(chat.unreadMentions) : -1;
            const muteEnd = (chat.muteEnd != null && chat.muteEnd !== -1)
                ? normTsMs(chat.muteEnd) : -1;
            const lastFromMe = typeof chat.lastFromMe === 'boolean' ? (chat.lastFromMe ? 1 : 0) : -1;
            const lastMsgId = typeof chat.lastMsgId === 'string' && chat.lastMsgId ? chat.lastMsgId : null;
            const hasMediaFlag = 'lastMedia' in chat && chat.lastMedia !== undefined;
            const lastMediaVal = hasMediaFlag ? (chat.lastMedia || null) : null;
            const hasSenderFlag = 'lastSender' in chat && chat.lastSender !== undefined;
            const lastSenderVal = hasSenderFlag ? (typeof chat.lastSender === 'string' && chat.lastSender.trim() ? chat.lastSender.trim().slice(0, 80) : null) : null;
            const now = Date.now();
            upsertChatInsertStmt.run(
                jid,
                name || null,
                isGroup,
                lastTs,
                preview || null,
                unread >= 0 ? unread : 0,
                muteEnd >= 0 ? muteEnd : 0,
                now,
                lastFromMe >= 0 ? lastFromMe : 0,
                lastMsgId,
                lastMediaVal,
                unreadMentions >= 0 ? unreadMentions : 0,
                lastSenderVal
            );
            upsertChatUpdateStmt.run(
                name || null, name || null, name || null,
                isGroup,
                lastFromMe, lastTs, lastFromMe >= 0 ? lastFromMe : 0,
                lastMsgId, lastMsgId, lastTs, lastMsgId,
                hasMediaFlag ? 1 : -1, lastTs, lastMediaVal,
                hasSenderFlag ? 1 : -1, lastTs, lastSenderVal,
                preview || null, preview || null, lastTs, preview || null,
                preview || null, preview || null, preview || null,
                lastTs, lastTs,
                unread, unread,
                unreadMentions, unreadMentions,
                muteEnd, muteEnd,
                now,
                jid
            );
        } catch (_) {}
    }

    function setLastReaction(chatJid, reaction) {
        try {
            const jid = String(chatJid || '').trim();
            if (!jid || !reaction?.emoji) return;
            const ts = normTsMs(reaction.ts) || Date.now();
            const existingRow = getLastReactionStmt.get(jid);
            const existing = parseJson(existingRow?.last_reaction, null);
            if (existing && !existing.fromMe && (existing.ts || 0) > ts) return;
            const payload = {
                emoji: String(reaction.emoji).slice(0, 16),
                fromMe: !!reaction.fromMe,
                sender: String(reaction.sender || ''),
                senderName: cleanDisplayName(reaction.senderName || ''),
                msgId: String(reaction.msgId || ''),
                targetText: String(reaction.targetText || '').slice(0, 90),
                ts,
            };
            if (!existingRow) {
                upsertChat({ jid, isGroup: jid.endsWith('@g.us'), lastTs: ts });
            }
            setLastReactionStmt.run(JSON.stringify(payload), Date.now(), jid);
        } catch (_) {}
    }

    function clearLastReactionIfMatch(chatJid, msgId, sender) {
        try {
            const jid = String(chatJid || '').trim();
            if (!jid) return;
            const existingRow = getLastReactionStmt.get(jid);
            const existing = parseJson(existingRow?.last_reaction, null);
            if (!existing) return;
            if (existing.msgId === String(msgId || '') && (!sender || existing.sender === String(sender))) {
                setLastReactionStmt.run(null, Date.now(), jid);
            }
        } catch (_) {}
    }

    function incrementUnreadMentions(chatJid) {
        try {
            const jid = String(chatJid || '').trim();
            if (!jid) return;
            incMentionStmt.run(jid);
        } catch (_) {}
    }

    function updateChatPreviewForMsg(chatJid, msgId, newText) {
        try {
            const jid = String(chatJid || '').trim();
            const text = String(newText || '').slice(0, 140);
            if (!jid || !msgId || !text) return;
            updatePreviewByMsgStmt.run(text, Date.now(), jid, String(msgId));
        } catch (_) {}
    }

    function listChats(limit = 500) {
        try {
            return listChatsStmt.all(limit).map((r) => ({
                chatJid: r.chat_jid,
                name: cleanDisplayName(r.name || ''),
                isGroup: r.is_group === 1,
                lastTs: r.last_ts || 0,
                preview: r.preview || '',
                unreadCount: Math.max(0, r.unread_count || 0),
                unreadMentions: Math.max(0, r.unread_mentions || 0),
                muteEnd: r.mute_end || 0,
                lastFromMe: r.last_from_me === 1,
                lastMsgId: r.last_msg_id || '',
                lastMedia: r.last_media || null,
                lastSender: r.last_sender || null,
                lastReaction: parseJson(r.last_reaction, null),
            }));
        } catch (_) { return []; }
    }

    function deleteChat(chatJid) {
        try { deleteChatStmt.run(String(chatJid)); } catch (_) {}
    }

    function purgeChat(chatJids) {
        const list = Array.from(new Set((Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String)));
        for (const j of list) {
            try { db.prepare('DELETE FROM webchat_messages WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_meta WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_raw WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_chats WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_archived WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_read WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_pinned_msgs WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('UPDATE webchat_flags SET pinned = 0, manual_unread = 0, favorite = 0 WHERE chat_jid = ?').run(j); } catch (_) {}
        }
    }

    function clearChatMessages(chatJids) {
        const list = Array.from(new Set((Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String)));
        for (const j of list) {
            try { db.prepare('DELETE FROM webchat_messages WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_meta WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_raw WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_pinned_msgs WHERE chat_jid = ?').run(j); } catch (_) {}
            try {
                db.prepare(
                    `UPDATE webchat_chats
                        SET preview = '', last_media = NULL, last_msg_id = NULL, last_reaction = NULL,
                            last_sender = NULL, unread = 0, unread_mentions = 0
                      WHERE chat_jid = ?`
                ).run(j);
            } catch (_) {}
        }
    }

    function setChatMute(chatJid, muteEndTime) {
        if (!chatJid) return;
        const val = muteEndTime && Number(muteEndTime) > 0 ? Number(muteEndTime) : 0;
        try {
            db.prepare('UPDATE webchat_chats SET mute_end = ? WHERE chat_jid = ?').run(val, String(chatJid));
        } catch (_) {}
    }

    function getChatMuteEnd(chatJids) {
        const list = Array.isArray(chatJids) ? chatJids : [chatJids];
        let maxEnd = 0;
        for (const j of list) {
            if (!j) continue;
            try {
                const row = db.prepare('SELECT mute_end FROM webchat_chats WHERE chat_jid = ?').get(String(j));
                const v = Number(row?.mute_end || 0);
                if (v > maxEnd) maxEnd = v;
            } catch (_) {}
        }
        return maxEnd;
    }

    function setStatusMute(jid, muted, updatedTs = Date.now()) {
        if (!jid) return false;
        const key = String(jid);
        const val = muted ? 1 : 0;
        const ts = Math.max(0, Number(updatedTs) || 0);
        try {
            const cur = db.prepare('SELECT muted, updated_ts FROM webchat_status_mutes WHERE jid = ?').get(key);
            if (cur && Number(cur.updated_ts || 0) > ts && ts > 0) {
                return false; // Newer record already stored — never regress on stale replay.
            }
            const changed = !cur || Number(cur.muted) !== val;
            db.prepare(
                `INSERT INTO webchat_status_mutes (jid, muted, updated_ts)
                 VALUES (?, ?, ?)
                 ON CONFLICT(jid) DO UPDATE SET
                   muted = excluded.muted,
                   updated_ts = CASE WHEN excluded.updated_ts >= webchat_status_mutes.updated_ts
                                     THEN excluded.updated_ts ELSE webchat_status_mutes.updated_ts END`
            ).run(key, val, ts || Date.now());
            return changed;
        } catch (_) {
            return false;
        }
    }

    function getStatusMuteRows(jids) {
        const list = Array.from(new Set((Array.isArray(jids) ? jids : [jids]).filter(Boolean).map(String)));
        const rows = [];
        for (const j of list) {
            try {
                const r = db.prepare('SELECT jid, muted, updated_ts FROM webchat_status_mutes WHERE jid = ?').get(j);
                if (r) rows.push({ jid: r.jid, muted: !!r.muted, updatedTs: Number(r.updated_ts || 0) });
            } catch (_) {}
        }
        return rows;
    }

    function isStatusMuted(jids) {
        const rows = getStatusMuteRows(jids);
        if (!rows.length) return false;
        // Newest update across PN & LID aliases wins so an unhide on LID isn't undone by an older hide on PN.
        rows.sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0));
        return Boolean(rows[0].muted);
    }

    function listStatusMutes() {
        try {
            return db.prepare('SELECT jid, muted, updated_ts FROM webchat_status_mutes').all()
                .map((r) => ({ jid: r.jid, muted: !!r.muted, updatedTs: Number(r.updated_ts || 0) }));
        } catch (_) {
            return [];
        }
    }

    function setStatusNotify(jid, enabled, updatedTs = Date.now()) {
        if (!jid) return false;
        const key = String(jid);
        const val = enabled ? 1 : 0;
        const ts = Math.max(0, Number(updatedTs) || 0) || Date.now();
        try {
            const cur = db.prepare('SELECT enabled, updated_ts FROM webchat_status_notify WHERE jid = ?').get(key);
            const changed = !cur || Number(cur.enabled) !== val;
            db.prepare(
                `INSERT INTO webchat_status_notify (jid, enabled, updated_ts)
                 VALUES (?, ?, ?)
                 ON CONFLICT(jid) DO UPDATE SET
                   enabled = excluded.enabled,
                   updated_ts = CASE WHEN excluded.updated_ts >= webchat_status_notify.updated_ts
                                     THEN excluded.updated_ts ELSE webchat_status_notify.updated_ts END`
            ).run(key, val, ts);
            return changed;
        } catch (_) {
            return false;
        }
    }

    function getStatusNotifyRows(jids) {
        const list = Array.from(new Set((Array.isArray(jids) ? jids : [jids]).filter(Boolean).map(String)));
        const rows = [];
        for (const j of list) {
            try {
                const r = db.prepare('SELECT jid, enabled, updated_ts FROM webchat_status_notify WHERE jid = ?').get(j);
                if (r) rows.push({ jid: r.jid, enabled: !!r.enabled, updatedTs: Number(r.updated_ts || 0) });
            } catch (_) {}
        }
        return rows;
    }

    function isStatusNotifyEnabled(jids) {
        const rows = getStatusNotifyRows(jids);
        if (!rows.length) return false;
        rows.sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0));
        return Boolean(rows[0].enabled);
    }

    function listStatusNotifies() {
        try {
            return db.prepare('SELECT jid, enabled, updated_ts FROM webchat_status_notify').all()
                .map((r) => ({ jid: r.jid, enabled: !!r.enabled, updatedTs: Number(r.updated_ts || 0) }));
        } catch (_) {
            return [];
        }
    }

    function chatCount() {
        try { return chatCountStmt.get()?.c || 0; } catch (_) { return 0; }
    }

    function clearSyncedUnread(chatJids) {
        const list = Array.isArray(chatJids) ? chatJids : [chatJids];
        for (const j of list) {
            if (!j) continue;
            try { clearChatUnreadStmt.run(String(j)); } catch (_) {}
        }
    }

    // Latest name the other side used in this chat (never one of our own messages).
    function lastIncomingName(jids) {
        const list = (jids || []).filter(Boolean);
        if (!list.length) return '';
        const placeholders = list.map(() => '?').join(',');
        const row = db.prepare(
            `SELECT push_name FROM webchat_messages
              WHERE chat_jid IN (${placeholders}) AND from_me = 0 AND deleted = 0 AND push_name <> ''
              ORDER BY ts DESC LIMIT 1`
        ).get(...list);
        return row ? row.push_name : '';
    }

    function phonebookRealName(jid) {
        const raw = cleanDisplayName(phonebook[digits(jid)]?.name || '');
        return raw && !isUsernameHandle(raw) ? raw : null;
    }

    function phonebookUsername(jid) {
        const entry = phonebook[digits(jid)];
        if (!entry) return null;
        return normalizeUsernameHandle(entry.username || (isUsernameHandle(entry.name || '') ? entry.name : '')) || null;
    }

    function phonebookName(jid) {
        return phonebookRealName(jid) || phonebookUsername(jid) || null;
    }

    function phonebookEntry(jid) {
        const entry = phonebook[digits(jid)];
        if (!entry) return null;
        const name = phonebookRealName(jid);
        if (!name) return null;
        const username = phonebookUsername(jid) || '';
        return { name, saved: !!entry.saved, ...(username ? { username } : {}) };
    }

    // Last WhatsApp display name seen for a sender address (LID or PN).
    function senderName(jid) {
        try {
            const row = db.prepare(
                `SELECT push_name FROM webchat_messages
                  WHERE sender = ? AND push_name <> '' ORDER BY ts DESC LIMIT 1`
            ).get(String(jid || ''));
            return row?.push_name || null;
        } catch (_) { return null; }
    }

    /* ── message meta (status, reactions, quoted, edits, deletes, polls) ── */

    function parseJson(raw, fallback) {
        try {
            const v = JSON.parse(raw == null ? 'null' : raw);
            return v == null ? fallback : v;
        } catch (_) {
            return fallback;
        }
    }

    function rowToMeta(row) {
        const extra = parseJson(row.extra, {});
        return {
            status: row.status,
            reactions: Array.isArray(parseJson(row.reactions, [])) ? parseJson(row.reactions, []) : [],
            edited: !!row.edited,
            deleted: !!row.deleted,
            quoted: parseJson(row.quoted, null),
            editText: extra.editText ?? null,
            poll: extra.poll ?? null,
            pollSecret: extra.pollSecret ?? null,
            messageSecret: extra.messageSecret ?? null,
            viewOnce: extra.viewOnce ?? null,
            system: !!extra.system,
            forwarded: !!extra.forwarded,
            channel: extra.channel ?? null,
            mentions: Array.isArray(extra.mentions) ? extra.mentions : [],
            memberLabel: extra.memberLabel ?? null,
            statusMention: extra.statusMention ?? null,
            groupInvite: extra.groupInvite ?? null,
            linkPreview: extra.linkPreview ?? null,
            question: extra.question ?? null,
            serverId: extra.serverId ?? null,
            channelViews: typeof extra.channelViews === 'number' ? extra.channelViews : null,
            channelResponses: typeof extra.channelResponses === 'number' ? extra.channelResponses : null,
            channelForwards: typeof extra.channelForwards === 'number' ? extra.channelForwards : null,
            channelPollHashes: (extra.channelPollHashes && typeof extra.channelPollHashes === 'object') ? extra.channelPollHashes : null,
            channelPollCounts: (extra.channelPollCounts && typeof extra.channelPollCounts === 'object') ? extra.channelPollCounts : null,
            myChannelPollVote: Array.isArray(extra.myChannelPollVote) ? extra.myChannelPollVote : null,
            channelReactions: Array.isArray(extra.channelReactions) ? extra.channelReactions : null,
            myChannelReaction: typeof extra.myChannelReaction === 'string' ? extra.myChannelReaction : '',
            starred: !!extra.starred,
            statusLiked: !!extra.statusLiked,
            statusViewed: !!extra.statusViewed,
            statusReaction: typeof extra.statusReaction === 'string' ? extra.statusReaction : '',
            waveform: Array.isArray(extra.waveform) ? extra.waveform : null,
        };
    }

    function getMsgMeta(chatJid, msgId) {
        try {
            const row = getMetaStmt.get(chatJid, String(msgId));
            return row ? rowToMeta(row) : null;
        } catch (_) {
            return null;
        }
    }

    function getMsgMetas(chatJid, msgIds) {
        const out = new Map();
        try {
            const ids = (msgIds || []).map(String).filter(Boolean);
            for (let i = 0; i < ids.length; i += 200) {
                const chunk = ids.slice(i, i + 200);
                for (const row of getMetasStmt(chunk.length).all(chatJid, ...chunk)) {
                    out.set(row.msg_id, rowToMeta(row));
                }
            }
        } catch (_) {}
        return out;
    }

    function setMsgMeta(chatJid, msgId, patch) {
        try {
            if (!chatJid || !msgId || !patch) return;
            const existing = getMsgMeta(chatJid, String(msgId)) || {
                status: null, reactions: [], edited: false, deleted: false, quoted: null,
                editText: null, poll: null, pollSecret: null, messageSecret: null,
                viewOnce: null, system: false,
                forwarded: false, channel: null, mentions: [], memberLabel: null,
                statusMention: null, groupInvite: null,
                linkPreview: null, question: null, serverId: null,
                channelViews: null, channelResponses: null, channelForwards: null,
                channelPollHashes: null, channelPollCounts: null, myChannelPollVote: null,
                channelReactions: null, myChannelReaction: '',
                starred: false, statusLiked: false, statusViewed: false, statusReaction: '',
                waveform: null,
            };
            let status = existing.status;
            if (typeof patch.status === 'number') {
                // Statuses only move forward (a hard ERROR always wins).
                if (status == null || patch.status >= status || patch.status === 0) {
                    status = patch.status;
                }
            }
            const pick = (key) => (patch[key] !== undefined ? patch[key] : existing[key]);
            const extra = {
                editText: pick('editText'),
                poll: pick('poll'),
                pollSecret: pick('pollSecret'),
                messageSecret: pick('messageSecret'),
                viewOnce: pick('viewOnce'),
                system: !!pick('system'),
                forwarded: !!pick('forwarded'),
                channel: pick('channel'),
                mentions: pick('mentions'),
                memberLabel: pick('memberLabel'),
                statusMention: pick('statusMention'),
                groupInvite: pick('groupInvite'),
                linkPreview: pick('linkPreview'),
                question: pick('question'),
                serverId: pick('serverId'),
                channelViews: pick('channelViews'),
                channelResponses: pick('channelResponses'),
                channelForwards: pick('channelForwards'),
                channelPollHashes: pick('channelPollHashes'),
                channelPollCounts: pick('channelPollCounts'),
                myChannelPollVote: pick('myChannelPollVote'),
                channelReactions: pick('channelReactions'),
                myChannelReaction: pick('myChannelReaction'),
                starred: !!pick('starred'),
                statusLiked: !!pick('statusLiked'),
                statusViewed: !!pick('statusViewed'),
                statusReaction: String(pick('statusReaction') || ''),
                waveform: Array.isArray(pick('waveform')) ? pick('waveform') : null,
            };
            upsertMetaStmt.run(
                chatJid,
                String(msgId),
                status,
                JSON.stringify(pick('reactions') || []),
                pick('edited') ? 1 : 0,
                pick('deleted') ? 1 : 0,
                pick('quoted') ? JSON.stringify(pick('quoted')) : null,
                JSON.stringify(extra),
                Date.now()
            );
        } catch (_) {}
    }

    const findChatByMsgIdStmt = db.prepare(
        `SELECT chat_jid FROM webchat_messages
          WHERE msg_id = ? AND chat_jid <> 'status@broadcast'
          ORDER BY ts DESC LIMIT 1`
    );
    const getStatusesByMsgIdStmt = db.prepare(
        `SELECT status FROM webchat_meta
          WHERE msg_id = ? AND status IS NOT NULL AND chat_jid <> 'status@broadcast'`
    );
    const bestStatusesStmtCache = new Map();
    const getBestStatusesStmt = (n) => {
        if (!bestStatusesStmtCache.has(n)) {
            if (bestStatusesStmtCache.size >= 32) {
                const oldest = bestStatusesStmtCache.keys().next().value;
                if (oldest !== undefined) bestStatusesStmtCache.delete(oldest);
            }
            bestStatusesStmtCache.set(n, db.prepare(
                `SELECT msg_id, status FROM webchat_meta
                  WHERE msg_id IN (${new Array(n).fill('?').join(',')})
                    AND status IS NOT NULL
                    AND chat_jid <> 'status@broadcast'`
            ));
        }
        return bestStatusesStmtCache.get(n);
    };

    function pickHigherStatus(prev, next) {
        if (typeof next !== 'number' || !Number.isFinite(next)) return prev;
        if (typeof prev !== 'number' || !Number.isFinite(prev)) return next;
        if (next > 0 && prev === 0) return next;
        if (prev > 0 && next === 0) return prev;
        return Math.max(prev, next);
    }

    function findChatByMsgId(msgId) {
        try {
            if (!msgId) return null;
            return findChatByMsgIdStmt.get(String(msgId))?.chat_jid || null;
        } catch (_) {
            return null;
        }
    }

    function getBestStatusByMsgId(msgId) {
        try {
            if (!msgId) return null;
            let best = null;
            for (const row of getStatusesByMsgIdStmt.all(String(msgId))) {
                best = pickHigherStatus(best, row.status);
            }
            return best;
        } catch (_) {
            return null;
        }
    }

    function getBestStatusesByMsgIds(msgIds) {
        const out = new Map();
        try {
            const ids = Array.from(new Set((msgIds || []).map(String).filter(Boolean)));
            for (let i = 0; i < ids.length; i += 200) {
                const chunk = ids.slice(i, i + 200);
                for (const row of getBestStatusesStmt(chunk.length).all(...chunk)) {
                    out.set(row.msg_id, pickHigherStatus(out.get(row.msg_id), row.status));
                }
            }
        } catch (_) {}
        return out;
    }

    // Self-heal legacy webchat_meta rows written under a device-suffixed JID
    // (e.g. "23480...:0@s.whatsapp.net" or "147...:12@lid" from Baileys 1:1 receipt stanzas).
    function repairDeviceSuffixedMeta() {
        try {
            const rows = db.prepare(
                `SELECT chat_jid, msg_id, status, reactions, edited, deleted, quoted, extra
                   FROM webchat_meta
                  WHERE chat_jid LIKE '%:%@%'`
            ).all();
            if (!rows.length) return;
            const delStmt = db.prepare('DELETE FROM webchat_meta WHERE chat_jid = ? AND msg_id = ?');
            for (const row of rows) {
                const rawJid = String(row.chat_jid || '');
                const at = rawJid.indexOf('@');
                const colon = rawJid.indexOf(':');
                if (at <= 0 || colon <= 0 || colon > at) continue;
                const cleanJid = `${rawJid.slice(0, colon)}@${rawJid.slice(at + 1)}`;
                if (!cleanJid || cleanJid === rawJid) continue;
                const src = rowToMeta(row);
                const patch = {};
                if (typeof src.status === 'number') patch.status = src.status;
                if (Array.isArray(src.reactions) && src.reactions.length) patch.reactions = src.reactions;
                if (src.edited) patch.edited = true;
                if (src.deleted) patch.deleted = true;
                if (src.quoted) patch.quoted = src.quoted;
                if (src.editText != null) patch.editText = src.editText;
                if (src.viewOnce) patch.viewOnce = src.viewOnce;
                if (Object.keys(patch).length) setMsgMeta(cleanJid, row.msg_id, patch);
                delStmt.run(rawJid, row.msg_id);
            }
        } catch (_) {}
    }
    if (db.driver === 'sql.js' && storeReady && typeof storeReady.then === 'function') {
        storeReady = storeReady.then(() => { repairDeviceSuffixedMeta(); }).catch(() => {});
    } else {
        repairDeviceSuffixedMeta();
    }

    /* ── read state (unread badges) ────────────────────────────────────── */

    // Pinned and manually-marked-unread flags, kept beside the archive flag.
    const ALLOWED_FLAGS = new Set(['pinned', 'manual_unread', 'blocked', 'business', 'suspended', 'favorite']);
    function setFlag(chatJid, column, on) {
        try {
            if (!ALLOWED_FLAGS.has(column)) return;
            db.prepare(`INSERT INTO webchat_flags (chat_jid, ${column}) VALUES (?, ?)
                ON CONFLICT(chat_jid) DO UPDATE SET ${column} = excluded.${column}`)
                .run(String(chatJid), on ? 1 : 0);
        } catch (_) {}
    }
    function getFlag(chatJid, column) {
        try {
            if (!ALLOWED_FLAGS.has(column)) return false;
            return db.prepare(`SELECT ${column} AS v FROM webchat_flags WHERE chat_jid = ?`).get(String(chatJid))?.v === 1;
        } catch (_) { return false; }
    }
    function clearFlagAll(column) {
        try {
            if (!ALLOWED_FLAGS.has(column)) return;
            db.prepare(`UPDATE webchat_flags SET ${column} = 0 WHERE ${column} = 1`).run();
        } catch (_) {}
    }
    function listFlagged(column) {
        try {
            if (!ALLOWED_FLAGS.has(column)) return [];
            return db.prepare(`SELECT chat_jid FROM webchat_flags WHERE ${column} = 1`).all().map((r) => r.chat_jid);
        } catch (_) { return []; }
    }
    function setDisappearing(chatJid, sec) {
        try {
            const dur = Math.max(0, Math.round(Number(sec) || 0));
            db.prepare(`INSERT INTO webchat_flags (chat_jid, disappearing_sec) VALUES (?, ?)
                ON CONFLICT(chat_jid) DO UPDATE SET disappearing_sec = excluded.disappearing_sec`)
                .run(String(chatJid), dur);
        } catch (_) {}
    }
    function getDisappearing(chatJid) {
        try {
            return Number(db.prepare('SELECT disappearing_sec AS v FROM webchat_flags WHERE chat_jid = ?').get(String(chatJid))?.v) || 0;
        } catch (_) { return 0; }
    }

    // Call history. A final outcome overrides an earlier "ringing"; otherwise the first write wins.
    // Never downgrade an already-answered call to missed/ended, and upgrade LID -> PN chat_jid when learned.
    function getCall(callId) {
        try {
            const r = db.prepare(
                'SELECT call_id, chat_jid, direction, outcome, is_video, ts, duration_secs FROM webchat_calls WHERE call_id = ?'
            ).get(String(callId));
            if (!r) return null;
            return {
                id: r.call_id,
                jid: r.chat_jid,
                direction: r.direction,
                outcome: r.outcome,
                isVideo: r.is_video === 1,
                durationSecs: Math.max(0, Math.round(Number(r.duration_secs) || 0)),
                ts: Number(r.ts) > 1e14 ? Math.floor(Number(r.ts) / 1000) : r.ts,
            };
        } catch (_) { return null; }
    }

    function recordCall(callId, chatJid, direction, outcome, isVideo, ts, final, durationSecs = 0) {
        try {
            const id = String(callId || '').trim();
            const jid = String(chatJid || '').trim();
            if (!id || !jid) return;
            const dur = Math.max(0, Math.round(Number(durationSecs) || 0));
            const sql = (final || dur > 0)
                ? `INSERT INTO webchat_calls (call_id, chat_jid, direction, outcome, is_video, ts, duration_secs) VALUES (?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(call_id) DO UPDATE SET
                       outcome = CASE
                           WHEN webchat_calls.outcome = 'answered' AND excluded.outcome IN ('ended', 'missed', 'no answer')
                           THEN webchat_calls.outcome
                           WHEN excluded.duration_secs > 0
                           THEN 'answered'
                           ELSE excluded.outcome
                       END,
                       chat_jid = CASE
                           WHEN (webchat_calls.chat_jid = '' OR webchat_calls.chat_jid LIKE '%@lid')
                                AND excluded.chat_jid LIKE '%@s.whatsapp.net'
                           THEN excluded.chat_jid
                           ELSE webchat_calls.chat_jid
                       END,
                       is_video = CASE WHEN excluded.is_video = 1 THEN 1 ELSE webchat_calls.is_video END,
                       duration_secs = CASE
                           WHEN excluded.duration_secs > webchat_calls.duration_secs THEN excluded.duration_secs
                           ELSE webchat_calls.duration_secs
                       END`
                : 'INSERT OR IGNORE INTO webchat_calls (call_id, chat_jid, direction, outcome, is_video, ts, duration_secs) VALUES (?, ?, ?, ?, ?, ?, ?)';
            db.prepare(sql).run(id, jid, direction || 'incoming', outcome || 'ringing', isVideo ? 1 : 0, Number(ts) || Date.now(), dur);
        } catch (_) {}
    }

    function listCalls(limit = 100) {
        try {
            return db.prepare('SELECT call_id, chat_jid, direction, outcome, is_video, ts, duration_secs FROM webchat_calls ORDER BY ts DESC LIMIT ?')
                .all(limit).map((r) => ({
                    id: r.call_id,
                    jid: r.chat_jid,
                    direction: r.direction,
                    outcome: r.outcome,
                    isVideo: r.is_video === 1,
                    durationSecs: Math.max(0, Math.round(Number(r.duration_secs) || 0)),
                    // Rows stored before the fix can hold microseconds (1000x too large). Bring them back to ms.
                    ts: Number(r.ts) > 1e14 ? Math.floor(Number(r.ts) / 1000) : r.ts,
                }));
        } catch (_) { return []; }
    }

    function findRecentCallMsg(chatJids, fromMe, ts, windowMs = 90000) {
        try {
            const list = (Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String);
            const t = Number(ts) || 0;
            if (!list.length || !t) return null;
            const placeholders = list.map(() => '?').join(',');
            const rows = db.prepare(
                `SELECT chat_jid, msg_id, from_me, text, ts
                   FROM webchat_messages
                  WHERE chat_jid IN (${placeholders})
                    AND deleted = 0
                    AND from_me = ?
                    AND ts BETWEEN ? AND ?
                    AND (msg_id LIKE 'CALL-%' OR text LIKE '📞 %')
                  ORDER BY ABS(ts - ?) ASC
                  LIMIT 5`
            ).all(...list, fromMe ? 1 : 0, t - windowMs, t + windowMs, t);
            for (const r of rows) {
                const lower = String(r.text || '').toLowerCase();
                if (lower.includes('scheduled call')) continue;
                return {
                    chatJid: r.chat_jid,
                    id: r.msg_id,
                    fromMe: r.from_me === 1,
                    text: r.text || '',
                    ts: Number(r.ts) || 0,
                };
            }
            return null;
        } catch (_) {
            return null;
        }
    }

    // One-time startup/connect self-heal:
    //  1) Remove bogus self-chat rows from webchat_calls and webchat_messages (caused by mirror
    //     <call from="self"> stanzas before peer-JID resolution was fixed), and refresh self-chat preview.
    //  2) Backfill webchat_calls from historical call rows already indexed in webchat_messages.
    function repairCallsAndSelfChat(selfDigitsInput) {
        const res = { removedCalls: 0, removedSelfMsgs: 0, backfilledCalls: 0 };
        try {
            const selfSet = new Set(
                Array.from(selfDigitsInput || [])
                    .map((v) => digits(v))
                    .filter(Boolean)
            );

            // 1) Remove self-chat rows in webchat_calls.
            if (selfSet.size) {
                const allCalls = db.prepare('SELECT call_id, chat_jid FROM webchat_calls').all();
                const delCall = db.prepare('DELETE FROM webchat_calls WHERE call_id = ?');
                for (const row of allCalls) {
                    if (selfSet.has(digits(row.chat_jid))) {
                        delCall.run(row.call_id);
                        res.removedCalls++;
                    }
                }

                // 2) Remove bogus CALL-* / missed-call rows stored inside self-chat and restore preview.
                const candidateMsgs = db.prepare(
                    `SELECT chat_jid, msg_id, text FROM webchat_messages
                      WHERE msg_id LIKE 'CALL-%'
                         OR text LIKE '📞 Missed %call%'
                         OR text LIKE '📞 Declined %call%'
                         OR text LIKE '📞 Unanswered %call%'`
                ).all();
                const touchedSelfChats = new Set();
                const delMsg = db.prepare('DELETE FROM webchat_messages WHERE chat_jid = ? AND msg_id = ?');
                const delRaw = db.prepare('DELETE FROM webchat_raw WHERE chat_jid = ? AND msg_id = ?');
                const delMeta = db.prepare('DELETE FROM webchat_meta WHERE chat_jid = ? AND msg_id = ?');
                for (const row of candidateMsgs) {
                    if (!selfSet.has(digits(row.chat_jid))) continue;
                    delMsg.run(row.chat_jid, row.msg_id);
                    delRaw.run(row.chat_jid, row.msg_id);
                    delMeta.run(row.chat_jid, row.msg_id);
                    touchedSelfChats.add(row.chat_jid);
                    res.removedSelfMsgs++;
                }
                for (const sj of touchedSelfChats) {
                    const latest = db.prepare(
                        `SELECT msg_id, from_me, text, ts FROM webchat_messages
                          WHERE chat_jid = ? AND deleted = 0 ORDER BY ts DESC LIMIT 1`
                    ).get(sj);
                    if (latest) {
                        db.prepare(
                            `UPDATE webchat_chats
                                SET last_ts = ?, preview = ?, last_from_me = ?, last_msg_id = ?, last_media = NULL, updated_ts = ?
                              WHERE chat_jid = ?`
                        ).run(latest.ts, String(latest.text || '').slice(0, 120), latest.from_me ? 1 : 0, latest.msg_id, Date.now(), sj);
                    } else {
                        db.prepare(
                            `UPDATE webchat_chats
                                SET preview = '', last_msg_id = NULL, last_media = NULL, updated_ts = ?
                              WHERE chat_jid = ?`
                        ).run(Date.now(), sj);
                    }
                }
            }

            // 3) Backfill webchat_calls from non-self historical call messages in webchat_messages.
            const callMsgs = db.prepare(
                `SELECT chat_jid, msg_id, from_me, text, ts FROM webchat_messages
                  WHERE deleted = 0
                    AND chat_jid <> 'status@broadcast'
                    AND chat_jid NOT LIKE '%@newsletter'
                    AND chat_jid NOT LIKE '%@broadcast'
                    AND (msg_id LIKE 'CALL-%'
                         OR text LIKE '📞 Missed %call%'
                         OR text LIKE '📞 Declined %call%'
                         OR text LIKE '📞 Unanswered %call%'
                         OR text LIKE '📞 Voice call%'
                         OR text LIKE '📞 Video call%')
                  ORDER BY ts DESC LIMIT 200`
            ).all();
            const insertBackfill = db.prepare(
                `INSERT INTO webchat_calls (call_id, chat_jid, direction, outcome, is_video, ts, duration_secs)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(call_id) DO UPDATE SET
                     duration_secs = CASE
                         WHEN excluded.duration_secs > webchat_calls.duration_secs THEN excluded.duration_secs
                         ELSE webchat_calls.duration_secs
                     END`
            );
            for (const row of callMsgs) {
                if (selfSet.size && selfSet.has(digits(row.chat_jid))) continue;
                const callId = String(row.msg_id || '').replace(/^CALL-/, '');
                if (!callId) continue;
                const lower = String(row.text || '').toLowerCase();
                if (lower.includes('scheduled call')) continue;
                const isVideo = lower.includes('video') ? 1 : 0;
                const dur = parseCallDurationText(row.text || '');
                let outcome = 'missed';
                if (dur > 0) outcome = 'answered';
                else if (lower.includes('declined')) outcome = 'declined';
                else if (lower.includes('unanswered') || lower.includes('no answer')) outcome = 'no answer';
                else if (lower.includes('ringing')) outcome = 'ringing';
                else if (!lower.includes('missed') && (lower.includes('voice call') || lower.includes('video call'))) outcome = 'answered';
                const direction = row.from_me ? 'outgoing' : 'incoming';
                const info = insertBackfill.run(callId, row.chat_jid, direction, outcome, isVideo, Number(row.ts) || Date.now(), dur);
                if (info && info.changes > 0) res.backfilledCalls++;
            }

            // 4) Backfill missing 1:1 in-chat call cards from existing webchat_calls rows
            //    (e.g. answered calls recorded before answered cards were rendered in chat).
            const existingCalls = db.prepare(
                `SELECT call_id, chat_jid, direction, outcome, is_video, ts, duration_secs FROM webchat_calls
                  WHERE chat_jid NOT LIKE '%@g.us'
                    AND chat_jid NOT LIKE '%@newsletter'
                    AND chat_jid NOT LIKE '%@broadcast'
                    AND chat_jid <> 'status@broadcast'
                    AND outcome IN ('answered', 'missed', 'no answer', 'rejected', 'declined')
                  ORDER BY ts DESC LIMIT 200`
            ).all();
            const hasCallMsg = db.prepare(
                'SELECT 1 FROM webchat_messages WHERE chat_jid = ? AND (msg_id = ? OR msg_id = ?) LIMIT 1'
            );
            for (const c of existingCalls) {
                if (!c.call_id || !c.chat_jid) continue;
                if (selfSet.size && selfSet.has(digits(c.chat_jid))) continue;
                const rawId = String(c.call_id).replace(/^CALL-/, '');
                const cardId = 'CALL-' + rawId;
                if (hasCallMsg.get(c.chat_jid, cardId, rawId)) continue;
                const outgoing = c.direction === 'outgoing';
                const isVideo = c.is_video === 1;
                const kind = isVideo ? 'video' : 'voice';
                const durLabel = formatCallDurationLabel(c.duration_secs);
                let text = `📞 Missed ${kind} call`;
                if (c.outcome === 'answered') {
                    text = durLabel
                        ? `📞 ${isVideo ? 'Video' : 'Voice'} call · ${durLabel}`
                        : `📞 ${isVideo ? 'Video' : 'Voice'} call`;
                } else if (c.outcome === 'rejected' || c.outcome === 'declined') {
                    text = `📞 Declined ${kind} call`;
                } else if (c.outcome === 'no answer') {
                    text = `📞 Unanswered ${kind} call`;
                }
                const ts = Number(c.ts) > 1e14 ? Math.floor(Number(c.ts) / 1000) : (Number(c.ts) || Date.now());
                insertStmt.run(c.chat_jid, cardId, outgoing ? 1 : 0, outgoing ? '' : c.chat_jid, '', text, ts);
                res.backfilledCalls++;
            }
        } catch (_) {}
        return res;
    }

    // Newest stored message of a chat (works after a restart, unlike the memory store).
    function latestKey(chatJid) {
        try {
            const r = db.prepare(
                'SELECT msg_id, from_me, ts, sender FROM webchat_messages WHERE chat_jid = ? AND deleted = 0 ORDER BY ts DESC LIMIT 1'
            ).get(String(chatJid));
            return r ? { id: r.msg_id, fromMe: r.from_me === 1, ts: r.ts, sender: r.sender || null } : null;
        } catch (_) { return null; }
    }

    // Oldest stored message of a chat (anchor for on-demand history fetch from phone).
    function oldestKey(chatJids) {
        try {
            const list = (Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String);
            if (!list.length) return null;
            const placeholders = list.map(() => '?').join(',');
            const r = db.prepare(
                `SELECT chat_jid, msg_id, from_me, ts, sender FROM webchat_messages
                  WHERE chat_jid IN (${placeholders}) AND deleted = 0
                  ORDER BY ts ASC, msg_id ASC LIMIT 1`
            ).get(...list);
            return r ? { chatJid: r.chat_jid, id: r.msg_id, fromMe: r.from_me === 1, ts: r.ts, sender: r.sender || null } : null;
        } catch (_) { return null; }
    }

    function setRead(chatJid, ts, opts) {
        try {
            setReadStmt.run(chatJid, ts);
            if (!opts?.keepSyncedUnread) {
                clearChatUnreadStmt.run(String(chatJid));
            }
        } catch (_) {}
    }

    function getRead(chatJid) {
        try {
            return getReadStmt.get(chatJid)?.last_read_ts || 0;
        } catch (_) {
            return 0;
        }
    }

    // Retention: keep lightweight indexed history for 365 days, drop bulky raw JSON
    // payloads older than rawDays (default 30 days; statuses after 2 days), cap at MAX_ROWS.
    function prune(rawDays = DEFAULT_RAW_RETENTION_DAYS) {
        try {
            const now = Date.now();
            const rawKeepDays = Math.max(1, Math.min(365, Number(rawDays) || DEFAULT_RAW_RETENTION_DAYS));
            const rawCutoff = now - rawKeepDays * 24 * 60 * 60 * 1000;
            const statusCutoff = now - 2 * 24 * 60 * 60 * 1000;
            runInTransaction(() => {
                pruneStmt.run(now - RETENTION_MS);
                pruneMetaStmt.run(now - RETENTION_MS);
                db.prepare("DELETE FROM webchat_messages WHERE chat_jid = 'status@broadcast' AND ts < ?").run(statusCutoff);
                db.prepare("DELETE FROM webchat_raw WHERE chat_jid = 'status@broadcast' AND ts < ?").run(statusCutoff);
                db.prepare('DELETE FROM webchat_raw WHERE ts < ?').run(rawCutoff);
                const count = countStmt.get().c;
                if (count > MAX_ROWS) pruneOverflowStmt.run(MAX_ROWS);
            });
            shrinkMemory();
        } catch (_) {}
    }

    function shrinkMemory() {
        try {
            if (typeof db.shrinkMemory === 'function') db.shrinkMemory();
        } catch (_) {}
    }
    const setMemberLabelStmt = db.prepare(
        `INSERT INTO webchat_member_labels (group_jid, member_jid, label, updated_ts)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(group_jid, member_jid) DO UPDATE SET label = excluded.label, updated_ts = excluded.updated_ts`
    );
    const delMemberLabelStmt = db.prepare(
        'DELETE FROM webchat_member_labels WHERE group_jid = ? AND member_jid = ?'
    );
    const getMemberLabelsStmt = db.prepare(
        'SELECT member_jid, label FROM webchat_member_labels WHERE group_jid = ?'
    );

    function setMemberLabel(groupJid, memberJid, label) {
        if (!groupJid || !memberJid) return;
        const clean = cleanDisplayName(String(label || '')).slice(0, 30);
        try {
            if (!clean) delMemberLabelStmt.run(String(groupJid), String(memberJid));
            else setMemberLabelStmt.run(String(groupJid), String(memberJid), clean, Date.now());
        } catch (_) {}
    }

    function getMemberLabels(groupJid) {
        const out = new Map();
        if (!groupJid) return out;
        try {
            for (const row of getMemberLabelsStmt.all(String(groupJid))) {
                if (row?.member_jid && row?.label) out.set(String(row.member_jid), String(row.label));
            }
        } catch (_) {}
        return out;
    }

    const setPinnedMsgStmt = db.prepare(
        `INSERT INTO webchat_pinned_msgs (chat_jid, msg_id, sender, text, ts, expires_ts)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
            msg_id = excluded.msg_id,
            sender = CASE WHEN excluded.sender <> '' THEN excluded.sender ELSE webchat_pinned_msgs.sender END,
            text = CASE WHEN excluded.text <> '' THEN excluded.text ELSE webchat_pinned_msgs.text END,
            ts = CASE WHEN excluded.msg_id = webchat_pinned_msgs.msg_id AND webchat_pinned_msgs.ts > excluded.ts THEN webchat_pinned_msgs.ts ELSE excluded.ts END,
            expires_ts = CASE WHEN excluded.expires_ts > 0 THEN excluded.expires_ts ELSE webchat_pinned_msgs.expires_ts END`
    );
    const clearPinnedMsgStmt = db.prepare('DELETE FROM webchat_pinned_msgs WHERE chat_jid = ? AND (? = \'\' OR msg_id = ?)');
    const getPinnedMsgStmt = db.prepare('SELECT msg_id, sender, text, ts, expires_ts FROM webchat_pinned_msgs WHERE chat_jid = ?');

    function setPinnedMsg(chatJid, { msgId, sender = '', text = '', ts = Date.now(), expiresTs = 0 } = {}) {
        if (!chatJid || !msgId) return;
        try {
            const existing = getPinnedMsgStmt.get(String(chatJid));
            if (existing && existing.msg_id !== String(msgId) && existing.ts > Number(ts)) return;
            setPinnedMsgStmt.run(
                String(chatJid),
                String(msgId),
                String(sender || '').slice(0, 120),
                String(text || '').slice(0, 240),
                Number(ts) || Date.now(),
                Number(expiresTs) || 0
            );
        } catch (_) {}
    }

    function clearPinnedMsg(chatJid, msgId = '') {
        if (!chatJid) return;
        try { clearPinnedMsgStmt.run(String(chatJid), String(msgId || ''), String(msgId || '')); } catch (_) {}
    }

    function getPinnedMsg(chatJid) {
        if (!chatJid) return null;
        try {
            const row = getPinnedMsgStmt.get(String(chatJid));
            if (!row || !row.msg_id) return null;
            if (row.expires_ts && row.expires_ts > 0 && row.expires_ts < Date.now()) {
                clearPinnedMsgStmt.run(String(chatJid), String(row.msg_id), String(row.msg_id));
                return null;
            }
            return {
                msgId: row.msg_id,
                sender: row.sender || '',
                text: row.text || '',
                ts: row.ts,
                expiresTs: row.expires_ts || 0,
            };
        } catch (_) {
            return null;
        }
    }

    // List starred messages for a chat (from webchat_meta.extra.starred).
    function listStarred(chatJids, limit = 100) {
        try {
            const list = (Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String);
            if (!list.length) return [];
            const ph = list.map(() => '?').join(',');
            const rows = db.prepare(
                `SELECT m.chat_jid, m.msg_id, m.from_me, m.sender, m.push_name, m.text, m.ts, mt.extra
                   FROM webchat_meta mt
                   JOIN webchat_messages m ON m.chat_jid = mt.chat_jid AND m.msg_id = mt.msg_id
                  WHERE mt.chat_jid IN (${ph}) AND m.deleted = 0 AND mt.extra LIKE '%"starred":true%'
                  ORDER BY m.ts DESC
                  LIMIT ?`
            ).all(...list, Math.min(Math.max(Number(limit) || 100, 1), 300));
            return rows.map((r) => ({
                chatJid: r.chat_jid,
                id: r.msg_id,
                fromMe: r.from_me === 1,
                sender: r.sender || '',
                pushName: r.push_name || '',
                text: r.text || '',
                ts: r.ts,
            }));
        } catch (_) {
            return [];
        }
    }

    // List raw + indexed media, documents, and links for a chat's "Media, links and docs" panel.
    function listChatMedia(chatJids, limit = 120) {
        try {
            const list = (Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String);
            if (!list.length) return { rawRows: [], linkRows: [] };
            const ph = list.map(() => '?').join(',');
            const cap = Math.min(Math.max(Number(limit) || 120, 1), 400);
            const rawRows = db.prepare(
                `SELECT r.chat_jid, r.msg_id, r.ts, r.body
                   FROM webchat_raw r
                   LEFT JOIN webchat_messages m ON m.chat_jid = r.chat_jid AND m.msg_id = r.msg_id
                  WHERE r.chat_jid IN (${ph}) AND (m.deleted IS NULL OR m.deleted = 0)
                  ORDER BY r.ts DESC
                  LIMIT ?`
            ).all(...list, cap);
            const linkRows = db.prepare(
                `SELECT chat_jid, msg_id, from_me, sender, push_name, text, ts
                   FROM webchat_messages
                  WHERE chat_jid IN (${ph}) AND deleted = 0
                    AND (text LIKE '%http://%' OR text LIKE '%https://%' OR text LIKE '%www.%')
                  ORDER BY ts DESC
                  LIMIT ?`
            ).all(...list, cap);
            return { rawRows, linkRows };
        } catch (_) {
            return { rawRows: [], linkRows: [] };
        }
    }

    // Scan saved raw messages for any pinInChat / pinInChatMessage frames (used on startup to
    // recover pins from already-synced databases).
    function scanRawForPins(limit = 500) {
        try {
            return db.prepare(
                `SELECT chat_jid, msg_id, ts, body
                   FROM webchat_raw
                  WHERE body LIKE '%pinInChat%'
                  ORDER BY ts ASC
                  LIMIT ?`
            ).all(limit);
        } catch (_) {
            return [];
        }
    }

    const pruneTimer = setInterval(prune, 6 * 60 * 60 * 1000);
    pruneTimer.unref?.();

    function flush() {
        savePhonebookSync();
        try { if (typeof db.flush === 'function') db.flush(); else db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
    }

    function getChannelMeta(jid) {
        if (!jid) return null;
        try {
            const r = db.prepare(
                `SELECT chat_jid, name, description, picture_url, subscribers, role, can_post, created_ts, unread_count, updated_ts
                   FROM webchat_channels WHERE chat_jid = ?`
            ).get(String(jid));
            if (!r) return null;
            return {
                jid: r.chat_jid,
                name: r.name || '',
                description: r.description || '',
                pictureUrl: r.picture_url || '',
                subscribers: Number(r.subscribers) || 0,
                role: r.role || '',
                canPost: !!r.can_post,
                createdTs: Number(r.created_ts) || 0,
                unreadCount: Math.max(0, Number(r.unread_count) || 0),
                ts: Number(r.updated_ts) || 0,
            };
        } catch (_) { return null; }
    }

    function setChannelMeta(jid, meta) {
        if (!jid || !meta) return;
        try {
            const hasUnread = typeof meta.unreadCount === 'number' && Number.isFinite(meta.unreadCount) && meta.unreadCount >= 0;
            const unreadVal = hasUnread ? Math.floor(meta.unreadCount) : -1;
            db.prepare(
                `INSERT INTO webchat_channels (chat_jid, name, description, picture_url, subscribers, role, can_post, created_ts, unread_count, updated_ts)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(chat_jid) DO UPDATE SET
                   name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE name END,
                   description = CASE WHEN excluded.description <> '' THEN excluded.description ELSE description END,
                   picture_url = CASE WHEN excluded.picture_url <> '' THEN excluded.picture_url ELSE picture_url END,
                   subscribers = CASE WHEN excluded.subscribers > 0 THEN excluded.subscribers ELSE subscribers END,
                   role = CASE WHEN excluded.role <> '' THEN excluded.role ELSE role END,
                   can_post = CASE WHEN excluded.role <> '' THEN excluded.can_post ELSE can_post END,
                   created_ts = CASE WHEN excluded.created_ts > 0 THEN excluded.created_ts ELSE created_ts END,
                   unread_count = CASE WHEN ? >= 0 THEN ? ELSE unread_count END,
                   updated_ts = CASE WHEN excluded.updated_ts > 0 THEN excluded.updated_ts ELSE updated_ts END`
            ).run(
                String(jid),
                String(meta.name || ''),
                String(meta.description || ''),
                String(meta.pictureUrl || ''),
                Math.max(0, Number(meta.subscribers) || 0),
                String(meta.role || ''),
                meta.canPost ? 1 : 0,
                Math.max(0, Number(meta.createdTs) || 0),
                hasUnread ? unreadVal : 0,
                Math.max(0, Number(meta.ts) || 0),
                unreadVal,
                hasUnread ? unreadVal : 0
            );
        } catch (_) {}
    }

    function setChannelUnread(jid, count) {
        if (!jid) return;
        try {
            const n = Math.max(0, Math.floor(Number(count) || 0));
            db.prepare(
                `INSERT INTO webchat_channels (chat_jid, unread_count, updated_ts)
                 VALUES (?, ?, ?)
                 ON CONFLICT(chat_jid) DO UPDATE SET unread_count = excluded.unread_count`
            ).run(String(jid), n, Date.now());
        } catch (_) {}
    }

    function deleteChannel(jid) {
        if (!jid) return;
        const clean = String(jid);
        purgeChat(clean);
        try { db.prepare('DELETE FROM webchat_channels WHERE chat_jid = ?').run(clean); } catch (_) {}
        try { db.prepare('DELETE FROM webchat_flags WHERE chat_jid = ?').run(clean); } catch (_) {}
        try {
            db.prepare("DELETE FROM webchat_messages WHERE chat_jid = 'channel_status@broadcast' AND sender = ?").run(clean);
        } catch (_) {}
    }

    function listChannelMetas() {
        try {
            return db.prepare(
                `SELECT chat_jid, name, description, picture_url, subscribers, role, can_post, created_ts, unread_count, updated_ts
                   FROM webchat_channels`
            ).all().map((r) => ({
                jid: r.chat_jid,
                name: r.name || '',
                description: r.description || '',
                pictureUrl: r.picture_url || '',
                subscribers: Number(r.subscribers) || 0,
                role: r.role || '',
                canPost: !!r.can_post,
                createdTs: Number(r.created_ts) || 0,
                unreadCount: Math.max(0, Number(r.unread_count) || 0),
                ts: Number(r.updated_ts) || 0,
            }));
        } catch (_) { return []; }
    }

    function upsertMetaAiThread({ jid, name = '', emoji = '', isolated = false, createdAt, updatedAt } = {}) {
        if (!jid) return;
        const now = Number(updatedAt) || Math.floor(Date.now() / 1000);
        const created = Number(createdAt) || now;
        try {
            db.prepare(
                `INSERT INTO webchat_meta_ai_threads (thread_jid, name, emoji, isolated, created_ts, updated_ts)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(thread_jid) DO UPDATE SET
                   name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE name END,
                   emoji = CASE WHEN excluded.emoji <> '' THEN excluded.emoji ELSE emoji END,
                   isolated = excluded.isolated,
                   updated_ts = CASE WHEN excluded.updated_ts > updated_ts THEN excluded.updated_ts ELSE updated_ts END`
            ).run(String(jid), String(name || ''), String(emoji || ''), isolated ? 1 : 0, created, now);
        } catch (_) {}
    }

    function listMetaAiThreads() {
        try {
            const threads = db.prepare(
                `SELECT t.thread_jid, t.name, t.emoji, t.isolated, t.created_ts, t.updated_ts,
                        (SELECT COUNT(*) FROM webchat_meta_ai_messages m WHERE m.thread_jid = t.thread_jid) AS msg_count,
                        (SELECT m.text FROM webchat_meta_ai_messages m WHERE m.thread_jid = t.thread_jid ORDER BY m.ts DESC, rowid DESC LIMIT 1) AS last_text,
                        (SELECT m.ts FROM webchat_meta_ai_messages m WHERE m.thread_jid = t.thread_jid ORDER BY m.ts DESC, rowid DESC LIMIT 1) AS last_ts
                   FROM webchat_meta_ai_threads t
                  ORDER BY COALESCE(last_ts, t.updated_ts) DESC`
            ).all();
            return threads.map((r) => ({
                jid: r.thread_jid,
                name: r.name || 'June Meta AI',
                emoji: r.emoji || '',
                isolated: !!r.isolated,
                createdAt: Number(r.created_ts) || 0,
                updatedAt: Number(r.last_ts || r.updated_ts) || 0,
                messageCount: Number(r.msg_count) || 0,
                preview: String(r.last_text || '').slice(0, 120),
            }));
        } catch (_) { return []; }
    }

    function deleteMetaAiThread(jid) {
        if (!jid) return;
        try {
            db.prepare('DELETE FROM webchat_meta_ai_messages WHERE thread_jid = ?').run(String(jid));
            db.prepare('DELETE FROM webchat_meta_ai_threads WHERE thread_jid = ?').run(String(jid));
        } catch (_) {}
    }

    function clearMetaAiThreadMessages(jid) {
        if (!jid) return;
        try {
            db.prepare('DELETE FROM webchat_meta_ai_messages WHERE thread_jid = ?').run(String(jid));
        } catch (_) {}
    }

    function appendMetaAiMessage({
        id,
        threadJid,
        role,
        text = '',
        imageData = '',
        imageMime = '',
        sources = [],
        route = '',
        thinkHard = false,
        ts,
    } = {}) {
        if (!id || !threadJid || !role) return null;
        const stamp = Number(ts) || Math.floor(Date.now() / 1000);
        const sourcesJson = JSON.stringify(Array.isArray(sources) ? sources.slice(0, 20) : []);
        try {
            const existingImg = (!imageData)
                ? db.prepare('SELECT image_data, image_mime FROM webchat_meta_ai_messages WHERE msg_id = ? LIMIT 1').get(String(id))
                : null;
            const finalImgData = imageData || existingImg?.image_data || '';
            const finalImgMime = imageMime || existingImg?.image_mime || '';
            db.prepare(
                `INSERT OR REPLACE INTO webchat_meta_ai_messages
                   (msg_id, thread_jid, role, text, image_data, image_mime, sources_json, route, think_hard, ts)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
                String(id),
                String(threadJid),
                String(role),
                String(text || ''),
                String(finalImgData),
                String(finalImgMime),
                sourcesJson,
                String(route || ''),
                thinkHard ? 1 : 0,
                stamp
            );
            db.prepare(
                `UPDATE webchat_meta_ai_threads SET updated_ts = CASE WHEN updated_ts < ? THEN ? ELSE updated_ts END WHERE thread_jid = ?`
            ).run(stamp, stamp, String(threadJid));
            return {
                id: String(id),
                threadJid: String(threadJid),
                role: String(role),
                text: String(text || ''),
                hasImage: Boolean(finalImgData),
                imageUrl: finalImgData ? `/api/meta-ai/image/${encodeURIComponent(String(id))}` : null,
                sources: Array.isArray(sources) ? sources.slice(0, 20) : [],
                route: String(route || ''),
                thinkHard: !!thinkHard,
                ts: stamp,
            };
        } catch (_) {}
        return {
            id: String(id),
            threadJid: String(threadJid),
            role: String(role),
            text: String(text || ''),
            hasImage: Boolean(imageData),
            imageUrl: imageData ? `/api/meta-ai/image/${encodeURIComponent(String(id))}` : null,
            sources: Array.isArray(sources) ? sources.slice(0, 20) : [],
            route: String(route || ''),
            thinkHard: !!thinkHard,
            ts: stamp,
        };
    }

    function backfillMetaAiFromChatHistory(threadJid, aliasJids = [], minTsSec = 0, limit = 150) {
        if (!threadJid) return 0;
        const jids = [...new Set([String(threadJid), ...(Array.isArray(aliasJids) ? aliasJids.map(String) : [])].filter(Boolean))];
        if (!jids.length) return 0;
        try {
            const existing = db.prepare(
                `SELECT msg_id, role, text, ts FROM webchat_meta_ai_messages WHERE thread_jid = ?`
            ).all(String(threadJid));
            const existingIds = new Set(existing.map((r) => String(r.msg_id)));
            const isFuzzyDup = (role, text, tsSec) => existing.some((r) =>
                r.role === role &&
                String(r.text || '').trim() === String(text || '').trim() &&
                Math.abs((Number(r.ts) || 0) - tsSec) <= 15
            );
            const placeholders = jids.map(() => '?').join(', ');
            const rows = db.prepare(
                `SELECT msg_id, from_me, text, ts
                   FROM webchat_messages
                  WHERE chat_jid IN (${placeholders})
                    AND text IS NOT NULL AND TRIM(text) <> ''
                  ORDER BY ts DESC
                  LIMIT ?`
            ).all(...jids, Math.min(300, Math.max(10, Number(limit) || 150)));
            let inserted = 0;
            for (const row of rows.reverse()) {
                const mid = String(row.msg_id || '').trim();
                const txt = String(row.text || '').trim();
                if (!mid || !txt || existingIds.has(mid)) continue;
                // Skip internal WebChat placeholder labels
                if (/^·\s*(Unsupported|Waiting|Message)/i.test(txt)) continue;
                const rawTs = Number(row.ts) || 0;
                const tsSec = rawTs > 1e12 ? Math.floor(rawTs / 1000) : rawTs;
                if (minTsSec > 0 && tsSec < minTsSec) continue;
                const role = row.from_me ? 'user' : 'assistant';
                if (isFuzzyDup(role, txt, tsSec)) continue;
                db.prepare(
                    `INSERT OR IGNORE INTO webchat_meta_ai_messages
                       (msg_id, thread_jid, role, text, image_data, image_mime, sources_json, route, think_hard, ts)
                     VALUES (?, ?, ?, ?, '', '', '[]', 'whatsapp-sync', 0, ?)`
                ).run(mid, String(threadJid), role, txt, tsSec || Math.floor(Date.now() / 1000));
                existingIds.add(mid);
                existing.push({ msg_id: mid, role, text: txt, ts: tsSec });
                inserted++;
            }
            return inserted;
        } catch (_) { return 0; }
    }

    function listMetaAiMessages(threadJid, limit = 120) {
        if (!threadJid) return [];
        const cap = Math.min(300, Math.max(1, Number(limit) || 120));
        try {
            const rows = db.prepare(
                `SELECT msg_id, thread_jid, role, text,
                        CASE WHEN image_data <> '' THEN 1 ELSE 0 END AS has_img,
                        sources_json, route, think_hard, ts
                   FROM webchat_meta_ai_messages
                  WHERE thread_jid = ?
                  ORDER BY ts ASC, rowid ASC
                  LIMIT ?`
            ).all(String(threadJid), cap);
            return rows.map((r) => {
                let sources = [];
                try { sources = JSON.parse(r.sources_json || '[]'); } catch (_) {}
                return {
                    id: r.msg_id,
                    threadJid: r.thread_jid,
                    role: r.role,
                    text: r.text || '',
                    hasImage: !!r.has_img,
                    imageUrl: r.has_img ? `/api/meta-ai/image/${encodeURIComponent(r.msg_id)}` : null,
                    sources: Array.isArray(sources) ? sources : [],
                    route: r.route || '',
                    thinkHard: !!r.think_hard,
                    ts: Number(r.ts) || 0,
                };
            });
        } catch (_) { return []; }
    }

    function hasMetaAiMessage(msgId) {
        if (!msgId) return false;
        try {
            return Boolean(db.prepare('SELECT 1 FROM webchat_meta_ai_messages WHERE msg_id = ? LIMIT 1').get(String(msgId)));
        } catch (_) { return false; }
    }

    function findWebChatMessageById(msgId) {
        if (!msgId) return null;
        try {
            const row = db.prepare(
                `SELECT msg_id, chat_jid, from_me, sender, text, ts FROM webchat_messages WHERE msg_id = ? LIMIT 1`
            ).get(String(msgId));
            if (!row) return null;
            const rawTs = Number(row.ts) || 0;
            const tsMs = rawTs > 1e12 ? rawTs : (rawTs > 0 ? rawTs * 1000 : 0);
            return {
                id: String(row.msg_id),
                chatJid: String(row.chat_jid || ''),
                fromMe: !!row.from_me,
                sender: String(row.sender || ''),
                text: String(row.text || ''),
                ts: rawTs > 1e12 ? Math.floor(rawTs / 1000) : rawTs,
                tsMs,
            };
        } catch (_) { return null; }
    }

    function getMetaAiMessageImage(msgId) {
        if (!msgId) return null;
        try {
            const row = db.prepare(
                `SELECT image_data, image_mime FROM webchat_meta_ai_messages WHERE msg_id = ? LIMIT 1`
            ).get(String(msgId));
            if (!row || !row.image_data) return null;
            return {
                buffer: Buffer.from(row.image_data, 'base64'),
                mime: row.image_mime || 'image/jpeg',
            };
        } catch (_) { return null; }
    }

    // ── Persistent avatar cache (survives restarts; keeps active + archived chats instant) ──
    const MAX_AVATAR_ROWS = 500;
    const getAvatarStmt = db.prepare(
        'SELECT jid, mime, data_b64, etag, missing, updated_ts FROM webchat_avatars WHERE jid = ?'
    );
    const setAvatarStmt = db.prepare(`
        INSERT INTO webchat_avatars (jid, mime, data_b64, etag, missing, updated_ts)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(jid) DO UPDATE SET
            mime = excluded.mime,
            data_b64 = excluded.data_b64,
            etag = excluded.etag,
            missing = excluded.missing,
            updated_ts = excluded.updated_ts
    `);
    const deleteAvatarStmt = db.prepare('DELETE FROM webchat_avatars WHERE jid = ?');
    const countAvatarsStmt = db.prepare('SELECT COUNT(*) AS n FROM webchat_avatars');
    const pruneAvatarsStmt = db.prepare(`
        DELETE FROM webchat_avatars
         WHERE jid IN (
             SELECT jid FROM webchat_avatars ORDER BY updated_ts ASC LIMIT ?
         )
    `);
    const listAvatarFreshnessStmt = db.prepare(
        'SELECT jid, missing, updated_ts FROM webchat_avatars'
    );

    function getAvatar(jid) {
        try {
            const key = String(jid || '').trim();
            if (!key) return null;
            const row = getAvatarStmt.get(key);
            if (!row) return null;
            const buf = row.data_b64 ? Buffer.from(row.data_b64, 'base64') : null;
            return {
                jid: row.jid,
                mime: row.mime || 'image/jpeg',
                buf: buf && buf.length ? buf : null,
                etag: row.etag || '',
                missing: row.missing === 1,
                ts: Number(row.updated_ts) || 0,
            };
        } catch (_) {
            return null;
        }
    }

    function setAvatar(jid, { buf = null, mime = 'image/jpeg', etag = '', missing = false, ts = Date.now() } = {}) {
        try {
            const key = String(jid || '').trim();
            if (!key) return;
            const b64 = !missing && Buffer.isBuffer(buf) && buf.length ? buf.toString('base64') : '';
            setAvatarStmt.run(key, String(mime || 'image/jpeg'), b64, String(etag || ''), missing ? 1 : 0, Number(ts) || Date.now());
            const total = Number(countAvatarsStmt.get()?.n || 0);
            if (total > MAX_AVATAR_ROWS) {
                pruneAvatarsStmt.run(total - MAX_AVATAR_ROWS);
            }
        } catch (_) {}
    }

    function deleteAvatar(jid) {
        try {
            const key = String(jid || '').trim();
            if (!key) return;
            deleteAvatarStmt.run(key);
        } catch (_) {}
    }

    function listAvatarFreshness() {
        const out = new Map();
        try {
            for (const row of listAvatarFreshnessStmt.all()) {
                out.set(row.jid, { missing: row.missing === 1, ts: Number(row.updated_ts) || 0 });
            }
        } catch (_) {}
        return out;
    }

    function close() {
        try { clearInterval(phonebookTimer); } catch (_) {}
        try { clearInterval(pruneTimer); } catch (_) {}
        flush();
        try { db.close(); } catch (_) {}
    }

    return {
        get driver() { return db.driver || 'unknown'; },
        ready: storeReady,
        runInTransaction,
        getKv,
        setKv,
        logMessage,
        search,
        pageBefore,
        latestPerChat,
        getIndexed,
        saveRaw,
        getRaw,
        getRawByMsgId,
        statusPosters,
        statusItems,
        countStatusesSince,
        channelList,
        upsertChannelStatus,
        channelStatusItems,
        channelStatusSummary,
        getChannelMeta,
        setChannelMeta,
        setChannelUnread,
        deleteChannel,
        listChannelMetas,
        upsertMetaAiThread,
        listMetaAiThreads,
        deleteMetaAiThread,
        clearMetaAiThreadMessages,
        appendMetaAiMessage,
        backfillMetaAiFromChatHistory,
        hasMetaAiMessage,
        findWebChatMessageById,
        listMetaAiMessages,
        getMetaAiMessageImage,
        countSince,
        senderName,
        phonebookName,
        phonebookRealName,
        phonebookUsername,
        phonebookEntry,
        setContactName,
        setPushName,
        setUsername,
        phonebookSize,
        upsertChat,
        setLastReaction,
        clearLastReactionIfMatch,
        incrementUnreadMentions,
        updateChatPreviewForMsg,
        listChats,
        deleteChat,
        purgeChat,
        clearChatMessages,
        setChatMute,
        getChatMuteEnd,
        setStatusMute,
        getStatusMuteRows,
        isStatusMuted,
        listStatusMutes,
        setStatusNotify,
        getStatusNotifyRows,
        isStatusNotifyEnabled,
        listStatusNotifies,
        chatCount,
        clearSyncedUnread,
        lastIncomingName,
        getMsgMeta,
        getMsgMetas,
        getMsgSeq,
        getMsgSeqs,
        setMsgMeta,
        findChatByMsgId,
        getBestStatusByMsgId,
        getBestStatusesByMsgIds,
        updateIndexText,
        markIndexDeleted,
        deleteMessageForMe,
        setRead,
        getRead,
        setArchived,
        isArchived,
        setFlag,
        getFlag,
        clearFlagAll,
        listFlagged,
        setDisappearing,
        getDisappearing,
        dbPath,
        setMemberLabel,
        getMemberLabels,
        setPinnedMsg,
        clearPinnedMsg,
        getPinnedMsg,
        listStarred,
        listChatMedia,
        scanRawForPins,
        latestKey,
        oldestKey,
        getCall,
        recordCall,
        findRecentCallMsg,
        repairCallsAndSelfChat,
        outgoingCounts,
        savedContacts,
        chatJidsWithMessages,
        recordOwnStatus,
        deleteStatusItem,
        ownStatuses,
        listCalls,
        getAvatar,
        setAvatar,
        deleteAvatar,
        listAvatarFreshness,
        prune,
        shrinkMemory,
        flush,
        close,
    };
}

module.exports = { createWebChatStore };
