// Live WhatsApp Web Voice & Video Calling client (connects to /ws/call)
// Supports:
//  - Official WhatsApp Web-style bottom-left incoming call popup (Decline / Accept / Mic picker)
//  - Active call floating bar & WebCodecs H.264 video overlay with live timer, mute, camera & hangup
//  - 16 kHz mono Int16 PCM capture (AudioWorklet + ScriptProcessor fallback) & jitter-buffered playback
//  - Transparent browser RTCPeerConnection relay fallback when server-side UDP relay is unavailable

import { state } from './state.js';
import { $, toast, createAvatar } from './dom.js';
import { iconHtml } from './icons.js';
import { postJson } from './api.js';

const TAG = {
  remoteAudio: 1,
  remoteVideo: 2,
  mic: 3,
  camera: 4,
  relayToBrowser: 5,
  relayFromBrowser: 6,
};

const TARGET_RATE = 16000;
const MIC_CHUNK_SAMPLES = 960; // 60 ms at 16 kHz (matches MLow/Opus frame size)

let callbacks = {
  onOpenChat: () => {},
  onRefreshCalls: () => {},
  onRefreshChats: () => {},
  onRefreshMessages: () => {},
};

let ws = null;
let wsReady = false;
let wsRetryMs = 1000;
let wsRetryTimer = null;
let wsPingTimer = null;
let reqSeq = 1;
const pendingReqs = new Map();

let voipState = {
  available: false,
  reason: null,
  hasServerRelay: false,
  ringing: [],
  active: null,
};

// Audio capture & playback state
let playCtx = null;
let playNextAt = 0;
let micCtx = null;
let micStream = null;
let micSource = null;
let micNode = null;
let micWorkletUrl = null;
let micMuted = false;
let selectedMicId = '';
let selectedSpeakerId = '';
let audioDevices = [];
let outputDevices = [];

// Video capture & playback state (WebCodecs H.264 Constrained Baseline)
let camStream = null;
let videoEncoder = null;
let videoDecoder = null;
let camReader = null;
let camLoopActive = false;
let videoDecoderNeedsKey = true;

// Ringtone & outgoing ringback synthesizer (WebAudio)
let ringCtx = null;
let ringTimer = null;
let ringingCallId = null;
let ringbackCtx = null;
let ringbackTimer = null;
let ringbackCallId = null;

// Ended-call status pill ("No answer", "Declined", "Busy", "Call ended")
let endedCardTimer = null;
let lastEndedCallId = null;

// Live duration timer
let activeTimer = null;

// Browser WebRTC relay connections (relayId -> { pc, dc })
const browserRelays = new Map();

/* ── WhatsApp Relay Answer SDP (matches baileys-voip dist/relay/sdp.js) ─── */
const RELAY_FINGERPRINT = 'F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68';
const WEB_CLIENT_RELAY_PORT = 3480;
const RELAY_CHANNEL_LABEL = 'pre-negotiated';

function buildRelayAnswerSdp(offerSdp, endpoint) {
  const ip = String(endpoint?.ip || '');
  const port = Number(endpoint?.port);
  const iceUfrag = String(endpoint?.iceUfrag || '');
  const icePwd = String(endpoint?.icePwd || '');
  if (!/^[\da-f:.]+$/i.test(ip) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid relay address');
  }
  if (!/^\S+$/.test(iceUfrag) || !/^\S+$/.test(icePwd)) {
    throw new Error('Invalid relay ICE credentials');
  }
  const ports = port === WEB_CLIENT_RELAY_PORT ? [port] : [port, WEB_CLIENT_RELAY_PORT];
  return String(offerSdp || '')
    .trimEnd()
    .split(/\r?\n/)
    .filter((line) => !/^a=(?:candidate:|end-of-candidates$|ice-options:)/.test(line))
    .map((line) => {
      if (line === 'a=setup:actpass') return 'a=setup:passive';
      if (line.startsWith('a=ice-ufrag:')) return `a=ice-ufrag:${iceUfrag}`;
      if (line.startsWith('a=ice-pwd:')) return `a=ice-pwd:${icePwd}`;
      if (line.startsWith('a=fingerprint:')) return `a=fingerprint:sha-256 ${RELAY_FINGERPRINT}`;
      if (line.startsWith('a=max-message-size:')) return 'a=max-message-size:1500';
      return line;
    })
    .concat(
      ...ports.map(
        (candidatePort, index) =>
          `a=candidate:${index + 2} 1 udp ${2122262783 - index} ${ip} ${candidatePort} typ host generation 0 network-cost 5`
      ),
      'a=end-of-candidates',
      ''
    )
    .join('\r\n');
}

function openBrowserRelay(relayId, endpoint) {
  closeBrowserRelay(relayId, false);
  if (typeof RTCPeerConnection !== 'function') {
    wsSendJson({ type: 'relay_closed', relayId, reason: 'RTCPeerConnection unavailable in browser' });
    return;
  }
  const pc = new RTCPeerConnection();
  const dc = pc.createDataChannel(RELAY_CHANNEL_LABEL, {
    negotiated: true,
    id: 0,
    ordered: false,
    maxRetransmits: 0,
  });
  dc.binaryType = 'arraybuffer';
  const entry = { pc, dc, closed: false };
  browserRelays.set(relayId, entry);

  const notifyClosed = (reason) => {
    if (entry.closed) return;
    entry.closed = true;
    browserRelays.delete(relayId);
    try { dc.close(); } catch (_) {}
    try { pc.close(); } catch (_) {}
    wsSendJson({ type: 'relay_closed', relayId, reason: reason || undefined });
  };

  dc.onopen = () => {
    if (entry.closed) return;
    wsSendJson({ type: 'relay_opened', relayId });
  };
  dc.onmessage = (ev) => {
    if (entry.closed || !wsReady || !ws) return;
    if (!(ev.data instanceof ArrayBuffer)) return;
    const pkt = new Uint8Array(ev.data);
    const idBytes = new TextEncoder().encode(relayId);
    const frame = new Uint8Array(2 + idBytes.length + pkt.length);
    frame[0] = TAG.relayFromBrowser;
    frame[1] = idBytes.length;
    frame.set(idBytes, 2);
    frame.set(pkt, 2 + idBytes.length);
    try { ws.send(frame); } catch (_) {}
  };
  dc.onclose = () => notifyClosed();
  dc.onerror = () => notifyClosed('Relay data channel failed');
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') notifyClosed('Relay peer connection failed');
    if (pc.connectionState === 'closed') notifyClosed();
  };
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed') notifyClosed('Relay ICE connection failed');
  };

  pc.createOffer()
    .then((offer) => {
      if (entry.closed) return null;
      if (!offer?.sdp) throw new Error('Missing relay offer SDP');
      return pc.setLocalDescription(offer).then(() => offer);
    })
    .then((offer) => {
      if (!offer || entry.closed) return;
      const answerSdp = buildRelayAnswerSdp(offer.sdp, endpoint);
      return pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    })
    .catch((err) => notifyClosed(err?.message || 'Relay handshake failed'));
}

