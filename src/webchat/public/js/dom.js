// DOM utilities, deterministic avatars (zero flicker), formatters, toasts

import { iconHtml } from './icons.js';

export const $ = (id) => document.getElementById(id);

export function el(tag, cls = '', text = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== '' && text != null) node.textContent = String(text);
  return node;
}

export function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function fmtChatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startToday) return fmtTime(ts);
  if (ts >= startToday - 86400000) return 'Yesterday';
  if (now.getTime() - ts < 6 * 86400000) {
    return d.toLocaleDateString([], { weekday: 'short' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function fmtLastSeen(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  const d = new Date(ts);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startToday) return `today at ${fmtTime(ts)}`;
  if (ts >= startToday - 86400000) return `yesterday at ${fmtTime(ts)}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${fmtTime(ts)}`;
}

// Exact WhatsApp Web header format: "today at 2:17 AM", "yesterday at 11:45 PM", "on Dec 25 at 4:10 PM"
export function fmtWaLastSeen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startToday) return `today at ${t}`;
  if (ts >= startToday - 86400000) return `yesterday at ${t}`;
  return `on ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${t}`;
}

// Exact Main WhatsApp Calls tab format: "Today, 1:15 AM", "Yesterday, 10:47 PM", "Dec 29, 8:53 PM"
export function fmtCallTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startToday) return `Today, ${t}`;
  if (ts >= startToday - 86400000) return `Yesterday, ${t}`;
  const datePart = d.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
  return `${datePart}, ${t}`;
}

export function dayLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startToday) return 'Today';
  if (ts >= startToday - 86400000) return 'Yesterday';
  return d.toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
}

export function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function fmtBytes(bytes) {
  if (!bytes) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

// Deterministic muted avatar palette (like WhatsApp contact colors)
const AVATAR_COLORS = [
  '#3b82f6', '#1d9bf0', '#8b5cf6', '#e05a7a',
  '#d97706', '#0d9488', '#4f46e5', '#db2777',
  '#059669', '#2563eb', '#9333ea', '#ca8a04',
];

const SENDER_COLORS = [
  '#35cd96', '#53bdeb', '#e542a3', '#fea94d',
  '#9c88ff', '#fd79a8', '#00cec9', '#fab1a0',
];

function hashString(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function avatarColor(key) {
  return AVATAR_COLORS[hashString(key) % AVATAR_COLORS.length];
}

export function senderColor(key) {
  return SENDER_COLORS[hashString(key) % SENDER_COLORS.length];
}

/**
 * Compute the avatar initial(s) shown while (or instead of) a profile picture.
 *
 * Channel names are routinely emoji-prefixed (`⚡VELƟRA`, `🇰🇪.X.O²`), and taking
 * `name[0]` handed back an emoji, which the avatar bubble painted as a tofu box
 * ("❓❓"). Strip symbols/emoji/combining marks first, keep only real letters and
 * digits, then use the first letter of up to two words.
 */
export function avatarInitial(name) {
  let raw = String(name || '');
  try {
    raw = raw.normalize('NFKD');
  } catch (_) {}
  const clean = raw
    .replace(/[\u0300-\u036f\u200b-\u200f\u202a-\u202e\ufe0e\ufe0f\u20e3]/g, '') // diacritics, zero-widths, VS16, keycap
    .replace(/[^\p{L}\p{N}\s]/gu, ' ') // emoji, symbols, flags, punctuation
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || /^[\d ]+$/.test(clean)) return '';
  const parts = clean.split(' ').filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return parts[0].slice(0, 1).toUpperCase();
}

// Track known-missing avatars so we never repeatedly hit 404 or flash placeholders.
// Failures EXPIRE: a channel may publish its picture after we first asked, or the
// worker simply had no metadata yet. Channels use a short 15s retry window so
// warming channel avatars replace coloured initials quickly without a full reload.
const AVATAR_RETRY_MS = 10 * 60 * 1000;
const CHANNEL_AVATAR_RETRY_MS = 15 * 1000;
const failedAvatars = new Map(); // key -> first-failure timestamp

function avatarFailed(key) {
  const ts = failedAvatars.get(key);
  if (!ts) return false;
  const ttl = String(key || '').endsWith('@newsletter') ? CHANNEL_AVATAR_RETRY_MS : AVATAR_RETRY_MS;
  if (Date.now() - ts < ttl) return true;
  failedAvatars.delete(key);
  return false;
}

function markAvatarFailed(key) {
  if (!key) return;
  failedAvatars.set(key, Date.now());
}
const loadedAvatars = new Set();
const preloadingAvatars = new Set();
const avatarVersions = new Map(); // jid -> cache-buster timestamp when changed live

export function avatarUrl(jid) {
  const key = String(jid || '');
  if (!key) return '';
  const v = avatarVersions.get(key);
  return `/api/avatar?jid=${encodeURIComponent(key)}${v ? `&v=${encodeURIComponent(v)}` : ''}`;
}

// Quietly pre-warm avatar images in browser + Service Worker cache (returns Promise).
export function preloadAvatar(jid) {
  const key = String(jid || '');
  if (!key || loadedAvatars.has(key) || avatarFailed(key) || preloadingAvatars.has(key)) {
    return Promise.resolve();
  }
  preloadingAvatars.add(key);
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      preloadingAvatars.delete(key);
      loadedAvatars.add(key);
      resolve();
    };
    img.onerror = () => {
      preloadingAvatars.delete(key);
      markAvatarFailed(key);
      resolve();
    };
    img.src = avatarUrl(key);
  });
}

