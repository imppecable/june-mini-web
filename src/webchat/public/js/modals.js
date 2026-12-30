// Modals & Sheets: New Chat (A-Z jump), Forward, Message Info, Status Viewer & Camera Editor

import { api, postJson } from './api.js';
import { $, el, fmtTime, fmtLastSeen, createAvatar, toast } from './dom.js';
import { ICONS, iconHtml } from './icons.js';
import { registerSentLocalMedia, revokePendingMedia } from './messages.js';
import { state, MEDIA_LABELS, isTouchDevice } from './state.js';

let callbacks = {
  onOpenChat: () => {},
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

/* ── Forward Modal ──────────────────────────────────────────────────────── */
export function openForwardModal(m) {
  state.forwardMsg = m;
  $('fwd-search').value = '';
  renderForwardList('');
  $('fwd-modal').hidden = false;
  $('fwd-search').focus();
}

function bindForwardModal() {
  const close = () => { $('fwd-modal').hidden = true; state.forwardMsg = null; };
  $('fwd-cancel')?.addEventListener('click', close);
  $('fwd-modal')?.addEventListener('click', (ev) => { if (ev.target === $('fwd-modal')) close(); });
  $('fwd-search')?.addEventListener('input', (ev) => renderForwardList(ev.target.value));
}

function renderForwardList(q) {
  const box = $('fwd-list');
  box.textContent = '';
  const ql = String(q || '').trim().toLowerCase();
  const list = state.chats.filter((c) => !ql || (c.name || '').toLowerCase().includes(ql) || (c.number || '').includes(ql));
  if (!list.length) { box.appendChild(el('div', 'list-empty', 'No chats found')); return; }
  for (const c of list) {
    const btn = el('button', 'pick-row');
    btn.type = 'button';
    btn.appendChild(createAvatar(c.jid, c.name || c.number, 'xs'));
    btn.appendChild(el('span', 'nc-name', c.name || c.number));
    btn.addEventListener('click', async () => {
      const msg = state.forwardMsg;
      $('fwd-modal').hidden = true;
      state.forwardMsg = null;
      if (!msg) return;
      try {
        await postJson('/api/forward', { fromJid: state.currentJid, msgId: msg.id, toJid: c.jid });
        toast(`Forwarded to ${c.name || c.number}`);
      } catch (err) {
        toast(err.message || 'Forward failed');
      }
    });
    box.appendChild(btn);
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
let svDidView = false;
let svHidden = false;
let svCanHide = false;
const svPausedReasons = new Set();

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
    callbacks.onStatusPosted?.();
  } catch (err) {
    toast(err?.message || 'Could not reshare status');
  } finally {
    btn.disabled = false;
    svRemovePause('reshare');
  }
}

function svSyncHideButton() {
  const btn = $('sv-hide-btn');
  if (!btn) return;
  btn.hidden = !svCanHide;
  if (!svCanHide) return;
  btn.innerHTML = iconHtml(svHidden ? 'eye' : 'eyeOff');
  const label = svHidden ? 'Unhide status updates' : 'Hide status updates';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

async function svToggleHideStatus() {
  const btn = $('sv-hide-btn');
  if (!svSender || !svCanHide || !btn || btn.disabled) return;
  const nextMuted = !svHidden;
  btn.disabled = true;
  svAddPause('hide');
  try {
    await postJson('/api/updates/mute', { sender: svSender, muted: nextMuted });
    svHidden = nextMuted;
    svSyncHideButton();
    if (nextMuted) {
      svDidView = true;
      if (svQueueIdx >= 0 && svQueueIdx < svQueue.length) {
        svQueue.splice(svQueueIdx, 1);
      }
      if (svQueue.length > 0 && svQueueIdx < svQueue.length) {
        svQueueIdx -= 1;
        svRemovePause('hide');
        await svSwitchContact(1, { startAtEnd: false, animate: true });
      } else {
        closeStatusViewer();
      }
    } else {
      callbacks.onStatusViewed?.();
    }
  } catch (err) {
    toast(err.message || (nextMuted ? 'Could not hide status updates' : 'Could not unhide status updates'));
  } finally {
    btn.disabled = false;
    svRemovePause('hide');
  }
}

function bindStatusViewer() {
  $('sv-close')?.addEventListener('click', closeStatusViewer);
  const hideBtn = $('sv-hide-btn');
  hideBtn?.addEventListener('pointerdown', (ev) => ev.preventDefault());
  hideBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    svToggleHideStatus();
  });

  // Native WhatsApp gestures on stage:
  // - Quick tap left/right -> previous / next slide (crossing into prev/next contact at edges)
  // - Horizontal swipe left/right -> skip directly to next / previous contact
  // - Vertical swipe down -> dismiss viewer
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

    const shellEl = () => $('status-viewer');
    const clearShellTransform = (animate = false) => {
      const sh = shellEl();
      if (!sh) return;
      if (animate) {
        sh.classList.add('sv-spring');
        sh.style.transform = '';
        sh.style.opacity = '';
        setTimeout(() => sh.classList.remove('sv-spring'), 240);
      } else {
        sh.classList.remove('sv-spring');
        sh.style.transform = '';
        sh.style.opacity = '';
      }
    };

    const endGesture = (ev, cancelled = false) => {
      if (ptrId === null || (ev && ev.pointerId !== ptrId)) return;
      const wasHold = didHold;
      const wasGesture = gesture;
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

      const viewer = $('status-viewer');
      viewer?.classList.remove('holding', 'seeking', 'swiping');
      svShowSeekHud('');
      svRemovePause('hold');
      svRemovePause('seek');
      svRemovePause('swipe');

      if (wasGesture === 'swipe-x') {
        const rect = stage.getBoundingClientRect();
        const distThreshold = Math.min(88, Math.max(54, rect.width * 0.2));
        const isCommit = !cancelled && (Math.abs(dx) >= distThreshold || (Math.abs(dx) >= 38 && dt < 240));
        if (isCommit && dx < 0) {
          // Swipe left -> next contact (or close after last contact)
          const sh = shellEl();
          if (sh) {
            sh.classList.add('sv-spring');
            sh.style.transform = `translate3d(${-Math.max(rect.width, 320)}px, 0, 0) scale(0.96)`;
            sh.style.opacity = '0.25';
          }
          clearTimeout(svSwipeExitTimer);
          svSwipeExitTimer = setTimeout(() => {
            svSwipeExitTimer = 0;
            clearShellTransform(false);
            svSwitchContact(1, { startAtEnd: false, animate: true });
          }, 150);
          return;
        }
        if (isCommit && dx > 0 && svQueueIdx > 0) {
          // Swipe right -> previous contact
          const sh = shellEl();
          if (sh) {
            sh.classList.add('sv-spring');
            sh.style.transform = `translate3d(${Math.max(rect.width, 320)}px, 0, 0) scale(0.96)`;
            sh.style.opacity = '0.25';
          }
          clearTimeout(svSwipeExitTimer);
          svSwipeExitTimer = setTimeout(() => {
            svSwipeExitTimer = 0;
            clearShellTransform(false);
            svSwitchContact(-1, { startAtEnd: false, animate: true });
          }, 150);
          return;
        }
        clearShellTransform(true);
        return;
      }

      if (wasGesture === 'swipe-y') {
        const isDismiss = !cancelled && (dy >= 105 || (dy >= 52 && dt < 240));
        if (isDismiss) {
          closeStatusViewer();
        } else {
          clearShellTransform(true);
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
      ptrId = ev.pointerId;
      downX = ev.clientX;
      downY = ev.clientY;
      lastX = ev.clientX;
      lastY = ev.clientY;
      downAt = Date.now();
      startPct = svCurrentPct();
      didHold = false;
      gesture = null;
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
        } else if (!didHold && Math.abs(dx) >= 14 && Math.abs(dx) > Math.abs(dy) * 1.1) {
          // Horizontal swipe -> skip to next / previous contact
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
        const sh = shellEl();
        if (sh) {
          const rect = stage.getBoundingClientRect();
          const atStartEdge = dx > 0 && svQueueIdx <= 0;
          const visualDx = atStartEdge ? dx * 0.28 : dx;
          const ratio = Math.min(1, Math.abs(visualDx) / Math.max(rect.width, 300));
          sh.classList.remove('sv-spring');
          sh.style.transform = `translate3d(${visualDx}px, 0, 0) scale(${(1 - ratio * 0.04).toFixed(4)})`;
          sh.style.opacity = String((1 - ratio * 0.18).toFixed(3));
        }
      } else if (gesture === 'swipe-y') {
        const sh = shellEl();
        if (sh) {
          const clampedDy = Math.max(0, dy);
          const ratio = Math.min(1, clampedDy / 360);
          sh.classList.remove('sv-spring');
          sh.style.transform = `translate3d(0, ${clampedDy}px, 0) scale(${(1 - ratio * 0.05).toFixed(4)})`;
          sh.style.opacity = String((1 - ratio * 0.45).toFixed(3));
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
    const item = svItems[svIdx];
    const isCh = Boolean(item?.isChannelStatus || String(svSender || '').endsWith('@newsletter'));
    const chJid = isCh ? (item?.sender || svSender || '') : '';
    closeStatusViewer();
    openStatusComposer(isCh ? 'channel' : 'personal', chJid);
  });

  $('sv-delete-btn')?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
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
      svItems.splice(svIdx, 1);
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
    const viewer = $('status-viewer');
    if (!viewer || viewer.hidden) return;
    const replyFocused = document.activeElement === $('sv-reply-input');
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (replyFocused) { $('sv-reply-input').blur(); svSetTrayOpen(false); return; }
      const tray = $('sv-react-tray');
      if (tray && !tray.hidden) { svSetTrayOpen(false); return; }
      closeStatusViewer();
      return;
    }
    if (replyFocused) return;
    if (ev.key === 'ArrowRight' && ev.shiftKey) { ev.preventDefault(); svSwitchContact(1, { startAtEnd: false, animate: true }); }
    else if (ev.key === 'ArrowLeft' && ev.shiftKey) { ev.preventDefault(); svSwitchContact(-1, { startAtEnd: false, animate: true }); }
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
}

function svPlayContactTransition(dir) {
  const sh = $('status-viewer');
  if (!sh) return;
  sh.classList.remove('sv-enter-next', 'sv-enter-prev', 'sv-spring');
  void sh.offsetWidth;
  sh.classList.add(dir > 0 ? 'sv-enter-next' : 'sv-enter-prev');
  setTimeout(() => sh.classList.remove('sv-enter-next', 'sv-enter-prev'), 260);
}

async function svSwitchContact(delta, { startAtEnd = false, animate = true } = {}) {
  const dir = delta >= 0 ? 1 : -1;
  const gen = ++svLoadGen;
  let nextIdx = svQueueIdx + dir;
  if (nextIdx < 0) return false;
  if (nextIdx >= svQueue.length) {
    closeStatusViewer();
    return false;
  }

  svStopClock();
  if (svMedia) {
    try { svMedia.pause(); } catch (_) {}
    svMedia = null;
  }
  svSetTrayOpen(false);
  const replyInput = $('sv-reply-input');
  if (replyInput) replyInput.value = '';

  while (nextIdx >= 0 && nextIdx < svQueue.length) {
    const target = svQueue[nextIdx];
    try {
      const r = await api(`/api/updates/status?sender=${encodeURIComponent(target.sender)}`);
      if (gen !== svLoadGen || $('status-viewer')?.hidden) return false;
      const items = r.items || [];
      if (!items.length) {
        nextIdx += dir;
        continue;
      }
      svQueueIdx = nextIdx;
      svItems = items;
      svSender = r.sender || target.sender;
      svHidden = Boolean(r.hidden ?? target.hidden);
      const isOwnPoster = Boolean(target.fromMe) || svItems.every((it) => it.fromMe);
      const isChanPoster = Boolean(r.isChannelStatus || target.isChannelStatus || String(svSender).endsWith('@newsletter'));
      svCanHide = !isOwnPoster && !isChanPoster;
      svSyncHideButton();
      const firstUnread = Number(r.firstUnreadIndex);
      if (startAtEnd) {
        svIdx = svItems.length - 1;
      } else if (Number.isInteger(firstUnread) && firstUnread >= 0 && firstUnread < svItems.length) {
        svIdx = firstUnread;
      } else {
        svIdx = 0;
      }
      const displayName = target.name || r.name || svSender.split('@')[0];
      svApplyPosterHeader(svSender, displayName);
      if (animate) svPlayContactTransition(dir);
      showStatusSlide();
      return true;
    } catch (_) {
      if (gen !== svLoadGen || $('status-viewer')?.hidden) return false;
      nextIdx += dir;
    }
  }

  if (dir > 0) closeStatusViewer();
  return false;
}

export async function openStatusViewer(poster) {
  const rawSender = poster?.sender || poster?.jid || '';
  if (!rawSender) { toast('No active status items'); return; }
  const gen = ++svLoadGen;
  try {
    const needUpdates = !state.updates && !poster?.fromMe;
    const [r, fetchedUpdates] = await Promise.all([
      api(`/api/updates/status?sender=${encodeURIComponent(rawSender)}`),
      needUpdates ? api('/api/updates').catch(() => null) : Promise.resolve(null),
    ]);
    if (gen !== svLoadGen) return;
    if (fetchedUpdates && !state.updates) state.updates = fetchedUpdates;
    svItems = r.items || [];
    if (!svItems.length) { toast('No active status items'); return; }
    svSender = r.sender || rawSender;
    svDidView = false;
    svHidden = Boolean(r.hidden ?? poster?.hidden);
    const isOwnPoster = Boolean(poster?.fromMe) || svItems.every((it) => it.fromMe);
    const isChanPoster = Boolean(r.isChannelStatus || poster?.isChannelStatus || String(svSender).endsWith('@newsletter'));
    svCanHide = !isOwnPoster && !isChanPoster;
    svSyncHideButton();

    const built = svBuildContactQueue(poster, svSender, isOwnPoster, isChanPoster, svHidden);
    svQueue = built.queue;
    svQueueIdx = built.idx;

    const startIdx = Number(r.firstUnreadIndex);
    svIdx = (Number.isInteger(startIdx) && startIdx >= 0 && startIdx < svItems.length) ? startIdx : 0;
    const displayName = poster?.name || r.name || svSender.split('@')[0];
    svApplyPosterHeader(svSender, displayName);
    const sh = $('status-viewer');
    if (sh) {
      sh.classList.remove('sv-spring', 'sv-enter-next', 'sv-enter-prev');
      sh.style.transform = '';
      sh.style.opacity = '';
    }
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
    const mediaJid = item.mediaJid || 'status@broadcast';
    const src = `/api/media?jid=${encodeURIComponent(mediaJid)}&id=${encodeURIComponent(item.id)}`;
    if (item.media.kind === 'video') {
      const v = document.createElement('video');
      v.src = src;
      v.autoplay = true;
      v.playsInline = true;
      v.controls = false;
      svMedia = v;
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

  const addBtn = $('sv-add-btn');
  const delBtn = $('sv-delete-btn');
  if (addBtn) addBtn.hidden = !Boolean(item.canDelete || item.fromMe);
  if (delBtn) delBtn.hidden = !Boolean(item.canDelete);

  svRenderFooter(item);

  if (svSender) {
    svDidView = true;
    postJson('/api/updates/viewed', { sender: svSender, id: item.id, ts: item.ts }).catch(() => {});
  }
  svStartClock();
}

function stepStatus(delta) {
  if (delta > 0) {
    if (svIdx + 1 < svItems.length) {
      svIdx += 1;
      showStatusSlide();
    } else if (svQueueIdx >= 0 && svQueueIdx + 1 < svQueue.length) {
      svSwitchContact(1, { startAtEnd: false, animate: true });
    } else {
      closeStatusViewer();
    }
  } else if (delta < 0) {
    if (svIdx > 0) {
      svIdx -= 1;
      showStatusSlide();
    } else if (svQueueIdx > 0) {
      svSwitchContact(-1, { startAtEnd: true, animate: true });
    } else {
      svIdx = 0;
      showStatusSlide();
    }
  }
}

export function closeStatusViewer() {
  svLoadGen += 1;
  clearTimeout(svSwipeExitTimer);
  svSwipeExitTimer = 0;
  svStopClock();
  svPausedReasons.clear();
  svQueue = [];
  svQueueIdx = -1;
  if (svMedia) {
    try { svMedia.pause(); } catch (_) {}
    svMedia = null;
  }
  svActiveFill = null;
  svShowSeekHud('');
  svSetTrayOpen(false);
  const viewer = $('status-viewer');
  const wasOpen = viewer && !viewer.hidden;
  if (viewer) {
    viewer.classList.remove('holding', 'seeking', 'swiping', 'sv-spring', 'sv-enter-next', 'sv-enter-prev');
    viewer.style.transform = '';
    viewer.style.opacity = '';
    viewer.hidden = true;
  }
  const stage = $('sv-content');
  if (stage) stage.textContent = '';
  const burst = $('sv-burst');
  if (burst) burst.textContent = '';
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