function closeBrowserRelay(relayId, sendClosed = false) {
  const entry = browserRelays.get(relayId);
  if (!entry) return;
  entry.closed = true;
  browserRelays.delete(relayId);
  try { entry.dc.close(); } catch (_) {}
  try { entry.pc.close(); } catch (_) {}
  if (sendClosed) wsSendJson({ type: 'relay_closed', relayId });
}

function sendBrowserRelayPacket(relayId, pkt) {
  const entry = browserRelays.get(relayId);
  if (!entry || entry.closed || entry.dc.readyState !== 'open') return;
  try { entry.dc.send(pkt); } catch (_) {}
}

/* ── WebSocket Transport (/ws/call) ─────────────────────────────────────── */
function wsSendJson(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch (_) {
    return false;
  }
}

function wsCommand(type, payload = {}) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return reject(new Error('Call connection not ready'));
    }
    const reqId = reqSeq++;
    const timer = setTimeout(() => {
      pendingReqs.delete(reqId);
      reject(new Error('Call action timed out'));
    }, 15000);
    pendingReqs.set(reqId, { resolve, reject, timer });
    wsSendJson({ type, reqId, ...payload });
  });
}

function connectWs() {
  if (typeof window.WebSocket !== 'function') return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(wsRetryTimer);

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${window.location.host}/ws/call`;
  try {
    ws = new WebSocket(url);
  } catch (_) {
    scheduleReconnect();
    return;
  }
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    wsReady = true;
    wsRetryMs = 1000;
    syncReconnectBanner();
    wsSendJson({
      type: 'hello',
      browserRelay: typeof RTCPeerConnection === 'function',
    });
    clearInterval(wsPingTimer);
    wsPingTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) wsSendJson({ type: 'ping' });
    }, 20000);
  };

  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) {
      handleBinaryFrame(new Uint8Array(ev.data));
      return;
    }
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    handleJsonMessage(msg);
  };

  ws.onclose = () => {
    wsReady = false;
    syncReconnectBanner();
    clearInterval(wsPingTimer);
    for (const [rid] of browserRelays) closeBrowserRelay(rid, false);
    for (const [id, p] of pendingReqs) {
      clearTimeout(p.timer);
      p.reject(new Error('Call connection closed'));
      pendingReqs.delete(id);
    }
    scheduleReconnect();
  };

  ws.onerror = () => {};
}

function scheduleReconnect() {
  clearTimeout(wsRetryTimer);
  wsRetryTimer = setTimeout(() => {
    wsRetryMs = Math.min(wsRetryMs * 1.7, 15000);
    connectWs();
  }, wsRetryMs);
}

function handleBinaryFrame(bytes) {
  if (!bytes || bytes.length < 2) return;
  const tag = bytes[0];
  if (tag === TAG.remoteAudio) {
    playRemotePcm(bytes.subarray(1));
  } else if (tag === TAG.remoteVideo) {
    decodeRemoteVideo(bytes.subarray(1));
  } else if (tag === TAG.relayToBrowser) {
    const idLen = bytes[1];
    if (bytes.length >= 2 + idLen) {
      const relayId = new TextDecoder().decode(bytes.subarray(2, 2 + idLen));
      sendBrowserRelayPacket(relayId, bytes.subarray(2 + idLen));
    }
  }
}

function handleJsonMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'reply' && msg.reqId != null) {
    const p = pendingReqs.get(msg.reqId);
    if (p) {
      clearTimeout(p.timer);
      pendingReqs.delete(msg.reqId);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || 'Call command failed'));
    }
    return;
  }
  if (msg.type === 'voip_state') {
    applyVoipState(msg);
    return;
  }
  if (msg.type === 'call_ended') {
    showEndedCard(msg);
    return;
  }
  if (msg.type === 'relay_dial' && msg.relayId && msg.endpoint) {
    openBrowserRelay(String(msg.relayId), msg.endpoint);
    return;
  }
  if (msg.type === 'relay_close' && msg.relayId) {
    closeBrowserRelay(String(msg.relayId), false);
    return;
  }
  if (msg.type === 'voip_error' && msg.error) {
    toast(msg.error);
    return;
  }
  if (msg.type === 'video_upgrade_request') {
    showVideoUpgradePrompt();
    return;
  }
  if (msg.type === 'keyframe') {
    forceCameraKeyframe();
  }
}

/* ── Audio Playback (16 kHz mono Int16 LE PCM -> WebAudio) ──────────────── */
function ensurePlaybackCtx() {
  if (!playCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    playCtx = new AC();
    if (selectedSpeakerId && typeof playCtx.setSinkId === 'function') {
      playCtx.setSinkId(selectedSpeakerId).catch(() => {});
    }
  }
  if (playCtx.state === 'suspended') {
    playCtx.resume().catch(() => {});
  }
  return playCtx;
}

function playRemotePcm(bytes) {
  const ctx = ensurePlaybackCtx();
  if (!ctx) return;
  const sampleCount = bytes.byteLength >> 1;
  if (sampleCount <= 0) return;

  const dv = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  const audioBuf = ctx.createBuffer(1, sampleCount, TARGET_RATE);
  const ch = audioBuf.getChannelData(0);
  for (let i = 0; i < sampleCount; i++) {
    ch[i] = dv.getInt16(i * 2, true) / 32768;
  }

  const now = ctx.currentTime;
  if (playNextAt < now + 0.01 || playNextAt > now + 0.35) {
    playNextAt = now + 0.04; // tight 40 ms jitter buffer
  }
  const src = ctx.createBufferSource();
  src.buffer = audioBuf;
  src.connect(ctx.destination);
  src.start(playNextAt);
  playNextAt += audioBuf.duration;
}

function stopPlayback() {
  playNextAt = 0;
  if (playCtx) {
    try { playCtx.close(); } catch (_) {}
    playCtx = null;
  }
}

/* ── Microphone Capture (resampled cleanly to 16 kHz mono Int16 LE PCM) ─── */
const WORKLET_CODE = `
class JuneMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.out = new Int16Array(960);
    this.outIdx = 0;
    this.muted = false;
    this.port.onmessage = (e) => {
      if (e.data && typeof e.data.muted === 'boolean') this.muted = e.data.muted;
    };
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || !input.length) return true;
    while (this.pos < input.length) {
      const idx = Math.floor(this.pos);
      const frac = this.pos - idx;
      const s0 = input[idx] || 0;
      const s1 = input[Math.min(idx + 1, input.length - 1)] || s0;
      const sample = this.muted ? 0 : (s0 + (s1 - s0) * frac);
      const clamped = Math.max(-1, Math.min(1, sample));
      this.out[this.outIdx++] = clamped < 0 ? clamped * 32768 : clamped * 32767;
      if (this.outIdx >= 960) {
        const chunk = this.out.slice(0);
        this.port.postMessage(chunk.buffer, [chunk.buffer]);
        this.outIdx = 0;
      }
      this.pos += this.ratio;
    }
    this.pos -= input.length;
    return true;
  }
}
registerProcessor('june-mic-processor', JuneMicProcessor);
`;

function sendMicPcmBuffer(arrayBuffer) {
  if (!wsReady || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 256 * 1024) return;
  const pcm = new Uint8Array(arrayBuffer);
  const frame = new Uint8Array(1 + pcm.length);
  frame[0] = TAG.mic;
  frame.set(pcm, 1);
  try { ws.send(frame); } catch (_) {}
}

async function startMicCapture() {
  if (micStream) return true;
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('Microphone capture requires HTTPS (secure browser context)');
    return false;
  }
  const constraints = {
    audio: {
      ...(selectedMicId ? { deviceId: { exact: selectedMicId } } : {}),
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
    video: false,
  };
  try {
    micStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    // Retry with default device if chosen deviceId failed
    if (selectedMicId) {
      selectedMicId = '';
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    } else {
      throw err;
    }
  }
  refreshAudioDevices().catch(() => {});

  const AC = window.AudioContext || window.webkitAudioContext;
  micCtx = new AC();
  if (micCtx.state === 'suspended') await micCtx.resume().catch(() => {});
  micSource = micCtx.createMediaStreamSource(micStream);

  if (micCtx.audioWorklet) {
    try {
      const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
      micWorkletUrl = URL.createObjectURL(blob);
      await micCtx.audioWorklet.addModule(micWorkletUrl);
      micNode = new AudioWorkletNode(micCtx, 'june-mic-processor');
      micNode.port.postMessage({ muted: micMuted });
      micNode.port.onmessage = (ev) => sendMicPcmBuffer(ev.data);
      micSource.connect(micNode);
      const silentGain = micCtx.createGain();
      silentGain.gain.value = 0;
      micNode.connect(silentGain);
      silentGain.connect(micCtx.destination);
      return true;
    } catch (_) {
      // Fall back cleanly to ScriptProcessorNode below
    }
  }

  const ratio = micCtx.sampleRate / TARGET_RATE;
  let pos = 0;
  const out = new Int16Array(MIC_CHUNK_SAMPLES);
  let outIdx = 0;
  const sp = micCtx.createScriptProcessor(2048, 1, 1);
  sp.onaudioprocess = (ev) => {
    const input = ev.inputBuffer.getChannelData(0);
    while (pos < input.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = input[idx] || 0;
      const s1 = input[Math.min(idx + 1, input.length - 1)] || s0;
      const sample = micMuted ? 0 : (s0 + (s1 - s0) * frac);
      const c = Math.max(-1, Math.min(1, sample));
      out[outIdx++] = c < 0 ? c * 32768 : c * 32767;
      if (outIdx >= MIC_CHUNK_SAMPLES) {
        sendMicPcmBuffer(out.slice(0).buffer);
        outIdx = 0;
      }
      pos += ratio;
    }
    pos -= input.length;
  };
  micNode = sp;
  micSource.connect(sp);
  const silentGain = micCtx.createGain();
  silentGain.gain.value = 0;
  sp.connect(silentGain);
  silentGain.connect(micCtx.destination);
  return true;
}

function stopMicCapture() {
  if (micNode) {
    try { micNode.disconnect(); } catch (_) {}
    micNode = null;
  }
  if (micSource) {
    try { micSource.disconnect(); } catch (_) {}
    micSource = null;
  }
  if (micStream) {
    for (const t of micStream.getTracks()) { try { t.stop(); } catch (_) {} }
    micStream = null;
  }
  if (micCtx) {
    try { micCtx.close(); } catch (_) {}
    micCtx = null;
  }
  if (micWorkletUrl) {
    try { URL.revokeObjectURL(micWorkletUrl); } catch (_) {}
    micWorkletUrl = null;
  }
}

async function switchMicDevice(deviceId) {
  selectedMicId = deviceId || '';
  renderMicSelectors();
  if (voipState.active && micStream) {
    stopMicCapture();
    try { await startMicCapture(); } catch (err) { toast(err?.message || 'Could not switch microphone'); }
  }
}

async function switchSpeakerDevice(deviceId) {
  selectedSpeakerId = deviceId || '';
  renderCallMoreMenu();
  if (playCtx && typeof playCtx.setSinkId === 'function') {
    try {
      await playCtx.setSinkId(selectedSpeakerId);
    } catch (err) {
      toast(err?.message || 'Could not switch speaker');
    }
  }
}

async function refreshAudioDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const list = await navigator.mediaDevices.enumerateDevices();
    audioDevices = list.filter((d) => d.kind === 'audioinput');
    outputDevices = list.filter((d) => d.kind === 'audiooutput');
    renderMicSelectors();
  } catch (_) {}
}

function renderMicSelectors() {
  for (const id of ['voip-in-mic', 'voip-act-mic']) {
    const sel = $(id);
    if (!sel) continue;
    sel.textContent = '';
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = 'Default microphone';
    sel.appendChild(defOpt);
    audioDevices.forEach((d, i) => {
      if (!d.deviceId || d.deviceId === 'default') return;
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Microphone ${i + 1}`;
      sel.appendChild(opt);
    });
    sel.value = selectedMicId;
  }
  renderCallMoreMenu();
}

