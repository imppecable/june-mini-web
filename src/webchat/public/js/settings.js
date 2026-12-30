// WhatsApp Web Settings Slide-Over Panel (Profile, About, Privacy, Chats, Notifications, Shortcuts, Help & Log out)

import { api, postJson } from './api.js';
import { $, el, toast } from './dom.js';
import { iconHtml } from './icons.js';
import {
  state,
  getTheme,
  setTheme,
  getWallpaper,
  setWallpaper,
  getFestiveMode,
  setFestiveMode,
  getEnterIsSend,
  setEnterIsSend,
  getNotifPrefs,
  setNotifPrefs,
} from './state.js';
import {
  MESSAGE_TONES,
  CALL_TONES,
  playTonePreview,
  playOutgoingSound,
  sendTestNotification,
  isPushSupported,
  isPushActive,
  syncPushSubscription,
  syncPushPrefs,
  sendBackgroundPushTest,
  canInstallPwa,
  isPwaInstalled,
  promptPwaInstall,
  onPwaInstallChange,
} from './notifications.js';

const ABOUT_PRESETS = [
  'Available',
  'Busy',
  'At school',
  'At the movies',
  'At work',
  'Battery about to die',
  "Can't talk, WhatsApp only",
  'In a meeting',
  'At the gym',
  'Sleeping',
  'Urgent calls only',
];

const AUDIENCE_OPTS = [
  { value: 'all', label: 'Everyone' },
  { value: 'contacts', label: 'My contacts' },
  { value: 'contact_blacklist', label: 'My contacts except…' },
  { value: 'none', label: 'Nobody' },
];

const ONLINE_OPTS = [
  { value: 'all', label: 'Everyone' },
  { value: 'match_last_seen', label: 'Same as last seen' },
];

const GROUP_OPTS = [
  { value: 'all', label: 'Everyone' },
  { value: 'contacts', label: 'My contacts' },
  { value: 'contact_blacklist', label: 'My contacts except…' },
];

const DISAPPEARING_OPTS = [
  { value: '0', label: 'Off' },
  { value: '86400', label: '24 hours' },
  { value: '604800', label: '7 days' },
  { value: '7776000', label: '90 days' },
];

const WALLPAPER_OPTS = [
  { id: 'default', label: 'Default', swatch: '#000000' },
  { id: 'solid', label: 'Solid', swatch: '#050505' },
  { id: 'ocean', label: 'Deep Ocean', swatch: '#0b1e2d' },
  { id: 'emerald', label: 'Emerald', swatch: '#0a221c' },
  { id: 'plum', label: 'Midnight', swatch: '#1b1226' },
  { id: 'festive_pine', label: 'Festive Pine ❄', swatch: 'linear-gradient(135deg, #072219, #0e3828 65%, #3a1920)' },
  { id: 'winter_frost', label: 'Winter Frost ✦', swatch: 'linear-gradient(135deg, #0c1c2c, #173049 65%, #2b3847)' },
];

const SECTION_TITLES = {
  profile: 'Profile',
  account: 'Account',
  privacy: 'Privacy',
  chats: 'Chats',
  notifications: 'Notifications',
  'notif-messages': 'Messages',
  'notif-groups': 'Groups',
  'notif-status': 'Status',
  'notif-calls': 'Calls',
  shortcuts: 'Keyboard shortcuts',
  help: 'Help and feedback',
};

let callbacks = {
  onLogout: () => {},
  onThemeChange: () => {},
  onOpenArchived: () => {},
  onSync: () => {},
  onProfileUpdated: () => {},
};

let currentSection = null;
let profileLoadedOnce = false;
let privacyData = null;
let acctPairPollTimer = null;

const ACCT_CACHE_KEY = 'june_web_account_profiles';

