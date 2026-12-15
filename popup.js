/**
 * AdSpeed popup. Reads and writes settings in storage.sync and stats in storage.local.
 * The content script reacts to storage changes, so the popup never talks to the page
 * except to ask which show is open (for the per-show pause toggle).
 */
'use strict';

const api = globalThis.browser ?? globalThis.chrome;

const DEFAULT_SETTINGS = {
  enabled: true,
  speed: 16,
  style: 'natural',
  showBadge: true,
  muteAds: false,
  disabledShows: []
};

const STYLE_TEXT = {
  natural: 'Ramps up like holding a speed key, wobbles a little, eases off at the end.',
  max: 'Jumps straight to your chosen speed the moment an ad starts.'
};

const $ = (id) => document.getElementById(id);

const els = {
  panel: document.querySelector('.panel'),
  enabled: $('enabled'),
  speed: $('speed'),
  speedValue: $('speedValue'),
  styleButtons: Array.from(document.querySelectorAll('.segmented button')),
  styleDesc: $('styleDesc'),
  showBadge: $('showBadge'),
  muteAds: $('muteAds'),
  showRow: $('showRow'),
  showName: $('showName'),
  showDisabled: $('showDisabled'),
  timeSaved: $('timeSaved'),
  breaks: $('breaks'),
  reset: $('reset')
};

let settings = { ...DEFAULT_SETTINGS };
let page = null; // { showKey, showLabel } from the active Hotstar tab

/** 0 -> "0m", 42 -> "42s", 754 -> "12m", 6960 -> "1h 56m". */
function formatDuration(totalSec) {
  const s = Math.max(0, Math.round(totalSec || 0));
  if (s < 60) return s === 0 ? '0m' : `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h === 0) return `${m}m`;
  return `${h}h ${m}m`;
}

function renderSpeed(value) {
  const v = Number(value);
  els.speedValue.textContent = `${v}×`;
  els.speed.style.setProperty('--fill', `${((v - 1) / 15) * 100}%`);
}

function renderSettings() {
  els.panel.classList.toggle('off', !settings.enabled);
  els.enabled.checked = !!settings.enabled;
  els.speed.value = settings.speed;
  renderSpeed(settings.speed);
  for (const btn of els.styleButtons) {
    btn.setAttribute('aria-checked', String(btn.dataset.style === settings.style));
  }
  els.styleDesc.textContent = STYLE_TEXT[settings.style] || STYLE_TEXT.natural;
  els.showBadge.checked = !!settings.showBadge;
  els.muteAds.checked = !!settings.muteAds;
  if (page) {
    els.showRow.hidden = false;
    els.showName.textContent = page.showLabel || 'this show';
    els.showName.title = page.showKey;
    els.showDisabled.checked = (settings.disabledShows || []).includes(page.showKey);
  }
}

function renderStats(stats) {
  const s = stats || { timeSavedSec: 0, adBreaks: 0 };
  els.timeSaved.textContent = formatDuration(s.timeSavedSec);
  const n = s.adBreaks || 0;
  els.breaks.textContent = `${n.toLocaleString()} ad break${n === 1 ? '' : 's'} fast-forwarded`;
}

async function save(patch) {
  Object.assign(settings, patch);
  renderSettings();
  try {
    await api.storage.sync.set(patch);
  } catch (err) {
    console.warn('[AdSpeed] save failed', err);
  }
}

async function loadPageInfo() {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id === undefined) return;
    const info = await api.tabs.sendMessage(tab.id, { type: 'adspeed:getPageInfo' });
    if (info && info.showKey) {
      page = info;
      renderSettings();
    }
  } catch {
    // Not a Hotstar tab, or the content script is not loaded yet: hide the per-show toggle.
  }
}

function bind() {
  els.enabled.addEventListener('change', () => save({ enabled: els.enabled.checked }));

  // Live label while dragging; write once on release to stay inside storage.sync quotas.
  els.speed.addEventListener('input', () => renderSpeed(els.speed.value));
  els.speed.addEventListener('change', () => save({ speed: Number(els.speed.value) }));

  for (const btn of els.styleButtons) {
    btn.addEventListener('click', () => save({ style: btn.dataset.style }));
  }
  document.querySelector('.segmented').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const next = settings.style === 'natural' ? 'max' : 'natural';
    save({ style: next });
    els.styleButtons.find((b) => b.dataset.style === next)?.focus();
    e.preventDefault();
  });

  els.showBadge.addEventListener('change', () => save({ showBadge: els.showBadge.checked }));
  els.muteAds.addEventListener('change', () => save({ muteAds: els.muteAds.checked }));

  els.showDisabled.addEventListener('change', () => {
    if (!page) return;
    const list = new Set(settings.disabledShows || []);
    if (els.showDisabled.checked) list.add(page.showKey);
    else list.delete(page.showKey);
    save({ disabledShows: Array.from(list).slice(-200) });
  });

  // Two-step reset so a stray click does not wipe the counter.
  let armed = 0;
  els.reset.addEventListener('click', async () => {
    if (!armed) {
      els.reset.textContent = 'Confirm reset';
      els.reset.classList.add('confirm');
      armed = setTimeout(() => {
        armed = 0;
        els.reset.textContent = 'Reset';
        els.reset.classList.remove('confirm');
      }, 3000);
      return;
    }
    clearTimeout(armed);
    armed = 0;
    els.reset.textContent = 'Reset';
    els.reset.classList.remove('confirm');
    await api.storage.local.set({ stats: { timeSavedSec: 0, adBreaks: 0 } });
  });

  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') {
      for (const [k, { newValue }] of Object.entries(changes)) {
        if (k in DEFAULT_SETTINGS) settings[k] = newValue ?? DEFAULT_SETTINGS[k];
      }
      renderSettings();
    }
    if (area === 'local' && changes.stats) renderStats(changes.stats.newValue);
  });
}

async function init() {
  try {
    const stored = await api.storage.sync.get(DEFAULT_SETTINGS);
    settings = { ...DEFAULT_SETTINGS, ...stored };
    const { stats } = await api.storage.local.get('stats');
    renderStats(stats);
  } catch (err) {
    console.warn('[AdSpeed] load failed', err);
  }
  renderSettings();
  bind();
  loadPageInfo();
}

init();