function renderCallMoreMenu() {
  const micList = $('voip-menu-mics');
  if (micList) {
    micList.textContent = '';
    const items = [
      { id: '', label: 'Default microphone' },
      ...audioDevices
        .filter((d) => d.deviceId && d.deviceId !== 'default')
        .map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` })),
    ];
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'voip-menu-item' + (selectedMicId === item.id ? ' selected' : '');
      btn.setAttribute('role', 'menuitemradio');
      btn.setAttribute('aria-checked', selectedMicId === item.id ? 'true' : 'false');
      const lbl = document.createElement('span');
      lbl.className = 'voip-menu-label';
      lbl.textContent = item.label;
      btn.appendChild(lbl);
      if (selectedMicId === item.id) {
        const chk = document.createElement('span');
        chk.className = 'voip-menu-check';
        chk.innerHTML = iconHtml('check');
        btn.appendChild(chk);
      }
      btn.addEventListener('click', () => {
        switchMicDevice(item.id);
        closeCallMoreMenu();
      });
      micList.appendChild(btn);
    }
  }

  const spkWrap = $('voip-menu-speakers-wrap');
  const spkList = $('voip-menu-speakers');
  const supportsSink = typeof (window.AudioContext || window.webkitAudioContext)?.prototype?.setSinkId === 'function';
  if (spkWrap && spkList) {
    const validOutputs = outputDevices.filter((d) => d.deviceId && d.deviceId !== 'default');
    spkWrap.hidden = !supportsSink || validOutputs.length === 0;
    if (!spkWrap.hidden) {
      spkList.textContent = '';
      const items = [
        { id: '', label: 'Default speaker' },
        ...validOutputs.map((d, i) => ({ id: d.deviceId, label: d.label || `Speaker ${i + 1}` })),
      ];
      for (const item of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'voip-menu-item' + (selectedSpeakerId === item.id ? ' selected' : '');
        btn.setAttribute('role', 'menuitemradio');
        btn.setAttribute('aria-checked', selectedSpeakerId === item.id ? 'true' : 'false');
        const lbl = document.createElement('span');
        lbl.className = 'voip-menu-label';
        lbl.textContent = item.label;
        btn.appendChild(lbl);
        if (selectedSpeakerId === item.id) {
          const chk = document.createElement('span');
          chk.className = 'voip-menu-check';
          chk.innerHTML = iconHtml('check');
          btn.appendChild(chk);
        }
        btn.addEventListener('click', () => {
          switchSpeakerDevice(item.id);
          closeCallMoreMenu();
        });
        spkList.appendChild(btn);
      }
    }
  }
}

function closeCallMoreMenu() {
  const menu = $('voip-more-menu');
  const btn = $('voip-act-more');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function toggleCallMoreMenu() {
  const menu = $('voip-more-menu');
  const btn = $('voip-act-more');
  if (!menu) return;
  const opening = menu.hidden;
  if (opening) {
    refreshAudioDevices().catch(() => {});
    renderCallMoreMenu();
  }
  menu.hidden = !opening;
  if (btn) btn.setAttribute('aria-expanded', opening ? 'true' : 'false');
}

/* ── WebCodecs H.264 Video Send & Receive ───────────────────────────────── */
let forceNextKey = false;
let camFacing = 'user';
let videoExpanded = false;
function forceCameraKeyframe() { forceNextKey = true; }

function syncReconnectBanner() {
  const el = $('voip-reconnecting');
  if (!el) return;
  el.hidden = !(voipState.active && !wsReady);
}

function isVideoStageVisible(act) {
  if (!act) return false;
  return Boolean(act.isVideo || act.videoEnabled || act.peerVideo === 'enabled' || act.peerVideo === 'running');
}

function setVideoExpanded(on) {
  videoExpanded = Boolean(on);
  closeCallMoreMenu();
  const dock = $('voip-active-dock');
  const btn = $('voip-act-expand');
  const collapseBtn = $('voip-act-collapse');
  const voiceStage = $('voip-voice-stage');
  const showVideo = isVideoStageVisible(voipState.active);
  if (dock) {
    dock.classList.toggle('expanded', videoExpanded);
    dock.classList.toggle('expanded-voice', videoExpanded && !showVideo);
    if (!videoExpanded) dock.classList.remove('controls-hidden');
  }
  if (voiceStage) {
    voiceStage.hidden = !(videoExpanded && !showVideo && voipState.active);
  }
  if (btn) {
    btn.innerHTML = iconHtml(videoExpanded ? 'minimize' : 'expand');
    btn.title = videoExpanded ? 'Exit full screen' : 'Expand to full screen';
    btn.setAttribute('aria-label', videoExpanded ? 'Exit full screen' : 'Expand to full screen');
    btn.setAttribute('aria-pressed', videoExpanded ? 'true' : 'false');
  }
  if (collapseBtn) {
    collapseBtn.hidden = !videoExpanded;
  }
}

function sendCameraAu(bytes) {
  if (!wsReady || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 512 * 1024) return;
  const frame = new Uint8Array(1 + bytes.byteLength);
  frame[0] = TAG.camera;
  frame.set(bytes, 1);
  try { ws.send(frame); } catch (_) {}
}

async function startCameraCapture(facingOverride = null) {
  if (facingOverride) camFacing = facingOverride;
  if (camStream) return true;
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('Camera requires HTTPS');
    return false;
  }
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: camFacing },
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 15, max: 20 },
      },
      audio: false,
    });
  } catch (_) {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 20 } },
      audio: false,
    });
  }
  const localVid = $('voip-local-video');
  if (localVid) {
    localVid.srcObject = camStream;
    localVid.classList.toggle('is-back-cam', camFacing === 'environment');
    localVid.hidden = false;
    localVid.play().catch(() => {});
  }

  if (typeof window.VideoEncoder !== 'function' || typeof window.MediaStreamTrackProcessor !== 'function') {
    toast('Camera preview active (browser lacks WebCodecs H.264 encoder for outbound video)');
    return true;
  }

  const track = camStream.getVideoTracks()[0];
  const settings = track.getSettings();
  const width = (settings.width || 640) & ~1;
  const height = (settings.height || 480) & ~1;
  wsSendJson({ type: 'video_format', width, height });

  videoEncoder = new VideoEncoder({
    output: (chunk) => {
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      sendCameraAu(buf);
    },
    error: () => {},
  });
  videoEncoder.configure({
    codec: 'avc1.42001f',
    width,
    height,
    bitrate: 600_000,
    framerate: 15,
    avc: { format: 'annexb' },
    latencyMode: 'realtime',
  });

  const processor = new MediaStreamTrackProcessor({ track });
  camReader = processor.readable.getReader();
  camLoopActive = true;
  let frameIdx = 0;
  (async () => {
    while (camLoopActive) {
      const { value: frame, done } = await camReader.read().catch(() => ({ done: true }));
      if (done || !frame) break;
      try {
        if (videoEncoder && videoEncoder.state === 'configured' && videoEncoder.encodeQueueSize < 4) {
          const keyFrame = forceNextKey || frameIdx % 30 === 0;
          forceNextKey = false;
          videoEncoder.encode(frame, { keyFrame });
          frameIdx++;
        }
      } catch (_) {}
      frame.close();
    }
  })();
  return true;
}

function stopCameraCapture() {
  camLoopActive = false;
  if (camReader) {
    try { camReader.cancel(); } catch (_) {}
    camReader = null;
  }
  if (videoEncoder) {
    try { videoEncoder.close(); } catch (_) {}
    videoEncoder = null;
  }
  if (camStream) {
    for (const t of camStream.getTracks()) { try { t.stop(); } catch (_) {} }
    camStream = null;
  }
  const localVid = $('voip-local-video');
  if (localVid) {
    localVid.srcObject = null;
    localVid.hidden = true;
  }
}

function isAnnexBKeyframe(bytes) {
  for (let i = 0; i + 4 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0) {
      let nalOff = -1;
      if (bytes[i + 2] === 1) nalOff = i + 3;
      else if (bytes[i + 2] === 0 && bytes[i + 3] === 1) nalOff = i + 4;
      if (nalOff >= 0 && nalOff < bytes.length) {
        const t = bytes[nalOff] & 0x1f;
        if (t === 5 || t === 7) return true;
      }
    }
  }
  return false;
}

function decodeRemoteVideo(bytes) {
  if (typeof window.VideoDecoder !== 'function' || typeof window.EncodedVideoChunk !== 'function') return;
  const canvas = $('voip-remote-canvas');
  if (!canvas) return;
  const isKey = isAnnexBKeyframe(bytes);
  if (!videoDecoder) {
    videoDecoderNeedsKey = true;
    videoDecoder = new VideoDecoder({
      output: (frame) => {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
        canvas.hidden = false;
        const placeholder = $('voip-video-placeholder');
        if (placeholder) placeholder.hidden = true;
        frame.close();
      },
      error: () => {
        videoDecoderNeedsKey = true;
        wsSendJson({ type: 'keyframe' });
      },
    });
    videoDecoder.configure({ codec: 'avc1.42001f', optimizeForLatency: true });
  }
  if (videoDecoderNeedsKey) {
    if (!isKey) {
      wsSendJson({ type: 'keyframe' });
      return;
    }
    videoDecoderNeedsKey = false;
  }
  try {
    videoDecoder.decode(new EncodedVideoChunk({
      type: isKey ? 'key' : 'delta',
      timestamp: Math.round(performance.now() * 1000),
      data: bytes,
    }));
  } catch (_) {
    videoDecoderNeedsKey = true;
    wsSendJson({ type: 'keyframe' });
  }
}

function stopVideoDecoder() {
  if (videoDecoder) {
    try { videoDecoder.close(); } catch (_) {}
    videoDecoder = null;
  }
  videoDecoderNeedsKey = true;
  const canvas = $('voip-remote-canvas');
  if (canvas) canvas.hidden = true;
  const placeholder = $('voip-video-placeholder');
  if (placeholder) placeholder.hidden = false;
}

/* ── Gentle WhatsApp-style Ringtone Synthesizer ─────────────────────────── */
function startRingtone(callId) {
  if (ringingCallId === callId) return;
  stopRingtone();
  ringingCallId = callId;
  const burst = () => {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!ringCtx) ringCtx = new AC();
      if (ringCtx.state === 'suspended') ringCtx.resume().catch(() => {});
      const now = ringCtx.currentTime;
      for (const freq of [440, 480]) {
        const osc = ringCtx.createOscillator();
        const gain = ringCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.055, now + 0.04);
        gain.gain.setValueAtTime(0.055, now + 0.65);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.72);
        osc.connect(gain);
        gain.connect(ringCtx.destination);
        osc.start(now);
        osc.stop(now + 0.74);
      }
    } catch (_) {}
  };
  burst();
  ringTimer = setInterval(burst, 2600);
}

function stopRingtone() {
  ringingCallId = null;
  if (ringTimer) {
    clearInterval(ringTimer);
    ringTimer = null;
  }
  if (ringCtx) {
    try { ringCtx.close(); } catch (_) {}
    ringCtx = null;
  }
}

/* ── Outgoing WhatsApp-style Ringback & Call-End Tones ──────────────────── */
function startRingback(callId) {
  if (ringbackCallId === callId) return;
  stopRingback();
  ringbackCallId = callId;
  const pulse = () => {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!ringbackCtx) ringbackCtx = new AC();
      if (ringbackCtx.state === 'suspended') ringbackCtx.resume().catch(() => {});
      const now = ringbackCtx.currentTime;
      const osc = ringbackCtx.createOscillator();
      const gain = ringbackCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 425;
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.042, now + 0.05);
      gain.gain.setValueAtTime(0.042, now + 0.92);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.04);
      osc.connect(gain);
      gain.connect(ringbackCtx.destination);
      osc.start(now);
      osc.stop(now + 1.08);
    } catch (_) {}
  };
  pulse();
  ringbackTimer = setInterval(pulse, 3600);
}

function stopRingback() {
  ringbackCallId = null;
  if (ringbackTimer) {
    clearInterval(ringbackTimer);
    ringbackTimer = null;
  }
  if (ringbackCtx) {
    try { ringbackCtx.close(); } catch (_) {}
    ringbackCtx = null;
  }
}

function playEndTone() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    const notes = [
      { freq: 440, start: 0, dur: 0.12 },
      { freq: 330, start: 0.13, dur: 0.18 },
    ];
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = n.freq;
      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(0.04, now + n.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
    setTimeout(() => { try { ctx.close(); } catch (_) {} }, 500);
  } catch (_) {}
}

/* ── Official WhatsApp Web Ended-Call Status Pill ───────────────────────── */
export function formatCallEndedCopy(info = {}) {
  const reason = String(info?.reason || 'ended').toLowerCase();
  const dur = Math.max(0, Math.round(Number(info?.durationSecs) || 0));
  const peer = String(info?.name || '').trim();
  const wasActive = Boolean(info?.wasActive) || dur > 0;

  if (wasActive || reason === 'ended') {
    return {
      title: 'Call ended',
      sub: dur > 0 ? formatCallClock(dur * 1000) : peer,
      autoHideMs: 4500,
    };
  }
  switch (reason) {
    case 'no_answer':
      return { title: 'No answer', sub: peer, autoHideMs: 6500 };
    case 'rejected':
    case 'declined':
      return { title: 'Declined', sub: peer, autoHideMs: 6000 };
    case 'busy':
      return { title: 'Busy', sub: peer, autoHideMs: 6000 };
    case 'answered_elsewhere':
      return { title: 'Answered on another device', sub: peer, autoHideMs: 5000 };
    case 'disconnected':
      return { title: 'Call disconnected', sub: peer, autoHideMs: 5500 };
    case 'missed':
      return { title: 'Missed call', sub: peer, autoHideMs: 5500 };
    case 'cancelled':
    case 'canceled':
    case 'hangup':
      return { title: 'Call ended', sub: peer, autoHideMs: 2800 };
    default:
      return { title: 'Call ended', sub: peer, autoHideMs: 4000 };
  }
}

export function dismissEndedCard() {
  clearTimeout(endedCardTimer);
  endedCardTimer = null;
  const card = $('voip-ended-card');
  if (card) card.hidden = true;
}

function showEndedCard(info) {
  if (!info) return;
  if (info.callId) lastEndedCallId = info.callId;
  stopRingback();
  playEndTone();
  const card = $('voip-ended-card');
  if (!card) return;
  const copy = formatCallEndedCopy(info);
  const titleEl = $('voip-ended-title');
  const subEl = $('voip-ended-sub');
  if (titleEl) titleEl.textContent = copy.title;
  if (subEl) {
    subEl.textContent = copy.sub || '';
    subEl.hidden = !copy.sub;
  }
  card.hidden = false;
  clearTimeout(endedCardTimer);
  endedCardTimer = setTimeout(() => {
    dismissEndedCard();
  }, copy.autoHideMs || 5000);
}

/* ── State Reconciliation & UI Rendering ────────────────────────────────── */
function formatCallClock(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function statusLabelForActive(act) {
  if (!act) return '';
  if (act.status === 'active' && act.activeSinceMs) {
    return formatCallClock(Date.now() - act.activeSinceMs);
  }
  switch (act.status) {
    case 'offering':
    case 'calling': return 'Calling…';
    case 'ringing': return 'Ringing…';
    case 'connecting':
    case 'preaccept':
    case 'accepting': return 'Connecting…';
    case 'reconnecting': return 'Reconnecting…';
    default: return 'Connecting…';
  }
}

function renderIncomingPopup() {
  const popup = $('voip-incoming-popup');
  if (!popup) return;
  const ring = voipState.ringing && voipState.ringing[0];
  if (!ring || voipState.active) {
    popup.hidden = true;
    stopRingtone();
    return;
  }

  dismissEndedCard();
  popup.hidden = false;
  popup.dataset.callId = ring.id;

  const avSlot = $('voip-in-avatar');
  if (avSlot && avSlot.dataset.jid !== ring.peerJid) {
    avSlot.textContent = '';
    avSlot.dataset.jid = ring.peerJid;
    avSlot.appendChild(createAvatar(ring.peerJid, ring.name));
  }
  const nameEl = $('voip-in-name');
  if (nameEl) nameEl.textContent = ring.name || ring.peerJid.split('@')[0];

  const kindEl = $('voip-in-kind');
  if (kindEl) {
    const label = ring.isGroup
      ? (ring.isVideo ? 'Group video call' : 'Group voice call')
      : (ring.isVideo ? 'Video call' : 'Voice call');
    kindEl.innerHTML = `<span class="voip-in-kind-ico">${iconHtml(ring.isVideo ? 'callVideo' : 'calls')}</span><span>${label}</span>`;
  }

  const acceptVideoBtn = $('voip-in-accept-video');
  if (acceptVideoBtn) acceptVideoBtn.hidden = !ring.isVideo;

  refreshAudioDevices().catch(() => {});
  startRingtone(ring.id);
}

function renderActiveDock() {
  const dock = $('voip-active-dock');
  if (!dock) return;
  const act = voipState.active;
  if (!act) {
    dock.hidden = true;
    dock.classList.remove('has-video', 'expanded', 'expanded-voice', 'controls-hidden', 'is-ringing', 'is-live');
    videoExpanded = false;
    closeCallMoreMenu();
    const voiceStage = $('voip-voice-stage');
    if (voiceStage) voiceStage.hidden = true;
    const collapseBtn = $('voip-act-collapse');
    if (collapseBtn) collapseBtn.hidden = true;
    const expandBtn = $('voip-act-expand');
    if (expandBtn) {
      expandBtn.innerHTML = iconHtml('expand');
      expandBtn.title = 'Expand to full screen';
      expandBtn.setAttribute('aria-label', 'Expand to full screen');
      expandBtn.setAttribute('aria-pressed', 'false');
    }
    syncReconnectBanner();
    clearInterval(activeTimer);
    activeTimer = null;
    stopRingback();
    stopMicCapture();
    stopCameraCapture();
    stopVideoDecoder();
    stopPlayback();
    return;
  }

  dismissEndedCard();
  dock.hidden = false;
  syncReconnectBanner();
  const showVideoStage = isVideoStageVisible(act);
  const isRingingPhase = act.status === 'offering' || act.status === 'calling' || act.status === 'ringing';
  const isLivePhase = act.status === 'active';

  dock.classList.toggle('has-video', showVideoStage);
  dock.classList.toggle('expanded-voice', videoExpanded && !showVideoStage);
  dock.classList.toggle('is-ringing', isRingingPhase);
  dock.classList.toggle('is-live', isLivePhase);

  const videoStage = $('voip-video-stage');
  if (videoStage) videoStage.hidden = !showVideoStage;
  const voiceStage = $('voip-voice-stage');
  if (voiceStage) voiceStage.hidden = !(videoExpanded && !showVideoStage);

  const displayName = act.name || act.peerJid.split('@')[0];
  const statusText = statusLabelForActive(act);

  const avSlot = $('voip-act-avatar');
  if (avSlot && avSlot.dataset.jid !== act.peerJid) {
    avSlot.textContent = '';
    avSlot.dataset.jid = act.peerJid;
    avSlot.appendChild(createAvatar(act.peerJid, displayName));
  }
  const voiceAvSlot = $('voip-voice-avatar');
  if (voiceAvSlot && voiceAvSlot.dataset.jid !== act.peerJid) {
    voiceAvSlot.textContent = '';
    voiceAvSlot.dataset.jid = act.peerJid;
    voiceAvSlot.appendChild(createAvatar(act.peerJid, displayName));
  }

  const nameEl = $('voip-act-name');
  if (nameEl) nameEl.textContent = displayName;
  const voiceNameEl = $('voip-voice-name');
  if (voiceNameEl) voiceNameEl.textContent = displayName;

  const statusEl = $('voip-act-status');
  if (statusEl) {
    statusEl.textContent = statusText;
    statusEl.classList.toggle('is-live', isLivePhase);
    statusEl.classList.toggle('is-ringing', act.status === 'ringing');
  }
  const voiceStatusEl = $('voip-voice-status');
  if (voiceStatusEl) {
    voiceStatusEl.textContent = statusText;
    voiceStatusEl.classList.toggle('is-live', isLivePhase);
  }

  // Play gentle outgoing ringback ONLY when remote peer is genuinely ringing!
  if (act.direction === 'outgoing' && act.status === 'ringing') {
    startRingback(act.id);
  } else {
    stopRingback();
  }

  const muteBtn = $('voip-act-mute');
  if (muteBtn) {
    const muted = Boolean(act.muted);
    muteBtn.classList.toggle('is-active', muted);
    muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    muteBtn.title = muted ? 'Unmute microphone' : 'Mute microphone';
    muteBtn.setAttribute('aria-label', muted ? 'Unmute microphone' : 'Mute microphone');
    muteBtn.innerHTML = iconHtml(muted ? 'micOff' : 'mic');
  }
  const camBtn = $('voip-act-cam');
  if (camBtn) {
    const camOn = Boolean(act.videoEnabled);
    camBtn.classList.toggle('is-cam-on', camOn);
    camBtn.classList.toggle('is-off-pill', !camOn);
    camBtn.setAttribute('aria-pressed', camOn ? 'true' : 'false');
    camBtn.title = camOn ? 'Turn camera off' : 'Turn camera on';
    camBtn.setAttribute('aria-label', camOn ? 'Turn camera off' : 'Turn camera on');
    camBtn.innerHTML = iconHtml(camOn ? 'callVideo' : 'callVideoOff');
  }
  const flipBtn = $('voip-act-flip');
  if (flipBtn) {
    flipBtn.hidden = !act.videoEnabled;
  }
  const expandBtn = $('voip-act-expand');
  if (expandBtn) {
    expandBtn.innerHTML = iconHtml(videoExpanded ? 'minimize' : 'expand');
    expandBtn.title = videoExpanded ? 'Exit full screen' : 'Expand to full screen';
    expandBtn.setAttribute('aria-label', videoExpanded ? 'Exit full screen' : 'Expand to full screen');
    expandBtn.setAttribute('aria-pressed', videoExpanded ? 'true' : 'false');
  }
  const collapseBtn = $('voip-act-collapse');
  if (collapseBtn) collapseBtn.hidden = !videoExpanded;

  clearInterval(activeTimer);
  activeTimer = setInterval(() => {
    if (!voipState.active) return;
    const text = statusLabelForActive(voipState.active);
    const el = $('voip-act-status');
    if (el) el.textContent = text;
    const vel = $('voip-voice-status');
    if (vel) vel.textContent = text;
  }, 500);
}

function showVideoUpgradePrompt() {
  const banner = $('voip-video-upgrade');
  if (banner) banner.hidden = false;
}

export function applyVoipState(next) {
  if (!next || typeof next !== 'object') return;
  const prevActive = voipState.active ? { ...voipState.active } : null;
  const prevActiveId = prevActive?.id || null;
  const prevActiveStatus = prevActive?.status || null;
  voipState = {
    available: Boolean(next.available),
    reason: next.reason || null,
    hasServerRelay: Boolean(next.hasServerRelay),
    ringing: Array.isArray(next.ringing) ? next.ringing : [],
    active: next.active || null,
  };
  const nowActiveId = voipState.active?.id || null;
  const nowActiveStatus = voipState.active?.status || null;

  renderIncomingPopup();
  renderActiveDock();
  syncChatHeaderCallButtons();

  // Fallback: if an active call ended via REST or disconnect without a preceding WS `call_ended`,
  // still display the official WhatsApp-style ended-call pill.
  if (prevActiveId && !nowActiveId && lastEndedCallId !== prevActiveId) {
    const wasActive = Boolean(prevActive.activeSinceMs || prevActiveStatus === 'active');
    const durationSecs = prevActive.activeSinceMs
      ? Math.max(1, Math.round((Date.now() - prevActive.activeSinceMs) / 1000))
      : 0;
    showEndedCard({
      callId: prevActiveId,
      name: prevActive.name,
      direction: prevActive.direction,
      wasActive,
      durationSecs,
      reason: wasActive ? 'ended' : (prevActive.direction === 'outgoing' ? 'no_answer' : 'missed'),
    });
  }

  // Refresh Chats, Calls & open chat bubbles when a call becomes active ("In call") or finishes (real duration).
  if ((prevActiveId && !nowActiveId) || (nowActiveId && prevActiveStatus !== nowActiveStatus && nowActiveStatus === 'active')) {
    if (prevActiveId && !nowActiveId) {
      const banner = $('voip-video-upgrade');
      if (banner) banner.hidden = true;
    }
    callbacks.onRefreshCalls();
    callbacks.onRefreshChats();
    callbacks.onRefreshMessages();
  }
}

export function syncChatHeaderCallButtons() {
  const voiceBtn = $('head-call-voice');
  const videoBtn = $('head-call-video');
  const canCall = Boolean(
    state.currentJid &&
    !state.currentIsChannel &&
    !state.currentIsGroup &&
    !state.currentBlocked &&
    !voipState.active
  );
  if (voiceBtn) {
    voiceBtn.hidden = !state.currentJid || !!state.currentIsChannel || !!state.currentIsGroup;
    voiceBtn.disabled = !canCall;
  }
  if (videoBtn) {
    videoBtn.hidden = !state.currentJid || !!state.currentIsChannel || !!state.currentIsGroup;
    videoBtn.disabled = !canCall;
  }
}

/* ── User Actions (Accept, Decline, Place, Hangup, Mute, Video) ─────────── */
export async function acceptIncomingCall({ video = false } = {}) {
  const ring = voipState.ringing && voipState.ringing[0];
  if (!ring) return;
  stopRingtone();
  ensurePlaybackCtx();
  try {
    await startMicCapture();
  } catch (err) {
    toast(`Microphone access needed to answer: ${err?.message || err}`);
    return;
  }
  if (video) {
    try { await startCameraCapture(); } catch (err) { toast(`Camera unavailable: ${err?.message || err}`); }
  }
  try {
    const res = wsReady
      ? await wsCommand('accept', { callId: ring.id, video })
      : await postJson('/api/call/accept', { callId: ring.id, video });
    applyVoipState(res);
  } catch (err) {
    stopMicCapture();
    stopCameraCapture();
    toast(err?.message || 'Could not accept call');
  }
}

export async function declineIncomingCall() {
  const ring = voipState.ringing && voipState.ringing[0];
  if (!ring) return;
  stopRingtone();
  try {
    const res = wsReady
      ? await wsCommand('reject', { callId: ring.id })
      : await postJson('/api/call/reject', { callId: ring.id });
    applyVoipState(res);
  } catch (err) {
    toast(err?.message || 'Could not decline call');
  }
}

export async function placeCall(jid, { video = false } = {}) {
  if (!jid) return;
  if (voipState.active) {
    toast('Already in an active call');
    return;
  }
  if (!voipState.available) {
    toast(voipState.reason || 'Voice calling engine is still initializing…');
    return;
  }
  dismissEndedCard();
  ensurePlaybackCtx();
  try {
    await startMicCapture();
  } catch (err) {
    toast(`Microphone access needed to call: ${err?.message || err}`);
    return;
  }
  if (video) {
    try { await startCameraCapture(); } catch (err) { toast(`Camera unavailable: ${err?.message || err}`); }
  }
  try {
    const res = wsReady
      ? await wsCommand('place', { jid, video })
      : await postJson('/api/call/place', { jid, video });
    applyVoipState(res);
  } catch (err) {
    stopMicCapture();
    stopCameraCapture();
    toast(err?.message || 'Could not start call');
  }
}

export async function hangupActiveCall() {
  const act = voipState.active;
  if (!act) return;
  try {
    const res = wsReady
      ? await wsCommand('hangup', { callId: act.id })
      : await postJson('/api/call/hangup', { callId: act.id });
    applyVoipState(res);
  } catch (err) {
    toast(err?.message || 'Could not end call');
  }
}

async function toggleMute() {
  const act = voipState.active;
  if (!act) return;
  const nextMuted = !act.muted;
  micMuted = nextMuted;
  if (micNode?.port) micNode.port.postMessage({ muted: micMuted });
  try {
    const res = wsReady
      ? await wsCommand('mute', { callId: act.id, muted: nextMuted })
      : await postJson('/api/call/mute', { callId: act.id, muted: nextMuted });
    applyVoipState(res);
  } catch (err) {
    toast(err?.message || 'Could not toggle mute');
  }
}

async function toggleCamera() {
  const act = voipState.active;
  if (!act) return;
  try {
    if (act.videoEnabled) {
      stopCameraCapture();
      const res = await wsCommand('stop_video', { callId: act.id });
      applyVoipState(res);
    } else {
      await startCameraCapture();
      const res = await wsCommand('start_video', { callId: act.id });
      applyVoipState(res);
    }
  } catch (err) {
    toast(err?.message || 'Could not toggle camera');
  }
}

async function flipCamera() {
  const act = voipState.active;
  if (!act || !act.videoEnabled) return;
  const nextFacing = camFacing === 'user' ? 'environment' : 'user';
  stopCameraCapture();
  try {
    await startCameraCapture(nextFacing);
    forceCameraKeyframe();
    toast(nextFacing === 'environment' ? 'Switched to back camera' : 'Switched to front camera');
  } catch (err) {
    // Fallback back to previous camera if device has only one camera
    camFacing = nextFacing === 'user' ? 'environment' : 'user';
    try { await startCameraCapture(camFacing); } catch (_) {}
    toast('Could not switch camera on this device');
  }
}

async function acceptVideoUpgrade() {
  const act = voipState.active;
  const banner = $('voip-video-upgrade');
  if (banner) banner.hidden = true;
  if (!act) return;
  try {
    await startCameraCapture();
    const res = await wsCommand('accept_video', { callId: act.id });
    applyVoipState(res);
  } catch (err) {
    toast(err?.message || 'Could not enable video');
  }
}

/* ── Initialization ─────────────────────────────────────────────────────── */
export function initVoip(opts = {}) {
  callbacks = { ...callbacks, ...opts };

  // Chat header Voice / Video call buttons
  $('head-call-voice')?.addEventListener('click', () => {
    if (state.currentJid) placeCall(state.currentJid, { video: false });
  });
  $('head-call-video')?.addEventListener('click', () => {
    if (state.currentJid) placeCall(state.currentJid, { video: true });
  });

  // Incoming call popup buttons (official WhatsApp Web style)
  $('voip-in-decline')?.addEventListener('click', () => declineIncomingCall());
  $('voip-in-accept')?.addEventListener('click', () => acceptIncomingCall({ video: false }));
  $('voip-in-accept-video')?.addEventListener('click', () => acceptIncomingCall({ video: true }));
  $('voip-in-mic')?.addEventListener('change', (ev) => switchMicDevice(ev.target.value));

  // Active call dock controls
  $('voip-act-mute')?.addEventListener('click', () => toggleMute());
  $('voip-act-cam')?.addEventListener('click', () => toggleCamera());
  $('voip-act-flip')?.addEventListener('click', () => flipCamera());
  $('voip-act-expand')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setVideoExpanded(!videoExpanded);
  });
  $('voip-act-collapse')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setVideoExpanded(false);
  });
  $('voip-act-more')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleCallMoreMenu();
  });
  $('voip-menu-open-chat')?.addEventListener('click', () => {
    closeCallMoreMenu();
    const act = voipState.active;
    if (act?.peerJid) {
      if (videoExpanded) setVideoExpanded(false);
      callbacks.onOpenChat(act.peerJid, act.name, !!act.isGroup);
    }
  });
  $('voip-ended-close')?.addEventListener('click', () => dismissEndedCard());
  document.addEventListener('click', (ev) => {
    const menu = $('voip-more-menu');
    if (!menu || menu.hidden) return;
    const moreBtn = $('voip-act-more');
    if (!menu.contains(ev.target) && (!moreBtn || !moreBtn.contains(ev.target))) {
      closeCallMoreMenu();
    }
  });
  $('voip-video-stage')?.addEventListener('click', () => {
    if (!videoExpanded) return;
    $('voip-active-dock')?.classList.toggle('controls-hidden');
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const menu = $('voip-more-menu');
    if (menu && !menu.hidden) {
      closeCallMoreMenu();
      return;
    }
    if (videoExpanded) setVideoExpanded(false);
  });
  $('voip-act-hangup')?.addEventListener('click', () => hangupActiveCall());
  $('voip-act-mic')?.addEventListener('change', (ev) => switchMicDevice(ev.target.value));
  $('voip-act-peer')?.addEventListener('click', () => {
    const act = voipState.active;
    if (act?.peerJid) {
      if (videoExpanded) setVideoExpanded(false);
      callbacks.onOpenChat(act.peerJid, act.name, !!act.isGroup);
    }
  });

  // Video upgrade request banner
  $('voip-upgrade-accept')?.addEventListener('click', () => acceptVideoUpgrade());
  $('voip-upgrade-dismiss')?.addEventListener('click', () => {
    const banner = $('voip-video-upgrade');
    if (banner) banner.hidden = true;
  });

  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    refreshAudioDevices().catch(() => {});
  });

  connectWs();
}
