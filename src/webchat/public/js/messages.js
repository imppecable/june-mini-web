// Keyed Message Thread, Stable Scroll Anchoring, Voice Player, Lightbox, Polls & Gestures

import { api, postJson } from './api.js';
import { $, el, fmtTime, fmtLastSeen, fmtWaLastSeen, fmtDuration, fmtBytes, dayLabel, senderColor, createAvatar, applyAvatarStatusRing, toast, isInteractiveTarget } from './dom.js';
import { iconHtml } from './icons.js';
import { appendInlineFormatted, setFormattedSingleLine, parseMediaPreview } from './format.js';
import { state, MY_EDIT_MS, MY_DELETE_MS, MEDIA_LABELS, saveLocalSet } from './state.js';

let callbacks = {
  onReply: () => {},
  onEdit: () => {},
  onForward: () => {},
  onInfo: () => {},
  onComposerUpdate: () => {},
  onOpenChat: () => {},
  onOpenStatus: () => {},
  onMessagesChanged: () => {},
  onToggleBlock: () => {},
};

// Keyed DOM cache for the active conversation — zero media flicker on updates!
const rowNodes = new Map(); // key -> { row, sig, mediaKey }
// Per-chat LRU cache (300 chats) + IndexedDB persistence so opening ANY chat renders in 0ms!
const threadCache = new Map(); // jid -> cached /api/messages snapshot
const THREAD_CACHE_MAX = 300;
const preloadedJids = new Set(); // tracks JIDs already warmed via /api/chats/preload this session
const prefetchInFlight = new Map(); // jid -> Promise
let preloadQueueRunning = false;
let pendingPreloadJids = [];

// Lightweight non-blocking IndexedDB thread cache so even a cold page reload opens chats in 0ms!
const IDB_NAME = 'june_web_threads_v1';
const IDB_STORE = 'threads';
let idbPromise = null;
const idbWriteQueue = new Map();
let idbFlushTimer = null;

function openThreadIdb() {
  if (idbPromise) return idbPromise;
  if (typeof indexedDB === 'undefined') {
    idbPromise = Promise.resolve(null);
    return idbPromise;
  }
  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'jid' });
          }
        } catch (_) {}
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
  return idbPromise;
}

function scheduleIdbFlush() {
  if (idbFlushTimer || idbWriteQueue.size === 0) return;
  idbFlushTimer = setTimeout(async () => {
    idbFlushTimer = null;
    const entries = Array.from(idbWriteQueue.entries());
    idbWriteQueue.clear();
    if (!entries.length) return;
    const db = await openThreadIdb();
    if (!db) return;
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      for (const [jid, snapshot] of entries) {
        try {
          store.put({
            jid,
            savedAt: Date.now(),
            snapshot: {
              ...snapshot,
              msgs: Array.isArray(snapshot.msgs) ? snapshot.msgs.slice(-60) : [],
            },
          });
        } catch (_) {}
      }
    } catch (_) {}
  }, 400);
}

export async function restorePersistentThreadCache() {
  const db = await openThreadIdb();
  if (!db) return 0;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        rows.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
        let restored = 0;
        for (const r of rows.slice(0, THREAD_CACHE_MAX)) {
          if (!r?.jid || !r?.snapshot || !Array.isArray(r.snapshot.msgs)) continue;
          if (!threadCache.has(r.jid)) {
            threadCache.set(r.jid, r.snapshot);
            restored++;
          }
        }
        resolve(restored);
      };
      req.onerror = () => resolve(0);
    } catch (_) {
      resolve(0);
    }
  });
}
// Local blob URLs for recently sent media/voice notes so optimistic -> confirmed swap has zero blink!
const sentMediaLocalUrls = new Map(); // serverId -> blobUrl
const SENT_LOCAL_MEDIA_MAX = 30;

export function registerSentLocalMedia(serverId, localUrl) {
  if (!serverId || !localUrl) return;
  const k = String(serverId);
  if (sentMediaLocalUrls.has(k)) sentMediaLocalUrls.delete(k);
  sentMediaLocalUrls.set(k, localUrl);
  while (sentMediaLocalUrls.size > SENT_LOCAL_MEDIA_MAX) {
    const oldestKey = sentMediaLocalUrls.keys().next().value;
    const oldUrl = sentMediaLocalUrls.get(oldestKey);
    sentMediaLocalUrls.delete(oldestKey);
    if (oldUrl && String(oldUrl).startsWith('blob:')) {
      try { URL.revokeObjectURL(oldUrl); } catch (_) {}
    }
  }
}

export function revokePendingMedia(pend) {
  const url = pend?.media?.localUrl;
  if (!url || !String(url).startsWith('blob:')) return;
  if (pend.serverId && sentMediaLocalUrls.get(String(pend.serverId)) === url) return;
  for (const v of sentMediaLocalUrls.values()) {
    if (v === url) return;
  }
  try { URL.revokeObjectURL(url); } catch (_) {}
}
let activeAudio = null; // ensures only one voice note plays at once
let activeVideoNote = null; // ensures only one circular video note plays at once
let unreadBelowCount = 0;
let businessIntroTimer = null;
let businessIntroJid = null;

export function triggerBusinessIntro(jid, isBusiness) {
  if (!isBusiness || !jid) {
    if (businessIntroTimer) { clearTimeout(businessIntroTimer); businessIntroTimer = null; }
    businessIntroJid = null;
    state.businessIntroActive = false;
    return;
  }
  if (businessIntroJid === jid) return;
  if (businessIntroTimer) { clearTimeout(businessIntroTimer); businessIntroTimer = null; }
  businessIntroJid = jid;
  state.businessIntroActive = true;
  renderPresence();
  businessIntroTimer = setTimeout(() => {
    businessIntroTimer = null;
    if (state.currentJid === jid) {
      state.businessIntroActive = false;
      renderPresence();
    }
  }, 2800);
}

export function resetBusinessIntro() {
  if (businessIntroTimer) { clearTimeout(businessIntroTimer); businessIntroTimer = null; }
  businessIntroJid = null;
  state.businessIntroActive = false;
}

function saveThreadCache(jid, snapshot, { persist = true } = {}) {
  if (!jid || !snapshot) return;
  if (threadCache.has(jid)) threadCache.delete(jid);
  threadCache.set(jid, snapshot);
  while (threadCache.size > THREAD_CACHE_MAX) {
    threadCache.delete(threadCache.keys().next().value);
  }
  if (persist) {
    idbWriteQueue.set(jid, snapshot);
    scheduleIdbFlush();
  }
}

function preloadEntryToSnapshot(entry) {
  if (!entry || !Array.isArray(entry.messages)) return null;
  return {
    msgs: entry.messages,
    hasMore: !!entry.hasMore,
    blocked: !!entry.blocked,
    isBusiness: !!entry.isBusiness,
    about: typeof entry.about === 'string' ? entry.about : '',
    suspended: !!entry.suspended,
    groupAnnounce: !!entry.groupAccess?.announce,
    groupAmAdmin: !!entry.groupAccess?.amAdmin,
    groupParticipantsPreview: String(entry.groupAccess?.participantsPreview || ''),
    groupCanSend: entry.groupAccess ? entry.groupAccess.canSend !== false : null,
    pinnedMessage: entry.pinnedMessage && entry.pinnedMessage.msgId ? entry.pinnedMessage : null,
    pendingRequestsCount: Number(entry.pendingRequestsCount) || 0,
    channelInfo: entry.channelInfo || null,
    presence: entry.presence || null,
    lastSeen: entry.lastSeen || null,
  };
}

// Client-side set of deleted message IDs the user chose to reveal in place.
const revealedDeletedIds = new Set();

export function hasRecoverableDeletedContent(m) {
  if (!m || !m.deleted) return false;
  const src = (m.recovered && typeof m.recovered === 'object') ? m.recovered : m;
  if (
    src.media ||
    src.viewOnce ||
    src.poll ||
    src.event ||
    (Array.isArray(src.contacts) && src.contacts.length) ||
    src.callLog ||
    src.groupInvite ||
    src.statusMention
  ) {
    return true;
  }
  const t = String(src.text || '').trim();
  if (!t) return false;
  if (/^(this message was deleted|you deleted this message|message deleted|· unsupported message ·)$/i.test(t)) {
    return false;
  }
  return true;
}

export function deletedRecoveryLabel(m) {
  const src = (m?.recovered && typeof m.recovered === 'object') ? m.recovered : m;
  const kind = src?.media?.kind || '';
  if (kind === 'sticker') return 'Recover sticker';
  if (kind === 'image') return 'Recover photo';
  if (kind === 'video') return src?.media?.ptv ? 'Recover video note' : 'Recover video';
  if (kind === 'audio') return src?.media?.ptt ? 'Recover voice note' : 'Recover audio';
  if (kind === 'document') return 'Recover document';
  if (src?.viewOnce) return 'Recover view once';
  if (src?.poll) return 'Recover poll';
  return 'Recover message';
}

function toggleRecoverDeleted(m) {
  const id = m?.id ? String(m.id) : '';
  if (!id) return;
  if (revealedDeletedIds.has(id)) revealedDeletedIds.delete(id);
  else revealedDeletedIds.add(id);
  lastMemorySig = '';
  renderMessages(false);
}

// Chronological message sort with sub-second arrival sequence + causal quote-order repair.
// Guarantees rapid bot replies (same WhatsApp 1-second timestamp) NEVER render above the command!
export function sortMessageDtos(list) {
  if (!Array.isArray(list) || list.length <= 1) return Array.isArray(list) ? list : [];
  const arr = list.slice().sort((a, b) => {
    const dt = (a?.ts || 0) - (b?.ts || 0);
    if (dt !== 0) return dt;
    const sa = Number(a?.seq) || 0;
    const sb = Number(b?.seq) || 0;
    if (sa > 0 && sb > 0 && sa !== sb) return sa - sb;
    return String(a?.id || '').localeCompare(String(b?.id || ''));
  });

  const MAX_QUOTE_SKEW_MS = 10000;
  const maxPasses = Math.min(arr.length, 48);
  for (let pass = 0; pass < maxPasses; pass++) {
    let moved = false;
    const pos = new Map();
    for (let i = 0; i < arr.length; i++) {
      const id = arr[i]?.id;
      if (id) pos.set(String(id), i);
    }
    for (let i = 0; i < arr.length; i++) {
      const m = arr[i];
      const qid = m?.quoted?.id ? String(m.quoted.id) : '';
      if (!qid || qid === String(m?.id || '')) continue;
      const pIdx = pos.get(qid);
      if (pIdx == null || pIdx <= i) continue;
      const parent = arr[pIdx];
      if (Math.abs((m.ts || 0) - (parent.ts || 0)) > MAX_QUOTE_SKEW_MS) continue;
      arr.splice(i, 1);
      arr.splice(pIdx, 0, m);
      moved = true;
      break;
    }
    if (!moved) break;
  }
  return arr;
}

function ingestPreloadedThreads(threads) {
  if (!threads || typeof threads !== 'object') return;
  for (const [jid, entry] of Object.entries(threads)) {
    const snap = preloadEntryToSnapshot(entry);
    if (!snap) continue;
    preloadedJids.add(jid);
    // Never overwrite a deeper (e.g. 200-msg) active/opened snapshot with a shallower 35-msg batch!
    const existing = threadCache.get(jid);
    if (existing && Array.isArray(existing.msgs) && existing.msgs.length > snap.msgs.length) {
      const mergedById = new Map();
      for (const m of existing.msgs) if (m?.id) mergedById.set(m.id, m);
      for (const m of snap.msgs) if (m?.id) mergedById.set(m.id, m);
      const mergedMsgs = sortMessageDtos(Array.from(mergedById.values()));
      saveThreadCache(jid, { ...existing, ...snap, msgs: mergedMsgs });
    } else {
      saveThreadCache(jid, snap);
    }
  }
}

async function drainPreloadQueue() {
  if (preloadQueueRunning) return;
  preloadQueueRunning = true;
  try {
    let wave = 0;
    while (pendingPreloadJids.length > 0) {
      const batchSize = wave === 0 ? 35 : 45;
      const batch = [];
      while (pendingPreloadJids.length > 0 && batch.length < batchSize) {
        const jid = pendingPreloadJids.shift();
        if (!jid || preloadedJids.has(jid)) continue;
        batch.push(jid);
      }
      if (!batch.length) continue;
      if (wave > 0) {
        await new Promise((r) => setTimeout(r, 260));
      }
      wave++;
      try {
        const r = await api(`/api/chats/preload?jids=${encodeURIComponent(batch.join(','))}&limit=35`);
        if (r?.threads) ingestPreloadedThreads(r.threads);
      } catch (_) {}
    }
  } finally {
    preloadQueueRunning = false;
  }
}

// Preload ALL chats in fast background waves so tapping any chat renders in 0ms!
export function preloadAllChatThreads(chatList = []) {
  if (!Array.isArray(chatList) || !chatList.length) return;
  const active = chatList.filter((c) => c?.jid && !c.archived).map((c) => c.jid);
  const archived = chatList.filter((c) => c?.jid && c.archived).map((c) => c.jid);
  const ordered = [...active, ...archived];
  const queuedSet = new Set(pendingPreloadJids);
  for (const jid of ordered) {
    if (preloadedJids.has(jid) || queuedSet.has(jid)) continue;
    pendingPreloadJids.push(jid);
    queuedSet.add(jid);
  }
  if (pendingPreloadJids.length > 0) {
    drainPreloadQueue();
  }
}

// Speculative touch/pointerdown prefetcher for any chat not yet in threadCache.
export function prefetchChatThread(jid) {
  if (!jid || threadCache.has(jid) || prefetchInFlight.has(jid)) return;
  const p = api(`/api/chats/preload?jids=${encodeURIComponent(jid)}&limit=35`)
    .then((r) => { if (r?.threads) ingestPreloadedThreads(r.threads); })
    .catch(() => {})
    .finally(() => { prefetchInFlight.delete(jid); });
  prefetchInFlight.set(jid, p);
}

export function hasCachedThread(jid) {
  return Boolean(jid && threadCache.has(jid));
}

export function hydrateCachedThread(jid) {
  const cached = threadCache.get(jid);
  if (!cached) return false;
  state.memory = cached.msgs.slice();
  state.hasMore = !!cached.hasMore;
  state.currentBlocked = !!cached.blocked;
  state.currentIsBusiness = !!cached.isBusiness;
  state.currentAbout = typeof cached.about === 'string' ? cached.about : '';
  state.currentSuspended = !!cached.suspended;
  state.groupAnnounce = !!cached.groupAnnounce;
  state.groupAmAdmin = !!cached.groupAmAdmin;
  state.groupParticipantsPreview = cached.groupParticipantsPreview || '';
  state.groupCanSend = cached.groupCanSend;
  state.pinnedMessage = cached.pinnedMessage || null;
  state.pendingRequestsCount = cached.pendingRequestsCount || 0;
  state.presence = cached.presence || null;
  state.lastSeen = cached.lastSeen || null;
  if (state.currentIsChannel && cached.channelInfo) {
    if (cached.channelInfo.name) state.currentName = cached.channelInfo.name;
    if (cached.channelInfo.subscribers > 0) state.channelSubscribers = cached.channelInfo.subscribers;
    state.channelCanPost = !!cached.channelInfo.canPost;
    state.readOnly = !state.channelCanPost;
  }
  if (state.currentIsBusiness) triggerBusinessIntro(jid, true);
  renderPresence();
  renderHeaderAbout();
  renderPinnedBanner();
  renderJoinRequestsBanner();
  callbacks.onComposerUpdate();
  renderMessages(true);
  return true;
}

export function renderThreadSkeleton() {
  const box = $('messages');
  if (!box || box.childNodes.length > 0) return;
  const wrap = el('div', 'msg-skeleton-wrap');
  for (const [me, w] of [[false, '56%'], [true, '42%'], [false, '68%']]) {
    const r = el('div', 'msg-skeleton-row' + (me ? ' me' : ''));
    const b = el('div', 'msg-skeleton-bubble');
    b.style.width = w;
    r.appendChild(b);
    wrap.appendChild(r);
  }
  box.appendChild(wrap);
}

/* ── Reaction Emoji Normalization (fixes monochrome U+2764 "❤" & duplicate hearts) ── */
const TEXT_DEFAULT_EMOJI_RE = /(?:(?![0-9#*])(?=\p{Emoji})(?!\p{Emoji_Presentation})(?!\p{Emoji_Component})\p{Emoji})(?!\uFE0F|[\u{1F3FB}-\u{1F3FF}])/gu;

function normalizeReactionEmoji(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  try {
    return s
      .replace(/\uFE0E/g, '')
      .replace(/([0-9#*])\u20E3/g, '$1\uFE0F\u20E3')
      .replace(TEXT_DEFAULT_EMOJI_RE, '$&\uFE0F')
      .replace(/\uFE0F+/g, '\uFE0F');
  } catch (_) {
    return s.replace(/\u2764(?!\uFE0F)/g, '\u2764\uFE0F').replace(/\u2665(?!\uFE0F)/g, '\u2665\uFE0F');
  }
}

function mergeNormalizedReactions(list) {
  const map = new Map();
  for (const r of (Array.isArray(list) ? list : [])) {
    if (!r || !r.emoji) continue;
    const cnt = Math.round(Number(r.count) || 0);
    if (cnt <= 0) continue;
    const em = normalizeReactionEmoji(String(r.emoji));
    if (!em) continue;
    const prev = map.get(em);
    map.set(em, {
      emoji: em,
      count: (prev ? prev.count : 0) + cnt,
      byMe: Boolean(r.byMe || prev?.byMe),
    });
  }
  return Array.from(map.values()).sort((a, b) => (b.count || 0) - (a.count || 0));
}

function applyOptimisticReaction(jid, msgId, emoji) {
  if (!msgId || state.currentJid !== jid) return null;
  const target = state.memory.find((x) => x.id === msgId) || state.history.find((x) => x.id === msgId);
  if (!target) return null;
  const prev = Array.isArray(target.reactions) ? target.reactions.map((r) => ({ ...r })) : [];
  const normEmoji = normalizeReactionEmoji(emoji);
  const next = mergeNormalizedReactions(prev).map((r) => ({ ...r }));
  if (state.currentIsChannel) {
    const mineIdx = next.findIndex((r) => r.byMe);
    if (mineIdx >= 0) {
      const prevEmo = next[mineIdx].emoji;
      next[mineIdx].byMe = false;
      next[mineIdx].count = Math.max(0, (Number(next[mineIdx].count) || 1) - 1);
      if (next[mineIdx].count <= 0) next.splice(mineIdx, 1);
      if (!normEmoji || normEmoji === prevEmo) {
        target.reactions = next;
        lastMemorySig = '';
        renderMessages(false);
        return () => { target.reactions = prev; lastMemorySig = ''; renderMessages(false); };
      }
    }
    if (normEmoji) {
      const idx = next.findIndex((r) => r.emoji === normEmoji);
      if (idx >= 0) {
        next[idx].count = (Number(next[idx].count) || 0) + 1;
        next[idx].byMe = true;
      } else {
        next.push({ emoji: normEmoji, count: 1, byMe: true });
      }
    }
  } else {
    const myKey = state.myNumber || 'me';
    const filtered = next.filter((r) => !r.byMe && !r.fromMe && r.sender !== 'me' && (!state.myNumber || !String(r.sender || '').includes(myKey)));
    if (normEmoji) {
      const idx = filtered.findIndex((r) => r.emoji === normEmoji);
      if (idx >= 0) {
        filtered[idx].count = (Number(filtered[idx].count) || 0) + 1;
        filtered[idx].byMe = true;
      } else {
        filtered.push({ emoji: normEmoji, sender: 'me', fromMe: true, count: 1, byMe: true });
      }
    }
    target.reactions = filtered;
    lastMemorySig = '';
    renderMessages(false);
    return () => { target.reactions = prev; lastMemorySig = ''; renderMessages(false); };
  }
  target.reactions = next;
  lastMemorySig = '';
  renderMessages(false);
  return () => { target.reactions = prev; lastMemorySig = ''; renderMessages(false); };
}

export function initMessages(cbs) {
  callbacks = { ...callbacks, ...cbs };
  bindScrollBehavior();
  bindInChatSearch();
  bindLightbox();
  bindAdminsModal();
  bindJoinRequestsModal();
  bindPinnedBanner();
  bindSelectBar();
  bindDeleteModal();
  bindPinModal();
  bindReactionsModal();
  bindGlobalDismiss();
}

function bindPinnedBanner() {
  const bar = $('pinned-msg-bar');
  if (!bar) return;
  const LONG_PRESS_MS = 420;

  const closePinnedMenu = () => {
    const menu = $('pinned-msg-menu');
    if (menu) menu.hidden = true;
  };

  const go = () => {
    closePinnedMenu();
    if (state.pinnedMessage?.msgId) jumpToMessage(state.pinnedMessage.msgId);
  };

  const unpin = async () => {
    const pm = state.pinnedMessage;
    if (!pm?.msgId || !state.currentJid) return;
    try {
      await postJson('/api/pin', { jid: state.currentJid, msgId: pm.msgId, pin: false });
      state.pinnedMessage = null;
      renderPinnedBanner();
      toast('Message unpinned');
    } catch (err) {
      toast(err?.message || 'Could not unpin message');
    }
  };

  // WhatsApp parity: the pinned banner carries no close button. Tap jumps to the
  // message; touch-and-hold (or right-click) slides a small menu down with
  // "Unpin" and "Go to message".
  const openPinnedMenu = () => {
    const menu = $('pinned-msg-menu');
    if (!menu) return;
    menu.innerHTML = '';
    const item = (label, fn) => {
      const b = el('button', 'menu-item');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.textContent = label;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        closePinnedMenu();
        fn();
      });
      menu.appendChild(b);
    };
    item('Unpin', () => { unpin(); });
    item('Go to message', () => { go(); });

    menu.hidden = false;
    const barRect = bar.getBoundingClientRect();
    const mw = menu.offsetWidth || 180;
    const mh = menu.offsetHeight || 80;
    let left = barRect.right - mw;
    if (left < 8) left = 8;
    if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
    let top = barRect.bottom + 6;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, barRect.top - mh - 6);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  };

  let pressTimer = null;
  let longPressed = false;
  let startX = 0;
  let startY = 0;
  const cancelPress = () => {
    if (pressTimer) clearTimeout(pressTimer);
    pressTimer = null;
  };

  bar.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    longPressed = false;
    startX = ev.clientX;
    startY = ev.clientY;
    cancelPress();
    pressTimer = setTimeout(() => {
      longPressed = true;
      try { navigator.vibrate?.(12); } catch (_) {}
      openPinnedMenu();
    }, LONG_PRESS_MS);
  });
  bar.addEventListener('pointermove', (ev) => {
    if (!pressTimer) return;
    if (Math.abs(ev.clientX - startX) > 8 || Math.abs(ev.clientY - startY) > 8) cancelPress();
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => bar.addEventListener(t, cancelPress));

  bar.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    openPinnedMenu();
  });

  bar.addEventListener('click', (ev) => {
    if (ev.target.closest('#pinned-msg-menu')) return;
    if (longPressed) { longPressed = false; return; }
    go();
  });
  bar.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); go(); }
    if (ev.key === 'ContextMenu') { ev.preventDefault(); openPinnedMenu(); }
  });

  document.addEventListener('click', (ev) => {
    const menu = $('pinned-msg-menu');
    if (!menu || menu.hidden) return;
    if (menu.contains(ev.target) || bar.contains(ev.target)) return;
    closePinnedMenu();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const menu = $('pinned-msg-menu');
    if (menu && !menu.hidden) closePinnedMenu();
  });
}