function formatPhoneDisplay(raw) {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+1 ${digits.slice(1, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
  }
  if (digits.length === 13) {
    return `+${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)} ${digits.slice(9)}`;
  }
  if (digits.length === 12) {
    return `+${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`;
  }
  if (digits.length >= 10) {
    const ccLen = digits.length - 10;
    const cc = digits.slice(0, ccLen);
    const rest = digits.slice(ccLen);
    return `+${cc} ${rest.slice(0, 3)} ${rest.slice(3, 6)} ${rest.slice(6)}`.trim();
  }
  return `+${digits}`;
}

function loadAccountProfileCache() {
  try {
    const raw = localStorage.getItem(ACCT_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveOwnAccountProfileCache(avatarDataUrl = null) {
  const phone = String(state.myNumber || '').replace(/[^0-9]/g, '');
  if (!phone) return;
  try {
    const cache = loadAccountProfileCache();
    const prev = cache[phone] || {};
    cache[phone] = {
      name: (state.meName || '').trim() || prev.name || '',
      username: (state.meUsername || '').trim().replace(/^@+/, '') || prev.username || '',
      avatar: avatarDataUrl || prev.avatar || '',
    };
    localStorage.setItem(ACCT_CACHE_KEY, JSON.stringify(cache));
  } catch (_) {}
}

function captureAvatarThumb(img) {
  try {
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    const c = document.createElement('canvas');
    c.width = 88;
    c.height = 88;
    const ctx = c.getContext('2d');
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const sx = Math.floor((img.naturalWidth - side) / 2);
    const sy = Math.floor((img.naturalHeight - side) / 2);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, 88, 88);
    saveOwnAccountProfileCache(c.toDataURL('image/jpeg', 0.78));
  } catch (_) {}
}

function ownAvatarUrl() {
  const jid = state.meJid || (state.myNumber ? `${state.myNumber}@s.whatsapp.net` : '');
  if (!jid) return '';
  const v = state.meAvatarVer ? `&v=${state.meAvatarVer}` : '';
  return `/api/avatar?jid=${encodeURIComponent(jid)}${v}`;
}

function renderAvatarInto(container, size = 96) {
  if (!container) return;
  container.textContent = '';
  const name = state.meName || (state.myNumber ? `+${state.myNumber}` : 'Me');
  const initial = (name.replace(/^[^A-Za-z0-9]+/, '')[0] || name[0] || 'M').toUpperCase();
  const fallback = el('span', 'settings-av-fallback', initial);
  container.appendChild(fallback);
  const url = ownAvatarUrl();
  if (!url) return;
  const img = document.createElement('img');
  img.alt = name;
  img.width = size;
  img.height = size;
  img.loading = 'eager';
  img.src = url;
  img.addEventListener('load', () => {
    fallback.hidden = true;
    captureAvatarThumb(img);
  });
  img.addEventListener('error', () => { img.remove(); fallback.hidden = false; });
  container.appendChild(img);
}

function syncAboutBubble() {
  const btn = $('settings-about-bubble');
  const txt = $('settings-about-bubble-text');
  if (!btn || !txt) return;
  const about = (state.meAbout || '').trim();
  txt.textContent = about || "What's happening?";
  btn.classList.toggle('is-placeholder', !about);
  btn.title = about ? `About: ${about} (click to edit)` : 'Set your About';
}

function syncHeroIdentity() {
  const nameEl = $('settings-hero-name');
  const handleEl = $('settings-hero-handle');
  const displayName = (state.meName || '').trim() || (state.myNumber ? `+${state.myNumber}` : 'Me');
  if (nameEl) nameEl.textContent = displayName;
  if (handleEl) {
    const uname = (state.meUsername || '').trim().replace(/^@+/, '');
    if (uname) {
      handleEl.textContent = `@${uname}`;
      handleEl.hidden = false;
    } else if (state.myNumber && displayName !== `+${state.myNumber}`) {
      handleEl.textContent = `+${state.myNumber}`;
      handleEl.hidden = false;
    } else {
      handleEl.textContent = '';
      handleEl.hidden = true;
    }
  }
}

function syncNotifBanner() {
  const card = $('settings-notif-card');
  if (!card) return;
  let dismissed = false;
  try { dismissed = localStorage.getItem('june_web_notif_banner_dismissed') === '1'; } catch (_) {}
  const granted = typeof Notification !== 'undefined' && Notification.permission === 'granted';
  card.hidden = dismissed || granted;
}

async function fetchMyProfile(force = false) {
  try {
    const r = await api(`/api/me/profile${force ? '?refresh=1' : ''}`);
    if (!r || !r.ok) return;
    if (r.jid) state.meJid = r.jid;
    if (r.number) state.myNumber = r.number;
    if (r.name) state.meName = r.name;
    if (typeof r.username === 'string') state.meUsername = r.username.trim().replace(/^@+/, '');
    if (typeof r.about === 'string') state.meAbout = r.about;
    profileLoadedOnce = true;
    saveOwnAccountProfileCache();
    syncAboutBubble();
    syncHeroIdentity();
    renderAvatarInto($('settings-hero-avatar'), 96);
    if (currentSection === 'profile') renderProfileSection();
    if (currentSection === 'account') renderAccountSection();
  } catch (_) {}
}

async function resizeImageToJpegBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image file'));
      img.onload = () => {
        const size = Math.min(640, Math.max(img.width, img.height));
        const minSide = Math.min(img.width, img.height);
        const sx = Math.floor((img.width - minSide) / 2);
        const sy = Math.floor((img.height - minSide) / 2);
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
        resolve(String(dataUrl).split(',')[1] || '');
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

/* ── Edit About Modal ───────────────────────────────────────────────────── */

function openAboutModal() {
  const modal = $('about-edit-modal');
  const input = $('about-edit-input');
  const count = $('about-edit-count');
  const presetsWrap = $('about-presets');
  if (!modal || !input) return;

  input.value = state.meAbout || '';
  const updateCount = () => {
    if (count) count.textContent = `${input.value.length}/139`;
  };
  input.oninput = updateCount;
  updateCount();

  if (presetsWrap) {
    presetsWrap.textContent = '';
    for (const preset of ABOUT_PRESETS) {
      const btn = el('button', 'about-preset-row', preset);
      btn.type = 'button';
      if (preset.toLowerCase() === (state.meAbout || '').trim().toLowerCase()) {
        btn.classList.add('active');
      }
      btn.addEventListener('click', () => {
        input.value = preset;
        updateCount();
        presetsWrap.querySelectorAll('.about-preset-row').forEach((n) => n.classList.toggle('active', n === btn));
      });
      presetsWrap.appendChild(btn);
    }
  }

  modal.hidden = false;
  setTimeout(() => { input.focus(); input.select(); }, 30);
}

function closeAboutModal() {
  const modal = $('about-edit-modal');
  if (modal) modal.hidden = true;
}

async function saveAboutText(nextAbout) {
  const clean = String(nextAbout || '').trim().slice(0, 139);
  const saveBtn = $('about-edit-save');
  if (saveBtn) saveBtn.disabled = true;
  try {
    const r = await postJson('/api/me/about', { about: clean });
    state.meAbout = typeof r.about === 'string' ? r.about : clean;
    syncAboutBubble();
    if (currentSection === 'profile') renderProfileSection();
    closeAboutModal();
    toast('About updated');
  } catch (err) {
    toast(err.message || 'Could not update About');
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

/* ── Sub-Pane Renderers ─────────────────────────────────────────────────── */

function renderProfileSection() {
  const sub = $('settings-sub');
  if (!sub) return;
  sub.textContent = '';

  const photoCard = el('div', 'settings-profile-photo-card');
  const avWrap = el('div', 'settings-profile-avatar-wrap');
  const av = el('div', 'settings-profile-avatar');
  renderAvatarInto(av, 128);
  avWrap.appendChild(av);

  const photoBtns = el('div', 'settings-photo-actions');
  const changeBtn = el('button', 'settings-pill-btn', 'Change photo');
  changeBtn.type = 'button';
  changeBtn.addEventListener('click', () => $('settings-avatar-input')?.click());

  const removeBtn = el('button', 'settings-pill-btn danger', 'Remove');
  removeBtn.type = 'button';
  removeBtn.addEventListener('click', async () => {
    removeBtn.disabled = true;
    try {
      await postJson('/api/me/avatar', { remove: true });
      state.meAvatarVer = Date.now();
      renderAvatarInto($('settings-hero-avatar'), 96);
      renderProfileSection();
      toast('Profile photo removed');
    } catch (err) {
      toast(err.message || 'Could not remove photo');
    } finally {
      removeBtn.disabled = false;
    }
  });
  photoBtns.append(changeBtn, removeBtn);
  photoCard.append(avWrap, photoBtns);
  sub.appendChild(photoCard);

  // Your Name field (editable inline)
  const nameGroup = el('div', 'settings-field-group');
  nameGroup.appendChild(el('div', 'settings-field-label', 'Your name'));
  const nameRow = el('div', 'settings-inline-edit');
  const nameInput = el('input', 'settings-text-input');
  nameInput.type = 'text';
  nameInput.maxLength = 25;
  nameInput.value = state.meName || '';
  nameInput.placeholder = 'Enter your name';
  const nameSave = el('button', 'settings-save-btn', 'Save');
  nameSave.type = 'button';
  nameSave.addEventListener('click', async () => {
    const val = nameInput.value.trim();
    if (!val) { toast('Name cannot be empty'); return; }
    nameSave.disabled = true;
    try {
      const r = await postJson('/api/me/name', { name: val });
      state.meName = r.name || val;
      syncHeroIdentity();
      callbacks.onProfileUpdated?.();
      toast('Display name updated');
    } catch (err) {
      toast(err.message || 'Could not update name');
    } finally {
      nameSave.disabled = false;
    }
  });
  nameRow.append(nameInput, nameSave);
  nameGroup.appendChild(nameRow);
  nameGroup.appendChild(el('div', 'settings-field-hint', 'This name is visible to your WhatsApp contacts.'));
  sub.appendChild(nameGroup);

  // Username (@handle) field
  const userGroup = el('div', 'settings-field-group');
  userGroup.appendChild(el('div', 'settings-field-label', 'Username'));
  const userRow = el('div', 'settings-inline-edit');
  const atPrefix = el('span', 'settings-at-prefix', '@');
  const userInput = el('input', 'settings-text-input');
  userInput.type = 'text';
  userInput.maxLength = 35;
  userInput.value = state.meUsername || '';
  userInput.placeholder = 'your_username';
  userInput.autocomplete = 'off';
  userInput.spellcheck = false;
  const userSave = el('button', 'settings-save-btn', 'Save');
  userSave.type = 'button';
  userSave.addEventListener('click', async () => {
    const clean = userInput.value.trim().replace(/^@+/, '');
    userSave.disabled = true;
    try {
      if (!clean) {
        await postJson('/api/me/username', { remove: true });
        state.meUsername = '';
        syncHeroIdentity();
        toast('Username removed');
      } else {
        const r = await postJson('/api/me/username', { username: clean });
        state.meUsername = r.username || clean;
        userInput.value = state.meUsername;
        syncHeroIdentity();
        toast(`Username updated to @${state.meUsername}`);
      }
      callbacks.onProfileUpdated?.();
    } catch (err) {
      toast(err.message || 'Could not update username');
    } finally {
      userSave.disabled = false;
    }
  });
  userRow.append(atPrefix, userInput, userSave);
  userGroup.appendChild(userRow);
  userGroup.appendChild(el('div', 'settings-field-hint', 'People can find you on WhatsApp using your @username.'));
  sub.appendChild(userGroup);

  // About field (opens full About modal or quick edit)
  const aboutGroup = el('div', 'settings-field-group');
  aboutGroup.appendChild(el('div', 'settings-field-label', 'About'));
  const aboutRow = el('button', 'settings-value-btn');
  aboutRow.type = 'button';
  const aboutVal = el('span', 'settings-value-text', state.meAbout || "What's happening?");
  if (!state.meAbout) aboutVal.classList.add('muted');
  const editIco = el('span', 'settings-value-ico');
  editIco.innerHTML = iconHtml('edit');
  aboutRow.append(aboutVal, editIco);
  aboutRow.addEventListener('click', () => openAboutModal());
  aboutGroup.appendChild(aboutRow);
  sub.appendChild(aboutGroup);

  // Phone readout
  const phoneGroup = el('div', 'settings-field-group');
  phoneGroup.appendChild(el('div', 'settings-field-label', 'Phone'));
  phoneGroup.appendChild(el('div', 'settings-static-value', state.myNumber ? `+${state.myNumber}` : 'Not connected'));
  sub.appendChild(phoneGroup);
}

function renderAccountSection() {
  const sub = $('settings-sub');
  if (!sub) return;
  sub.textContent = '';

  const infoCard = el('div', 'settings-card');
  const rows = [
    ['Account name', state.meName || '—'],
    ...(state.meUsername ? [['Username', `@${state.meUsername}`]] : []),
    ['Phone number', state.myNumber ? `+${state.myNumber}` : '—'],
    ['Connection', state.connected ? 'Connected' : (state.botState || 'Connecting…')],
    ['Synced chats', String(state.chats?.length || state.syncInfo?.chatsCount || 0)],
    ['Saved contacts', String(state.syncInfo?.contactsCount || 0)],
  ];
  for (const [k, v] of rows) {
    const r = el('div', 'settings-kv');
    r.append(el('span', 'settings-kv-k', k), el('span', 'settings-kv-v', v));
    infoCard.appendChild(r);
  }
  sub.appendChild(infoCard);

  const secCard = el('div', 'settings-card settings-e2e-card');
  const ico = el('span', 'settings-e2e-ico');
  ico.innerHTML = iconHtml('shield');
  const txtWrap = el('div');
  txtWrap.appendChild(el('div', 'settings-card-title', 'End-to-end encrypted'));
  txtWrap.appendChild(el('div', 'settings-card-sub', 'Your personal messages and calls stay secured through your linked WhatsApp device session.'));
  secCard.append(ico, txtWrap);
  sub.appendChild(secCard);

  const syncBtn = el('button', 'settings-action-btn');
  syncBtn.type = 'button';
  const sIco = el('span');
  sIco.innerHTML = iconHtml('sync');
  syncBtn.append(sIco, el('span', '', 'Re-sync chats & contacts'));
  syncBtn.addEventListener('click', async () => {
    syncBtn.disabled = true;
    try {
      await callbacks.onSync?.();
      toast('Sync started');
    } catch (err) {
      toast(err.message || 'Sync failed');
    } finally {
      syncBtn.disabled = false;
    }
  });
  sub.appendChild(syncBtn);
}

async function renderPrivacySection() {
  const sub = $('settings-sub');
  if (!sub) return;
  sub.textContent = '';

  const loading = el('div', 'settings-loading', 'Loading privacy settings…');
  sub.appendChild(loading);

  try {
    const r = await api('/api/me/privacy');
    if (currentSection !== 'privacy') return;
    privacyData = r;
  } catch (err) {
    if (currentSection !== 'privacy') return;
    sub.textContent = '';
    sub.appendChild(el('div', 'settings-empty', err.message || 'Could not load privacy settings'));
    return;
  }

  sub.textContent = '';
  const st = privacyData?.settings || {};

  const sectionLabel = el('div', 'settings-section-label', 'Who can see my personal info');
  sub.appendChild(sectionLabel);

  const addSelectRow = (title, subText, settingKey, currentVal, options) => {
    const row = el('div', 'settings-control-row');
    const info = el('div', 'settings-control-info');
    info.appendChild(el('div', 'settings-control-title', title));
    if (subText) info.appendChild(el('div', 'settings-control-sub', subText));
    const sel = el('select', 'settings-select');
    for (const opt of options) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      if (String(opt.value) === String(currentVal)) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener('change', async () => {
      const prev = currentVal;
      sel.disabled = true;
      try {
        await postJson('/api/me/privacy', { setting: settingKey, value: sel.value });
        currentVal = sel.value;
        toast(`${title} updated`);
      } catch (err) {
        sel.value = prev;
        toast(err.message || `Could not update ${title}`);
      } finally {
        sel.disabled = false;
      }
    });
    row.append(info, sel);
    sub.appendChild(row);
  };

  addSelectRow('Last seen', 'Who can see when you were last online', 'last', st.last || 'all', AUDIENCE_OPTS);
  addSelectRow('Online', 'Who can see when you are online', 'online', st.online || 'all', ONLINE_OPTS);
  addSelectRow('Profile photo', 'Who can see your profile picture', 'profile', st.profile || 'all', AUDIENCE_OPTS);
  addSelectRow('About', 'Who can see your About info', 'status', st.status || 'all', AUDIENCE_OPTS);
  addSelectRow('Groups', 'Who can add you to groups', 'groupadd', st.groupadd || 'all', GROUP_OPTS);

  // Read receipts toggle
  const rrRow = el('label', 'settings-control-row settings-toggle-row');
  const rrInfo = el('div', 'settings-control-info');
  rrInfo.appendChild(el('div', 'settings-control-title', 'Read receipts'));
  rrInfo.appendChild(el('div', 'settings-control-sub', "If turned off, you won't send or receive read receipts (blue ticks)."));
  const rrInput = document.createElement('input');
  rrInput.type = 'checkbox';
  rrInput.className = 'settings-switch';
  rrInput.checked = (st.readreceipts || 'all') !== 'none';
  rrInput.addEventListener('change', async () => {
    const nextVal = rrInput.checked ? 'all' : 'none';
    rrInput.disabled = true;
    try {
      await postJson('/api/me/privacy', { setting: 'readreceipts', value: nextVal });
      toast(rrInput.checked ? 'Read receipts turned on' : 'Read receipts turned off');
    } catch (err) {
      rrInput.checked = !rrInput.checked;
      toast(err.message || 'Could not update read receipts');
    } finally {
      rrInput.disabled = false;
    }
  });
  rrRow.append(rrInfo, rrInput);
  sub.appendChild(rrRow);

  sub.appendChild(el('div', 'settings-section-label', 'Disappearing messages'));
  addSelectRow('Default message timer', 'Start new chats with disappearing messages', 'disappearing', '0', DISAPPEARING_OPTS);

  // Blocked contacts
  const blocked = Array.isArray(privacyData?.blocked) ? privacyData.blocked : [];
  sub.appendChild(el('div', 'settings-section-label', `Blocked contacts (${blocked.length})`));
  if (!blocked.length) {
    sub.appendChild(el('div', 'settings-card-sub settings-pad', 'No blocked contacts.'));
  } else {
    const list = el('div', 'settings-blocked-list');
    for (const c of blocked) {
      const item = el('div', 'settings-blocked-item');
      const meta = el('div', 'settings-control-info');
      meta.appendChild(el('div', 'settings-control-title', c.name || c.phone || c.jid));
      if (c.phone && c.phone !== c.name) meta.appendChild(el('div', 'settings-control-sub', c.phone));
      const unblockBtn = el('button', 'settings-pill-btn', 'Unblock');
      unblockBtn.type = 'button';
      unblockBtn.addEventListener('click', async () => {
        unblockBtn.disabled = true;
        try {
          await postJson('/api/chat/block', { jid: c.jid, blocked: false });
          toast(`Unblocked ${c.name || c.phone}`);
          renderPrivacySection();
        } catch (err) {
          toast(err.message || 'Could not unblock contact');
          unblockBtn.disabled = false;
        }
      });
      item.append(meta, unblockBtn);
      list.appendChild(item);
    }
    sub.appendChild(list);
  }
}

function renderChatsSection() {
  const sub = $('settings-sub');
  if (!sub) return;
  sub.textContent = '';

  sub.appendChild(el('div', 'settings-section-label', 'Display'));

  // Theme selector
  const themeRow = el('div', 'settings-control-row');
  const themeInfo = el('div', 'settings-control-info');
  themeInfo.appendChild(el('div', 'settings-control-title', 'Theme'));
  themeInfo.appendChild(el('div', 'settings-control-sub', 'Switch between Dark and Light appearance'));
  const themeSel = el('select', 'settings-select');
  for (const [val, label] of [['dark', 'Dark'], ['light', 'Light']]) {
    const o = document.createElement('option');
    o.value = val;
    o.textContent = label;
    if (getTheme() === val) o.selected = true;
    themeSel.appendChild(o);
  }
  themeSel.addEventListener('change', () => {
    setTheme(themeSel.value);
    callbacks.onThemeChange?.();
    toast(`${themeSel.value === 'light' ? 'Light' : 'Dark'} theme applied`);
  });
  themeRow.append(themeInfo, themeSel);
  sub.appendChild(themeRow);

  // Wallpaper swatches
  sub.appendChild(el('div', 'settings-section-label', 'Chat wallpaper'));
  const wpGrid = el('div', 'settings-wp-grid');
  const activeWp = getWallpaper();
  for (const wp of WALLPAPER_OPTS) {
    const btn = el('button', 'settings-wp-tile');
    btn.type = 'button';
    btn.classList.toggle('active', wp.id === activeWp);
    const swatch = el('span', 'settings-wp-swatch');
    swatch.style.background = wp.swatch;
    btn.append(swatch, el('span', 'settings-wp-label', wp.label));
    btn.addEventListener('click', () => {
      setWallpaper(wp.id);
      wpGrid.querySelectorAll('.settings-wp-tile').forEach((n) => n.classList.toggle('active', n === btn));
      toast(`Wallpaper: ${wp.label}`);
    });
    wpGrid.appendChild(btn);
  }
  sub.appendChild(wpGrid);

  // Opt-in Christmas Festive Mode toggle (subtle holiday accents without cluttering messages)
  const festRow = el('label', 'settings-control-row settings-toggle-row');
  const festInfo = el('div', 'settings-control-info');
  festInfo.appendChild(el('div', 'settings-control-title', 'Christmas festive mode'));
  festInfo.appendChild(el('div', 'settings-control-sub', 'Subtle holiday gold & evergreen accents across June Chat.'));
  const festInput = document.createElement('input');
  festInput.type = 'checkbox';
  festInput.className = 'settings-switch';
  festInput.checked = getFestiveMode();
  festInput.addEventListener('change', () => {
    setFestiveMode(festInput.checked);
    toast(festInput.checked ? 'Christmas festive mode enabled' : 'Festive mode turned off');
  });
  festRow.append(festInfo, festInput);
  sub.appendChild(festRow);

  sub.appendChild(el('div', 'settings-section-label', 'Chat settings'));

  // Enter is send toggle
  const enterRow = el('label', 'settings-control-row settings-toggle-row');
  const enterInfo = el('div', 'settings-control-info');
  enterInfo.appendChild(el('div', 'settings-control-title', 'Enter is send'));
  enterInfo.appendChild(el('div', 'settings-control-sub', 'Pressing Enter sends your message (Shift+Enter for new line).'));
  const enterInput = document.createElement('input');
  enterInput.type = 'checkbox';
  enterInput.className = 'settings-switch';
  enterInput.checked = getEnterIsSend();
  enterInput.addEventListener('change', () => {
    setEnterIsSend(enterInput.checked);
    toast(enterInput.checked ? 'Enter key sends messages' : 'Enter key inserts new line');
  });
  enterRow.append(enterInfo, enterInput);
  sub.appendChild(enterRow);

  // Archived chats shortcut
  const archBtn = el('button', 'settings-action-btn');
  archBtn.type = 'button';
  const aIco = el('span');
  aIco.innerHTML = iconHtml('archive');
  archBtn.append(aIco, el('span', '', 'View archived chats'));
  archBtn.addEventListener('click', () => {
    closeSettings();
    callbacks.onOpenArchived?.();
  });
  sub.appendChild(archBtn);
}

function renderNotificationsSection() {
  const sub = $('settings-sub');
  if (!sub) return;
  sub.textContent = '';

  const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
  const prefs = getNotifPrefs();

  // Only show permission prompt card when browser permission hasn't been granted yet
  if (perm !== 'granted') {
    const permCard = el('div', 'settings-card notif-perm-card');
    const permTitle = el('div', 'settings-card-title', 'Browser notifications');
    const permSub = el(
      'div',
      'settings-card-sub',
      perm === 'denied'
        ? 'Blocked in your browser settings. Enable notifications in site permissions to receive alerts with sound.'
        : perm === 'unsupported'
          ? 'This browser does not support system notifications.'
          : 'Turn on browser notifications to receive alerts and sounds even when June Chat is in the background.'
    );
    permCard.append(permTitle, permSub);
    if (perm === 'default') {
      const reqBtn = el('button', 'btn-primary settings-perm-btn', 'Enable notifications');
      reqBtn.type = 'button';
      reqBtn.addEventListener('click', async () => {
        try {
          const res = await Notification.requestPermission();
          if (res === 'granted') await syncPushSubscription({ silent: true });
          syncNotifBanner();
          renderNotificationsSection();
          toast(res === 'granted' ? 'Notifications & Background Push enabled' : 'Notification permission unchanged');
        } catch (_) {}
      });
      permCard.appendChild(reqBtn);
    }
    sub.appendChild(permCard);
  }

  // WhatsApp Web category drill-down rows: Messages, Groups, Status, Calls
  const catList = el('div', 'notif-cat-list');
  const categories = [
    { section: 'notif-messages', icon: 'chats', title: 'Messages', on: !!prefs.messages },
    { section: 'notif-groups', icon: 'group', title: 'Groups', on: !!prefs.groups },
    { section: 'notif-status', icon: 'updates', title: 'Status', on: !!prefs.status },
    { section: 'notif-calls', icon: 'calls', title: 'Calls', on: !!prefs.calls },
  ];
  for (const cat of categories) {
    const btn = el('button', 'notif-cat-row');
    btn.type = 'button';
    const ico = el('span', 'notif-cat-icon');
    ico.innerHTML = iconHtml(cat.icon);
    const body = el('span', 'notif-cat-body');
    body.appendChild(el('span', 'notif-cat-title', cat.title));
    body.appendChild(el('span', 'notif-cat-status', cat.on ? 'On' : 'Off'));
    const chev = el('span', 'notif-cat-chev');
    chev.innerHTML = iconHtml('chevronRight');
    btn.append(ico, body, chev);
    btn.addEventListener('click', () => openSection(cat.section));
    catList.appendChild(btn);
  }
  sub.appendChild(catList);

  sub.appendChild(el('div', 'notif-divider'));

  const addFlatToggle = (key, title, desc, onEnable) => {
    const row = el('label', 'notif-toggle-row');
    const info = el('div', 'notif-toggle-info');
    info.appendChild(el('div', 'notif-toggle-title', title));
    if (desc) info.appendChild(el('div', 'notif-toggle-sub', desc));
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'settings-switch';
    input.checked = !!prefs[key];
    input.addEventListener('change', () => {
      setNotifPrefs({ [key]: input.checked });
      syncPushPrefs();
      if (input.checked && onEnable) onEnable();
    });
    row.append(info, input);
    sub.appendChild(row);
  };

  addFlatToggle('preview', 'Show previews', 'Preview message text inside message notifications.');
  addFlatToggle('outgoingSounds', 'Play sound for outgoing messages', '', () => playOutgoingSound({ force: true }));
  addFlatToggle('backgroundSync', 'Background sync', 'Get faster performance by syncing messages in the background.');

  sub.appendChild(el('div', 'notif-divider'));

  // Send test notification row with outlined green "Send" pill button
  const testRow = el('div', 'notif-test-row');
  testRow.appendChild(el('span', 'notif-toggle-title', 'Send test notification'));
  const sendBtn = el('button', 'notif-send-btn', 'Send');
  sendBtn.type = 'button';
  sendBtn.addEventListener('click', async () => {
    sendBtn.disabled = true;
    try {
      const res = await sendTestNotification();
      syncNotifBanner();
      if (res.ok) {
        toast('Test notification sent');
      } else if (res.reason === 'denied') {
        toast('Notifications are blocked in your browser settings');
        renderNotificationsSection();
      } else if (res.reason === 'default') {
        toast('Allow browser notifications to see the banner');
        renderNotificationsSection();
      } else if (res.reason === 'unsupported') {
        toast('This browser does not support system notifications');
      } else {
        toast(res.error ? `Notification failed: ${res.error}` : 'Could not display notification — refresh and try again');
      }
    } finally {
      sendBtn.disabled = false;
    }
  });
  testRow.appendChild(sendBtn);
  sub.appendChild(testRow);

  // True Background Web Push (works even when Chrome/browser is completely closed)
  if (isPushSupported()) {
    const pushRow = el('div', 'notif-test-row');
    const pushInfo = el('div', 'notif-toggle-info');
    pushInfo.appendChild(el('div', 'notif-toggle-title', 'Background Web Push'));
    const pushSub = el(
      'div',
      'notif-toggle-sub',
      isPushActive()
        ? 'Active — delivers messages & calls even when Chrome is closed.'
        : 'Receive alerts even when your browser tab is closed.'
    );
    pushInfo.appendChild(pushSub);
    const pushBtn = el('button', 'notif-send-btn', isPushActive() ? 'Test Push' : 'Enable');
    pushBtn.type = 'button';
    pushBtn.addEventListener('click', async () => {
      pushBtn.disabled = true;
      try {
        if (!isPushActive()) {
          const subRes = await syncPushSubscription({ askPermission: true });
          if (subRes.ok) {
            toast('Background Web Push enabled!');
            renderNotificationsSection();
          } else {
            toast(subRes.error || 'Allow notifications to enable Background Push');
          }
        } else {
          const tRes = await sendBackgroundPushTest();
          toast(tRes.ok ? 'Background push sent to this device!' : (tRes.error || 'Background push test failed'));
        }
      } finally {
        pushBtn.disabled = false;
      }
    });
    pushRow.append(pushInfo, pushBtn);
    sub.appendChild(pushRow);
  }

  // 1-Tap PWA Home Screen Install card (gives full-screen app + dedicated Android notification channel)
  if (!isPwaInstalled()) {
    const pwaRow = el('div', 'notif-test-row');
    const pwaInfo = el('div', 'notif-toggle-info');
    pwaInfo.appendChild(el('div', 'notif-toggle-title', 'Install June Chat App'));
    pwaInfo.appendChild(el(
      'div',
      'notif-toggle-sub',
      canInstallPwa()
        ? 'Add to Home Screen for full-screen mode & reliable banner alerts.'
        : 'Open browser menu (⋮) → "Install app" / "Add to Home screen".'
    ));
    pwaRow.appendChild(pwaInfo);
    if (canInstallPwa()) {
      const instBtn = el('button', 'notif-send-btn', 'Install');
      instBtn.type = 'button';
      instBtn.addEventListener('click', async () => {
        const res = await promptPwaInstall();
        if (res.ok) toast('June Chat installed!');
        renderNotificationsSection();
      });
      pwaRow.appendChild(instBtn);
    }
    sub.appendChild(pwaRow);
  }

  // Dismissible "Not seeing a notification?" lightbulb tip box
  if (!prefs.tipDismissed) {
    const tip = el('div', 'notif-tip-card');
    const bulb = el('span', 'notif-tip-icon');
    bulb.innerHTML = iconHtml('lightbulb');
    const tipBody = el('div', 'notif-tip-body');
    tipBody.appendChild(el('div', 'notif-tip-title', 'Want drop-down banners in the background?'));
    tipBody.appendChild(el('div', 'notif-tip-sub', 'On Android, long-press any June Chat notification → Settings → turn on "Pop on screen" / "Floating notifications" so alerts drop down over other apps.'));
    const closeBtn = el('button', 'notif-tip-close');
    closeBtn.type = 'button';
    closeBtn.title = 'Dismiss';
    closeBtn.setAttribute('aria-label', 'Dismiss');
    closeBtn.innerHTML = iconHtml('close');
    closeBtn.addEventListener('click', () => {
      setNotifPrefs({ tipDismissed: true });
      tip.remove();
    });
    tip.append(bulb, tipBody, closeBtn);
    sub.appendChild(tip);
  }

  sub.appendChild(el('div', 'notif-footnote', "To get notifications, make sure they're allowed in your browser and device settings."));
}

function renderNotifCategorySection(kind) {
  const sub = $('settings-sub');
  if (!sub) return;
  sub.textContent = '';

  const prefs = getNotifPrefs();
  const cfgMap = {
    messages: {
      toggleKey: 'messages',
      toggleTitle: 'Show notifications',
      toggleSub: 'Get notified for new direct messages.',
      reactionKey: 'messageReactions',
      toneKey: 'messageTone',
      toneLabel: 'Notification sound',
      toneCategory: 'msg',
      tones: MESSAGE_TONES,
    },
    groups: {
      toggleKey: 'groups',
      toggleTitle: 'Show notifications',
      toggleSub: 'Get notified for new group messages.',
      reactionKey: 'groupReactions',
      toneKey: 'groupTone',
      toneLabel: 'Notification sound',
      toneCategory: 'msg',
      tones: MESSAGE_TONES,
    },
    status: {
      toggleKey: 'status',
      toggleTitle: 'Show notifications',
      toggleSub: 'Get notified for new status updates from contacts.',
      reactionKey: null,
      toneKey: 'statusTone',
      toneLabel: 'Notification sound',
      toneCategory: 'msg',
      tones: MESSAGE_TONES,
    },
    calls: {
      toggleKey: 'calls',
      toggleTitle: 'Show incoming call notifications',
      toggleSub: 'Show banner and play ringtone for incoming voice and video calls.',
      reactionKey: null,
      toneKey: 'callTone',
      toneLabel: 'Ringtone',
      toneCategory: 'call',
      tones: CALL_TONES,
    },
  };
  const cfg = cfgMap[kind];
  if (!cfg) return;

  const mainRow = el('label', 'notif-toggle-row');
  const mainInfo = el('div', 'notif-toggle-info');
  mainInfo.appendChild(el('div', 'notif-toggle-title', cfg.toggleTitle));
  mainInfo.appendChild(el('div', 'notif-toggle-sub', cfg.toggleSub));
  const mainInput = document.createElement('input');
  mainInput.type = 'checkbox';
  mainInput.className = 'settings-switch';
  mainInput.checked = !!prefs[cfg.toggleKey];
  mainInput.addEventListener('change', () => {
    setNotifPrefs({ [cfg.toggleKey]: mainInput.checked });
    renderNotifCategorySection(kind);
  });
  mainRow.append(mainInfo, mainInput);
  sub.appendChild(mainRow);

  const enabled = !!prefs[cfg.toggleKey];

  if (cfg.reactionKey) {
    const rxRow = el('label', 'notif-toggle-row');
    rxRow.classList.toggle('is-disabled', !enabled);
    const rxInfo = el('div', 'notif-toggle-info');
    rxInfo.appendChild(el('div', 'notif-toggle-title', 'Show reaction notifications'));
    rxInfo.appendChild(el('div', 'notif-toggle-sub', 'Show notifications for reactions to messages you send.'));
    const rxInput = document.createElement('input');
    rxInput.type = 'checkbox';
    rxInput.className = 'settings-switch';
    rxInput.checked = !!prefs[cfg.reactionKey];
    rxInput.disabled = !enabled;
    rxInput.addEventListener('change', () => {
      setNotifPrefs({ [cfg.reactionKey]: rxInput.checked });
    });
    rxRow.append(rxInfo, rxInput);
    sub.appendChild(rxRow);
  }

  sub.appendChild(el('div', 'notif-divider'));
  sub.appendChild(el('div', 'settings-section-label', cfg.toneLabel));

  const currentTone = prefs[cfg.toneKey] || 'default';
  const radioGroup = el('div', 'notif-tone-list');
  radioGroup.classList.toggle('is-disabled', !enabled);
  for (const t of cfg.tones) {
    const opt = el('label', 'notif-tone-row');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = `notif-tone-${kind}`;
    radio.className = 'notif-tone-radio';
    radio.value = t.id;
    radio.checked = currentTone === t.id;
    radio.disabled = !enabled;
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      const nextSounds = t.id !== 'none' ? true : prefs.sounds;
      setNotifPrefs({ [cfg.toneKey]: t.id, sounds: nextSounds });
      if (t.id !== 'none') playTonePreview(cfg.toneCategory, t.id);
    });
    const labelSpan = el('span', 'notif-tone-label', t.label);
    opt.append(radio, labelSpan);
    radioGroup.appendChild(opt);
  }
  sub.appendChild(radioGroup);
}

function renderShortcutsSection() {
  const sub = $('settings-sub');
  if (!sub) return;
  sub.textContent = '';

  const shortcuts = [
    ['Search chats', 'Ctrl + K'],
    ['Search inside open chat', 'Ctrl + F'],
    ['Send message', 'Enter'],
    ['New line in message', 'Shift + Enter'],
    ['Close panel / dialog / chat', 'Esc'],
    ['Exit multi-select mode', 'Esc'],
  ];
  const card = el('div', 'settings-card');
  for (const [label, keys] of shortcuts) {
    const row = el('div', 'settings-shortcut-row');
    row.appendChild(el('span', 'settings-shortcut-label', label));
    const kbd = el('kbd', 'settings-kbd', keys);
    row.appendChild(kbd);
    card.appendChild(row);
  }
  sub.appendChild(card);
}

function renderHelpSection() {
  const sub = $('settings-sub');
  if (!sub) return;
  sub.textContent = '';

  const brandCard = el('div', 'settings-card settings-help-brand');
  const logo = el('div', 'settings-help-logo');
  logo.innerHTML = iconHtml('brand');
  brandCard.append(
    logo,
    el('div', 'settings-card-title', 'June Chat · Web'),
    el('div', 'settings-card-sub', 'WhatsApp Web client powered by your linked June session with instant SQLite history, media, statuses, channels & real-time sync.')
  );
  sub.appendChild(brandCard);

  const tips = el('div', 'settings-card');
  tips.appendChild(el('div', 'settings-card-title', 'Quick tips'));
  for (const tip of [
    'Tap your About thought-bubble in Settings to update your WhatsApp About live.',
    "Tap a contact's About pill under their chat avatar to quote and reply to it.",
    'Long-press any message to react, reply, pin, copy, star, forward, or delete.',
    'Use Multi-Select + Copy to copy messages in standard WhatsApp timestamp format.',
  ]) {
    tips.appendChild(el('div', 'settings-tip-item', `• ${tip}`));
  }
  sub.appendChild(tips);
}

/* ── Navigation & Filtering ─────────────────────────────────────────────── */

function openSection(section) {
  currentSection = section;
  const titleEl = $('settings-title');
  const main = $('settings-main');
  const sub = $('settings-sub');
  if (titleEl) titleEl.textContent = SECTION_TITLES[section] || 'Settings';
  if (main) main.hidden = true;
  if (sub) sub.hidden = false;

  if (section === 'profile') renderProfileSection();
  else if (section === 'account') renderAccountSection();
  else if (section === 'privacy') renderPrivacySection();
  else if (section === 'chats') renderChatsSection();
  else if (section === 'notifications') renderNotificationsSection();
  else if (section === 'notif-messages') renderNotifCategorySection('messages');
  else if (section === 'notif-groups') renderNotifCategorySection('groups');
  else if (section === 'notif-status') renderNotifCategorySection('status');
  else if (section === 'notif-calls') renderNotifCategorySection('calls');
  else if (section === 'shortcuts') renderShortcutsSection();
  else if (section === 'help') renderHelpSection();
}

function showSettingsRoot() {
  currentSection = null;
  const titleEl = $('settings-title');
  const main = $('settings-main');
  const sub = $('settings-sub');
  if (titleEl) titleEl.textContent = 'Settings';
  if (main) main.hidden = false;
  if (sub) sub.hidden = true;
  syncAboutBubble();
  syncHeroIdentity();
  syncNotifBanner();
  renderAvatarInto($('settings-hero-avatar'), 96);
}

function filterSettingsMenu(query) {
  const q = String(query || '').trim().toLowerCase();
  const clearBtn = $('settings-search-clear');
  if (clearBtn) clearBtn.hidden = !q;

  const hero = $('settings-hero');
  const notifCard = $('settings-notif-card');
  if (hero) hero.hidden = !!q;
  if (notifCard && q) notifCard.hidden = true;
  else if (!q) syncNotifBanner();

  let visible = 0;
  document.querySelectorAll('#settings-menu .settings-item').forEach((item) => {
    const hay = `${item.textContent || ''} ${item.dataset.keywords || ''}`.toLowerCase();
    const match = !q || hay.includes(q);
    item.hidden = !match;
    if (match) visible++;
  });
  const empty = $('settings-search-empty');
  if (empty) empty.hidden = visible > 0;
}

export function isSettingsOpen() {
  return !!state.settingsOpen;
}

export function openSettings(section = null) {
  const panel = $('settings-panel');
  if (!panel) return;
  state.settingsOpen = true;
  panel.hidden = false;
  $('app')?.classList.add('settings-open');

  const searchInput = $('settings-search');
  if (searchInput) {
    searchInput.value = '';
    filterSettingsMenu('');
  }

  if (section && SECTION_TITLES[section]) openSection(section);
  else showSettingsRoot();

  fetchMyProfile(!profileLoadedOnce);
}

/* ── Account Switcher & Add WhatsApp Account Bottom Sheet ───────────────── */

function stopAccountPairPoll() {
  if (acctPairPollTimer) {
    clearInterval(acctPairPollTimer);
    acctPairPollTimer = null;
  }
}

function setAddAccountTab(mode) {
  const isLogin = mode !== 'pair';
  const tabLogin = $('acct-tab-login');
  const tabPair = $('acct-tab-pair');
  const formLogin = $('acct-login-form');
  const formPair = $('acct-pair-form');
  if (tabLogin) {
    tabLogin.classList.toggle('active', isLogin);
    tabLogin.setAttribute('aria-selected', String(isLogin));
  }
  if (tabPair) {
    tabPair.classList.toggle('active', !isLogin);
    tabPair.setAttribute('aria-selected', String(!isLogin));
  }
  if (formLogin) formLogin.hidden = !isLogin;
  if (formPair) formPair.hidden = isLogin;
  if (isLogin) stopAccountPairPoll();
}

function showAccountListView() {
  stopAccountPairPoll();
  const listView = $('acct-list-view');
  const addView = $('acct-add-view');
  if (listView) listView.hidden = false;
  if (addView) addView.hidden = true;
}

function showAddAccountView(mode = 'login') {
  const listView = $('acct-list-view');
  const addView = $('acct-add-view');
  if (listView) listView.hidden = true;
  if (addView) addView.hidden = false;

  const loginErr = $('acct-login-err');
  const pairErr = $('acct-pair-err');
  const pairRes = $('acct-pair-result');
  if (loginErr) { loginErr.hidden = true; loginErr.textContent = ''; }
  if (pairErr) { pairErr.hidden = true; pairErr.textContent = ''; }
  if (pairRes) pairRes.hidden = true;
  const loginPass = $('acct-login-pass');
  if (loginPass) loginPass.value = '';
  setAddAccountTab(mode);
  setTimeout(() => {
    (mode === 'pair' ? $('acct-pair-phone') : $('acct-login-phone'))?.focus();
  }, 40);
}

function closeAccountSwitcher() {
  stopAccountPairPoll();
  const modal = $('account-switcher-modal');
  if (modal) modal.hidden = true;
  showAccountListView();
}

function renderAccountList(accounts, activePhone) {
  const listEl = $('acct-list');
  if (!listEl) return;
  listEl.textContent = '';
  saveOwnAccountProfileCache();
  const cache = loadAccountProfileCache();
  const curPhone = String(activePhone || state.myNumber || '').replace(/[^0-9]/g, '');

  const normalized = [];
  const seen = new Set();
  for (const a of (Array.isArray(accounts) ? accounts : [])) {
    const p = String(a?.phone || '').replace(/[^0-9]/g, '');
    if (!p || seen.has(p)) continue;
    seen.add(p);
    normalized.push({ phone: p, name: a.name || '', active: p === curPhone || Boolean(a.active) });
  }
  if (curPhone && !seen.has(curPhone)) {
    normalized.unshift({ phone: curPhone, name: state.meName || '', active: true });
  }

  // Put currently active account first (matching WhatsApp's switcher order)
  normalized.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0));

  for (const acct of normalized) {
    const cached = cache[acct.phone] || {};
    const displayName = acct.active
      ? ((state.meName || '').trim() || cached.name || formatPhoneDisplay(acct.phone))
      : (acct.name || cached.name || formatPhoneDisplay(acct.phone));
    const phoneText = formatPhoneDisplay(acct.phone);

    const row = el('div', `acct-row${acct.active ? ' is-active' : ''}`);
    row.setAttribute('role', 'button');
    row.tabIndex = 0;

    // Circular avatar
    const av = el('div', 'acct-av');
    const initial = (displayName.replace(/^[^A-Za-z0-9]+/, '')[0] || displayName[0] || 'W').toUpperCase();
    const fb = el('span', 'acct-av-fallback', initial);
    av.appendChild(fb);
    const imgUrl = acct.active ? ownAvatarUrl() : (cached.avatar || '');
    if (imgUrl) {
      const img = document.createElement('img');
      img.alt = displayName;
      img.width = 44;
      img.height = 44;
      img.src = imgUrl;
      img.addEventListener('load', () => { fb.hidden = true; });
      img.addEventListener('error', () => { img.remove(); fb.hidden = false; });
      av.appendChild(img);
    }

    const info = el('div', 'acct-row-info');
    info.appendChild(el('div', 'acct-row-name', displayName));
    if (phoneText && phoneText !== displayName) {
      info.appendChild(el('div', 'acct-row-phone', phoneText));
    }

    row.append(av, info);

    if (acct.active) {
      const badge = el('span', 'acct-active-check');
      badge.setAttribute('aria-label', 'Current account');
      badge.innerHTML = iconHtml('check');
      row.appendChild(badge);
      row.addEventListener('click', () => closeAccountSwitcher());
    } else {
      const rmBtn = el('button', 'icon-btn sm acct-remove-btn');
      rmBtn.type = 'button';
      rmBtn.title = 'Remove saved account';
      rmBtn.setAttribute('aria-label', `Remove ${phoneText}`);
      rmBtn.innerHTML = iconHtml('close');
      rmBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        rmBtn.disabled = true;
        try {
          await postJson('/api/hub/accounts/remove', { phone: acct.phone });
          toast(`Removed ${phoneText}`);
          loadAccountsIntoSwitcher();
        } catch (err) {
          toast(err.message || 'Could not remove account');
          rmBtn.disabled = false;
        }
      });
      row.appendChild(rmBtn);

      const doSwitch = async () => {
        // Switching always asks for that account's password first.
        const inp = $('acct-login-phone');
        if (inp) inp.value = acct.phone;
        const pass = $('acct-login-pass');
        if (pass) pass.value = '';
        showAddAccountView('login');
        toast(`Enter password for ${displayName}`);
        setTimeout(() => { try { pass?.focus(); } catch (_) {} }, 50);
      };
      row.addEventListener('click', doSwitch);
      row.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); doSwitch(); }
      });
    }

    listEl.appendChild(row);
  }
}

