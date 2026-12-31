// WhatsApp Web-matched Notification & Sound Engine
// - Real in-memory 16-bit PCM WAV audio clips (<audio> + Web Audio fallback, zero external CDN)
// - ServiceWorkerRegistration.showNotification() for Android Chrome/Kiwi & Desktop OS notifications WITH sound & vibration
// - Respects per-category toggles (Messages, Groups, Status, Calls), reactions, tones, previews, muted/archived/hidden chats

import { state, getNotifPrefs } from './state.js';
import { api, postJson } from './api.js';
import { parseMediaPreview } from './format.js';
import { createAvatar, getNotifIconUrl } from './dom.js';
import { iconHtml } from './icons.js';

export const MESSAGE_TONES = [
  { id: 'default', label: 'Default' },
  { id: 'note', label: 'Note' },
  { id: 'bell', label: 'Bell' },
  { id: 'pop', label: 'Pop' },
  { id: 'chime', label: 'Chime' },
  { id: 'none', label: 'None' },
];

export const CALL_TONES = [
  { id: 'default', label: 'Default' },
  { id: 'classic', label: 'Classic' },
  { id: 'gentle', label: 'Gentle' },
  { id: 'none', label: 'None' },
];

const SAMPLE_RATE = 22050;
const wavUrlCache = new Map();
let audioCtx = null;
let audioUnlocked = false;
let swRegistration = null;
let lastChimeAt = 0;
let lastCallChimeAt = 0;
const seenIds = new Set();
const MAX_SEEN = 300;

let callbacks = {
  onOpenChat: () => {},
  onSwitchTab: () => {},
};

function trackSeen(id) {
  if (!id) return false;
  if (seenIds.has(id)) return true;
  seenIds.add(id);
  while (seenIds.size > MAX_SEEN) {
    seenIds.delete(seenIds.values().next().value);
  }
  return false;
}

