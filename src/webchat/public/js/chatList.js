// Keyed Chat List, Search, Filter Pills, Swipe Actions, Calls & Updates Tabs

import { api, postJson } from './api.js';
import { $, el, fmtChatTime, fmtTime, fmtCallTime, createAvatar, updateAvatar, applyAvatarStatusRing, preloadAvatar, preloadAvatarsBatch, toast } from './dom.js';
import { iconHtml } from './icons.js';
import { setFormattedSingleLine } from './format.js';
import { state } from './state.js';
import { dismissChatNotifications, syncDismissedNotifications } from './notifications.js';

let callbacks = {
  onOpenChat: () => {},
  onOpenStatus: () => {},
  onAddStatus: () => {},
  onChatsUpdated: () => {},
  onChatsLoaded: () => {},
  onPrefetchChat: () => {},
};

export function initChatList(cbs) {
  callbacks = { ...callbacks, ...cbs };
  bindSearch();
  bindFilters();
  bindHiddenUpdatesModal();
}

/* ── Keyed DOM Reconciliation for Chat Rows (zero flicker / zero scroll jump) ── */
const rowCache = new Map(); // jid -> { wrap, item, av, nameEl, timeEl, previewEl, pinEl, unreadEl, data }

function buildChatRow(c) {
  const wrap = el('div', 'swipe-wrap');
  wrap.dataset.jid = c.jid;

  const leftAct = buildSwipeActions(c, 'left', wrap);
  const rightAct = buildSwipeActions(c, 'right', wrap);

  const item = el('div', 'chat-item');
  item.setAttribute('role', 'listitem');
  const av = createAvatar(c.jid, c.name || c.number);

  const col = el('div', 'chat-col');
  const row1 = el('div', 'chat-row1');
  const nameEl = el('span', 'chat-name');
  const timeEl = el('span', 'chat-time');
  row1.append(nameEl, timeEl);

  const row2 = el('div', 'chat-row2');
  const previewWrap = el('span', 'chat-preview-wrap');
  const tickEl = el('span', 'chat-tick');
  tickEl.hidden = true;
  const senderEl = el('span', 'chat-sender');
  senderEl.hidden = true;
  const mediaEl = el('span', 'chat-media-ico');
  mediaEl.hidden = true;
  const previewEl = el('span', 'chat-preview');
  previewWrap.append(tickEl, senderEl, mediaEl, previewEl);

  const badges = el('span', 'chat-badges');
  const muteEl = el('span', 'mute-ico');
  muteEl.innerHTML = iconHtml('muted');
  muteEl.hidden = true;
  const pinEl = el('span', 'pin-ico');
  pinEl.innerHTML = iconHtml('pin');
  const mentionEl = el('span', 'mention-ico', '@');
  mentionEl.hidden = true;
  const unreadEl = el('span', 'unread-pill');
  badges.append(muteEl, pinEl, mentionEl, unreadEl);
  row2.append(previewWrap, badges);

  col.append(row1, row2);
  item.append(av, col);

  const entry = {
    wrap, item, av, nameEl, timeEl, tickEl, senderEl, mediaEl, previewEl,
    muteEl, pinEl, mentionEl, unreadEl, leftAct, rightAct, data: c,
  };

  av.addEventListener('click', (ev) => {
    const cur = entry.data;
    if (!shouldShowChatListStatusRing(cur)) return;
    if (wrap.classList.contains('open-left') || wrap.classList.contains('open-right')) {
      ev.stopPropagation();
      closeSwipe(wrap);
      return;
    }
    ev.stopPropagation();
    callbacks.onOpenStatus({ sender: cur.jid, name: cur.name || cur.number });
  });

  item.addEventListener('pointerdown', () => {
    const cur = entry.data;
    if (cur?.jid) callbacks.onPrefetchChat?.(cur.jid);
  }, { passive: true });

  item.addEventListener('click', () => {
    if (wrap.classList.contains('open-left') || wrap.classList.contains('open-right')) {
      closeSwipe(wrap);
      return;
    }
    const cur = entry.data;
    callbacks.onOpenChat(cur.jid, cur.name, cur.isGroup);
  });

  attachChatSwipe(wrap, item);
  wrap.append(leftAct, rightAct, item);
  patchChatRow(entry, c);
  return entry;
}

const INVISIBLE_NAME_RE = /[\s\u00A0\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFEFF\uFFA0]+/g;

const MEDIA_PREFIX_RULES = [
  { re: /^①\s*(Opened|Photo|Video|Voice message|View once)(?::\s*)?/u, kind: 'viewonce', fallback: 'View once' },
  { re: /^◎\s*/u, kind: 'statusMention', fallback: '@ Status mention' },
  { re: /^📞\s*/u, kind: 'call', fallback: 'Voice call' },
  { re: /^🖼️\s*(Photo|Album)(?::\s*)?/u, kind: 'image', fallback: 'Photo' },
  { re: /^🎬\s*(Video note|Video)(?::\s*)?/u, kind: 'video', fallback: 'Video' },
  { re: /^🎵\s*(Voice message|Audio)(?::\s*)?/u, kind: 'audio', fallback: 'Audio' },
  { re: /^🩹\s*Sticker(?::\s*)?/u, kind: 'sticker', fallback: 'Sticker' },
  { re: /^📄\s*Document(?::\s*)?/u, kind: 'document', fallback: 'Document' },
  { re: /^📍\s*(Live location|Location)(?::\s*)?/u, kind: 'location', fallback: 'Location' },
  { re: /^👤\s*(Contacts|Contact)(?::\s*)?/u, kind: 'contact', fallback: 'Contact' },
  { re: /^📊\s*(Poll vote|Poll)(?::\s*)?/u, kind: 'poll', fallback: 'Poll' },
];

const MEDIA_ICON_MAP = {
  viewonce: 'viewOnce',
  statusMention: 'mediaStatus',
  call: 'mediaCall',
  image: 'mediaPhoto',
  video: 'mediaVideo',
  audio: 'mediaAudio',
  ptt: 'mediaVoice',
  sticker: 'mediaSticker',
  link: 'mediaLink',
  document: 'mediaDoc',
  location: 'mediaLocation',
  contact: 'mediaContact',
  poll: 'mediaPoll',
  joinRequest: 'userPlus',
  suspended: 'block',
};

const PREVIEW_URL_RE = /(?:^|\s)(?:https?:\/\/|www\.)\S+/i;

