// Main App Bootstrap: Navigation, Mobile Back Button, VisualViewport, Theme & Real-Time SSE

import { api, postJson, createEventStream } from './api.js';
import { $, createAvatar, applyAvatarStatusRing, invalidateAvatar, toast } from './dom.js';
import { hydrateIcons, iconHtml } from './icons.js';
import { state, getTheme, setTheme, isTouchDevice, getNotifPrefs, getFestiveMode, setFestiveMode } from './state.js';
import { initChatList, loadChats, renderChats, highlightActiveChat, loadUpdates, renderUpdates, markUpdatesTabSeen, loadCalls, renderCalls, applyLiveChatStatus, applyLiveChatPatch } from './chatList.js';
import { initMessages, loadMessages, renderMessages, renderPresence, renderHeaderAbout, applyLivePresence, triggerBusinessIntro, resetBusinessIntro, resetThreadDom, hydrateCachedThread, renderThreadSkeleton, autoLoadInitialHistory, jumpToMessage, closeMenus, closeLightbox, openLightbox, openInChatSearch, setSelectMode, closeReactionsPopup, applyLiveStatusUpdate, applyLiveMessage, applyLiveMessageEdit, applyLiveMessageDelete, preloadAllChatThreads, prefetchChatThread, restorePersistentThreadCache } from './messages.js';
import { initComposer, updateComposerState, setReply, setEditing, stopTyping, cancelRecording, closePopovers } from './composer.js';
import { initModals, openForwardModal, closeForwardModal, isForwardModalOpen, openInfoModal, openStatusViewer, openStatusComposer, closeNewChat, closeStatusViewer, isStatusProfileOpen, closeStatusProfileSheet, restoreStatusViewerIfPending, clearStatusReturnContext } from './modals.js';
import { initChatInfo, openChatInfo, closeChatInfo, closeChatHeadMenu, isChatInfoOpen, syncChatInfoBlocked } from './chatInfo.js';
import { initSettings, openSettings, handleSettingsBack, isSettingsOpen } from './settings.js';
import { initMetaAi, closeMetaAi, isMetaAiOpen, handleMetaAiProgress, handleMetaAiDone, handleMetaAiError, handleMetaAiSync } from './metaAi.js';
import { initNotifications, handleIncomingMessageNotification, handleIncomingStatusNotification, handleIncomingCallNotification, playOutgoingSound, dismissNotificationBanner, dismissChatNotifications, dismissStatusNotifications, canInstallPwa, onPwaInstallChange, promptPwaInstall } from './notifications.js';
import { initVoip, applyVoipState, syncChatHeaderCallButtons, placeCall } from './voip.js';

hydrateIcons(document);
syncThemeIcons();
// Hydrate IndexedDB persistent thread snapshots into RAM at startup (~10ms)
// so opening ANY chat on a fresh reload renders messages immediately at 0ms!
restorePersistentThreadCache().catch(() => {});

/* ── Connection Status & Automatic Background Sync ─────────────────────── */
let autoSyncTriggered = false;
let initialChatsLoaded = false;