/* ── Studio-Clean In-Memory PCM WAV Synthesizer (zero external files) ──── */
function synthesizeWavUrl(key, notes, totalSec) {
  if (wavUrlCache.has(key)) return wavUrlCache.get(key);
  const numSamples = Math.max(1, Math.floor(SAMPLE_RATE * totalSec));
  const pcm = new Float32Array(numSamples);

  for (const n of notes) {
    const startIdx = Math.max(0, Math.floor((n.start || 0) * SAMPLE_RATE));
    const durSamples = Math.max(1, Math.floor((n.dur || 0.14) * SAMPLE_RATE));
    const endIdx = Math.min(numSamples, startIdx + durSamples);
    const f0 = n.f0 || 880;
    const f1 = n.f1 || f0;
    const amp = n.amp ?? 0.24;
    const harm2 = n.harm2 ?? 0.18;
    const harm3 = n.harm3 ?? 0.05;
    const attackSec = n.attack ?? 0.008;
    let phase = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const t = (i - startIdx) / SAMPLE_RATE;
      const frac = (i - startIdx) / durSamples;
      const freq = f0 + (f1 - f0) * Math.min(1, frac * 1.4);
      phase += (2 * Math.PI * freq) / SAMPLE_RATE;
      const atk = t < attackSec ? (t / attackSec) : 1;
      const dec = Math.exp(-frac * (n.decay ?? 5.5));
      const env = atk * dec;
      const sig = Math.sin(phase) + harm2 * Math.sin(phase * 2) + harm3 * Math.sin(phase * 3);
      pcm[i] += sig * env * amp;
    }
  }

  // Encode standard 16-bit mono PCM WAV header + body
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  let off = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-0.98, Math.min(0.98, pcm[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  wavUrlCache.set(key, url);
  return url;
}

const TONE_RECIPES = {
  // WhatsApp-style warm ascending marimba chime
  'msg:default': {
    total: 0.42,
    notes: [
      { f0: 784, f1: 792, start: 0, dur: 0.16, amp: 0.28, harm2: 0.2, decay: 5.2 },
      { f0: 1046.5, f1: 1054, start: 0.085, dur: 0.28, amp: 0.3, harm2: 0.16, decay: 4.6 },
    ],
  },
  // Clean two-note WhatsApp water-drop
  'msg:note': {
    total: 0.36,
    notes: [
      { f0: 698.46, f1: 710, start: 0, dur: 0.13, amp: 0.26, harm2: 0.12, decay: 6.0 },
      { f0: 932.33, f1: 944, start: 0.09, dur: 0.22, amp: 0.28, harm2: 0.12, decay: 5.2 },
    ],
  },
  // Soft crystal bell ping
  'msg:bell': {
    total: 0.48,
    notes: [
      { f0: 1174.66, f1: 1174.66, start: 0, dur: 0.44, amp: 0.26, harm2: 0.28, harm3: 0.1, decay: 4.2 },
    ],
  },
  // Quick crisp bubble pop
  'msg:pop': {
    total: 0.18,
    notes: [
      { f0: 520, f1: 860, start: 0, dur: 0.12, amp: 0.28, harm2: 0.1, decay: 7.0 },
    ],
  },
  // Gentle 3-note chord shimmer
  'msg:chime': {
    total: 0.48,
    notes: [
      { f0: 659.25, start: 0, dur: 0.22, amp: 0.22, harm2: 0.14, decay: 4.8 },
      { f0: 830.61, start: 0.075, dur: 0.24, amp: 0.22, harm2: 0.14, decay: 4.6 },
      { f0: 987.77, start: 0.15, dur: 0.30, amp: 0.24, harm2: 0.14, decay: 4.2 },
    ],
  },
  // Subtle in-chat active conversation pop
  'special:inchat': {
    total: 0.14,
    notes: [
      { f0: 540, f1: 760, start: 0, dur: 0.095, amp: 0.19, harm2: 0.1, decay: 7.2 },
    ],
  },
  // Subtle outgoing send tick
  'special:outgoing': {
    total: 0.11,
    notes: [
      { f0: 620, f1: 900, start: 0, dur: 0.07, amp: 0.16, harm2: 0.08, decay: 8.0 },
    ],
  },
  // Incoming call ringtones
  'call:default': {
    total: 0.82,
    notes: [
      { f0: 659.25, f1: 783.99, start: 0, dur: 0.22, amp: 0.28, harm2: 0.18, decay: 4.2 },
      { f0: 880, f1: 1046.5, start: 0.22, dur: 0.26, amp: 0.28, harm2: 0.18, decay: 4.2 },
      { f0: 659.25, f1: 880, start: 0.50, dur: 0.28, amp: 0.26, harm2: 0.18, decay: 4.2 },
    ],
  },
  'call:classic': {
    total: 0.85,
    notes: [
      { f0: 587.33, start: 0, dur: 0.16, amp: 0.26, harm2: 0.2, decay: 4.5 },
      { f0: 880, start: 0.17, dur: 0.18, amp: 0.28, harm2: 0.2, decay: 4.5 },
      { f0: 783.99, start: 0.36, dur: 0.16, amp: 0.26, harm2: 0.2, decay: 4.5 },
      { f0: 1174.66, start: 0.53, dur: 0.28, amp: 0.28, harm2: 0.2, decay: 4.0 },
    ],
  },
  'call:gentle': {
    total: 0.78,
    notes: [
      { f0: 523.25, start: 0, dur: 0.32, amp: 0.24, harm2: 0.12, decay: 3.8 },
      { f0: 659.25, start: 0.28, dur: 0.42, amp: 0.26, harm2: 0.12, decay: 3.8 },
    ],
  },
};

function getAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx || audioCtx.state === 'closed') {
    try { audioCtx = new Ctx(); } catch (_) { return null; }
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function unlockAudio() {
  if (audioUnlocked && audioCtx && audioCtx.state === 'running') return;
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') {
      ctx.resume().then(() => { audioUnlocked = true; }).catch(() => {});
    } else {
      audioUnlocked = true;
    }
    const buf = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0);
  } catch (_) {}
}

function playRecipeViaWebAudio(recipe) {
  const ctx = getAudioContext();
  if (!ctx || !recipe) return false;
  try {
    for (const n of recipe.notes) {
      const t0 = ctx.currentTime + (n.start || 0);
      const dur = n.dur || 0.15;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.f0 || 880, t0);
      if (n.f1 && n.f1 !== n.f0) {
        osc.frequency.exponentialRampToValueAtTime(n.f1, t0 + Math.min(dur * 0.7, 0.1));
      }
      const peak = Math.min(0.16, (n.amp || 0.24) * 0.42);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(peak, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    }
    return true;
  } catch (_) {
    return false;
  }
}