function cleanPreviewText(s) {
  return String(s || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatPreviewForRow(c) {
  if (c.blocked) {
    return { text: c.preview || (c.isBusiness ? 'You blocked this business' : 'You blocked this person'), icon: '' };
  }
  if (c.suspended) {
    return { text: c.preview || 'This group is suspended', icon: MEDIA_ICON_MAP.suspended, italic: true };
  }
  let text = String(c.preview || '');
  let kind = c.lastMediaKind || null;
  if (!c.isReactionPreview && text) {
    for (const rule of MEDIA_PREFIX_RULES) {
      const m = rule.re.exec(text);
      if (m) {
        if (!kind) kind = rule.kind;
        const rest = text.slice(m[0].length).trim();
        text = rest || (kind === 'ptt' ? 'Voice message' : (m[1] || rule.fallback));
        break;
      }
    }
    if (!kind && !c.lastFromMe && /requested to join\.?$/i.test(text)) {
      kind = 'joinRequest';
    }
    if (!kind && PREVIEW_URL_RE.test(text)) {
      kind = 'link';
    }
  }
  if (kind === 'call' && /\bvideo\b/i.test(text)) {
    kind = 'video';
  }
  if ((kind === 'call' || kind === 'video') && c.lastFromMe && /^unanswered\s+(voice|video)\s+call$/i.test(text)) {
    text = /\bvideo\b/i.test(text) ? 'Video call' : 'Voice call';
  }
  return { text: cleanPreviewText(text), icon: kind ? (MEDIA_ICON_MAP[kind] || '') : '', italic: false, isCall: kind === 'call' || /^📞\s/.test(String(c.preview || '')) };
}

function patchTick(tickEl, c) {
  const isCallPreview = c.lastMediaKind === 'call' || c.lastMediaKind === 'missedCall' || /^📞\s/.test(String(c.preview || ''));
  const show = Boolean(!c.blocked && c.lastFromMe && !c.isReactionPreview && !isCallPreview && c.preview);
  tickEl.hidden = !show;
  if (!show) return;
  const st = c.lastStatus;
  let icon = 'tick1';
  let cls = 'chat-tick';
  if (st === 0) {
    icon = 'alert';
    cls = 'chat-tick err';
  } else if (st === 1) {
    icon = 'clock';
  } else if (st === 3) {
    icon = 'tick2';
  } else if (st === 4 || st === 5) {
    icon = 'tick2';
    cls = 'chat-tick read';
  }
  if (tickEl.className !== cls) tickEl.className = cls;
  if (tickEl.dataset.icon !== icon) {
    tickEl.dataset.icon = icon;
    tickEl.innerHTML = iconHtml(icon);
  }
}

function shouldShowChatListStatusRing(c) {
  if (!c || !c.hasStatus) return false;
  if (c.statusViewed) return false;
  if (Array.isArray(c.statusSegments) && c.statusSegments.length > 0) {
    return c.statusSegments.some(Boolean);
  }
  if (typeof c.statusUnread === 'number') return c.statusUnread > 0;
  return true;
}

function patchChatRow(entry, c) {
  entry.data = c;
  const active = c.jid === state.currentJid;
  const unread = Number(c.unread) || 0;

  entry.item.classList.toggle('active', active);
  entry.item.classList.toggle('has-unread', unread > 0);
  entry.item.classList.toggle('is-blocked', !!c.blocked);

  const rawName = String(c.name || '');
  const hasVisibleName = rawName.replace(INVISIBLE_NAME_RE, '').length > 0;
  const displayName = hasVisibleName ? rawName : (c.number || c.jid.split('@')[0]);
  updateAvatar(entry.av, c.jid, displayName);
  const showRing = shouldShowChatListStatusRing(c);
  applyAvatarStatusRing(entry.av, {
    hasStatus: showRing,
    count: c.statusCount,
    unread: c.statusUnread,
    viewed: !!c.statusViewed,
    segments: c.statusSegments,
  });
  if (showRing) {
    entry.av.setAttribute('role', 'button');
    entry.av.setAttribute('aria-label', `View ${displayName}'s status`);
    entry.av.title = `View ${displayName}'s status`;
  } else {
    entry.av.removeAttribute('role');
    entry.av.removeAttribute('aria-label');
    entry.av.removeAttribute('title');
  }
  if (entry.nameEl.textContent !== displayName) entry.nameEl.textContent = displayName;

  const tStr = fmtChatTime(c.lastTs);
  if (entry.timeEl.textContent !== tStr) entry.timeEl.textContent = tStr;

  patchTick(entry.tickEl, c);

  const prev = formatPreviewForRow(c);
  const showSender = Boolean(c.isGroup && !c.lastFromMe && !c.isReactionPreview && !c.blocked && !c.suspended && c.lastSender && prev.text);
  entry.senderEl.hidden = !showSender;
  if (showSender) {
    const senderTxt = `${c.lastSender}:`;
    if (entry.senderEl.textContent !== senderTxt) entry.senderEl.textContent = senderTxt;
  }
  if (prev.icon) {
    entry.mediaEl.hidden = false;
    entry.mediaEl.classList.toggle('is-missed-call', !!prev.isCall && !c.lastFromMe && /\bmissed\b/i.test(prev.text));
    if (entry.mediaEl.dataset.icon !== prev.icon) {
      entry.mediaEl.dataset.icon = prev.icon;
      entry.mediaEl.innerHTML = iconHtml(prev.icon);
    }
  } else {
    entry.mediaEl.hidden = true;
    entry.mediaEl.classList.remove('is-missed-call');
  }
  entry.previewEl.classList.toggle('is-italic', !!prev.italic);
  setFormattedSingleLine(entry.previewEl, prev.text);

  entry.muteEl.hidden = !c.muted;
  entry.pinEl.hidden = !c.pinned;
  entry.mentionEl.hidden = !(Number(c.unreadMentions) > 0 && unread > 0);
  entry.unreadEl.hidden = unread <= 0;
  if (unread > 0) {
    const label = unread > 99 ? '99+' : String(unread);
    if (entry.unreadEl.textContent !== label) entry.unreadEl.textContent = label;
  }

  // Keep swipe action button labels fresh
  const archBtn = entry.leftAct.querySelector('.archive');
  if (archBtn) archBtn.textContent = c.archived ? 'Unarchive' : 'Archive';
  const unrdBtn = entry.rightAct.querySelector('.unread');
  if (unrdBtn) unrdBtn.textContent = unread > 0 ? 'Read' : 'Unread';
  const pinBtn = entry.rightAct.querySelector('.pin');
  if (pinBtn) pinBtn.textContent = c.pinned ? 'Unpin' : 'Pin';
}

function buildSwipeActions(c, side, wrap) {
  const box = el('div', 'swipe-actions ' + side);
  const defs = side === 'left'
    ? [
        { cls: 'more', label: 'Open', run: () => { const cur = rowCache.get(c.jid)?.data || c; callbacks.onOpenChat(cur.jid, cur.name, cur.isGroup); } },
        { cls: 'archive', label: c.archived ? 'Unarchive' : 'Archive', run: () => { const cur = rowCache.get(c.jid)?.data || c; doChatAction(cur, cur.archived ? 'unarchive' : 'archive'); } },
      ]
    : [
        { cls: 'unread', label: c.unread > 0 ? 'Read' : 'Unread', run: () => { const cur = rowCache.get(c.jid)?.data || c; doChatAction(cur, cur.unread > 0 ? 'markRead' : 'markUnread'); } },
        { cls: 'pin', label: c.pinned ? 'Unpin' : 'Pin', run: () => { const cur = rowCache.get(c.jid)?.data || c; doChatAction(cur, cur.pinned ? 'unpin' : 'pin'); } },
      ];
  for (const d of defs) {
    const btn = el('button', 'swipe-btn ' + d.cls, d.label);
    btn.type = 'button';
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeSwipe(wrap);
      d.run();
    });
    box.appendChild(btn);
  }
  return box;
}