function updateSelectBarUI() {
  const n = state.selectedMsgIds.size;
  const countEl = $('select-count');
  if (countEl) countEl.textContent = `${n} selected`;
  for (const id of ['select-copy', 'select-star', 'select-fwd', 'select-del']) {
    const b = $(id);
    if (b) b.disabled = n === 0;
  }
}

export function setSelectMode(on) {
  state.selectMode = !!on;
  state.selectedMsgIds.clear();
  const box = $('messages');
  if (box) {
    box.classList.toggle('select-mode', state.selectMode);
    box.querySelectorAll('.msg-row.selected').forEach((r) => r.classList.remove('selected'));
  }
  updateSelectBarUI();
  callbacks.onComposerUpdate();
}

function toggleMessageSelected(id, rowEl) {
  if (!id) return;
  const key = String(id);
  if (state.selectedMsgIds.has(key)) {
    state.selectedMsgIds.delete(key);
    rowEl?.classList.remove('selected');
  } else {
    state.selectedMsgIds.add(key);
    rowEl?.classList.add('selected');
  }
  updateSelectBarUI();
}

function findCurrentMsgById(id) {
  const k = String(id);
  return state.memory.find((m) => String(m.id) === k) || state.history.find((m) => String(m.id) === k) || null;
}

async function copyToClipboard(text) {
  const str = String(text ?? '');
  if (!str) return false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch (_) {}
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch (_) {
    return false;
  }
}

function formatCopyStamp(ts) {
  const d = ts ? new Date(ts) : new Date();
  const mon = d.getMonth() + 1;
  const day = d.getDate();
  let h = d.getHours();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mon}/${day}, ${h}:${min} ${ampm}`;
}

function copySenderOf(m) {
  if (m.fromMe) {
    return state.meName || (state.myNumber ? '+' + state.myNumber : 'You');
  }
  if (!state.currentIsGroup && state.currentName) {
    return state.currentName;
  }
  if (m.pushName) return m.pushName;
  const num = String(m.sender || state.currentJid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  return num ? '+' + num : 'Unknown';
}

function copyBodyOf(m) {
  if (m.deleted) return 'This message was deleted';
  const txt = typeof m.text === 'string' ? m.text.trim() : '';
  if (txt) return txt;
  if (m.media) {
    if (m.media.kind === 'video' && m.media.ptv) return '[Video note]';
    if (m.media.kind === 'document' && m.media.fileName) return `[Document: ${m.media.fileName}]`;
    return `[${MEDIA_LABELS[m.media.kind] || 'Media'}]`;
  }
  if (m.poll?.name) return `[Poll: ${m.poll.name}]`;
  if (m.event?.name) return `[Event: ${m.event.name}]`;
  if (m.contacts?.length) {
    const names = m.contacts.map((c) => c.name || (c.phone ? '+' + c.phone : 'Contact')).join(', ');
    return `[Contact: ${names}]`;
  }
  if (m.callLog) return m.text || '[Call]';
  return '';
}

function formatSelectedMessagesForCopy(ids) {
  const idSet = new Set(ids.map(String));
  // Preserve exact chronological chat order (history -> memory)
  const ordered = [];
  const seen = new Set();
  for (const m of [...state.history, ...state.memory]) {
    const k = m?.id != null ? String(m.id) : '';
    if (!k || !idSet.has(k) || seen.has(k)) continue;
    seen.add(k);
    ordered.push(m);
  }
  ordered.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return ordered
    .map((m) => `[${formatCopyStamp(m.ts)}] ${copySenderOf(m)}: ${copyBodyOf(m)}`)
    .join('\n');
}

function bindSelectBar() {
  $('select-cancel')?.addEventListener('click', () => setSelectMode(false));

  $('select-copy')?.addEventListener('click', async () => {
    const ids = [...state.selectedMsgIds];
    if (!ids.length) return;
    const text = formatSelectedMessagesForCopy(ids);
    if (!text) {
      toast('Nothing to copy');
      return;
    }
    const ok = await copyToClipboard(text);
    setSelectMode(false);
    toast(ok ? (ids.length === 1 ? 'Message copied' : `Copied ${ids.length} messages`) : 'Copy unavailable');
  });

  $('select-star')?.addEventListener('click', async () => {
    const ids = [...state.selectedMsgIds];
    if (!ids.length || !state.currentJid) return;
    let ok = 0;
    for (const id of ids) {
      try {
        await postJson('/api/star', { jid: state.currentJid, msgId: id, star: true });
        ok++;
      } catch (_) {}
    }
    setSelectMode(false);
    toast(ok ? `Starred ${ok} message${ok === 1 ? '' : 's'}` : 'Could not star selected messages');
  });

  $('select-fwd')?.addEventListener('click', () => {
    const ids = [...state.selectedMsgIds];
    if (!ids.length) return;
    const first = findCurrentMsgById(ids[0]);
    setSelectMode(false);
    if (first) callbacks.onForward({ ...first, msgIds: ids, multiCount: ids.length });
  });

  $('select-del')?.addEventListener('click', () => {
    const ids = [...state.selectedMsgIds];
    if (!ids.length || !state.currentJid) return;
    const items = ids.map((id) => findCurrentMsgById(id) || { id });
    openDeleteModal(items, () => setSelectMode(false));
  });
}

let pendingDeleteItems = [];
let pendingDeleteAfter = null;

function closeDeleteModal() {
  const modal = $('delete-msg-modal');
  if (modal) modal.hidden = true;
  pendingDeleteItems = [];
  pendingDeleteAfter = null;
}

function canDeleteMsgForEveryone(m) {
  return !!(
    m &&
    m.id &&
    m.fromMe &&
    !m.deleted &&
    !m.pending &&
    (!m.ts || (Date.now() - m.ts < MY_DELETE_MS))
  );
}

function openDeleteModal(items, onDone = null) {
  const list = (Array.isArray(items) ? items : [items]).filter((x) => x && x.id);
  if (!list.length || !state.currentJid) return;
  pendingDeleteItems = list;
  pendingDeleteAfter = typeof onDone === 'function' ? onDone : null;

  const modal = $('delete-msg-modal');
  const titleEl = $('del-modal-title');
  const subEl = $('del-modal-sub');
  const everyoneBtn = $('del-for-everyone');
  const meBtn = $('del-for-me');
  if (!modal) return;

  const count = list.length;
  const allEveryone = list.every(canDeleteMsgForEveryone);
  if (titleEl) titleEl.textContent = count === 1 ? 'Delete message?' : `Delete ${count} messages?`;
  if (everyoneBtn) {
    everyoneBtn.hidden = !allEveryone;
    everyoneBtn.disabled = false;
  }
  if (meBtn) meBtn.disabled = false;
  if (subEl) {
    subEl.textContent = allEveryone
      ? 'You can delete this for everyone in the chat or just for yourself.'
      : 'This will remove it from your chat only.';
  }
  modal.hidden = false;
}

async function runDeleteSelection(everyone) {
  const jid = state.currentJid;
  const items = pendingDeleteItems.slice();
  const after = pendingDeleteAfter;
  if (!jid || !items.length) {
    closeDeleteModal();
    return;
  }
  const everyoneBtn = $('del-for-everyone');
  const meBtn = $('del-for-me');
  if (everyoneBtn) everyoneBtn.disabled = true;
  if (meBtn) meBtn.disabled = true;

  let ok = 0;
  let lastErr = '';
  const removedIds = new Set();
  for (const m of items) {
    try {
      await postJson('/api/delete', { jid, msgId: m.id, everyone: !!everyone });
      ok++;
      if (!everyone) removedIds.add(String(m.id));
    } catch (err) {
      lastErr = err?.message || 'Delete failed';
    }
  }
  closeDeleteModal();
  if (after) after();

  if (removedIds.size && state.currentJid === jid) {
    state.memory = state.memory.filter((x) => !removedIds.has(String(x.id)));
    state.history = state.history.filter((x) => !removedIds.has(String(x.id)));
    lastMemorySig = '';
    setThreadCache(jid, state.memory, state.hasMore);
    renderMessages({ stick: false, force: true });
  }
  if (ok) {
    toast(
      everyone
        ? (ok === 1 ? 'Deleted for everyone' : `Deleted ${ok} messages for everyone`)
        : (ok === 1 ? 'Deleted for you' : `Deleted ${ok} messages for you`)
    );
    loadMessages(true);
  } else {
    toast(lastErr || 'Could not delete message');
  }
}

function bindDeleteModal() {
  const modal = $('delete-msg-modal');
  if (!modal) return;
  $('del-cancel')?.addEventListener('click', closeDeleteModal);
  modal.addEventListener('click', (ev) => {
    if (ev.target === modal) closeDeleteModal();
  });
  $('del-for-everyone')?.addEventListener('click', () => runDeleteSelection(true));
  $('del-for-me')?.addEventListener('click', () => runDeleteSelection(false));
}

let pendingPinMsg = null;

function closePinModal() {
  const modal = $('pin-msg-modal');
  if (modal) modal.hidden = true;
  pendingPinMsg = null;
}

function openPinModal(m) {
  if (!m?.id || !state.currentJid) return;
  pendingPinMsg = m;
  const modal = $('pin-msg-modal');
  if (!modal) return;
  const def = modal.querySelector('input[name="pin-dur"][value="604800"]');
  if (def) def.checked = true;
  const btn = $('pin-confirm');
  if (btn) btn.disabled = false;
  modal.hidden = false;
}

async function unpinMessageDirect(m) {
  if (!m?.id || !state.currentJid) return;
  try {
    await postJson('/api/pin', { jid: state.currentJid, msgId: m.id, pin: false });
    if (state.pinnedMessage?.msgId === m.id) {
      state.pinnedMessage = null;
      renderPinnedBanner();
    }
    toast('Message unpinned');
  } catch (err) {
    toast(err?.message || 'Could not unpin message');
  }
}

function bindPinModal() {
  const modal = $('pin-msg-modal');
  if (!modal) return;
  $('pin-cancel')?.addEventListener('click', closePinModal);
  modal.addEventListener('click', (ev) => {
    if (ev.target === modal) closePinModal();
  });
  $('pin-confirm')?.addEventListener('click', async () => {
    const m = pendingPinMsg;
    const jid = state.currentJid;
    if (!m?.id || !jid) { closePinModal(); return; }
    const sel = modal.querySelector('input[name="pin-dur"]:checked');
    const time = Number(sel?.value || 604800);
    const btn = $('pin-confirm');
    if (btn) btn.disabled = true;
    try {
      await postJson('/api/pin', { jid, msgId: m.id, pin: true, time });
      state.pinnedMessage = {
        msgId: m.id,
        sender: m.fromMe ? 'You' : (m.pushName || ''),
        text: m.text || (m.media ? (MEDIA_LABELS[m.media.kind] || 'Media') : 'Pinned message'),
        ts: Date.now(),
        expiresTs: Date.now() + time * 1000,
      };
      renderPinnedBanner();
      closePinModal();
      toast('Message pinned');
    } catch (err) {
      if (btn) btn.disabled = false;
      toast(err?.message || 'Could not pin message');
    }
  });
}

export function resetThreadDom() {
  rowNodes.clear();
  unreadBelowCount = 0;
  queuedReload = false;
  queuedReloadForce = false;
  lastMemorySig = '';
  stopActiveAudio();
  closeMenus();
  const box = $('messages');
  if (box) box.textContent = '';
  const btn = $('scroll-bottom-btn');
  if (btn) btn.hidden = true;
  const badge = $('scroll-bottom-badge');
  if (badge) badge.hidden = true;
  state.channelSubscribers = 0;
  setHistoryStatus('');
}

function stopActiveAudio() {
  if (activeAudio) {
    try { activeAudio.pause(); } catch (_) {}
    activeAudio = null;
  }
  if (activeVideoNote) {
    try { activeVideoNote.pause(); } catch (_) {}
    activeVideoNote = null;
  }
}

export function combinedMessages() {
  const seen = new Set();
  const out = [];
  for (const m of [...state.history, ...state.memory]) {
    if (m.id && seen.has(m.id)) continue;
    if (m.id) seen.add(m.id);
    out.push(m);
  }
  return out;
}

function matchesPendingShape(p, m) {
  if (!m || !m.fromMe) return false;
  if (p.viewOnce) {
    return !!m.viewOnce && m.viewOnce.kind === p.viewOnce.kind && m.ts >= p.ts - 5000;
  }
  if (p.media) {
    return !!m.media &&
      m.media.kind === p.media.kind &&
      (m.text || '') === (p.text || '') &&
      m.ts >= p.ts - 5000;
  }
  return !m.media && !m.viewOnce && m.text === p.text && m.ts >= p.ts - 15000;
}

function pendingRows(all) {
  const now = Date.now();
  const next = [];
  for (const p of state.pending) {
    const expired = p.inFlight ? (now - p.ts >= 180000) : (now - p.ts >= 45000);
    let matched = false;
    if (!expired && p.jid === state.currentJid) {
      if (p.serverId) {
        matched = all.some((m) => m.id === p.serverId);
      } else {
        matched = all.some((m) => m.id && !(p.existingIds && p.existingIds.has(m.id)) && matchesPendingShape(p, m));
      }
    }
    if (expired || matched) {
      if (matched && p.media?.localUrl) {
        const hit = p.serverId
          ? all.find((m) => m.id === p.serverId)
          : all.find((m) => m.id && !(p.existingIds && p.existingIds.has(m.id)) && matchesPendingShape(p, m));
        if (hit?.id) registerSentLocalMedia(hit.id, p.media.localUrl);
      }
      revokePendingMedia(p);
    } else {
      next.push(p);
    }
  }
  state.pending = next;
  return state.pending.filter((p) => p.jid === state.currentJid);
}

/* ── Load Messages & Older History ──────────────────────────────────────── */
let lastMemorySig = '';
let queuedReload = false;
let queuedReloadForce = false;
const liveStatuses = new Map(); // msgId -> highest status seen via SSE (overlays stale in-flight fetches)

export function applyLiveStatusUpdate(jid, msgId, nextStatus) {
  if (!msgId || typeof nextStatus !== 'number') return false;
  const id = String(msgId);
  const prevCached = liveStatuses.get(id);
  if (prevCached == null || (nextStatus === 0 && prevCached !== 0) || nextStatus > prevCached) {
    liveStatuses.set(id, nextStatus);
    if (liveStatuses.size > 300) {
      liveStatuses.delete(liveStatuses.keys().next().value);
    }
  }
  // Keep cached threads in sync too so reopening a chat shows fresh ticks immediately
  const cached = jid ? threadCache.get(jid) : null;
  if (cached && Array.isArray(cached.msgs)) {
    for (const m of cached.msgs) {
      if (!m || m.id !== id || !m.fromMe) continue;
      if (m.status == null || (nextStatus === 0 && m.status !== 0) || nextStatus > m.status) {
        m.status = nextStatus;
      }
    }
  }
  if (!state.currentJid) return false;
  let patched = false;
  for (const list of [state.memory, state.history]) {
    if (!Array.isArray(list)) continue;
    for (const m of list) {
      if (!m || m.id !== id || !m.fromMe) continue;
      if (m.status == null || (nextStatus === 0 && m.status !== 0) || nextStatus > m.status) {
        m.status = nextStatus;
        patched = true;
      }
    }
  }
  if (patched) {
    lastMemorySig = '';
    renderMessages(false);
  }
  return patched;
}

// 0ms ZERO-ROUND-TRIP live message injector: appends incoming/outgoing SSE message DTO
// directly into both the preloaded thread cache AND the open conversation DOM!
export function applyLiveMessage(jid, msg) {
  if (!jid || !msg || !msg.id) return false;
  const id = String(msg.id);
  if (msg.fromMe) {
    const liveSt = liveStatuses.get(id);
    if (typeof liveSt === 'number' && (msg.status == null || liveSt > msg.status)) {
      msg = { ...msg, status: liveSt };
    }
  }
  const mergeIntoList = (list) => {
    const idx = list.findIndex((m) => m && m.id === id);
    if (idx >= 0) {
      const prevSeq = list[idx]?.seq || 0;
      list[idx] = { ...list[idx], ...msg, seq: msg.seq || prevSeq };
      return sortMessageDtos(list);
    }
    list.push(msg);
    return sortMessageDtos(list);
  };
  const cached = threadCache.get(jid);
  if (cached && Array.isArray(cached.msgs)) {
    const nextMsgs = mergeIntoList(cached.msgs.slice());
    saveThreadCache(jid, { ...cached, msgs: nextMsgs.slice(-200) });
  }
  if (jid !== state.currentJid) return false;
  state.memory = mergeIntoList(Array.isArray(state.memory) ? state.memory.slice() : []);
  lastMemorySig = '';
  renderMessages(false);
  // Mark incoming message read on WhatsApp in the background without refetching 200 messages!
  if (!msg.fromMe && !document.hidden) {
    postJson('/api/chat/read', { jid }).catch(() => {});
  }
  return true;
}

export function applyLiveMessageEdit(jid, msgId, text) {
  if (!jid || !msgId) return false;
  const id = String(msgId);
  const patchList = (list) => {
    let hit = false;
    for (const m of list || []) {
      if (m && m.id === id) {
        m.text = String(text || '');
        m.edited = true;
        hit = true;
      }
    }
    return hit;
  };
  const cached = threadCache.get(jid);
  if (cached && Array.isArray(cached.msgs) && patchList(cached.msgs)) {
    saveThreadCache(jid, cached);
  }
  if (jid !== state.currentJid) return false;
  const hitMem = patchList(state.memory);
  const hitHist = patchList(state.history);
  if (hitMem || hitHist) {
    lastMemorySig = '';
    renderMessages(false);
    return true;
  }
  return false;
}

export function applyLiveMessageDelete(jid, msgId) {
  if (!jid || !msgId) return false;
  const id = String(msgId);
  const patchList = (list) => {
    let hit = false;
    for (const m of list || []) {
      if (m && m.id === id) {
        // Snapshot captured text/media into m.recovered before masking the bubble
        // so the user can tap "Recover" immediately without waiting for a reload.
        if (!m.recovered) {
          const origText = typeof m.text === 'string' ? m.text.trim() : '';
          const isPlaceholder = !origText || /^(this message was deleted|you deleted this message|message deleted|· unsupported message ·)$/i.test(origText);
          if (m.media || m.viewOnce || m.poll || m.event || (Array.isArray(m.contacts) && m.contacts.length) || m.callLog || m.groupInvite || m.statusMention || !isPlaceholder) {
            m.recovered = {
              text: isPlaceholder ? '' : (m.text || ''),
              media: m.media || null,
              viewOnce: m.viewOnce || null,
              poll: m.poll || null,
              event: m.event || null,
              contacts: m.contacts || null,
              quoted: m.quoted || null,
              linkPreview: m.linkPreview || null,
              groupInvite: m.groupInvite || null,
              statusMention: m.statusMention || null,
              callLog: m.callLog || null,
              mentions: Array.isArray(m.mentions) ? m.mentions : [],
              mentionMap: m.mentionMap || null,
              forwarded: !!m.forwarded,
              channel: m.channel || null,
            };
          }
        }
        m.deleted = true;
        m.text = 'This message was deleted';
        m.media = null;
        hit = true;
      }
    }
    return hit;
  };
  const cached = threadCache.get(jid);
  if (cached && Array.isArray(cached.msgs) && patchList(cached.msgs)) {
    saveThreadCache(jid, cached);
  }
  if (jid !== state.currentJid) return false;
  const hitMem = patchList(state.memory);
  const hitHist = patchList(state.history);
  if (hitMem || hitHist) {
    lastMemorySig = '';
    renderMessages(false);
    return true;
  }
  return false;
}

export async function loadMessages(force = false) {
  if (!state.currentJid) return;
  if (state.loadingJid === state.currentJid) {
    // Never drop an SSE receipt/message refresh that arrives while a fetch is in flight;
    // run one trailing refresh as soon as the current request completes.
    queuedReload = true;
    if (force) queuedReloadForce = true;
    return;
  }
  const jid = state.currentJid;
  state.loadingJid = jid;
  queuedReload = false;
  queuedReloadForce = false;
  try {
    const reqLimit = String(jid).endsWith('@newsletter') ? 60 : 200;
    const r = await api(`/api/messages?jid=${encodeURIComponent(jid)}&limit=${reqLimit}`);
    if (jid !== state.currentJid) return;

    const msgs = r.messages || [];
    for (const m of msgs) {
      if (!m || !m.fromMe || !m.id) continue;
      const liveSt = liveStatuses.get(m.id);
      if (typeof liveSt === 'number' && (m.status == null || liveSt > m.status)) {
        m.status = liveSt;
      }
    }
    const blocked = !!r.blocked;
    const isBusiness = !!r.isBusiness;
    const suspended = !!r.suspended;
    const groupAnnounce = !!r.groupAccess?.announce;
    const groupAmAdmin = !!r.groupAccess?.amAdmin;
    const groupParticipantsPreview = String(r.groupAccess?.participantsPreview || '');
    const pinnedMessage = r.pinnedMessage && r.pinnedMessage.msgId ? r.pinnedMessage : null;
    const pendingRequestsCount = Number(r.pendingRequestsCount) || 0;
    const channelCanPost = !!(r.channelInfo && r.channelInfo.canPost);
    const sig = `${jid}|${blocked ? 1 : 0}|${isBusiness ? 1 : 0}|${suspended ? 1 : 0}|${groupAmAdmin ? 1 : 0}|${channelCanPost ? 1 : 0}|${pinnedMessage?.msgId || ''}|` + JSON.stringify(msgs);
    const unchanged = !force && sig === lastMemorySig && !state.pending.length;
    lastMemorySig = sig;
    state.memory = msgs;
    state.currentBlocked = blocked;
    state.currentIsBusiness = isBusiness;
    if (typeof r.about === 'string') state.currentAbout = r.about;
    state.currentSuspended = suspended;
    state.groupAnnounce = groupAnnounce;
    state.groupAmAdmin = groupAmAdmin;
    state.groupParticipantsPreview = groupParticipantsPreview;
    state.pinnedMessage = pinnedMessage;
    state.pendingRequestsCount = pendingRequestsCount;
    if (state.currentIsChannel) {
      if (r.channelInfo) {
        if (r.channelInfo.name) {
          state.currentName = r.channelInfo.name;
          const titleEl = $('chat-title');
          if (titleEl) titleEl.textContent = state.currentName;
        }
        if (typeof r.channelInfo.subscribers === 'number' && r.channelInfo.subscribers > 0) {
          state.channelSubscribers = r.channelInfo.subscribers;
        }
        state.channelCanPost = !!r.channelInfo.canPost;
      }
      state.readOnly = !state.channelCanPost;
    }
    if (!state.history.length) state.hasMore = !!r.hasMore;
    if (r.groupAccess) state.groupCanSend = r.groupAccess.canSend !== false;
    state.presence = r.presence || null;
    state.lastSeen = r.lastSeen || null;

    saveThreadCache(jid, {
      msgs,
      hasMore: !!r.hasMore,
      blocked,
      isBusiness,
      about: state.currentAbout || '',
      suspended,
      groupAnnounce,
      groupAmAdmin,
      groupParticipantsPreview,
      groupCanSend: r.groupAccess ? r.groupAccess.canSend !== false : state.groupCanSend,
      pinnedMessage,
      pendingRequestsCount,
      channelInfo: r.channelInfo || null,
      presence: r.presence || null,
      lastSeen: r.lastSeen || null,
    });

    if (isBusiness) triggerBusinessIntro(jid, true);
    renderPresence();
    renderHeaderAbout();
    renderPinnedBanner();
    renderJoinRequestsBanner();
    callbacks.onComposerUpdate();
    callbacks.onBlockSync?.(jid, blocked);
    if (!unchanged) renderMessages(true);
  } catch (_) {} finally {
    if (state.loadingJid === jid) state.loadingJid = null;
    if (queuedReload && state.currentJid === jid) {
      const nextForce = queuedReloadForce;
      queuedReload = false;
      queuedReloadForce = false;
      loadMessages(nextForce);
    }
  }
}

function formatFollowers(n) {
  const count = Number(n) || 0;
  if (count <= 0) return 'WhatsApp Channel';
  if (count >= 1000000) return `${(count / 1000000).toFixed(count >= 10000000 ? 0 : 1).replace(/\.0$/, '')}M followers`;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1).replace(/\.0$/, '')}K followers`;
  return `${count} ${count === 1 ? 'follower' : 'followers'}`;
}