function playRecipe(key) {
  const recipe = TONE_RECIPES[key];
  if (!recipe) return false;
  try {
    const url = synthesizeWavUrl(key, recipe.notes, recipe.total);
    const audio = new Audio(url);
    audio.volume = 0.85;
    const p = audio.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => { playRecipeViaWebAudio(recipe); });
    }
    return true;
  } catch (_) {
    return playRecipeViaWebAudio(recipe);
  }
}

export function playTonePreview(category, toneId) {
  if (!toneId || toneId === 'none') return false;
  const key = category === 'call' ? `call:${toneId}` : `msg:${toneId}`;
  return playRecipe(TONE_RECIPES[key] ? key : (category === 'call' ? 'call:default' : 'msg:default'));
}

export function playIncomingSound({ force = false, tone = '' } = {}) {
  const prefs = getNotifPrefs();
  const chosen = tone || prefs.messageTone || 'default';
  if (!force && chosen === 'none') return false;
  const now = Date.now();
  if (!force && now - lastChimeAt < 650) return false;
  lastChimeAt = now;
  const key = `msg:${chosen === 'none' ? 'default' : chosen}`;
  return playRecipe(TONE_RECIPES[key] ? key : 'msg:default');
}

export function playInChatIncomingSound({ force = false, tone = '' } = {}) {
  const prefs = getNotifPrefs();
  const chosen = tone || prefs.messageTone || 'default';
  if (!force && chosen === 'none') return false;
  const now = Date.now();
  if (!force && now - lastChimeAt < 450) return false;
  lastChimeAt = now;
  return playRecipe('special:inchat');
}

export function playOutgoingSound({ force = false } = {}) {
  const prefs = getNotifPrefs();
  if (!force && !prefs.outgoingSounds) return false;
  return playRecipe('special:outgoing');
}

export function playCallAlertSound({ force = false } = {}) {
  const prefs = getNotifPrefs();
  const chosen = prefs.callTone || 'default';
  if (!force && (!prefs.calls || chosen === 'none')) return false;
  const now = Date.now();
  if (!force && now - lastCallChimeAt < 2500) return false;
  lastCallChimeAt = now;
  const key = `call:${chosen === 'none' ? 'default' : chosen}`;
  return playRecipe(TONE_RECIPES[key] ? key : 'call:default');
}

/* ── Service Worker & Native Android / Desktop System Notifications ────── */
function waitForActiveWorker(reg, timeoutMs = 8000) {
  if (!reg) return Promise.resolve(null);
  if (reg.active) return Promise.resolve(reg);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => finish(reg.active ? reg : null), timeoutMs);
    const worker = reg.installing || reg.waiting;
    if (reg.waiting) {
      try { reg.waiting.postMessage({ type: 'SKIP_WAITING' }); } catch (_) {}
    }
    if (worker) {
      const onState = () => {
        if (worker.state === 'activated' || reg.active) {
          worker.removeEventListener('statechange', onState);
          finish(reg);
        } else if (worker.state === 'redundant') {
          worker.removeEventListener('statechange', onState);
          finish(null);
        }
      };
      worker.addEventListener('statechange', onState);
    }
    if (navigator.serviceWorker?.ready) {
      navigator.serviceWorker.ready.then((r) => {
        if (r && r.active) finish(r);
      }).catch(() => {});
    }
  });
}

async function ensureServiceWorker() {
  if (!('serviceWorker' in navigator)) return { reg: null, error: 'Service workers unsupported' };
  if (swRegistration && swRegistration.active) return { reg: swRegistration, error: null };
  try {
    let reg = await navigator.serviceWorker.getRegistration('/');
    if (!reg || (!reg.active && !reg.installing && !reg.waiting)) {
      reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    } else {
      reg.update().catch(() => {});
    }
    if (!reg.active) {
      const activeReg = await waitForActiveWorker(reg, 8000);
      if (activeReg && activeReg.active) reg = activeReg;
    }
    if (reg && reg.active) {
      swRegistration = reg;
      return { reg, error: null };
    }
    return { reg: null, error: 'Service worker not active yet' };
  } catch (err) {
    return { reg: null, error: err?.message || 'Service worker registration failed' };
  }
}

