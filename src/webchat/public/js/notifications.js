// WhatsApp Web-style Notification Sounds (Web Audio API, zero external files)
// & Browser Desktop Notifications (respecting muted/archived chats and Settings → Notifications)

import { state, getNotifPrefs } from './state.js';

let audioCtx = null;
let audioUnlocked = false;
let lastChimeAt = 0;
let lastCallChimeAt = 0;
const seenMsgIds = new Set();
const seenCallIds = new Set();
const MAX_SEEN = 250;

let callbacks = {
  onOpenChat: () => {},
};

function trackSeen(set, id) {
  if (!id) return false;
  if (set.has(id)) return true;
  set.add(id);
  while (set.size > MAX_SEEN) {
    set.delete(set.values().next().value);
  }
  return false;
}

function getAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx || audioCtx.state === 'closed') {
    try {
      audioCtx = new Ctx();
    } catch (_) {
      return null;
    }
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
    // Silent 1-sample warm-up unlocks Safari / iOS / Android Chrome Web Audio cleanly.
    const buf = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0);
  } catch (_) {}
}

export function initNotifications(cbs = {}) {
  callbacks = { ...callbacks, ...cbs };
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
}

function playTone(ctx, { freqStart, freqEnd, startOffset = 0, duration = 0.16, peak = 0.09, type = 'sine', overtone = 0 }) {
  const t0 = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freqStart, t0);
  if (freqEnd && freqEnd !== freqStart) {
    osc.frequency.exponentialRampToValueAtTime(freqEnd, t0 + Math.min(duration * 0.65, 0.09));
  }
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.linearRampToValueAtTime(peak, t0 + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + duration + 0.02);

  if (overtone > 0) {
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'triangle';
    osc2.frequency.setValueAtTime(freqStart * 2, t0);
    gain2.gain.setValueAtTime(0.0001, t0);
    gain2.gain.linearRampToValueAtTime(peak * overtone, t0 + 0.01);
    gain2.gain.exponentialRampToValueAtTime(0.0001, t0 + duration * 0.6);
    osc2.connect(gain2);
    gain2.connect(ctx.destination);
    osc2.start(t0);
    osc2.stop(t0 + duration * 0.65);
  }
}

/** WhatsApp Web incoming notification double-note chime (background / other chat). */
export function playIncomingSound({ force = false } = {}) {
  const prefs = getNotifPrefs();
  if (!force && !prefs.sounds) return false;
  const now = Date.now();
  if (!force && now - lastChimeAt < 650) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    lastChimeAt = now;
    // Warm ascending two-note marimba chime (G5 -> C6)
    playTone(ctx, { freqStart: 784, freqEnd: 792, startOffset: 0, duration: 0.14, peak: 0.085, type: 'sine', overtone: 0.22 });
    playTone(ctx, { freqStart: 1046.5, freqEnd: 1054, startOffset: 0.085, duration: 0.22, peak: 0.095, type: 'sine', overtone: 0.18 });
    return true;
  } catch (_) {
    return false;
  }
}

/** Subtle WhatsApp Web in-chat bubble pop when a message arrives in the open visible chat. */
export function playInChatIncomingSound({ force = false } = {}) {
  const prefs = getNotifPrefs();
  if (!force && !prefs.sounds) return false;
  const now = Date.now();
  if (!force && now - lastChimeAt < 450) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    lastChimeAt = now;
    playTone(ctx, { freqStart: 540, freqEnd: 760, startOffset: 0, duration: 0.09, peak: 0.055, type: 'sine', overtone: 0.12 });
    return true;
  } catch (_) {
    return false;
  }
}

/** Subtle WhatsApp Web outgoing send pop when the user sends a message. */
export function playOutgoingSound({ force = false } = {}) {
  const prefs = getNotifPrefs();
  if (!force && (!prefs.sounds || prefs.outgoingSounds === false)) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    playTone(ctx, { freqStart: 620, freqEnd: 880, startOffset: 0, duration: 0.065, peak: 0.042, type: 'sine' });
    return true;
  } catch (_) {
    return false;
  }
}

/** Gentle 2-pulse incoming call chime. */
export function playCallAlertSound({ force = false } = {}) {
  const prefs = getNotifPrefs();
  if (!force && (!prefs.sounds || !prefs.calls)) return false;
  const now = Date.now();
  if (!force && now - lastCallChimeAt < 2500) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    lastCallChimeAt = now;
    playTone(ctx, { freqStart: 659.25, freqEnd: 880, startOffset: 0, duration: 0.18, peak: 0.09, type: 'sine', overtone: 0.2 });
    playTone(ctx, { freqStart: 880, freqEnd: 1174.66, startOffset: 0.2, duration: 0.26, peak: 0.095, type: 'sine', overtone: 0.2 });
    return true;
  } catch (_) {
    return false;
  }
}

function showBrowserNotification({ title, body, tag, jid, name, isGroup, silent }) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title || 'June Chat', {
      body: body || 'New message',
      tag: tag || undefined,
      silent: !!silent,
    });
    n.onclick = () => {
      try { window.focus(); } catch (_) {}
      n.close();
      if (jid) callbacks.onOpenChat(jid, name || title || '', !!isGroup);
    };
  } catch (_) {}
}

/**
 * Handle a live incoming message notification payload from SSE.
 * Respects muted chats, archived chats, channels, active open chat, and Settings → Notifications.
 */
export function handleIncomingMessageNotification(notify) {
  if (!notify || !notify.jid) return;
  if (notify.muted || notify.archived || notify.isChannel) return;
  if (notify.id && trackSeen(seenMsgIds, notify.id)) return;

  const prefs = getNotifPrefs();
  const isGroup = !!notify.isGroup;
  if (isGroup && !prefs.groups) return;
  if (!isGroup && !prefs.messages) return;

  const isViewingThisChat = !document.hidden && state.currentJid === notify.jid;
  let playedSound = false;
  if (prefs.sounds) {
    playedSound = isViewingThisChat ? playInChatIncomingSound() : playIncomingSound();
  }

  // Show desktop/browser popup only when tab is backgrounded or a different chat is open.
  if (!isViewingThisChat) {
    const title = notify.name || String(notify.jid).split('@')[0];
    let body = 'New message';
    if (prefs.preview) {
      const text = String(notify.preview || '').trim() || 'New message';
      body = (isGroup && notify.sender) ? `${notify.sender}: ${text}` : text;
    }
    showBrowserNotification({
      title,
      body,
      tag: `june-msg-${notify.jid}`,
      jid: notify.jid,
      name: title,
      isGroup,
      silent: playedSound,
    });
  }
}

/** Handle a live incoming ringing call alert from SSE. */
export function handleIncomingCallNotification(notify) {
  if (!notify || !notify.jid || !notify.incoming) return;
  if (notify.id && trackSeen(seenCallIds, notify.id)) return;
  const prefs = getNotifPrefs();
  if (!prefs.calls) return;

  const playedSound = prefs.sounds ? playCallAlertSound() : false;
  if (document.hidden || state.currentJid !== notify.jid) {
    const title = notify.name || String(notify.jid).split('@')[0];
    showBrowserNotification({
      title,
      body: notify.isVideo ? 'Incoming video call' : 'Incoming voice call',
      tag: `june-call-${notify.id || notify.jid}`,
      jid: notify.jid,
      name: title,
      isGroup: false,
      silent: playedSound,
    });
  }
}