async function loadStatus() {
  try {
    const s = await api('/api/status');
    const prevConnected = state.connected;
    const prevSyncRunning = !!state.syncInfo?.running;
    state.botState = s.botState || 'unknown';
    state.connected = s.botState === 'connected';
    state.myNumber = s.number || null;
    state.meJid = s.meJid || (s.number ? `${s.number}@s.whatsapp.net` : state.meJid);
    state.syncInfo = s.sync || null;

    const loggedOut = s.loggedOut === true || s.botState === 'logged_out';
    $('logged-out').hidden = !loggedOut;

    const isSyncing = state.syncing || !!s.sync?.running;

    const dot = $('conn-dot');
    const txt = $('conn-text');
    const phoneEl = $('conn-phone');
    const meName = typeof s.meName === 'string' ? s.meName.trim() : '';
    state.meName = meName;
    if (typeof s.meUsername === 'string' && s.meUsername.trim()) {
      state.meUsername = s.meUsername.trim().replace(/^@+/, '');
    }
    const phoneText = s.number ? '+' + s.number : '';
    if (dot) {
      dot.className = 'conn-dot ' + (loggedOut ? 'offline' : (state.connected ? 'online' : ''));
    }
    if (txt) {
      if (loggedOut) txt.textContent = 'Logged out';
      else if (state.connected && isSyncing) txt.textContent = 'Syncing chats…';
      else if (state.connected) txt.textContent = meName || phoneText || 'Connected';
      else if (state.botState === 'connecting') txt.textContent = 'Connecting…';
      else if (state.botState === 'disconnected') txt.textContent = 'Offline';
      else txt.textContent = String(state.botState || 'Connecting…');
    }
    if (phoneEl) {
      const showPhone = state.connected && !loggedOut && !isSyncing && Boolean(meName && phoneText);
      phoneEl.hidden = !showPhone;
      if (showPhone) phoneEl.textContent = phoneText;
    }
    updateComposerState();

    // Seamlessly refresh chats, statuses & calls when connecting or finishing a sync pass.
    if ((!prevConnected && state.connected) || (prevSyncRunning && !s.sync?.running)) {
      loadChats(true);
      loadUpdates();
      loadCalls();
    }

    // Auto-bootstrap silently once if connected to an empty local DB (no manual toggle needed).
    if (initialChatsLoaded && state.connected && !isSyncing && state.chats.length === 0 && !autoSyncTriggered) {
      autoSyncTriggered = true;
      state.syncing = true;
      postJson('/api/sync', {})
        .then(() => {
          loadChats(true);
          loadUpdates();
          loadCalls();
        })
        .catch(() => {})
        .finally(() => { state.syncing = false; });
    }
  } catch (_) {}
}

function currentHeadStatusState() {
  if (!state.currentJid || state.currentIsGroup) return { hasStatus: false, viewed: false, count: 0, unread: 0, segments: null, isChannelStatus: false };
  if (state.currentJid.endsWith('@newsletter')) {
    const ch = (state.updates?.channels || []).find((c) => c.jid === state.currentJid);
    const count = Number(ch?.statusCount) || 0;
    const unread = Number(ch?.statusUnread) || 0;
    const hasStatus = count > 0;
    return { hasStatus, viewed: hasStatus && unread === 0, count, unread, segments: ch?.statusSegments || null, isChannelStatus: true };
  }
  const chatSummary = state.chats.find((c) => c.jid === state.currentJid);
  const hasStatus = !!chatSummary?.hasStatus;
  return {
    hasStatus,
    viewed: hasStatus && !!chatSummary?.statusViewed,
    count: hasStatus ? (Number(chatSummary?.statusCount) || 1) : 0,
    unread: hasStatus ? (Number(chatSummary?.statusUnread) || 0) : 0,
    segments: hasStatus ? (chatSummary?.statusSegments || null) : null,
    isChannelStatus: false,
  };
}

function syncHeadStatusRing() {
  const av = $('head-avatar')?.querySelector('.avatar');
  if (!av || !state.currentJid) return;
  const st = currentHeadStatusState();
  applyAvatarStatusRing(av, st);
  if (st.hasStatus) {
    av.title = `View ${state.currentName}'s status`;
    av.setAttribute('aria-label', `View ${state.currentName}'s status`);
  } else {
    av.removeAttribute('title');
    av.removeAttribute('aria-label');
  }
}

let suppressPopCount = 0;
function safeHistoryBack() {
  suppressPopCount += 1;
  try {
    history.back();
  } catch (_) {
    suppressPopCount = Math.max(0, suppressPopCount - 1);
  }
}