function closeSwipe(wrap) {
  if (!wrap) return;
  wrap.classList.remove('open-left', 'open-right');
  const item = wrap.querySelector('.chat-item');
  if (item) item.style.transform = '';
}

async function doChatAction(c, action) {
  const target = state.chats.find((x) => x.jid === c.jid) || c;
  const snapshot = {
    archived: target.archived,
    pinned: target.pinned,
    unread: target.unread,
    favorite: target.favorite,
  };
  // 0ms Optimistic UI update so archive/pin/unread/favorite feel instantaneous!
  if (action === 'archive') target.archived = true;
  else if (action === 'unarchive') target.archived = false;
  else if (action === 'pin') target.pinned = true;
  else if (action === 'unpin') target.pinned = false;
  else if (action === 'markRead') {
    target.unread = 0;
    dismissChatNotifications(c.jid);
  }
  else if (action === 'markUnread') target.unread = Math.max(1, Number(target.unread) || 0);
  else if (action === 'favorite') target.favorite = true;
  else if (action === 'unfavorite') target.favorite = false;
  lastChatsSig = '';
  renderChats();

  try {
    await postJson('/api/chat/action', { jid: c.jid, action });
    loadChats(true);
  } catch (err) {
    Object.assign(target, snapshot);
    lastChatsSig = '';
    renderChats();
    toast(err.message || 'Action failed');
  }
}

function attachChatSwipe(wrap, item) {
  const OPEN = 148;
  const SNAP = 76;
  let x0 = null, y0 = null, dx = 0, locked = false, startOpen = 0;

  item.addEventListener('touchstart', (ev) => {
    const t = ev.touches[0];
    x0 = t.clientX; y0 = t.clientY; dx = 0; locked = false;
    startOpen = wrap.classList.contains('open-left') ? -OPEN : wrap.classList.contains('open-right') ? OPEN : 0;
    item.style.transition = 'none';
    state.swiping = true;
  }, { passive: true });

  item.addEventListener('touchmove', (ev) => {
    if (x0 == null) return;
    const t = ev.touches[0];
    const mx = t.clientX - x0;
    const my = t.clientY - y0;
    if (!locked) {
      if (Math.abs(my) > 12 && Math.abs(my) > Math.abs(mx)) { x0 = null; return; }
      if (Math.abs(mx) > 12) locked = true; else return;
    }
    dx = mx;
    const pos = Math.max(-OPEN, Math.min(OPEN, startOpen + dx));
    item.style.transform = `translateX(${pos}px)`;
  }, { passive: true });

  const end = () => {
    state.swiping = false;
    if (x0 == null && !locked) {
      if (state.chatsDirty) renderChats();
      return;
    }
    const pos = startOpen + dx;
    x0 = null; locked = false;
    item.style.transition = '';
    wrap.classList.remove('open-left', 'open-right');
    if (Math.abs(dx) < 12) { closeSwipe(wrap); return; }
    if (pos <= -SNAP) { wrap.classList.add('open-left'); item.style.transform = `translateX(-${OPEN}px)`; }
    else if (pos >= SNAP) { wrap.classList.add('open-right'); item.style.transform = `translateX(${OPEN}px)`; }
    else item.style.transform = '';
    dx = 0;
    if (state.chatsDirty && !document.querySelector('.swipe-wrap.open-left, .swipe-wrap.open-right')) {
      state.chatsDirty = false;
      renderChats();
    }
  };
  item.addEventListener('touchend', end);
  item.addEventListener('touchcancel', end);
}

/* ── Load & Render Chats ────────────────────────────────────────────────── */
let lastChatsSig = '';
let loadChatsInFlight = null;
let queuedChatsReload = false;
let queuedChatsForce = false;

export function applyLiveChatStatus(jid, msgId, nextStatus) {
  if (!jid || typeof nextStatus !== 'number' || !Array.isArray(state.chats)) return false;
  const c = state.chats.find((x) => x.jid === jid);
  if (!c || !c.lastFromMe || c.blocked) return false;
  if (msgId && c.lastMsgId && c.lastMsgId !== String(msgId)) return false;
  if (c.lastStatus != null && nextStatus !== 0 && nextStatus <= c.lastStatus) return false;
  c.lastStatus = nextStatus;
  lastChatsSig = '';
  if (!state.searchQuery.trim() && !state.swiping && !document.querySelector('.swipe-wrap.open-left, .swipe-wrap.open-right')) {
    renderChats();
  }
  return true;
}

