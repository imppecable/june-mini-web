// June Meta AI Workspace Controller
// Powered by native WhatsApp Web Canonical Auth, isolated META_AI_THREAD (WASS),
// live streaming via SSE, image vision, generated images & clickable web sources.

import { api, postJson } from './api.js';
import { $, el, fmtTime, toast } from './dom.js';
import { iconHtml } from './icons.js';
import { state, isTouchDevice, getEnterIsSend } from './state.js';

const MAIN_META_AI_JID = '867051314767696@bot';

let callbacks = {
  onOpenImage: null,
  onClose: null,
};

let threads = [];
let activeThreadJid = 'auto'; // 'auto' prefers an isolated Canonical thread, or an explicit thread JID
let activeMessages = [];
let thinkHard = false;
let pendingImage = null; // { base64, mime, dataUrl, name }
let busyReqId = null;
let streamingBubble = null;
let streamingTextEl = null;
let threadsSyncedOnce = false;
let lastCanonicalError = '';

function fmtAiTime(ts) {
  const n = Number(ts);
  if (!n || Number.isNaN(n)) return fmtTime(Date.now());
  return fmtTime(n < 1e12 ? n * 1000 : n);
}

function formatAiContent(container, rawText) {
  container.textContent = '';
  const text = String(rawText || '');
  if (!text) return;

  // Split out fenced code blocks first (```lang\n...\n```)
  const fenceRe = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g;
  let lastIdx = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      appendRichParagraphs(container, text.slice(lastIdx, match.index));
    }
    const lang = (match[1] || '').trim();
    const codeBody = match[2].replace(/\n$/, '');
    const wrap = el('div', 'mai-code-wrap');
    const head = el('div', 'mai-code-head');
    head.appendChild(el('span', 'mai-code-lang', lang || 'code'));
    const cpBtn = el('button', 'mai-code-copy', 'Copy');
    cpBtn.type = 'button';
    cpBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(codeBody);
        cpBtn.textContent = 'Copied';
        setTimeout(() => { cpBtn.textContent = 'Copy'; }, 1400);
      } catch (_) {
        toast('Could not copy');
      }
    });
    head.appendChild(cpBtn);
    const pre = el('pre', 'mai-code-pre');
    const code = el('code', '', codeBody);
    pre.appendChild(code);
    wrap.append(head, pre);
    container.appendChild(wrap);
    lastIdx = fenceRe.lastIndex;
  }
  if (lastIdx < text.length) {
    appendRichParagraphs(container, text.slice(lastIdx));
  }
}

function appendInlineFormatted(parent, line) {
  // Handle inline `code`, **bold** / *bold*, _italic_, and https:// links safely via DOM nodes
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|_[^_\n]+_|https?:\/\/[^\s<>"')]+)/g;
  let idx = 0;
  let m;
  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > idx) {
      parent.appendChild(document.createTextNode(line.slice(idx, m.index)));
    }
    const tok = m[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parent.appendChild(el('code', 'mai-inline-code', tok.slice(1, -1)));
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parent.appendChild(el('strong', '', tok.slice(2, -2)));
    } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
      parent.appendChild(el('strong', '', tok.slice(1, -1)));
    } else if (tok.startsWith('_') && tok.endsWith('_') && tok.length > 2) {
      parent.appendChild(el('em', '', tok.slice(1, -1)));
    } else if (/^https?:\/\//i.test(tok)) {
      const a = document.createElement('a');
      a.href = tok;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.className = 'mai-link';
      a.textContent = tok;
      parent.appendChild(a);
    } else {
      parent.appendChild(document.createTextNode(tok));
    }
    idx = tokenRe.lastIndex;
  }
  if (idx < line.length) {
    parent.appendChild(document.createTextNode(line.slice(idx)));
  }
}

function appendRichParagraphs(container, segment) {
  const lines = segment.replace(/^\n+|\n+$/g, '').split('\n');
  let listEl = null;
  const flushList = () => { listEl = null; };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushList();
      continue;
    }
    const bulletMatch = trimmed.match(/^(?:[-*•]|\d+\.)\s+(.*)$/);
    if (bulletMatch) {
      if (!listEl) {
        listEl = el('ul', 'mai-list');
        container.appendChild(listEl);
      }
      const li = el('li');
      appendInlineFormatted(li, bulletMatch[1]);
      listEl.appendChild(li);
      continue;
    }
    flushList();
    const hMatch = trimmed.match(/^#{1,3}\s+(.*)$/);
    if (hMatch) {
      const h = el('div', 'mai-heading');
      appendInlineFormatted(h, hMatch[1]);
      container.appendChild(h);
      continue;
    }
    const p = el('p', 'mai-para');
    appendInlineFormatted(p, rawLine);
    container.appendChild(p);
  }
}

