// Composer: auto-grow textarea, Mic/Send toggle, Reply/Edit, Mentions, Emoji, Attachments, Voice & Polls

import { api, postJson } from './api.js';
import { $, el, fmtDuration, fmtBytes, createAvatar, toast } from './dom.js';
import { setFormattedSingleLine, renderComposerPreview, parseMediaPreview } from './format.js';
import { iconHtml } from './icons.js';
import { registerSentLocalMedia, revokePendingMedia } from './messages.js';
import { openChatCamera, openChatMediaPreview } from './modals.js';
import { state, MEDIA_LABELS, isTouchDevice, getEnterIsSend } from './state.js';

let pendingSeq = 0;
function makePendingRow(jid, fields) {
  const pendQuoted = state.replyTo ? {
    id: state.replyTo.isAbout ? null : (state.replyTo.id || null),
    pushName: state.replyTo.fromMe
      ? 'You'
      : ((!state.currentIsGroup && state.currentName) || state.replyTo.pushName || ''),
    sender: state.replyTo.sender || '',
    text: state.replyTo.text || '',
  } : null;
  const existingIds = new Set((state.memory || []).map((m) => m.id).filter(Boolean));
  return {
    pending: true,
    inFlight: true,
    clientId: `p-${Date.now()}-${++pendingSeq}`,
    jid,
    fromMe: true,
    ts: Date.now(),
    status: 1,
    existingIds,
    ...(pendQuoted ? { quoted: pendQuoted } : {}),
    ...fields,
  };
}

let callbacks = {
  onAfterSend: () => {},
  onRenderMessages: () => {},
};

const EMOJI_CATS = [
  { name: 'Smileys', list: ['😀','😂','🤣','😊','😍','🥰','😘','😎','🤔','😅','😭','🥺','😤','😡','🤯','🥳','🤗','😴','🤤','🙄','😬','🫠','🤝','🙏'] },
  { name: 'Gestures', list: ['👍','👎','👏','🙌','🔥','❤️','🧡','💛','💚','💙','💜','🖤','🤍','💔','💯','✨','⚡','🎉','🎊','💪','👌','✌️','🤞','🫶'] },
  { name: 'Objects', list: ['📱','💻','🎧','📸','🎥','🎵','🎙️','📎','📌','📊','📅','⏰','✅','❌','⚠️','🚀','💡','🛠️','🌟','🎁','☕','🍕','🌍','🏠'] },
];

export function initComposer(cbs) {
  callbacks = { ...callbacks, ...cbs };
  buildEmojiPanel();
  bindComposerInput();
  bindAttachments();
  bindFilePreviewModal();
  bindContactModal();
  bindEventModal();
  bindStickerModal();
  bindVoiceRecorder();
  bindPollModal();
}

export function updateComposerState() {
  const suspended = !!state.currentIsGroup && !!state.currentSuspended;
  const restricted = !!state.currentIsGroup && !suspended && state.groupCanSend === false;
  const readOnly = !!state.readOnly;
  const blocked = !state.currentIsGroup && !state.currentIsChannel && !readOnly && !!state.currentBlocked;
  const canSend = state.connected && !!state.currentJid && !suspended && !restricted && !readOnly && !blocked;

  for (const id of ['send-text', 'send-btn', 'attach-btn', 'emoji-btn', 'mic-btn']) {
    const node = $(id);
    if (node) node.disabled = !canSend;
  }
  const input = $('send-text');
  if (input) {
    input.placeholder = state.currentIsChannel ? 'Write an update' : 'Type a message';
  }
  const searchBtn = $('head-search');
  if (searchBtn) searchBtn.disabled = !(state.connected && !!state.currentJid);
  const menuBtn = $('head-menu');
  if (menuBtn) menuBtn.disabled = !state.currentJid;

  const selMode = !!state.selectMode;
  $('send-form').hidden = selMode || suspended || restricted || readOnly || blocked || !!state.rec;
  $('admin-only-bar').hidden = selMode || !restricted;
  const suspendedBar = $('suspended-bar');
  if (suspendedBar) suspendedBar.hidden = selMode || !suspended;
  const blockedBar = $('blocked-bar');
  if (blockedBar) blockedBar.hidden = selMode || !blocked;
  const selectBar = $('select-bar');
  if (selectBar) selectBar.hidden = !selMode;
  const deleteBtn = $('blocked-delete-btn');
  if (deleteBtn) deleteBtn.disabled = !state.connected;
  const unblockBtn = $('blocked-unblock-btn');
  if (unblockBtn) unblockBtn.disabled = !state.connected;
  syncSendOrMicButton();
}

export function syncSendOrMicButton() {
  const input = $('send-text');
  const sendBtn = $('send-btn');
  const micBtn = $('mic-btn');
  if (!input || !sendBtn || !micBtn) return;
  const hasText = input.value.trim().length > 0 || !!state.editing;
  sendBtn.hidden = !hasText;
  micBtn.hidden = hasText;
}

function syncComposerPreview() {
  const wrap = $('compose-input-wrap');
  const preview = $('send-preview');
  const ta = $('send-text');
  if (!wrap || !preview || !ta) return;
  const hasFmt = renderComposerPreview(preview, ta.value);
  wrap.classList.toggle('has-live-fmt', hasFmt);
  if (hasFmt) preview.scrollTop = ta.scrollTop;
}

function autoResizeInput() {
  const ta = $('send-text');
  if (!ta) return;
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
  syncComposerPreview();
}