// Batched background pre-warmer for active chats, archived chats, and channels so
// switching to Archived or scrolling displays profile pictures in 0 ms.
let batchQueue = [];
let batchSeen = new Set();
let batchActive = false;

export function preloadAvatarsBatch(jids, { concurrency = 6 } = {}) {
  const list = Array.isArray(jids) ? jids : [];
  for (const raw of list) {
    const key = String(raw || '');
    if (!key || loadedAvatars.has(key) || avatarFailed(key) || preloadingAvatars.has(key) || batchSeen.has(key)) {
      continue;
    }
    batchSeen.add(key);
    batchQueue.push(key);
  }
  if (batchActive || !batchQueue.length) return;
  batchActive = true;
  const run = () => {
    const workers = Array.from({ length: Math.min(concurrency, batchQueue.length) }, async () => {
      while (batchQueue.length) {
        const next = batchQueue.shift();
        if (!next) continue;
        await preloadAvatar(next);
        batchSeen.delete(next);
      }
    });
    Promise.all(workers).finally(() => {
      batchActive = false;
      if (batchQueue.length) preloadAvatarsBatch([], { concurrency });
    });
  };
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(run, { timeout: 600 });
  } else {
    setTimeout(run, 80);
  }
}

// Live profile picture change handler (driven by SSE `avatar` event).
// Refreshes every mounted `.avatar[data-jid="..."]` in-place without reloading the page.
export function invalidateAvatar(jid, { version = Date.now(), removed = false } = {}) {
  const key = String(jid || '');
  if (!key) return;
  loadedAvatars.delete(key);
  failedAvatars.delete(key);
  preloadingAvatars.delete(key);
  batchSeen.delete(key);

  if (removed) {
    markAvatarFailed(key);
    avatarVersions.delete(key);
    try {
      navigator.serviceWorker?.controller?.postMessage({ type: 'INVALIDATE_AVATAR', jid: key });
    } catch (_) {}
  } else {
    avatarVersions.set(key, String(version));
  }

  const boxes = document.querySelectorAll('.avatar[data-jid]');
  for (const box of boxes) {
    if (box.dataset.jid !== key) continue;
    const oldImg = box.querySelector('img');
    if (removed) {
      if (oldImg) oldImg.remove();
      continue;
    }
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.onload = () => {
      loadedAvatars.add(key);
      img.classList.add('loaded');
      if (oldImg && oldImg.parentNode === box) oldImg.remove();
    };
    img.onerror = () => {
      markAvatarFailed(key);
      img.remove();
      if (oldImg && oldImg.parentNode === box) oldImg.remove();
    };
    img.src = avatarUrl(key);
    box.appendChild(img);
  }
}