// 0ms ZERO-ROUND-TRIP live chat list row update directly from SSE message payload!
export function applyLiveChatPatch(patch) {
  if (!patch || !patch.jid || !Array.isArray(state.chats)) return false;
  const jid = String(patch.jid);
  const existing = state.chats.find((x) => x.jid === jid);
  const isViewing = state.currentJid === jid && !document.hidden;
  const nextTs = Number(patch.lastTs) || Date.now();
  if (existing) {
    // Never overwrite a newer message with an older out-of-order replay.
    if (existing.lastTs && nextTs < existing.lastTs && existing.lastMsgId && existing.lastMsgId !== patch.lastMsgId) {
      return false;
    }
    const isDup = Boolean(patch.lastMsgId && existing.lastMsgId && existing.lastMsgId === patch.lastMsgId);
    if (patch.name && (!existing.name || existing.name === existing.number)) existing.name = patch.name;
    if (typeof patch.preview === 'string' && patch.preview) existing.preview = patch.preview;
    existing.lastTs = Math.max(existing.lastTs || 0, nextTs);
    if (patch.lastMsgId) existing.lastMsgId = patch.lastMsgId;
    existing.lastFromMe = !!patch.lastFromMe;
    existing.lastStatus = patch.lastFromMe ? (patch.lastStatus ?? existing.lastStatus) : null;
    existing.lastMediaKind = patch.lastMediaKind ?? null;
    existing.lastSender = patch.lastSender ?? null;
    existing.isReactionPreview = !!patch.isReactionPreview;
    if (patch.clearUnread || isViewing) {
      existing.unread = 0;
      existing.manualUnread = false;
    } else if (!isDup && Number(patch.unreadDelta) > 0) {
      existing.unread = (Number(existing.unread) || 0) + Number(patch.unreadDelta);
    }
  } else {
    state.chats.unshift({
      jid,
      isGroup: !!patch.isGroup,
      name: patch.name || patch.number || jid.split('@')[0],
      number: patch.number || jid.split('@')[0],
      preview: patch.preview || '',
      lastTs: nextTs,
      lastMsgId: patch.lastMsgId || '',
      lastFromMe: !!patch.lastFromMe,
      lastStatus: patch.lastFromMe ? (patch.lastStatus ?? null) : null,
      lastMediaKind: patch.lastMediaKind ?? null,
      lastSender: patch.lastSender ?? null,
      isReactionPreview: !!patch.isReactionPreview,
      blocked: false,
      isBusiness: false,
      suspended: false,
      hasStatus: false,
      statusViewed: false,
      statusCount: 0,
      statusUnread: 0,
      statusSegments: null,
      unreadMentions: 0,
      count: 1,
      muted: false,
      archived: false,
      pinned: false,
      favorite: false,
      manualUnread: false,
      unread: (patch.clearUnread || isViewing) ? 0 : Math.max(0, Number(patch.unreadDelta) || 0),
    });
  }
  state.chats.sort((a, b) => (Number(!!b.pinned) - Number(!!a.pinned)) || ((b.lastTs || 0) - (a.lastTs || 0)));
  updateTotalUnreadBadge();
  lastChatsSig = '';
  if (!state.searchQuery.trim() && !state.swiping && !document.querySelector('.swipe-wrap.open-left, .swipe-wrap.open-right')) {
    renderChats();
  }
  return true;
}

export async function loadChats(force = false) {
  if (loadChatsInFlight) {
    queuedChatsReload = true;
    if (force) queuedChatsForce = true;
    return loadChatsInFlight;
  }
  queuedChatsReload = false;
  queuedChatsForce = false;
  loadChatsInFlight = (async () => {
    try {
      const r = await api('/api/chats?limit=250');
      const next = r.chats || [];
      const sig = JSON.stringify(next) + '|' + String(r.unreadChats ?? '');
      const changed = sig !== lastChatsSig;
      state.chats = next;
      updateTotalUnreadBadge(typeof r.unreadChats === 'number' ? r.unreadChats : null);
      syncDismissedNotifications(next);
      // Warm active chat avatars first, then ALL archived chat avatars into browser + SW cache
      // so scrolling or opening Archived chats renders every profile picture instantaneously.
      const warmOrder = [
        ...next.filter((c) => !c.archived && c.jid).map((c) => c.jid),
        ...next.filter((c) => c.archived && c.jid).map((c) => c.jid),
      ];
      if (warmOrder.length) preloadAvatarsBatch(warmOrder, { concurrency: 6 });
      callbacks.onChatsLoaded?.(next);
      if (!changed && !force) return;
      lastChatsSig = sig;
      state.chatsDirty = true;
      if (state.searchQuery.trim()) return;
      if (state.swiping || document.querySelector('.swipe-wrap.open-left, .swipe-wrap.open-right')) return;
      state.chatsDirty = false;
      renderChats();
    } catch (_) {}
  })().finally(() => {
    loadChatsInFlight = null;
    if (queuedChatsReload) {
      const nextForce = queuedChatsForce;
      queuedChatsReload = false;
      queuedChatsForce = false;
      loadChats(nextForce);
    }
  });
  return loadChatsInFlight;
}

function updateTotalUnreadBadge(serverTotal = null) {
  const localTotal = state.chats.filter((c) => !c.archived && (c.unread || 0) > 0).length;
  const total = typeof serverTotal === 'number' && serverTotal >= localTotal ? serverTotal : localTotal;
  const badge = $('chats-badge');
  if (badge) {
    badge.hidden = total <= 0;
    if (total > 0) badge.textContent = total > 99 ? '99+' : String(total);
  }
  const unreadChip = document.querySelector('#filter-chips .chip[data-filter="unread"]');
  if (unreadChip) {
    unreadChip.textContent = total > 0 ? `Unread ${total}` : 'Unread';
  }
}

export function highlightActiveChat() {
  for (const [jid, entry] of rowCache) {
    entry.item.classList.toggle('active', jid === state.currentJid);
  }
}

export function renderChats() {
  const list = $('chat-list');
  if (!list) return;

  // If user is currently searching, defer to search renderer
  if (state.searchQuery.trim()) return;

  const archived = state.chats.filter((c) => c.archived);
  let active = state.chats.filter((c) => !c.archived);

  if (state.chatFilter === 'unread') active = active.filter((c) => (c.unread || 0) > 0);
  else if (state.chatFilter === 'favorites') active = active.filter((c) => !!c.favorite);
  else if (state.chatFilter === 'groups') active = active.filter((c) => c.isGroup);

  if (state.showArchived && !archived.length) state.showArchived = false;

  const desiredNodes = [];

  if (state.showArchived) {
    const back = el('div', 'archive-row');
    const ic = el('span', 'archive-ico');
    ic.innerHTML = iconHtml('back');
    back.append(ic, el('span', 'archive-label', 'Archived'));
    back.addEventListener('click', () => { state.showArchived = false; renderChats(); });
    desiredNodes.push(back);
  } else if (archived.length && state.chatFilter === 'all') {
    const archRow = el('div', 'archive-row');
    const ic = el('span', 'archive-ico');
    ic.innerHTML = iconHtml('archive');
    archRow.append(ic, el('span', 'archive-label', 'Archived'));
    // Official WhatsApp Web counts archived CHATS with unread messages (not sum of messages).
    const unreadChats = archived.filter((c) => (c.unread || 0) > 0).length;
    if (unreadChats > 0) archRow.appendChild(el('span', 'archive-count', String(unreadChats)));
    archRow.addEventListener('click', () => { state.showArchived = true; renderChats(); });
    desiredNodes.push(archRow);
  }

  const chipsEl = $('filter-chips');
  if (chipsEl) chipsEl.hidden = !!state.showArchived;

  const shown = state.showArchived ? archived : active;
  if (!shown.length) {
    const msg = state.showArchived
      ? 'No archived chats'
      : state.chatFilter === 'unread'
        ? 'No unread chats'
        : state.chatFilter === 'favorites'
          ? 'No favorite chats yet'
          : state.chatFilter === 'groups'
            ? 'No group chats yet'
            : 'No conversations yet. Messages appear here as WhatsApp syncs.';
    desiredNodes.push(el('div', 'list-empty', msg));
  } else {
    for (const c of shown) {
      let entry = rowCache.get(c.jid);
      if (!entry) {
        entry = buildChatRow(c);
        rowCache.set(c.jid, entry);
      } else {
        patchChatRow(entry, c);
      }
      desiredNodes.push(entry.wrap);
    }
  }

  // Reconcile DOM nodes in-place without destroying unchanged keyed rows
  reconcileChildren(list, desiredNodes);

  // Prune stale cache entries not in state.chats
  const validJids = new Set(state.chats.map((c) => c.jid));
  for (const jid of rowCache.keys()) {
    if (!validJids.has(jid)) rowCache.delete(jid);
  }
  callbacks.onChatsUpdated?.();
}