export function setReply(m) {
  state.replyTo = m || null;
  if (m) state.editing = null;
  updateReplyBar();
  if (m) $('send-text')?.focus();
}

export function setEditing(m) {
  state.editing = m || null;
  if (m) {
    state.replyTo = null;
    const ta = $('send-text');
    ta.value = m.text || '';
    autoResizeInput();
    syncSendOrMicButton();
    ta.focus();
  }
  updateReplyBar();
}

function attachReplyFields(body) {
  if (!state.replyTo) return;
  if (state.replyTo.isAbout) body.quotedAbout = state.replyTo.text;
  else if (state.replyTo.id) body.quotedMsgId = state.replyTo.id;
}

function updateReplyBar() {
  const bar = $('reply-bar');
  if (!bar) return;
  if (state.editing) {
    bar.hidden = false;
    $('reply-name').textContent = 'Editing message';
    setFormattedSingleLine($('reply-text'), state.editing.text || '');
  } else if (state.replyTo) {
    bar.hidden = false;
    const m = state.replyTo;
    const labelName = m.fromMe
      ? 'You'
      : ((!state.currentIsGroup && state.currentName) || m.pushName || (m.sender || '').split('@')[0] || 'Contact');
    $('reply-name').textContent = labelName;
    const voLabel = m.viewOnce
      ? (m.viewOnce.opened ? 'Opened' : (MEDIA_LABELS[m.viewOnce.kind] || 'View once'))
      : '';
    const parsedR = parseMediaPreview(
      voLabel || m.text || (m.media ? MEDIA_LABELS[m.media.kind] || 'Media' : ''),
      m.viewOnce ? 'viewonce' : (m.media?.kind || null)
    );
    const rtEl = $('reply-text');
    if (rtEl) {
      if (parsedR.icon) {
        rtEl.textContent = '';
        const ico = el('span', 'quote-media-ico');
        ico.innerHTML = iconHtml(parsedR.icon);
        const body = el('span');
        setFormattedSingleLine(body, parsedR.text || 'Media', m.mentionMap);
        rtEl.append(ico, body);
      } else {
        setFormattedSingleLine(rtEl, parsedR.text, m.mentionMap);
      }
    }
  } else {
    bar.hidden = true;
  }
}

/* ── Outgoing Typing Presence ───────────────────────────────────────────── */
let typingActive = false;
let lastTypingAt = 0;
let typingIdleTimer = null;

function sendTyping(composing) {
  if (!state.currentJid || !state.connected || state.readOnly) return;
  const now = Date.now();
  if (composing && typingActive && now - lastTypingAt < 2500) return;
  typingActive = composing;
  lastTypingAt = now;
  postJson('/api/typing', { jid: state.currentJid, composing }).catch(() => {});
}

export function stopTyping() {
  clearTimeout(typingIdleTimer);
  if (typingActive) sendTyping(false);
}

/* ── Input, Send & Mentions ─────────────────────────────────────────────── */
function bindComposerInput() {
  const form = $('send-form');
  const ta = $('send-text');

  $('reply-cancel')?.addEventListener('click', () => {
    const wasEdit = !!state.editing;
    state.replyTo = null;
    state.editing = null;
    if (wasEdit) { ta.value = ''; autoResizeInput(); syncSendOrMicButton(); }
    updateReplyBar();
  });

  ta.addEventListener('scroll', () => {
    const preview = $('send-preview');
    if (preview) preview.scrollTop = ta.scrollTop;
  }, { passive: true });

  ta.addEventListener('input', () => {
    autoResizeInput();
    syncSendOrMicButton();
    if (ta.value.trim()) {
      sendTyping(true);
      clearTimeout(typingIdleTimer);
      typingIdleTimer = setTimeout(() => sendTyping(false), 3200);
    } else {
      stopTyping();
    }
    if (state.currentIsGroup) handleMentionAutocomplete();
  });

  // Official WhatsApp behavior: Enter sends on desktop, inserts newline on mobile touch
  ta.addEventListener('keydown', (ev) => {
    const mList = $('mention-list');
    if (mList && !mList.hidden) {
      if (handleMentionKeydown(ev)) return;
    }
    if (ev.key === 'Enter' && !ev.shiftKey && !isTouchDevice() && getEnterIsSend()) {
      ev.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const text = ta.value.trim();
    if (!text || !state.currentJid || !state.connected) return;

    closePopovers();
    stopTyping();
    ta.value = '';
    autoResizeInput();
    syncSendOrMicButton();

    let pend = null;
    let wasEdit = false;
    try {
      if (state.editing) {
        wasEdit = true;
        const id = state.editing.id;
        state.editing = null;
        updateReplyBar();
        await postJson('/api/edit', { jid: state.currentJid, msgId: id, text });
      } else {
        const targetJid = state.currentJid;
        const body = { jid: targetJid, text };
        attachReplyFields(body);
        const mentions = collectMentions(text);
        if (mentions.length) body.mentions = mentions;

        pend = makePendingRow(targetJid, { text });
        state.pending.push(pend);
        callbacks.onRenderMessages(true);

        const prevReply = state.replyTo;
        state.replyTo = null;
        updateReplyBar();

        try {
          const res = await postJson('/api/send', body);
          pend.serverId = res?.id || null;
          pend.inFlight = false;
          state.mentions.clear();
        } catch (err) {
          state.replyTo = prevReply;
          updateReplyBar();
          throw err;
        }
      }
      callbacks.onAfterSend({ edited: wasEdit });
    } catch (err) {
      if (pend) {
        state.pending = state.pending.filter((p) => p !== pend);
        revokePendingMedia(pend);
      }
      callbacks.onRenderMessages(false);
      toast(err.message || 'Message failed to send');
    }
  });
}

/* ── Emoji Picker ───────────────────────────────────────────────────────── */
function buildEmojiPanel() {
  const panel = $('emoji-panel');
  const btn = $('emoji-btn');
  if (!panel || !btn) return;

  for (const cat of EMOJI_CATS) {
    panel.appendChild(el('div', 'emo-cat', cat.name));
    const grid = el('div', 'emo-grid');
    for (const emo of cat.list) {
      const b = el('button', '', emo);
      b.type = 'button';
      b.addEventListener('click', () => {
        insertAtCaret(emo);
        autoResizeInput();
        syncSendOrMicButton();
      });
      grid.appendChild(b);
    }
    panel.appendChild(grid);
  }

  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    $('mention-list').hidden = true;
    setAttachMenuOpen(false);
    panel.hidden = !panel.hidden;
  });

  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('#emoji-panel, #emoji-btn')) panel.hidden = true;
  });
}