/* ── Open / Close Conversation ──────────────────────────────────────────── */
function openChat(jid, name, isGroup, jumpMsgId = null) {
  if (!jid) return;
  clearStatusReturnContext(jid);
  dismissNotificationBanner();
  dismissChatNotifications(jid);
  const switching = state.currentJid !== jid;
  if (switching) {
    stopTyping();
    cancelRecording();
    closePopovers();
    closeMenus();
    closeReactionsPopup();
    closeChatHeadMenu();
    closeChatInfo(false, { silent: true });
    if (state.selectMode) setSelectMode(false);
    resetThreadDom();

    state.currentJid = jid;
    state.currentName = name || jid.split('@')[0];
    state.currentIsGroup = !!isGroup;
    state.currentIsChannel = String(jid).endsWith('@newsletter');
    const chanSummary = state.currentIsChannel
      ? (state.updates?.channels || []).find((c) => c.jid === jid)
      : null;
    if (chanSummary && chanSummary.unread > 0) {
      chanSummary.unread = 0;
      if (state.tab === 'updates') renderUpdates();
    }
    state.channelCanPost = !!chanSummary?.canPost;
    state.channelSubscribers = Number(chanSummary?.subscribers) || 0;
    const chatSummary = state.chats.find((c) => c.jid === jid);
    state.currentBlocked = !!chatSummary?.blocked;
    state.currentIsBusiness = !!chatSummary?.isBusiness;
    state.currentAbout = '';
    resetBusinessIntro();
    state.currentSuspended = !!chatSummary?.suspended;
    state.readOnly = state.currentIsChannel && !state.channelCanPost;
    state.historyGen++;
    state.groupCanSend = null;
    state.groupAnnounce = false;
    state.groupAmAdmin = false;
    state.groupParticipantsPreview = '';
    state.pinnedMessage = null;
    state.pendingRequestsCount = 0;
    state.memory = [];
    state.history = [];
    state.hasMore = false;
    state.olderPromise = null;
    state.presence = null;
    state.lastSeen = null;
    state.mentions.clear();
    setReply(null);
    setEditing(null);
    $('in-search').hidden = true;
    const pinBar = $('pinned-msg-bar');
    if (pinBar) pinBar.hidden = true;
    $('chat-view')?.classList.remove('has-pinned');
    const jrBar = $('join-requests-bar');
    if (jrBar) jrBar.hidden = true;
    renderHeaderAbout();
  }

  if (isMetaAiOpen()) closeMetaAi({ restoreChat: false });

  $('empty-state').hidden = true;
  $('chat-view').hidden = false;
  $('app').classList.add('chat-open');
  $('chat-title').textContent = state.currentName;

  const avWrap = $('head-avatar');
  avWrap.textContent = '';
  const headAv = createAvatar(jid, state.currentName, 'sm');
  headAv.addEventListener('click', (ev) => {
    const st = currentHeadStatusState();
    if (st.hasStatus) {
      ev.stopPropagation();
      openStatusViewer({ sender: state.currentJid, name: state.currentName, isChannelStatus: st.isChannelStatus });
    }
  });
  avWrap.appendChild(headAv);
  syncHeadStatusRing();

  // Instant 0ms render from preloaded RAM/IndexedDB threadCache!
  // On rare cold uncached chats, delay the subtle shimmer by 150ms so fast responses NEVER flash black wallpaper!
  let skeletonTimer = null;
  if (switching) {
    if (!hydrateCachedThread(jid)) {
      if (state.currentIsBusiness) triggerBusinessIntro(jid, true);
      renderPresence();
      renderHeaderAbout();
      updateComposerState();
      const openGen = state.historyGen;
      skeletonTimer = setTimeout(() => {
        if (state.historyGen === openGen && state.currentJid === jid && state.memory.length === 0) {
          renderThreadSkeleton();
        }
      }, 150);
    }
  } else {
    renderPresence();
    renderHeaderAbout();
    updateComposerState();
  }
  highlightActiveChat();
  syncChatHeaderCallButtons();

  // Push mobile browser history state so hardware/gesture Back returns cleanly
  if (isTouchDevice()) {
    if (history.state?.forward) {
      try { history.replaceState({ chat: jid }, ''); } catch (_) {}
    } else if (history.state?.chat !== jid) {
      try { history.pushState({ chat: jid }, ''); } catch (_) {}
    }
  }

  const gen = state.historyGen;
  loadMessages(true).then(async () => {
    if (skeletonTimer) { clearTimeout(skeletonTimer); skeletonTimer = null; }
    if (gen !== state.historyGen) return;
    if (jumpMsgId) {
      await jumpToMessage(jumpMsgId);
    } else {
      autoLoadInitialHistory();
    }
    loadChats();
  });

  // Never auto-focus composer on touch devices (prevents keyboard pop-up when just reading)
  if (!isTouchDevice() && !state.readOnly && !state.currentBlocked) {
    $('send-text')?.focus();
  }
}