function reconcileChildren(container, desired) {
  const desiredSet = new Set(desired);
  // Remove obsolete nodes first
  for (const child of Array.from(container.children)) {
    if (!desiredSet.has(child)) child.remove();
  }
  // Insert / move nodes into exact order without re-inserting already-positioned nodes
  for (let i = 0; i < desired.length; i++) {
    const node = desired[i];
    const current = container.children[i];
    if (current !== node) {
      container.insertBefore(node, current || null);
    }
  }
}

/* ── Search & Filters ───────────────────────────────────────────────────── */
function bindFilters() {
  const chips = $('filter-chips');
  if (!chips) return;
  chips.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.chip');
    if (!btn) return;
    state.chatFilter = btn.dataset.filter || 'all';
    state.showArchived = false;
    chips.querySelectorAll('.chip').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    renderChats();
  });
}

let searchTimer = null;
function bindSearch() {
  const input = $('search');
  const clearBtn = $('search-clear');
  if (!input) return;

  input.addEventListener('input', () => {
    const q = input.value;
    state.searchQuery = q;
    if (clearBtn) clearBtn.hidden = !q;
    const chipsEl = $('filter-chips');
    if (chipsEl) chipsEl.hidden = !!q.trim() || !!state.showArchived;
    clearTimeout(searchTimer);
    if (!q.trim()) {
      renderChats();
      return;
    }
    renderLocalSearchPreview(q.trim());
    searchTimer = setTimeout(() => runGlobalSearch(q.trim()), 240);
  });

  clearBtn?.addEventListener('click', () => {
    input.value = '';
    state.searchQuery = '';
    clearBtn.hidden = true;
    const chipsEl = $('filter-chips');
    if (chipsEl) chipsEl.hidden = !!state.showArchived;
    renderChats();
    input.focus();
  });
}

function renderLocalSearchPreview(q) {
  const list = $('chat-list');
  const ql = q.toLowerCase();
  const matchingChats = state.chats.filter((c) =>
    (c.name || '').toLowerCase().includes(ql) || (c.number || '').includes(ql)
  );
  list.textContent = '';
  if (matchingChats.length) {
    list.appendChild(el('div', 'list-section-head', 'Chats'));
    for (const c of matchingChats.slice(0, 15)) {
      let entry = rowCache.get(c.jid);
      if (!entry) { entry = buildChatRow(c); rowCache.set(c.jid, entry); }
      else patchChatRow(entry, c);
      list.appendChild(entry.wrap);
    }
  }
}

async function runGlobalSearch(q) {
  try {
    const r = await api('/api/search?q=' + encodeURIComponent(q) + '&limit=50');
    if (state.searchQuery.trim() !== q) return;
    const list = $('chat-list');
    renderLocalSearchPreview(q);
    const results = r.results || [];
    list.appendChild(el('div', 'list-section-head', `Messages (${results.length})`));
    if (!results.length) {
      list.appendChild(el('div', 'list-empty', `No messages matching “${q}”`));
      return;
    }
    for (const hit of results) {
      const row = el('div', 'chat-item');
      const av = createAvatar(hit.chatJid, hit.chatName || hit.chatJid.split('@')[0]);
      const col = el('div', 'chat-col');
      const r1 = el('div', 'chat-row1');
      r1.append(el('span', 'chat-name', hit.chatName || hit.chatJid.split('@')[0]), el('span', 'chat-time', fmtChatTime(hit.ts)));
      const r2 = el('div', 'chat-row2');
      r2.appendChild(el('span', 'chat-preview', hit.text || ''));
      col.append(r1, r2);
      row.append(av, col);
      row.addEventListener('click', () => {
        callbacks.onOpenChat(hit.chatJid, hit.chatName, hit.chatJid.endsWith('@g.us'), hit.msgId);
      });
      list.appendChild(row);
    }
  } catch (_) {}
}

/* ── Updates Tab (24h Statuses & Channels) ──────────────────────────────── */
let lastUpdatesSig = '';

function prewarmUpdatesAvatars(data) {
  if (!data) return;
  const targets = [];
  for (const s of (data.statuses || []).slice(0, 30)) {
    if (s?.sender) targets.push(s.sender);
  }
  for (const ch of (data.channels || []).slice(0, 40)) {
    if (ch?.jid) targets.push(ch.jid);
  }
  if (targets.length) preloadAvatarsBatch(targets, { concurrency: 6 });
}

const UPDATES_NL_SEEN_KEY = 'june_updates_seen_nl_v1';

function readNewsletterSeen() {
  try {
    const raw = localStorage.getItem(UPDATES_NL_SEEN_KEY);
    if (!raw) return { maxTs: 0, seen: {} };
    const parsed = JSON.parse(raw);
    return {
      maxTs: Number(parsed?.maxTs) || 0,
      seen: (parsed?.seen && typeof parsed.seen === 'object') ? parsed.seen : {},
    };
  } catch (_) {
    return { maxTs: 0, seen: {} };
  }
}

function writeNewsletterSeen(snapshot) {
  try {
    localStorage.setItem(UPDATES_NL_SEEN_KEY, JSON.stringify(snapshot));
  } catch (_) {}
}

