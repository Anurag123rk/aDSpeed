/**
 * AdSpeed background script.
 * Runs as a service worker in Chrome and as an event page in Firefox.
 *
 * Jobs:
 *  1. Write default settings on install, keeping any the user already has.
 *  2. Handle the Alt+Shift+A command by flipping `enabled` in storage.sync.
 *     Content scripts and the popup listen to storage changes, so there is nothing to relay.
 *  3. Show "OFF" on the toolbar icon while acceleration is disabled.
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

const DEFAULT_STATS = { timeSavedSec: 0, adBreaks: 0 };

async function ensureDefaults() {
  try {
    const current = await api.storage.sync.get(null);
    const missing = {};
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (!(key in current)) missing[key] = value;
    }
    if (Object.keys(missing).length) await api.storage.sync.set(missing);

    const stats = await api.storage.local.get('stats');
    if (!stats.stats) await api.storage.local.set({ stats: DEFAULT_STATS });
  } catch (err) {
    console.warn('[AdSpeed] could not write defaults', err);
  }
}

async function refreshActionBadge(enabled) {
  try {
    if (enabled === undefined) {
      const { enabled: stored } = await api.storage.sync.get('enabled');
      enabled = stored !== false;
    }
    await api.action.setBadgeText({ text: enabled ? '' : 'OFF' });
    await api.action.setBadgeBackgroundColor({ color: '#5b5b6b' });
  } catch (err) {
    // The action API can be missing on some mobile builds. Not fatal.
  }
}

async function toggleEnabled() {
  try {
    const { enabled } = await api.storage.sync.get('enabled');
    await api.storage.sync.set({ enabled: enabled === false });
  } catch (err) {
    console.warn('[AdSpeed] toggle failed', err);
  }
}

api.runtime.onInstalled.addListener(async () => {
  await ensureDefaults();
  await refreshActionBadge();
});

api.runtime.onStartup?.addListener(() => refreshActionBadge());

api.commands?.onCommand.addListener((command) => {
  if (command === 'toggle-adspeed') toggleEnabled();
});

api.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.enabled) {
    refreshActionBadge(changes.enabled.newValue !== false);
  }
});