function insertAtCaret(str) {
  const ta = $('send-text');
  const s = ta.selectionStart ?? ta.value.length;
  const e = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, s) + str + ta.value.slice(e);
  ta.selectionStart = ta.selectionEnd = s + str.length;
  autoResizeInput();
  syncSendOrMicButton();
  ta.focus();
}

export function closePopovers() {
  const ep = $('emoji-panel');
  const ml = $('mention-list');
  if (ep) ep.hidden = true;
  if (ml) ml.hidden = true;
  setAttachMenuOpen(false);
}

/* ── Group @Mentions ────────────────────────────────────────────────────── */
let mentionMatches = [];
let mentionIdx = 0;

async function ensureMembers(jid) {
  if (state.members.has(jid)) return state.members.get(jid);
  try {
    const r = await api(`/api/groupmembers?jid=${encodeURIComponent(jid)}`);
    const list = (r.members || []).filter((m) => !m.isMe);
    state.members.set(jid, list);
    return list;
  } catch (_) {
    return [];
  }
}

async function handleMentionAutocomplete() {
  const ta = $('send-text');
  const pos = ta.selectionStart || 0;
  const before = ta.value.slice(0, pos);
  const match = /(?:^|\s)@([^\s@]{0,24})$/.exec(before);
  const listEl = $('mention-list');
  if (!match) { listEl.hidden = true; return; }

  const q = match[1].toLowerCase();
  const members = await ensureMembers(state.currentJid);
  mentionMatches = members.filter((m) =>
    (m.name || '').toLowerCase().includes(q) || (m.number || '').includes(q)
  ).slice(0, 8);
  mentionIdx = 0;

  if (!mentionMatches.length) { listEl.hidden = true; return; }
  renderMentionList();
}

function renderMentionList() {
  const listEl = $('mention-list');
  listEl.textContent = '';
  mentionMatches.forEach((m, idx) => {
    const row = el('div', 'mention-item' + (idx === mentionIdx ? ' sel' : ''));
    row.append(el('span', '', m.name || m.number || m.jid.split('@')[0]), el('small', '', m.number ? '+' + m.number : ''));
    row.addEventListener('click', () => pickMention(m));
    listEl.appendChild(row);
  });
  listEl.hidden = false;
}

function handleMentionKeydown(ev) {
  if (ev.key === 'ArrowDown') { ev.preventDefault(); mentionIdx = (mentionIdx + 1) % mentionMatches.length; renderMentionList(); return true; }
  if (ev.key === 'ArrowUp') { ev.preventDefault(); mentionIdx = (mentionIdx - 1 + mentionMatches.length) % mentionMatches.length; renderMentionList(); return true; }
  if (ev.key === 'Enter' || ev.key === 'Tab') { ev.preventDefault(); pickMention(mentionMatches[mentionIdx]); return true; }
  if (ev.key === 'Escape') { $('mention-list').hidden = true; return true; }
  return false;
}

function pickMention(m) {
  if (!m) return;
  const ta = $('send-text');
  const pos = ta.selectionStart || 0;
  const before = ta.value.slice(0, pos);
  const tag = '@' + (m.number || m.jid.split('@')[0]);
  const replaced = before.replace(/@([^\s@]{0,24})$/, tag + ' ');
  ta.value = replaced + ta.value.slice(pos);
  ta.selectionStart = ta.selectionEnd = replaced.length;
  state.mentions.set(m.jid, tag);
  $('mention-list').hidden = true;
  autoResizeInput();
  syncSendOrMicButton();
  ta.focus();
}

function collectMentions(text) {
  const out = [];
  for (const [jid, tag] of state.mentions) {
    if (text.includes(tag)) out.push(jid);
  }
  return out;
}

/* ── Attachments (WhatsApp Web 8-item menu) ─────────────────────────────── */
function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function setAttachMenuOpen(open) {
  const menu = $('attach-menu');
  const btn = $('attach-btn');
  if (!menu) return;
  const shouldOpen = !!open && !!state.currentJid && !!state.connected;
  menu.hidden = !shouldOpen;
  if (btn) {
    btn.classList.toggle('is-open', shouldOpen);
    btn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
  }
}

function onAttachmentSent() {
  setReply(null);
  callbacks.onAfterSend();
}