function formatCompactCount(n) {
  const count = Number(n) || 0;
  if (count >= 1000000) return `${(count / 1000000).toFixed(count >= 10000000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(count);
}

export function applyLivePresence(payload) {
  if (!payload || !state.currentJid) return false;
  if (payload.jid && payload.jid !== state.currentJid) return false;
  let updated = false;
  if ('presence' in payload) {
    state.presence = payload.presence || null;
    updated = true;
  }
  if ('lastSeen' in payload && payload.lastSeen) {
    state.lastSeen = payload.lastSeen;
    updated = true;
  }
  if (typeof payload.about === 'string') {
    state.currentAbout = payload.about;
    renderHeaderAbout();
    updated = true;
  }
  if (updated) {
    const cached = threadCache.get(state.currentJid);
    if (cached) {
      cached.presence = state.presence;
      cached.lastSeen = state.lastSeen;
      if (typeof payload.about === 'string') cached.about = state.currentAbout;
    }
    renderPresence();
  }
  return updated;
}

export function renderHeaderAbout() {
  const pill = $('chat-about-pill');
  const txt = $('chat-about-text');
  if (!pill) return;
  const about = (!state.currentIsGroup && !state.currentIsChannel && !state.currentBlocked && typeof state.currentAbout === 'string')
    ? state.currentAbout.trim()
    : '';
  pill.hidden = !about;
  if (about) {
    if (txt) {
      if (txt.textContent !== about) txt.textContent = about;
    } else if (pill.textContent !== about) {
      pill.textContent = about;
    }
    pill.title = `Tap to reply to About: ${about}`;
  }
}

export function renderPresence() {
  const pc = $('chat-presence');
  if (!pc) return;
  let text = '';
  let cls = 'head-sub';
  if (state.currentIsGroup) {
    if (state.presence === 'composing') {
      text = 'typing…';
      cls = 'head-sub typing';
    } else if (state.presence === 'recording') {
      text = 'recording audio…';
      cls = 'head-sub typing';
    } else if (state.currentSuspended) {
      text = 'This group is suspended';
    } else if (state.groupAnnounce) {
      text = 'only admins can send messages';
    } else {
      text = state.groupParticipantsPreview || 'Group conversation';
    }
  } else if (state.currentIsChannel) {
    text = formatFollowers(state.channelSubscribers);
  } else if (state.currentBlocked) {
    text = '';
  } else if (state.presence === 'composing') {
    text = 'typing…';
    cls = 'head-sub typing';
  } else if (state.presence === 'recording') {
    text = 'recording audio…';
    cls = 'head-sub typing';
  } else if (state.currentIsBusiness && state.businessIntroActive) {
    text = 'Business Account';
  } else if (state.presence === 'available') {
    text = 'online';
    cls = 'head-sub online';
  } else if (state.lastSeen) {
    text = 'last seen ' + fmtWaLastSeen(state.lastSeen);
  } else if (state.currentIsBusiness) {
    text = 'Business Account';
  }
  pc.hidden = !text;
  if (pc.textContent !== text) pc.textContent = text;
  if (pc.className !== cls) pc.className = cls;
}

export function renderPinnedBanner() {
  const bar = $('pinned-msg-bar');
  const senderEl = $('pinned-msg-sender');
  const txt = $('pinned-msg-text');
  if (!bar || !txt) return;
  const pm = state.pinnedMessage;
  const show = !!(pm && pm.msgId);
  bar.hidden = !show;
  $('chat-view')?.classList.toggle('has-pinned', show);
  if (!show) return;
  const senderLabel = (state.currentIsGroup && pm.sender) ? `${pm.sender}: ` : '';
  if (senderEl) {
    senderEl.hidden = !senderLabel;
    if (senderEl.textContent !== senderLabel) senderEl.textContent = senderLabel;
  }
  const parsed = parseMediaPreview(pm.text || 'Pinned message');
  if (parsed.icon) {
    txt.textContent = '';
    const ico = el('span', 'quote-media-ico');
    ico.innerHTML = iconHtml(parsed.icon);
    const body = el('span');
    setFormattedSingleLine(body, parsed.text || 'Pinned message');
    txt.append(ico, body);
  } else {
    setFormattedSingleLine(txt, parsed.text || 'Pinned message');
  }
}

export function renderJoinRequestsBanner() {
  const bar = $('join-requests-bar');
  const txt = $('jr-count-text');
  if (!bar || !txt) return;
  const n = state.pendingRequestsCount || 0;
  const show = state.currentIsGroup && state.groupAmAdmin && !state.currentSuspended && n > 0 && !state.dismissedJoinBanners.has(state.currentJid);
  bar.hidden = !show;
  if (show) {
    txt.textContent = n === 1 ? '1 request to join. ' : `${n} requests to join. `;
  }
}

export function setHistoryStatus(text, isError = false) {
  const pill = $('history-pill');
  if (!pill) return;
  pill.hidden = !text;
  pill.classList.toggle('err', !!isError);
  const span = pill.querySelector('span');
  if (span) span.textContent = text || '';
}

export function loadOlder() {
  if (!state.currentJid || !state.hasMore) return Promise.resolve(false);
  if (state.olderPromise) return state.olderPromise;

  const jid = state.currentJid;
  const gen = state.historyGen;
  const all = combinedMessages();
  const oldest = all[0];
  if (!oldest || !oldest.ts) {
    state.hasMore = false;
    return Promise.resolve(false);
  }
  setHistoryStatus('Loading earlier messages…');
  state.olderPromise = (async () => {
    try {
      const url = `/api/messages?jid=${encodeURIComponent(jid)}&before=${oldest.ts}&beforeId=${encodeURIComponent(oldest.id || '')}&limit=100`;
      const r = await api(url);
      if (gen !== state.historyGen || jid !== state.currentJid) return false;
      const older = r.messages || [];
      // Tag every paged-in row: these are BACKFILL, not new arrivals. Without this
      // the scroll-down badge counted the whole page (e.g. "45") the moment you
      // scrolled up, which WhatsApp never does.
      for (const m of older) {
        if (m && typeof m === 'object') m.isHistory = true;
      }
      state.history = [...older, ...state.history];
      state.hasMore = !!r.hasMore && older.length > 0;
      state.historyFailures = 0;
      setHistoryStatus('');
      if (older.length) renderMessages(false);
      return older.length > 0;
    } catch (_) {
      state.historyFailures++;
      setHistoryStatus('Could not load older messages', true);
      return false;
    } finally {
      state.olderPromise = null;
    }
  })();
  return state.olderPromise;
}

export async function autoLoadInitialHistory() {
  const gen = state.historyGen;
  // Pull up to 2 older pages silently if the initial store only had a few items
  let pages = 0;
  while (gen === state.historyGen && state.hasMore && combinedMessages().length < 60 && pages < 2) {
    const ok = await loadOlder();
    if (!ok) break;
    pages++;
  }
}

async function requestRemoteHistory(btn) {
  if (!state.currentJid || state.fetchingRemoteHistory) return;
  const jid = state.currentJid;
  state.fetchingRemoteHistory = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Requesting from phone…';
  }
  try {
    await postJson('/api/chat/fetch-history', { jid, count: 50 });
    toast('Requested older messages from your phone');
    setTimeout(() => {
      if (state.currentJid === jid) {
        state.hasMore = true;
        loadOlder().finally(() => {
          state.fetchingRemoteHistory = false;
          renderMessages(false);
        });
      } else {
        state.fetchingRemoteHistory = false;
      }
    }, 2500);
  } catch (err) {
    state.fetchingRemoteHistory = false;
    toast(err.message || 'Could not request older messages');
    renderMessages(false);
  }
}

/* ── Keyed Message Reconciliation ───────────────────────────────────────── */
function rowSignature(m, cont) {
  const isJoinReqSys = !!(m.system && /requested to join\.$/i.test(String(m.text || '').trim()));
  return JSON.stringify([
    m.id || '', m.clientId || '', !!m.pending, m.text || '', m.status, m.edited, m.deleted, m.ts, m.sender || '', m.pushName || '',
    !!m.senderIsPush, m.senderPhone || '',
    m.memberLabel || '', m.avatarJid || '', m.mentionMap || null,
    m.reactions || null, m.poll || null, m.quoted?.id || '', m.quoted?.pushName || '',
    m.quoted?.mediaSeconds || 0, m.quoted?.mediaFileName || '',
    !!m.quoted?.viewOnce, cont, !!m.system, m.viewOnce || null,
    m.media?.kind || '', !!m.media?.ptv, !!m.media?.thumbnail, m.media?.size || 0, m.media?.pageCount || 0,
    !!m.forwarded, m.channel?.jid || '',
    m.event ? [m.event.name, m.event.startTime, m.event.location, !!m.event.isCanceled] : null,
    m.contacts ? m.contacts.map((c) => `${c.name}:${c.phone}`) : null,
    m.linkPreview ? [m.linkPreview.url, m.linkPreview.title, m.linkPreview.domain, !!m.linkPreview.thumbnail] : null,
    m.question ? [m.question.kind, m.question.questionText || '', m.question.responseText || '', m.question.targetMsgId || ''] : null,
    m.channelViews || 0,
    m.channelResponses || 0,
    m.channelForwards || 0,
    !!state.currentIsChannel,
    !!state.channelCanPost,
    m.statusMention ? [m.statusMention.posterLabel, m.statusMention.statusId, !!m.statusMention.thumbnail, !!m.statusMention.hasStatusMedia] : null,
    m.callLog ? [m.callLog.outcome, m.callLog.durationSecs || 0, !!m.callLog.isVideo, !!m.callLog.missed] : null,
    m.groupInvite ? [m.groupInvite.code, m.groupInvite.name, !!m.groupInvite.urlOnly, !!m.groupInvite.thumbnail] : null,
    isJoinReqSys && state.groupAmAdmin && !state.currentSuspended ? 1 : 0,
    !!m.recovered,
    m.recovered?.media?.kind || '',
    !!(m.deleted && m.id && revealedDeletedIds.has(String(m.id))),
  ]);
}

export function renderMessages(scrollToBottomIfNear = true) {
  const box = $('messages');
  if (!box) return;
  box.classList.toggle('is-channel-thread', !!state.currentIsChannel);

  const wasEmpty = box.children.length === 0 ||
    (box.children.length === 1 && box.firstElementChild?.classList.contains('msg-skeleton-wrap'));
  const distFromBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
  const nearBottom = wasEmpty || distFromBottom < 100;
  const prevScrollHeight = box.scrollHeight;
  const prevScrollTop = box.scrollTop;

  const all = combinedMessages();
  const pending = pendingRows(all);
  const items = [...all, ...pending];

  // Build ordered list of desired DOM nodes using keyed caching
  const desired = [];
  if (!state.currentIsChannel) {
    let e2e = box.querySelector('.e2e-notice');
    if (!e2e) {
      e2e = el('div', 'e2e-notice', '🔒 Messages are end-to-end encrypted through your linked WhatsApp session.');
    }
    desired.push(e2e);
  }

  if (!state.hasMore && items.length > 0 && state.connected && !state.currentIsChannel) {
    let fetchWrap = box.querySelector('.fetch-history-wrap');
    if (!fetchWrap) {
      fetchWrap = el('div', 'fetch-history-wrap');
      const btn = el('button', 'fetch-history-btn', 'Load older messages from phone');
      btn.type = 'button';
      btn.addEventListener('click', () => requestRemoteHistory(btn));
      fetchWrap.appendChild(btn);
    }
    const fbtn = fetchWrap.querySelector('.fetch-history-btn');
    if (fbtn) {
      fbtn.disabled = state.fetchingRemoteHistory;
      fbtn.textContent = state.fetchingRemoteHistory ? 'Requesting from phone…' : 'Load older messages from phone';
    }
    desired.push(fetchWrap);
  }

  if (!items.length) {
    let empty = box.querySelector('.list-empty');
    if (!empty) empty = el('div', 'list-empty', 'No messages yet in this chat.');
    desired.push(empty);
  } else {
    let prev = null;
    let lastDay = null;
    const sepByDay = new Map();
    for (const node of box.querySelectorAll('.date-sep')) {
      sepByDay.set(node.dataset.day, node);
    }

    let appendedNew = 0;
    for (const m of items) {
      const day = m.ts ? new Date(m.ts).toDateString() : null;
      if (day && day !== lastDay) {
        let sep = sepByDay.get(day);
        if (!sep) {
          sep = el('div', 'date-sep', dayLabel(m.ts));
          sep.dataset.day = day;
        }
        desired.push(sep);
        lastDay = day;
      }

      const cont = !!prev && !m.pending && !prev.pending &&
        !m.system && !prev.system &&
        prev.fromMe === m.fromMe &&
        (m.fromMe || (!!m.sender && prev.sender === m.sender)) &&
        !prev.media && !m.media && !prev.poll && !m.poll && !prev.viewOnce && !m.viewOnce &&
        (!m.ts || !prev.ts || m.ts - prev.ts < 10 * 60 * 1000);

      const key = m.id || m.clientId || ('pending-' + m.ts + '-' + (m.text || '').slice(0, 16));
      const sig = rowSignature(m, cont);
      let cached = rowNodes.get(key);

      if (!cached) {
        const row = buildMessageRow(m, cont);
        cached = { row, sig, mediaKey: m.media ? `${m.media.kind}|${m.id || m.clientId || ''}` : '' };
        rowNodes.set(key, cached);
        if (!wasEmpty && !m.fromMe && !m.history && !m.isHistory) appendedNew++;
      } else if (cached.sig !== sig) {
        // Patch in place if media didn't change (prevents audio/video/img reload!)
        const nextMediaKey = m.media ? `${m.media.kind}|${m.id || m.clientId || ''}` : '';
        if (cached.mediaKey && cached.mediaKey === nextMediaKey && !m.deleted) {
          patchMessageRowMeta(cached.row, m, cont);
          cached.sig = sig;
        } else {
          const fresh = buildMessageRow(m, cont);
          cached.row.replaceWith(fresh);
          cached.row = fresh;
          cached.sig = sig;
          cached.mediaKey = nextMediaKey;
        }
      }
      desired.push(cached.row);
      prev = m;
    }

    // WhatsApp parity: the bubble only counts REAL new arrivals while you're
    // reading further up. Paging history in (renderMessages(false)) must never
    // bump it — the chevron just appears, with no number.
    if (appendedNew > 0 && !nearBottom && scrollToBottomIfNear) {
      unreadBelowCount += appendedNew;
      updateScrollBottomBtn();
    }
  }

  // WhatsApp parity: show centered "You blocked this person/business. Tap to unblock." pill at bottom of thread.
  if (state.currentBlocked && !state.currentIsGroup && !state.currentIsChannel) {
    const label = state.currentIsBusiness
      ? 'You blocked this business. Tap to unblock.'
      : 'You blocked this person. Tap to unblock.';
    let blockedRow = box.querySelector('.blocked-sys-row');
    if (!blockedRow) {
      blockedRow = el('div', 'sys-row blocked-sys-row');
      const pill = el('button', 'sys-pill clickable', label);
      pill.type = 'button';
      pill.addEventListener('click', () => callbacks.onToggleBlock(false));
      blockedRow.appendChild(pill);
    } else {
      const pill = blockedRow.querySelector('.sys-pill');
      if (pill && pill.textContent !== label) pill.textContent = label;
    }
    desired.push(blockedRow);
  }

  // Reconcile children cleanly
  const desiredSet = new Set(desired);
  for (const child of Array.from(box.children)) {
    if (!desiredSet.has(child)) child.remove();
  }
  for (let i = 0; i < desired.length; i++) {
    const node = desired[i];
    const current = box.children[i];
    if (current !== node) box.insertBefore(node, current || null);
  }

  // Prune removed keys from cache
  const liveKeys = new Set(items.map((m) => m.id || m.clientId || ('pending-' + m.ts + '-' + (m.text || '').slice(0, 16))));
  for (const k of rowNodes.keys()) {
    if (!liveKeys.has(k)) rowNodes.delete(k);
  }

  // Stable scroll positioning — zero unexpected jumps
  if (wasEmpty || (scrollToBottomIfNear && nearBottom)) {
    box.scrollTop = box.scrollHeight;
    unreadBelowCount = 0;
  } else if (!scrollToBottomIfNear) {
    // Older history prepended: keep exact visual anchor
    const delta = box.scrollHeight - prevScrollHeight;
    if (delta > 0) box.scrollTop = prevScrollTop + delta;
  }
  updateScrollBottomBtn();
}

function patchMessageRowMeta(row, m, cont) {
  row.classList.toggle('cont', cont);
  const bubble = row.querySelector('.bubble');
  if (!bubble) return;

  if (state.currentIsChannel) {
    const oldBar = row.querySelector('.channel-action-bar');
    if (oldBar) oldBar.remove();
    if (!m.deleted) {
      row.appendChild(renderChannelActionBar(m, bubble));
    }
  } else {
    // Update reactions
    const oldRx = bubble.querySelector('.rx-row');
    if (oldRx) oldRx.remove();
    if (m.reactions && m.reactions.length && !m.deleted) {
      const metaEl = bubble.querySelector('.msg-meta');
      if (metaEl && metaEl.parentElement === bubble) {
        bubble.insertBefore(renderReactions(m), metaEl);
      } else {
        bubble.appendChild(renderReactions(m));
      }
    }
  }

  // Update caption text in place when a media message's caption is edited
  if (!m.deleted) {
    const oldTxt = bubble.querySelector('.msg-text');
    const newText = String(m.text || '');
    if (newText) {
      const nextTxt = el('div', 'msg-text');
      appendFormatted(nextTxt, newText, m.mentions);
      if (oldTxt) {
        oldTxt.replaceWith(nextTxt);
      } else {
        const metaEl = bubble.querySelector('.msg-meta');
        if (metaEl && metaEl.parentElement === bubble) {
          bubble.insertBefore(nextTxt, metaEl);
        } else {
          bubble.appendChild(nextTxt);
        }
      }
    } else if (oldTxt) {
      oldTxt.remove();
    }
  }

  // Update outgoing voice-note played state (mic badge turns blue on read)
  const vp = bubble.querySelector('.voice-player');
  if (vp && m.fromMe && (m.status >= 4)) {
    vp.classList.add('is-played');
  }

  // Update ticks, view count & edited tag
  const metaEl = bubble.querySelector('.msg-meta');
  if (metaEl) {
    metaEl.replaceWith(renderMeta(m));
  }
}

/* ── Build a Single Message Bubble ──────────────────────────────────────── */
function buildMessageRow(m, cont) {
  // Group system events ("~ user left.", "X joined", "X requested to join.", etc.) render as compact
  // centered pills in the middle of the chat — matching WhatsApp.
  if (m.system && !m.deleted) {
    const sysRow = el('div', 'sys-row');
    if (m.id) sysRow.dataset.msgId = m.id;
    const pill = el('span', 'sys-pill');
    const txt = String(m.text || '');
    pill.appendChild(document.createTextNode(txt));
    if (state.currentIsGroup && state.groupAmAdmin && !state.currentSuspended && /requested to join\.$/i.test(txt.trim())) {
      pill.appendChild(document.createTextNode(' '));
      const revBtn = el('button', 'sys-inline-link', 'Review request');
      revBtn.type = 'button';
      revBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openJoinRequestsModal();
      });
      pill.appendChild(revBtn);
    }
    sysRow.appendChild(pill);
    return sysRow;
  }

  const isChannel = !!state.currentIsChannel;
  const hasRealSender = !!m.sender && !String(m.sender).endsWith('@g.us');
  const showGroupAvatar = !isChannel && !m.fromMe && state.currentIsGroup && hasRealSender;
  const showSenderHeader = !isChannel && !m.fromMe && state.currentIsGroup && !cont && (hasRealSender || !!m.pushName);
  const sideCls = isChannel ? 'channel-post' : (m.fromMe ? 'me' : 'them');
  const row = el(
    'div',
    `msg-row ${sideCls}${cont && !isChannel ? ' cont' : ''}${showGroupAvatar ? ' has-group-av' : ''}${m.id && state.selectedMsgIds.has(String(m.id)) ? ' selected' : ''}`
  );
  if (m.id) row.dataset.msgId = m.id;

  // Multi-select checkbox (visible only when #messages.select-mode is active)
  if (m.id && !m.pending) {
    const chk = el('button', 'msg-select-chk');
    chk.type = 'button';
    chk.setAttribute('aria-label', 'Select message');
    chk.innerHTML = iconHtml('check');
    row.appendChild(chk);
    row.addEventListener('click', (ev) => {
      if (!state.selectMode) return;
      ev.preventDefault();
      ev.stopPropagation();
      toggleMessageSelected(m.id, row);
    }, true);
  }

  const origM = m;
  const isDeleted = !!origM.deleted;
  const canRecoverDeleted = isDeleted && hasRecoverableDeletedContent(origM);
  const isRecoveredDeleted = !!(canRecoverDeleted && origM.id && revealedDeletedIds.has(String(origM.id)));
  if (isRecoveredDeleted) {
    m = { ...origM, ...(origM.recovered && typeof origM.recovered === 'object' ? origM.recovered : {}), deleted: false };
  }

  const isStandaloneSticker = !!(
    m.media && m.media.kind === 'sticker' && !m.viewOnce && !m.text && !m.quoted && !m.forwarded && !m.deleted
  );
  const isQuotedSticker = !!(
    m.media && m.media.kind === 'sticker' && !m.viewOnce && !m.text && !m.deleted && !isStandaloneSticker
  );
  const isPtv = !!(
    m.media && m.media.kind === 'video' && m.media.ptv && !m.viewOnce && !m.deleted
  );
  const isStandalonePtv = !!(
    isPtv && !m.text && !m.quoted && !m.forwarded
  );
  const bubble = el(
    'div',
    'bubble' +
      (m.pending ? ' is-pending' : '') +
      (m.deleted ? ' deleted' : '') +
      (isRecoveredDeleted ? ' deleted-recovered' : '') +
      (m.notice ? ' notice-msg' : '') +
      (isStandaloneSticker ? ' sticker-bubble' : '') +
      (isQuotedSticker ? ' quoted-sticker-bubble' : '') +
      (isStandalonePtv ? ' ptv-bubble' : '')
  );
  attachSwipeReply(row, bubble, origM);

  if (isRecoveredDeleted) {
    const recBar = el('div', 'deleted-recovered-bar');
    const tag = el('span', 'deleted-recovered-tag');
    const ico = el('span', 'deleted-recovered-ico');
    ico.innerHTML = iconHtml('eye');
    tag.append(ico, document.createTextNode('Deleted · Recovered'));
    const hideBtn = el('button', 'deleted-hide-btn', 'Hide');
    hideBtn.type = 'button';
    hideBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      toggleRecoverDeleted(origM);
    });
    recBar.append(tag, hideBtn);
    bubble.appendChild(recBar);
  }

  if (showSenderHeader) {
    const colorKey = (hasRealSender ? (m.avatarJid || m.sender) : m.pushName) || '';
    const color = senderColor(colorKey);
    const senderFallback = hasRealSender
      ? (String(m.sender).endsWith('@s.whatsapp.net') ? '+' + m.sender.split('@')[0] : m.sender.split('@')[0])
      : '';
    const rawLabel = m.pushName || senderFallback;
    const senderLabel = (m.senderIsPush && rawLabel && !rawLabel.startsWith('~') && !rawLabel.startsWith('+'))
      ? `~ ${rawLabel}`
      : rawLabel;
    if (senderLabel) {
      const senderRow = el('div', 'msg-sender-row');
      const senderEl = el('span', 'msg-sender', senderLabel);
      senderEl.style.color = color;
      senderRow.appendChild(senderEl);
      if (m.memberLabel) {
        const tagEl = el('span', 'msg-member-tag', m.memberLabel);
        tagEl.style.setProperty('--tag-color', color);
        senderRow.appendChild(tagEl);
      }
      if (m.senderPhone && !isStandaloneSticker) {
        senderRow.appendChild(el('span', 'msg-sender-phone', m.senderPhone));
      }
      bubble.appendChild(senderRow);
    }
  }

  if (m.forwarded && !m.deleted) {
    const fwdEl = el('div', 'msg-fwd');
    const fwdIco = el('span', 'msg-fwd-ico');
    fwdIco.innerHTML = iconHtml('forwardSmall');
    fwdEl.append(fwdIco, document.createTextNode('Forwarded'));
    bubble.appendChild(fwdEl);
  }

  if (m.question && m.question.kind === 'reply' && !m.deleted) {
    bubble.appendChild(renderQuestionReplyBox(m.question));
  } else if (m.quoted && !m.deleted) {
    const q = el('div', 'quote-card');
    if (m.quoted.id && !String(m.quoted.id).startsWith('ABOUT-')) {
      q.addEventListener('click', (ev) => { ev.stopPropagation(); jumpToMessage(m.quoted.id); });
    } else {
      q.style.cursor = 'default';
    }
    const baseQName = m.quoted.pushName
      || (!state.currentIsGroup && state.currentName && m.quoted.sender && m.quoted.sender === state.currentJid ? state.currentName : '')
      || (m.quoted.sender || '').split('@')[0]
      || 'Message';
    const qNameLabel = m.quoted.statusReply ? `${baseQName} • Status` : baseQName;
    q.appendChild(el('div', 'quote-name', qNameLabel));
    const qText = el('div', 'quote-text');
    const parsedQ = parseMediaPreview(m.quoted.text || '', m.quoted.viewOnce ? 'viewonce' : m.quoted.mediaKind);
    const qIconName = m.quoted.viewOnce
      ? 'viewOnce'
      : ((!m.quoted.text || parsedQ.text !== String(m.quoted.text || '').trim()) ? parsedQ.icon : (m.quoted.mediaKind ? parsedQ.icon : ''));
    if (qIconName) {
      const ico = el('span', m.quoted.viewOnce ? 'quote-vo-ico' : 'quote-media-ico');
      ico.innerHTML = iconHtml(qIconName);
      qText.appendChild(ico);
    }
    const qBodyText = parsedQ.text
      || (m.quoted.mediaKind === 'audio' && m.quoted.mediaSeconds > 0 ? fmtDuration(m.quoted.mediaSeconds) : '')
      || (m.quoted.mediaKind === 'document' && m.quoted.mediaFileName ? m.quoted.mediaFileName : '')
      || MEDIA_LABELS[m.quoted.mediaKind]
      || (m.quoted.viewOnce ? 'View once' : '');
    const qBodySpan = el('span', 'quote-text-body');
    const qSingle = String(qBodyText || '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
    appendInlineFormatted(qBodySpan, qSingle, m.mentionMap, 0, { plainLinks: true });
    qText.appendChild(qBodySpan);
    q.appendChild(qText);
    bubble.appendChild(q);
  }

  if (m.poll && !m.deleted) {
    bubble.appendChild(renderPoll(m));
  } else if (m.event && !m.deleted) {
    bubble.appendChild(renderEventCard(m));
  } else if (m.contacts && m.contacts.length && !m.deleted) {
    bubble.appendChild(renderContactCard(m));
  } else if (m.callLog && !m.deleted) {
    bubble.classList.add('call-bubble');
    bubble.appendChild(renderCallLogCard(m));
  } else if (m.statusMention && !m.deleted) {
    bubble.appendChild(renderStatusMentionCard(m));
  } else if (m.groupInvite && !m.deleted) {
    bubble.appendChild(renderGroupInviteCard(m));
    if (!m.groupInvite.urlOnly && m.text) {
      bubble.appendChild(renderBodyText(m.text, m.mentionMap));
    }
  } else if (m.viewOnce && !m.deleted) {
    bubble.appendChild(renderViewOnce(m));
  } else if (m.media && m.media.kind === 'audio' && !m.deleted) {
    bubble.classList.add('voice-bubble');
    bubble.appendChild(renderVoicePlayer(m));
  } else if (isPtv) {
    bubble.appendChild(renderVideoNote(m));
    if (m.text) bubble.appendChild(renderBodyText(m.text, m.mentionMap));
  } else if (m.media && !m.deleted) {
    if (isStandaloneSticker && !m.pending) {
      const stStage = el('div', 'sticker-stage');
      stStage.appendChild(renderMedia(m));
      if (!isChannel) {
        const fwdBtn = el('button', 'sticker-fwd-btn');
        fwdBtn.type = 'button';
        fwdBtn.title = 'Forward sticker';
        fwdBtn.setAttribute('aria-label', 'Forward sticker');
        fwdBtn.innerHTML = iconHtml('forward');
        fwdBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          callbacks.onForward(m);
        });
        stStage.appendChild(fwdBtn);
      }
      bubble.appendChild(stStage);
    } else {
      bubble.appendChild(renderMedia(m));
    }
    if (m.text) bubble.appendChild(renderBodyText(m.text, m.mentionMap));
  } else {
    if (m.linkPreview && !m.deleted) {
      bubble.appendChild(renderLinkPreviewCard(m.linkPreview));
    }
    bubble.appendChild(renderBodyText(m.deleted ? 'This message was deleted' : (m.text || ''), m.deleted ? null : m.mentionMap));
    if (m.deleted && canRecoverDeleted) {
      const recBtn = el('button', 'deleted-recover-btn');
      recBtn.type = 'button';
      const recIco = el('span', 'deleted-recover-ico');
      recIco.innerHTML = iconHtml('eye');
      recBtn.append(recIco, el('span', '', deletedRecoveryLabel(origM)));
      recBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleRecoverDeleted(origM);
      });
      bubble.appendChild(recBtn);
    }
  }

  const embedsOwnMeta = (m.callLog && !m.deleted) || (m.media && m.media.kind === 'audio' && !m.deleted);
  if (!embedsOwnMeta) {
    bubble.appendChild(renderMeta(m));
  }

  if (m.question && m.question.kind === 'question' && !m.deleted) {
    const respLabel = m.channelResponses > 0
      ? `View responses (${formatCompactCount(m.channelResponses)})`
      : (state.channelCanPost ? 'View responses' : 'View question');
    const qFoot = el('button', 'question-footer-btn', respLabel);
    qFoot.type = 'button';
    qFoot.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openQuestionResponsesPopup(m);
    });
    bubble.appendChild(qFoot);
  }

  if (!isChannel && m.reactions && m.reactions.length && !m.deleted) {
    row.classList.add('has-reactions');
    bubble.appendChild(renderReactions(m));
  }

  if (m.groupInvite && m.groupInvite.code && !m.deleted) {
    const joinWrap = el('div', 'bubble-action-wrap');
    const joinBtn = el('button', 'bubble-action-btn', 'Join group');
    joinBtn.type = 'button';
    joinBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (joinBtn.disabled) return;
      joinBtn.disabled = true;
      joinBtn.textContent = 'Joining…';
      try {
        const res = await postJson('/api/group/join', { code: m.groupInvite.code });
        joinBtn.textContent = 'Joined';
        toast(`Joined ${res.name || m.groupInvite.name || 'group'}`);
        if (res.jid) {
          callbacks.onOpenChat(res.jid, res.name || m.groupInvite.name || 'Group', true);
        }
      } catch (err) {
        joinBtn.disabled = false;
        joinBtn.textContent = 'Join group';
        toast(err.message || 'Could not join group');
      }
    });
    joinWrap.appendChild(joinBtn);
    bubble.appendChild(joinWrap);
  } else if (m.channel && m.channel.jid && !m.deleted) {
    const chanWrap = el('div', 'bubble-action-wrap');
    const chanBtn = el('button', 'bubble-action-btn', 'View channel');
    chanBtn.type = 'button';
    chanBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      callbacks.onOpenChat(m.channel.jid, m.channel.name || 'Channel', false);
    });
    chanWrap.appendChild(chanBtn);
    bubble.appendChild(chanWrap);
  }

  // Desktop subtle chevron menu trigger
  if (!m.pending) {
    const menuBtn = el('button', 'bubble-hover-btn');
    menuBtn.type = 'button';
    menuBtn.title = 'Message options';
    menuBtn.setAttribute('aria-label', 'Message options');
    menuBtn.innerHTML = iconHtml('chevronDown');
    menuBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openMessageContext(origM, bubble);
    });
    bubble.appendChild(menuBtn);
  }

  attachLongPress(row, bubble, origM);
  if (showGroupAvatar) {
    if (!cont) {
      const av = createAvatar(m.avatarJid || m.sender, m.pushName || m.sender.split('@')[0], 'xxs');
      av.classList.add('msg-group-av');
      row.appendChild(av);
    } else {
      const spacer = el('div', 'msg-av-spacer');
      spacer.setAttribute('aria-hidden', 'true');
      row.appendChild(spacer);
    }
  }
  row.appendChild(bubble);
  if (isChannel && !m.deleted && !m.pending) {
    row.appendChild(renderChannelActionBar(m, bubble));
  }
  return row;
}

function appendTextBlock(parent, blockText, mentionMap = null) {
  const lines = blockText.split('\n');
  let i = 0;
  let needBreak = false;
  while (i < lines.length) {
    if (/^> /.test(lines[i])) {
      const quoteLines = [];
      while (i < lines.length && /^> /.test(lines[i])) {
        quoteLines.push(lines[i].slice(2));
        i++;
      }
      const qEl = el('div', 'wa-quote');
      quoteLines.forEach((ql, idx) => {
        if (idx > 0) qEl.appendChild(document.createElement('br'));
        appendInlineFormatted(qEl, ql, mentionMap);
      });
      parent.appendChild(qEl);
      needBreak = false;
    } else {
      const normalLines = [];
      while (i < lines.length && !/^> /.test(lines[i])) {
        normalLines.push(lines[i]);
        i++;
      }
      const joined = normalLines.join('\n');
      if (needBreak) parent.appendChild(document.createTextNode('\n'));
      appendInlineFormatted(parent, joined, mentionMap);
      needBreak = true;
    }
  }
}

function renderBodyText(text, mentionMap = null) {
  const wrap = el('div', 'msg-body');
  const s = String(text || '');
  if (!s) return wrap;
  const codeBlockRe = /```([\s\S]*?)```/g;
  let lastIdx = 0;
  let m;
  while ((m = codeBlockRe.exec(s)) !== null) {
    if (m.index > lastIdx) {
      appendTextBlock(wrap, s.slice(lastIdx, m.index), mentionMap);
    }
    const codeText = m[1].replace(/^\n/, '').replace(/\n$/, '');
    wrap.appendChild(el('pre', 'wa-codeblock', codeText));
    lastIdx = codeBlockRe.lastIndex;
  }
  if (lastIdx < s.length) {
    appendTextBlock(wrap, s.slice(lastIdx), mentionMap);
  }
  return wrap;
}

function renderLinkPreviewCard(lp) {
  const card = document.createElement('a');
  card.className = 'link-preview-card' + (lp.thumbnail ? ' has-thumb' : '');
  card.href = lp.url;
  card.target = '_blank';
  card.rel = 'noopener noreferrer';
  card.addEventListener('click', (ev) => ev.stopPropagation());

  if (lp.thumbnail) {
    const thumbWrap = el('div', 'lp-thumb-wrap');
    const img = document.createElement('img');
    img.className = 'lp-thumb';
    img.src = lp.thumbnail;
    img.alt = '';
    img.loading = 'lazy';
    thumbWrap.appendChild(img);
    card.appendChild(thumbWrap);
  }

  const body = el('div', 'lp-body');
  if (lp.title) body.appendChild(el('div', 'lp-title', lp.title));
  if (lp.description) body.appendChild(el('div', 'lp-desc', lp.description));
  if (lp.domain) body.appendChild(el('div', 'lp-domain', lp.domain));
  card.appendChild(body);
  return card;
}

function normQuestionText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

async function jumpToQuestionMessage(q) {
  if (!q) return;
  if (q.targetMsgId) {
    await jumpToMessage(q.targetMsgId);
    return;
  }
  const srv = q.serverQuestionId ? String(q.serverQuestionId) : '';
  const want = normQuestionText(q.questionText);
  const findTarget = () => {
    const all = combinedMessages();
    if (srv) {
      const bySrv = all.find((x) => x.serverId && String(x.serverId) === srv);
      if (bySrv) return bySrv.id;
    }
    if (want) {
      const exact = all.find((x) => x.question?.kind !== 'reply' && normQuestionText(x.text) === want);
      if (exact) return exact.id;
      const prefix = want.slice(0, 28);
      if (prefix.length >= 6) {
        const fuzzy = all.find((x) => x.question?.kind === 'question' && normQuestionText(x.text).includes(prefix))
          || all.find((x) => x.question?.kind !== 'reply' && normQuestionText(x.text).includes(prefix));
        if (fuzzy) return fuzzy.id;
      }
    }
    return null;
  };
  let targetId = findTarget();
  let tries = 0;
  while (!targetId && state.hasMore && tries < 6) {
    const ok = await loadOlder();
    if (!ok) break;
    targetId = findTarget();
    tries++;
  }
  if (!targetId) {
    toast('Original question not loaded in recent history');
    return;
  }
  await jumpToMessage(targetId);
}

function openQuestionResponsesPopup(qMsg) {
  const modal = $('rx-list-modal');
  const tabsEl = $('rx-list-tabs');
  const bodyEl = $('rx-list-body');
  if (!modal || !tabsEl || !bodyEl) return;

  rxModalState = { jid: state.currentJid, msgId: qMsg.id, data: null, tab: 'all', gen: ++rxModalState.gen };

  tabsEl.textContent = '';
  const head = el('div', 'qr-modal-title', qMsg.channelResponses > 0
    ? `Responses (${formatCompactCount(qMsg.channelResponses)})`
    : 'Question responses');
  tabsEl.appendChild(head);

  bodyEl.textContent = '';
  if (qMsg.text) {
    const qBox = el('div', 'qr-modal-question');
    qBox.append(el('span', 'qr-q-badge', '?'), el('span', '', qMsg.text));
    bodyEl.appendChild(qBox);
  }

  // Collect public replies in this channel that reference this question post
  const qSrv = qMsg.serverId ? String(qMsg.serverId) : '';
  const qNorm = normQuestionText(qMsg.text);
  const replies = combinedMessages().filter((x) => {
    if (!x || x.deleted || x.question?.kind !== 'reply') return false;
    if (x.question.targetMsgId && x.question.targetMsgId === qMsg.id) return true;
    if (qSrv && x.question.serverQuestionId && String(x.question.serverQuestionId) === qSrv) return true;
    if (qNorm && x.question.questionText && normQuestionText(x.question.questionText) === qNorm) return true;
    return false;
  });

  if (replies.length) {
    bodyEl.appendChild(el('div', 'qr-modal-section', `Replied in channel (${replies.length})`));
    for (const rep of replies) {
      const item = el('button', 'rx-list-row qr-modal-item');
      item.type = 'button';
      const col = el('div', 'rx-list-col');
      col.appendChild(el('div', 'rx-list-name', rep.question.responseText || 'Follower response'));
      if (rep.text) {
        col.appendChild(el('div', 'rx-list-sub', `Reply: ${rep.text} · ${fmtTime(rep.ts)}`));
      }
      item.appendChild(col);
      item.addEventListener('click', () => {
        closeReactionsPopup();
        jumpToMessage(rep.id);
      });
      bodyEl.appendChild(item);
    }
  }

  const noteText = state.channelCanPost
    ? 'WhatsApp keeps private follower responses on your primary phone. Open WhatsApp on your phone to view all responses and reply to new ones.'
    : 'Open this channel in WhatsApp on your phone to submit a response to this question.';
  bodyEl.appendChild(el('div', 'rx-ch-note', noteText));
  modal.hidden = false;
}

function renderQuestionReplyBox(q) {
  const box = el('div', 'question-reply-box clickable');
  box.setAttribute('role', 'button');
  box.tabIndex = 0;
  box.title = 'Jump to question';
  box.setAttribute('aria-label', 'Jump to question');
  const go = (ev) => {
    ev.stopPropagation();
    jumpToQuestionMessage(q);
  };
  box.addEventListener('click', go);
  box.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      go(ev);
    }
  });
  if (q.questionText) {
    const qHead = el('div', 'qr-question');
    const qTxt = el('span', 'qr-q-text');
    appendInlineFormatted(qTxt, q.questionText, null, 0, { plainLinks: true });
    qHead.append(el('span', 'qr-q-badge', '?'), qTxt);
    box.appendChild(qHead);
  }
  if (q.responseText) {
    const rEl = el('div', 'qr-response');
    appendInlineFormatted(rEl, q.responseText, null, 0, { plainLinks: true });
    box.appendChild(rEl);
  }
  return box;
}

function renderChannelActionBar(m, bubble) {
  const bar = el('div', 'channel-action-bar');
  const sorted = mergeNormalizedReactions(m.reactions);
  const total = sorted.reduce((acc, r) => acc + (Number(r.count) || 0), 0);
  const myRx = sorted.find((r) => r.byMe);

  if (total > 0) {
    const pill = el('button', 'channel-rx-pill' + (myRx ? ' has-mine' : ''));
    pill.type = 'button';
    pill.setAttribute('aria-label', `${total} reaction${total === 1 ? '' : 's'} — tap to view or react`);
    const emojisSpan = el('span', 'rx-emojis');
    for (const r of sorted.slice(0, 4)) {
      emojisSpan.appendChild(el('span', 'rx-em', r.emoji));
    }
    pill.appendChild(emojisSpan);
    pill.appendChild(el('span', 'rx-total', formatCompactCount(total)));
    pill.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openReactionsPopup(m);
    });
    bar.appendChild(pill);
  }

  // Quick react pill (+☺) so users can always react on any Channel post
  if (state.connected) {
    const reactBtn = el('button', 'channel-icon-btn channel-react-btn');
    reactBtn.type = 'button';
    reactBtn.title = 'React to update';
    reactBtn.setAttribute('aria-label', 'React to update');
    reactBtn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5s1.3 1.8 3.5 1.8 3.5-1.8 3.5-1.8"/><circle cx="9.2" cy="10" r=".8" fill="currentColor"/><circle cx="14.8" cy="10" r=".8" fill="currentColor"/></svg>';
    reactBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openMessageContext(m, bubble);
    });
    bar.appendChild(reactBtn);
  }

  const fwdCount = Number(m.channelForwards || 0);
  const fwdBtn = el('button', 'channel-icon-btn channel-fwd-btn' + (fwdCount > 0 ? ' has-count' : ''));
  fwdBtn.type = 'button';
  fwdBtn.title = fwdCount > 0 ? `${fwdCount.toLocaleString()} forwards — tap to forward` : 'Forward update';
  fwdBtn.setAttribute('aria-label', fwdBtn.title);
  fwdBtn.innerHTML = iconHtml('forward');
  if (fwdCount > 0) {
    fwdBtn.appendChild(el('span', 'ch-fwd-count', formatCompactCount(fwdCount)));
  }
  fwdBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    callbacks.onForward(m);
  });
  bar.appendChild(fwdBtn);
  return bar;
}

function renderMeta(m) {
  const meta = el('div', 'msg-meta');
  if (m.channelViews && m.channelViews > 0) {
    const views = el('span', 'msg-views');
    views.title = `${m.channelViews.toLocaleString()} views`;
    views.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.6"/></svg>';
    views.appendChild(el('span', '', formatCompactCount(m.channelViews)));
    meta.appendChild(views);
  }
  if (m.edited && !m.deleted) meta.appendChild(el('span', 'edited-tag', 'Edited'));
  meta.appendChild(document.createTextNode(fmtTime(m.ts)));
  if (m.fromMe && !m.deleted && !state.currentIsChannel && !m.callLog) {
    meta.appendChild(renderTicks(m.pending ? 1 : m.status));
  }
  return meta;
}

function renderTicks(status) {
  const span = el('span', 'ticks');
  if (status === 0) { span.classList.add('err'); span.innerHTML = iconHtml('alert'); span.title = 'Failed'; }
  else if (status === 1) { span.innerHTML = iconHtml('clock'); span.title = 'Sending'; }
  else if (status === 2 || status == null) { span.innerHTML = iconHtml('tick1'); span.title = 'Sent'; }
  else if (status === 3) { span.innerHTML = iconHtml('tick2'); span.title = 'Delivered'; }
  else { span.classList.add('read'); span.innerHTML = iconHtml('tick2'); span.title = 'Read'; }
  return span;
}

function renderReactions(m) {
  const row = el('div', 'rx-row');
  const sorted = mergeNormalizedReactions(m.reactions);
  if (!sorted.length) return row;

  const total = sorted.reduce((acc, r) => acc + (Number(r.count) || 0), 0);
  const topEmojis = sorted.slice(0, 3).map((r) => r.emoji);

  const pill = el('button', 'rx-pill');
  pill.type = 'button';
  pill.setAttribute('aria-label', `${total} reaction${total === 1 ? '' : 's'} — tap to view`);

  const emojisSpan = el('span', 'rx-emojis');
  for (const em of topEmojis) {
    emojisSpan.appendChild(el('span', 'rx-em', em));
  }
  pill.appendChild(emojisSpan);

  if (total > 1) {
    pill.appendChild(el('span', 'rx-total', String(total)));
  }

  pill.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openReactionsPopup(m);
  });
  row.appendChild(pill);
  return row;
}

/* ── Reactions Breakdown Popup (Who Reacted + Tap to Remove) ────────────── */
let rxModalState = { jid: null, msgId: null, data: null, tab: 'all', gen: 0 };

export function closeReactionsPopup() {
  const modal = $('rx-list-modal');
  if (modal) modal.hidden = true;
  rxModalState.jid = null;
  rxModalState.msgId = null;
  rxModalState.data = null;
}

function bindReactionsModal() {
  const modal = $('rx-list-modal');
  if (!modal) return;
  $('rx-list-close')?.addEventListener('click', closeReactionsPopup);
  modal.addEventListener('click', (ev) => {
    if (ev.target === modal) closeReactionsPopup();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !modal.hidden) closeReactionsPopup();
  });
}

async function openReactionsPopup(m) {
  if (!m?.id || !state.currentJid) return;
  const modal = $('rx-list-modal');
  const tabsEl = $('rx-list-tabs');
  const bodyEl = $('rx-list-body');
  if (!modal || !tabsEl || !bodyEl) return;

  const jid = state.currentJid;
  const msgId = String(m.id);
  const gen = ++rxModalState.gen;
  rxModalState = { jid, msgId, data: null, tab: 'all', gen };

  // Render quick preview tabs from bubble summary while fetching full reactor identities
  const previewSorted = mergeNormalizedReactions(m.reactions);
  const previewTotal = previewSorted.reduce((s, x) => s + (Number(x.count) || 0), 0);
  renderReactionTabs(tabsEl, previewTotal, previewSorted);
  bodyEl.textContent = '';
  bodyEl.appendChild(el('div', 'rx-list-loading', 'Loading reactions…'));
  modal.hidden = false;

  try {
    const res = await api(`/api/reactions?jid=${encodeURIComponent(jid)}&msgId=${encodeURIComponent(msgId)}`);
    if (gen !== rxModalState.gen || modal.hidden) return;
    rxModalState.data = res;
    if (!res.total) {
      closeReactionsPopup();
      return;
    }
    renderReactionsPopupContent();
  } catch (err) {
    if (gen !== rxModalState.gen || modal.hidden) return;
    bodyEl.textContent = '';
    bodyEl.appendChild(el('div', 'rx-list-loading', err?.message || 'Could not load reactions'));
  }
}

function renderReactionTabs(tabsEl, total, counts) {
  tabsEl.textContent = '';
  const allBtn = el('button', 'rx-tab' + (rxModalState.tab === 'all' ? ' active' : ''));
  allBtn.type = 'button';
  allBtn.setAttribute('role', 'tab');
  allBtn.setAttribute('aria-selected', rxModalState.tab === 'all' ? 'true' : 'false');
  allBtn.append(el('span', '', 'All'), el('span', 'rx-tab-n', String(total)));
  allBtn.addEventListener('click', () => {
    rxModalState.tab = 'all';
    if (rxModalState.data) renderReactionsPopupContent();
  });
  tabsEl.appendChild(allBtn);

  for (const c of (counts || [])) {
    const active = rxModalState.tab === c.emoji;
    const btn = el('button', 'rx-tab' + (active ? ' active' : ''));
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.append(el('span', 'rx-tab-em', c.emoji), el('span', 'rx-tab-n', String(c.count)));
    btn.addEventListener('click', () => {
      rxModalState.tab = c.emoji;
      if (rxModalState.data) renderReactionsPopupContent();
    });
    tabsEl.appendChild(btn);
  }
}

function renderReactionsPopupContent() {
  const tabsEl = $('rx-list-tabs');
  const bodyEl = $('rx-list-body');
  const d = rxModalState.data;
  if (!tabsEl || !bodyEl || !d) return;

  // Reset tab to 'all' if filtered emoji disappeared
  if (rxModalState.tab !== 'all' && !(d.counts || []).some((c) => c.emoji === rxModalState.tab)) {
    rxModalState.tab = 'all';
  }
  renderReactionTabs(tabsEl, d.total, d.counts);

  bodyEl.textContent = '';
  if (d.isChannel) {
    const countsList = rxModalState.tab === 'all'
      ? (d.counts || [])
      : (d.counts || []).filter((c) => c.emoji === rxModalState.tab);
    if (!countsList.length) {
      bodyEl.appendChild(el('div', 'rx-list-loading', 'No reactions'));
      return;
    }
    for (const c of countsList) {
      const row = el('button', 'rx-list-row' + (c.byMe ? ' is-me' : ''));
      row.type = 'button';
      const emBadge = el('span', 'rx-list-emoji rx-ch-big', c.emoji);
      const col = el('div', 'rx-list-col');
      col.appendChild(el('div', 'rx-list-name', `${Number(c.count || 0).toLocaleString()} reaction${Number(c.count) === 1 ? '' : 's'}`));
      col.appendChild(el('div', 'rx-list-sub', c.byMe ? 'You reacted · Tap to remove' : 'Tap to react with this emoji'));
      row.append(emBadge, col);
      row.addEventListener('click', async () => {
        row.disabled = true;
        const nextEmo = c.byMe ? '' : c.emoji;
        const rollback = applyOptimisticReaction(rxModalState.jid, rxModalState.msgId, nextEmo);
        try {
          await postJson('/api/react', { jid: rxModalState.jid, msgId: rxModalState.msgId, emoji: nextEmo });
          loadMessages(true);
          const updated = await api(`/api/reactions?jid=${encodeURIComponent(rxModalState.jid)}&msgId=${encodeURIComponent(rxModalState.msgId)}`);
          if (!updated?.total) { closeReactionsPopup(); return; }
          rxModalState.data = updated;
          renderReactionsPopupContent();
        } catch (err) {
          rollback?.();
          row.disabled = false;
          toast(err?.message || 'Could not update reaction');
        }
      });
      bodyEl.appendChild(row);
    }
    bodyEl.appendChild(el('div', 'rx-ch-note', 'Channel followers\u2019 names are private.'));
    return;
  }

  const list = rxModalState.tab === 'all'
    ? (d.reactors || [])
    : (d.reactors || []).filter((r) => r.emoji === rxModalState.tab);

  if (!list.length) {
    bodyEl.appendChild(el('div', 'rx-list-loading', 'No reactions'));
    return;
  }

  for (const r of list) {
    const row = el('button', 'rx-list-row' + (r.fromMe ? ' is-me' : ''));
    row.type = 'button';

    const av = createAvatar(r.jid || (r.fromMe ? 'me' : 'user'), r.name || 'User', 'sm');
    if (r.hasStatus && !r.fromMe && r.jid) {
      applyAvatarStatusRing(av, {
        hasStatus: true,
        count: r.statusCount,
        unread: r.statusUnread,
        viewed: !!r.statusViewed,
        segments: r.statusSegments,
      });
      av.title = `View ${r.name || 'User'}'s status`;
      av.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeReactionsPopup();
        callbacks.onOpenStatus?.({ sender: r.jid, name: r.name });
      });
    }
    row.appendChild(av);

    const col = el('div', 'rx-list-col');
    const title = r.fromMe ? 'You' : (r.isPush && r.name && !r.name.startsWith('~') && !r.name.startsWith('+') ? `~ ${r.name}` : (r.name || 'Participant'));
    col.appendChild(el('div', 'rx-list-name', title));
    if (r.fromMe) {
      col.appendChild(el('div', 'rx-list-sub', 'Tap to remove'));
    } else if (r.phone) {
      col.appendChild(el('div', 'rx-list-sub', r.phone));
    }
    row.appendChild(col);

    row.appendChild(el('span', 'rx-list-emoji', r.emoji));

    if (r.fromMe) {
      row.addEventListener('click', async () => {
        row.disabled = true;
        try {
          await postJson('/api/react', { jid: rxModalState.jid, msgId: rxModalState.msgId, emoji: '' });
          loadMessages(true);
          // Refresh popup or close if no reactions remain
          const updated = await api(`/api/reactions?jid=${encodeURIComponent(rxModalState.jid)}&msgId=${encodeURIComponent(rxModalState.msgId)}`);
          if (!updated.total) {
            closeReactionsPopup();
          } else {
            rxModalState.data = updated;
            renderReactionsPopupContent();
          }
        } catch (err) {
          row.disabled = false;
          toast(err?.message || 'Could not remove reaction');
        }
      });
    } else if (r.jid && r.jid !== 'unknown' && !r.jid.endsWith('@g.us') && r.jid !== state.currentJid) {
      row.addEventListener('click', () => {
        closeReactionsPopup();
        callbacks.onOpenChat?.(r.jid, r.name || r.phone, false);
      });
    }
    bodyEl.appendChild(row);
  }
}