// Return an avatar URL for OS notifications only when known valid, else fallback to app icon (avoids 404 delays).
export function getNotifIconUrl(jid) {
  const key = String(jid || '');
  if (key && loadedAvatars.has(key) && !avatarFailed(key)) {
    return avatarUrl(key);
  }
  return '/icon-192.png';
}

export function createAvatar(jid, name, sizeClass = '') {
  const box = el('div', `avatar${sizeClass ? ' ' + sizeClass : ''}`);
  updateAvatar(box, jid, name);
  return box;
}

export function updateAvatar(box, jid, name) {
  const key = String(jid || '');
  const isGroup = key.endsWith('@g.us');
  const label = isGroup ? '' : avatarInitial(name);

  if (box.dataset.jid === key && box.dataset.label === label && box.dataset.isGroup === (isGroup ? '1' : '0')) {
    return; // Already rendered identically — zero DOM churn!
  }
  const existingRing = box.querySelector(':scope > .wa-status-ring-svg');
  box.dataset.jid = key;
  box.dataset.label = label;
  box.dataset.isGroup = isGroup ? '1' : '0';
  box.style.background = avatarColor(key || name);
  box.textContent = '';

  if (label) {
    box.appendChild(document.createTextNode(label));
  } else {
    const ic = el('span');
    ic.innerHTML = iconHtml(isGroup ? 'group' : 'chats');
    ic.style.opacity = '0.9';
    box.appendChild(ic);
  }

  if (key && !avatarFailed(key)) {
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    if (loadedAvatars.has(key)) img.classList.add('loaded');
    img.onload = () => {
      loadedAvatars.add(key);
      img.classList.add('loaded');
    };
    img.onerror = () => {
      markAvatarFailed(key);
      img.remove();
    };
    img.src = avatarUrl(key);
    if (img.complete && img.naturalWidth > 0) {
      loadedAvatars.add(key);
      img.classList.add('loaded');
    }
    box.appendChild(img);
  }
  if (existingRing) box.appendChild(existingRing);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// Normalize per-status viewed/unviewed segments (0 = viewed gray, 1 = unviewed green)
// in chronological order starting at 12 o'clock clockwise — matching official WhatsApp Web.
export function normalizeStatusRingSegments(info = {}) {
  const MAX_SEGS = 32;
  let segs = null;
  if (Array.isArray(info.segments) && info.segments.length > 0) {
    segs = info.segments.map((v) => (v ? 1 : 0));
  } else {
    const count = Math.max(1, Number(info.count) || 1);
    const unread = info.own
      ? count
      : (typeof info.unread === 'number'
        ? Math.max(0, Math.min(count, info.unread))
        : (info.viewed ? 0 : count));
    const viewedCount = Math.max(0, count - unread);
    segs = [];
    for (let i = 0; i < viewedCount; i++) segs.push(0);
    for (let i = 0; i < count - viewedCount; i++) segs.push(1);
  }
  if (info.own) segs = segs.map(() => 1);
  if (segs.length <= MAX_SEGS) return segs;
  // Downsample proportionally when a contact has >32 active statuses so gaps stay crisp.
  const out = [];
  for (let i = 0; i < MAX_SEGS; i++) {
    const start = Math.floor((i * segs.length) / MAX_SEGS);
    const end = Math.max(start + 1, Math.floor(((i + 1) * segs.length) / MAX_SEGS));
    let hasUnread = 0;
    for (let j = start; j < end; j++) {
      if (segs[j]) { hasUnread = 1; break; }
    }
    out.push(hasUnread);
  }
  return out;
}

export function buildStatusRingSvg(segs) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'wa-status-ring-svg');
  svg.setAttribute('viewBox', '0 0 64 64');
  svg.setAttribute('aria-hidden', 'true');
  const cx = 32;
  const cy = 32;
  const r = 29.6;
  const strokeW = 2.65;
  const n = segs.length;
  if (n <= 1) {
    const c = document.createElementNS(SVG_NS, 'circle');
    c.setAttribute('class', `wa-ring-seg ${segs[0] ? 'unread' : 'viewed'}`);
    c.setAttribute('cx', String(cx));
    c.setAttribute('cy', String(cy));
    c.setAttribute('r', String(r));
    svg.appendChild(c);
    return svg;
  }
  const step = 360 / n;
  // Account for stroke-linecap="round" extending each arc by strokeW/2 on both ends,
  // so every count from 2 up to 32 (including 20+ status bursts) preserves crisp empty gaps.
  const capDeg = (strokeW / r) * (180 / Math.PI);
  let visGapDeg;
  if (n === 2) visGapDeg = 9.5;
  else if (n <= 6) visGapDeg = 10.5;
  else if (n <= 10) visGapDeg = 9.5;
  else if (n <= 16) visGapDeg = 8.2;
  else visGapDeg = Math.min(7.5, Math.max(4.6, step * 0.46));
  const pathGapDeg = visGapDeg + capDeg;
  const arcSpan = Math.max(0.6, step - pathGapDeg);
  const largeArc = arcSpan > 180 ? 1 : 0;
  for (let i = 0; i < n; i++) {
    const midDeg = -90 + (i + 0.5) * step;
    const a0 = (midDeg - arcSpan / 2) * (Math.PI / 180);
    const a1 = (midDeg + arcSpan / 2) * (Math.PI / 180);
    const x0 = cx + r * Math.cos(a0);
    const y0 = cy + r * Math.sin(a0);
    const x1 = cx + r * Math.cos(a1);
    const y1 = cy + r * Math.sin(a1);
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('class', `wa-ring-seg ${segs[i] ? 'unread' : 'viewed'}`);
    p.setAttribute('d', `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`);
    svg.appendChild(p);
  }
  return svg;
}