function bindAttachments() {
  const btn = $('attach-btn');
  const menu = $('attach-menu');
  const docInp = $('attach-doc-input');
  const mediaInp = $('attach-media-input');
  const audioInp = $('attach-audio-input');
  const stickerInp = $('attach-sticker-input');

  btn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (!state.currentJid || !state.connected) return;
    const ep = $('emoji-panel');
    const ml = $('mention-list');
    if (ep) ep.hidden = true;
    if (ml) ml.hidden = true;
    setAttachMenuOpen(menu?.hidden);
  });

  document.addEventListener('click', (ev) => {
    if (!menu || menu.hidden) return;
    if (!ev.target.closest('#attach-menu, #attach-btn')) setAttachMenuOpen(false);
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && menu && !menu.hidden) setAttachMenuOpen(false);
  });

  menu?.querySelectorAll('[data-attach]').forEach((item) => {
    item.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const action = item.dataset.attach;
      setAttachMenuOpen(false);
      if (!state.currentJid || !state.connected) return;
      if (action === 'document') {
        docInp?.click();
      } else if (action === 'media') {
        mediaInp?.click();
      } else if (action === 'camera') {
        openChatCamera(state.currentJid, { onSent: onAttachmentSent });
      } else if (action === 'audio') {
        audioInp?.click();
      } else if (action === 'contact') {
        if (state.currentIsChannel) { toast('Contacts cannot be shared in channels'); return; }
        openContactModal();
      } else if (action === 'poll') {
        openPollModal();
      } else if (action === 'event') {
        if (state.currentIsChannel) { toast('Events cannot be created in channels'); return; }
        openEventModal();
      } else if (action === 'sticker') {
        stickerInp?.click();
      }
    });
  });

  docInp?.addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !state.currentJid) return;
    if (file.size > 15 * 1024 * 1024) { toast('File is too large (max 15 MB)'); return; }
    openFilePreviewModal(file, 'document');
  });

  mediaInp?.addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !state.currentJid) return;
    if (file.size > 15 * 1024 * 1024) { toast('File is too large (max 15 MB)'); return; }
    openChatMediaPreview(file, state.currentJid, { onSent: onAttachmentSent });
  });

  audioInp?.addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !state.currentJid) return;
    if (file.size > 15 * 1024 * 1024) { toast('Audio is too large (max 15 MB)'); return; }
    openFilePreviewModal(file, 'audio');
  });

  stickerInp?.addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !state.currentJid) return;
    if (file.size > 15 * 1024 * 1024) { toast('Image is too large (max 15 MB)'); return; }
    openStickerModal(file);
  });
}

/* ── Document & Audio Preview Modal ─────────────────────────────────────── */
let pendingPreviewFile = null;
let pendingPreviewMode = 'document';
let pendingAudioUrl = null;

function closeFilePreviewModal() {
  const modal = $('file-preview-modal');
  if (modal) modal.hidden = true;
  const audioEl = $('fp-audio');
  if (audioEl) {
    audioEl.pause();
    audioEl.removeAttribute('src');
    audioEl.hidden = true;
  }
  if (pendingAudioUrl) {
    URL.revokeObjectURL(pendingAudioUrl);
    pendingAudioUrl = null;
  }
  pendingPreviewFile = null;
}

function openFilePreviewModal(file, mode) {
  closeFilePreviewModal();
  pendingPreviewFile = file;
  pendingPreviewMode = mode === 'audio' ? 'audio' : 'document';
  const isAudio = pendingPreviewMode === 'audio';
  $('fp-title').textContent = isAudio ? 'Send audio' : 'Send document';
  const icoEl = $('fp-icon');
  if (icoEl) {
    icoEl.className = 'fp-icon ' + (isAudio ? 'att-aud' : 'att-doc');
    icoEl.innerHTML = iconHtml(isAudio ? 'attAudio' : 'attDocument');
  }
  $('fp-name').textContent = file.name || (isAudio ? 'Audio file' : 'Document');
  $('fp-size').textContent = `${fmtBytes(file.size)}${file.type ? ` · ${file.type}` : ''}`;
  const audioEl = $('fp-audio');
  if (audioEl) {
    if (isAudio) {
      pendingAudioUrl = URL.createObjectURL(file);
      audioEl.src = pendingAudioUrl;
      audioEl.hidden = false;
    } else {
      audioEl.hidden = true;
    }
  }
  const cap = $('fp-caption');
  if (cap) {
    cap.value = '';
    cap.hidden = isAudio;
  }
  $('file-preview-modal').hidden = false;
  if (!isAudio && cap) cap.focus();
}