let blockInFlight = false;
async function toggleBlockCurrent(wantBlocked) {
  if (!state.currentJid || state.currentIsGroup || state.currentIsChannel || blockInFlight) return;
  const targetJid = state.currentJid;
  const targetName = state.currentName || targetJid.split('@')[0];
  const nextBlocked = typeof wantBlocked === 'boolean' ? wantBlocked : !state.currentBlocked;
  blockInFlight = true;
  const unblockBtn = $('blocked-unblock-btn');
  const deleteBtn = $('blocked-delete-btn');
  if (unblockBtn) unblockBtn.disabled = true;
  if (deleteBtn) deleteBtn.disabled = true;
  try {
    const r = await postJson('/api/chat/block', { jid: targetJid, blocked: nextBlocked });
    if (state.currentJid === targetJid) {
      state.currentBlocked = !!r.blocked;
      state.currentIsBusiness = !!r.isBusiness;
      renderPresence();
      updateComposerState();
      renderMessages(true);
    }
    loadChats(true);
    toast(r.blocked ? `Blocked ${targetName}` : `Unblocked ${targetName}`);
  } catch (err) {
    toast(err?.message || 'Could not update block status', true);
  } finally {
    blockInFlight = false;
    updateComposerState();
  }
}

async function deleteCurrentChat() {
  if (!state.currentJid || state.currentIsChannel || blockInFlight) return;
  const targetJid = state.currentJid;
  const targetName = state.currentName || targetJid.split('@')[0];
  if (!window.confirm(`Delete chat with ${targetName}?`)) return;
  blockInFlight = true;
  const unblockBtn = $('blocked-unblock-btn');
  const deleteBtn = $('blocked-delete-btn');
  if (unblockBtn) unblockBtn.disabled = true;
  if (deleteBtn) deleteBtn.disabled = true;
  try {
    await postJson('/api/chat/delete', { jid: targetJid });
    if (state.currentJid === targetJid) closeChat(false);
    loadChats(true);
    toast(`Deleted chat with ${targetName}`);
  } catch (err) {
    toast(err?.message || 'Could not delete chat', true);
  } finally {
    blockInFlight = false;
    updateComposerState();
  }
}

function closeChat(fromPopState = false) {
  if (!state.currentJid) return;
  state.historyGen++;
  stopTyping();
  cancelRecording();
  closePopovers();
  closeMenus();
  closeReactionsPopup();
  closeChatHeadMenu();
  closeChatInfo(false, { silent: true });
  if (state.selectMode) setSelectMode(false);
  resetThreadDom();

  state.currentJid = null;
  state.currentBlocked = false;
  state.currentIsBusiness = false;
  state.currentSuspended = false;
  state.groupAnnounce = false;
  state.groupAmAdmin = false;
  state.pendingRequestsCount = 0;
  $('app').classList.remove('chat-open');
  $('chat-view').hidden = true;
  $('empty-state').hidden = false;
  $('in-search').hidden = true;
  const jrBar = $('join-requests-bar');
  if (jrBar) jrBar.hidden = true;
  syncChatHeaderCallButtons();
  highlightActiveChat();

  if (!fromPopState && isTouchDevice() && history.state?.chat) {
    safeHistoryBack();
  }
  restoreStatusViewerIfPending('chat');
}

/* ── Tabs (June Chat / Updates / Calls) ─────────────────────────────────── */
function setTab(tab) {
  clearStatusReturnContext();
  state.tab = tab;
  const titles = { chats: 'June Chat', updates: 'Updates', calls: 'Calls' };
  $('side-title').textContent = titles[tab] || 'June Chat';

  for (const id of ['tab-chats', 'tab-updates', 'tab-calls']) {
    const btn = $(id);
    btn?.classList.toggle('active', btn.dataset.tab === tab);
  }
  $('chats-pane').hidden = tab !== 'chats';
  $('updates-list').hidden = tab !== 'updates';
  $('calls-list').hidden = tab !== 'calls';

  if (tab === 'chats') renderChats();
  else if (tab === 'updates') { markUpdatesTabSeen(); renderUpdates(); loadUpdates(); }
  else if (tab === 'calls') { renderCalls(); loadCalls(); }
}

document.querySelectorAll('[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => setTab(btn.dataset.tab));
});