function scrollMessagesBottom() {
  const wrap = document.querySelector('.mai-messages-wrap');
  if (wrap) wrap.scrollTop = wrap.scrollHeight;
}

function syncHeader() {
  const titleEl = $('mai-thread-title');
  const badgeEl = $('mai-mode-badge');
  const subEl = $('mai-head-sub');
  const cur = threads.find((t) => t.jid === activeThreadJid);
  if (cur) {
    if (titleEl) titleEl.textContent = cur.isMain ? 'June Meta AI' : (cur.name || 'June Meta AI');
    if (badgeEl) {
      badgeEl.textContent = cur.isMain ? 'Main' : 'Canonical';
      badgeEl.classList.toggle('is-main', !!cur.isMain);
    }
    if (subEl) {
      subEl.textContent = cur.isMain
        ? 'Main WhatsApp Meta AI · No API keys'
        : 'Isolated Canonical Thread · Private from main chat';
    }
  } else {
    if (titleEl) titleEl.textContent = 'June Meta AI';
    if (badgeEl) {
      badgeEl.textContent = 'Canonical';
      badgeEl.classList.remove('is-main');
    }
    if (subEl) subEl.textContent = 'Native WhatsApp Meta AI · Auto Canonical Thread';
  }
}

function renderThreadsDrawer() {
  const listEl = $('mai-threads-list');
  if (!listEl) return;
  listEl.textContent = '';

  if (lastCanonicalError) {
    const note = el('div', 'mai-canon-note');
    note.textContent = `Canonical Auth note: ${lastCanonicalError}`;
    listEl.appendChild(note);
  }

  for (const t of threads) {
    const isSelected = t.jid === activeThreadJid || (activeThreadJid === 'auto' && !t.isMain && t === threads.find((x) => !x.isMain));
    const row = el('div', `mai-thread-row${isSelected ? ' active' : ''}`);
    row.setAttribute('role', 'button');
    row.tabIndex = 0;

    const ico = el('span', 'mai-thread-ico', t.isMain ? '✦' : (t.emoji || '✨'));
    const info = el('div', 'mai-thread-info');
    const nameRow = el('div', 'mai-thread-name-row');
    nameRow.appendChild(el('span', 'mai-thread-name', t.isMain ? 'Main Meta AI' : (t.name || 'June Meta AI')));
    nameRow.appendChild(el('span', `mai-thread-tag${t.isMain ? ' main' : ''}`, t.isMain ? 'Main' : 'Canonical'));
    info.appendChild(nameRow);
    if (t.preview) {
      info.appendChild(el('div', 'mai-thread-prev', t.preview));
    } else {
      info.appendChild(el('div', 'mai-thread-prev', t.messageCount ? `${t.messageCount} messages` : 'New conversation'));
    }

    row.append(ico, info);

    if (!t.isMain) {
      const delBtn = el('button', 'icon-btn sm mai-thread-del');
      delBtn.type = 'button';
      delBtn.title = 'Delete Canonical thread';
      delBtn.setAttribute('aria-label', `Delete ${t.name || 'thread'}`);
      delBtn.innerHTML = iconHtml('trash');
      delBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        delBtn.disabled = true;
        try {
          const r = await fetch(`/api/meta-ai/threads/${encodeURIComponent(t.jid)}`, { method: 'DELETE' });
          const d = await r.json().catch(() => ({}));
          if (!r.ok || !d.ok) throw new Error(d.error || 'Could not delete thread');
          threads = d.threads || threads.filter((x) => x.jid !== t.jid);
          if (activeThreadJid === t.jid) {
            activeThreadJid = threads.find((x) => !x.isMain)?.jid || MAIN_META_AI_JID;
            await loadMessages(activeThreadJid);
          }
          syncHeader();
          renderThreadsDrawer();
          toast('Thread deleted');
        } catch (err) {
          toast(err.message || 'Delete failed');
          delBtn.disabled = false;
        }
      });
      row.appendChild(delBtn);
    }

    const select = async () => {
      activeThreadJid = t.jid;
      syncHeader();
      renderThreadsDrawer();
      const drawer = $('mai-threads-drawer');
      if (drawer) drawer.hidden = true;
      await loadMessages(t.jid);
    };
    row.addEventListener('click', select);
    row.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(); }
    });
    listEl.appendChild(row);
  }
}