function bindFilePreviewModal() {
  $('fp-close')?.addEventListener('click', closeFilePreviewModal);
  $('fp-cancel')?.addEventListener('click', closeFilePreviewModal);
  $('file-preview-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('file-preview-modal')) closeFilePreviewModal();
  });
  $('fp-caption')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      $('fp-send')?.click();
    }
  });
  $('fp-send')?.addEventListener('click', async () => {
    if (!pendingPreviewFile || !state.currentJid) return;
    const file = pendingPreviewFile;
    const mode = pendingPreviewMode;
    const targetJid = state.currentJid;
    const caption = mode === 'document' ? ($('fp-caption')?.value || '').trim() : '';
    const mime = file.type || (mode === 'audio' ? 'audio/mpeg' : 'application/octet-stream');
    const fileName = file.name || (mode === 'audio' ? 'audio.mp3' : 'file');
    const localUrl = URL.createObjectURL(file);
    const replyBody = {};
    attachReplyFields(replyBody);
    const pend = makePendingRow(targetJid, {
      text: caption,
      media: { kind: mode, fileName, mime, size: file.size || 0, localUrl },
    });
    closeFilePreviewModal();
    setReply(null);
    state.pending.push(pend);
    callbacks.onRenderMessages(true);
    try {
      const dataUrl = await readAsDataUrl(file);
      const base64 = String(dataUrl).split(',')[1];
      const body = {
        jid: targetJid,
        ...(caption ? { text: caption } : {}),
        media: {
          mime,
          fileName,
          data: base64,
          kind: mode,
          asDocument: mode === 'document',
        },
        ...replyBody,
      };
      const res = await postJson('/api/send', body);
      pend.serverId = res?.id || null;
      pend.inFlight = false;
      if (res?.id && localUrl) registerSentLocalMedia(res.id, localUrl);
      callbacks.onAfterSend();
    } catch (err) {
      state.pending = state.pending.filter((p) => p !== pend);
      revokePendingMedia(pend);
      callbacks.onRenderMessages(false);
      toast(err.message || 'Upload failed');
    }
  });
}

/* ── Contact Picker Modal ───────────────────────────────────────────────── */
let contactTab = 'list';
const selectedContacts = new Map();

function closeContactModal() {
  const modal = $('contact-modal');
  if (modal) modal.hidden = true;
  selectedContacts.clear();
}

function setContactTab(tab) {
  contactTab = tab === 'custom' ? 'custom' : 'list';
  $('con-tab-list')?.classList.toggle('on', contactTab === 'list');
  $('con-tab-custom')?.classList.toggle('on', contactTab === 'custom');
  if ($('con-pane-list')) $('con-pane-list').hidden = contactTab !== 'list';
  if ($('con-pane-custom')) $('con-pane-custom').hidden = contactTab !== 'custom';
  updateContactSendBtn();
  if (contactTab === 'custom') $('con-custom-name')?.focus();
  else $('con-search')?.focus();
}

function updateContactSendBtn() {
  const btn = $('con-send');
  if (!btn) return;
  if (contactTab === 'custom') {
    btn.textContent = 'Send contact';
    return;
  }
  const n = selectedContacts.size;
  btn.textContent = n > 1 ? `Send ${n} contacts` : 'Send contact';
}

