// Modals & Sheets: New Chat (A-Z jump), Forward, Message Info, Status Viewer & Camera Editor

import { api, postJson } from './api.js';
import { $, el, fmtTime, fmtLastSeen, createAvatar, toast } from './dom.js';
import { ICONS, iconHtml } from './icons.js';
import { registerSentLocalMedia, revokePendingMedia } from './messages.js';
import { state, MEDIA_LABELS, isTouchDevice } from './state.js';

let callbacks = {
  onOpenChat: () => {},
  onPlaceCall: () => {},
  onOpenContactInfo: () => {},
  onHistoryBack: () => {},
  onStatusPosted: () => {},
  onStatusViewed: () => {},
  onRenderMessages: () => {},
};
let modalPendingSeq = 0;

export function initModals(cbs) {
  callbacks = { ...callbacks, ...cbs };
  bindNewChat();
  bindForwardModal();
  bindInfoModal();
  bindStatusViewer();
  bindStatusCamera();
  bindStatusComposer();
}

/* ── New Chat Sheet (with A-Z jump bar & direct number) ─────────────────── */
async function loadPeople() {
  try {
    state.people = await api('/api/people');
  } catch (_) {
    state.people = { frequent: [], saved: [] };
  }
}

function bindNewChat() {
  $('new-chat-open')?.addEventListener('click', openNewChat);
  $('new-chat-close')?.addEventListener('click', closeNewChat);
  $('new-chat-dialog')?.addEventListener('click', (ev) => {
    if (ev.target === $('new-chat-dialog')) closeNewChat();
  });
  $('new-chat-input')?.addEventListener('input', renderNewChatList);
}

export async function openNewChat() {
  $('new-chat-input').value = '';
  $('new-chat-dialog').hidden = false;
  renderNewChatList();
  await loadPeople();
  renderNewChatList();
}

export function closeNewChat() {
  $('new-chat-dialog').hidden = true;
}

function personRow(c) {
  const row = el('div', 'nc-row');
  row.appendChild(createAvatar(c.jid, c.name || c.number, 'sm'));
  const col = el('div', 'nc-text');
  col.appendChild(el('div', 'nc-name', c.name || c.number || c.jid.split('@')[0]));
  if (c.number) col.appendChild(el('div', 'nc-sub', '+' + c.number));
  row.appendChild(col);
  row.addEventListener('click', () => {
    closeNewChat();
    callbacks.onOpenChat(c.jid, c.name || c.number, false);
  });
  return row;
}

function renderNewChatList() {
  const body = $('nc-body');
  const idxBox = $('nc-index');
  if (!body) return;
  body.textContent = '';
  idxBox.textContent = '';

  const q = ($('new-chat-input').value || '').trim();
  const ql = q.toLowerCase();
  const digitsOnly = q.replace(/\D/g, '');

  // Direct phone number launch
  if (digitsOnly.length >= 7 && digitsOnly.length <= 15) {
    const jid = `${digitsOnly}@s.whatsapp.net`;
    body.appendChild(el('div', 'nc-label', 'Start chat with number'));
    body.appendChild(personRow({ jid, name: '+' + digitsOnly, number: digitsOnly }));
  }

  // Merge frequent + saved + active DMs
  const byJid = new Map();
  for (const c of state.chats) {
    if (!c.isGroup && !c.jid.endsWith('@newsletter')) {
      byJid.set(c.jid, { jid: c.jid, name: c.name || c.number, number: c.number || c.jid.split('@')[0] });
    }
  }
  for (const c of state.people?.saved || []) {
    if (!byJid.has(c.jid)) byJid.set(c.jid, c);
  }

  const matches = (c) => !ql || (c.name || '').toLowerCase().includes(ql) || (c.number || '').includes(digitsOnly || ql);

  const frequent = (state.people?.frequent || []).filter(matches).slice(0, 6);
  if (frequent.length && !ql) {
    body.appendChild(el('div', 'nc-label', 'Frequently contacted'));
    for (const c of frequent) body.appendChild(personRow(c));
  }

  const allContacts = [...byJid.values()]
    .filter(matches)
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));

  const groups = new Map();
  for (const c of allContacts) {
    const ch = (c.name || '#').trim().charAt(0).toUpperCase();
    const letter = /[A-Z]/.test(ch) ? ch : '#';
    if (!groups.has(letter)) groups.set(letter, []);
    groups.get(letter).push(c);
  }

  for (const [letter, list] of groups) {
    const lbl = el('div', 'nc-label', letter);
    lbl.dataset.letter = letter;
    body.appendChild(lbl);
    for (const c of list) body.appendChild(personRow(c));
  }

  if (!allContacts.length && digitsOnly.length < 7) {
    body.appendChild(el('div', 'list-empty', 'Type a name or international phone number (e.g. 2348012345678).'));
  }

  // A-Z jump strip
  if (!ql && groups.size > 3) {
    for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ#') {
      const btn = el('button', '', ch);
      btn.type = 'button';
      btn.disabled = !groups.has(ch);
      btn.addEventListener('click', () => {
        const target = body.querySelector(`[data-letter="${ch}"]`);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      idxBox.appendChild(btn);
    }
  }
}

/* ── Forward to… Full-Screen Picker (Main WhatsApp Parity) ──────────────── */
const FWD_MAX_TARGETS = 5;
const fwdSelected = new Map(); // jid -> { jid, name, isGroup }
let fwdStripCaption = false;
let fwdSearchOpen = false;
let fwdSending = false;

export function isForwardModalOpen() {
  const m = $('fwd-modal');
  return Boolean(m && !m.hidden);
}

function fwdSetSearchOpen(open) {
  fwdSearchOpen = Boolean(open);
  const titleEl = $('fwd-title');
  const inputEl = $('fwd-search');
  const toggleEl = $('fwd-search-toggle');
  if (titleEl) titleEl.hidden = fwdSearchOpen;
  if (inputEl) {
    inputEl.hidden = !fwdSearchOpen;
    if (!fwdSearchOpen) inputEl.value = '';
  }
  if (toggleEl) toggleEl.hidden = fwdSearchOpen;
  if (fwdSearchOpen) {
    inputEl?.focus();
  } else {
    renderForwardList('');
  }
}

function fwdSyncHeaderAndBar() {
  const titleEl = $('fwd-title');
  const bar = $('fwd-send-bar');
  const namesEl = $('fwd-selected-names');
  const sendBtn = $('fwd-send-btn');
  const count = fwdSelected.size;
  if (titleEl) {
    titleEl.textContent = count > 0 ? `${count} selected` : 'Forward to…';
  }
  if (bar) bar.hidden = count === 0;
  if (namesEl) {
    namesEl.textContent = Array.from(fwdSelected.values()).map((t) => t.name).join(', ');
  }
  if (sendBtn) sendBtn.disabled = fwdSending || count === 0;
}

function renderForwardPreview() {
  const wrap = $('fwd-preview');
  const thumb = $('fwd-preview-thumb');
  const kindEl = $('fwd-preview-kind');
  const textEl = $('fwd-preview-text');
  const clearBtn = $('fwd-caption-clear');
  const msg = state.forwardMsg;
  if (!wrap || !thumb || !kindEl || !textEl) return;
  if (!msg) { wrap.hidden = true; return; }

  const multiCount = Array.isArray(msg.msgIds) ? msg.msgIds.length : (Number(msg.multiCount) || 1);
  const media = msg.media || null;
  const mediaKind = media?.kind || '';
  const srcJid = msg.jid || msg.mediaJid || state.currentJid || 'status@broadcast';
  const rawCaption = String(msg.text || media?.caption || '').trim();
  const hasMedia = Boolean(media && msg.id);
  const showCaption = rawCaption && !(hasMedia && fwdStripCaption);

  thumb.textContent = '';
  thumb.style.background = '';
  thumb.className = 'fwd-preview-thumb';

  if (multiCount > 1) {
    thumb.hidden = true;
    kindEl.innerHTML = `${iconHtml('forward')}<span>${multiCount} messages</span>`;
    textEl.textContent = rawCaption || 'Forwarding selected messages';
    textEl.hidden = false;
    if (clearBtn) clearBtn.hidden = true;
    wrap.hidden = false;
    return;
  }

  let kindIcon = 'forward';
  let kindLabel = 'Message';

  if (hasMedia) {
    const src = `/api/media?jid=${encodeURIComponent(srcJid)}&id=${encodeURIComponent(msg.id)}`;
    thumb.hidden = false;
    if (mediaKind === 'image' || mediaKind === 'sticker') {
      kindIcon = mediaKind === 'sticker' ? 'mediaSticker' : 'mediaPhoto';
      kindLabel = mediaKind === 'sticker' ? 'Sticker' : 'Photo';
      const img = document.createElement('img');
      img.src = src;
      img.alt = kindLabel;
      thumb.appendChild(img);
    } else if (mediaKind === 'video') {
      kindIcon = 'mediaVideo';
      kindLabel = 'Video';
      const v = document.createElement('video');
      v.src = src;
      v.muted = true;
      v.playsInline = true;
      v.preload = 'metadata';
      v.addEventListener('loadedmetadata', () => {
        try { if (v.currentTime === 0) v.currentTime = 0.001; } catch (_) {}
      }, { once: true });
      const badge = el('span', 'fwd-thumb-badge');
      badge.innerHTML = iconHtml('play');
      thumb.append(v, badge);
    } else if (mediaKind === 'audio' || mediaKind === 'voice') {
      kindIcon = media?.ptt ? 'mediaVoice' : 'mediaAudio';
      kindLabel = media?.ptt ? 'Voice message' : 'Audio';
      thumb.classList.add('fwd-preview-thumb-icon');
      thumb.innerHTML = iconHtml(kindIcon);
    } else if (mediaKind === 'document') {
      kindIcon = 'mediaDoc';
      kindLabel = media?.fileName || 'Document';
      thumb.classList.add('fwd-preview-thumb-icon');
      thumb.innerHTML = iconHtml('mediaDoc');
    } else {
      thumb.hidden = true;
    }
  } else if (msg.fromStatus && msg.bgColor) {
    kindIcon = 'mediaStatus';
    kindLabel = 'Status';
    thumb.hidden = false;
    thumb.classList.add('fwd-preview-thumb-text');
    thumb.style.background = msg.bgColor;
    if (msg.textColor) thumb.style.color = msg.textColor;
    thumb.textContent = rawCaption.slice(0, 28);
  } else {
    thumb.hidden = true;
    kindLabel = msg.fromStatus ? 'Status' : 'Message';
  }

  kindEl.innerHTML = `${iconHtml(kindIcon)}<span></span>`;
  const kindSpan = kindEl.querySelector('span');
  if (kindSpan) kindSpan.textContent = kindLabel;

  if (showCaption) {
    textEl.textContent = rawCaption;
    textEl.hidden = false;
  } else if (hasMedia && rawCaption && fwdStripCaption) {
    textEl.textContent = 'Caption removed';
    textEl.hidden = false;
  } else {
    textEl.textContent = '';
    textEl.hidden = true;
  }

  if (clearBtn) {
    const canToggleCap = Boolean(hasMedia && rawCaption && (mediaKind === 'image' || mediaKind === 'video' || mediaKind === 'document'));
    clearBtn.hidden = !canToggleCap;
    clearBtn.title = fwdStripCaption ? 'Restore caption' : 'Remove caption';
    clearBtn.setAttribute('aria-label', clearBtn.title);
  }
  wrap.hidden = false;
}

export function closeForwardModal(fromPopState = false, { skipOnClose = false, skipHistoryBack = false } = {}) {
  const modal = $('fwd-modal');
  const wasOpen = Boolean(modal && !modal.hidden);
  const msg = state.forwardMsg;
  if (modal) modal.hidden = true;
  state.forwardMsg = null;
  fwdSelected.clear();
  fwdStripCaption = false;
  fwdSending = false;
  fwdSetSearchOpen(false);
  fwdSyncHeaderAndBar();
  if (wasOpen && !fromPopState && !skipHistoryBack && isTouchDevice() && history.state?.forward) {
    callbacks.onHistoryBack?.();
  }
  if (!skipOnClose) msg?.onClose?.();
}

export function openForwardModal(m) {
  if (!m) return;
  state.forwardMsg = m;
  fwdSelected.clear();
  fwdStripCaption = false;
  fwdSending = false;
  fwdSetSearchOpen(false);
  renderForwardPreview();
  renderForwardList('');
  fwdSyncHeaderAndBar();
  $('fwd-modal').hidden = false;
  if (isTouchDevice() && !history.state?.forward) {
    try { history.pushState({ forward: true }, ''); } catch (_) {}
  }
  // Lazily warm frequently-contacted list + phonebook contacts for Main WhatsApp sectioning
  if (!state.people) {
    loadPeople().then(() => {
      if (isForwardModalOpen()) renderForwardList($('fwd-search')?.value || '');
    }).catch(() => {});
  }
}

function bindForwardModal() {
  $('fwd-cancel')?.addEventListener('click', () => {
    if (fwdSearchOpen) {
      fwdSetSearchOpen(false);
      return;
    }
    closeForwardModal(false);
  });
  $('fwd-search-toggle')?.addEventListener('click', () => fwdSetSearchOpen(true));
  $('fwd-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('fwd-modal')) closeForwardModal(false);
  });
  $('fwd-search')?.addEventListener('input', (ev) => renderForwardList(ev.target.value));
  $('fwd-caption-clear')?.addEventListener('click', () => {
    fwdStripCaption = !fwdStripCaption;
    renderForwardPreview();
  });
  $('fwd-send-btn')?.addEventListener('click', () => executeForward());
}

function makeForwardRow(c) {
  const row = el('button', 'fwd-row' + (fwdSelected.has(c.jid) ? ' selected' : ''));
  row.type = 'button';
  row.dataset.jid = c.jid;
  const displayName = c.name || c.number || String(c.jid).split('@')[0];
  row.appendChild(createAvatar(c.jid, displayName, 'md'));

  const info = el('div', 'fwd-row-info');
  info.appendChild(el('div', 'fwd-row-name', displayName));
  if (c.subtitle) {
    info.appendChild(el('div', 'fwd-row-sub', c.subtitle));
  }
  row.appendChild(info);

  const check = el('span', 'fwd-check' + (fwdSelected.has(c.jid) ? ' checked' : ''));
  check.setAttribute('aria-hidden', 'true');
  if (fwdSelected.has(c.jid)) check.innerHTML = iconHtml('check');
  row.appendChild(check);

  row.addEventListener('click', () => {
    if (fwdSending) return;
    if (fwdSelected.has(c.jid)) {
      fwdSelected.delete(c.jid);
      row.classList.remove('selected');
      check.classList.remove('checked');
      check.textContent = '';
    } else {
      if (fwdSelected.size >= FWD_MAX_TARGETS) {
        toast(`You can forward to up to ${FWD_MAX_TARGETS} chats`);
        return;
      }
      fwdSelected.set(c.jid, { jid: c.jid, name: displayName, isGroup: Boolean(c.isGroup || String(c.jid).endsWith('@g.us')) });
      row.classList.add('selected');
      check.classList.add('checked');
      check.innerHTML = iconHtml('check');
    }
    fwdSyncHeaderAndBar();
  });
  return row;
}