function createMessageBubble(msg) {
  const isUser = msg.role === 'user';
  const row = el('div', `mai-msg-row ${isUser ? 'out' : 'in'}`);
  if (msg.id) row.dataset.msgId = msg.id;

  if (!isUser) {
    const badge = el('div', 'mai-msg-av');
    badge.innerHTML = iconHtml('metaAiRing');
    row.appendChild(badge);
  }

  const bubble = el('div', `mai-bubble ${isUser ? 'out' : 'in'}`);

  if (msg.imageUrl) {
    const imgWrap = el('button', 'mai-img-wrap');
    imgWrap.type = 'button';
    const img = document.createElement('img');
    img.src = msg.imageUrl;
    img.alt = isUser ? 'Attached image' : 'Generated by June Meta AI';
    img.loading = 'lazy';
    imgWrap.appendChild(img);
    imgWrap.addEventListener('click', () => {
      if (typeof callbacks.onOpenImage === 'function') {
        callbacks.onOpenImage(msg.imageUrl, isUser ? 'Attached image' : 'June Meta AI Image');
      } else {
        window.open(msg.imageUrl, '_blank', 'noopener');
      }
    });
    bubble.appendChild(imgWrap);
  }

  const body = el('div', 'mai-bubble-text');
  if (isUser) {
    body.textContent = msg.text || '';
  } else {
    formatAiContent(body, msg.text || '');
  }
  bubble.appendChild(body);

  // Clickable web sources returned by Meta AI
  if (!isUser && Array.isArray(msg.sources) && msg.sources.length > 0) {
    const srcWrap = el('div', 'mai-sources');
    for (const s of msg.sources.slice(0, 6)) {
      if (!s?.url || !/^https?:\/\//i.test(s.url)) continue;
      const a = document.createElement('a');
      a.className = 'mai-source-pill';
      a.href = s.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      let host = '';
      try { host = new URL(s.url).hostname.replace(/^www\./, ''); } catch (_) {}
      a.textContent = (s.title || host || 'Source').slice(0, 46);
      srcWrap.appendChild(a);
    }
    if (srcWrap.children.length > 0) bubble.appendChild(srcWrap);
  }

  const foot = el('div', 'mai-bubble-foot');
  if (msg.thinkHard) {
    foot.appendChild(el('span', 'mai-foot-tag', 'Think Hard'));
  }
  if (!isUser && msg.text) {
    const copyBtn = el('button', 'mai-copy-btn', 'Copy');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(msg.text);
        toast('Copied response');
      } catch (_) {}
    });
    foot.appendChild(copyBtn);
  }
  foot.appendChild(el('span', 'mai-time', fmtAiTime(msg.ts)));
  bubble.appendChild(foot);

  row.appendChild(bubble);
  return row;
}

function renderMessages() {
  const listEl = $('mai-messages');
  const emptyEl = $('mai-empty');
  if (!listEl) return;
  listEl.textContent = '';

  const hasAny = activeMessages.length > 0 || Boolean(streamingBubble);
  if (emptyEl) emptyEl.hidden = hasAny;

  for (const m of activeMessages) {
    listEl.appendChild(createMessageBubble(m));
  }
  if (streamingBubble) {
    listEl.appendChild(streamingBubble);
  }
  scrollMessagesBottom();
}

async function loadThreads(refresh = false) {
  try {
    const r = await api(`/api/meta-ai/threads${refresh ? '?refresh=1' : ''}`);
    if (!r || !r.ok) return;
    threads = Array.isArray(r.threads) ? r.threads : [];
    threadsSyncedOnce = true;
    lastCanonicalError = r.canonicalError ? String(r.canonicalError) : (refresh ? '' : lastCanonicalError);

    // Pick best initial thread: existing isolated Canonical thread if any, else keep 'auto' (which creates one on first ask) or Main
    if (activeThreadJid === 'auto') {
      const existingIsolated = threads.find((t) => !t.isMain && t.isolated);
      if (existingIsolated) {
        activeThreadJid = existingIsolated.jid;
      } else if (!r.canonicalCapable) {
        activeThreadJid = MAIN_META_AI_JID;
      }
    } else if (!threads.some((t) => t.jid === activeThreadJid)) {
      activeThreadJid = threads.find((t) => !t.isMain)?.jid || MAIN_META_AI_JID;
    }

    syncHeader();
    renderThreadsDrawer();
    const loadJid = activeThreadJid === 'auto' ? MAIN_META_AI_JID : activeThreadJid;
    await loadMessages(loadJid);
  } catch (_) {
    syncHeader();
  }
}