async function loadAccountsIntoSwitcher() {
  // Render current account immediately so there's zero flicker
  renderAccountList([], state.myNumber || '');
  try {
    const r = await api('/api/hub/accounts');
    if (r && r.ok) {
      renderAccountList(r.accounts || [], r.activePhone || state.myNumber || '');
    }
  } catch (_) {}
}

function openAccountSwitcher() {
  const modal = $('account-switcher-modal');
  if (!modal) return;
  showAccountListView();
  modal.hidden = false;
  loadAccountsIntoSwitcher();
}

export function handleSettingsBack() {
  const acctModal = $('account-switcher-modal');
  if (acctModal && !acctModal.hidden) {
    const addView = $('acct-add-view');
    if (addView && !addView.hidden) {
      showAccountListView();
    } else {
      closeAccountSwitcher();
    }
    return true;
  }
  if (!$('about-edit-modal')?.hidden) {
    closeAboutModal();
    return true;
  }
  if (!$('logout-confirm-modal')?.hidden) {
    $('logout-confirm-modal').hidden = true;
    return true;
  }
  if (!state.settingsOpen) return false;
  if (currentSection && currentSection.startsWith('notif-')) {
    openSection('notifications');
    return true;
  }
  if (currentSection) {
    showSettingsRoot();
    return true;
  }
  closeSettings();
  return true;
}