/* ── Media, Lightbox & Custom Voice Note Player ─────────────────────────── */
function renderViewOnce(m) {
  const vo = m.viewOnce || {};
  const opened = !!vo.opened;
  const canView = !!vo.canView && !opened && !!m.media;
  const label = opened
    ? 'Opened'
    : (MEDIA_LABELS[vo.kind] || 'View once');

  const btn = el(
    'button',
    'view-once-pill' + (opened ? ' opened' : '') + (canView ? ' playable' : '')
  );
  btn.type = 'button';
  const ico = el('span', 'view-once-ico');
  ico.innerHTML = iconHtml(opened ? 'viewOnceOpened' : 'viewOnce');
  const txt = el('span', 'view-once-label', label);
  btn.append(ico, txt);

  if (canView) {
    btn.title = `Tap to open view-once ${label.toLowerCase()}`;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const src = mediaUrl(m);
      if (vo.kind === 'video') openLightbox('video', src, '');
      else if (vo.kind === 'audio') {
        const audio = new Audio(src);
        audio.play().catch(() => toast('Could not play view-once voice message'));
      } else {
        openLightbox('image', src, '');
      }
    });
  } else if (!opened) {
    btn.title = 'View once — open on your phone';
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      toast('View once messages can only be opened on your phone');
    });
  } else {
    btn.disabled = true;
  }
  return btn;
}