async function loadMessages(threadJid) {
  if (!threadJid || threadJid === 'auto') {
    activeMessages = [];
    renderMessages();
    return;
  }
  try {
    const r = await api(`/api/meta-ai/messages?thread=${encodeURIComponent(threadJid)}`);
    if (!r || !r.ok) return;
    activeMessages = Array.isArray(r.messages) ? r.messages : [];
    renderMessages();
  } catch (_) {}
}

function clearPendingImage() {
  pendingImage = null;
  const bar = $('mai-attach-bar');
  if (bar) bar.hidden = true;
}

async function prepareVisionImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image file'));
      img.onload = () => {
        const maxSide = 1280;
        let w = img.width;
        let h = img.height;
        if (w > maxSide || h > maxSide) {
          const scale = maxSide / Math.max(w, h);
          w = Math.max(1, Math.round(w * scale));
          h = Math.max(1, Math.round(h * scale));
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        resolve({
          dataUrl,
          base64: dataUrl.split(',')[1] || '',
          mime: 'image/jpeg',
          name: file.name || 'image.jpg',
        });
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

function buildStreamingBubble() {
  const row = el('div', 'mai-msg-row in mai-streaming');
  const badge = el('div', 'mai-msg-av is-pulsing');
  badge.innerHTML = iconHtml('metaAiRing');
  const bubble = el('div', 'mai-bubble in');
  const textEl = el('div', 'mai-bubble-text');
  const dots = el('div', 'mai-typing-dots');
  dots.append(el('span'), el('span'), el('span'));
  textEl.appendChild(dots);
  bubble.appendChild(textEl);
  row.append(badge, bubble);
  return { row, textEl };
}

async function sendPrompt(promptText) {
  const clean = String(promptText || '').trim();
  if (!clean || busyReqId) return;
  if (!state.connected) {
    toast('WhatsApp session is still connecting…');
    return;
  }

  const reqId = `mai_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  busyReqId = reqId;
  const sendBtn = $('mai-send-btn');
  const inputEl = $('mai-input');
  if (sendBtn) sendBtn.disabled = true;

  const attached = pendingImage;
  clearPendingImage();

  // Optimistic user bubble
  const optimisticUser = {
    id: `u_${reqId}`,
    role: 'user',
    text: clean,
    imageUrl: attached?.dataUrl || null,
    thinkHard,
    ts: Math.floor(Date.now() / 1000),
  };
  activeMessages.push(optimisticUser);

  // Live streaming placeholder bubble
  const built = buildStreamingBubble();
  streamingBubble = built.row;
  streamingTextEl = built.textEl;
  renderMessages();

  try {
    const payload = {
      reqId,
      prompt: clean,
      threadJid: activeThreadJid,
      useIsolatedThread: activeThreadJid === 'auto',
      thinkHard,
      imageData: attached?.base64 || undefined,
      imageMime: attached?.mime || undefined,
    };

    const r = await postJson('/api/meta-ai/ask', payload);
    if (busyReqId !== reqId) return;

    streamingBubble = null;
    streamingTextEl = null;
    busyReqId = null;

    if (r.threadJid) activeThreadJid = r.threadJid;
    if (Array.isArray(r.threads)) threads = r.threads;

    // Replace optimistic user message with persisted one & append final assistant bubble
    const idx = activeMessages.findIndex((m) => m.id === optimisticUser.id);
    if (idx >= 0 && r.userMsg) activeMessages[idx] = r.userMsg;
    if (r.assistantMsg) activeMessages.push(r.assistantMsg);

    syncHeader();
    renderThreadsDrawer();
    renderMessages();

    if (r.meta?.threadError && !r.meta?.isolatedThreadUsed) {
      lastCanonicalError = String(r.meta.threadError);
      renderThreadsDrawer();
      toast('Replied via Main Meta AI (open Threads for Canonical status)');
    } else if (r.meta?.isolatedThreadUsed) {
      lastCanonicalError = '';
      renderThreadsDrawer();
    }
  } catch (err) {
    if (busyReqId === reqId) {
      streamingBubble = null;
      streamingTextEl = null;
      busyReqId = null;
      activeMessages.push({
        id: `err_${reqId}`,
        role: 'assistant',
        text: `⚠️ ${err.message || 'Could not reach Meta AI over WhatsApp.'}`,
        ts: Math.floor(Date.now() / 1000),
      });
      renderMessages();
    }
  } finally {
    if (sendBtn) sendBtn.disabled = false;
    inputEl?.focus();
  }
}

/* ── Live SSE Hooks (called from app.js) ────────────────────────────────── */

export function handleMetaAiProgress(ev) {
  if (!ev || !ev.reqId || ev.reqId !== busyReqId || !streamingTextEl) return;
  if (typeof ev.text === 'string' && ev.text.trim()) {
    formatAiContent(streamingTextEl, ev.text);
    scrollMessagesBottom();
  }
}

export function handleMetaAiDone(ev) {
  // Handled cleanly by sendPrompt's response; if response ever lagged, finalize early!
  if (!ev || !ev.reqId || ev.reqId !== busyReqId || !ev.assistantMsg) return;
  if (streamingTextEl && ev.assistantMsg.text) {
    formatAiContent(streamingTextEl, ev.assistantMsg.text);
    scrollMessagesBottom();
  }
}

export function handleMetaAiError() {
  // Error surfaced directly in sendPrompt catch block
}

export function handleMetaAiSync(ev) {
  if (!ev || !ev.message) return;
  if (Array.isArray(ev.threads)) {
    threads = ev.threads;
    renderThreadsDrawer();
  }
  const effectiveActive = activeThreadJid === 'auto' ? MAIN_META_AI_JID : activeThreadJid;
  if (ev.threadJid && ev.threadJid !== effectiveActive) return;

  const incoming = ev.message;
  const idx = activeMessages.findIndex((m) => m.id === incoming.id);
  if (idx >= 0) {
    activeMessages[idx] = { ...activeMessages[idx], ...incoming };
  } else {
    activeMessages.push(incoming);
    activeMessages.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
  }
  if (state.metaAiOpen) {
    syncHeader();
    renderMessages();
  }
}

/* ── Public Open / Close API ────────────────────────────────────────────── */

export function isMetaAiOpen() {
  return !!state.metaAiOpen;
}

export function openMetaAi() {
  const view = $('meta-ai-view');
  if (!view) return;
  state.metaAiOpen = true;
  view.hidden = false;

  const emptyEl = $('empty-state');
  const chatView = $('chat-view');
  if (emptyEl) emptyEl.hidden = true;
  if (chatView) chatView.hidden = true;

  $('app')?.classList.add('meta-ai-open');
  $('rail-meta-ai')?.classList.add('active');

  if (isTouchDevice() && history.state?.metaAi !== true) {
    try { history.pushState({ metaAi: true }, ''); } catch (_) {}
  }

  loadThreads(!threadsSyncedOnce);
  setTimeout(() => $('mai-input')?.focus(), 60);
}

export function closeMetaAi({ restoreChat = true } = {}) {
  const view = $('meta-ai-view');
  state.metaAiOpen = false;
  if (view) view.hidden = true;
  const drawer = $('mai-threads-drawer');
  if (drawer) drawer.hidden = true;

  $('app')?.classList.remove('meta-ai-open');
  $('rail-meta-ai')?.classList.remove('active');

  if (restoreChat) {
    if (state.currentJid) {
      const chatView = $('chat-view');
      if (chatView) chatView.hidden = false;
    } else {
      const emptyEl = $('empty-state');
      if (emptyEl) emptyEl.hidden = false;
    }
  }
  callbacks.onClose?.();
}

export function initMetaAi(cbs = {}) {
  callbacks = { ...callbacks, ...cbs };

  $('rail-meta-ai')?.addEventListener('click', () => openMetaAi());
  $('mobile-meta-ai-fab')?.addEventListener('click', () => openMetaAi());
  $('mai-back-btn')?.addEventListener('click', () => closeMetaAi());

  // Toggle Canonical Threads drawer
  $('mai-threads-toggle')?.addEventListener('click', () => {
    const drawer = $('mai-threads-drawer');
    if (!drawer) return;
    const willOpen = drawer.hidden;
    drawer.hidden = !willOpen;
    if (willOpen) renderThreadsDrawer();
  });

  // Sync live Canonical threads from WhatsApp
  $('mai-threads-sync')?.addEventListener('click', async () => {
    const btn = $('mai-threads-sync');
    if (btn) btn.disabled = true;
    toast('Syncing Canonical threads…');
    try {
      await loadThreads(true);
      toast('Threads synced');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Create brand-new Canonical Auth isolated thread
  $('mai-thread-new')?.addEventListener('click', async () => {
    const btn = $('mai-thread-new');
    const customName = window.prompt('Name for new Canonical Meta AI thread:', 'June Meta AI');
    if (customName === null) return;
    if (btn) btn.disabled = true;
    toast('Creating Canonical thread…');
    try {
      const r = await postJson('/api/meta-ai/threads', { name: customName.trim() || 'June Meta AI' });
      if (Array.isArray(r.threads)) threads = r.threads;
      if (r.thread?.jid) activeThreadJid = r.thread.jid;
      activeMessages = [];
      syncHeader();
      renderThreadsDrawer();
      renderMessages();
      const drawer = $('mai-threads-drawer');
      if (drawer) drawer.hidden = true;
      toast(`Created "${r.thread?.name || 'June Meta AI'}"`);
    } catch (err) {
      toast(err.message || 'Could not create Canonical thread');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Clear / delete current thread
  $('mai-clear-btn')?.addEventListener('click', async () => {
    const jid = activeThreadJid === 'auto' ? MAIN_META_AI_JID : activeThreadJid;
    const isMain = jid === MAIN_META_AI_JID;
    const ok = window.confirm(
      isMain
        ? 'Clear your local Main Meta AI chat history in June Web?'
        : 'Delete this isolated Canonical Meta AI thread?'
    );
    if (!ok) return;
    try {
      const r = await fetch(`/api/meta-ai/threads/${encodeURIComponent(jid)}`, { method: 'DELETE' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || 'Failed');
      if (Array.isArray(d.threads)) threads = d.threads;
      if (!isMain) {
        activeThreadJid = threads.find((t) => !t.isMain)?.jid || MAIN_META_AI_JID;
      }
      await loadMessages(activeThreadJid);
      syncHeader();
      renderThreadsDrawer();
      toast(isMain ? 'History cleared' : 'Canonical thread deleted');
    } catch (err) {
      toast(err.message || 'Could not clear thread');
    }
  });

  // Starter prompt chips
  document.querySelectorAll('#mai-empty .mai-starter').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.prompt || '';
      if (p) sendPrompt(p);
    });
  });

  // Think Hard toggle
  $('mai-think-btn')?.addEventListener('click', () => {
    thinkHard = !thinkHard;
    const btn = $('mai-think-btn');
    if (btn) {
      btn.classList.toggle('active', thinkHard);
      btn.setAttribute('aria-pressed', String(thinkHard));
    }
  });

  // Vision image attachment
  $('mai-img-btn')?.addEventListener('click', () => $('mai-img-input')?.click());
  $('mai-attach-remove')?.addEventListener('click', clearPendingImage);
  $('mai-img-input')?.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      toast('Choose an image file for Vision');
      return;
    }
    try {
      pendingImage = await prepareVisionImage(file);
      const thumb = $('mai-attach-thumb');
      const nameEl = $('mai-attach-name');
      const bar = $('mai-attach-bar');
      if (thumb) thumb.src = pendingImage.dataUrl;
      if (nameEl) nameEl.textContent = pendingImage.name;
      if (bar) bar.hidden = false;
      $('mai-input')?.focus();
    } catch (err) {
      toast(err.message || 'Could not attach image');
    }
  });

  // Composer textarea auto-grow + Enter-to-send
  const ta = $('mai-input');
  const form = $('mai-composer');
  ta?.addEventListener('input', () => {
    ta.style.height = 'auto';
    const nextH = Math.min(132, ta.scrollHeight);
    ta.style.height = `${nextH}px`;
    ta.style.overflowY = ta.scrollHeight > 132 ? 'auto' : 'hidden';
  });
  ta?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !isTouchDevice() && getEnterIsSend()) {
      ev.preventDefault();
      form?.requestSubmit();
    }
  });
  form?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!ta) return;
    const val = ta.value.trim();
    if (!val) return;
    ta.value = '';
    ta.style.height = 'auto';
    ta.style.overflowY = 'hidden';
    sendPrompt(val);
  });
}