export function initNotifications(cbs = {}) {
  callbacks = { ...callbacks, ...cbs };
  initPwaInstall();
  const onGesture = () => {
    unlockAudio();
    if (audioUnlocked && audioCtx && audioCtx.state === 'running') {
      window.removeEventListener('pointerdown', onGesture, true);
      window.removeEventListener('keydown', onGesture, true);
      window.removeEventListener('touchstart', onGesture, true);
    }
  };
  window.addEventListener('pointerdown', onGesture, { capture: true, passive: true });
  window.addEventListener('keydown', onGesture, { capture: true, passive: true });
  window.addEventListener('touchstart', onGesture, { capture: true, passive: true });

  ensureServiceWorker().then(({ reg }) => {
    if (reg && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      syncPushSubscription({ silent: true }).catch(() => {});
    }
  }).catch(() => {});
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (ev) => {
      const msg = ev?.data;
      if (!msg || msg.type !== 'june-open-chat') return;
      if (msg.tab) callbacks.onSwitchTab(msg.tab);
      if (msg.jid) callbacks.onOpenChat(msg.jid, msg.name || '', !!msg.isGroup);
    });
  }
}

/* ── True Background Web Push Subscription (RFC 8291/8292 VAPID) ────────── */
let pushEndpointCache = '';
let pushSubscribed = false;

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const out = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
  return out;
}

export function isPushSupported() {
  return typeof window !== 'undefined'
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && typeof Notification !== 'undefined';
}

export function isPushActive() {
  return pushSubscribed && Boolean(pushEndpointCache);
}

export async function syncPushSubscription({ askPermission = false, silent = false } = {}) {
  if (!isPushSupported()) return { ok: false, reason: 'unsupported' };
  let perm = Notification.permission;
  if (perm === 'default' && askPermission) {
    try { perm = await Notification.requestPermission(); } catch (_) {}
  }
  if (perm !== 'granted') return { ok: false, reason: perm };

  const { reg, error } = await ensureServiceWorker();
  if (!reg || !reg.pushManager) return { ok: false, reason: 'no_sw', error: error || 'PushManager unavailable' };

  try {
    const keyRes = await api('/api/push/vapid-public-key');
    if (!keyRes?.ok || !keyRes.publicKey) {
      return { ok: false, reason: 'no_key', error: 'Server VAPID key unavailable' };
    }
    const appKey = urlBase64ToUint8Array(keyRes.publicKey);
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options?.applicationServerKey) {
      const existing = new Uint8Array(sub.options.applicationServerKey);
      const mismatch = existing.length !== appKey.length || existing.some((b, i) => b !== appKey[i]);
      if (mismatch) {
        try { await sub.unsubscribe(); } catch (_) {}
        sub = null;
      }
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appKey,
      });
    }
    const jsonSub = typeof sub.toJSON === 'function' ? sub.toJSON() : sub;
    await postJson('/api/push/subscribe', {
      subscription: jsonSub,
      prefs: getNotifPrefs(),
    });
    pushEndpointCache = jsonSub?.endpoint || sub.endpoint || '';
    pushSubscribed = Boolean(pushEndpointCache);
    return { ok: true, endpoint: pushEndpointCache };
  } catch (err) {
    if (!silent) console.warn('[push] subscribe failed:', err?.message || err);
    return { ok: false, reason: 'failed', error: err?.message || 'Could not enable background push' };
  }
}

export async function syncPushPrefs() {
  if (!pushEndpointCache) return;
  try {
    await postJson('/api/push/prefs', { endpoint: pushEndpointCache, prefs: getNotifPrefs() });
  } catch (_) {}
}

export async function sendBackgroundPushTest() {
  const sub = await syncPushSubscription({ askPermission: true });
  if (!sub.ok) return sub;
  try {
    const r = await postJson('/api/push/test', {});
    return { ok: Boolean(r?.ok), sent: r?.sent || 0, failed: r?.failed || 0 };
  } catch (err) {
    return { ok: false, reason: 'failed', error: err?.message || 'Background push test failed' };
  }
}

/* ── 1-Tap PWA Install Prompt (beforeinstallprompt) ─────────────────────── */
let deferredInstallPrompt = null;
const pwaListeners = new Set();

export function isPwaInstalled() {
  if (typeof window === 'undefined') return false;
  return window.matchMedia?.('(display-mode: standalone)').matches
    || window.navigator?.standalone === true;
}

export function canInstallPwa() {
  return Boolean(deferredInstallPrompt) && !isPwaInstalled();
}

export function onPwaInstallChange(fn) {
  if (typeof fn === 'function') pwaListeners.add(fn);
  return () => pwaListeners.delete(fn);
}

