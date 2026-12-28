// Centralized application state & lightweight local preferences

export const MY_EDIT_MS = 15 * 60 * 1000;
export const MY_DELETE_MS = 48 * 3600 * 1000;

export const MEDIA_LABELS = {
  image: 'Photo',
  video: 'Video',
  audio: 'Voice message',
  document: 'Document',
  sticker: 'Sticker',
};

export function loadLocalSet(key) {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) || '[]'));
  } catch (_) {
    return new Set();
  }
}

export function saveLocalSet(key, set) {
  try {
    localStorage.setItem(key, JSON.stringify([...set]));
  } catch (_) {}
}

export const state = {
  tab: 'chats',
  chatFilter: 'all', // 'all' | 'unread' | 'favorites' | 'groups'
  showArchived: false,
  searchQuery: '',
  swiping: false,
  chatsDirty: false,

  connected: false,
  botState: 'connecting',
  myNumber: null,
  meJid: null,
  meName: '',
  meUsername: '',
  meAbout: '',
  meAvatarVer: 0,
  settingsOpen: false,
  metaAiOpen: false,
  sseConnected: false,
  syncing: false,
  syncInfo: null,
  syncHintDismissed: false,
  fetchingRemoteHistory: false,

  chats: [],
  updates: null,
  calls: [],
  people: null,

  currentJid: null,
  currentName: '',
  currentIsGroup: false,
  currentIsChannel: false,
  channelCanPost: false,
  channelSubscribers: 0,
  currentBlocked: false,
  currentIsBusiness: false,
  currentAbout: '',
  businessIntroActive: false,
  currentSuspended: false,
  readOnly: false,
  groupCanSend: null,
  groupAnnounce: false,
  groupAmAdmin: false,
  groupParticipantsPreview: '',
  pinnedMessage: null,
  pendingRequestsCount: 0,
  dismissedJoinBanners: new Set(),

  selectMode: false,
  selectedMsgIds: new Set(),
  infoOpen: false,
  infoData: null,

  memory: [],
  history: [],
  pending: [],
  hasMore: false,
  loadingJid: null,
  historyGen: 0,
  olderPromise: null,
  historyFailures: 0,
  historyRetryAt: 0,

  presence: null,
  lastSeen: null,

  replyTo: null,
  editing: null,
  forwardMsg: null,
  mentions: new Map(),
  members: new Map(),

  rec: null,
  recChunks: [],
  recStart: 0,
  recTimer: null,

  starred: loadLocalSet('june_starred'),
  pinned: loadLocalSet('june_pinned'),
};

export function getTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

export function setTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('june_web_theme', next); } catch (_) {}
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = next === 'light' ? '#f0f2f5' : '#111b21';
}

export function isTouchDevice() {
  return window.matchMedia('(max-width: 768px)').matches || ('ontouchstart' in window && navigator.maxTouchPoints > 0);
}

const VALID_WALLPAPERS = new Set(['default', 'solid', 'ocean', 'emerald', 'plum', 'festive_pine', 'winter_frost']);

export function getWallpaper() {
  try {
    const v = localStorage.getItem('june_web_wallpaper') || 'default';
    return VALID_WALLPAPERS.has(v) ? v : 'default';
  } catch (_) {
    return 'default';
  }
}

export function setWallpaper(wp) {
  const next = VALID_WALLPAPERS.has(wp) ? wp : 'default';
  try { localStorage.setItem('june_web_wallpaper', next); } catch (_) {}
  document.documentElement.setAttribute('data-wallpaper', next);
  return next;
}

export function getFestiveMode() {
  try {
    return localStorage.getItem('june_web_festive') === '1';
  } catch (_) {
    return false;
  }
}

export function setFestiveMode(on) {
  const next = !!on;
  try { localStorage.setItem('june_web_festive', next ? '1' : '0'); } catch (_) {}
  document.documentElement.setAttribute('data-festive', next ? '1' : '0');
  return next;
}

export function getEnterIsSend() {
  try {
    const v = localStorage.getItem('june_web_enter_send');
    return v == null ? true : v === '1';
  } catch (_) {
    return true;
  }
}

export function setEnterIsSend(val) {
  const next = !!val;
  try { localStorage.setItem('june_web_enter_send', next ? '1' : '0'); } catch (_) {}
  return next;
}

const DEFAULT_NOTIF_PREFS = {
  messages: true,
  messageReactions: true,
  messageTone: 'default',
  groups: true,
  groupReactions: true,
  groupTone: 'default',
  status: true,
  statusTone: 'default',
  calls: true,
  callTone: 'default',
  sounds: true,
  outgoingSounds: false,
  backgroundSync: true,
  preview: true,
  tipDismissed: false,
};

export function getNotifPrefs() {
  try {
    const parsed = JSON.parse(localStorage.getItem('june_web_notif_prefs') || 'null');
    return { ...DEFAULT_NOTIF_PREFS, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch (_) {
    return { ...DEFAULT_NOTIF_PREFS };
  }
}

export function setNotifPrefs(patch) {
  const next = { ...getNotifPrefs(), ...(patch || {}) };
  try { localStorage.setItem('june_web_notif_prefs', JSON.stringify(next)); } catch (_) {}
  return next;
}