$('back-btn')?.addEventListener('click', () => closeChat(false));
$('chat-about-pill')?.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const about = (state.currentAbout || '').trim();
  if (!about || !state.currentJid || state.currentBlocked || state.readOnly) return;
  setReply({
    id: null,
    isAbout: true,
    fromMe: false,
    text: about,
    sender: state.currentJid,
    pushName: state.currentName || state.currentJid.split('@')[0],
  });
});
$('blocked-delete-btn')?.addEventListener('click', () => deleteCurrentChat());
$('blocked-unblock-btn')?.addEventListener('click', () => toggleBlockCurrent(false));

window.addEventListener('popstate', () => {
  if (suppressPopCount > 0) {
    suppressPopCount -= 1;
    return;
  }
  if (isForwardModalOpen()) { closeForwardModal(true); return; }
  if (isStatusProfileOpen()) { closeStatusProfileSheet(true); return; }
  if (!$('rx-list-modal').hidden) { closeReactionsPopup(); return; }
  if (!$('lightbox').hidden) { closeLightbox(); return; }
  if (!$('status-viewer').hidden) { closeStatusViewer(true); return; }
  if (!$('new-chat-dialog').hidden) { closeNewChat(); return; }
  if (handleSettingsBack()) return;
  if (isMetaAiOpen()) { closeMetaAi(); return; }
  if (isChatInfoOpen()) { closeChatInfo(true); return; }
  if (state.selectMode) { setSelectMode(false); return; }
  if (state.currentJid && isTouchDevice()) closeChat(true);
});

document.addEventListener('keydown', (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    if (isSettingsOpen()) handleSettingsBack();
    $('search')?.focus();
  } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f' && state.currentJid && !isSettingsOpen() && !isMetaAiOpen()) {
    ev.preventDefault();
    openInChatSearch();
  } else if (ev.key === 'Escape' && isSettingsOpen()) {
    ev.preventDefault();
    handleSettingsBack();
  } else if (ev.key === 'Escape' && isMetaAiOpen()) {
    ev.preventDefault();
    closeMetaAi();
  }
});

/* ── Theme Toggle (Official WhatsApp Dark / Light) ──────────────────────── */
function syncThemeIcons() {
  const ico = getTheme() === 'dark' ? 'sun' : 'moon';
  const mob = $('mobile-theme-btn');
  if (mob) mob.innerHTML = iconHtml(ico);
}

function toggleTheme() {
  setTheme(getTheme() === 'dark' ? 'light' : 'dark');
  syncThemeIcons();
}

$('mobile-theme-btn')?.addEventListener('click', toggleTheme);

/* ── Settings & Logout ──────────────────────────────────────────────────── */
async function doLogout() {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'CLEAR_AVATAR_CACHE' });
    if (typeof caches !== 'undefined') await caches.delete('june-avatars-v1').catch(() => {});
  } catch (_) {}
  try { await postJson('/api/logout', {}); } catch (_) {}
  window.location.replace('/login');
}

function openSettingsWithHistory() {
  if (isMetaAiOpen()) closeMetaAi({ restoreChat: false });
  openSettings();
  if (isTouchDevice() && history.state?.settings !== true) {
    try { history.pushState({ settings: true }, ''); } catch (_) {}
  }
}

$('settings-open')?.addEventListener('click', openSettingsWithHistory);
$('mobile-settings-btn')?.addEventListener('click', openSettingsWithHistory);
$('lo-reload')?.addEventListener('click', () => window.location.reload());

/* ── Mobile Keyboard VisualViewport Stability (Zero dead gap above keyboard) ─ */
{
  let maxH = window.innerHeight || 0;
  const syncViewport = () => {
    const ih = window.innerHeight || 0;
    const vv = window.visualViewport;
    const vvh = vv ? Math.round(vv.height) : ih;
    const vvt = vv ? Math.max(0, Math.round(vv.offsetTop || 0)) : 0;
    if (ih > maxH) maxH = ih;
    if (vvh > maxH) maxH = vvh;

    // On Android Chrome/WebView (with interactive-widget=resizes-content), window.innerHeight
    // resizes flush to the top of the keyboard while visualViewport.height can lag ~48px shorter
    // due to browser toolbars/nav-bar insets. Use Math.max(ih, vvh) when they are close; on iOS
    // Safari (where innerHeight stays full-screen and ih - vvh > 100), use vvh + offsetTop.
    const isIosOverlayKb = Boolean(vv && (ih - vvh) > 100);
    const targetH = isIosOverlayKb ? vvh : Math.max(ih, vvh);
    const targetTop = isIosOverlayKb ? vvt : 0;
    const kbOpen = Boolean(maxH > 0 && targetH < maxH - 120);

    const root = document.documentElement;
    root.style.setProperty('--vvh', `${targetH}px`);
    root.style.setProperty('--vvt', `${targetTop}px`);
    root.classList.toggle('kb-open', kbOpen);
    if (!isIosOverlayKb && window.scrollY !== 0) {
      try { window.scrollTo(0, 0); } catch (_) {}
    }
  };
  syncViewport();
  window.addEventListener('resize', syncViewport);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewport);
    window.visualViewport.addEventListener('scroll', syncViewport);
  }
  document.addEventListener('focusin', () => {
    syncViewport();
    setTimeout(syncViewport, 80);
    setTimeout(syncViewport, 280);
  });
  document.addEventListener('focusout', () => {
    setTimeout(syncViewport, 120);
  });
}