function mediaUrl(m) {
  if (m.media?.localUrl) return m.media.localUrl;
  if (m.id && sentMediaLocalUrls.has(String(m.id))) return sentMediaLocalUrls.get(String(m.id));
  const jid = m.mediaJid || state.currentJid;
  return `/api/media?jid=${encodeURIComponent(jid)}&id=${encodeURIComponent(m.id)}`;
}

function renderVideoNote(m) {
  const wrap = el('div', 'ptv-wrap');
  const circle = el('div', 'ptv-circle');
  circle.setAttribute('role', 'button');
  circle.setAttribute('tabindex', '0');
  circle.setAttribute('aria-label', 'Play video note');

  // Circular SVG progress ring around perimeter (matches Main WhatsApp video notes)
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const RING_R = 48.2;
  const RING_C = 2 * Math.PI * RING_R;
  const ringSvg = document.createElementNS(SVG_NS, 'svg');
  ringSvg.setAttribute('class', 'ptv-ring');
  ringSvg.setAttribute('viewBox', '0 0 100 100');
  ringSvg.setAttribute('aria-hidden', 'true');
  const track = document.createElementNS(SVG_NS, 'circle');
  track.setAttribute('class', 'ptv-ring-track');
  track.setAttribute('cx', '50');
  track.setAttribute('cy', '50');
  track.setAttribute('r', String(RING_R));
  const prog = document.createElementNS(SVG_NS, 'circle');
  prog.setAttribute('class', 'ptv-ring-prog');
  prog.setAttribute('cx', '50');
  prog.setAttribute('cy', '50');
  prog.setAttribute('r', String(RING_R));
  prog.style.strokeDasharray = `${RING_C.toFixed(2)}`;
  prog.style.strokeDashoffset = `${RING_C.toFixed(2)}`;
  ringSvg.append(track, prog);

  const clip = el('div', 'ptv-clip');
  const v = el('video', 'ptv-video');
  if (m.media?.thumbnail) v.poster = m.media.thumbnail;
  v.src = `${mediaUrl(m)}#t=0.001`;
  v.playsInline = true;
  v.preload = 'metadata';
  v.setAttribute('webkit-playsinline', '');
  clip.appendChild(v);

  const playOverlay = el('div', 'ptv-play-btn');
  playOverlay.innerHTML = iconHtml('play');

  const foot = el('div', 'ptv-foot');
  const muteBtn = el('button', 'ptv-mute-btn');
  muteBtn.type = 'button';
  muteBtn.title = 'Mute / Unmute';
  muteBtn.setAttribute('aria-label', 'Toggle video note audio');
  muteBtn.innerHTML = iconHtml('volumeOn');
  const knownSec = Number(m.media?.seconds) > 0 ? Number(m.media.seconds) : 0;
  const durEl = el('span', 'ptv-dur', fmtDuration(knownSec));
  foot.append(muteBtn, durEl);

  clip.append(playOverlay, foot);
  circle.append(ringSvg, clip);
  wrap.appendChild(circle);

  let rafId = 0;
  const stopRaf = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };
  const setProgress = (pct) => {
    const p = Math.max(0, Math.min(1, Number(pct) || 0));
    prog.style.strokeDashoffset = `${(RING_C * (1 - p)).toFixed(2)}`;
  };
  const totalDur = () => (Number.isFinite(v.duration) && v.duration > 0 ? v.duration : knownSec);
  const updateMuteIcon = () => {
    muteBtn.innerHTML = iconHtml(v.muted ? 'volumeOff' : 'volumeOn');
    circle.classList.toggle('is-muted', !!v.muted);
  };
  const syncPlayingFrame = () => {
    const d = totalDur();
    if (d > 0) setProgress(v.currentTime / d);
    durEl.textContent = fmtDuration(v.currentTime);
    if (!v.paused && !v.ended) {
      rafId = requestAnimationFrame(syncPlayingFrame);
    } else {
      rafId = 0;
    }
  };

  v.addEventListener('loadedmetadata', () => {
    if (v.paused && totalDur() > 0) durEl.textContent = fmtDuration(totalDur());
  });
  v.addEventListener('play', () => {
    if (activeAudio && !activeAudio.paused) {
      try { activeAudio.pause(); } catch (_) {}
    }
    if (activeVideoNote && activeVideoNote !== v && !activeVideoNote.paused) {
      try { activeVideoNote.pause(); } catch (_) {}
    }
    activeVideoNote = v;
    circle.classList.add('is-playing');
    circle.setAttribute('aria-label', 'Pause video note');
    stopRaf();
    rafId = requestAnimationFrame(syncPlayingFrame);
  });
  v.addEventListener('pause', () => {
    stopRaf();
    circle.classList.remove('is-playing');
    circle.setAttribute('aria-label', 'Play video note');
    if (v.currentTime <= 0.05 && totalDur() > 0) {
      durEl.textContent = fmtDuration(totalDur());
      setProgress(0);
    }
  });
  v.addEventListener('ended', () => {
    stopRaf();
    circle.classList.remove('is-playing');
    circle.setAttribute('aria-label', 'Play video note');
    v.currentTime = 0;
    setProgress(0);
    if (totalDur() > 0) durEl.textContent = fmtDuration(totalDur());
    if (activeVideoNote === v) activeVideoNote = null;
  });
  v.addEventListener('error', () => {
    stopRaf();
    circle.classList.remove('is-playing');
    playOverlay.hidden = true;
    foot.hidden = true;
    if (!clip.querySelector('.ptv-fallback')) {
      clip.appendChild(el('div', 'ptv-fallback', 'Video note unavailable'));
    }
  });

  const togglePlay = (ev) => {
    ev.stopPropagation();
    if (state.selectMode) return;
    if (v.paused || v.ended) {
      v.play().catch(() => {
        // Fallback if browser blocks unmuted autoplay: retry muted and show muted icon.
        v.muted = true;
        updateMuteIcon();
        v.play().catch(() => {});
      });
    } else {
      v.pause();
    }
  };
  circle.addEventListener('click', togglePlay);
  circle.addEventListener('keydown', (ev) => {
    if (ev.key === ' ' || ev.key === 'Enter') {
      ev.preventDefault();
      togglePlay(ev);
    }
  });
  muteBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    v.muted = !v.muted;
    updateMuteIcon();
  });

  return wrap;
}