function notifyPwaListeners() {
  for (const fn of pwaListeners) {
    try { fn({ canInstall: canInstallPwa(), installed: isPwaInstalled() }); } catch (_) {}
  }
}

export function initPwaInstall() {
  if (typeof window === 'undefined' || window.__junePwaBound) return;
  window.__junePwaBound = true;
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    deferredInstallPrompt = ev;
    notifyPwaListeners();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    notifyPwaListeners();
  });
}

export async function promptPwaInstall() {
  if (!deferredInstallPrompt) return { ok: false, outcome: 'unavailable' };
  const promptEv = deferredInstallPrompt;
  deferredInstallPrompt = null;
  notifyPwaListeners();
  try {
    await promptEv.prompt();
    const choice = await promptEv.userChoice;
    return { ok: choice?.outcome === 'accepted', outcome: choice?.outcome || 'dismissed' };
  } catch (_) {
    return { ok: false, outcome: 'error' };
  }
}

/* ── WhatsApp-Style In-App Top Drop-Down Notification Banner ────────────── */
let bannerEl = null;
let bannerTimer = null;
let bannerAction = null;
let bannerHovering = false;
let bannerTouchStartY = 0;

export function dismissNotificationBanner() {
  clearTimeout(bannerTimer);
  bannerTimer = null;
  bannerAction = null;
  if (bannerEl) {
    bannerEl.classList.remove('visible', 'pulse', 'is-call');
    bannerEl.style.transform = '';
  }
}

function scheduleBannerHide(ms) {
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => {
    if (!bannerHovering) dismissNotificationBanner();
  }, ms);
}

function ensureBannerEl() {
  if (bannerEl && bannerEl.isConnected) return bannerEl;
  if (typeof document === 'undefined' || !document.body) return null;

  const root = document.createElement('div');
  root.id = 'june-notif-banner';
  root.className = 'june-notif-banner';
  root.setAttribute('role', 'status');
  root.setAttribute('aria-live', 'polite');

  root.addEventListener('click', (ev) => {
    if (ev.target?.closest?.('.june-notif-banner-close')) return;
    const act = bannerAction;
    dismissNotificationBanner();
    if (!act) return;
    if (act.tab) callbacks.onSwitchTab(act.tab);
    if (act.jid) callbacks.onOpenChat(act.jid, act.name || act.title || '', !!act.isGroup);
  });

  root.addEventListener('mouseenter', () => {
    bannerHovering = true;
    clearTimeout(bannerTimer);
  });
  root.addEventListener('mouseleave', () => {
    bannerHovering = false;
    if (root.classList.contains('visible')) scheduleBannerHide(2400);
  });

  // Swipe-up to dismiss on Android/iOS touchscreens (matching native OS heads-up banners)
  root.addEventListener('touchstart', (ev) => {
    bannerTouchStartY = ev.touches?.[0]?.clientY || 0;
  }, { passive: true });
  root.addEventListener('touchmove', (ev) => {
    if (!bannerTouchStartY || !root.classList.contains('visible')) return;
    const dy = (ev.touches?.[0]?.clientY || 0) - bannerTouchStartY;
    if (dy < 0) {
      root.style.transition = 'none';
      root.style.transform = `translate(-50%, ${Math.max(-120, dy)}px)`;
    }
  }, { passive: true });
  root.addEventListener('touchend', (ev) => {
    if (!bannerTouchStartY) return;
    const dy = (ev.changedTouches?.[0]?.clientY || 0) - bannerTouchStartY;
    bannerTouchStartY = 0;
    root.style.transition = '';
    if (dy < -26) {
      dismissNotificationBanner();
    } else if (root.classList.contains('visible')) {
      root.style.transform = '';
    }
  }, { passive: true });

  document.body.appendChild(root);
  bannerEl = root;
  return root;
}