/* ── Wire Submodules ────────────────────────────────────────────────────── */
initChatList({
  onOpenChat: openChat,
  onOpenStatus: openStatusViewer,
  onAddStatus: openStatusComposer,
  onChatsUpdated: syncHeadStatusRing,
  onChatsLoaded: (chats) => preloadAllChatThreads(chats),
  onPrefetchChat: (jid) => prefetchChatThread(jid),
  onPlaceCall: (jid, opts) => placeCall(jid, opts),
});

initSettings({
  onLogout: doLogout,
  onThemeChange: syncThemeIcons,
  onOpenArchived: () => {
    setTab('chats');
    state.showArchived = true;
    renderChats();
  },
  onSync: async () => {
    await postJson('/api/sync', {});
    loadStatus();
    loadChats(true);
  },
  onProfileUpdated: () => {
    loadStatus();
  },
});

initMessages({
  onReply: setReply,
  onEdit: setEditing,
  onForward: openForwardModal,
  onInfo: openInfoModal,
  onComposerUpdate: updateComposerState,
  onBlockSync: syncChatInfoBlocked,
  onOpenChat: openChat,
  onOpenStatus: openStatusViewer,
  onToggleBlock: toggleBlockCurrent,
  onPlaceCall: (jid, opts) => placeCall(jid, opts),
});

initComposer({
  onAfterSend: (opts) => {
    if (!opts?.edited) playOutgoingSound();
    loadMessages(true);
    loadChats();
  },
  onRenderMessages: renderMessages,
});

initNotifications({
  onOpenChat: openChat,
  onSwitchTab: (tab) => {
    const btn = document.querySelector(`.rail-btn[data-tab="${tab}"], .tab-btn[data-tab="${tab}"]`);
    if (btn) btn.click();
  },
});

initModals({
  onOpenChat: openChat,
  onPlaceCall: (jid, opts) => placeCall(jid, opts),
  onOpenContactInfo: (jid) => openChatInfo(jid),
  onHistoryBack: safeHistoryBack,
  onStatusPosted: () => { loadUpdates().then(syncHeadStatusRing); loadChats(); },
  onStatusViewed: () => { loadUpdates().then(syncHeadStatusRing); loadChats(true); },
  onRenderMessages: renderMessages,
});

initChatInfo({
  onOpenChat: openChat,
  onOpenStatus: openStatusViewer,
  onCloseChat: () => closeChat(false),
  onCloseInfo: (fromPopState) => {
    if (!fromPopState && isTouchDevice() && history.state?.chatInfo) {
      safeHistoryBack();
    }
    restoreStatusViewerIfPending('info');
  },
  onOpenSearch: openInChatSearch,
  onToggleSelectMode: setSelectMode,
  onToggleBlock: toggleBlockCurrent,
  onDeleteChat: deleteCurrentChat,
  onJumpToMessage: jumpToMessage,
  onOpenLightbox: openLightbox,
  onChatsChanged: () => loadChats(true),
  onUpdatesChanged: () => loadUpdates(true),
  onMessagesChanged: () => loadMessages(true),
});

initMetaAi({
  onOpenImage: (url, caption) => openLightbox('image', url, caption),
});

initVoip({
  onOpenChat: openChat,
  onRefreshCalls: () => loadCalls(),
  onRefreshChats: () => loadChats(),
  onRefreshMessages: () => { if (state.currentJid) loadMessages(true); },
});