// Attach or update the official WhatsApp Web segmented status ring SVG on any `.avatar`.
export function applyAvatarStatusRing(avatarEl, info) {
  if (!avatarEl) return;
  const has = Boolean(info && info.hasStatus);
  avatarEl.classList.toggle('has-status', has);
  if (!has) {
    avatarEl.classList.remove('status-viewed');
    delete avatarEl.dataset.statusRingSig;
    const old = avatarEl.querySelector(':scope > .wa-status-ring-svg');
    if (old) old.remove();
    return;
  }
  const segs = normalizeStatusRingSegments(info);
  const allViewed = !info.own && segs.every((v) => v === 0);
  avatarEl.classList.toggle('status-viewed', allViewed);
  const sig = segs.join('');
  if (avatarEl.dataset.statusRingSig === sig && avatarEl.querySelector(':scope > .wa-status-ring-svg')) {
    return; // Identical ring already mounted — zero DOM churn!
  }
  avatarEl.dataset.statusRingSig = sig;
  const old = avatarEl.querySelector(':scope > .wa-status-ring-svg');
  if (old) old.remove();
  avatarEl.appendChild(buildStatusRingSvg(segs));
}

let toastTimer = null;
export function toast(message, durationMs = 2400) {
  const node = $('toast');
  if (!node) return;
  node.textContent = String(message || '');
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, durationMs);
}

export function isInteractiveTarget(target) {
  return !!(target && target.closest && target.closest('button, a, input, textarea, video, audio, .wave, .quote-card, .rx-pill'));
}