export function showBannerNotification({ title, body, jid = '', name = '', isGroup = false, tab = '', isCall = false, durationMs } = {}) {
  const root = ensureBannerEl();
  if (!root) return;

  const wasVisible = root.classList.contains('visible');
  root.textContent = '';
  root.classList.toggle('is-call', !!isCall);
  root.style.transform = '';

  const avWrap = document.createElement('div');
  avWrap.className = 'june-notif-banner-av';
  avWrap.appendChild(createAvatar(jid || '', title || 'June Chat'));
  const appBadge = document.createElement('span');
  appBadge.className = 'june-notif-banner-av-app';
  appBadge.textContent = 'J';
  avWrap.appendChild(appBadge);

  const bodyWrap = document.createElement('div');
  bodyWrap.className = 'june-notif-banner-body';

  const topRow = document.createElement('div');
  topRow.className = 'june-notif-banner-top';
  const titleEl = document.createElement('div');
  titleEl.className = 'june-notif-banner-title';
  titleEl.textContent = title || 'June Chat';
  const timeEl = document.createElement('span');
  timeEl.className = 'june-notif-banner-time';
  timeEl.textContent = isCall ? 'Incoming call' : 'now';
  topRow.append(titleEl, timeEl);

  const textEl = document.createElement('div');
  textEl.className = 'june-notif-banner-text';
  textEl.textContent = body || 'New message';
  bodyWrap.append(topRow, textEl);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'june-notif-banner-close';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.innerHTML = iconHtml('close');
  closeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    dismissNotificationBanner();
  });

  root.append(avWrap, bodyWrap, closeBtn);
  bannerAction = { jid, name: name || title || '', isGroup: !!isGroup, tab: tab || '' };

  if (wasVisible) {
    root.classList.remove('pulse');
    void root.offsetWidth;
    root.classList.add('pulse');
  } else {
    requestAnimationFrame(() => root.classList.add('visible'));
  }
  scheduleBannerHide(durationMs || (isCall ? 7500 : 4800));
}

async function showSystemNotification({ title, body, tag, icon, jid, name, isGroup, tab, shouldSound, isCall = false, isEdit = false, forceSystemSound = false }) {
  if (typeof Notification === 'undefined') {
    return { ok: false, error: 'Notifications API unsupported' };
  }
  if (Notification.permission !== 'granted') {
    return { ok: false, error: `Permission is ${Notification.permission}` };
  }
  // CRITICAL: Never set `silent: true` when sound is enabled on backgrounded or forced alerts —
  // Android suppresses heads-up banners and sound for silent notifications.
  // For edited-message updates (`isEdit`), update in-place silently without ringing again.
  const silent = isEdit || !shouldSound || (!document.hidden && !forceSystemSound);
  const data = { jid: jid || '', name: name || title || '', isGroup: !!isGroup, tab: tab || '' };
  const opts = {
    body: body || 'New message',
    icon: icon || '/icon-192.png',
    // Crisp transparent monochrome speech-bubble "J" silhouette (avoids Android's solid blank white dot).
    badge: '/badge-96.png',
    timestamp: Date.now(),
    silent,
    data,
  };
  if (isCall) {
    opts.requireInteraction = true;
  }
  if (tag) {
    opts.tag = String(tag);
    opts.renotify = !silent && !isEdit;
  }
  // Chromium throws `TypeError: Silent notifications must not specify vibration patterns`
  // if `vibrate` (even an empty array `[]`) is present when `silent: true`!
  if (!silent) {
    opts.vibrate = isCall ? [300, 120, 300, 120, 300] : [200, 80, 200];
  }

  let lastError = null;

  // Prefer ServiceWorkerRegistration.showNotification() — required on Chrome/Chromium for Android
  // and delivers full sound + vibration + notificationclick even when tab is backgrounded.
  const { reg, error: swRegErr } = await ensureServiceWorker();
  if (reg && typeof reg.showNotification === 'function') {
    try {
      const swOpts = isCall
        ? { ...opts, actions: [{ action: 'open', title: 'Open call' }] }
        : opts;
      await reg.showNotification(title || 'June Chat', swOpts);
      return { ok: true };
    } catch (swErr) {
      lastError = swErr?.message || String(swErr);
      // Retry without actions/vibrate/renotify if a mobile Chromium fork rejects optional fields
      try {
        await reg.showNotification(title || 'June Chat', {
          body: opts.body,
          icon: opts.icon,
          badge: opts.badge,
          silent: opts.silent,
          data,
        });
        return { ok: true };
      } catch (swErr2) {
        lastError = swErr2?.message || lastError;
      }
    }
  } else if (swRegErr) {
    lastError = swRegErr;
  }

  // Desktop fallback when Service Worker is unavailable
  try {
    const nOpts = {
      body: opts.body,
      icon: opts.icon,
      badge: opts.badge,
      silent: opts.silent,
    };
    if (tag) {
      nOpts.tag = String(tag);
      if (!silent) nOpts.renotify = true;
    }
    const n = new Notification(title || 'June Chat', nOpts);
    n.onclick = () => {
      try { window.focus(); } catch (_) {}
      n.close();
      if (tab) callbacks.onSwitchTab(tab);
      if (jid) callbacks.onOpenChat(jid, name || title || '', !!isGroup);
    };
    return { ok: true };
  } catch (nErr) {
    return { ok: false, error: lastError || nErr?.message || 'Could not display notification' };
  }
}