/* ── Real-Time SSE Event Stream + Light Safety-Net Fallback ─────────────── */
let msgDebounce = null;
let chatDebounce = null;

function scheduleMessagesRefresh(delayMs = 60) {
  if (!state.currentJid) return;
  clearTimeout(msgDebounce);
  msgDebounce = setTimeout(() => loadMessages(), delayMs);
}

function scheduleChatsRefresh(delayMs = 120) {
  clearTimeout(chatDebounce);
  chatDebounce = setTimeout(() => loadChats(), delayMs);
}

let updatesDebounce = null;
function scheduleUpdatesRefresh() {
  clearTimeout(updatesDebounce);
  updatesDebounce = setTimeout(() => loadUpdates(), 350);
}

const sse = createEventStream({
  onConnection: (open) => { state.sseConnected = open; },
  message: (payload) => {
    const su = payload?.statusUpdate;
    if (su?.id && typeof su.status === 'number') {
      applyLiveChatStatus(payload.jid, su.id, su.status);
      applyLiveStatusUpdate(payload.jid, su.id, su.status);
    }
    if (payload?.notify) {
      handleIncomingMessageNotification(payload.notify);
    }
    // 0ms ZERO-ROUND-TRIP instant UI updates directly from the live SSE payload!
    let appliedChat = false;
    if (payload?.chatPatch) {
      appliedChat = applyLiveChatPatch(payload.chatPatch);
    }
    let appliedMsg = false;
    if (payload?.liveMsg && payload?.jid) {
      appliedMsg = applyLiveMessage(payload.jid, payload.liveMsg);
    }
    if (payload?.editPatch && payload?.jid) {
      applyLiveMessageEdit(payload.jid, payload.editPatch.id, payload.editPatch.text);
    }
    if (payload?.deleteId && payload?.jid) {
      applyLiveMessageDelete(payload.jid, payload.deleteId);
    }
    scheduleChatsRefresh(appliedChat ? 1200 : 100);
    if (payload?.jid === 'status@broadcast' || String(payload?.jid || '').endsWith('@newsletter')) {
      scheduleUpdatesRefresh();
    }
    if (!state.currentJid || !payload?.jid || payload.jid === state.currentJid) {
      if (appliedMsg) {
        // Already rendered in 0ms! Only run a quiet background reconcile if rich metadata
        // (link preview / quoted media / system card) might need server enrichment.
        if (payload.liveMsg?.quoted || payload.liveMsg?.media || (typeof payload.liveMsg?.text === 'string' && payload.liveMsg.text.includes('http'))) {
          scheduleMessagesRefresh(650);
        }
      } else {
        scheduleMessagesRefresh(60);
      }
    }
  },
  chats: (payload) => {
    const su = payload?.statusUpdate;
    if (su?.id && typeof su.status === 'number') {
      applyLiveChatStatus(payload.jid, su.id, su.status);
      applyLiveStatusUpdate(payload.jid, su.id, su.status);
    }
    if (payload?.action === 'read' && payload?.jid) {
      dismissChatNotifications(payload.jid);
    }
    if (payload?.statusViewed) {
      dismissStatusNotifications(payload.statusViewed);
    }
    scheduleChatsRefresh();
    if (payload?.blocklist && state.currentJid) scheduleMessagesRefresh();
  },
  presence: (payload) => {
    if (state.currentJid && (!payload?.jid || payload.jid === state.currentJid)) {
      if (!applyLivePresence(payload)) {
        scheduleMessagesRefresh();
      }
    }
  },
  calls: (payload) => {
    if (payload?.notify) handleIncomingCallNotification(payload.notify);
    loadCalls();
  },
  voip: (payload) => applyVoipState(payload),
  updates: (payload) => {
    if (payload?.notify) handleIncomingStatusNotification(payload.notify);
    if (payload?.action === 'read' && payload?.sender) dismissStatusNotifications(payload.sender);
    scheduleUpdatesRefresh();
  },
  status: () => loadStatus(),
  avatar: (payload) => {
    if (payload?.jid) {
      invalidateAvatar(payload.jid, { version: payload.v || Date.now(), removed: !!payload.removed });
    }
  },
  meta_ai_progress: (payload) => handleMetaAiProgress(payload),
  meta_ai_done: (payload) => handleMetaAiDone(payload),
  meta_ai_error: (payload) => handleMetaAiError(payload),
  meta_ai_sync: (payload) => handleMetaAiSync(payload),
});
sse.connect();