export function markUpdatesTabSeen(updates = state.updates) {
  const badge = $('updates-badge');
  if (badge) {
    badge.hidden = true;
    badge.textContent = '';
  }
  const channels = updates?.channels;
  if (!Array.isArray(channels)) return;
  const prev = readNewsletterSeen();
  let maxTs = prev.maxTs || 0;
  const seen = {};
  for (const ch of channels) {
    if (!ch?.jid) continue;
    const chTs = Math.max(Number(ch.lastTs) || 0, Number(ch.lastStatusTs) || 0);
    if (chTs > maxTs) maxTs = chTs;
    seen[ch.jid] = {
      ts: chTs,
      unread: (Number(ch.unread) || 0) + (Number(ch.statusUnread) || 0),
    };
  }
  writeNewsletterSeen({ maxTs, seen });
}

function syncUpdatesNewsletterDot(updates) {
  const badge = $('updates-badge');
  if (!badge) return;
  badge.textContent = '';
  if (state.tab === 'updates') {
    markUpdatesTabSeen(updates);
    return;
  }
  const { maxTs, seen } = readNewsletterSeen();
  let hasNewNewsletter = false;
  for (const ch of (updates?.channels || [])) {
    if (!ch?.jid || ch.jid === state.currentJid) continue;
    const totalUnread = (Number(ch.unread) || 0) + (Number(ch.statusUnread) || 0);
    if (totalUnread <= 0) continue;
    const chTs = Math.max(Number(ch.lastTs) || 0, Number(ch.lastStatusTs) || 0);
    const prev = seen[ch.jid];
    if (!prev) {
      if (maxTs === 0 || chTs > maxTs) {
        hasNewNewsletter = true;
        break;
      }
    } else if (chTs > (prev.ts || 0) || totalUnread > (prev.unread || 0)) {
      hasNewNewsletter = true;
      break;
    }
  }
  badge.hidden = !hasNewNewsletter;
}

export async function loadUpdates() {
  try {
    const r = await api('/api/updates');
    state.updates = r;
    syncUpdatesNewsletterDot(r);
    prewarmUpdatesAvatars(r);
    if (state.tab === 'updates') renderUpdates();
    const huModal = $('hidden-updates-modal');
    if (huModal && !huModal.hidden) renderHiddenUpdatesModal();
  } catch (_) {}
}

function closeHiddenUpdatesModal() {
  const modal = $('hidden-updates-modal');
  if (modal) modal.hidden = true;
}

function bindHiddenUpdatesModal() {
  $('hu-close')?.addEventListener('click', closeHiddenUpdatesModal);
  $('hidden-updates-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('hidden-updates-modal')) closeHiddenUpdatesModal();
  });
}

function fmtStatusRelative(ts) {
  if (!ts) return '';
  const diffMs = Date.now() - ts;
  if (diffMs >= 0 && diffMs < 60 * 1000) return 'Just now';
  if (diffMs >= 60 * 1000 && diffMs < 60 * 60 * 1000) {
    const mins = Math.floor(diffMs / 60000);
    return mins === 1 ? '1 minute ago' : `${mins} minutes ago`;
  }
  return fmtChatTime(ts);
}

function renderHiddenUpdatesModal() {
  const list = $('hu-list');
  const countEl = $('hu-count');
  if (!list) return;
  const hidden = [...(state.updates?.hiddenStatuses || [])];
  if (countEl) countEl.textContent = hidden.length ? String(hidden.length) : '';
  list.textContent = '';
  if (!hidden.length) {
    list.appendChild(el('div', 'list-empty', 'No hidden status updates in the last 24 hours.'));
    return;
  }
  for (const s of hidden) {
    const row = el('div', 'hu-row');
    const ring = el('span', 'hu-ring has-wa-ring' + ((s.unread || 0) > 0 ? ' unread' : ''));
    const displayName = s.name || s.sender.split('@')[0];
    const av = createAvatar(s.sender, displayName);
    applyAvatarStatusRing(av, {
      hasStatus: true,
      count: s.count,
      unread: s.unread,
      viewed: (Number(s.unread) || 0) === 0,
      segments: s.segments,
    });
    ring.appendChild(av);
    const meta = el('div', 'hu-meta');
    meta.append(
      el('div', 'hu-name', displayName),
      el('div', 'hu-sub', fmtStatusRelative(s.lastTs))
    );
    const unhideBtn = el('button', 'hu-unhide-btn', 'Unhide');
    unhideBtn.type = 'button';
    unhideBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (unhideBtn.disabled) return;
      unhideBtn.disabled = true;
      try {
        await postJson('/api/updates/mute', { sender: s.sender, muted: false });
        await loadUpdates();
        if (!(state.updates?.hiddenStatuses || []).length) closeHiddenUpdatesModal();
      } catch (err) {
        unhideBtn.disabled = false;
        toast(err.message || 'Could not unhide status');
      }
    });
    row.append(ring, meta, unhideBtn);
    row.addEventListener('click', () => callbacks.onOpenStatus(s));
    list.appendChild(row);
  }
}

function openHiddenUpdatesModal() {
  renderHiddenUpdatesModal();
  const modal = $('hidden-updates-modal');
  if (modal) modal.hidden = false;
}