function renderMedia(m) {
  const kind = m.media.kind;
  const wrap = el('div', 'media-wrap' + (kind === 'sticker' ? ' sticker-wrap' : '') + (m.pending ? ' pending-media' : ''));
  const src = mediaUrl(m);

  if (kind === 'image' || kind === 'sticker') {
    const img = el('img', 'media-img' + (kind === 'sticker' ? ' sticker' : ''));
    if (kind === 'image' && m.media.thumbnail) {
      img.style.backgroundImage = `url(${JSON.stringify(m.media.thumbnail)})`;
      img.style.backgroundSize = 'cover';
      img.style.backgroundPosition = 'center';
    }
    img.src = src;
    img.alt = m.text || kind;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.addEventListener('load', () => {
      if (img.style.backgroundImage) img.style.backgroundImage = '';
      const box = $('messages');
      if (box && (box.scrollHeight - box.scrollTop - box.clientHeight) < 240) {
        box.scrollTop = box.scrollHeight;
      }
    });
    img.addEventListener('error', () => {
      if (img.dataset.failed) return;
      img.dataset.failed = '1';
      const fallback = el('div', 'media-fallback', kind === 'sticker' ? 'Sticker unavailable' : 'Photo unavailable');
      img.replaceWith(fallback);
    });
    if (kind === 'image') {
      img.addEventListener('click', (ev) => { ev.stopPropagation(); openLightbox('image', src, m.text || ''); });
    }
    wrap.appendChild(img);
    if (m.pending) {
      wrap.appendChild(el('span', 'pending-media-badge'));
    }
  } else if (kind === 'video') {
    const v = el('video', 'media-video');
    if (m.media.thumbnail) v.poster = m.media.thumbnail;
    v.src = src;
    v.controls = true;
    v.playsInline = true;
    v.preload = 'metadata';
    wrap.appendChild(v);
    if (m.pending) {
      wrap.appendChild(el('span', 'pending-media-badge'));
    }
  } else {
    const a = el('a', 'doc-card');
    a.href = m.pending ? '#' : src;
    if (!m.pending) {
      a.target = '_blank';
      a.rel = 'noopener';
    } else {
      a.addEventListener('click', (ev) => ev.preventDefault());
    }
    const fileName = m.media.fileName || 'Document';
    const extMatch = fileName.match(/\.([A-Za-z0-9]{1,6})$/);
    let ext = extMatch ? extMatch[1].toUpperCase() : '';
    if (!ext && m.media.mime) {
      if (/wordprocessingml|msword/i.test(m.media.mime)) ext = 'DOCX';
      else if (/pdf/i.test(m.media.mime)) ext = 'PDF';
      else if (/spreadsheetml|excel/i.test(m.media.mime)) ext = 'XLSX';
      else if (/presentationml|powerpoint/i.test(m.media.mime)) ext = 'PPTX';
      else if (/zip/i.test(m.media.mime)) ext = 'ZIP';
    }
    const badgeInfo = (() => {
      if (/^DOCX?$/.test(ext)) return { cls: 'doc-word', label: 'W' };
      if (ext === 'PDF') return { cls: 'doc-pdf', label: 'PDF' };
      if (/^XLSX?$|^CSV$/.test(ext)) return { cls: 'doc-xls', label: 'X' };
      if (/^PPTX?$/.test(ext)) return { cls: 'doc-ppt', label: 'P' };
      return { cls: '', label: '' };
    })();
    const ic = el('span', 'doc-ico' + (badgeInfo.cls ? ` ${badgeInfo.cls}` : ''));
    if (badgeInfo.label) ic.textContent = badgeInfo.label;
    else ic.innerHTML = iconHtml('file');
    const col = el('div', 'doc-col');
    col.appendChild(el('span', 'doc-name', fileName));
    const pageStr = m.media.pageCount > 0 ? `${m.media.pageCount} ${m.media.pageCount === 1 ? 'page' : 'pages'}` : '';
    const subParts = [pageStr, fmtBytes(m.media.size), ext].filter(Boolean);
    col.appendChild(el('span', 'doc-sub', subParts.join(' • ') || m.media.mime || 'Tap to download'));
    const dl = el('span', 'doc-dl');
    dl.innerHTML = iconHtml('download');
    a.append(ic, col, dl);
    wrap.appendChild(a);
  }
  return wrap;
}

function formatCallDuration(secs) {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
  if (m > 0) return `${m} min`;
  return `${rem} sec`;
}

function renderCallLogCard(m) {
  const cl = m.callLog || {};
  const ringing = cl.outcome === 'ringing';
  const inCall = cl.outcome === 'in_call';
  const isVideo = !!cl.isVideo;
  const outgoing = cl.direction === 'outgoing' || !!m.fromMe;
  // On WhatsApp (Web & Mobile), ONLY incoming missed calls use the red missed styling/title;
  // outgoing unanswered/declined calls render as neutral "Voice call / No answer" or "Video call / No answer".
  const isIncomingMissed = !outgoing && !!cl.missed;
  const card = el('div', 'call-log-card' + (isIncomingMissed ? ' is-missed' : '') + (ringing || inCall ? ' is-ringing' : ''));
  const ico = el('div', 'call-card-ico' + (isIncomingMissed ? ' is-missed' : '') + (ringing || inCall ? ' is-ringing' : ''));
  const icoKey = isIncomingMissed
    ? (isVideo ? 'callMissedVideo' : 'callMissed')
    : (isVideo ? (outgoing ? 'callVideoOutgoing' : 'callVideoIncoming') : (outgoing ? 'callOutgoing' : 'callIncoming'));
  ico.innerHTML = iconHtml(icoKey);
  const col = el('div', 'call-card-col');

  const kind = isVideo ? 'video' : 'voice';
  const title = isIncomingMissed
    ? (cl.isGroup ? `Missed group ${kind} call` : `Missed ${kind} call`)
    : (isVideo ? 'Video call' : 'Voice call');
  col.appendChild(el('div', 'call-card-title', title));

  let sub = '';
  if (inCall) {
    sub = 'In call';
  } else if (ringing) {
    sub = 'Ringing';
  } else if (cl.durationSecs > 0) {
    sub = formatCallDuration(cl.durationSecs);
  } else if (cl.outcome === 'answered_elsewhere') {
    sub = 'Answered on another device';
  } else if (isIncomingMissed) {
    sub = 'Tap to call back';
  } else if (cl.outcome === 'declined') {
    sub = 'Declined';
  } else if (cl.outcome === 'no answer' || (outgoing && cl.outcome === 'missed')) {
    sub = 'No answer';
  } else {
    sub = outgoing ? 'Outgoing call' : 'Incoming call';
  }

  const subRow = el('div', 'call-card-sub-row');
  subRow.appendChild(el('div', 'call-card-sub', sub));
  subRow.appendChild(el('span', 'call-card-time', fmtTime(m.ts)));
  col.appendChild(subRow);
  card.append(ico, col);
  if (!ringing && !inCall && !cl.isGroup && state.currentJid && !state.currentIsGroup && !state.currentIsChannel) {
    card.classList.add('is-callable');
    card.title = isVideo ? 'Click to start video call' : 'Click to start voice call';
    card.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (typeof callbacks.onPlaceCall === 'function') {
        callbacks.onPlaceCall(state.currentJid, { video: isVideo });
      }
    });
  }
  return card;
}

function renderStatusMentionCard(m) {
  const sm = m.statusMention || {};
  const card = el('div', 'status-mention-card');
  const col = el('div', 'sm-col');
  col.appendChild(el('div', 'sm-title', sm.posterLabel || 'Status update'));
  const sub = el('div', 'sm-sub');
  const atBadge = el('span', 'sm-at', '@');
  const subText = sm.isGroup
    ? 'This group was mentioned.'
    : (m.fromMe ? 'You mentioned them in a status.' : 'Mentioned you in a status.');
  sub.append(atBadge, document.createTextNode(subText));
  col.appendChild(sub);
  card.appendChild(col);

  const thumbSrc = sm.thumbnail
    || (sm.hasStatusMedia && sm.statusId
      ? `/api/media?jid=${encodeURIComponent('status@broadcast')}&id=${encodeURIComponent(sm.statusId)}`
      : '');
  if (thumbSrc) {
    const thumbWrap = el('div', 'sm-thumb-wrap');
    const img = el('img', 'sm-thumb');
    img.src = thumbSrc;
    img.alt = 'Status preview';
    img.loading = 'lazy';
    img.addEventListener('error', () => thumbWrap.remove());
    thumbWrap.appendChild(img);
    card.appendChild(thumbWrap);
  }

  card.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const posterJid = sm.posterJid || m.avatarJid || m.sender;
    const posters = state.updates?.statuses || [];
    const match = posterJid
      ? posters.find((p) => p.sender === posterJid || p.jid === posterJid)
      : null;
    if (match) {
      callbacks.onOpenStatus(match);
    } else if (posterJid) {
      const cleanLabel = String(sm.posterLabel || '').replace(/'s status$/i, '').trim();
      callbacks.onOpenStatus({ sender: posterJid, name: cleanLabel || m.pushName || '' });
    } else {
      toast('Status is no longer available (24h expired)');
    }
  });
  return card;
}

function renderGroupInviteCard(m) {
  const gi = m.groupInvite || {};
  const card = el('div', 'group-invite-card');
  const avWrap = el('div', 'gi-avatar');
  if (gi.thumbnail) {
    const img = el('img', 'gi-thumb');
    img.src = gi.thumbnail;
    img.alt = gi.name || 'Group invite';
    img.addEventListener('error', () => {
      avWrap.textContent = '';
      avWrap.innerHTML = iconHtml('brand');
      avWrap.classList.add('gi-fallback');
    });
    avWrap.appendChild(img);
  } else {
    avWrap.classList.add('gi-fallback');
    avWrap.innerHTML = iconHtml('brand');
  }
  const col = el('div', 'gi-col');
  col.appendChild(el('div', 'gi-title', gi.name || 'WhatsApp Group'));
  col.appendChild(el('div', 'gi-sub', gi.size ? `Group chat invite • ${gi.size} members` : 'Group chat invite'));
  card.append(avWrap, col);
  return card;
}

/* ── Official WhatsApp Web Voice Note Player ─────────────────────────────── */
const VOICE_WF_CACHE_KEY = 'june_vn_wf_v1';
const VOICE_PLAYED_KEY = 'june_vn_played_v1';
const VOICE_SPEEDS = [1, 1.5, 2];
const VOICE_BAR_COUNT = 42;
let voicePlaybackSpeed = 1;
let voiceDecodeCtx = null;

const voiceWaveformCache = (() => {
  const map = new Map();
  try {
    const raw = JSON.parse(localStorage.getItem(VOICE_WF_CACHE_KEY) || '[]');
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (Array.isArray(item) && typeof item[0] === 'string' && Array.isArray(item[1]) && item[1].length) {
          map.set(item[0], item[1]);
        }
      }
    }
  } catch (_) {}
  return map;
})();

const voicePlayedSet = (() => {
  const s = new Set();
  try {
    const raw = JSON.parse(localStorage.getItem(VOICE_PLAYED_KEY) || '[]');
    if (Array.isArray(raw)) {
      for (const id of raw) if (typeof id === 'string') s.add(id);
    }
  } catch (_) {}
  return s;
})();

function saveVoiceWaveformCache(id, wf) {
  if (!id || !Array.isArray(wf) || !wf.length) return;
  const k = String(id);
  if (voiceWaveformCache.has(k)) voiceWaveformCache.delete(k);
  voiceWaveformCache.set(k, wf);
  while (voiceWaveformCache.size > 300) {
    const oldest = voiceWaveformCache.keys().next().value;
    voiceWaveformCache.delete(oldest);
  }
  try {
    localStorage.setItem(VOICE_WF_CACHE_KEY, JSON.stringify([...voiceWaveformCache.entries()]));
  } catch (_) {}
}

function markVoicePlayed(id) {
  if (!id) return;
  const k = String(id);
  if (voicePlayedSet.has(k)) return;
  voicePlayedSet.add(k);
  while (voicePlayedSet.size > 500) {
    const oldest = voicePlayedSet.values().next().value;
    voicePlayedSet.delete(oldest);
  }
  try {
    localStorage.setItem(VOICE_PLAYED_KEY, JSON.stringify([...voicePlayedSet]));
  } catch (_) {}
}

function normalizeWaveformArray(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const nums = [];
  for (let i = 0; i < raw.length; i++) {
    const v = Number(raw[i]);
    if (!Number.isFinite(v)) return null;
    nums.push(Math.max(0, Math.min(255, Math.round(v))));
  }
  return nums.length ? nums : null;
}

// Compute official WhatsApp Web delicate bar heights (px inside 28px wave track):
// silence stays tiny 2.5px dots; real speech spikes rise crisply using bucket-max downsampling.
function computeVoiceBarHeightsPx(rawBars, barCount = VOICE_BAR_COUNT) {
  const heights = new Array(barCount).fill(2.5);
  if (!rawBars || !rawBars.length) return heights;
  const buckets = new Array(barCount).fill(0);
  let peak = 0;
  for (let i = 0; i < barCount; i++) {
    const start = Math.floor((i / barCount) * rawBars.length);
    const end = Math.max(start + 1, Math.floor(((i + 1) / barCount) * rawBars.length));
    let maxV = 0;
    for (let j = start; j < end && j < rawBars.length; j++) {
      const v = rawBars[j] || 0;
      if (v > maxV) maxV = v;
    }
    buckets[i] = maxV;
    if (maxV > peak) peak = maxV;
  }
  if (peak <= 0) return heights;
  // WhatsApp perceptual floor: very quiet noise stays tiny dots rather than blowing up to full height
  const scale = Math.max(peak, 35);
  for (let i = 0; i < barCount; i++) {
    const v = buckets[i];
    if (v <= 2) {
      heights[i] = 2.5;
    } else {
      const norm = Math.min(1, v / scale);
      const shaped = Math.pow(norm, 0.85);
      heights[i] = Math.max(3, Math.round((3 + shaped * 22) * 10) / 10);
    }
  }
  return heights;
}

// Concurrency-limited real audio waveform hydrator (zero fake bars for voice notes
// whose protobuf omitted audioMessage.waveform).
const waveformQueue = [];
const waveformActiveIds = new Set();
const waveformCallbacks = new Map(); // id -> Set<(wf) => void>
let waveformRunning = 0;
const WAVEFORM_CONCURRENCY = 2;

let waveformObserver = null;
const observedWaveformJobs = new WeakMap(); // el -> job

function ensureWaveformObserver() {
  if (waveformObserver || typeof IntersectionObserver !== 'function') return waveformObserver;
  waveformObserver = new IntersectionObserver((entries) => {
    for (const ent of entries) {
      if (!ent.isIntersecting) continue;
      const job = observedWaveformJobs.get(ent.target);
      waveformObserver.unobserve(ent.target);
      observedWaveformJobs.delete(ent.target);
      if (job) enqueueWaveformJob(job, false);
    }
  }, { rootMargin: '240px 0px' });
  return waveformObserver;
}

async function decodeRealAudioWaveform(m) {
  const url = mediaUrl(m);
  if (!url) return null;
  // 1) Try native Web Audio API decodeAudioData (fast ~15ms on Chrome/Android/Desktop)
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (res.ok) {
        const arrBuf = await res.arrayBuffer();
        if (arrBuf && arrBuf.byteLength > 0) {
          if (!voiceDecodeCtx || voiceDecodeCtx.state === 'closed') voiceDecodeCtx = new AC();
          const decoded = await voiceDecodeCtx.decodeAudioData(arrBuf.slice(0));
          const ch = decoded.getChannelData(0);
          if (ch && ch.length) {
            const bars = 64;
            const out = new Array(bars).fill(0);
            const per = Math.max(1, Math.floor(ch.length / bars));
            for (let b = 0; b < bars; b++) {
              const start = b * per;
              const end = Math.min(ch.length, start + per);
              let peak = 0;
              for (let i = start; i < end; i++) {
                const v = Math.abs(ch[i]);
                if (v > peak) peak = v;
              }
              out[b] = Math.min(99, Math.round(peak * 99));
            }
            return out;
          }
        }
      }
    }
  } catch (_) {}

  // 2) Server ffmpeg fallback (e.g. iOS Safari which lacks native OGG/Opus Web Audio decoding)
  if (m.id && !m.pending && state.currentJid) {
    try {
      const data = await api(`/api/waveform?jid=${encodeURIComponent(state.currentJid)}&id=${encodeURIComponent(m.id)}`);
      const wf = normalizeWaveformArray(data?.waveform);
      if (wf && wf.length) return wf;
    } catch (_) {}
  }
  return null;
}