export function closeSettings() {
  const panel = $('settings-panel');
  state.settingsOpen = false;
  currentSection = null;
  if (panel) panel.hidden = true;
  $('app')?.classList.remove('settings-open');
  closeAccountSwitcher();
  closeAboutModal();
  const loModal = $('logout-confirm-modal');
  if (loModal) loModal.hidden = true;
}

export function initSettings(cbs = {}) {
  callbacks = { ...callbacks, ...cbs };

  // Apply persisted chat wallpaper on startup
  setWallpaper(getWallpaper());

  $('settings-back')?.addEventListener('click', () => handleSettingsBack());

  // Search filter
  const searchInput = $('settings-search');
  searchInput?.addEventListener('input', () => filterSettingsMenu(searchInput.value));
  $('settings-search-clear')?.addEventListener('click', () => {
    if (searchInput) {
      searchInput.value = '';
      filterSettingsMenu('');
      searchInput.focus();
    }
  });

  // Notification banner CTA + dismiss
  $('settings-notif-cta')?.addEventListener('click', () => openSection('notifications'));
  $('settings-notif-dismiss')?.addEventListener('click', () => {
    try { localStorage.setItem('june_web_notif_banner_dismissed', '1'); } catch (_) {}
    syncNotifBanner();
  });

  // Hero About thought-bubble -> Edit About modal; Hero Avatar -> Profile; Hero Name/@username -> Account Switcher popup
  $('settings-about-bubble')?.addEventListener('click', () => openAboutModal());
  $('settings-hero-avatar')?.addEventListener('click', () => openSection('profile'));
  $('settings-hero-identity')?.addEventListener('click', () => openAccountSwitcher());

  // Account Switcher & Add WhatsApp Account sheet handlers
  $('account-switcher-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('account-switcher-modal')) closeAccountSwitcher();
  });
  $('acct-add-trigger')?.addEventListener('click', () => showAddAccountView('login'));
  $('acct-add-back')?.addEventListener('click', () => showAccountListView());
  $('acct-add-close')?.addEventListener('click', () => closeAccountSwitcher());
  $('acct-tab-login')?.addEventListener('click', () => setAddAccountTab('login'));
  $('acct-tab-pair')?.addEventListener('click', () => setAddAccountTab('pair'));

  $('acct-login-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const phone = ($('acct-login-phone')?.value || '').replace(/[^0-9]/g, '');
    const password = $('acct-login-pass')?.value || '';
    const errEl = $('acct-login-err');
    const submitBtn = $('acct-login-submit');
    if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
    if (!phone || !password) {
      if (errEl) { errEl.textContent = 'Enter your WhatsApp number and password.'; errEl.hidden = false; }
      return;
    }
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Signing in…'; }
    try {
      const r = await fetch('/api/hub/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, password }),
      });
      const d = await r.json().catch(() => ({ ok: false, error: 'Login failed' }));
      if (!r.ok || !d.ok) {
        if (errEl) { errEl.textContent = d.error || 'Invalid WhatsApp number or password.'; errEl.hidden = false; }
        return;
      }
      window.location.replace(d.webUrl || '/chat');
    } catch (_) {
      if (errEl) { errEl.textContent = 'Network error. Please retry.'; errEl.hidden = false; }
    } finally {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Sign in & switch'; }
    }
  });

  $('acct-pair-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    stopAccountPairPoll();
    const phone = ($('acct-pair-phone')?.value || '').replace(/[^0-9]/g, '');
    const password = ($('acct-pair-pass')?.value || '').trim();
    const errEl = $('acct-pair-err');
    const submitBtn = $('acct-pair-submit');
    const resBox = $('acct-pair-result');
    const codeEl = $('acct-pair-code');
    const genPassEl = $('acct-pair-genpass');
    const statusEl = $('acct-pair-status');
    if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
    if (!phone) {
      if (errEl) { errEl.textContent = 'Enter a WhatsApp number with country code.'; errEl.hidden = false; }
      return;
    }
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Requesting code…'; }
    try {
      const r = await fetch('/api/hub/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, password: password || undefined }),
      });
      const d = await r.json().catch(() => ({ ok: false, error: 'Pairing failed' }));
      if (!r.ok || !d.ok) {
        if (errEl) { errEl.textContent = d.error || 'Could not generate pairing code.'; errEl.hidden = false; }
        return;
      }
      if (d.alreadyConnected) {
        toast('Account already connected! Enter its password to open chats.');
        const inp = $('acct-login-phone');
        if (inp) inp.value = phone;
        showAddAccountView('login');
        return;
      }
      if (codeEl) codeEl.textContent = d.code || '—';
      if (genPassEl) {
        if (d.generatedPassword) {
          genPassEl.textContent = `Save your June Web password: ${d.generatedPassword}`;
          genPassEl.hidden = false;
        } else {
          genPassEl.hidden = true;
        }
      }
      if (statusEl) statusEl.textContent = 'Waiting for WhatsApp confirmation…';
      if (resBox) resBox.hidden = false;

      let attempts = 0;
      acctPairPollTimer = setInterval(async () => {
        attempts++;
        if (attempts > 55) {
          stopAccountPairPoll();
          if (statusEl) statusEl.textContent = 'Code expired. Request a new code above.';
          return;
        }
        try {
          const pr = await fetch(`/api/hub/pair/${encodeURIComponent(phone)}`, { headers: d.pairToken ? { 'x-pair-token': d.pairToken } : {} });
          const pd = await pr.json().catch(() => null);
          if (pd && (pd.connected || pd.status === 'connected')) {
            stopAccountPairPoll();
            if (genPassEl && pd.generatedPassword) {
              genPassEl.textContent = `Save your June Web password: ${pd.generatedPassword}`;
              genPassEl.hidden = false;
            }
            if (statusEl) statusEl.textContent = 'Connected! Opening chats…';
            window.location.replace(pd.webUrl || d.webUrl || '/chat');
          }
        } catch (_) {}
      }, 2500);
    } catch (_) {
      if (errEl) { errEl.textContent = 'Network error. Please retry.'; errEl.hidden = false; }
    } finally {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Get Pairing Code'; }
    }
  });

  $('acct-pair-copy')?.addEventListener('click', async () => {
    const code = ($('acct-pair-code')?.textContent || '').trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      toast('Pairing code copied');
    } catch (_) {
      toast(code);
    }
  });

  // Settings menu items
  document.querySelectorAll('#settings-menu .settings-item[data-section]').forEach((btn) => {
    btn.addEventListener('click', () => openSection(btn.dataset.section));
  });

  // Log out row -> clean confirmation modal
  $('settings-logout-btn')?.addEventListener('click', () => {
    const m = $('logout-confirm-modal');
    if (m) m.hidden = false;
  });
  $('logout-confirm-no')?.addEventListener('click', () => {
    const m = $('logout-confirm-modal');
    if (m) m.hidden = true;
  });
  $('logout-confirm-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('logout-confirm-modal')) $('logout-confirm-modal').hidden = true;
  });
  $('logout-confirm-yes')?.addEventListener('click', () => {
    const m = $('logout-confirm-modal');
    if (m) m.hidden = true;
    callbacks.onLogout?.();
  });

  // Edit About modal handlers
  $('about-edit-close')?.addEventListener('click', closeAboutModal);
  $('about-edit-cancel')?.addEventListener('click', closeAboutModal);
  $('about-edit-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('about-edit-modal')) closeAboutModal();
  });
  $('about-edit-save')?.addEventListener('click', () => {
    saveAboutText($('about-edit-input')?.value || '');
  });
  $('about-edit-input')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      saveAboutText($('about-edit-input')?.value || '');
    }
  });

  // Hidden avatar file picker
  const avInput = $('settings-avatar-input');
  avInput?.addEventListener('change', async () => {
    const file = avInput.files?.[0];
    avInput.value = '';
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      toast('Please choose an image file');
      return;
    }
    toast('Updating profile photo…');
    try {
      const base64 = await resizeImageToJpegBase64(file);
      await postJson('/api/me/avatar', { data: base64, mime: 'image/jpeg' });
      state.meAvatarVer = Date.now();
      renderAvatarInto($('settings-hero-avatar'), 96);
      if (currentSection === 'profile') renderProfileSection();
      toast('Profile photo updated');
    } catch (err) {
      toast(err.message || 'Could not update profile photo');
    }
  });
}