function collectShareableContacts() {
  const byPhone = new Map();
  const add = (name, rawPhone, jid) => {
    const phone = String(rawPhone || jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
    if (phone.length < 6 || phone.length > 16) return;
    if (byPhone.has(phone)) {
      const prev = byPhone.get(phone);
      if ((!prev.name || prev.name.startsWith('+')) && name) prev.name = name;
      return;
    }
    byPhone.set(phone, {
      jid: jid || `${phone}@s.whatsapp.net`,
      name: String(name || '').trim() || `+${phone}`,
      phone,
    });
  };
  for (const c of state.chats || []) {
    if (!c.isGroup && !c.jid.endsWith('@newsletter') && !c.jid.endsWith('@lid')) {
      add(c.name || c.pushName, c.number || c.jid, c.jid);
    }
  }
  for (const c of state.people?.frequent || []) add(c.name, c.number || c.jid, c.jid);
  for (const c of state.people?.saved || []) add(c.name, c.number || c.jid, c.jid);
  return [...byPhone.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function renderContactList() {
  const box = $('con-list');
  if (!box) return;
  box.textContent = '';
  const q = ($('con-search')?.value || '').trim().toLowerCase();
  const qDigits = q.replace(/\D/g, '');
  const list = collectShareableContacts().filter((c) => {
    if (!q) return true;
    return c.name.toLowerCase().includes(q) || (qDigits && c.phone.includes(qDigits)) || c.phone.includes(q);
  });

  if (!list.length) {
    box.appendChild(el('div', 'list-empty', 'No matching contacts. Use the "Custom number" tab to enter any phone number.'));
    return;
  }

  for (const c of list.slice(0, 120)) {
    const row = el('div', 'nc-row con-row' + (selectedContacts.has(c.phone) ? ' on' : ''));
    row.appendChild(createAvatar(c.jid, c.name, 'xs'));
    const col = el('div', 'nc-text');
    col.append(el('div', 'nc-name', c.name), el('div', 'nc-sub', '+' + c.phone));
    const chk = el('span', 'nc-radio' + (selectedContacts.has(c.phone) ? ' on' : ''));
    row.append(col, chk);
    row.addEventListener('click', () => {
      if (selectedContacts.has(c.phone)) {
        selectedContacts.delete(c.phone);
      } else {
        if (selectedContacts.size >= 20) { toast('Max 20 contacts at once'); return; }
        selectedContacts.set(c.phone, { name: c.name, phone: c.phone });
      }
      const on = selectedContacts.has(c.phone);
      row.classList.toggle('on', on);
      chk.classList.toggle('on', on);
      updateContactSendBtn();
    });
    box.appendChild(row);
  }
}

async function openContactModal() {
  selectedContacts.clear();
  if ($('con-search')) $('con-search').value = '';
  if ($('con-custom-name')) $('con-custom-name').value = '';
  if ($('con-custom-phone')) $('con-custom-phone').value = '';
  setContactTab('list');
  $('contact-modal').hidden = false;
  renderContactList();
  try {
    state.people = await api('/api/people');
    renderContactList();
  } catch (_) {}
}

function bindContactModal() {
  $('con-close')?.addEventListener('click', closeContactModal);
  $('con-cancel')?.addEventListener('click', closeContactModal);
  $('contact-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('contact-modal')) closeContactModal();
  });
  $('con-tab-list')?.addEventListener('click', () => setContactTab('list'));
  $('con-tab-custom')?.addEventListener('click', () => setContactTab('custom'));
  $('con-search')?.addEventListener('input', renderContactList);
  $('con-send')?.addEventListener('click', async () => {
    if (!state.currentJid) return;
    let payloadContacts = [];
    if (contactTab === 'custom') {
      const name = ($('con-custom-name')?.value || '').trim();
      const phone = ($('con-custom-phone')?.value || '').replace(/\D/g, '');
      if (phone.length < 7 || phone.length > 16) {
        toast('Enter a valid phone number with country code');
        return;
      }
      payloadContacts = [{ name: name || `+${phone}`, phone }];
    } else {
      payloadContacts = [...selectedContacts.values()];
      if (!payloadContacts.length) {
        toast('Select at least one contact');
        return;
      }
    }
    const sendBtn = $('con-send');
    sendBtn.disabled = true;
    try {
      const body = { jid: state.currentJid, contacts: payloadContacts };
      attachReplyFields(body);
      await postJson('/api/contact', body);
      closeContactModal();
      onAttachmentSent();
    } catch (err) {
      toast(err.message || 'Could not send contact');
    } finally {
      sendBtn.disabled = false;
    }
  });
}

/* ── Event Modal ────────────────────────────────────────────────────────── */
function toLocalDatetimeValue(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function openEventModal() {
  const next = new Date(Date.now() + 60 * 60 * 1000);
  next.setMinutes(0, 0, 0);
  $('ev-name').value = '';
  $('ev-desc').value = '';
  $('ev-start').value = toLocalDatetimeValue(next);
  $('ev-end').value = '';
  $('ev-location').value = '';
  $('ev-call').value = '';
  $('ev-guests').checked = false;
  $('event-modal').hidden = false;
  $('ev-name').focus();
}

function bindEventModal() {
  const close = () => { $('event-modal').hidden = true; };
  $('ev-close')?.addEventListener('click', close);
  $('ev-cancel')?.addEventListener('click', close);
  $('event-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('event-modal')) close();
  });
  $('ev-create')?.addEventListener('click', async () => {
    if (!state.currentJid) return;
    const name = ($('ev-name')?.value || '').trim();
    const startRaw = $('ev-start')?.value || '';
    const endRaw = $('ev-end')?.value || '';
    if (!name) { toast('Add an event name'); return; }
    if (!startRaw) { toast('Choose a start date and time'); return; }
    const startDate = new Date(startRaw);
    if (!Number.isFinite(startDate.getTime())) { toast('Invalid start date'); return; }
    let endIso = null;
    if (endRaw) {
      const endDate = new Date(endRaw);
      if (!Number.isFinite(endDate.getTime()) || endDate.getTime() <= startDate.getTime()) {
        toast('End time must be after start time');
        return;
      }
      endIso = endDate.toISOString();
    }
    const sendBtn = $('ev-create');
    sendBtn.disabled = true;
    try {
      const body = {
        jid: state.currentJid,
        name,
        description: ($('ev-desc')?.value || '').trim(),
        startTime: startDate.toISOString(),
        ...(endIso ? { endTime: endIso } : {}),
        location: ($('ev-location')?.value || '').trim(),
        call: $('ev-call')?.value || '',
        extraGuestsAllowed: !!$('ev-guests')?.checked,
      };
      attachReplyFields(body);
      await postJson('/api/event', body);
      close();
      onAttachmentSent();
    } catch (err) {
      toast(err.message || 'Could not create event');
    } finally {
      sendBtn.disabled = false;
    }
  });
}

/* ── New Sticker Studio Modal ───────────────────────────────────────────── */
let stickerImg = null;
let stickerShape = 'contain';
let stickerObjectUrl = null;

function closeStickerModal() {
  const modal = $('sticker-modal');
  if (modal) modal.hidden = true;
  if (stickerObjectUrl) {
    URL.revokeObjectURL(stickerObjectUrl);
    stickerObjectUrl = null;
  }
  stickerImg = null;
}

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderStickerCanvas() {
  const c = $('stk-canvas');
  if (!c || !stickerImg) return;
  const ctx = c.getContext('2d');
  const S = 512;
  ctx.clearRect(0, 0, S, S);
  ctx.save();

  if (stickerShape === 'circle') {
    ctx.beginPath();
    ctx.arc(S / 2, S / 2, S / 2 - 6, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
  } else if (stickerShape === 'rounded') {
    roundRectPath(ctx, 8, 8, S - 16, S - 16, 76);
    ctx.clip();
  }

  const iw = stickerImg.naturalWidth || stickerImg.width || S;
  const ih = stickerImg.naturalHeight || stickerImg.height || S;
  if (stickerShape === 'contain') {
    const scale = Math.min(S / iw, S / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    ctx.drawImage(stickerImg, (S - dw) / 2, (S - dh) / 2, dw, dh);
  } else {
    const scale = Math.max(S / iw, S / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    ctx.drawImage(stickerImg, (S - dw) / 2, (S - dh) / 2, dw, dh);
  }
  ctx.restore();

  // Optional bottom caption overlay (crisp outlined sticker lettering)
  const label = ($('stk-text')?.value || '').trim();
  if (label) {
    ctx.save();
    const fontSize = label.length > 20 ? 40 : label.length > 12 ? 50 : 60;
    ctx.font = `800 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(8, Math.round(fontSize * 0.18));
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.82)';
    ctx.fillStyle = $('stk-color')?.value || '#ffffff';
    ctx.strokeText(label, S / 2, S - 26, S - 48);
    ctx.fillText(label, S / 2, S - 26, S - 48);
    ctx.restore();
  }
}

function openStickerModal(file) {
  closeStickerModal();
  stickerShape = 'contain';
  if ($('stk-text')) $('stk-text').value = '';
  if ($('stk-color')) $('stk-color').value = '#ffffff';
  document.querySelectorAll('[data-stk-shape]').forEach((b) => {
    b.classList.toggle('on', b.dataset.stkShape === stickerShape);
  });
  stickerObjectUrl = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    stickerImg = img;
    $('sticker-modal').hidden = false;
    renderStickerCanvas();
  };
  img.onerror = () => {
    closeStickerModal();
    toast('Could not load that image');
  };
  img.src = stickerObjectUrl;
}

function canvasToStickerBlob(canvas) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (blob && blob.type === 'image/webp') {
        resolve({ blob, mime: 'image/webp' });
        return;
      }
      // Fallback for browsers without WebP canvas encoding (server converts via ffmpeg)
      canvas.toBlob((pngBlob) => {
        resolve({ blob: pngBlob, mime: 'image/png' });
      }, 'image/png');
    }, 'image/webp', 0.9);
  });
}

function bindStickerModal() {
  $('stk-close')?.addEventListener('click', closeStickerModal);
  $('stk-cancel')?.addEventListener('click', closeStickerModal);
  $('sticker-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('sticker-modal')) closeStickerModal();
  });
  $('stk-pick-another')?.addEventListener('click', () => {
    $('attach-sticker-input')?.click();
  });
  document.querySelectorAll('[data-stk-shape]').forEach((b) => {
    b.addEventListener('click', () => {
      stickerShape = b.dataset.stkShape || 'contain';
      document.querySelectorAll('[data-stk-shape]').forEach((btn) => {
        btn.classList.toggle('on', btn.dataset.stkShape === stickerShape);
      });
      renderStickerCanvas();
    });
  });
  $('stk-text')?.addEventListener('input', renderStickerCanvas);
  $('stk-color')?.addEventListener('input', renderStickerCanvas);
  $('stk-send')?.addEventListener('click', async () => {
    if (!stickerImg || !state.currentJid) return;
    const c = $('stk-canvas');
    const targetJid = state.currentJid;
    const sendBtn = $('stk-send');
    sendBtn.disabled = true;
    let pend = null;
    try {
      const { blob, mime } = await canvasToStickerBlob(c);
      if (!blob) throw new Error('Could not encode sticker');
      const fileName = mime === 'image/webp' ? 'sticker.webp' : 'sticker.png';
      const localUrl = URL.createObjectURL(blob);
      const replyBody = {};
      attachReplyFields(replyBody);
      pend = makePendingRow(targetJid, {
        text: '',
        media: { kind: 'sticker', mime, fileName, localUrl },
      });
      closeStickerModal();
      setReply(null);
      state.pending.push(pend);
      callbacks.onRenderMessages(true);
      const dataUrl = await readAsDataUrl(blob);
      const base64 = String(dataUrl).split(',')[1];
      const body = {
        jid: targetJid,
        media: {
          mime,
          fileName,
          data: base64,
          kind: 'sticker',
        },
        ...replyBody,
      };
      const res = await postJson('/api/send', body);
      pend.serverId = res?.id || null;
      pend.inFlight = false;
      if (res?.id && localUrl) registerSentLocalMedia(res.id, localUrl);
      callbacks.onAfterSend();
    } catch (err) {
      if (pend) {
        state.pending = state.pending.filter((p) => p !== pend);
        revokePendingMedia(pend);
        callbacks.onRenderMessages(false);
      }
      toast(err.message || 'Could not send sticker');
    } finally {
      sendBtn.disabled = false;
    }
  });
}

/* ── Voice Notes ────────────────────────────────────────────────────────── */
function pickRecorderMime() {
  const opts = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  if (!window.MediaRecorder?.isTypeSupported) return '';
  return opts.find((o) => MediaRecorder.isTypeSupported(o)) || '';
}

function bindVoiceRecorder() {
  $('mic-btn')?.addEventListener('click', startRecording);
  $('rec-cancel')?.addEventListener('click', () => stopRecording(false));
  $('rec-send')?.addEventListener('click', () => stopRecording(true));
}

function resamplePeaksToWaveform(peaks, bars = 64) {
  if (!Array.isArray(peaks) || !peaks.length) return null;
  const out = new Array(bars).fill(0);
  for (let b = 0; b < bars; b++) {
    const start = Math.floor((b / bars) * peaks.length);
    const end = Math.max(start + 1, Math.floor(((b + 1) / bars) * peaks.length));
    let maxV = 0;
    for (let i = start; i < end && i < peaks.length; i++) {
      if (peaks[i] > maxV) maxV = peaks[i];
    }
    out[b] = Math.min(99, Math.max(0, Math.round(maxV * 99)));
  }
  return out;
}

async function startRecording() {
  if (state.rec) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    toast('Voice recording requires HTTPS in your browser');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (_) {
    toast('Microphone permission denied');
    return;
  }
  const mime = pickRecorderMime();
  const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  state.recChunks = [];
  recorder.ondataavailable = (ev) => { if (ev.data?.size) state.recChunks.push(ev.data); };
  recorder.start(250);

  // Sample real-time mic amplitude so optimistic voice notes immediately display
  // their real audio-synced WhatsApp waveform before the server responds.
  const recPeaks = [];
  let meterCtx = null;
  let meterTimer = null;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      meterCtx = new AC();
      const src = meterCtx.createMediaStreamSource(stream);
      const analyser = meterCtx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      meterTimer = setInterval(() => {
        try {
          analyser.getByteTimeDomainData(buf);
          let peak = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = Math.abs(buf[i] - 128) / 128;
            if (v > peak) peak = v;
          }
          recPeaks.push(peak);
        } catch (_) {}
      }, 60);
    }
  } catch (_) {}

  state.rec = { recorder, stream, mime: recorder.mimeType || mime || 'audio/webm', recPeaks, meterCtx, meterTimer };
  state.recStart = Date.now();
  $('send-form').hidden = true;
  $('rec-bar').hidden = false;
  $('rec-time').textContent = '0:00';
  state.recTimer = setInterval(() => {
    $('rec-time').textContent = fmtDuration((Date.now() - state.recStart) / 1000);
  }, 250);
}

export function cancelRecording() {
  if (state.rec) stopRecording(false);
}

function stopRecording(send) {
  if (!state.rec) return;
  const { recorder, stream, mime, recPeaks, meterCtx, meterTimer } = state.rec;
  const targetJid = state.currentJid;
  const durationSec = Math.max(1, Math.round((Date.now() - (state.recStart || Date.now())) / 1000));
  state.rec = null;
  clearInterval(state.recTimer);
  if (meterTimer) clearInterval(meterTimer);
  if (meterCtx) { try { meterCtx.close(); } catch (_) {} }
  $('rec-bar').hidden = true;
  updateComposerState();

  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    if (!send || !state.recChunks.length || !targetJid) { state.recChunks = []; return; }
    const blob = new Blob(state.recChunks, { type: mime });
    state.recChunks = [];
    const localUrl = URL.createObjectURL(blob);
    const liveWaveform = resamplePeaksToWaveform(recPeaks, 64);
    const replyBody = {};
    attachReplyFields(replyBody);
    const pend = makePendingRow(targetJid, {
      text: '',
      media: { kind: 'audio', ptt: true, seconds: durationSec, localUrl, waveform: liveWaveform },
    });
    setReply(null);
    state.pending.push(pend);
    callbacks.onRenderMessages(true);
    try {
      const dataUrl = await readAsDataUrl(blob);
      const body = { jid: targetJid, audio: String(dataUrl).split(',')[1], ...replyBody };
      const res = await postJson('/api/voice', body);
      pend.serverId = res?.id || null;
      pend.inFlight = false;
      if (Array.isArray(res?.waveform) && res.waveform.length) {
        pend.media.waveform = res.waveform;
      }
      if (res?.id && localUrl) registerSentLocalMedia(res.id, localUrl);
      callbacks.onAfterSend();
    } catch (err) {
      state.pending = state.pending.filter((p) => p !== pend);
      revokePendingMedia(pend);
      callbacks.onRenderMessages(false);
      toast(err.message || 'Voice note failed');
    }
  };
  if (recorder.state !== 'inactive') recorder.stop();
  else recorder.onstop();
}

/* ── Poll Modal ─────────────────────────────────────────────────────────── */
function renderPollInputs(count) {
  const box = $('poll-opts');
  box.textContent = '';
  for (let i = 0; i < count; i++) {
    const inp = el('input', 'modal-input');
    inp.placeholder = `Option ${i + 1}`;
    inp.maxLength = 100;
    box.appendChild(inp);
  }
}

export function openPollModal() {
  if (!state.currentJid || !state.connected) return;
  $('poll-q').value = '';
  $('poll-multi').checked = false;
  renderPollInputs(2);
  $('poll-modal').hidden = false;
  $('poll-q').focus();
}

function bindPollModal() {
  const close = () => { $('poll-modal').hidden = true; };
  $('poll-cancel')?.addEventListener('click', close);
  $('poll-cancel-x')?.addEventListener('click', close);
  $('poll-modal')?.addEventListener('click', (ev) => { if (ev.target === $('poll-modal')) close(); });
  $('poll-add')?.addEventListener('click', () => {
    const n = $('poll-opts').children.length;
    if (n >= 12) return;
    const inp = el('input', 'modal-input');
    inp.placeholder = `Option ${n + 1}`;
    inp.maxLength = 100;
    $('poll-opts').appendChild(inp);
    inp.focus();
  });
  $('poll-create')?.addEventListener('click', async () => {
    const name = $('poll-q').value.trim();
    const options = Array.from($('poll-opts').children).map((i) => i.value.trim()).filter(Boolean);
    if (!name) { toast('Add a poll question'); return; }
    if (options.length < 2) { toast('Add at least two options'); return; }
    try {
      await postJson('/api/poll', {
        jid: state.currentJid,
        name,
        options,
        selectableCount: $('poll-multi').checked ? 0 : 1,
      });
      close();
      callbacks.onAfterSend();
    } catch (err) {
      toast(err.message || 'Could not create poll');
    }
  });
}