function drainWaveformQueue() {
  while (waveformRunning < WAVEFORM_CONCURRENCY && waveformQueue.length) {
    const job = waveformQueue.shift();
    if (!job || !job.id) continue;
    waveformRunning++;
    decodeRealAudioWaveform(job.msg)
      .then((wf) => {
        if (wf && wf.length) {
          saveVoiceWaveformCache(job.id, wf);
          if (job.msg?.media) job.msg.media.waveform = wf;
          const cbs = waveformCallbacks.get(job.id);
          if (cbs) {
            for (const fn of cbs) {
              try { fn(wf); } catch (_) {}
            }
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        waveformRunning = Math.max(0, waveformRunning - 1);
        waveformActiveIds.delete(job.id);
        waveformCallbacks.delete(job.id);
        drainWaveformQueue();
      });
  }
}

function enqueueWaveformJob(job, highPriority = false) {
  if (!job || !job.id) return;
  const cached = voiceWaveformCache.get(job.id);
  if (cached) {
    const cbs = waveformCallbacks.get(job.id);
    if (cbs) {
      for (const fn of cbs) { try { fn(cached); } catch (_) {} }
      waveformCallbacks.delete(job.id);
    }
    return;
  }
  if (waveformActiveIds.has(job.id)) {
    if (highPriority) {
      const idx = waveformQueue.findIndex((x) => x.id === job.id);
      if (idx > 0) {
        const [item] = waveformQueue.splice(idx, 1);
        waveformQueue.unshift(item);
      }
    }
    return;
  }
  waveformActiveIds.add(job.id);
  if (highPriority) waveformQueue.unshift(job);
  else waveformQueue.push(job);
  drainWaveformQueue();
}

function scheduleVoiceWaveformHydration(m, targetEl, onWaveform) {
  const id = String(m.id || m.clientId || '');
  if (!id) return null;
  if (!waveformCallbacks.has(id)) waveformCallbacks.set(id, new Set());
  waveformCallbacks.get(id).add(onWaveform);
  const job = { id, msg: m };
  const obs = ensureWaveformObserver();
  if (obs && targetEl) {
    observedWaveformJobs.set(targetEl, job);
    obs.observe(targetEl);
  } else {
    enqueueWaveformJob(job, false);
  }
  return () => enqueueWaveformJob(job, true);
}

function formatVoiceSpeedLabel(rate) {
  return rate === 1 ? '1×' : (rate === 1.5 ? '1.5×' : '2×');
}

function renderVoicePlayer(m) {
  const isPtt = m.media?.ptt !== false;
  const msgKey = String(m.id || m.clientId || '');
  const initiallyPlayed = m.fromMe
    ? Boolean(m.status >= 4)
    : Boolean(m.status >= 4 || (msgKey && voicePlayedSet.has(msgKey)));

  const player = el('div',
    'voice-player' +
    (m.fromMe ? ' is-me' : ' is-them') +
    (isPtt ? ' is-ptt' : ' is-audio') +
    (initiallyPlayed ? ' is-played' : '')
  );

  const audio = document.createElement('audio');
  audio.preload = 'none';
  audio.src = mediaUrl(m);
  audio.playbackRate = voicePlaybackSpeed;

  // 1) Avatar + tiny WhatsApp Mic badge (or orange Headphone badge for non-PTT audio)
  //    + seamless 1x / 1.5x / 2x playback speed pill when playing!
  const avatarSlot = el('div', 'voice-avatar-slot');
  if (isPtt) {
    let avJid = '';
    let avName = '';
    if (m.fromMe) {
      avJid = state.meJid || (state.myNumber ? `${state.myNumber}@s.whatsapp.net` : '');
      avName = state.meName || (state.myNumber ? `+${state.myNumber}` : 'You');
    } else if (state.currentIsChannel) {
      avJid = state.currentJid || '';
      avName = state.currentChat?.name || 'Channel';
    } else {
      avJid = m.avatarJid || m.sender || state.currentJid || '';
      avName = m.pushName || (state.currentIsGroup ? '' : (state.currentChat?.name || '')) || avJid.split('@')[0] || 'User';
    }
    const av = createAvatar(avJid, avName, 'vn-av');
    const micBadge = el('span', 'voice-mic-badge');
    micBadge.setAttribute('aria-hidden', 'true');
    micBadge.innerHTML = iconHtml('mediaVoice');
    avatarSlot.append(av, micBadge);
  } else {
    const audioBadge = el('div', 'voice-audio-badge');
    audioBadge.innerHTML = iconHtml('mediaAudio');
    avatarSlot.appendChild(audioBadge);
  }

  const speedBtn = el('button', 'voice-speed-btn', formatVoiceSpeedLabel(voicePlaybackSpeed));
  speedBtn.type = 'button';
  speedBtn.setAttribute('aria-label', 'Change playback speed');
  speedBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const curIdx = VOICE_SPEEDS.indexOf(voicePlaybackSpeed);
    voicePlaybackSpeed = VOICE_SPEEDS[(curIdx + 1) % VOICE_SPEEDS.length];
    audio.playbackRate = voicePlaybackSpeed;
    speedBtn.textContent = formatVoiceSpeedLabel(voicePlaybackSpeed);
  });
  avatarSlot.appendChild(speedBtn);

  // 2) Crisp WhatsApp triangle Play / Pause button
  const playBtn = el('button', 'voice-play-btn');
  playBtn.type = 'button';
  playBtn.setAttribute('aria-label', 'Play voice message');
  playBtn.innerHTML = iconHtml('play');

  // 3) Waveform + Scrubber Dot + Integrated single-row Footer (duration left, timestamp+ticks right)
  const track = el('div', 'voice-track');
  const waveWrap = el('div', 'voice-wave-wrap');
  const wave = el('div', 'voice-wave');
  const thumb = el('span', 'voice-thumb');
  thumb.style.left = '0%';

  const bars = [];
  for (let i = 0; i < VOICE_BAR_COUNT; i++) {
    const b = el('span');
    b.style.height = '2.5px';
    wave.appendChild(b);
    bars.push(b);
  }
  waveWrap.append(wave, thumb);

  const applyWaveform = (wfRaw) => {
    const heights = computeVoiceBarHeightsPx(wfRaw, VOICE_BAR_COUNT);
    for (let i = 0; i < bars.length; i++) {
      bars[i].style.height = heights[i] + 'px';
    }
  };

  const initialWf = normalizeWaveformArray(m.media?.waveform)
    || (msgKey ? voiceWaveformCache.get(msgKey) : null);
  let boostWaveformHydration = null;
  if (initialWf && initialWf.some((v) => v > 0)) {
    applyWaveform(initialWf);
  } else {
    boostWaveformHydration = scheduleVoiceWaveformHydration(m, waveWrap, applyWaveform);
  }

  const footer = el('div', 'voice-footer');
  const durEl = el('span', 'voice-dur', fmtDuration(m.media.seconds || 0));
  footer.append(durEl, renderMeta(m));
  track.append(waveWrap, footer);

  // Official WhatsApp Web placement:
  //   Outgoing (fromMe): [ Avatar + mic ] [ ▶ ] [ Waveform + footer ]
  //   Incoming (!fromMe): [ ▶ ] [ Waveform + footer ] [ Avatar + mic ]
  if (m.fromMe) {
    player.append(avatarSlot, playBtn, track);
  } else {
    player.append(playBtn, track, avatarSlot);
  }

  let rafId = null;
  let dragging = false;

  const getTotalDur = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (m.media.seconds || 0));

  const paintRatio = (ratio, displaySec) => {
    const r = Math.max(0, Math.min(1, ratio));
    thumb.style.left = (r * 100).toFixed(2) + '%';
    const lit = Math.round(r * bars.length);
    for (let i = 0; i < bars.length; i++) {
      bars[i].classList.toggle('played', i < lit);
    }
    if (displaySec != null) {
      durEl.textContent = fmtDuration(displaySec);
    }
  };

  const updateProgress = () => {
    if (dragging) return;
    const dur = getTotalDur();
    const ratio = dur > 0 ? Math.min(1, audio.currentTime / dur) : 0;
    const showTotal = audio.paused && audio.currentTime === 0;
    paintRatio(ratio, showTotal ? dur : audio.currentTime);
  };

  const stopRaf = () => {
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const startRaf = () => {
    stopRaf();
    const step = () => {
      if (audio.paused || audio.ended) {
        rafId = null;
        return;
      }
      updateProgress();
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  };

  playBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (boostWaveformHydration) boostWaveformHydration();
    if (audio.paused) {
      if (activeAudio && activeAudio !== audio) activeAudio.pause();
      if (activeVideoNote && !activeVideoNote.paused) { try { activeVideoNote.pause(); } catch (_) {} }
      activeAudio = audio;
      audio.playbackRate = voicePlaybackSpeed;
      speedBtn.textContent = formatVoiceSpeedLabel(voicePlaybackSpeed);
      if (!m.fromMe && msgKey) {
        markVoicePlayed(msgKey);
        player.classList.add('is-played');
      }
      audio.play().catch(() => toast('Unable to play audio'));
    } else {
      audio.pause();
    }
  });

  audio.addEventListener('play', () => {
    playBtn.innerHTML = iconHtml('pause');
    playBtn.setAttribute('aria-label', 'Pause voice message');
    player.classList.add('is-playing');
    audio.playbackRate = voicePlaybackSpeed;
    speedBtn.textContent = formatVoiceSpeedLabel(voicePlaybackSpeed);
    startRaf();
  });
  audio.addEventListener('pause', () => {
    stopRaf();
    playBtn.innerHTML = iconHtml('play');
    playBtn.setAttribute('aria-label', 'Play voice message');
    if (audio.currentTime <= 0.05) player.classList.remove('is-playing');
    updateProgress();
  });
  audio.addEventListener('ended', () => {
    stopRaf();
    audio.currentTime = 0;
    playBtn.innerHTML = iconHtml('play');
    playBtn.setAttribute('aria-label', 'Play voice message');
    player.classList.remove('is-playing');
    updateProgress();
  });
  audio.addEventListener('timeupdate', updateProgress);
  audio.addEventListener('loadedmetadata', updateProgress);

  // Smooth click + pointer-drag scrubbing across desktop mouse & mobile touch
  const ratioFromClientX = (clientX) => {
    const rect = waveWrap.getBoundingClientRect();
    if (!rect.width) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const commitSeek = (ratio) => {
    const apply = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = ratio * audio.duration;
        updateProgress();
      }
    };
    if (audio.readyState >= 1) apply();
    else {
      audio.addEventListener('loadedmetadata', apply, { once: true });
      audio.load();
    }
  };

  waveWrap.addEventListener('pointerdown', (ev) => {
    if (ev.button != null && ev.button !== 0) return;
    ev.stopPropagation();
    dragging = true;
    waveWrap.classList.add('is-scrubbing');
    try { waveWrap.setPointerCapture(ev.pointerId); } catch (_) {}
    const r = ratioFromClientX(ev.clientX);
    paintRatio(r, r * getTotalDur());
  });
  waveWrap.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    ev.stopPropagation();
    const r = ratioFromClientX(ev.clientX);
    paintRatio(r, r * getTotalDur());
  });
  const endScrub = (ev) => {
    if (!dragging) return;
    ev.stopPropagation();
    dragging = false;
    waveWrap.classList.remove('is-scrubbing');
    try { waveWrap.releasePointerCapture(ev.pointerId); } catch (_) {}
    const r = ratioFromClientX(ev.clientX);
    commitSeek(r);
  };
  waveWrap.addEventListener('pointerup', endScrub);
  waveWrap.addEventListener('pointercancel', endScrub);

  return player;
}

/* ── Polls (WhatsApp Web / Android Parity — Channels, Groups & DMs) ─────── */
function renderPoll(m) {
  const p = m.poll || {};
  const box = el('div', 'poll-box' + (p.readOnly ? ' is-readonly' : ''));
  const question = p.name || p.question || 'Poll';
  box.appendChild(el('div', 'poll-q', question));

  const selectableCount = p.selectableCount != null ? Number(p.selectableCount) : (p.multi ? 0 : 1);
  const isMulti = p.multi != null ? !!p.multi : (selectableCount !== 1);

  const sub = el('div', 'poll-sub');
  const subIco = el('span', 'poll-sub-ico');
  subIco.innerHTML = isMulti
    ? '<svg viewBox="0 0 24 16" width="18" height="12" fill="none"><circle cx="7" cy="8" r="6" fill="currentColor" opacity="0.55"/><path d="M4.6 8.1l1.6 1.6 3.2-3.4" stroke="var(--bg-in)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="15" cy="8" r="6" fill="currentColor"/><path d="M12.6 8.1l1.6 1.6 3.2-3.4" stroke="var(--bg-in)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    : '<svg viewBox="0 0 16 16" width="13" height="13" fill="none"><circle cx="8" cy="8" r="6.5" fill="currentColor"/><path d="M5.2 8.1l1.8 1.8 3.8-4" stroke="var(--bg-in)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const subLabel = p.readOnly
    ? 'Poll results'
    : (selectableCount === 0
      ? 'Select one or more'
      : (selectableCount === 1 ? 'Select one' : `Select up to ${selectableCount}`));
  sub.append(subIco, el('span', '', subLabel));
  box.appendChild(sub);

  const rawOpts = Array.isArray(p.options) ? p.options : [];
  const normOpts = rawOpts.map((opt) => ({
    label: String(opt?.text ?? opt?.name ?? ''),
    count: Math.max(0, Math.round(Number(opt?.count ?? opt?.votes ?? 0) || 0)),
    mine: Boolean(opt?.byMe ?? opt?.mine),
  })).filter((o) => o.label);

  const maxCount = Math.max(
    Number(p.maxVotes || 0),
    normOpts.reduce((mx, o) => Math.max(mx, o.count), 0),
  );
  const totalVotes = Number(p.totalVotes ?? p.totalVoters ?? normOpts.reduce((s, o) => s + o.count, 0)) || 0;

  let voting = false;
  for (const opt of normOpts) {
    const btn = el('button', 'poll-opt' + (opt.mine ? ' mine' : ''));
    btn.type = 'button';
    if (p.readOnly) btn.disabled = true;

    const radio = el('span', 'poll-radio' + (opt.mine ? ' checked' : ''));
    if (opt.mine) {
      radio.innerHTML = '<svg viewBox="0 0 16 16" width="11" height="11" fill="none"><path d="M3.2 8.3l3.1 3.1 6.5-6.8" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }

    const body = el('div', 'poll-opt-body');
    const top = el('div', 'poll-opt-top');
    top.append(
      el('span', 'poll-opt-text', opt.label),
      el('span', 'poll-opt-count', formatCompactCount(opt.count)),
    );

    const track = el('div', 'poll-track');
    const bar = el('div', 'poll-bar');
    const pct = maxCount > 0 ? Math.min(100, Math.round((opt.count / maxCount) * 100)) : 0;
    bar.style.width = pct + '%';
    track.appendChild(bar);

    body.append(top, track);
    btn.append(radio, body);

    if (!p.readOnly) {
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (voting || !state.connected) return;
        const mine = normOpts.filter((o) => o.mine).map((o) => o.label);
        let next;
        if (isMulti) {
          if (mine.includes(opt.label)) {
            next = mine.filter((x) => x !== opt.label);
          } else {
            if (selectableCount > 1 && mine.length >= selectableCount) {
              toast(`You can select up to ${selectableCount} options`);
              return;
            }
            next = [...mine, opt.label];
          }
        } else {
          next = mine.includes(opt.label) ? [] : [opt.label];
        }
        voting = true;
        box.classList.add('is-voting');
        try {
          await postJson('/api/pollvote', { jid: state.currentJid, pollId: m.id, selected: next });
          loadMessages(true);
        } catch (err) {
          toast(err.message || 'Vote failed');
        } finally {
          voting = false;
          box.classList.remove('is-voting');
        }
      });
    }
    box.appendChild(btn);
  }

  if (!p.isChannel && totalVotes > 0) {
    const meta = `${totalVotes.toLocaleString()} vote${totalVotes === 1 ? '' : 's'}`;
    box.appendChild(el('div', 'poll-meta', meta));
  }
  return box;
}

function fmtEventRange(startMs, endMs) {
  if (!startMs) return '';
  try {
    const s = new Date(startMs);
    const datePart = s.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    const startTimePart = s.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (!endMs) return `${datePart}, ${startTimePart}`;
    const e = new Date(endMs);
    const sameDay = s.toDateString() === e.toDateString();
    const endTimePart = e.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return sameDay
      ? `${datePart}, ${startTimePart} – ${endTimePart}`
      : `${datePart}, ${startTimePart} – ${e.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${endTimePart}`;
  } catch (_) {
    return '';
  }
}

function renderEventCard(m) {
  const ev = m.event || {};
  const card = el('div', 'event-card' + (ev.isCanceled ? ' is-canceled' : ''));
  const head = el('div', 'event-card-head');
  const badge = el('span', 'event-card-ico');
  badge.innerHTML = iconHtml('attEvent');
  const info = el('div', 'event-card-info');
  info.appendChild(el('div', 'event-card-title', ev.name || 'Event'));
  const when = fmtEventRange(ev.startTime, ev.endTime);
  if (when) info.appendChild(el('div', 'event-card-when', ev.isCanceled ? `Canceled · ${when}` : when));
  if (ev.location) info.appendChild(el('div', 'event-card-loc', `📍 ${ev.location}`));
  head.append(badge, info);
  card.appendChild(head);
  if (ev.description) card.appendChild(el('div', 'event-card-desc', ev.description));
  if (ev.joinLink) {
    const link = document.createElement('a');
    link.className = 'event-card-link';
    link.href = ev.joinLink;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Join WhatsApp call';
    card.appendChild(link);
  }
  return card;
}

function renderContactCard(m) {
  const list = Array.isArray(m.contacts) ? m.contacts : [];
  const wrap = el('div', 'contact-card');
  const primary = list[0] || { name: 'Contact', phone: '' };
  const head = el('div', 'contact-card-head');
  const jid = primary.phone ? `${primary.phone}@s.whatsapp.net` : 'contact';
  head.appendChild(createAvatar(jid, primary.name || primary.phone, 'sm'));
  const info = el('div', 'contact-card-info');
  const title = list.length > 1
    ? `${primary.name || '+' + primary.phone} and ${list.length - 1} other${list.length - 1 === 1 ? '' : 's'}`
    : (primary.name || (primary.phone ? `+${primary.phone}` : 'Contact'));
  info.appendChild(el('div', 'contact-card-name', title));
  if (list.length === 1 && primary.phone) {
    info.appendChild(el('div', 'contact-card-phone', `+${primary.phone}`));
  } else if (list.length > 1) {
    info.appendChild(el('div', 'contact-card-phone', list.map((c) => c.name || `+${c.phone}`).slice(0, 3).join(', ')));
  }
  head.appendChild(info);
  wrap.appendChild(head);
  if (list.length === 1 && primary.phone) {
    const btn = el('button', 'contact-card-btn', 'Message');
    btn.type = 'button';
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      callbacks.onOpenChat(`${primary.phone}@s.whatsapp.net`, primary.name || `+${primary.phone}`, false);
    });
    wrap.appendChild(btn);
  }
  return wrap;
}

/* ── Swipe-to-Reply & Long-Press / Context Menu ─────────────────────────── */
function attachSwipeReply(row, bubble, m) {
  if (m.pending || m.deleted) return;
  const THRESHOLD = 48;
  const ind = el('span', 'swipe-reply-ind');
  ind.innerHTML = iconHtml('reply');
  row.appendChild(ind);

  let x0 = null, y0 = null, dx = 0, locked = false, buzzed = false;
  row.addEventListener('touchstart', (ev) => {
    if (state.readOnly || state.currentBlocked || isInteractiveTarget(ev.target)) { x0 = null; return; }
    const t = ev.touches[0];
    x0 = t.clientX; y0 = t.clientY; dx = 0; locked = false; buzzed = false;
  }, { passive: true });

  row.addEventListener('touchmove', (ev) => {
    if (x0 == null) return;
    const t = ev.touches[0];
    const mx = t.clientX - x0;
    const my = t.clientY - y0;
    if (!locked) {
      if (Math.abs(my) > 12 && Math.abs(my) > Math.abs(mx)) { x0 = null; return; }
      if (mx > 12) locked = true; else return;
    }
    const raw = Math.max(0, mx);
    // Smooth rubber-band damping past threshold (native WhatsApp feel)
    dx = raw <= THRESHOLD ? raw : THRESHOLD + Math.min(26, (raw - THRESHOLD) * 0.35);
    bubble.style.transform = `translateX(${dx}px)`;
    const p = Math.min(1, dx / THRESHOLD);
    const armed = dx >= THRESHOLD;
    ind.style.opacity = String(p);
    ind.style.transform = `translateY(-50%) scale(${0.7 + 0.35 * p})`;
    ind.classList.toggle('armed', armed);
    if (armed && !buzzed) {
      buzzed = true;
      try { navigator.vibrate?.(12); } catch (_) {}
    } else if (!armed) {
      buzzed = false;
    }
  }, { passive: true });

  const end = () => {
    const fire = dx >= THRESHOLD;
    x0 = null; dx = 0; locked = false; buzzed = false;
    bubble.style.transition = 'transform 0.16s cubic-bezier(0.22, 1, 0.36, 1)';
    bubble.style.transform = '';
    ind.style.opacity = '0';
    ind.classList.remove('armed');
    setTimeout(() => { bubble.style.transition = ''; }, 170);
    if (fire) callbacks.onReply(m);
  };
  row.addEventListener('touchend', end);
  row.addEventListener('touchcancel', end);
}

function attachLongPress(row, bubble, m) {
  if (m.pending) return;
  let timer = null, sx = 0, sy = 0;

  bubble.addEventListener('contextmenu', (ev) => {
    if (isInteractiveTarget(ev.target)) return;
    ev.preventDefault();
    openMessageContext(m, bubble);
  });

  bubble.addEventListener('touchstart', (ev) => {
    if (isInteractiveTarget(ev.target)) return;
    const t = ev.touches[0];
    sx = t.clientX; sy = t.clientY;
    timer = setTimeout(() => {
      timer = null;
      openMessageContext(m, bubble);
    }, 440);
  }, { passive: true });

  bubble.addEventListener('touchmove', (ev) => {
    if (!timer) return;
    const t = ev.touches[0];
    if (Math.hypot(t.clientX - sx, t.clientY - sy) > 10) {
      clearTimeout(timer);
      timer = null;
    }
  }, { passive: true });

  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  bubble.addEventListener('touchend', cancel);
  bubble.addEventListener('touchcancel', cancel);
}