export function renderUpdates(force = false) {
  const box = $('updates-list');
  if (!box) return;
  const data = state.updates;
  if (!data) {
    lastUpdatesSig = '';
    box.textContent = '';
    box.appendChild(el('div', 'list-empty', 'Loading updates…'));
    return;
  }

  const sig = JSON.stringify([
    state.currentJid || '',
    data.me?.jid || '',
    data.myStatus ? [data.myStatus.sender, data.myStatus.count, data.myStatus.lastTs, data.myStatus.segments] : null,
    (data.statuses || []).map((s) => [s.sender, s.name, s.unread, s.lastTs, s.count, s.fromMe, s.segments]),
    (data.hiddenStatuses || []).map((s) => [s.sender, s.name, s.unread, s.lastTs, s.count, s.segments]),
    (data.channels || []).map((c) => [c.jid, c.name, c.lastTs, c.preview, c.unread, c.canPost, c.statusCount || 0, c.statusUnread || 0, c.statusSegments]),
  ]);
  if (!force && sig === lastUpdatesSig && box.childNodes.length > 0) {
    return; // Nothing changed — zero flicker and zero scroll jump!
  }
  lastUpdatesSig = sig;
  const prevScroll = box.scrollTop;
  box.textContent = '';

  box.appendChild(el('div', 'list-section-head', 'Status'));
  const channels = data.channels || [];
  const ownedChannels = channels.filter((c) => c.canPost);
  const statuses = [...(data.statuses || [])].sort((a, b) => {
    if (Boolean(a.fromMe) !== Boolean(b.fromMe)) return a.fromMe ? -1 : 1;
    const aUnread = (a.unread || 0) > 0 ? 1 : 0;
    const bUnread = (b.unread || 0) > 0 ? 1 : 0;
    if (aUnread !== bUnread) return bUnread - aUnread;
    return (b.lastTs || 0) - (a.lastTs || 0);
  });
  const myStatus = data.myStatus || statuses.find((s) => s.fromMe) || null;
  const otherStatuses = statuses.filter((s) => !s.fromMe);
  const hiddenStatuses = [...(data.hiddenStatuses || [])];

  const strip = el('div', 'status-strip');

  // 1. Personal "My status" / "Add status" tile (always shown, matching WhatsApp Web & Android)
  {
    const meJid = data.me?.jid || myStatus?.sender || 'me';
    const meName = data.me?.name || 'My status';
    const myTile = el('div', 'status-item status-item-add' + (myStatus ? ' has-own' : ''));
    myTile.setAttribute('role', 'button');
    myTile.tabIndex = 0;
    myTile.title = myStatus ? 'View my status (tap + to add another)' : 'Add status update';

    const ring = el('span', 'status-ring' + (myStatus ? ' own-active has-wa-ring' : ' own-empty'));
    const myAv = createAvatar(meJid, meName);
    if (myStatus) {
      applyAvatarStatusRing(myAv, {
        hasStatus: true,
        count: myStatus.count,
        unread: myStatus.count,
        segments: myStatus.segments,
        own: true,
      });
    }
    ring.appendChild(myAv);
    const plusBadge = el('button', 'status-add-badge');
    plusBadge.type = 'button';
    plusBadge.title = 'Add status update';
    plusBadge.setAttribute('aria-label', 'Add status update');
    plusBadge.innerHTML = iconHtml('plus');
    plusBadge.addEventListener('click', (ev) => {
      ev.stopPropagation();
      callbacks.onAddStatus('personal');
    });
    ring.appendChild(plusBadge);

    myTile.append(ring, el('span', 'status-name', myStatus ? 'My status' : 'Add status'));
    const openMy = () => {
      if (myStatus) callbacks.onOpenStatus(myStatus);
      else callbacks.onAddStatus('personal');
    };
    myTile.addEventListener('click', openMy);
    myTile.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openMy(); }
    });
    strip.appendChild(myTile);
  }

  // 2. "Add channel status" tile (shown whenever user owns/admins at least one channel)
  if (ownedChannels.length > 0) {
    const primaryCh = ownedChannels[0];
    const chTile = el('button', 'status-item status-item-add status-item-ch-add');
    chTile.type = 'button';
    chTile.title = ownedChannels.length === 1
      ? `Add channel status to ${primaryCh.name}`
      : `Add channel status (${ownedChannels.length} channels)`;

    const ring = el('span', 'status-ring own-empty ch-add-ring');
    ring.appendChild(createAvatar(primaryCh.jid, primaryCh.name || 'Channel'));
    const plusBadge = el('span', 'status-add-badge');
    plusBadge.innerHTML = iconHtml('plus');
    ring.appendChild(plusBadge);

    chTile.append(ring, el('span', 'status-name', 'Add channel'));
    chTile.addEventListener('click', () => callbacks.onAddStatus('channel', primaryCh.jid));
    strip.appendChild(chTile);
  }

  // 3. Contact statuses & active 24h channel statuses
  for (const s of otherStatuses) {
    const btn = el('button', 'status-item' + (s.unread > 0 ? ' unread' : ''));
    btn.type = 'button';
    const ring = el('span', 'status-ring has-wa-ring');
    const av = createAvatar(s.sender, s.name || s.sender.split('@')[0]);
    applyAvatarStatusRing(av, {
      hasStatus: true,
      count: s.count,
      unread: s.unread,
      viewed: (Number(s.unread) || 0) === 0,
      segments: s.segments,
    });
    ring.appendChild(av);
    btn.append(ring, el('span', 'status-name', s.name || s.sender.split('@')[0]));
    btn.addEventListener('click', () => callbacks.onOpenStatus(s));
    strip.appendChild(btn);
  }

  // 4. Hidden / muted statuses tile
  if (hiddenStatuses.length > 0) {
    const hidBtn = el('button', 'status-item status-item-hidden');
    hidBtn.type = 'button';
    hidBtn.title = `Hidden updates (${hiddenStatuses.length})`;
    const ring = el('span', 'status-ring');
    const disc = el('span', 'status-hidden-disc');
    disc.innerHTML = iconHtml('eyeOff');
    ring.appendChild(disc);
    ring.appendChild(el('span', 'status-hidden-count', hiddenStatuses.length > 99 ? '99+' : String(hiddenStatuses.length)));
    hidBtn.append(ring, el('span', 'status-name', 'Hidden'));
    hidBtn.addEventListener('click', () => openHiddenUpdatesModal());
    strip.appendChild(hidBtn);
  }
  box.appendChild(strip);

  box.appendChild(el('div', 'list-section-head', 'Channels'));
  if (!channels.length) {
    box.appendChild(el('div', 'list-empty', 'No WhatsApp channels seen yet.'));
  } else {
    for (const ch of channels) {
      const unread = Number(ch.unread) || 0;
      const row = el(
        'div',
        'chat-item' + (ch.jid === state.currentJid ? ' active' : '') + (unread > 0 ? ' has-unread' : '')
      );
      const av = createAvatar(ch.jid, ch.name || ch.jid.split('@')[0]);
      let avNode = av;
      if ((Number(ch.statusCount) || 0) > 0) {
        const ringBtn = el('button', 'ch-av-ring has-wa-ring' + ((Number(ch.statusUnread) || 0) > 0 ? ' unread' : ''));
        ringBtn.type = 'button';
        ringBtn.title = 'View channel status';
        ringBtn.setAttribute('aria-label', `View ${ch.name || 'channel'} status`);
        applyAvatarStatusRing(av, {
          hasStatus: true,
          count: ch.statusCount,
          unread: ch.statusUnread,
          viewed: (Number(ch.statusUnread) || 0) === 0,
          segments: ch.statusSegments,
        });
        ringBtn.appendChild(av);
        ringBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          callbacks.onOpenStatus({ sender: ch.jid, name: ch.name || ch.jid.split('@')[0], isChannelStatus: true });
        });
        avNode = ringBtn;
      }
      const col = el('div', 'chat-col');
      const r1 = el('div', 'chat-row1');
      r1.append(
        el('span', 'chat-name', ch.name || ch.jid.split('@')[0]),
        el('span', 'chat-time', fmtChatTime(ch.lastTs))
      );
      const r2 = el('div', 'chat-row2');
      const prevEl = el('span', 'chat-preview');
      const pv = formatPreviewForRow(ch);
      if (pv.icon) {
        const ico = el('span', 'chat-media-ico');
        ico.innerHTML = iconHtml(pv.icon);
        prevEl.appendChild(ico);
      }
      const chPrevTxt = el('span', 'chat-preview-txt');
      setFormattedSingleLine(chPrevTxt, pv.text || '');
      prevEl.appendChild(chPrevTxt);
      r2.appendChild(prevEl);
      if (unread > 0 || ch.canPost) {
        const badges = el('span', 'chat-badges');
        if (ch.canPost) {
          const addChBtn = el('button', 'ch-add-status-btn');
          addChBtn.type = 'button';
          addChBtn.title = `Add channel status to ${ch.name || 'channel'}`;
          addChBtn.setAttribute('aria-label', `Add channel status to ${ch.name || 'channel'}`);
          addChBtn.innerHTML = iconHtml('plus');
          addChBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            callbacks.onAddStatus('channel', ch.jid);
          });
          badges.appendChild(addChBtn);
        }
        if (unread > 0) {
          badges.appendChild(el('span', 'unread-pill', unread > 99 ? '99+' : String(unread)));
        }
        r2.appendChild(badges);
      }
      col.append(r1, r2);
      row.append(avNode, col);
      row.addEventListener('click', () => callbacks.onOpenChat(ch.jid, ch.name, false));
      box.appendChild(row);
    }
  }
  box.scrollTop = prevScroll;
}