// Adaptive background sync: respects "Background sync" setting and pauses when tab is hidden
let bgTick = 0;
setInterval(() => {
  if (document.hidden || !getNotifPrefs().backgroundSync) return;
  bgTick++;
  loadStatus();
  loadChats();
  if (state.tab === 'updates' || bgTick % 2 === 0) loadUpdates();
  if (state.tab === 'calls') loadCalls();
}, 15000);

setInterval(() => {
  if (document.hidden || !state.currentJid) return;
  if (!state.sseConnected || state.pending.length > 0) loadMessages();
}, 2500);

// Foreground/background presence sync matching official WhatsApp Web:
// switching away marks our companion session `unavailable` so WhatsApp never
// silences notifications on the user's primary phone!
let lastSentPresenceActive = !document.hidden;
function reportPresenceActive(active, { useBeacon = false } = {}) {
  const next = Boolean(active);
  if (!useBeacon && next === lastSentPresenceActive) return;
  lastSentPresenceActive = next;
  if (useBeacon && typeof navigator.sendBeacon === 'function') {
    try {
      const blob = new Blob([JSON.stringify({ active: next })], { type: 'application/json' });
      navigator.sendBeacon('/api/presence/active', blob);
      return;
    } catch (_) {}
  }
  postJson('/api/presence/active', { active: next }).catch(() => {});
}

let lastResumeAt = 0;
function triggerResumeSync(forceSse = true) {
  if (document.hidden) return;
  reportPresenceActive(true);
  const now = Date.now();
  if (now - lastResumeAt < 600) return;
  lastResumeAt = now;
  if (forceSse) sse.reconnect();
  loadStatus();
  loadChats(true);
  loadUpdates();
  if (state.tab === 'calls') loadCalls();
  if (state.currentJid) {
    dismissChatNotifications(state.currentJid);
    loadMessages(true);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    reportPresenceActive(false);
  } else {
    triggerResumeSync(true);
  }
});
window.addEventListener('pagehide', () => {
  reportPresenceActive(false, { useBeacon: true });
});
window.addEventListener('pageshow', (ev) => {
  if (ev.persisted || !document.hidden) triggerResumeSync(true);
});
window.addEventListener('focus', () => {
  triggerResumeSync(false);
});
window.addEventListener('online', () => {
  triggerResumeSync(true);
});

// 1-Tap PWA Install banner inside Chats pane (only shown when browser fires beforeinstallprompt)
(function bindPwaBanner() {
  const banner = $('pwa-install-banner');
  if (!banner) return;
  const sync = () => {
    let dismissed = false;
    try { dismissed = localStorage.getItem('june_web_pwa_dismissed') === '1'; } catch (_) {}
    banner.hidden = dismissed || !canInstallPwa();
  };
  sync();
  onPwaInstallChange(sync);
  $('pwa-install-btn')?.addEventListener('click', async () => {
    const res = await promptPwaInstall();
    if (res.ok) toast('June Chat added to your Home Screen!');
    sync();
  });
  $('pwa-install-dismiss')?.addEventListener('click', () => {
    try { localStorage.setItem('june_web_pwa_dismissed', '1'); } catch (_) {}
    banner.hidden = true;
  });
})();

// Initial boot
setFestiveMode(getFestiveMode());
loadStatus();
loadChats(true).finally(() => {
  initialChatsLoaded = true;
  if (state.connected && state.chats.length === 0) loadStatus();
  // Deep-link straight into chat/tab when cold-launched from a closed-browser Web Push notification
  try {
    const sp = new URLSearchParams(window.location.search);
    const openTab = sp.get('openTab');
    const openJid = sp.get('openJid');
    const openName = sp.get('openName') || '';
    const openGroup = sp.get('openGroup') === '1';
    if (openTab || openJid) {
      window.history.replaceState({}, '', window.location.pathname);
      if (openTab) setTab(openTab);
      if (openJid) openChat(openJid, openName, openGroup);
    }
  } catch (_) {}
});
loadUpdates();
loadCalls();