const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const EXTRA_REACTIONS = ['🔥', '👏', '🎉', '💯', '🤔', '😍', '🤝', '⚡', '👌', '😅', '😭', '💀', '🙌', '🤩', '🥺', '🥳', '😎', '👀'];

export function closeMenus() {
  const rx = $('rx-bar');
  const menu = $('msg-menu');
  if (rx) {
    rx.hidden = true;
    rx.classList.remove('expanded');
  }
  if (menu) menu.hidden = true;
}

function openMessageContext(m, bubble) {
  closeMenus();
  const rect = bubble.getBoundingClientRect();
  const rxBar = $('rx-bar');
  const menu = $('msg-menu');
  const showRx = !!(rxBar && !m.deleted && (!state.readOnly || state.currentIsChannel) && !state.currentBlocked && state.connected);

  // Cohesive WhatsApp Web silhouette:
  // Reaction pill ALWAYS sits cleanly ON TOP, and context menu hangs directly BELOW it,
  // sharing the same right edge (outgoing) or left edge (incoming) with zero overlap.
  const positionMenus = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const PAD = 8;
    const GAP = vw <= 768 ? 4 : 6;
    const rxVisible = showRx && !rxBar.hidden;
    const menuVisible = !menu.hidden;

    menu.style.maxHeight = '';
    const mw = menuVisible ? (menu.offsetWidth || 120) : 0;
    const mh = menuVisible ? (menu.offsetHeight || 190) : 0;
    const rw = rxVisible ? (rxBar.offsetWidth || 156) : 0;
    const rh = rxVisible ? (rxBar.offsetHeight || 26) : 0;

    // Align shared outer edge (right edge for outgoing, left edge for incoming) like WhatsApp Web
    let rxLeft = PAD;
    let menuLeft = PAD;
    const wide = Math.max(mw, rw);
    if (m.fromMe) {
      const rightEdge = Math.max(PAD + wide, Math.min(vw - PAD, rect.right));
      rxLeft = Math.max(PAD, Math.min(vw - rw - PAD, rightEdge - rw));
      menuLeft = Math.max(PAD, Math.min(vw - mw - PAD, rightEdge - mw));
    } else {
      const leftEdge = Math.max(PAD, Math.min(vw - wide - PAD, rect.left));
      rxLeft = Math.max(PAD, Math.min(vw - rw - PAD, leftEdge));
      menuLeft = Math.max(PAD, Math.min(vw - mw - PAD, leftEdge));
    }

    const totalH = (rxVisible ? rh : 0) + (rxVisible && menuVisible ? GAP : 0) + (menuVisible ? mh : 0);
    // Anchor near the tapped bubble; clamp smoothly inside the viewport while keeping rxBar on top!
    let unitTop = rect.top - (rxVisible ? rh + GAP : 0);
    if (unitTop + totalH > vh - PAD) {
      unitTop = vh - totalH - PAD;
    }
    if (unitTop < PAD) {
      unitTop = PAD;
    }

    const rxTop = unitTop;
    const menuTop = rxVisible ? (rxTop + rh + GAP) : unitTop;

    if (menuVisible) {
      const avail = Math.max(100, vh - menuTop - PAD);
      if (mh > avail) menu.style.maxHeight = avail + 'px';
      menu.style.left = menuLeft + 'px';
      menu.style.top = menuTop + 'px';
    }
    if (rxVisible) {
      rxBar.style.left = rxLeft + 'px';
      rxBar.style.top = rxTop + 'px';
    }
  };

  let expandReactions = null;

  // 1. Reaction pill bar (if message is active & not deleted; also allowed on Channels!)
  if (showRx) {
    rxBar.textContent = '';
    const fill = (emojis, expanded) => {
      rxBar.textContent = '';
      rxBar.classList.toggle('expanded', !!expanded);
      for (const emo of emojis) {
        const b = el('button', '', emo);
        b.type = 'button';
        b.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          closeMenus();
          const jid = state.currentJid;
          const rollback = applyOptimisticReaction(jid, m.id, emo);
          try {
            await postJson('/api/react', { jid, msgId: m.id, emoji: emo });
            loadMessages(true);
          } catch (err) {
            rollback?.();
            toast(err.message || 'Reaction failed');
          }
        });
        rxBar.appendChild(b);
      }
      if (!expanded) {
        const more = el('button', 'rx-more', '+');
        more.type = 'button';
        more.addEventListener('click', (ev) => {
          ev.stopPropagation();
          fill([...QUICK_REACTIONS, ...EXTRA_REACTIONS], true);
          positionMenus();
        });
        rxBar.appendChild(more);
      }
    };
    expandReactions = () => {
      menu.hidden = true;
      fill([...QUICK_REACTIONS, ...EXTRA_REACTIONS], true);
      rxBar.hidden = false;
      positionMenus();
    };
    fill(QUICK_REACTIONS, false);
    rxBar.hidden = false;
  }

  // 2. Context action menu (full modern WhatsApp Web tap-and-hold actions)
  menu.textContent = '';
  const addItem = (ico, label, fn, opts = {}) => {
    const danger = typeof opts === 'boolean' ? opts : !!opts.danger;
    const keepOpen = typeof opts === 'object' && !!opts.keepOpen;
    const btn = el('button', danger ? 'danger' : '');
    btn.type = 'button';
    const ic = el('span', 'menu-ico');
    ic.innerHTML = iconHtml(ico);
    btn.append(ic, el('span', '', label));
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!keepOpen) closeMenus();
      fn();
    });
    menu.appendChild(btn);
  };

  const canRecoverDel = !!(m.deleted && hasRecoverableDeletedContent(m));
  const isRecoveredDel = !!(canRecoverDel && m.id && revealedDeletedIds.has(String(m.id)));
  const hideDel = !!(m.deleted && !isRecoveredDel);
  const actM = isRecoveredDel
    ? { ...m, ...(m.recovered && typeof m.recovered === 'object' ? m.recovered : {}), deleted: false }
    : m;

  if (canRecoverDel) {
    addItem(isRecoveredDel ? 'eyeOff' : 'eye', isRecoveredDel ? 'Hide deleted' : deletedRecoveryLabel(m), () => {
      toggleRecoverDeleted(m);
    });
  }
  if (!m.deleted && !m.history && !state.readOnly && !state.currentBlocked) {
    addItem('reply', 'Reply', () => callbacks.onReply(m));
  }
  if (actM.text && !hideDel) {
    addItem('copy', 'Copy', async () => {
      const ok = await copyToClipboard(actM.text);
      toast(ok ? 'Copied to clipboard' : 'Copy unavailable');
    });
  }
  if (showRx && expandReactions) {
    addItem('emoji', 'React', () => expandReactions(), { keepOpen: true });
  }
  if (!hideDel && !m.history) {
    addItem('forward', 'Forward', () => callbacks.onForward(actM));
  }
  const canEdit = m.fromMe && !m.deleted && !m.media && !m.poll && !m.history && m.ts && (Date.now() - m.ts < MY_EDIT_MS);
  if (canEdit) {
    addItem('edit', 'Edit', () => callbacks.onEdit(m));
  }
  if (!m.deleted && !m.history && !state.readOnly && !state.currentBlocked && !state.currentIsChannel && state.connected) {
    const isPinned = state.pinnedMessage?.msgId === m.id;
    addItem('pin', isPinned ? 'Unpin' : 'Pin', () => {
      if (isPinned) unpinMessageDirect(m);
      else openPinModal(m);
    });
  }
  if (!m.deleted && !m.history) {
    const isStarred = state.starred.has(m.id);
    addItem('star', isStarred ? 'Unstar' : 'Star', async () => {
      try {
        await postJson('/api/star', { jid: state.currentJid, msgId: m.id, star: !isStarred });
        if (isStarred) state.starred.delete(m.id); else state.starred.add(m.id);
        saveLocalSet('june_starred', state.starred);
        toast(isStarred ? 'Message unstarred' : 'Message starred');
      } catch (err) { toast(err.message || 'Star failed'); }
    });
  }
  if (actM.media && !hideDel && !actM.viewOnce && actM.id) {
    addItem('download', 'Download', () => {
      const a = document.createElement('a');
      a.href = `/api/media?jid=${encodeURIComponent(state.currentJid)}&id=${encodeURIComponent(actM.id)}&download=1`;
      a.download = actM.media.fileName || `june-${actM.media.kind || 'media'}-${actM.id}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
  }
  if (m.id && !m.pending && !state.currentIsChannel) {
    addItem('select', 'Select', () => {
      setSelectMode(true);
      toggleMessageSelected(m.id, bubble.closest('.msg-row'));
    });
  }
  addItem('info', 'Message info', () => callbacks.onInfo(m));
  // Subtle WhatsApp Web horizontal divider right above Delete
  if (m.id && !m.pending) {
    if (menu.children.length) menu.appendChild(el('div', 'menu-sep'));
    addItem('trash', 'Delete', () => openDeleteModal([m]), { danger: true });
  }

  menu.hidden = false;
  positionMenus();
}

function bindGlobalDismiss() {
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('#rx-bar, #msg-menu, .bubble-hover-btn')) closeMenus();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeMenus();
      closeDeleteModal();
      closePinModal();
      closeLightbox();
    }
  });
}

/* ── Scroll-to-Bottom Button & Infinite Scroll Up ───────────────────────── */
function updateScrollBottomBtn() {
  const box = $('messages');
  const btn = $('scroll-bottom-btn');
  const badge = $('scroll-bottom-badge');
  if (!box || !btn) return;
  const far = box.scrollHeight - box.scrollTop - box.clientHeight > 180;
  btn.hidden = !far;
  if (!far) unreadBelowCount = 0;
  if (badge) {
    badge.hidden = unreadBelowCount <= 0;
    if (unreadBelowCount > 0) badge.textContent = String(unreadBelowCount);
  }
}

function bindScrollBehavior() {
  const box = $('messages');
  const btn = $('scroll-bottom-btn');
  if (!box) return;
  box.addEventListener('scroll', () => {
    updateScrollBottomBtn();
    if (box.scrollTop < 60 && state.hasMore) loadOlder();
  }, { passive: true });

  btn?.addEventListener('click', () => {
    box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
    unreadBelowCount = 0;
    updateScrollBottomBtn();
  });
}

/* ── Jump to Message & In-Chat Search ───────────────────────────────────── */
export async function jumpToMessage(id) {
  if (!id) return;
  const findRow = () => $('messages')?.querySelector(`[data-msg-id="${CSS.escape(String(id))}"]`);
  let row = findRow();
  let tries = 0;
  while (!row && state.hasMore && tries < 6) {
    const ok = await loadOlder();
    if (!ok) break;
    row = findRow();
    tries++;
  }
  if (!row) {
    toast('Message not loaded in recent history');
    return;
  }
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1600);
}

let inSearchTimer = null;
function bindInChatSearch() {
  const btn = $('head-search');
  const bar = $('in-search');
  const input = $('in-search-input');
  const closeBtn = $('in-search-close');
  const resBox = $('in-search-results');

  btn?.addEventListener('click', () => {
    bar.hidden = !bar.hidden;
    if (!bar.hidden) { input.value = ''; resBox.textContent = ''; input.focus(); }
  });
  closeBtn?.addEventListener('click', () => { bar.hidden = true; });
  input?.addEventListener('input', () => {
    clearTimeout(inSearchTimer);
    const q = input.value.trim();
    if (!q) { resBox.textContent = ''; return; }
    inSearchTimer = setTimeout(async () => {
      try {
        const r = await api(`/api/search?q=${encodeURIComponent(q)}&jid=${encodeURIComponent(state.currentJid)}&limit=30`);
        resBox.textContent = '';
        const list = r.results || [];
        if (!list.length) { resBox.appendChild(el('div', 'list-empty', 'No matches')); return; }
        for (const item of list) {
          const sr = el('div', 'sr-item');
          sr.append(el('span', 'sr-text', item.text), el('span', 'sr-ts', fmtTime(item.ts)));
          sr.addEventListener('click', () => { bar.hidden = true; jumpToMessage(item.msgId); });
          resBox.appendChild(sr);
        }
      } catch (_) {}
    }, 220);
  });
}

export function openInChatSearch() {
  const bar = $('in-search');
  const input = $('in-search-input');
  const resBox = $('in-search-results');
  if (!bar) return;
  bar.hidden = false;
  if (input) { input.value = ''; input.focus(); }
  if (resBox) resBox.textContent = '';
}

/* ── Media Lightbox ─────────────────────────────────────────────────────── */
export function openLightbox(kind, src, caption) {
  const lb = $('lightbox');
  const stage = $('lb-stage');
  const dl = $('lb-download');
  const cap = $('lb-caption');
  stage.textContent = '';
  cap.textContent = caption || '';
  dl.href = src;

  if (kind === 'video') {
    const v = document.createElement('video');
    v.src = src; v.controls = true; v.autoplay = true; v.playsInline = true;
    stage.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.src = src; img.alt = caption || 'Photo';
    stage.appendChild(img);
  }
  lb.hidden = false;
}

export function closeLightbox() {
  const lb = $('lightbox');
  if (!lb || lb.hidden) return;
  lb.hidden = true;
  $('lb-stage').textContent = '';
}

function bindLightbox() {
  $('lb-close')?.addEventListener('click', closeLightbox);
  $('lb-stage')?.addEventListener('click', (ev) => {
    if (ev.target === $('lb-stage')) closeLightbox();
  });
}

/* ── Group Admins Modal (when group is admin-only) ──────────────────────── */
let cachedAdmins = [];
function bindAdminsModal() {
  $('admin-only-link')?.addEventListener('click', openAdminsModal);
  $('admins-close')?.addEventListener('click', () => { $('admins-modal').hidden = true; });
  $('admins-modal')?.addEventListener('click', (ev) => { if (ev.target === $('admins-modal')) $('admins-modal').hidden = true; });
  $('admins-search')?.addEventListener('input', (ev) => renderAdminsList(ev.target.value));
}

async function openAdminsModal() {
  if (!state.currentJid) return;
  $('admins-modal').hidden = false;
  $('admins-search').value = '';
  $('admins-list').textContent = '';
  $('admins-list').appendChild(el('div', 'list-empty', 'Loading admins…'));
  try {
    const r = await api(`/api/groupmembers?jid=${encodeURIComponent(state.currentJid)}`);
    cachedAdmins = (r.members || []).filter((m) => (m.admin || m.isAdmin) && !(m.me || m.isMe));
    renderAdminsList('');
  } catch (err) {
    $('admins-list').textContent = '';
    $('admins-list').appendChild(el('div', 'list-empty', err.message || 'Could not load admins'));
  }
}

function renderAdminsList(q) {
  const box = $('admins-list');
  box.textContent = '';
  const ql = String(q || '').trim().toLowerCase();
  const filtered = cachedAdmins.filter((a) => !ql || (a.name || '').toLowerCase().includes(ql) || (a.number || '').includes(ql));
  if (!filtered.length) {
    box.appendChild(el('div', 'list-empty', 'No admins found'));
    return;
  }
  for (const a of filtered) {
    const btn = el('button', 'pick-row');
    btn.type = 'button';
    btn.appendChild(createAvatar(a.jid, a.name || a.number, 'xs'));
    const col = el('div', 'nc-text');
    col.appendChild(el('div', 'nc-name', a.name || a.number || a.jid.split('@')[0]));
    if (a.number) col.appendChild(el('div', 'nc-sub', '+' + a.number));
    btn.appendChild(col);
    btn.addEventListener('click', () => {
      $('admins-modal').hidden = true;
      callbacks.onOpenChat(a.jid, a.name || a.number, false);
    });
    box.appendChild(btn);
  }
}

/* ── Pending Group Join Requests Modal ──────────────────────────────────── */
let pendingJoinReqs = [];
let jrActionBusy = false;

function bindJoinRequestsModal() {
  $('jr-review-btn')?.addEventListener('click', openJoinRequestsModal);
  $('jr-dismiss-btn')?.addEventListener('click', () => {
    if (state.currentJid) state.dismissedJoinBanners.add(state.currentJid);
    renderJoinRequestsBanner();
  });
  $('jr-modal-close')?.addEventListener('click', () => { $('join-requests-modal').hidden = true; });
  $('join-requests-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('join-requests-modal')) $('join-requests-modal').hidden = true;
  });
  $('jr-approve-all')?.addEventListener('click', () => handleJoinRequestAction(pendingJoinReqs, 'approve'));
  $('jr-reject-all')?.addEventListener('click', () => handleJoinRequestAction(pendingJoinReqs, 'reject'));
}

function fmtJoinRequestSub(req) {
  const parts = [];
  if (req.phone && req.name !== req.phone) parts.push(req.phone);
  if (req.requestMethod === 'invite_link') parts.push('via invite link');
  else if (req.requestMethod === 'non_admin_add') parts.push('invited by member');
  else if (req.requestMethod === 'linked_group_join') parts.push('via community');
  if (req.requestTime) parts.push(fmtLastSeen(req.requestTime));
  return parts.join(' · ') || 'Requested to join';
}

async function openJoinRequestsModal() {
  if (!state.currentJid || !state.currentIsGroup) return;
  const modal = $('join-requests-modal');
  const list = $('jr-modal-list');
  const bulk = $('jr-modal-bulk');
  if (!modal || !list) return;
  modal.hidden = false;
  if (bulk) bulk.hidden = true;
  list.textContent = '';
  list.appendChild(el('div', 'list-empty', 'Loading pending requests…'));
  try {
    const r = await api(`/api/group/requests?jid=${encodeURIComponent(state.currentJid)}`);
    pendingJoinReqs = r.requests || [];
    state.pendingRequestsCount = pendingJoinReqs.length;
    renderJoinRequestsBanner();
    renderJoinRequestsList();
  } catch (err) {
    list.textContent = '';
    list.appendChild(el('div', 'list-empty', err.message || 'Could not load pending requests'));
  }
}

function renderJoinRequestsList() {
  const list = $('jr-modal-list');
  const bulk = $('jr-modal-bulk');
  if (!list) return;
  list.textContent = '';
  if (bulk) bulk.hidden = pendingJoinReqs.length < 2;
  if (!pendingJoinReqs.length) {
    list.appendChild(el('div', 'list-empty', 'No pending join requests'));
    return;
  }
  for (const req of pendingJoinReqs) {
    const row = el('div', 'jr-row');
    row.appendChild(createAvatar(req.jid, req.name || req.phone, 'xs'));
    const info = el('div', 'jr-info');
    info.appendChild(el('div', 'nc-name', req.name || req.phone || req.jid.split('@')[0]));
    info.appendChild(el('div', 'nc-sub', fmtJoinRequestSub(req)));
    row.appendChild(info);

    const actions = el('div', 'jr-actions');
    const rejBtn = el('button', 'jr-btn jr-btn-reject');
    rejBtn.type = 'button';
    rejBtn.title = 'Reject';
    rejBtn.setAttribute('aria-label', 'Reject');
    rejBtn.innerHTML = iconHtml('close');
    rejBtn.disabled = jrActionBusy;
    rejBtn.addEventListener('click', () => handleJoinRequestAction([req], 'reject'));

    const appBtn = el('button', 'jr-btn jr-btn-approve');
    appBtn.type = 'button';
    appBtn.title = 'Approve';
    appBtn.setAttribute('aria-label', 'Approve');
    appBtn.innerHTML = iconHtml('check');
    appBtn.disabled = jrActionBusy;
    appBtn.addEventListener('click', () => handleJoinRequestAction([req], 'approve'));

    actions.append(rejBtn, appBtn);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

async function handleJoinRequestAction(items, action) {
  if (!state.currentJid || !items.length || jrActionBusy) return;
  const jid = state.currentJid;
  jrActionBusy = true;
  renderJoinRequestsList();
  try {
    const participants = items.map((x) => ({ jid: x.jid, altJid: x.altJid || null }));
    const r = await postJson('/api/group/requests', { jid, participants, action });
    const okCount = (r.results || []).filter((x) => x.ok).length;
    pendingJoinReqs = Array.isArray(r.requests) ? r.requests : [];
    state.pendingRequestsCount = pendingJoinReqs.length;
    renderJoinRequestsBanner();
    renderJoinRequestsList();
    toast(
      okCount > 0
        ? (action === 'approve' ? `Approved ${okCount} request${okCount === 1 ? '' : 's'}` : `Declined ${okCount} request${okCount === 1 ? '' : 's'}`)
        : 'Could not update request'
    );
    if (!pendingJoinReqs.length) {
      $('join-requests-modal').hidden = true;
    }
    loadMessages(true);
  } catch (err) {
    toast(err?.message || 'Request update failed');
  } finally {
    jrActionBusy = false;
    renderJoinRequestsList();
  }
}