/* ── Calls Tab ──────────────────────────────────────────────────────────── */
export async function loadCalls() {
  try {
    const r = await api('/api/calls');
    state.calls = r.calls || [];
    if (state.tab === 'calls') renderCalls();
  } catch (_) {}
}

function formatCallTabDuration(secs) {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
  if (m > 0) return `${m} min`;
  return `${rem} sec`;
}

function callDayKey(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

// Match Main WhatsApp Calls tab visual buckets:
// - 'in-missed': incoming missed/unanswered call (red name + bounced missed arrow)
// - 'in-declined': incoming declined/rejected call (red name + straight red incoming arrow)
// - 'normal': incoming answered + all outgoing calls (answered or unanswered; never red)
function callVisualBucket(c) {
  if (c.direction !== 'outgoing') {
    if (c.outcome === 'declined' || c.outcome === 'rejected') return 'in-declined';
    if (c.outcome === 'missed' || c.outcome === 'no answer' || c.outcome === 'busy') return 'in-missed';
  }
  return 'normal';
}

/**
 * Main WhatsApp collapses consecutive calls with the same contact, same media
 * type (voice vs video), same calendar day, and same missed-state bucket into
 * one row with the count in parentheses — e.g. "Wifey (8)", "Hope (5)",
 * "Wifey (2)" — using the newest call's direction arrow and timestamp.
 */
export function groupConsecutiveCalls(calls) {
  const out = [];
  for (const c of calls || []) {
    const last = out[out.length - 1];
    if (
      last &&
      last.jid === c.jid &&
      Boolean(last.isVideo) === Boolean(c.isVideo) &&
      callVisualBucket(last) === callVisualBucket(c) &&
      callDayKey(last.ts) === callDayKey(c.ts)
    ) {
      last.calls.push(c);
      continue;
    }
    out.push({ ...c, calls: [c] });
  }
  return out;
}

export function renderCalls() {
  const box = $('calls-list');
  if (!box) return;
  box.textContent = '';
  if (!state.calls.length) {
    box.appendChild(el('div', 'list-empty', 'No recent calls recorded.'));
    return;
  }
  box.appendChild(el('div', 'list-section-head', 'Recent'));
  for (const c of groupConsecutiveCalls(state.calls)) {
    const count = c.calls.length;
    const bucket = callVisualBucket(c);
    const isRed = bucket === 'in-missed' || bucket === 'in-declined';
    const row = el('div', 'call-row');
    // WhatsApp never draws the status ring in the Calls tab — a call row is a
    // call row. Tap targets for status live in the Updates tab only.
    const av = createAvatar(c.jid, c.name || c.number);
    row.appendChild(av);
    const meta = el('div', 'call-meta');
    const nameText = (c.name || c.number) + (count > 1 ? ` (${count})` : '');
    meta.appendChild(el('div', 'call-name' + (isRed ? ' missed' : ''), nameText));

    const sub = el('div', 'call-sub');
    const arrowKey = bucket === 'in-missed'
      ? 'callArrowMissed'
      : (c.direction === 'outgoing' ? 'callArrowOut' : 'callArrowIn');
    const arrow = el('span', 'call-arrow' + (isRed ? ' missed' : ''));
    arrow.innerHTML = iconHtml(arrowKey);
    sub.appendChild(arrow);

    const timeText = fmtCallTime(c.ts) || fmtChatTime(c.ts) || fmtTime(c.ts);
    const durLabel = formatCallTabDuration(c.durationSecs);
    let extra = '';
    if (c.outcome === 'in_call') extra = 'In call';
    else if (durLabel) extra = durLabel;
    else if (c.outcome === 'answered_elsewhere') extra = 'Answered elsewhere';
    else if (count === 1 && c.direction === 'outgoing' && c.outcome === 'no answer') extra = 'No answer';
    else if (count === 1 && bucket === 'in-declined') extra = 'Declined';
    sub.appendChild(el('span', 'call-sub-txt', extra ? `${timeText} · ${extra}` : timeText));
    meta.appendChild(sub);

    const right = el('div', 'call-right');
    const typeIco = document.createElement('button');
    typeIco.type = 'button';
    typeIco.className = 'call-type-ico call-type-btn';
    typeIco.title = c.isVideo ? 'Video call' : 'Voice call';
    typeIco.setAttribute('aria-label', c.isVideo ? `Video call ${c.name || c.number}` : `Voice call ${c.name || c.number}`);
    typeIco.innerHTML = iconHtml(c.isVideo ? 'mediaVideo' : 'mediaCall');
    if (!c.isGroup) {
      typeIco.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (typeof callbacks.onPlaceCall === 'function') {
          callbacks.onPlaceCall(c.jid, { video: !!c.isVideo });
        }
      });
    } else {
      typeIco.disabled = true;
    }
    right.appendChild(typeIco);
    row.append(meta, right);
    row.addEventListener('click', () => callbacks.onOpenChat(c.jid, c.name, !!c.isGroup));
    box.appendChild(row);
  }
}