function renderForwardList(q) {
  const box = $('fwd-list');
  if (!box) return;
  box.textContent = '';
  const ql = String(q || '').trim().toLowerCase();

  const chatByJid = new Map();
  const eligibleChats = (state.chats || []).filter((c) => {
    if (!c?.jid) return false;
    if (c.isChannel || String(c.jid).endsWith('@newsletter')) return false;
    return true;
  });
  for (const c of eligibleChats) chatByJid.set(c.jid, c);

  const toEntry = (c, subtitleOverride = '') => {
    const isSelf = Boolean(c.isSelf);
    const isGroup = Boolean(c.isGroup || String(c.jid).endsWith('@g.us'));
    let subtitle = subtitleOverride;
    if (!subtitle) {
      if (isSelf) subtitle = `${c.pushName || c.name || 'You'} (You)`;
      else if (isGroup) subtitle = c.participantsPreview || 'Group';
    }
    return {
      jid: c.jid,
      name: isSelf ? 'Personal notes' : (c.name || c.number || String(c.jid).split('@')[0]),
      number: c.number || '',
      isGroup,
      subtitle,
    };
  };

  const matches = (entry) => !ql
    || entry.name.toLowerCase().includes(ql)
    || entry.number.toLowerCase().includes(ql)
    || (entry.subtitle && entry.subtitle.toLowerCase().includes(ql));

  const seen = new Set();
  const frequentList = [];
  const recentList = [];
  const otherContacts = [];

  // 1. Frequently contacted: Self-chat first (if exists), then top outgoing-frequency contacts
  const selfChat = eligibleChats.find((c) => c.isSelf);
  if (selfChat) {
    const entry = toEntry(selfChat);
    if (matches(entry)) {
      frequentList.push(entry);
      seen.add(selfChat.jid);
    }
  }
  const freqSource = Array.isArray(state.people?.frequent) && state.people.frequent.length
    ? state.people.frequent
    : eligibleChats.slice(0, 6);
  for (const item of freqSource) {
    if (frequentList.length >= 5) break;
    const jid = item?.jid;
    if (!jid || seen.has(jid) || String(jid).endsWith('@newsletter')) continue;
    const chatObj = chatByJid.get(jid);
    const entry = chatObj
      ? toEntry(chatObj)
      : { jid, name: item.name || String(jid).split('@')[0], number: item.number || '', isGroup: String(jid).endsWith('@g.us'), subtitle: '' };
    if (matches(entry)) {
      frequentList.push(entry);
      seen.add(jid);
    }
  }

  // 2. Recent chats (all remaining eligible chats in recency order)
  for (const c of eligibleChats) {
    if (seen.has(c.jid)) continue;
    const entry = toEntry(c);
    if (matches(entry)) {
      recentList.push(entry);
      seen.add(c.jid);
    }
  }

  // 3. Other contacts from saved phonebook (shown when searching or below recent chats)
  for (const p of (state.people?.contacts || [])) {
    if (!p?.jid || seen.has(p.jid) || String(p.jid).endsWith('@newsletter')) continue;
    const entry = {
      jid: p.jid,
      name: p.name || p.number || String(p.jid).split('@')[0],
      number: p.number || '',
      isGroup: false,
      subtitle: p.number || '',
    };
    if (matches(entry)) {
      otherContacts.push(entry);
      seen.add(p.jid);
    }
  }

  if (!frequentList.length && !recentList.length && !otherContacts.length) {
    box.appendChild(el('div', 'list-empty', ql ? 'No matching chats or contacts' : 'No chats found'));
    return;
  }

  if (frequentList.length) {
    box.appendChild(el('div', 'fwd-section-title', 'Frequently contacted'));
    for (const c of frequentList) box.appendChild(makeForwardRow(c));
  }
  if (recentList.length) {
    box.appendChild(el('div', 'fwd-section-title', 'Recent chats'));
    for (const c of recentList) box.appendChild(makeForwardRow(c));
  }
  if (ql && otherContacts.length) {
    box.appendChild(el('div', 'fwd-section-title', 'Other contacts'));
    for (const c of otherContacts.slice(0, 40)) box.appendChild(makeForwardRow(c));
  }
}