/** Fires a real test notification (plays sound + in-app drop-down banner + system OS notification). */
export async function sendTestNotification() {
  const prefs = getNotifPrefs();
  const tone = prefs.messageTone || 'default';
  const wantSound = tone !== 'none';
  if (wantSound) {
    playIncomingSound({ force: true, tone });
  }
  // Always preview the WhatsApp-style top drop-down banner inside June Web immediately.
  showBannerNotification({
    title: 'June Chat',
    body: 'This is a test notification.',
  });

  if (typeof Notification === 'undefined') {
    return { ok: false, reason: 'unsupported' };
  }
  let perm = Notification.permission;
  if (perm === 'default') {
    try { perm = await Notification.requestPermission(); } catch (_) {}
  }
  if (perm !== 'granted') {
    return { ok: false, reason: perm };
  }
  const res = await showSystemNotification({
    title: 'June Chat',
    body: 'This is a test notification.',
    tag: `june-test-${Date.now()}`,
    shouldSound: wantSound,
    forceSystemSound: true,
  });
  return { ok: res.ok, reason: res.ok ? 'sent' : 'failed', error: res.error || '' };
}

/** Auto-dismiss OS + in-app notifications for a chat once viewed/read (in June Web or on primary phone). */
export async function dismissChatNotifications(jid) {
  const key = String(jid || '');
  if (!key) return;
  if (bannerAction && bannerAction.jid === key) {
    dismissNotificationBanner();
  }
  const tag = `june-msg-${key}`;
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'DISMISS_NOTIFICATIONS', jid: key, tag });
  } catch (_) {}
  try {
    if ('serviceWorker' in navigator) {
      const reg = swRegistration || await navigator.serviceWorker.getRegistration('/');
      if (reg && typeof reg.getNotifications === 'function') {
        const list = await reg.getNotifications();
        for (const n of list) {
          if (n.tag === tag || n.data?.jid === key) n.close();
        }
      }
    }
  } catch (_) {}
}

/** Auto-dismiss OS notifications for a Status poster once viewed (on June Web or primary phone). */
export async function dismissStatusNotifications(senderJid) {
  const key = String(senderJid || '');
  if (!key) return;
  const tag = `june-status-${key}`;
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'DISMISS_NOTIFICATIONS', jid: key, tag });
  } catch (_) {}
  try {
    if ('serviceWorker' in navigator) {
      const reg = swRegistration || await navigator.serviceWorker.getRegistration('/');
      if (reg && typeof reg.getNotifications === 'function') {
        const list = await reg.getNotifications({ tag });
        for (const n of list) n.close();
      }
    }
  } catch (_) {}
}

/** Reconcile active OS notifications against latest chat unread counts — closes any already-read chats. */
export async function syncDismissedNotifications(chats) {
  if (!Array.isArray(chats) || !chats.length) return;
  const readJids = [];
  for (const c of chats) {
    if (c?.jid && (Number(c.unread) || 0) <= 0) readJids.push(String(c.jid));
  }
  if (!readJids.length) return;
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'DISMISS_NOTIFICATIONS', jids: readJids });
  } catch (_) {}
  try {
    if ('serviceWorker' in navigator) {
      const reg = swRegistration || await navigator.serviceWorker.getRegistration('/');
      if (reg && typeof reg.getNotifications === 'function') {
        const readSet = new Set(readJids);
        const list = await reg.getNotifications();
        for (const n of list) {
          const nTag = String(n.tag || '');
          const nJid = String(n.data?.jid || '');
          if (readSet.has(nJid) || (nTag.startsWith('june-msg-') && readSet.has(nTag.slice(9)))) {
            n.close();
          }
        }
      }
    }
  } catch (_) {}
}