async function executeForward() {
  const msg = state.forwardMsg;
  if (!msg || fwdSending || !fwdSelected.size) return;
  const targets = Array.from(fwdSelected.values());
  const msgIds = Array.isArray(msg.msgIds) && msg.msgIds.length ? msg.msgIds : [msg.id];
  const srcJid = msg.jid || msg.mediaJid || state.currentJid;
  const stripCaption = Boolean(fwdStripCaption);
  const fromStatus = Boolean(msg.fromStatus);

  fwdSending = true;
  fwdSyncHeaderAndBar();
  try {
    let okCount = 0;
    let lastErr = null;
    for (const target of targets) {
      try {
        await postJson('/api/forward', { jid: srcJid, msgIds, toJid: target.jid, stripCaption });
        okCount++;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!okCount) {
      toast(lastErr?.message || 'Forward failed');
      fwdSending = false;
      fwdSyncHeaderAndBar();
      return;
    }

    const primary = targets[0];
    if (fromStatus && primary) {
      // Suspend Status Viewer into return stack BEFORE closing forward modal & opening target chat
      // so pressing Back from the forwarded chat returns straight back to this Status!
      svRemovePause('forward');
      svSuspendForReturn('chat', primary.jid);
      closeForwardModal(false, { skipOnClose: true, skipHistoryBack: true });
      callbacks.onOpenChat?.(primary.jid, primary.name, primary.isGroup);
      toast(targets.length === 1 ? `Forwarded to ${primary.name}` : `Forwarded to ${okCount} chats`);
      return;
    }

    const willSwitchChat = Boolean(targets.length === 1 && primary && primary.jid !== state.currentJid);
    closeForwardModal(false, { skipHistoryBack: willSwitchChat });
    toast(targets.length === 1 ? `Forwarded to ${primary.name}` : `Forwarded to ${okCount} chats`);
    if (willSwitchChat) {
      callbacks.onOpenChat?.(primary.jid, primary.name, primary.isGroup);
    }
  } catch (err) {
    toast(err?.message || 'Forward failed');
    fwdSending = false;
    fwdSyncHeaderAndBar();
  }
}

/* ── Message Info Modal ─────────────────────────────────────────────────── */
export function openInfoModal(m) {
  const body = $('info-body');
  body.textContent = '';
  const statusLabels = { 0: 'Failed', 1: 'Pending', 2: 'Sent', 3: 'Delivered', 4: 'Read', 5: 'Played' };
  const rows = [
    ['Sender', m.fromMe ? 'You' : (m.pushName || m.sender || 'Contact')],
    ['Time', m.ts ? new Date(m.ts).toLocaleString() : 'Unknown'],
    ['Type', m.media ? (MEDIA_LABELS[m.media.kind] || m.media.kind) : (m.poll ? 'Poll' : 'Text')],
  ];
  if (m.fromMe && m.status != null) rows.push(['Status', statusLabels[m.status] || String(m.status)]);
  if (m.edited) rows.push(['Edited', 'Yes']);
  if (m.id) rows.push(['Message ID', m.id]);

  for (const [k, v] of rows) {
    const r = el('div', 'info-row');
    r.append(el('span', 'info-k', k), el('span', 'info-v', v));
    body.appendChild(r);
  }
  $('info-modal').hidden = false;
}

function bindInfoModal() {
  const close = () => { $('info-modal').hidden = true; };
  $('info-close')?.addEventListener('click', close);
  $('info-modal')?.addEventListener('click', (ev) => { if (ev.target === $('info-modal')) close(); });
}

/* ── Status Story Viewer ────────────────────────────────────────────────── */
let svItems = [];
let svIdx = 0;
let svRaf = 0;
let svLastTick = 0;
let svElapsedMs = 0;
let svDurationMs = 6000;
let svActiveFill = null;
let svMedia = null;
let svSender = null;
let svQueue = [];
let svQueueIdx = -1;
let svLoadGen = 0;
let svSwipeExitTimer = 0;
let svActiveCard = null;
let svPeekCard = null;
let svPeekDir = 0;
let svPeekSender = '';
const svStatusCache = new Map(); // sender -> { r, ts }
const svPreloadMedia = new Map(); // src -> HTMLImageElement | HTMLVideoElement
const SV_CACHE_TTL_MS = 60000;
const SV_PRELOAD_MAX = 6;
let svDidView = false;
let svHidden = false;
let svCanHide = false;
let svNotifyEnabled = false;
let svCanNotify = false;
let svPosterName = '';
let svPosterPhone = '';
let svPosterUsername = '';
let svPosterSubscribers = 0;
let svIsChannel = false;
let svIsOwn = false;
let svMenuOpen = false;
let svProfileOpen = false;
let svReturnContext = null; // { kind: 'chat' | 'info', targetJid, snapshot }
const svPausedReasons = new Set();

function svSuspendForReturn(kind, targetJid) {
  if (!svItems.length || !svSender) return;
  svReturnContext = {
    kind,
    targetJid: String(targetJid || ''),
    snapshot: {
      items: svItems.slice(),
      idx: svIdx,
      sender: svSender,
      queue: svQueue.slice(),
      queueIdx: svQueueIdx,
      posterName: svPosterName,
      posterPhone: svPosterPhone,
      posterUsername: svPosterUsername,
      posterSubscribers: svPosterSubscribers,
      hidden: svHidden,
      notifyEnabled: svNotifyEnabled,
      isOwn: svIsOwn,
      isChannel: svIsChannel,
      canHide: svCanHide,
      canNotify: svCanNotify,
      didView: svDidView,
    },
  };
  svStopClock();
  svPausedReasons.clear();
  if (svMedia) {
    try { svMedia.pause(); } catch (_) {}
    svMedia = null;
  }
  svResetCubeCards();
  svSetMenuOpen(false);
  closeStatusProfileSheet(true, { skipHistoryBack: true });
  svSetTrayOpen(false);
  const viewer = $('status-viewer');
  if (viewer) {
    viewer.classList.remove('holding', 'seeking', 'swiping');
    viewer.hidden = true;
  }
}

export function restoreStatusViewerIfPending(kind) {
  if (!svReturnContext || (kind && svReturnContext.kind !== kind)) return false;
  const snap = svReturnContext.snapshot;
  svReturnContext = null;
  if (!snap || !snap.items?.length) return false;
  svEnsureCarouselDom();
  svLoadGen += 1;
  svItems = snap.items;
  svIdx = Math.min(Math.max(0, snap.idx), svItems.length - 1);
  svSender = snap.sender;
  svQueue = snap.queue;
  svQueueIdx = snap.queueIdx;
  svPosterName = snap.posterName;
  svPosterPhone = snap.posterPhone || '';
  svPosterUsername = snap.posterUsername || '';
  svPosterSubscribers = snap.posterSubscribers || 0;
  svHidden = snap.hidden;
  svNotifyEnabled = snap.notifyEnabled;
  svIsOwn = snap.isOwn;
  svIsChannel = snap.isChannel;
  svCanHide = snap.canHide;
  svCanNotify = snap.canNotify;
  svDidView = snap.didView;
  svPausedReasons.clear();
  svApplyPosterHeader(svSender, svPosterName);
  svSyncMenu(svItems[svIdx]);
  svResetCubeCards();
  const viewer = $('status-viewer');
  if (viewer) viewer.hidden = false;
  showStatusSlide();
  return true;
}

export function clearStatusReturnContext(exceptJid = '') {
  if (!svReturnContext) return;
  if (exceptJid && svReturnContext.targetJid === String(exceptJid)) return;
  svReturnContext = null;
}

function svAvatarFallbackDataUri(name) {
  const letters = String(name || '?').trim().replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="32" fill="#111111"/><text x="32" y="39" text-anchor="middle" fill="#f8fafc" font-family="system-ui,sans-serif" font-size="24" font-weight="600">${letters}</text></svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function svFormatSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function svCurrentPct() {
  if (svMedia && Number.isFinite(svMedia.duration) && svMedia.duration > 0) {
    return Math.min(1, Math.max(0, svMedia.currentTime / svMedia.duration));
  }
  return svDurationMs > 0 ? Math.min(1, Math.max(0, svElapsedMs / svDurationMs)) : 0;
}

function svPaintProgress(pct) {
  if (svActiveFill) {
    svActiveFill.style.width = `${(Math.min(1, Math.max(0, pct)) * 100).toFixed(2)}%`;
  }
}

function svShowSeekHud(text) {
  const hud = $('sv-seek-hud');
  if (!hud) return;
  if (!text) {
    hud.hidden = true;
    hud.textContent = '';
  } else {
    hud.textContent = text;
    hud.hidden = false;
  }
}

function svSeekToPct(pct) {
  const clamped = Math.min(0.998, Math.max(0, Number(pct) || 0));
  if (svMedia && Number.isFinite(svMedia.duration) && svMedia.duration > 0) {
    const targetSec = clamped * svMedia.duration;
    try { svMedia.currentTime = targetSec; } catch (_) {}
    svElapsedMs = targetSec * 1000;
    svDurationMs = svMedia.duration * 1000;
    svPaintProgress(clamped);
  } else {
    svElapsedMs = clamped * svDurationMs;
    svPaintProgress(clamped);
  }
}

function svSyncMediaPlayback() {
  const paused = svPausedReasons.size > 0;
  if (svMedia) {
    if (paused) {
      try { svMedia.pause(); } catch (_) {}
    } else if (svMedia.paused && !svMedia.ended) {
      const p = svMedia.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  }
  if (!paused) svLastTick = performance.now();
}

function svAddPause(reason) {
  svPausedReasons.add(reason);
  svSyncMediaPlayback();
}

function svRemovePause(reason) {
  svPausedReasons.delete(reason);
  svSyncMediaPlayback();
}

function svStopClock() {
  if (svRaf) {
    cancelAnimationFrame(svRaf);
    svRaf = 0;
  }
}

function svTick(now) {
  const viewer = $('status-viewer');
  if (!viewer || viewer.hidden) { svRaf = 0; return; }
  const dt = svLastTick ? Math.max(0, Math.min(now - svLastTick, 250)) : 0;
  svLastTick = now;

  if (svPausedReasons.size === 0) {
    if (svMedia && Number.isFinite(svMedia.duration) && svMedia.duration > 0) {
      svDurationMs = svMedia.duration * 1000;
      svElapsedMs = svMedia.currentTime * 1000;
      svPaintProgress(svMedia.currentTime / svMedia.duration);
      if (svMedia.ended) {
        svRaf = 0;
        stepStatus(1);
        return;
      }
    } else {
      svElapsedMs += dt;
      svPaintProgress(svElapsedMs / svDurationMs);
      if (svElapsedMs >= svDurationMs) {
        svRaf = 0;
        stepStatus(1);
        return;
      }
    }
  }
  svRaf = requestAnimationFrame(svTick);
}

function svStartClock() {
  svStopClock();
  svLastTick = performance.now();
  svRaf = requestAnimationFrame(svTick);
}

function svSpawnBurst(emoji) {
  const box = $('sv-burst');
  if (!box || !emoji) return;
  const node = el('span', 'sv-burst-emoji', emoji);
  box.appendChild(node);
  setTimeout(() => node.remove(), 950);
}

function svSetTrayOpen(open) {
  const tray = $('sv-react-tray');
  const toggle = $('sv-react-toggle');
  if (!tray) return;
  tray.hidden = !open;
  toggle?.classList.toggle('active', open);
  if (open) svAddPause('tray');
  else svRemovePause('tray');
}

function svSyncReplyInputUi() {
  const input = $('sv-reply-input');
  const quick = $('sv-quick-inline');
  const reactToggle = $('sv-react-toggle');
  const send = $('sv-reply-send');
  const item = svItems[svIdx];
  const hasText = Boolean(input && input.value.trim());
  if (send) send.hidden = !hasText;
  if (quick) quick.hidden = hasText;
  if (reactToggle) reactToggle.hidden = item?.canReact === false;
}

function svRenderFooter(item) {
  const bar = $('sv-bar');
  const tray = $('sv-react-tray');
  const footer = $('sv-footer');
  const cap = $('sv-caption');
  const pill = $('sv-reply-pill');
  const input = $('sv-reply-input');
  const likeBtn = $('sv-like-btn');
  const reshareBtn = $('sv-reshare-btn');
  svSetTrayOpen(false);
  if (input) input.value = '';

  if (!item || item.fromMe) {
    if (bar) { bar.hidden = true; bar.classList.remove('channel-only'); }
    if (tray) tray.hidden = true;
    if (footer) footer.hidden = !cap?.textContent;
    return;
  }

  const isChStatus = Boolean(item.isChannelStatus);
  if (footer) footer.hidden = false;
  if (bar) {
    bar.hidden = false;
    bar.classList.toggle('channel-only', isChStatus);
  }
  if (pill) pill.hidden = isChStatus;
  if (likeBtn) {
    likeBtn.hidden = item.canReact === false;
    likeBtn.classList.toggle('liked', Boolean(item.liked));
    likeBtn.innerHTML = item.liked ? ICONS.heartFilled : ICONS.heart;
    likeBtn.title = item.liked ? 'Unlike status' : 'Like status';
    likeBtn.setAttribute('aria-pressed', item.liked ? 'true' : 'false');
  }
  if (reshareBtn) {
    const canReshare = Boolean(item.canReshare);
    reshareBtn.hidden = !canReshare;
    reshareBtn.disabled = false;
    reshareBtn.classList.toggle('reshared', Boolean(item._reshared));
    const tip = item.reshareReason === 'mentioned'
      ? 'You were mentioned · Reshare to your status'
      : 'Reshare to your status';
    reshareBtn.title = tip;
    reshareBtn.setAttribute('aria-label', tip);
  }
  document.querySelectorAll('#sv-react-tray .sv-rx-btn').forEach((btn) => {
    btn.classList.toggle('picked', Boolean(item.myReaction && btn.dataset.emoji === item.myReaction));
  });
  svSyncReplyInputUi();
}

async function svSendReply(overrideText = '') {
  const item = svItems[svIdx];
  const input = $('sv-reply-input');
  const sendBtn = $('sv-reply-send');
  if (!item || !svSender) return;
  const isQuick = typeof overrideText === 'string' && overrideText.trim().length > 0;
  const text = isQuick ? overrideText.trim() : (input?.value || '').trim();
  if (!text) return;
  if (isQuick) svSpawnBurst(text);
  if (sendBtn) sendBtn.disabled = true;
  svAddPause('reply');
  try {
    await postJson('/api/updates/reply', {
      sender: svSender,
      id: item.id,
      text,
    });
    if (!isQuick && input) {
      input.value = '';
      input.blur();
    }
    svSyncReplyInputUi();
    svSetTrayOpen(false);
  } catch (err) {
    toast(err?.message || 'Failed to send reply');
  } finally {
    if (sendBtn) sendBtn.disabled = false;
    svRemovePause('reply');
  }
}

async function svSendReaction(emoji) {
  const item = svItems[svIdx];
  if (!item || !svSender || !emoji || item.canReact === false) return;
  svSpawnBurst(emoji);
  svSetTrayOpen(false);
  const prevReaction = item.myReaction || '';
  item.myReaction = emoji;
  document.querySelectorAll('#sv-react-tray .sv-rx-btn').forEach((btn) => {
    btn.classList.toggle('picked', btn.dataset.emoji === emoji);
  });
  try {
    const r = await postJson('/api/updates/react', {
      sender: svSender,
      id: item.id,
      emoji,
    });
    if (typeof r?.liked === 'boolean') {
      item.liked = r.liked;
      const likeBtn = $('sv-like-btn');
      if (likeBtn) {
        likeBtn.classList.toggle('liked', item.liked);
        likeBtn.innerHTML = item.liked ? ICONS.heartFilled : ICONS.heart;
      }
    }
  } catch (err) {
    item.myReaction = prevReaction;
    toast(err?.message || 'Failed to send reaction');
  }
}

async function svToggleLike() {
  const item = svItems[svIdx];
  const likeBtn = $('sv-like-btn');
  if (!item || !svSender || !likeBtn || item.canReact === false) return;
  const prevLiked = Boolean(item.liked);
  const nextLiked = !prevLiked;
  item.liked = nextLiked;
  likeBtn.classList.toggle('liked', nextLiked);
  likeBtn.innerHTML = nextLiked ? ICONS.heartFilled : ICONS.heart;
  likeBtn.setAttribute('aria-pressed', nextLiked ? 'true' : 'false');
  likeBtn.classList.remove('pop');
  void likeBtn.offsetWidth;
  likeBtn.classList.add('pop');
  if (nextLiked) svSpawnBurst('💚');
  try {
    await postJson('/api/updates/react', {
      sender: svSender,
      id: item.id,
      like: nextLiked,
    });
  } catch (err) {
    item.liked = prevLiked;
    likeBtn.classList.toggle('liked', prevLiked);
    likeBtn.innerHTML = prevLiked ? ICONS.heartFilled : ICONS.heart;
    likeBtn.setAttribute('aria-pressed', prevLiked ? 'true' : 'false');
    toast(err?.message || 'Failed to update like');
  }
}

async function svReshareStatus() {
  const item = svItems[svIdx];
  const btn = $('sv-reshare-btn');
  if (!item || !svSender || !btn || !item.canReshare || btn.disabled) return;
  btn.disabled = true;
  svAddPause('reshare');
  try {
    await postJson('/api/updates/reshare', {
      sender: svSender,
      id: item.id,
    });
    item._reshared = true;
    btn.classList.add('reshared');
    svStatusCache.clear();
    callbacks.onStatusPosted?.();
  } catch (err) {
    toast(err?.message || 'Could not reshare status');
  } finally {
    btn.disabled = false;
    svRemovePause('reshare');
  }
}

function svSetMenuOpen(open) {
  const menu = $('sv-menu');
  const backdrop = $('sv-menu-backdrop');
  const btn = $('sv-menu-btn');
  svMenuOpen = Boolean(open && menu);
  if (menu) menu.hidden = !svMenuOpen;
  if (backdrop) backdrop.hidden = !svMenuOpen;
  if (btn) btn.setAttribute('aria-expanded', svMenuOpen ? 'true' : 'false');
  if (svMenuOpen) {
    svSetTrayOpen(false);
    svAddPause('menu');
  } else {
    svRemovePause('menu');
  }
}

function svFormatPhoneFromJid(jid) {
  const s = String(jid || '');
  if (!s.endsWith('@s.whatsapp.net')) return '';
  const d = s.split('@')[0].replace(/\D+/g, '');
  if (!d) return '';
  if (d.length === 13 && d.startsWith('234')) {
    return `+234 ${d.slice(3, 6)} ${d.slice(6, 9)} ${d.slice(9)}`;
  }
  if (d.length === 11 && d.startsWith('1')) {
    return `+1 ${d.slice(1, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
  }
  if (d.length >= 10 && d.length <= 15) {
    const ccLen = d.length >= 12 ? 3 : (d.length === 11 ? 2 : 1);
    const cc = d.slice(0, ccLen);
    const rest = d.slice(ccLen);
    const chunks = rest.length >= 9
      ? [rest.slice(0, 3), rest.slice(3, 6), rest.slice(6)]
      : [rest.slice(0, 3), rest.slice(3)];
    return `+${cc} ${chunks.filter(Boolean).join(' ')}`;
  }
  return `+${d}`;
}

function svFormatSubscribers(count) {
  const n = Number(count) || 0;
  if (n <= 0) return 'Channel';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M followers`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K followers`;
  return `${n} ${n === 1 ? 'follower' : 'followers'}`;
}

export function isStatusProfileOpen() {
  return svProfileOpen && !$('sv-profile-sheet')?.hidden;
}

function openStatusProfileSheet() {
  if (!svSender || svIsOwn) return;
  const sheet = $('sv-profile-sheet');
  const backdrop = $('sv-profile-backdrop');
  if (!sheet || !backdrop) return;
  svSetMenuOpen(false);
  svSetTrayOpen(false);

  const displayName = svPosterName || String(svSender).split('@')[0];
  const av = $('svp-avatar');
  if (av) {
    const fallback = svAvatarFallbackDataUri(displayName);
    av.onerror = () => { av.onerror = null; av.src = fallback; };
    av.src = `/api/avatar?jid=${encodeURIComponent(svSender)}`;
    av.alt = displayName;
  }
  const ring = $('svp-avatar-ring');
  if (ring) {
    ring.classList.toggle('viewed', Boolean(svHidden));
    ring.classList.toggle('no-ring', false);
  }
  const nameEl = $('svp-name');
  if (nameEl) nameEl.textContent = displayName;

  const subEl = $('svp-sub');
  const phone = svPosterPhone || svFormatPhoneFromJid(svSender);
  const subText = svIsChannel
    ? svFormatSubscribers(svPosterSubscribers)
    : (phone || svPosterUsername || '');
  if (subEl) {
    subEl.textContent = subText;
    subEl.hidden = !subText || subText === displayName;
  }

  const msgLabel = $('svp-act-msg-label');
  if (msgLabel) msgLabel.textContent = svIsChannel ? 'Open' : 'Message';
  const voiceBtn = $('svp-act-voice');
  if (voiceBtn) voiceBtn.hidden = svIsChannel;
  const videoBtn = $('svp-act-video');
  if (videoBtn) videoBtn.hidden = svIsChannel;
  const infoLabel = $('svp-row-info-label');
  if (infoLabel) infoLabel.textContent = svIsChannel ? 'Channel info' : 'Info';
  const secRow = $('svp-row-security');
  if (secRow) secRow.hidden = svIsChannel;

  sheet.style.transform = '';
  sheet.classList.remove('dragging', 'spring');
  backdrop.hidden = false;
  sheet.hidden = false;
  svProfileOpen = true;
  svAddPause('profile');
  if (isTouchDevice() && history.state?.svProfile !== svSender) {
    try { history.pushState({ svProfile: svSender }, ''); } catch (_) {}
  }
}

export function closeStatusProfileSheet(fromPopState = false, { skipHistoryBack = false } = {}) {
  const sheet = $('sv-profile-sheet');
  const backdrop = $('sv-profile-backdrop');
  const wasOpen = svProfileOpen || (sheet && !sheet.hidden);
  svProfileOpen = false;
  if (sheet) {
    sheet.hidden = true;
    sheet.style.transform = '';
    sheet.classList.remove('dragging', 'spring');
  }
  if (backdrop) backdrop.hidden = true;
  svRemovePause('profile');
  if (wasOpen && !fromPopState && !skipHistoryBack && isTouchDevice() && history.state?.svProfile) {
    callbacks.onHistoryBack?.();
  }
}

function svSyncMenu(item = svItems[svIdx]) {
  const hasItem = Boolean(item && item.id);
  const hasSender = Boolean(svSender);
  const fwdBtn = $('sv-menu-forward');
  const dlBtn = $('sv-menu-download');
  const msgBtn = $('sv-menu-message');
  const vCallBtn = $('sv-menu-voice-call');
  const vidCallBtn = $('sv-menu-video-call');
  const viewBtn = $('sv-menu-view-contact');
  const notifyBtn = $('sv-menu-notify');
  const hideBtn = $('sv-hide-btn');
  const addBtn = $('sv-add-btn');
  const delBtn = $('sv-delete-btn');

  if (fwdBtn) fwdBtn.hidden = !hasItem;
  if (dlBtn) dlBtn.hidden = !(hasItem && item.media);
  if (msgBtn) {
    msgBtn.hidden = svIsOwn || !hasSender;
    msgBtn.textContent = svIsChannel ? 'Open channel' : 'Message';
  }
  if (vCallBtn) vCallBtn.hidden = svIsOwn || svIsChannel || !hasSender;
  if (vidCallBtn) vidCallBtn.hidden = svIsOwn || svIsChannel || !hasSender;
  if (viewBtn) {
    viewBtn.hidden = svIsOwn || !hasSender;
    viewBtn.textContent = svIsChannel ? 'Channel info' : 'View contact';
  }
  if (notifyBtn) {
    notifyBtn.hidden = !svCanNotify;
    notifyBtn.textContent = svNotifyEnabled ? 'Mute notifications' : 'Get notifications';
  }
  if (hideBtn) {
    hideBtn.hidden = !svCanHide;
    const label = svHidden ? 'Unhide' : 'Hide';
    hideBtn.textContent = label;
    hideBtn.title = svHidden ? 'Unhide status updates' : 'Hide status updates';
    hideBtn.setAttribute('aria-label', hideBtn.title);
  }
  if (addBtn) addBtn.hidden = !(hasItem && (item.canDelete || item.fromMe));
  if (delBtn) delBtn.hidden = !Boolean(item?.canDelete);
}

function svSyncHideButton() {
  svSyncMenu();
}

async function svToggleNotifyStatus() {
  const btn = $('sv-menu-notify');
  if (!svSender || !svCanNotify || !btn || btn.disabled) return;
  const nextEnabled = !svNotifyEnabled;
  btn.disabled = true;
  svSetMenuOpen(false);
  try {
    await postJson('/api/updates/notify', { sender: svSender, enabled: nextEnabled });
    svNotifyEnabled = nextEnabled;
    svStatusCache.delete(svSender);
    svSyncMenu();
    const who = svPosterName || String(svSender).split('@')[0];
    toast(nextEnabled ? `Notifications on for ${who}` : `Notifications off for ${who}`);
  } catch (err) {
    toast(err?.message || 'Could not update status notifications');
  } finally {
    btn.disabled = false;
  }
}

function svDownloadCurrentStatus() {
  const item = svItems[svIdx];
  svSetMenuOpen(false);
  if (!item?.media || !item?.id) {
    toast('No downloadable media on this status');
    return;
  }
  const mediaJid = item.mediaJid || (item.isChannelStatus ? 'channel_status@broadcast' : 'status@broadcast');
  const whoSlug = String(svPosterName || svSender || 'status')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'status';
  const shortId = String(item.id).replace(/[^a-zA-Z0-9_-]+/g, '').slice(-10) || Date.now();
  const baseName = `${whoSlug}_${shortId}`;
  const url = `/api/media?jid=${encodeURIComponent(mediaJid)}&id=${encodeURIComponent(item.id)}&download=1&name=${encodeURIComponent(baseName)}`;
  const a = document.createElement('a');
  a.href = url;
  a.download = baseName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast('Saving status…');
}

function svForwardCurrentStatus() {
  const item = svItems[svIdx];
  svSetMenuOpen(false);
  if (!item?.id) return;
  svAddPause('forward');
  const srcJid = item.mediaJid || (item.isChannelStatus ? 'channel_status@broadcast' : 'status@broadcast');
  openForwardModal({
    id: item.id,
    jid: srcJid,
    media: item.media || null,
    text: item.text || '',
    bgColor: item.bgColor || '',
    textColor: item.textColor || '',
    fromStatus: true,
    onClose: () => svRemovePause('forward'),
  });
}

async function svToggleHideStatus() {
  const btn = $('sv-hide-btn');
  if (!svSender || !svCanHide || !btn || btn.disabled) return;
  const nextMuted = !svHidden;
  btn.disabled = true;
  svSetMenuOpen(false);
  svAddPause('hide');
  try {
    await postJson('/api/updates/mute', { sender: svSender, muted: nextMuted });
    svHidden = nextMuted;
    svSyncHideButton();
    if (nextMuted) {
      svStatusCache.delete(svSender);
      svDidView = true;
      if (svQueueIdx >= 0 && svQueueIdx < svQueue.length) {
        svQueue.splice(svQueueIdx, 1);
      }
      if (svQueue.length > 0 && svQueueIdx < svQueue.length) {
        svQueueIdx -= 1;
        svRemovePause('hide');
        await svSwitchContact(1, { startAtEnd: false });
      } else {
        closeStatusViewer();
      }
    } else {
      svStatusCache.delete(svSender);
      callbacks.onStatusViewed?.();
    }
  } catch (err) {
    toast(err.message || (nextMuted ? 'Could not hide status updates' : 'Could not unhide status updates'));
  } finally {
    btn.disabled = false;
    svRemovePause('hide');
  }
}

function svEnsureCarouselDom() {
  const viewer = $('status-viewer');
  if (!viewer) return null;
  if (svActiveCard && svPeekCard && svActiveCard.parentNode === viewer && svPeekCard.parentNode === viewer) {
    return { viewer, active: svActiveCard, peek: svPeekCard };
  }
  const active = document.createElement('div');
  active.className = 'sv-card sv-card-active';
  while (viewer.firstChild) {
    active.appendChild(viewer.firstChild);
  }
  const peek = document.createElement('div');
  peek.className = 'sv-card sv-card-peek';
  peek.hidden = true;
  peek.setAttribute('aria-hidden', 'true');
  viewer.append(active, peek);
  svActiveCard = active;
  svPeekCard = peek;
  return { viewer, active, peek };
}

function svResetCubeCards() {
  clearTimeout(svSwipeExitTimer);
  svSwipeExitTimer = 0;
  svPeekDir = 0;
  svPeekSender = '';
  const viewer = $('status-viewer');
  if (viewer) {
    viewer.style.background = '';
    viewer.classList.remove('swiping');
  }
  if (svActiveCard) {
    svActiveCard.classList.remove('sv-cube-anim', 'sv-spring');
    svActiveCard.style.transform = '';
    svActiveCard.style.transformOrigin = '';
    svActiveCard.style.filter = '';
    svActiveCard.style.opacity = '';
  }
  if (svPeekCard) {
    svPeekCard.classList.remove('sv-cube-anim', 'sv-spring');
    svPeekCard.style.transform = '';
    svPeekCard.style.transformOrigin = '';
    svPeekCard.style.filter = '';
    svPeekCard.hidden = true;
    svPeekCard.textContent = '';
  }
}

function svClearPreloadMedia() {
  for (const node of svPreloadMedia.values()) {
    if (node && node.tagName === 'VIDEO') {
      try { node.pause(); node.removeAttribute('src'); node.load(); } catch (_) {}
    }
  }
  svPreloadMedia.clear();
}

function svMediaSrcFor(item) {
  if (!item?.media || !item?.id) return '';
  const mediaJid = item.mediaJid || 'status@broadcast';
  return `/api/media?jid=${encodeURIComponent(mediaJid)}&id=${encodeURIComponent(item.id)}`;
}

function svWarmSlideMedia(item) {
  const src = svMediaSrcFor(item);
  if (!src) return;
  if (svPreloadMedia.has(src)) return;
  if (svPreloadMedia.size >= SV_PRELOAD_MAX) {
    const oldestKey = svPreloadMedia.keys().next().value;
    const oldNode = svPreloadMedia.get(oldestKey);
    svPreloadMedia.delete(oldestKey);
    if (oldNode && oldNode.tagName === 'VIDEO' && !oldNode.isConnected) {
      try { oldNode.pause(); oldNode.removeAttribute('src'); oldNode.load(); } catch (_) {}
    }
  }
  if (item.media.kind === 'video') {
    const v = document.createElement('video');
    v.src = src;
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.controls = false;
    v.addEventListener('loadedmetadata', () => {
      try { if (v.currentTime === 0) v.currentTime = 0.001; } catch (_) {}
    }, { once: true });
    try { v.load(); } catch (_) {}
    svPreloadMedia.set(src, v);
  } else if (item.media.kind !== 'audio') {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    svPreloadMedia.set(src, img);
  }
}

async function svFetchContactStatus(sender, { preferCache = true } = {}) {
  const key = String(sender || '');
  if (!key) return null;
  const cached = svStatusCache.get(key);
  if (preferCache && cached && (Date.now() - cached.ts) < SV_CACHE_TTL_MS) {
    return cached.r;
  }
  const r = await api(`/api/updates/status?sender=${encodeURIComponent(key)}`);
  svStatusCache.set(key, { r, ts: Date.now() });
  return r;
}

function svLandingSlideIndex(r, startAtEnd = false) {
  const items = r?.items || [];
  if (!items.length) return 0;
  if (startAtEnd) return items.length - 1;
  const firstUnread = Number(r?.firstUnreadIndex);
  return (Number.isInteger(firstUnread) && firstUnread >= 0 && firstUnread < items.length) ? firstUnread : 0;
}

function svPrefetchNeighbors() {
  // Warm next slide of current contact
  if (svItems[svIdx + 1]) svWarmSlideMedia(svItems[svIdx + 1]);
  // Warm adjacent contacts (next + previous) so horizontal 3D swipe has 0ms lag!
  const idxs = [svQueueIdx + 1, svQueueIdx - 1];
  for (const idx of idxs) {
    if (idx < 0 || idx >= svQueue.length) continue;
    const poster = svQueue[idx];
    if (!poster?.sender) continue;
    const avWarm = new Image();
    avWarm.src = `/api/avatar?jid=${encodeURIComponent(poster.sender)}`;
    svFetchContactStatus(poster.sender, { preferCache: true })
      .then((r) => {
        if (!r?.items?.length) return;
        const slideIdx = svLandingSlideIndex(r, false);
        svWarmSlideMedia(r.items[slideIdx]);
        if (idx < svQueueIdx && r.items.length > 1) {
          svWarmSlideMedia(r.items[r.items.length - 1]);
        }
      })
      .catch(() => {});
  }
}

function svPopulatePeekDom(peek, poster, r, startAtEnd = false) {
  peek.textContent = '';
  const sender = r?.sender || poster.sender;
  const displayName = poster.name || r?.name || sender.split('@')[0];
  const items = r?.items || [];
  const slideIdx = svLandingSlideIndex(r, startAtEnd);
  const item = items[slideIdx] || null;

  // Progress bar replica
  const prog = el('div', 'sv-peek-progress');
  const segCount = Math.max(1, items.length);
  for (let i = 0; i < segCount; i++) {
    const seg = el('div', 'sv-seg' + (i < slideIdx ? ' done' : i === slideIdx ? ' active' : ''));
    const fill = document.createElement('i');
    if (i < slideIdx) fill.style.width = '100%';
    seg.appendChild(fill);
    prog.appendChild(seg);
  }
  peek.appendChild(prog);

  // Header replica
  const head = el('div', 'sv-head');
  const backBtn = el('span', 'icon-btn lb-btn sv-peek-btn');
  backBtn.innerHTML = iconHtml('back');
  const av = document.createElement('img');
  av.className = 'sv-av';
  av.alt = '';
  const fallback = svAvatarFallbackDataUri(displayName);
  av.onerror = () => { av.onerror = null; av.src = fallback; };
  av.src = `/api/avatar?jid=${encodeURIComponent(sender)}`;
  const who = el('div', 'sv-who');
  who.append(
    el('div', 'sv-peek-name', displayName),
    el('div', 'sv-peek-time', item?.ts ? fmtLastSeen(item.ts) : '')
  );
  const moreBtn = el('span', 'icon-btn lb-btn sv-peek-btn sv-menu-btn');
  moreBtn.innerHTML = iconHtml('moreVert');
  head.append(backBtn, av, who, moreBtn);
  peek.appendChild(head);

  // Stage replica (photo / preloaded video frame / voice card / colored text)
  const stageWrap = el('div', 'sv-peek-stage');
  if (item) {
    if (item.media) {
      const src = svMediaSrcFor(item);
      if (item.media.kind === 'video') {
        const preloaded = svPreloadMedia.get(src);
        let v;
        if (preloaded && preloaded.tagName === 'VIDEO' && !preloaded.isConnected) {
          v = preloaded;
          v.muted = true;
          v.playsInline = true;
          v.controls = false;
        } else {
          v = document.createElement('video');
          v.src = src;
          v.muted = true;
          v.playsInline = true;
          v.preload = 'auto';
          v.controls = false;
        }
        stageWrap.appendChild(v);
      } else if (item.media.kind === 'audio') {
        const card = el('div', 'sv-audio-card');
        if (item.bgColor) card.style.background = item.bgColor;
        card.appendChild(el('div', 'sv-audio-label', 'Voice status'));
        stageWrap.appendChild(card);
      } else {
        const img = document.createElement('img');
        img.src = src;
        img.alt = 'Status';
        stageWrap.appendChild(img);
      }
    } else {
      const box = el('div', 'sv-text' + (Number.isInteger(item.font) ? ` sv-font-${item.font}` : ''), item.text || '');
      if (item.bgColor) box.style.background = item.bgColor;
      if (item.textColor) box.style.color = item.textColor;
      if (item.isQuestion) box.prepend(el('span', 'sv-q-badge', 'Question'));
      stageWrap.appendChild(box);
    }
  }
  peek.appendChild(stageWrap);

  // Footer replica (caption + Reply bar visual so bottom matches edge-to-edge!)
  const footer = el('div', 'sv-peek-footer');
  if (item?.media && item?.text) {
    footer.appendChild(el('div', 'sv-peek-caption', item.text));
  }
  if (!poster.fromMe && !poster.isChannelStatus) {
    const bar = el('div', 'sv-peek-bar');
    const pill = el('div', 'sv-peek-pill', 'Reply');
    const heart = el('span', 'sv-circle-btn sv-peek-heart');
    heart.innerHTML = ICONS.heart;
    bar.append(pill, heart);
    footer.appendChild(bar);
  }
  peek.appendChild(footer);
}

function svMountPeekCard(dir, startAtEnd = false) {
  const dom = svEnsureCarouselDom();
  if (!dom) return false;
  const targetIdx = svQueueIdx + dir;
  if (targetIdx < 0 || targetIdx >= svQueue.length) {
    svPeekDir = 0;
    svPeekSender = '';
    dom.peek.hidden = true;
    dom.peek.textContent = '';
    return false;
  }
  const poster = svQueue[targetIdx];
  if (!poster?.sender) return false;
  if (svPeekDir === dir && svPeekSender === poster.sender && !dom.peek.hidden) {
    return true;
  }
  svPeekDir = dir;
  svPeekSender = poster.sender;
  const cached = svStatusCache.get(poster.sender);
  const r = (cached && (Date.now() - cached.ts) < SV_CACHE_TTL_MS) ? cached.r : null;
  svPopulatePeekDom(dom.peek, poster, r, startAtEnd);
  dom.peek.hidden = false;

  if (!r) {
    svFetchContactStatus(poster.sender, { preferCache: true })
      .then((fresh) => {
        if (fresh?.items?.length && svPeekSender === poster.sender && !dom.peek.hidden) {
          svPopulatePeekDom(dom.peek, poster, fresh, startAtEnd);
        }
      })
      .catch(() => {});
  }
  return true;
}

function svApplyCubeFrame(dx, width, dir, hasPeek) {
  const dom = svEnsureCarouselDom();
  if (!dom) return;
  const W = Math.max(width || window.innerWidth || 360, 280);
  const active = dom.active;
  const peek = dom.peek;
  active.classList.remove('sv-cube-anim', 'sv-spring');
  peek.classList.remove('sv-cube-anim', 'sv-spring');

  if (dir > 0) {
    // Swiping LEFT (dx <= 0) -> Next contact entering from the right like a 3D cube face
    const clampedDx = Math.min(0, Math.max(-W, dx));
    const t = Math.min(1, Math.max(0, -clampedDx / W));
    active.style.transformOrigin = '100% 50%';
    active.style.transform = `translate3d(${clampedDx.toFixed(1)}px, 0, 0) rotateY(${(-t * 48).toFixed(2)}deg)`;
    active.style.filter = `brightness(${(1 - t * 0.36).toFixed(3)})`;
    if (hasPeek && !peek.hidden) {
      peek.style.transformOrigin = '0% 50%';
      peek.style.transform = `translate3d(${(W + clampedDx).toFixed(1)}px, 0, 0) rotateY(${((1 - t) * 48).toFixed(2)}deg)`;
      peek.style.filter = `brightness(${(0.64 + t * 0.36).toFixed(3)})`;
    }
  } else {
    // Swiping RIGHT (dx >= 0) -> Previous contact entering from the left like a 3D cube face
    if (hasPeek && !peek.hidden) {
      const clampedDx = Math.max(0, Math.min(W, dx));
      const t = Math.min(1, Math.max(0, clampedDx / W));
      active.style.transformOrigin = '0% 50%';
      active.style.transform = `translate3d(${clampedDx.toFixed(1)}px, 0, 0) rotateY(${(t * 48).toFixed(2)}deg)`;
      active.style.filter = `brightness(${(1 - t * 0.36).toFixed(3)})`;
      peek.style.transformOrigin = '100% 50%';
      peek.style.transform = `translate3d(${(-W + clampedDx).toFixed(1)}px, 0, 0) rotateY(${(-(1 - t) * 48).toFixed(2)}deg)`;
      peek.style.filter = `brightness(${(0.64 + t * 0.36).toFixed(3)})`;
    } else {
      // First contact edge rubber-band against solid black (never exposes Updates tab behind!)
      const resistDx = Math.max(0, dx) * 0.22;
      const t = Math.min(1, resistDx / W);
      active.style.transformOrigin = '0% 50%';
      active.style.transform = `translate3d(${resistDx.toFixed(1)}px, 0, 0) rotateY(${(t * 14).toFixed(2)}deg)`;
      active.style.filter = '';
    }
  }
}

function svAnimateCubeSwitch(dir, { startAtEnd = false, width = 0 } = {}) {
  const dom = svEnsureCarouselDom();
  if (!dom) return svSwitchContact(dir, { startAtEnd, animate: false });
  const targetIdx = svQueueIdx + dir;
  if (targetIdx < 0) return;
  if (targetIdx >= svQueue.length) {
    closeStatusViewer();
    return;
  }
  const W = Math.max(width || dom.viewer.clientWidth || window.innerWidth || 360, 280);
  const hasPeek = svMountPeekCard(dir, startAtEnd);
  if (!hasPeek) {
    svSwitchContact(dir, { startAtEnd, animate: false });
    return;
  }
  // Start from current position (or 0 if triggered by tap/auto-advance)
  if (!dom.active.style.transform) {
    svApplyCubeFrame(0, W, dir, true);
    void dom.active.offsetWidth;
  }
  dom.active.classList.add('sv-cube-anim');
  dom.peek.classList.add('sv-cube-anim');
  const endDx = dir > 0 ? -W : W;
  dom.active.style.transformOrigin = dir > 0 ? '100% 50%' : '0% 50%';
  dom.active.style.transform = `translate3d(${endDx}px, 0, 0) rotateY(${dir > 0 ? -48 : 48}deg)`;
  dom.active.style.filter = 'brightness(0.64)';
  dom.peek.style.transformOrigin = dir > 0 ? '0% 50%' : '100% 50%';
  dom.peek.style.transform = 'translate3d(0, 0, 0) rotateY(0deg)';
  dom.peek.style.filter = 'brightness(1)';

  clearTimeout(svSwipeExitTimer);
  svSwipeExitTimer = setTimeout(() => {
    svSwipeExitTimer = 0;
    svSwitchContact(dir, { startAtEnd, animate: false });
  }, 240);
}

function bindStatusViewer() {
  svEnsureCarouselDom();
  $('sv-close')?.addEventListener('click', () => closeStatusViewer(false));
  const profileTrigger = $('sv-profile-trigger');
  profileTrigger?.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  profileTrigger?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openStatusProfileSheet();
  });
  $('sv-profile-backdrop')?.addEventListener('click', () => closeStatusProfileSheet(false));
  $('svp-act-msg')?.addEventListener('click', () => {
    const jid = svSender;
    const name = svPosterName || String(jid || '').split('@')[0];
    if (!jid) return;
    if (isTouchDevice() && history.state?.svProfile) {
      try { history.replaceState({ chat: jid }, ''); } catch (_) {}
    }
    closeStatusProfileSheet(true, { skipHistoryBack: true });
    svSuspendForReturn('chat', jid);
    callbacks.onOpenChat?.(jid, name, false);
  });
  $('svp-act-voice')?.addEventListener('click', () => {
    const jid = svSender;
    if (!jid) return;
    const hadProfileHist = isTouchDevice() && Boolean(history.state?.svProfile);
    closeStatusProfileSheet(true, { skipHistoryBack: true });
    closeStatusViewer(true);
    if (hadProfileHist) {
      callbacks.onHistoryBack?.();
      callbacks.onHistoryBack?.();
    } else if (isTouchDevice() && history.state?.status) {
      callbacks.onHistoryBack?.();
    }
    callbacks.onPlaceCall?.(jid, { video: false });
  });
  $('svp-act-video')?.addEventListener('click', () => {
    const jid = svSender;
    if (!jid) return;
    const hadProfileHist = isTouchDevice() && Boolean(history.state?.svProfile);
    closeStatusProfileSheet(true, { skipHistoryBack: true });
    closeStatusViewer(true);
    if (hadProfileHist) {
      callbacks.onHistoryBack?.();
      callbacks.onHistoryBack?.();
    } else if (isTouchDevice() && history.state?.status) {
      callbacks.onHistoryBack?.();
    }
    callbacks.onPlaceCall?.(jid, { video: true });
  });
  $('svp-row-info')?.addEventListener('click', () => {
    const jid = svSender;
    if (!jid) return;
    if (isTouchDevice() && history.state?.svProfile) {
      try { history.replaceState({ chatInfo: jid }, ''); } catch (_) {}
    }
    closeStatusProfileSheet(true, { skipHistoryBack: true });
    svSuspendForReturn('info', jid);
    callbacks.onOpenContactInfo?.(jid);
  });
  $('svp-row-security')?.addEventListener('click', () => {
    const who = svPosterName || String(svSender || '').split('@')[0] || 'this contact';
    closeStatusProfileSheet(false);
    toast(`Messages and calls with ${who} are end-to-end encrypted`);
  });

  // Swipe-down gesture to dismiss Quick Contact Profile Bottom Sheet smoothly
  const profSheet = $('sv-profile-sheet');
  if (profSheet) {
    let sheetPtr = null;
    let startY = 0;
    let lastDy = 0;
    profSheet.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      if (ev.target?.closest?.('button')) return;
      sheetPtr = ev.pointerId;
      startY = ev.clientY;
      lastDy = 0;
      profSheet.classList.add('dragging');
      profSheet.classList.remove('spring');
      try { profSheet.setPointerCapture(sheetPtr); } catch (_) {}
    });
    profSheet.addEventListener('pointermove', (ev) => {
      if (sheetPtr === null || ev.pointerId !== sheetPtr) return;
      const dy = Math.max(0, ev.clientY - startY);
      lastDy = dy;
      profSheet.style.transform = dy > 0 ? `translate3d(0, ${dy}px, 0)` : '';
    });
    const endSheetDrag = (ev) => {
      if (sheetPtr === null || (ev && ev.pointerId !== sheetPtr)) return;
      try { profSheet.releasePointerCapture(sheetPtr); } catch (_) {}
      sheetPtr = null;
      profSheet.classList.remove('dragging');
      if (lastDy > 64) {
        closeStatusProfileSheet(false);
      } else {
        profSheet.classList.add('spring');
        profSheet.style.transform = '';
      }
      lastDy = 0;
    };
    profSheet.addEventListener('pointerup', endSheetDrag);
    profSheet.addEventListener('pointercancel', endSheetDrag);
  }

  const menuBtn = $('sv-menu-btn');
  menuBtn?.addEventListener('pointerdown', (ev) => ev.preventDefault());
  menuBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svSyncMenu();
    svSetMenuOpen(!svMenuOpen);
  });
  $('sv-menu-backdrop')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svSetMenuOpen(false);
  });
  $('sv-menu')?.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  $('sv-menu-forward')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svForwardCurrentStatus();
  });
  $('sv-menu-download')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svDownloadCurrentStatus();
  });
  $('sv-menu-message')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const jid = svSender;
    const name = svPosterName || String(jid || '').split('@')[0];
    svSetMenuOpen(false);
    if (!jid) return;
    svSuspendForReturn('chat', jid);
    callbacks.onOpenChat?.(jid, name, false);
  });
  $('sv-menu-voice-call')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const jid = svSender;
    svSetMenuOpen(false);
    closeStatusViewer();
    if (jid) callbacks.onPlaceCall?.(jid, { video: false });
  });
  $('sv-menu-video-call')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const jid = svSender;
    svSetMenuOpen(false);
    closeStatusViewer();
    if (jid) callbacks.onPlaceCall?.(jid, { video: true });
  });
  $('sv-menu-view-contact')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const jid = svSender;
    svSetMenuOpen(false);
    if (!jid) return;
    svSuspendForReturn('info', jid);
    callbacks.onOpenContactInfo?.(jid);
  });
  $('sv-menu-notify')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svToggleNotifyStatus();
  });
  const hideBtn = $('sv-hide-btn');
  hideBtn?.addEventListener('pointerdown', (ev) => ev.preventDefault());
  hideBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svToggleHideStatus();
  });

  // Native WhatsApp gestures on stage:
  // - Quick tap left/right -> previous / next slide (3D cube turn across contact boundaries)
  // - Horizontal swipe left/right -> live 1:1 3D cube drag with preloaded next/prev contact following finger!
  // - Vertical swipe down -> dismiss viewer smoothly
  // - Press-and-hold -> pause (and horizontal drag while holding -> scrub current slide)
  const stage = $('sv-stage');
  if (stage) {
    let ptrId = null;
    let downX = 0;
    let downY = 0;
    let downAt = 0;
    let lastX = 0;
    let lastY = 0;
    let startPct = 0;
    let holdTimer = null;
    let didHold = false;
    let gesture = null; // null | 'seek' | 'swipe-x' | 'swipe-y'
    let activeSwipeDir = 0;
    let activeHasPeek = false;

    const springBackCube = (W, dir, hasPeek) => {
      const dom = svEnsureCarouselDom();
      if (!dom) return;
      dom.active.classList.add('sv-cube-anim');
      dom.peek.classList.add('sv-cube-anim');
      dom.active.style.transform = 'translate3d(0, 0, 0) rotateY(0deg)';
      dom.active.style.filter = 'brightness(1)';
      if (hasPeek && !dom.peek.hidden) {
        dom.peek.style.transform = `translate3d(${dir > 0 ? W : -W}px, 0, 0) rotateY(${dir > 0 ? 48 : -48}deg)`;
        dom.peek.style.filter = 'brightness(0.64)';
      }
      clearTimeout(svSwipeExitTimer);
      svSwipeExitTimer = setTimeout(() => {
        svSwipeExitTimer = 0;
        svResetCubeCards();
      }, 240);
    };

    const springBackVertical = () => {
      const dom = svEnsureCarouselDom();
      if (!dom) return;
      dom.active.classList.add('sv-spring');
      dom.active.style.transform = '';
      dom.active.style.opacity = '';
      dom.viewer.style.background = '';
      setTimeout(() => dom.active.classList.remove('sv-spring'), 240);
    };

    const endGesture = (ev, cancelled = false) => {
      if (ptrId === null || (ev && ev.pointerId !== ptrId)) return;
      const wasHold = didHold;
      const wasGesture = gesture;
      const wasDir = activeSwipeDir;
      const wasHasPeek = activeHasPeek;
      const tapX = ev ? ev.clientX : lastX;
      const dx = (ev ? ev.clientX : lastX) - downX;
      const dy = (ev ? ev.clientY : lastY) - downY;
      const dt = Math.max(1, Date.now() - downAt);

      clearTimeout(holdTimer);
      holdTimer = null;
      try { stage.releasePointerCapture(ptrId); } catch (_) {}
      ptrId = null;
      didHold = false;
      gesture = null;
      activeSwipeDir = 0;
      activeHasPeek = false;

      const viewer = $('status-viewer');
      viewer?.classList.remove('holding', 'seeking', 'swiping');
      svShowSeekHud('');
      svRemovePause('hold');
      svRemovePause('seek');
      svRemovePause('swipe');

      if (wasGesture === 'swipe-x') {
        const W = Math.max(viewer?.clientWidth || stage.getBoundingClientRect().width || window.innerWidth || 360, 280);
        const distThreshold = Math.min(92, Math.max(52, W * 0.2));
        const isCommit = !cancelled && (Math.abs(dx) >= distThreshold || (Math.abs(dx) >= 36 && dt < 240));
        if (isCommit && dx < 0) {
          if (svQueueIdx + 1 < svQueue.length) {
            svAnimateCubeSwitch(1, { startAtEnd: false, width: W });
          } else {
            // Final contact swiped left -> animate smoothly out to black and close
            const dom = svEnsureCarouselDom();
            if (dom) {
              dom.active.classList.add('sv-cube-anim');
              dom.active.style.transformOrigin = '100% 50%';
              dom.active.style.transform = `translate3d(${-W}px, 0, 0) rotateY(-48deg)`;
              dom.active.style.filter = 'brightness(0.5)';
            }
            clearTimeout(svSwipeExitTimer);
            svSwipeExitTimer = setTimeout(() => {
              svSwipeExitTimer = 0;
              closeStatusViewer();
            }, 220);
          }
          return;
        }
        if (isCommit && dx > 0 && svQueueIdx > 0) {
          svAnimateCubeSwitch(-1, { startAtEnd: false, width: W });
          return;
        }
        springBackCube(W, wasDir || (dx < 0 ? 1 : -1), wasHasPeek);
        return;
      }

      if (wasGesture === 'swipe-y') {
        const isDismiss = !cancelled && (dy >= 105 || (dy >= 52 && dt < 240));
        if (isDismiss) {
          closeStatusViewer();
        } else {
          springBackVertical();
        }
        return;
      }

      if (cancelled || wasHold || wasGesture === 'seek') return;

      // If reply input is focused or reaction tray is open, tapping stage dismisses them first
      const input = $('sv-reply-input');
      const tray = $('sv-react-tray');
      if (document.activeElement === input) {
        input.blur();
        return;
      }
      if (tray && !tray.hidden) {
        svSetTrayOpen(false);
        return;
      }
      const rect = stage.getBoundingClientRect();
      const relX = rect.width > 0 ? (tapX - rect.left) / rect.width : 0.5;
      stepStatus(relX < 0.32 ? -1 : 1);
    };

    stage.addEventListener('contextmenu', (ev) => ev.preventDefault());
    stage.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      if (ev.target?.closest?.('audio, video[controls], button, input')) return;
      if (svSwipeExitTimer) return;
      ptrId = ev.pointerId;
      downX = ev.clientX;
      downY = ev.clientY;
      lastX = ev.clientX;
      lastY = ev.clientY;
      downAt = Date.now();
      startPct = svCurrentPct();
      didHold = false;
      gesture = null;
      activeSwipeDir = 0;
      activeHasPeek = false;
      try { stage.setPointerCapture(ptrId); } catch (_) {}
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        if (ptrId === null || gesture) return;
        didHold = true;
        $('status-viewer')?.classList.add('holding');
        svAddPause('hold');
      }, 180);
    });

    stage.addEventListener('pointermove', (ev) => {
      if (ptrId === null || ev.pointerId !== ptrId) return;
      lastX = ev.clientX;
      lastY = ev.clientY;
      const dx = ev.clientX - downX;
      const dy = ev.clientY - downY;

      if (!gesture) {
        if (didHold && Math.abs(dx) >= 14) {
          // Press-and-hold then drag horizontally -> scrub current slide
          gesture = 'seek';
          $('status-viewer')?.classList.add('holding', 'seeking');
          svAddPause('seek');
        } else if (!didHold && Math.abs(dx) >= 12 && Math.abs(dx) > Math.abs(dy) * 1.1) {
          // Horizontal swipe -> live 3D cube transition to next / previous contact
          clearTimeout(holdTimer);
          holdTimer = null;
          gesture = 'swipe-x';
          $('status-viewer')?.classList.add('swiping');
          svAddPause('swipe');
        } else if (!didHold && dy >= 18 && dy > Math.abs(dx) * 1.25) {
          // Vertical swipe down -> dismiss viewer
          clearTimeout(holdTimer);
          holdTimer = null;
          gesture = 'swipe-y';
          $('status-viewer')?.classList.add('swiping');
          svAddPause('swipe');
        }
      }

      if (gesture === 'seek') {
        const rect = stage.getBoundingClientRect();
        const span = Math.max(rect.width * 0.8, 160);
        svSeekToPct(startPct + dx / span, true);
      } else if (gesture === 'swipe-x') {
        const viewer = $('status-viewer');
        const W = Math.max(viewer?.clientWidth || stage.getBoundingClientRect().width || window.innerWidth || 360, 280);
        const dir = dx < 0 ? 1 : -1;
        if (dir !== activeSwipeDir) {
          activeSwipeDir = dir;
          activeHasPeek = svMountPeekCard(dir, false);
        }
        svApplyCubeFrame(dx, W, dir, activeHasPeek);
      } else if (gesture === 'swipe-y') {
        const dom = svEnsureCarouselDom();
        if (dom) {
          const clampedDy = Math.max(0, dy);
          const ratio = Math.min(1, clampedDy / 360);
          dom.active.classList.remove('sv-spring');
          dom.active.style.transform = `translate3d(0, ${clampedDy}px, 0) scale(${(1 - ratio * 0.05).toFixed(4)})`;
          dom.active.style.opacity = String((1 - ratio * 0.35).toFixed(3));
          dom.viewer.style.background = `rgba(0, 0, 0, ${(1 - ratio * 0.65).toFixed(3)})`;
        }
      }
    });

    stage.addEventListener('pointerup', (ev) => endGesture(ev, false));
    stage.addEventListener('pointercancel', (ev) => endGesture(ev, true));
  }

  // Direct tap/drag scrubbing on the top progress bars
  const prog = $('sv-progress');
  if (prog) {
    let scrubPtr = null;
    let activeSegRect = null;
    const scrubAt = (clientX) => {
      if (!activeSegRect || activeSegRect.width <= 0) return;
      const pct = (clientX - activeSegRect.left) / activeSegRect.width;
      svSeekToPct(pct, true);
    };
    prog.addEventListener('pointerdown', (ev) => {
      const seg = ev.target?.closest?.('.sv-seg');
      if (!seg) return;
      const idx = Number(seg.dataset.idx);
      if (Number.isInteger(idx) && idx !== svIdx && idx >= 0 && idx < svItems.length) {
        svIdx = idx;
        showStatusSlide();
        return;
      }
      scrubPtr = ev.pointerId;
      activeSegRect = seg.getBoundingClientRect();
      try { prog.setPointerCapture(scrubPtr); } catch (_) {}
      $('status-viewer')?.classList.add('seeking');
      svAddPause('seek');
      scrubAt(ev.clientX);
    });
    prog.addEventListener('pointermove', (ev) => {
      if (scrubPtr === null || ev.pointerId !== scrubPtr) return;
      scrubAt(ev.clientX);
    });
    const endScrub = (ev) => {
      if (scrubPtr === null || (ev && ev.pointerId !== scrubPtr)) return;
      try { prog.releasePointerCapture(scrubPtr); } catch (_) {}
      scrubPtr = null;
      activeSegRect = null;
      $('status-viewer')?.classList.remove('seeking');
      svShowSeekHud('');
      svRemovePause('seek');
    };
    prog.addEventListener('pointerup', endScrub);
    prog.addEventListener('pointercancel', endScrub);
  }

  // Bottom bar: Reply input, inline quick-reply emojis, emoji react toggle & tray, Reshare, Heart Like
  const replyInput = $('sv-reply-input');
  replyInput?.addEventListener('focus', () => {
    svAddPause('reply');
    svSetTrayOpen(false);
  });
  replyInput?.addEventListener('blur', () => {
    svRemovePause('reply');
  });
  replyInput?.addEventListener('input', () => {
    svSyncReplyInputUi();
    if (replyInput.value.trim()) svSetTrayOpen(false);
  });
  replyInput?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      svSendReply();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      replyInput.blur();
      svSetTrayOpen(false);
    }
  });
  const sendBtn = $('sv-reply-send');
  sendBtn?.addEventListener('pointerdown', (ev) => ev.preventDefault());
  sendBtn?.addEventListener('click', () => svSendReply());

  // Inline quick-reply emojis inside the Reply pill -> send as normal quoted status reply
  document.querySelectorAll('.sv-inline-rx').forEach((btn) => {
    btn.addEventListener('pointerdown', (ev) => ev.preventDefault());
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const emoji = btn.dataset.emoji;
      if (emoji) svSendReply(emoji);
    });
  });

  // Separate Emoji React toggle -> opens reaction tray & sends WhatsApp status reactions
  const reactToggle = $('sv-react-toggle');
  reactToggle?.addEventListener('pointerdown', (ev) => ev.preventDefault());
  reactToggle?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const tray = $('sv-react-tray');
    svSetTrayOpen(Boolean(tray?.hidden));
  });
  document.querySelectorAll('#sv-react-tray .sv-rx-btn').forEach((btn) => {
    btn.addEventListener('pointerdown', (ev) => ev.preventDefault());
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const emoji = btn.dataset.emoji;
      if (emoji) svSendReaction(emoji);
    });
  });
  const likeBtn = $('sv-like-btn');
  likeBtn?.addEventListener('pointerdown', (ev) => ev.preventDefault());
  likeBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svToggleLike();
  });

  $('sv-add-btn')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svSetMenuOpen(false);
    const item = svItems[svIdx];
    const isCh = Boolean(item?.isChannelStatus || String(svSender || '').endsWith('@newsletter'));
    const chJid = isCh ? (item?.sender || svSender || '') : '';
    closeStatusViewer();
    openStatusComposer(isCh ? 'channel' : 'personal', chJid);
  });

  $('sv-delete-btn')?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    svSetMenuOpen(false);
    const item = svItems[svIdx];
    if (!item || !item.canDelete) return;
    svAddPause('delete');
    const isCh = Boolean(item.isChannelStatus || String(svSender || '').endsWith('@newsletter'));
    const label = isCh ? 'Delete this channel status update?' : 'Delete this status update?';
    if (!window.confirm(label)) {
      svRemovePause('delete');
      return;
    }
    try {
      if (isCh) {
        await postJson('/api/channel/status/delete', {
          jid: item.sender || svSender,
          id: item.id,
          serverId: item.serverId || '',
        });
      } else {
        await postJson('/api/status/delete', { id: item.id });
      }
      toast('Status deleted');
      svStatusCache.delete(svSender);
      svItems.splice(svIdx, 1);
      svRemovePause('delete');
      callbacks.onStatusPosted?.();
      if (!svItems.length) {
        closeStatusViewer();
      } else {
        if (svIdx >= svItems.length) svIdx = svItems.length - 1;
        showStatusSlide();
      }
    } catch (err) {
      toast(err?.message || 'Could not delete status');
      svRemovePause('delete');
    }
  });
  const reshareBtn = $('sv-reshare-btn');
  reshareBtn?.addEventListener('pointerdown', (ev) => ev.preventDefault());
  reshareBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svReshareStatus();
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && isForwardModalOpen()) {
      ev.preventDefault();
      if (fwdSearchOpen) fwdSetSearchOpen(false);
      else closeForwardModal(false);
      return;
    }
    const viewer = $('status-viewer');
    if (!viewer || viewer.hidden) return;
    const replyFocused = document.activeElement === $('sv-reply-input');
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (isStatusProfileOpen()) { closeStatusProfileSheet(false); return; }
      if (svMenuOpen) { svSetMenuOpen(false); return; }
      if (replyFocused) { $('sv-reply-input').blur(); svSetTrayOpen(false); return; }
      const tray = $('sv-react-tray');
      if (tray && !tray.hidden) { svSetTrayOpen(false); return; }
      closeStatusViewer();
      return;
    }
    if (replyFocused || svMenuOpen || isStatusProfileOpen()) return;
    if (ev.key === 'ArrowRight' && ev.shiftKey) { ev.preventDefault(); svAnimateCubeSwitch(1, { startAtEnd: false }); }
    else if (ev.key === 'ArrowLeft' && ev.shiftKey) { ev.preventDefault(); svAnimateCubeSwitch(-1, { startAtEnd: false }); }
    else if (ev.key === 'ArrowRight') { ev.preventDefault(); stepStatus(1); }
    else if (ev.key === 'ArrowLeft') { ev.preventDefault(); stepStatus(-1); }
    else if (ev.key === ' ') {
      ev.preventDefault();
      if (svPausedReasons.has('manual')) {
        svRemovePause('manual');
      } else {
        svAddPause('manual');
      }
    }
  });
}

function svBuildContactQueue(poster, resolvedSender, isOwnPoster, isChanPoster, isHidden) {
  const selfEntry = {
    sender: resolvedSender,
    name: poster?.name || resolvedSender.split('@')[0],
    hidden: isHidden,
    fromMe: isOwnPoster,
    isChannelStatus: isChanPoster,
  };
  if (isOwnPoster) {
    return { queue: [selfEntry], idx: 0 };
  }
  const updates = state.updates;
  if (isChanPoster) {
    const chList = (updates?.channels || [])
      .filter((c) => c && (c.hasStatus || (c.statusCount || 0) > 0 || c.jid === resolvedSender))
      .map((c) => ({ sender: c.jid, name: c.name || c.jid.split('@')[0], isChannelStatus: true }));
    const foundIdx = chList.findIndex((c) => c.sender === resolvedSender || c.sender === poster?.sender);
    if (foundIdx >= 0) return { queue: chList, idx: foundIdx };
    return { queue: [selfEntry, ...chList], idx: 0 };
  }
  const rawList = isHidden
    ? (updates?.hiddenStatuses || []).slice().sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0))
    : (updates?.statuses || []).filter((s) => s && !s.fromMe).slice().sort((a, b) => {
        if (Boolean(a.hasUnread) !== Boolean(b.hasUnread)) return a.hasUnread ? -1 : 1;
        return (b.lastTs || 0) - (a.lastTs || 0);
      });
  const mapped = rawList.map((s) => ({
    sender: s.sender,
    name: s.name || s.sender?.split('@')[0] || '',
    hidden: Boolean(isHidden || s.hidden),
    fromMe: false,
    isChannelStatus: false,
  }));
  const foundIdx = mapped.findIndex((s) => s.sender === resolvedSender || s.sender === poster?.sender);
  if (foundIdx >= 0) return { queue: mapped, idx: foundIdx };
  return { queue: [selfEntry, ...mapped], idx: 0 };
}

function svApplyPosterHeader(sender, displayName) {
  $('sv-name').textContent = displayName || sender.split('@')[0];
  const avImg = $('sv-avatar');
  if (avImg) {
    const fallback = svAvatarFallbackDataUri(displayName || sender.split('@')[0]);
    avImg.onerror = () => { avImg.onerror = null; avImg.src = fallback; };
    avImg.src = `/api/avatar?jid=${encodeURIComponent(sender)}`;
  }
  const trigger = $('sv-profile-trigger');
  if (trigger) {
    const canOpen = Boolean(sender && !svIsOwn);
    trigger.disabled = !canOpen;
    trigger.setAttribute('aria-label', canOpen ? `View ${displayName || 'contact'} profile` : 'My status');
  }
}

async function svSwitchContact(delta, { startAtEnd = false } = {}) {
  const dir = delta >= 0 ? 1 : -1;
  const gen = ++svLoadGen;
  let nextIdx = svQueueIdx + dir;
  if (nextIdx < 0) {
    svResetCubeCards();
    return false;
  }
  if (nextIdx >= svQueue.length) {
    closeStatusViewer();
    return false;
  }

  svStopClock();
  if (svMedia) {
    try { svMedia.pause(); } catch (_) {}
    svMedia = null;
  }
  svSetMenuOpen(false);
  closeStatusProfileSheet(true, { skipHistoryBack: true });
  svSetTrayOpen(false);
  const replyInput = $('sv-reply-input');
  if (replyInput) replyInput.value = '';

  while (nextIdx >= 0 && nextIdx < svQueue.length) {
    const target = svQueue[nextIdx];
    try {
      const r = await svFetchContactStatus(target.sender, { preferCache: true });
      if (gen !== svLoadGen || $('status-viewer')?.hidden) return false;
      const items = r?.items || [];
      if (!items.length) {
        nextIdx += dir;
        continue;
      }
      svQueueIdx = nextIdx;
      svItems = items;
      svSender = r.sender || target.sender;
      svHidden = Boolean(r.hidden ?? target.hidden);
      svNotifyEnabled = Boolean(r.notifyEnabled);
      const isOwnPoster = Boolean(target.fromMe) || svItems.every((it) => it.fromMe);
      const isChanPoster = Boolean(r.isChannelStatus || target.isChannelStatus || String(svSender).endsWith('@newsletter'));
      svIsOwn = isOwnPoster;
      svIsChannel = isChanPoster;
      svCanHide = !isOwnPoster && !isChanPoster;
      svCanNotify = !isOwnPoster;
      svIdx = svLandingSlideIndex(r, startAtEnd);
      const displayName = target.name || r.name || svSender.split('@')[0];
      svPosterName = displayName;
      svPosterPhone = r.phone || '';
      svPosterUsername = r.username || '';
      svPosterSubscribers = Number(r.subscribers) || 0;
      svApplyPosterHeader(svSender, displayName);
      svSyncMenu(svItems[svIdx]);
      // Paint new active slide FIRST (reusing preloaded video from peek card seamlessly!),
      // then clear transforms & hide peek card in the same frame for zero flicker!
      showStatusSlide();
      svResetCubeCards();
      return true;
    } catch (_) {
      if (gen !== svLoadGen || $('status-viewer')?.hidden) return false;
      nextIdx += dir;
    }
  }

  svResetCubeCards();
  if (dir > 0) closeStatusViewer();
  return false;
}

export async function openStatusViewer(poster) {
  const rawSender = poster?.sender || poster?.jid || '';
  if (!rawSender) { toast('No active status items'); return; }
  svReturnContext = null;
  svEnsureCarouselDom();
  svSetMenuOpen(false);
  const gen = ++svLoadGen;
  try {
    const needUpdates = !state.updates && !poster?.fromMe;
    const [r, fetchedUpdates] = await Promise.all([
      svFetchContactStatus(rawSender, { preferCache: false }),
      needUpdates ? api('/api/updates').catch(() => null) : Promise.resolve(null),
    ]);
    if (gen !== svLoadGen) return;
    if (fetchedUpdates && !state.updates) state.updates = fetchedUpdates;
    svItems = r?.items || [];
    if (!svItems.length) { toast('No active status items'); return; }
    svSender = r.sender || rawSender;
    svStatusCache.set(svSender, { r, ts: Date.now() });
    svDidView = false;
    svHidden = Boolean(r.hidden ?? poster?.hidden);
    svNotifyEnabled = Boolean(r.notifyEnabled);
    const isOwnPoster = Boolean(poster?.fromMe) || svItems.every((it) => it.fromMe);
    const isChanPoster = Boolean(r.isChannelStatus || poster?.isChannelStatus || String(svSender).endsWith('@newsletter'));
    svIsOwn = isOwnPoster;
    svIsChannel = isChanPoster;
    svCanHide = !isOwnPoster && !isChanPoster;
    svCanNotify = !isOwnPoster;

    const built = svBuildContactQueue(poster, svSender, isOwnPoster, isChanPoster, svHidden);
    svQueue = built.queue;
    svQueueIdx = built.idx;

    svIdx = svLandingSlideIndex(r, false);
    const displayName = poster?.name || r.name || svSender.split('@')[0];
    svPosterName = displayName;
    svPosterPhone = r.phone || '';
    svPosterUsername = r.username || '';
    svPosterSubscribers = Number(r.subscribers) || 0;
    svApplyPosterHeader(svSender, displayName);
    svSyncMenu(svItems[svIdx]);
    svResetCubeCards();
    $('status-viewer').hidden = false;
    if (isTouchDevice() && history.state?.status !== svSender) {
      try { history.pushState({ status: svSender }, ''); } catch (_) {}
    }
    showStatusSlide();
  } catch (err) {
    toast(err.message || 'Could not load status');
  }
}

function showStatusSlide() {
  svStopClock();
  svPausedReasons.clear();
  svMedia = null;
  svActiveFill = null;
  svElapsedMs = 0;
  svShowSeekHud('');
  const viewer = $('status-viewer');
  viewer?.classList.remove('holding', 'seeking');

  const item = svItems[svIdx];
  if (!item) { closeStatusViewer(); return; }

  const prog = $('sv-progress');
  prog.textContent = '';
  svDurationMs = item.media?.kind === 'video' ? 15000 : (item.media?.kind === 'audio' ? 30000 : 6000);
  svItems.forEach((_, i) => {
    const seg = el('div', 'sv-seg' + (i < svIdx ? ' done' : i === svIdx ? ' active' : ''));
    seg.dataset.idx = String(i);
    const fill = document.createElement('i');
    if (i < svIdx) fill.style.width = '100%';
    seg.appendChild(fill);
    if (i === svIdx) svActiveFill = fill;
    prog.appendChild(seg);
  });

  $('sv-time').textContent = item.ts ? fmtLastSeen(item.ts) : '';
  const stage = $('sv-content');
  stage.textContent = '';
  const cap = $('sv-caption');
  cap.textContent = '';

  const showUnavailable = () => {
    svMedia = null;
    stage.textContent = '';
    const box = el('div', 'sv-text', item.text || 'Media unavailable');
    if (item.bgColor) box.style.background = item.bgColor;
    stage.appendChild(box);
  };

  if (item.media) {
    const src = svMediaSrcFor(item);
    if (item.media.kind === 'video') {
      const preloaded = svPreloadMedia.get(src);
      let v;
      if (preloaded && preloaded.tagName === 'VIDEO') {
        v = preloaded;
        svPreloadMedia.delete(src);
        try { v.currentTime = 0; } catch (_) {}
      } else {
        v = document.createElement('video');
        v.src = src;
      }
      v.muted = false;
      v.autoplay = true;
      v.playsInline = true;
      v.controls = false;
      svMedia = v;
      if (Number.isFinite(v.duration) && v.duration > 0) {
        svDurationMs = Math.min(Math.max(Math.ceil(v.duration * 1000), 1000), 120000);
      }
      v.onloadedmetadata = () => {
        if (Number.isFinite(v.duration) && v.duration > 0) {
          svDurationMs = Math.min(Math.max(Math.ceil(v.duration * 1000), 1000), 120000);
        }
      };
      v.onended = () => {
        if (svPausedReasons.size === 0) stepStatus(1);
      };
      v.onerror = showUnavailable;
      stage.appendChild(v);
      const p = v.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          v.muted = true;
          v.controls = true;
          v.play().catch(() => {});
        });
      }
    } else if (item.media.kind === 'audio') {
      const card = el('div', 'sv-audio-card');
      if (item.bgColor) card.style.background = item.bgColor;
      const badge = el('div', 'sv-audio-label', 'Voice status');
      const a = document.createElement('audio');
      a.src = src;
      a.controls = true;
      a.autoplay = true;
      svMedia = a;
      a.onloadedmetadata = () => {
        if (Number.isFinite(a.duration) && a.duration > 0) {
          svDurationMs = Math.min(Math.max(Math.ceil(a.duration * 1000), 1000), 120000);
        }
      };
      a.onended = () => {
        if (svPausedReasons.size === 0) stepStatus(1);
      };
      a.onerror = showUnavailable;
      card.append(badge, a);
      stage.appendChild(card);
    } else {
      const img = document.createElement('img');
      img.src = src;
      img.alt = 'Status';
      img.onerror = showUnavailable;
      stage.appendChild(img);
    }
    cap.textContent = item.text || '';
  } else {
    const box = el('div', 'sv-text' + (Number.isInteger(item.font) ? ` sv-font-${item.font}` : ''), item.text || '');
    if (item.bgColor) box.style.background = item.bgColor;
    if (item.textColor) box.style.color = item.textColor;
    if (item.isQuestion) {
      const qBadge = el('span', 'sv-q-badge', 'Question');
      box.prepend(qBadge);
    }
    stage.appendChild(box);
  }

  svSyncMenu(item);
  svRenderFooter(item);

  if (svSender) {
    svDidView = true;
    postJson('/api/updates/viewed', { sender: svSender, id: item.id, ts: item.ts }).catch(() => {});
  }
  svStartClock();
  svPrefetchNeighbors();
}

function stepStatus(delta) {
  if (delta > 0) {
    if (svIdx + 1 < svItems.length) {
      svIdx += 1;
      showStatusSlide();
    } else if (svQueueIdx >= 0 && svQueueIdx + 1 < svQueue.length) {
      svAnimateCubeSwitch(1, { startAtEnd: false });
    } else {
      closeStatusViewer();
    }
  } else if (delta < 0) {
    if (svIdx > 0) {
      svIdx -= 1;
      showStatusSlide();
    } else if (svQueueIdx > 0) {
      svAnimateCubeSwitch(-1, { startAtEnd: true });
    } else {
      svIdx = 0;
      showStatusSlide();
    }
  }
}

export function closeStatusViewer(fromPopState = false) {
  svLoadGen += 1;
  svReturnContext = null;
  svStopClock();
  svPausedReasons.clear();
  svQueue = [];
  svQueueIdx = -1;
  if (svMedia) {
    try { svMedia.pause(); } catch (_) {}
    svMedia = null;
  }
  svClearPreloadMedia();
  svResetCubeCards();
  svActiveFill = null;
  svShowSeekHud('');
  svSetMenuOpen(false);
  closeStatusProfileSheet(true, { skipHistoryBack: true });
  svSetTrayOpen(false);
  const viewer = $('status-viewer');
  const wasOpen = viewer && !viewer.hidden;
  if (viewer) {
    viewer.classList.remove('holding', 'seeking', 'swiping');
    viewer.hidden = true;
  }
  const stage = $('sv-content');
  if (stage) stage.textContent = '';
  const burst = $('sv-burst');
  if (burst) burst.textContent = '';
  if (wasOpen && !fromPopState && isTouchDevice() && history.state?.status) {
    callbacks.onHistoryBack?.();
  }
  if (wasOpen && svDidView) {
    svDidView = false;
    callbacks.onStatusViewed?.();
  }
}

/* ── Status Camera / Gallery / Photo Editor / Share ─────────────────────── */
let capStream = null;
let capFacing = 'environment';
let capMode = 'photo';
let capRecorder = null;
let capChunks = [];
let capBlob = null;
let capKind = 'image';
let capFileName = '';
let capDirectChatJid = null;
let capDirectOnSent = null;
let capStatusTarget = null; // null | { mode: 'personal' } | { mode: 'channel', jid, name }
let capViewOnce = false;
let shareTargets = new Set();

function syncCapTargetPill() {
  const pill = $('cap-target-pill');
  if (!pill) return;
  if (capStatusTarget?.mode === 'channel') {
    pill.textContent = `Channel status · ${capStatusTarget.name || 'Channel'}`;
    pill.hidden = false;
  } else if (capStatusTarget?.mode === 'personal') {
    pill.textContent = 'My status';
    pill.hidden = false;
  } else {
    pill.textContent = '';
    pill.hidden = true;
  }
}

function syncCapViewOnceBtn() {
  const btn = $('cap-view-once');
  if (!btn) return;
  const allow = Boolean(capDirectChatJid) && !capStatusTarget && !String(capDirectChatJid).endsWith('@newsletter') && (capKind === 'image' || capKind === 'video');
  btn.hidden = !allow;
  if (!allow) capViewOnce = false;
  btn.classList.toggle('active', capViewOnce);
  btn.setAttribute('aria-pressed', capViewOnce ? 'true' : 'false');
  btn.title = capViewOnce ? 'View once enabled — recipient can open once' : 'Send as View once';
}

export function openChatCamera(jid, { onSent } = {}) {
  capDirectChatJid = jid || null;
  capDirectOnSent = typeof onSent === 'function' ? onSent : null;
  capStatusTarget = null;
  capFileName = '';
  openCapture();
}

export function openChatMediaPreview(file, jid, { onSent } = {}) {
  if (!file) return;
  capDirectChatJid = jid || null;
  capDirectOnSent = typeof onSent === 'function' ? onSent : null;
  capStatusTarget = null;
  capFileName = file.name || '';
  showPreview(file, file.type?.startsWith('video/') ? 'video' : 'image');
}

function bindStatusCamera() {
  $('status-camera')?.addEventListener('click', () => {
    capDirectChatJid = null;
    capDirectOnSent = null;
    capStatusTarget = null;
    capFileName = '';
    openCamDialog();
  });
  $('cam-close')?.addEventListener('click', closeCamDialog);
  $('cam-dialog')?.addEventListener('click', (ev) => { if (ev.target === $('cam-dialog')) closeCamDialog(); });
  $('cam-search')?.addEventListener('input', renderCamList);
  $('share-send')?.addEventListener('click', sendSharedMedia);

  $('cap-close')?.addEventListener('click', () => {
    closeCapture();
    capDirectChatJid = null;
    capDirectOnSent = null;
    capStatusTarget = null;
  });
  $('cap-gallery')?.addEventListener('click', () => $('cap-file-gallery').click());
  $('cap-flip')?.addEventListener('click', () => { capFacing = capFacing === 'environment' ? 'user' : 'environment'; startCapStream(); });
  $('mode-photo')?.addEventListener('click', () => setCapMode('photo'));
  $('mode-video')?.addEventListener('click', () => setCapMode('video'));
  $('cap-shutter')?.addEventListener('click', () => { if (capMode === 'photo') takePhoto(); else toggleRecord(); });

  $('cap-retake')?.addEventListener('click', () => {
    $('cap-preview').hidden = true;
    capBlob = null;
    capFileName = '';
    capDirectChatJid = null;
    capDirectOnSent = null;
    capStatusTarget = null;
    capViewOnce = false;
    syncCapViewOnceBtn();
    syncCapTargetPill();
    $('cap-caption').value = '';
  });
  $('cap-view-once')?.addEventListener('click', () => {
    capViewOnce = !capViewOnce;
    syncCapViewOnceBtn();
    toast(capViewOnce ? 'View once enabled (photo/video disappears after opening)' : 'View once turned off');
  });
  $('cap-send')?.addEventListener('click', async () => {
    if (capStatusTarget && capBlob) {
      await sendDirectStatusMedia();
      return;
    }
    if (capDirectChatJid && capBlob) {
      await sendDirectChatMedia();
      return;
    }
    $('cap-preview').hidden = true;
    openCamDialog();
  });

  const handleFile = (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    closeCapture();
    capFileName = file.name || '';
    showPreview(file, file.type.startsWith('video/') ? 'video' : 'image');
  };
  $('cap-file-camera')?.addEventListener('change', handleFile);
  $('cap-file-gallery')?.addEventListener('change', handleFile);

  // Photo editor shortcuts
  document.querySelectorAll('[data-edit-tool]').forEach((btn) => {
    btn.addEventListener('click', () => openPhotoEditor(btn.dataset.editTool));
  });
  $('edit-cancel')?.addEventListener('click', () => { $('cap-edit').hidden = true; });
  $('edit-undo')?.addEventListener('click', edUndo);
  $('cap-done')?.addEventListener('click', commitPhotoEdit);
  document.querySelectorAll('.edit-tabs [data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => setEditTool(btn.dataset.tool));
  });
}

async function openCamDialog() {
  $('cam-search').value = '';
  if (!capBlob) shareTargets = new Set(['status']);
  $('cam-dialog').hidden = false;
  renderCamList();
  await loadPeople();
  renderCamList();
}

function closeCamDialog() {
  $('cam-dialog').hidden = true;
}

function getOwnedChannels() {
  return (state.updates?.channels || []).filter((c) => c.canPost);
}

function renderCamList() {
  const body = $('cam-body');
  if (!body) return;
  body.textContent = '';

  const ownedChans = getOwnedChannels();

  if (!capBlob) {
    body.appendChild(el('div', 'nc-label', 'Create status'));
    const addAction = (title, sub, fn) => {
      const row = el('div', 'nc-row');
      const col = el('div', 'nc-text');
      col.append(el('div', 'nc-name', title), el('div', 'nc-sub', sub));
      row.appendChild(col);
      row.addEventListener('click', fn);
      body.appendChild(row);
    };
    addAction('✏️ Add text / voice status', 'Post a colored text, photo, video or voice update to My status', () => {
      closeCamDialog();
      openStatusComposer('personal');
    });
    if (ownedChans.length > 0) {
      addAction('📢 Add channel status', `Post a 24h status update to ${ownedChans.length === 1 ? ownedChans[0].name : `${ownedChans.length} owned channels`}`, () => {
        closeCamDialog();
        openStatusComposer('channel', ownedChans[0].jid);
      });
    }
    addAction('📷 Open camera', 'Take a photo or record video', () => { closeCamDialog(); openCapture(); });
    addAction('🖼️ Choose from gallery', 'Pick a photo or video from device', () => { closeCamDialog(); $('cap-file-gallery').click(); });
    addAction('👁️ View my posted statuses', 'See statuses you posted in the last 24h', openOwnStatuses);
    $('share-bar').hidden = true;
    return;
  }

  const q = ($('cam-search').value || '').trim().toLowerCase();
  const toggleRow = (key, title, sub, jid) => {
    const row = el('div', 'nc-row');
    if (jid) row.appendChild(createAvatar(jid, title, 'xs'));
    const col = el('div', 'nc-text');
    col.append(el('div', 'nc-name', title), el('div', 'nc-sub', sub));
    const radio = el('span', 'nc-radio' + (shareTargets.has(key) ? ' on' : ''));
    row.append(col, radio);
    row.addEventListener('click', () => {
      if (shareTargets.has(key)) shareTargets.delete(key);
      else shareTargets.add(key);
      radio.classList.toggle('on', shareTargets.has(key));
      updateShareBar();
    });
    body.appendChild(row);
  };

  body.appendChild(el('div', 'nc-label', 'Status'));
  if (!q || 'my status'.includes(q)) toggleRow('status', 'My status', 'Visible to your WhatsApp contacts (24h)', null);

  const matchingOwned = ownedChans.filter((c) => !q || (c.name || '').toLowerCase().includes(q));
  if (matchingOwned.length) {
    body.appendChild(el('div', 'nc-label', 'Channel status (24h)'));
    for (const ch of matchingOwned) {
      toggleRow(`chstatus:${ch.jid}`, `${ch.name || ch.jid.split('@')[0]}`, '24h Channel status update', ch.jid);
    }
    body.appendChild(el('div', 'nc-label', 'Post to channel feed'));
    for (const ch of matchingOwned) {
      toggleRow(ch.jid, ch.name || ch.jid.split('@')[0], 'Channel post', ch.jid);
    }
  }

  const chats = state.chats.filter((c) => !c.jid.endsWith('@newsletter') && (!q || (c.name || '').toLowerCase().includes(q)));
  if (chats.length) {
    body.appendChild(el('div', 'nc-label', 'Recent chats'));
    for (const c of chats.slice(0, 30)) toggleRow(c.jid, c.name || c.number, c.isGroup ? 'Group' : '+' + c.number, c.jid);
  }
  updateShareBar();
}

function updateShareBar() {
  const bar = $('share-bar');
  const count = shareTargets.size;
  bar.hidden = count === 0 || !capBlob;
  $('share-count').textContent = `${count} destination${count === 1 ? '' : 's'} selected`;
}

async function openOwnStatuses() {
  try {
    const r = await api('/api/status/mine');
    const items = r.items || [];
    if (!items.length) { toast('You have not posted any status in the last 24h'); return; }
    closeCamDialog();
    svItems = items;
    svSender = null;
    svIdx = 0;
    $('sv-name').textContent = 'My Status';
    $('sv-avatar').src = '';
    $('status-viewer').hidden = false;
    showStatusSlide();
  } catch (err) {
    toast(err.message || 'Could not load your statuses');
  }
}

function readAsBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1]);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
}

async function sendSharedMedia() {
  if (!capBlob || !shareTargets.size) return;
  const targets = [...shareTargets];
  const caption = ($('cap-caption').value || '').trim();
  const mime = capBlob.type || (capKind === 'video' ? 'video/mp4' : 'image/jpeg');
  $('share-send').disabled = true;
  toast('Sending…');
  try {
    const data = await readAsBase64(capBlob);
    for (const t of targets) {
      if (t === 'status') {
        await postJson('/api/status', { media: { mime, data }, text: caption });
      } else if (String(t).startsWith('chstatus:')) {
        const chJid = String(t).slice('chstatus:'.length);
        await postJson('/api/channel/status', { jid: chJid, media: { mime, data }, text: caption });
      } else {
        await postJson('/api/send', { jid: t, text: caption, media: { mime, data, fileName: capKind === 'video' ? 'video.mp4' : 'photo.jpg' } });
      }
    }
    capBlob = null;
    shareTargets.clear();
    $('cap-caption').value = '';
    closeCamDialog();
    toast('Sent successfully');
    callbacks.onStatusPosted();
  } catch (err) {
    toast(err.message || 'Failed to send');
  } finally {
    $('share-send').disabled = false;
  }
}

async function sendDirectStatusMedia() {
  if (!capBlob || !capStatusTarget) return;
  if (capBlob.size > 15 * 1024 * 1024) {
    toast('File is too large (max 15 MB)');
    return;
  }
  const target = capStatusTarget;
  const caption = ($('cap-caption').value || '').trim();
  const mime = capBlob.type || (capKind === 'video' ? 'video/mp4' : 'image/jpeg');
  const sendBtn = $('cap-send');
  if (sendBtn) sendBtn.disabled = true;
  toast(target.mode === 'channel' ? 'Posting channel status…' : 'Posting status…');
  try {
    const data = await readAsBase64(capBlob);
    if (target.mode === 'channel') {
      await postJson('/api/channel/status', { jid: target.jid, media: { mime, data }, text: caption });
      toast(`Channel status posted to ${target.name || 'channel'}`);
    } else {
      await postJson('/api/status', { media: { mime, data }, text: caption });
      toast('Status posted');
    }
    capBlob = null;
    capFileName = '';
    capStatusTarget = null;
    syncCapTargetPill();
    $('cap-caption').value = '';
    $('cap-preview').hidden = true;
    svStatusCache.clear();
    callbacks.onStatusPosted?.();
  } catch (err) {
    toast(err?.message || 'Failed to post status');
  } finally {
    if (sendBtn) sendBtn.disabled = false;
  }
}

async function sendDirectChatMedia() {
  if (!capBlob || !capDirectChatJid) return;
  if (capBlob.size > 15 * 1024 * 1024) {
    toast('File is too large (max 15 MB)');
    return;
  }
  const blob = capBlob;
  const kind = capKind === 'video' ? 'video' : 'image';
  const viewOnce = Boolean(capViewOnce);
  const jid = capDirectChatJid;
  const onSent = capDirectOnSent;
  const caption = ($('cap-caption').value || '').trim();
  const mime = blob.type || (kind === 'video' ? 'video/mp4' : 'image/jpeg');
  const fallbackName = kind === 'video' ? 'video.mp4' : 'photo.jpg';
  const fileName = capFileName || fallbackName;

  const replySnapshot = state.replyTo ? { ...state.replyTo } : null;
  const pendQuoted = replySnapshot ? {
    id: replySnapshot.isAbout ? null : (replySnapshot.id || null),
    pushName: replySnapshot.fromMe
      ? 'You'
      : ((!state.currentIsGroup && state.currentName) || replySnapshot.pushName || ''),
    sender: replySnapshot.sender || '',
    text: replySnapshot.text || '',
  } : null;
  const localUrl = viewOnce ? null : URL.createObjectURL(blob);
  const existingIds = new Set((state.memory || []).map((m) => m.id).filter(Boolean));
  const pend = {
    pending: true,
    inFlight: true,
    clientId: `pm-${Date.now()}-${++modalPendingSeq}`,
    jid,
    fromMe: true,
    text: caption,
    ts: Date.now(),
    status: 1,
    existingIds,
    ...(pendQuoted ? { quoted: pendQuoted } : {}),
    ...(viewOnce
      ? { viewOnce: { kind, opened: false, canView: false } }
      : { media: { kind, mime, fileName, localUrl } }),
  };

  // Immediately close preview & append optimistic bubble with clock tick (⏱)
  capBlob = null;
  capFileName = '';
  capDirectChatJid = null;
  capDirectOnSent = null;
  capViewOnce = false;
  syncCapViewOnceBtn();
  $('cap-caption').value = '';
  $('cap-preview').hidden = true;
  if (state.replyTo) {
    state.replyTo = null;
    const replyBar = $('reply-bar');
    if (replyBar) replyBar.hidden = true;
  }
  state.pending.push(pend);
  callbacks.onRenderMessages?.(true);

  try {
    const data = await readAsBase64(blob);
    const body = {
      jid,
      text: caption,
      media: { mime, data, fileName, ...(viewOnce ? { viewOnce: true } : {}) },
    };
    if (replySnapshot) {
      if (replySnapshot.isAbout) body.quotedAbout = replySnapshot.text;
      else if (replySnapshot.id) body.quotedMsgId = replySnapshot.id;
    }
    const res = await postJson('/api/send', body);
    pend.serverId = res?.id || null;
    pend.inFlight = false;
    if (res?.id && localUrl) registerSentLocalMedia(res.id, localUrl);
    onSent?.();
  } catch (err) {
    state.pending = state.pending.filter((p) => p !== pend);
    revokePendingMedia(pend);
    callbacks.onRenderMessages?.(false);
    toast(err.message || 'Failed to send media');
  }
}

async function openCapture() {
  if (!navigator.mediaDevices?.getUserMedia) {
    $('cap-file-camera').click();
    return;
  }
  $('cap-capture').hidden = false;
  setCapMode('photo');
  await startCapStream();
}

function closeCapture() {
  stopCapStream();
  $('cap-capture').hidden = true;
}

function setCapMode(mode) {
  capMode = mode;
  $('mode-photo').classList.toggle('on', mode === 'photo');
  $('mode-video').classList.toggle('on', mode === 'video');
}

async function startCapStream() {
  stopCapStream();
  try {
    capStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: capFacing } },
      audio: capMode === 'video',
    });
    $('cap-video').srcObject = capStream;
  } catch (_) {
    closeCapture();
    $('cap-file-camera').click();
  }
}

function stopCapStream() {
  if (capStream) { capStream.getTracks().forEach((t) => t.stop()); capStream = null; }
  const v = $('cap-video');
  if (v) v.srcObject = null;
}

function takePhoto() {
  const v = $('cap-video');
  if (!v.videoWidth) return;
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  c.toBlob((blob) => {
    if (!blob) return;
    closeCapture();
    showPreview(blob, 'image');
  }, 'image/jpeg', 0.9);
}

function toggleRecord() {
  const shutter = $('cap-shutter');
  if (capRecorder && capRecorder.state === 'recording') {
    capRecorder.stop();
    shutter.classList.remove('rec');
    return;
  }
  if (!capStream) return;
  capChunks = [];
  capRecorder = new MediaRecorder(capStream);
  capRecorder.ondataavailable = (ev) => { if (ev.data?.size) capChunks.push(ev.data); };
  capRecorder.onstop = () => {
    const blob = new Blob(capChunks, { type: capRecorder.mimeType || 'video/webm' });
    closeCapture();
    showPreview(blob, 'video');
  };
  capRecorder.start(250);
  shutter.classList.add('rec');
}

function showPreview(blob, kind) {
  capBlob = blob;
  capKind = kind;
  shareTargets = new Set(['status']);
  const box = $('cap-media');
  box.textContent = '';
  const url = URL.createObjectURL(blob);
  if (kind === 'video') {
    const v = document.createElement('video');
    v.src = url; v.controls = true; v.playsInline = true;
    box.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.src = url; img.alt = 'Preview';
    box.appendChild(img);
  }
  document.querySelectorAll('[data-edit-tool]').forEach((b) => { b.hidden = kind !== 'image'; });
  capViewOnce = false;
  syncCapViewOnceBtn();
  syncCapTargetPill();
  $('cap-preview').hidden = false;
}

/* ── Lightweight Canvas Photo Editor ────────────────────────────────────── */
let edImg = null, edStrokes = [], edItems = [], edHistory = [], edTool = 'draw', edColor = '#3b82f6', edDrawing = null;

function openPhotoEditor(tool) {
  if (!capBlob || capKind !== 'image') return;
  const img = new Image();
  img.onload = () => {
    edImg = img; edStrokes = []; edItems = []; edHistory = [];
    $('cap-edit').hidden = false;
    fitEditCanvas();
    setEditTool(tool || 'draw');
  };
  img.src = URL.createObjectURL(capBlob);
}

function fitEditCanvas() {
  const c = $('edit-canvas');
  const stage = $('edit-stage');
  const sw = stage.clientWidth - 16;
  const sh = stage.clientHeight - 16;
  const r = Math.min(sw / edImg.width, sh / edImg.height, 1);
  c.width = Math.round(edImg.width * r);
  c.height = Math.round(edImg.height * r);
  redrawEditCanvas();
  bindCanvasPointer(c);
}

function redrawEditCanvas() {
  const c = $('edit-canvas');
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.drawImage(edImg, 0, 0, c.width, c.height);
  for (const s of edStrokes) {
    ctx.strokeStyle = s.color; ctx.lineWidth = 4; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    s.pts.forEach((p, i) => i ? ctx.lineTo(p.x * c.width, p.y * c.height) : ctx.moveTo(p.x * c.width, p.y * c.height));
    ctx.stroke();
  }
  for (const it of edItems) {
    ctx.font = `${it.size}px -apple-system, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = it.color || '#fff';
    ctx.fillText(it.text, it.x * c.width, it.y * c.height);
  }
}

let pointerBound = false;
function bindCanvasPointer(c) {
  if (pointerBound) return;
  pointerBound = true;
  const pt = (ev) => {
    const r = c.getBoundingClientRect();
    return { x: (ev.clientX - r.left) / r.width, y: (ev.clientY - r.top) / r.height };
  };
  c.addEventListener('pointerdown', (ev) => {
    if (edTool !== 'draw') return;
    c.setPointerCapture(ev.pointerId);
    edHistory.push(JSON.stringify({ s: edStrokes, i: edItems }));
    edDrawing = { color: edColor, pts: [pt(ev)] };
    edStrokes.push(edDrawing);
    redrawEditCanvas();
  });
  c.addEventListener('pointermove', (ev) => {
    if (!edDrawing) return;
    edDrawing.pts.push(pt(ev));
    redrawEditCanvas();
  });
  c.addEventListener('pointerup', () => { edDrawing = null; });
}

function edUndo() {
  if (!edHistory.length) return;
  const prev = JSON.parse(edHistory.pop());
  edStrokes = prev.s; edItems = prev.i;
  redrawEditCanvas();
}

function setEditTool(tool) {
  edTool = tool;
  document.querySelectorAll('.edit-tabs [data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
  const panel = $('edit-panel');
  panel.textContent = '';
  if (tool === 'draw') {
    for (const col of ['#ffffff', '#3b82f6', '#ef4444', '#facc15', '#3b82f6', '#000000']) {
      const sw = el('button', 'sw' + (col === edColor ? ' on' : ''));
      sw.type = 'button'; sw.style.background = col;
      sw.addEventListener('click', () => { edColor = col; setEditTool('draw'); });
      panel.appendChild(sw);
    }
  } else if (tool === 'text') {
    const inp = el('input'); inp.placeholder = 'Type overlay text…';
    const add = el('button', 'chip', 'Add'); add.type = 'button';
    add.addEventListener('click', () => {
      const txt = inp.value.trim(); if (!txt) return;
      edHistory.push(JSON.stringify({ s: edStrokes, i: edItems }));
      edItems.push({ text: txt, x: 0.5, y: 0.5, size: 28, color: edColor });
      inp.value = '';
      redrawEditCanvas();
    });
    panel.append(inp, add);
  } else if (tool === 'emoji') {
    for (const emo of ['😂', '❤️', '🔥', '😎', '🎉', '💯', '🙏', '✨']) {
      const b = el('button', 'emo', emo); b.type = 'button';
      b.addEventListener('click', () => {
        edHistory.push(JSON.stringify({ s: edStrokes, i: edItems }));
        edItems.push({ text: emo, x: 0.5, y: 0.5, size: 42 });
        redrawEditCanvas();
      });
      panel.appendChild(b);
    }
  } else if (tool === 'crop') {
    panel.appendChild(el('span', 'hint', 'Image fits automatically — draw, add text, or tap ✓'));
  }
}

function commitPhotoEdit() {
  const c = $('edit-canvas');
  c.toBlob((blob) => {
    $('cap-edit').hidden = true;
    if (blob) showPreview(blob, 'image');
  }, 'image/jpeg', 0.92);
}

/* ── Status Composer Modal (Personal Status & Add Channel Status) ───────── */
const SC_COLORS = [
  '#2563eb', '#075E54', '#C92A4A', '#3B5BDB',
  '#7048E8', '#D97706', '#26353D', '#E64980',
];
const SC_FONTS = ['Sans', 'Serif', 'Bold', 'Mono', 'Script'];

let scMode = 'personal'; // 'personal' | 'channel'
let scTab = 'text'; // 'text' | 'media' | 'voice'
let scChannelJid = '';
let scBgColor = SC_COLORS[0];
let scFontIdx = 0;
let scQuestion = false;
let scVoiceStream = null;
let scVoiceRec = null;
let scVoiceChunks = [];
let scVoiceBlob = null;
let scVoiceUrl = '';
let scVoiceTimer = null;
let scVoiceSec = 0;

function scStopVoiceRecording(discard = false) {
  if (scVoiceTimer) { clearInterval(scVoiceTimer); scVoiceTimer = null; }
  if (scVoiceRec && scVoiceRec.state === 'recording') {
    try { scVoiceRec.stop(); } catch (_) {}
  }
  scVoiceRec = null;
  if (scVoiceStream) {
    scVoiceStream.getTracks().forEach((t) => t.stop());
    scVoiceStream = null;
  }
  $('sc-voice-rec-btn')?.classList.remove('recording');
  if (discard) {
    scVoiceBlob = null;
    if (scVoiceUrl) { URL.revokeObjectURL(scVoiceUrl); scVoiceUrl = ''; }
    const pv = $('sc-voice-preview');
    if (pv) { pv.src = ''; pv.hidden = true; }
    const rt = $('sc-voice-retake');
    if (rt) rt.hidden = true;
    scVoiceSec = 0;
    const tm = $('sc-voice-timer');
    if (tm) tm.textContent = '0:00';
    const hn = $('sc-voice-hint');
    if (hn) hn.textContent = 'Tap mic to record a voice status (up to 60s)';
  }
}

function scFmtSec(s) {
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function scRenderSwatches() {
  for (const id of ['sc-swatches', 'sc-voice-swatches']) {
    const box = $(id);
    if (!box) continue;
    box.textContent = '';
    for (const hex of SC_COLORS) {
      const btn = el('button', 'sc-swatch' + (hex === scBgColor ? ' on' : ''));
      btn.type = 'button';
      btn.style.background = hex;
      btn.title = hex;
      btn.setAttribute('aria-label', `Background color ${hex}`);
      btn.setAttribute('aria-checked', hex === scBgColor ? 'true' : 'false');
      btn.addEventListener('click', () => {
        scBgColor = hex;
        scSyncVisuals();
      });
      box.appendChild(btn);
    }
  }
}

function scSyncVisuals() {
  const textCanvas = $('sc-text-canvas');
  if (textCanvas) {
    textCanvas.style.background = scBgColor;
    textCanvas.className = `sc-text-canvas sc-font-${scFontIdx}`;
  }
  const voiceCanvas = $('sc-voice-canvas');
  if (voiceCanvas) voiceCanvas.style.background = scBgColor;
  const fontBtn = $('sc-font-btn');
  if (fontBtn) fontBtn.textContent = `Aa · ${SC_FONTS[scFontIdx] || 'Sans'}`;
  const qBtn = $('sc-question-btn');
  if (qBtn) {
    qBtn.hidden = scMode !== 'channel';
    qBtn.classList.toggle('active', scQuestion);
    qBtn.setAttribute('aria-pressed', scQuestion ? 'true' : 'false');
  }
  scRenderSwatches();
  scSyncFooter();
}

function scSelectedChannel() {
  const owned = getOwnedChannels();
  return owned.find((c) => c.jid === scChannelJid) || owned[0] || null;
}

function scRenderChannelPills() {
  const bar = $('sc-channel-bar');
  const box = $('sc-channel-pills');
  if (!bar || !box) return;
  const owned = getOwnedChannels();
  if (scMode !== 'channel' || !owned.length) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  if (!owned.some((c) => c.jid === scChannelJid)) scChannelJid = owned[0].jid;
  box.textContent = '';
  for (const ch of owned) {
    const pill = el('button', 'sc-ch-pill' + (ch.jid === scChannelJid ? ' on' : ''));
    pill.type = 'button';
    pill.append(
      createAvatar(ch.jid, ch.name || ch.jid.split('@')[0], 'xs'),
      el('span', 'sc-ch-pill-name', ch.name || ch.jid.split('@')[0])
    );
    pill.addEventListener('click', () => {
      scChannelJid = ch.jid;
      scRenderChannelPills();
      scSyncFooter();
    });
    box.appendChild(pill);
  }
}

function scSyncFooter() {
  const hint = $('sc-foot-hint');
  const send = $('sc-send');
  const ch = scSelectedChannel();
  if (hint) {
    if (scMode === 'channel') {
      hint.textContent = ch ? `Channel status · ${ch.name} (24h)` : 'No owned channels found';
    } else {
      hint.textContent = 'Visible to your WhatsApp contacts · 24h';
    }
  }
  if (send) {
    const hideSend = scTab === 'media';
    send.hidden = hideSend;
    const textVal = ($('sc-text-input')?.value || '').trim();
    const canSend = scMode === 'channel' ? Boolean(ch) : true;
    const hasContent = scTab === 'text' ? Boolean(textVal) : (scTab === 'voice' ? Boolean(scVoiceBlob) : false);
    send.disabled = !canSend || !hasContent;
  }
}

function scSetTab(tab) {
  scTab = tab;
  if (tab !== 'voice') scStopVoiceRecording(false);
  for (const t of ['text', 'media', 'voice']) {
    const b = $(`sc-tab-${t}`);
    const p = $(`sc-pane-${t}`);
    const on = t === tab;
    if (b) { b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); }
    if (p) p.hidden = !on;
  }
  scSyncFooter();
  if (tab === 'text') setTimeout(() => $('sc-text-input')?.focus(), 40);
}

export function closeStatusComposer() {
  scStopVoiceRecording(true);
  const modal = $('status-compose-modal');
  if (modal) modal.hidden = true;
}

export function openStatusComposer(mode = 'personal', channelJid = '') {
  const owned = getOwnedChannels();
  if (mode === 'channel' && !owned.length) {
    toast('You need to own or admin a WhatsApp Channel to post a channel status');
    return;
  }
  scMode = mode === 'channel' ? 'channel' : 'personal';
  scChannelJid = scMode === 'channel'
    ? (channelJid && owned.some((c) => c.jid === channelJid) ? channelJid : owned[0]?.jid || '')
    : '';
  scQuestion = false;
  scFontIdx = 0;
  scBgColor = SC_COLORS[0];
  scStopVoiceRecording(true);

  const inp = $('sc-text-input');
  if (inp) inp.value = '';
  const title = $('sc-title');
  if (title) title.textContent = scMode === 'channel' ? 'Add channel status' : 'Add status';
  const sub = $('sc-sub');
  if (sub) sub.textContent = scMode === 'channel' ? '24h update shown in followers’ Status tray' : 'Disappears after 24 hours';

  scRenderChannelPills();
  scSyncVisuals();
  scSetTab('text');

  const modal = $('status-compose-modal');
  if (modal) modal.hidden = false;
}

async function scToggleVoiceRecord() {
  const recBtn = $('sc-voice-rec-btn');
  if (scVoiceRec && scVoiceRec.state === 'recording') {
    scStopVoiceRecording(false);
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('Voice recording is not supported in this browser');
    return;
  }
  scStopVoiceRecording(true);
  try {
    scVoiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = MediaRecorder.isTypeSupported('audio/ogg; codecs=opus')
      ? 'audio/ogg; codecs=opus'
      : (MediaRecorder.isTypeSupported('audio/webm; codecs=opus') ? 'audio/webm; codecs=opus' : '');
    scVoiceChunks = [];
    scVoiceRec = mime ? new MediaRecorder(scVoiceStream, { mimeType: mime }) : new MediaRecorder(scVoiceStream);
    scVoiceRec.ondataavailable = (ev) => { if (ev.data?.size) scVoiceChunks.push(ev.data); };
    scVoiceRec.onstop = () => {
      if (scVoiceChunks.length) {
        scVoiceBlob = new Blob(scVoiceChunks, { type: scVoiceRec?.mimeType || mime || 'audio/webm' });
        if (scVoiceUrl) URL.revokeObjectURL(scVoiceUrl);
        scVoiceUrl = URL.createObjectURL(scVoiceBlob);
        const pv = $('sc-voice-preview');
        if (pv) { pv.src = scVoiceUrl; pv.hidden = false; }
        const rt = $('sc-voice-retake');
        if (rt) rt.hidden = false;
        const hn = $('sc-voice-hint');
        if (hn) hn.textContent = 'Voice status ready — preview or tap Send';
      }
      scSyncFooter();
    };
    scVoiceRec.start();
    scVoiceSec = 0;
    const tm = $('sc-voice-timer');
    if (tm) tm.textContent = '0:00';
    const hn = $('sc-voice-hint');
    if (hn) hn.textContent = 'Recording… tap mic again to stop';
    recBtn?.classList.add('recording');
    scVoiceTimer = setInterval(() => {
      scVoiceSec += 1;
      if (tm) tm.textContent = scFmtSec(scVoiceSec);
      if (scVoiceSec >= 60) scStopVoiceRecording(false);
    }, 1000);
  } catch (err) {
    scStopVoiceRecording(true);
    toast(err?.message || 'Could not access microphone');
  }
}

async function scSubmitStatus() {
  const sendBtn = $('sc-send');
  const ch = scSelectedChannel();
  if (scMode === 'channel' && !ch) {
    toast('Select a channel first');
    return;
  }
  const body = scMode === 'channel' ? { jid: ch.jid } : {};
  if (scTab === 'text') {
    const text = ($('sc-text-input')?.value || '').trim();
    if (!text) return;
    body.text = text;
    body.backgroundColor = scBgColor;
    body.font = scFontIdx;
    if (scMode === 'channel' && scQuestion) body.question = true;
  } else if (scTab === 'voice') {
    if (!scVoiceBlob) return;
    const data = await readAsBase64(scVoiceBlob);
    body.media = { mime: scVoiceBlob.type || 'audio/ogg; codecs=opus', data };
    body.backgroundColor = scBgColor;
  } else {
    return;
  }

  if (sendBtn) sendBtn.disabled = true;
  toast(scMode === 'channel' ? 'Posting channel status…' : 'Posting status…');
  try {
    const endpoint = scMode === 'channel' ? '/api/channel/status' : '/api/status';
    await postJson(endpoint, body);
    closeStatusComposer();
    toast(scMode === 'channel' ? `Channel status posted to ${ch.name}` : 'Status posted');
    svStatusCache.clear();
    callbacks.onStatusPosted?.();
  } catch (err) {
    toast(err?.message || 'Could not post status');
    scSyncFooter();
  }
}

function bindStatusComposer() {
  $('sc-close')?.addEventListener('click', closeStatusComposer);
  $('status-compose-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('status-compose-modal')) closeStatusComposer();
  });
  $('sc-tab-text')?.addEventListener('click', () => scSetTab('text'));
  $('sc-tab-media')?.addEventListener('click', () => scSetTab('media'));
  $('sc-tab-voice')?.addEventListener('click', () => scSetTab('voice'));
  $('sc-text-input')?.addEventListener('input', scSyncFooter);
  $('sc-font-btn')?.addEventListener('click', () => {
    scFontIdx = (scFontIdx + 1) % SC_FONTS.length;
    scSyncVisuals();
  });
  $('sc-question-btn')?.addEventListener('click', () => {
    scQuestion = !scQuestion;
    scSyncVisuals();
  });
  $('sc-pick-camera')?.addEventListener('click', () => {
    const ch = scSelectedChannel();
    capDirectChatJid = null;
    capDirectOnSent = null;
    capStatusTarget = scMode === 'channel' && ch
      ? { mode: 'channel', jid: ch.jid, name: ch.name }
      : { mode: 'personal' };
    closeStatusComposer();
    openCapture();
  });
  $('sc-pick-gallery')?.addEventListener('click', () => {
    const ch = scSelectedChannel();
    capDirectChatJid = null;
    capDirectOnSent = null;
    capStatusTarget = scMode === 'channel' && ch
      ? { mode: 'channel', jid: ch.jid, name: ch.name }
      : { mode: 'personal' };
    closeStatusComposer();
    $('cap-file-gallery')?.click();
  });
  $('sc-voice-rec-btn')?.addEventListener('click', scToggleVoiceRecord);
  $('sc-voice-retake')?.addEventListener('click', () => {
    scStopVoiceRecording(true);
    scSyncFooter();
  });
  $('sc-send')?.addEventListener('click', scSubmitStatus);
}