/** Live incoming message, edit, or reaction alert from SSE. */
export function handleIncomingMessageNotification(notify) {
  if (!notify || !notify.jid) return;
  if (notify.muted || notify.archived || notify.isChannel) return;
  if (notify.id && trackSeen(notify.id)) return;

  const prefs = getNotifPrefs();
  const isGroup = !!notify.isGroup;
  const isEdit = !!notify.isEdit;
  if (isGroup && !prefs.groups) return;
  if (!isGroup && !prefs.messages) return;
  if (notify.isReaction) {
    if (isGroup && !prefs.groupReactions) return;
    if (!isGroup && !prefs.messageReactions) return;
  }

  const tone = isGroup ? (prefs.groupTone || 'default') : (prefs.messageTone || 'default');
  const shouldSound = !isEdit && tone !== 'none';
  const isViewingThisChat = !document.hidden && state.currentJid === notify.jid;

  // Play crisp in-page audio when tab is in the foreground (never buzz again for silent edits)
  if (!document.hidden && shouldSound) {
    if (isViewingThisChat) playInChatIncomingSound({ tone });
    else playIncomingSound({ tone });
  }

  if (isViewingThisChat) return;

  const title = notify.name || String(notify.jid).split('@')[0];
  let body = notify.isReaction ? 'New reaction' : (isEdit ? 'Edited message' : 'New message');
  if (prefs.preview) {
    const cleaned = parseMediaPreview(notify.preview || '').text;
    const text = cleaned || body;
    body = (isGroup && notify.sender) ? `${notify.sender}: ${text}` : text;
  }

  if (!document.hidden) {
    // If an edited message arrives while foregrounded on another chat, only update if banner
    // is currently open for that same chat — otherwise avoid intrusive banner spam.
    if (isEdit && (!bannerAction || bannerAction.jid !== notify.jid)) return;
    showBannerNotification({
      title,
      body,
      jid: notify.jid,
      name: title,
      isGroup,
    });
    return;
  }

  // Backgrounded -> fire native OS notification (or silently replace existing tag in-place on edits)
  showSystemNotification({
    title,
    body,
    tag: `june-msg-${notify.jid}`,
    icon: getNotifIconUrl(notify.jid),
    jid: notify.jid,
    name: title,
    isGroup,
    shouldSound,
    isEdit,
  }).catch(() => {});
}

/** Live incoming Status update alert from SSE (respects hidden/muted statuses & per-contact Get notifications!). */
export function handleIncomingStatusNotification(notify) {
  if (!notify || !notify.sender || notify.hidden) return;
  if (notify.id && trackSeen(notify.id)) return;
  const prefs = getNotifPrefs();
  if (!notify.subscribed && !prefs.status) return;

  const tone = prefs.statusTone || 'default';
  const shouldSound = tone !== 'none';
  const title = notify.name || String(notify.sender).split('@')[0];
  const body = prefs.preview ? (notify.preview || 'Posted a new status update') : 'New status update';

  if (!document.hidden) {
    if (state.tab === 'updates') return;
    if (shouldSound) playIncomingSound({ tone });
    showBannerNotification({
      title: `${title} · Status`,
      body,
      jid: notify.sender,
      tab: 'updates',
    });
    return;
  }

  showSystemNotification({
    title: `${title} · Status`,
    body,
    tag: `june-status-${notify.sender}`,
    icon: getNotifIconUrl(notify.sender),
    tab: 'updates',
    shouldSound,
  }).catch(() => {});
}

/** Live incoming ringing call alert from SSE. */
export function handleIncomingCallNotification(notify) {
  if (!notify || !notify.jid || !notify.incoming) return;
  if (notify.id && trackSeen(`call:${notify.id}`)) return;
  const prefs = getNotifPrefs();
  if (!prefs.calls) return;

  const tone = prefs.callTone || 'default';
  const shouldSound = tone !== 'none';
  const title = notify.name || String(notify.jid).split('@')[0];
  const body = notify.isVideo ? 'Incoming video call' : 'Incoming voice call';

  if (!document.hidden) {
    if (shouldSound) playCallAlertSound();
    const voipPopup = document.getElementById('voip-incoming-popup');
    const voipVisible = voipPopup && !voipPopup.hidden;
    if (!voipVisible) {
      showBannerNotification({
        title,
        body,
        jid: notify.jid,
        name: title,
        isGroup: false,
        isCall: true,
      });
    }
    return;
  }

  showSystemNotification({
    title,
    body,
    tag: `june-call-${notify.id || notify.jid}`,
    icon: getNotifIconUrl(notify.jid),
    jid: notify.jid,
    name: title,
    isGroup: false,
    shouldSound,
    isCall: true,
    forceSystemSound: true,
  }).catch(() => {});
}
