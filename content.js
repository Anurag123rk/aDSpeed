/**
 * AdSpeed content script.
 *
 * Architecture, top to bottom:
 *   CONFIG / DETECTORS : every tunable number and selector. Edit here when Hotstar changes its player.
 *   Settings + stats   : storage.sync (settings) and storage.local (stats, badge position).
 *   Video discovery    : finds the main <video>, including inside open shadow roots.
 *   Ad detection       : layered heuristics that return a list of matched signals.
 *   Speed controller   : Natural ramp or Max jump. Re-applies when the player resets the rate.
 *   Restore            : puts rate, muted and volume back per element when the break ends.
 *   Badge              : draggable on-screen speed chip, shown only during ads.
 *   Main loop          : one interval. Detection is throttled. Every call is wrapped so the player never breaks.
 *
 * Nothing here blocks, cancels or rewrites a network request. The ad media is played start to finish,
 * just with a higher playbackRate.
 */
(() => {
  'use strict';

  if (window.__adspeedLoaded) return;
  window.__adspeedLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;

  /* ------------------------------------------------------------------ */
  /* Debug logging: off unless storage.local.debug === true             */
  /* ------------------------------------------------------------------ */
  // Off in normal use. Turn on from the extension's console with:
  //   (browser || chrome).storage.local.set({ debug: true })
  let DEV = false;
  try {
    api.storage.local.get('debug').then((r) => { DEV = r.debug === true; });
    api.storage.onChanged.addListener((c, area) => {
      if (area === 'local' && c.debug) DEV = c.debug.newValue === true;
    });
  } catch {}
  const log = (...args) => {
    if (DEV) console.debug('[AdSpeed]', ...args);
  };

  /* ------------------------------------------------------------------ */
  /* CONFIG                                                             */
  /* ------------------------------------------------------------------ */
  const CONFIG = {
    tickMs: 100,               // main loop period
    detectMsPlaying: 200,      // detection period while a video plays
    detectMsIdle: 1000,        // detection period otherwise
    enterHits: 2,              // consecutive positive scans before an ad break starts
    exitMisses: 4,             // consecutive negative scans before it ends
    minVideoWidthFrac: 0.3,    // main video must be at least this share of viewport width
    maxAdDuration: 180,        // seconds; a dedicated ad element longer than this is treated as content
    maxRate: 16,               // browsers reject playbackRate above 16
    minCountedSaving: 0.3,     // seconds saved before a break counts in stats
    statsFlushMs: 10000,       // flush stats to storage at most this often during a break
    maxPlayerClimb: 8,         // ancestor levels to climb when looking for the player box
    playerAreaSlack: 1.6,      // player box may be this many times the video's area
    maxCandidates: 400,        // marker elements checked per scan
    detectMsAd: 150,           // detection period during a break (cached hit makes it cheap)
    // Player resets: never fight a rate of 0 (the player is buffering), and re-apply at most this often.
    reapplyMinGapMs: 500,
    maxReapplyPerBreak: 20,
    // Governor: backs the speed off when the machine or the network cannot keep up.
    govMinRate: 2,             // never throttle below this
    govStallMs: 400,           // struggling this long -> lower the cap
    govBackoff: 0.6,           // cap multiplier on each back-off
    govRecoverMs: 2500,        // healthy this long -> raise the cap
    govStep: 1.25,             // cap multiplier on each recovery
    govLagMs: 300,             // a tick arriving this late means the main thread is choking
    // Learning the user's own speed. Players briefly set odd rates (0 while buffering, 1 for ads),
    // so a rate only counts once it is plausible, stable, during smooth content playback.
    userRateMin: 0.5,
    userRateMax: 4,
    userRateStableMs: 1000,
    postAdCooldownMs: 3000,    // ignore rates right after a break while the player settles
    healLowRateMs: 1500,
    // Mute guard. Players often remember mute themselves: when we mute an ad, the player may
    // store "muted" and re-apply it to the show after we unmuted. For this long after each break,
    // any mute the user did not cause (no click/key just before) is undone.
    muteGuardMs: 8000,
    userInputWindowMs: 1200,   // a volume/mute change this soon after a click or key is the user's
    userMuteStableMs: 2000,    // otherwise a mute state must hold this long to count as the user's       // content stuck below userRateMin this long -> put the user's speed back
    maxTextNodes: 2500         // text nodes checked per scan
  };

  /**
   * DETECTORS: the only part you should need to touch when the site changes.
   * Open DevTools on a playing ad, find the "Ad" label or countdown, and add its class or text here.
   * With an unpacked install the console logs which signals matched (filter by "[AdSpeed]").
   */
  const DETECTORS = {
    // Broad CSS prefilter. Each hit is checked against `tokenPattern` before it counts.
    markerSelector: [
      '[class*="ad" i]',
      '[id*="ad" i]',
      '[data-testid*="ad" i]',
      '[data-test*="ad" i]',
      '[aria-label*="ad" i]',
      '[class*="sponsor" i]'
    ].join(','),

    // Run on each class token / id / data-testid. Word-boundary aware so "header", "loading",
    // "shadow" and "download" do not match.
    tokenPattern:
      /(^|[-_])(ad|ads|adv|advert|advertisement|adbreak|adslot|adunit|preroll|midroll|postroll|sponsored|ima-ad)([-_]|$)|^ad[A-Z0-9]|[a-z0-9]Ads?([A-Z0-9]|$)|^Ads?([A-Z0-9]|$)/,

    // Tokens/text that mention ads but are upsell UI ("Go ad-free"), not an ad break.
    excludePattern: /ads?[-\s]?free|no[-\s]?ads|remove[-\s]?ads|without[-\s]?ads/i,

    // aria-label text that marks an ad.
    ariaPattern: /\b(ad|ads|advertisement|sponsored|skip ad)\b/i,

    // Short visible strings inside the player box.
    textPatterns: [
      /^ads?$/i,                                         // "Ad"
      /^ad\s*[·•:|]\s*\S/i,                              // "Ad · 0:15"
      /^ad\s+[-–]\s+\S/i,                               // "Ad - 0:15" (not "Ad-free")
      /\bads?\s*\d+\s*(of|\/)\s*\d+\b/i,                 // "Ad 1 of 2", "Ad 1/3"
      /^ads?\s*\(?\d{1,2}:\d{2}\)?$/i,                   // "Ad 0:12"
      /^advertisement$/i,
      /^sponsored$/i,
      /^skip ads?\b/i,
      /\b(video|content|show|episode|match) will (resume|play|start|continue) (in|after|shortly)\b/i,
      /^(your )?(video|show) (resumes|continues) (in|after)\b/i
    ],

    // Text inside these is ignored: subtitles can say "Ad" too.
    textExcludeSelector:
      '[class*="subtitle" i],[class*="caption" i],[class*="cue" i],[class*="description" i],[class*="synopsis" i]',

    // Elements that, when visible and sized over the video, mean an IMA ad is on screen.
    strongSelectors: [
      '.ima-ad-container video',
      '.ima-ad-container iframe',
      'iframe[src*="imasdk.googleapis.com"]'
    ],

    // Never treat our own UI as an ad marker.
    selfSelector: '#adspeed-badge, #adspeed-toast'
  };

  const DEFAULT_SETTINGS = {
    enabled: true,
    speed: 16,
    style: 'natural',
    showBadge: true,
    muteAds: false,
    disabledShows: []
  };

  /* ------------------------------------------------------------------ */
  /* State                                                              */
  /* ------------------------------------------------------------------ */
  let settings = { ...DEFAULT_SETTINGS };
  let badgePos = null; // { x, y } as fractions of the viewport

  const state = {
    inAd: false,
    accelerating: false,
    adStartWall: 0,
    posHits: 0,
    negHits: 0,
    lastDetect: 0,
    lastSignals: '',
    activeVideo: null,
    contentVideo: null,           // last video seen playing content
    contentRate: 1,               // the user's own speed, learned outside ads
    originals: new Map(),         // video -> { rate, muted, volume } captured on first touch
    expectedRate: new WeakMap(),  // video -> rate we last set (separates our changes from the player's)
    lastMedia: new WeakMap(),     // video -> currentTime at previous tick
    lastTickWall: 0,
    breakSaved: 0,                // seconds saved in the current break
    pendingSaved: 0,              // seconds not yet written to storage
    lastFlush: 0,
    reapplyCount: 0,
    lastReapply: 0,
    cap: 16,                      // governor ceiling for the current break
    learnedCap: 0,                // what this machine sustained last time (0 = unknown)
    stallMs: 0,
    okMs: 0,
    govLastMedia: undefined,
    hit: null,                    // cached detection hit: { label, still: () => boolean }
    rateSeen: { rate: -1, since: 0 },
    lowRateSince: 0,
    adEndedAt: -1e9,
    userMuted: null,              // the user's own mute choice, learned outside ads (null = unknown)
    userVolume: null,
    muteSeen: { muted: null, since: 0 },
    lastUserInput: -1e9,
    weMuted: false,               // we muted something during the current/last break
    preAdMuted: null,             // mute state before this break, the fallback when userMuted is unknown
    muteGuardUntil: 0,
    href: location.href,
    showKey: '',
    videoCacheAt: 0,
    videoCache: [],
    listened: new WeakSet()
  };

  /* ------------------------------------------------------------------ */
  /* Utilities                                                          */
  /* ------------------------------------------------------------------ */
  const safe = (fn, label) => (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      log('error in', label, err);
      return undefined;
    }
  };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  function isVisibleRect(r) {
    return r.width > 1 && r.height > 1 && r.bottom > 0 && r.right > 0 &&
      r.top < innerHeight && r.left < innerWidth;
  }

  function overlaps(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }

  function isShown(el) {
    const r = el.getBoundingClientRect();
    if (!isVisibleRect(r)) return null;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) < 0.05) return null;
    return r;
  }

  /** Stable key for "disable on this show", built from the URL path. */
  function computeShowKey() {
    const parts = location.pathname.split('/').filter(Boolean);
    const kinds = ['shows', 'tv-shows', 'tv', 'movies', 'movie', 'sports', 'kids', 'shorts'];
    const i = parts.findIndex((p) => kinds.includes(p.toLowerCase()));
    if (i >= 0) {
      const slug = parts[i + 1] || '';
      const id = parts[i + 2] && /\d/.test(parts[i + 2]) ? parts[i + 2] : '';
      return `${location.hostname.replace(/^www\./, '')}/${parts[i]}/${slug}${id ? '/' + id : ''}`;
    }
    return `${location.hostname.replace(/^www\./, '')}/${parts.slice(0, 3).join('/')}`;
  }

  function showLabel() {
    const parts = state.showKey.split('/');
    const slug = parts[2] || parts[parts.length - 1] || '';
    return slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) || document.title;
  }

  function showDisabled() {
    return Array.isArray(settings.disabledShows) && settings.disabledShows.includes(state.showKey);
  }

  /* ------------------------------------------------------------------ */
  /* Storage                                                            */
  /* ------------------------------------------------------------------ */
  async function loadSettings() {
    try {
      const stored = await api.storage.sync.get(DEFAULT_SETTINGS);
      settings = { ...DEFAULT_SETTINGS, ...stored };
      settings.speed = clamp(Number(settings.speed) || 16, 1, CONFIG.maxRate);
      const local = await api.storage.local.get(['badgePos', 'learnedCap']);
      badgePos = local.badgePos || null;
      state.learnedCap = Number(local.learnedCap) || 0;
    } catch (err) {
      log('settings load failed, using defaults', err);
    }
  }

  // All stats writes go through one queue so two read-modify-write cycles never interleave.
  let statsQueue = Promise.resolve();

  function commitStats(addBreak) {
    const add = state.pendingSaved;
    state.pendingSaved = 0;
    if (add <= 0 && !addBreak) return;
    const job = async () => {
      try {
        const { stats } = await api.storage.local.get('stats');
        const s = stats || { timeSavedSec: 0, adBreaks: 0 };
        s.timeSavedSec = (s.timeSavedSec || 0) + Math.max(0, add);
        if (addBreak) s.adBreaks = (s.adBreaks || 0) + 1;
        await api.storage.local.set({ stats: s });
      } catch (err) {
        state.pendingSaved += add; // retried on the next commit
        log('stats write failed', err);
      }
    };
    statsQueue = statsQueue.then(job, job);
  }

  function flushStats(force) {
    const now = performance.now();
    if (!force && now - state.lastFlush < CONFIG.statsFlushMs) return;
    state.lastFlush = now;
    commitStats(false);
  }

  /* ------------------------------------------------------------------ */
  /* Video discovery                                                    */
  /* ------------------------------------------------------------------ */
  function collectVideos() {
    const now = performance.now();
    if (now - state.videoCacheAt < 500 && state.videoCache.every((v) => v.isConnected)) {
      return state.videoCache;
    }
    let videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) {
      // Fallback for players that live in open shadow roots.
      const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
      let n = 0;
      for (let el = walker.nextNode(); el && n < 20000; el = walker.nextNode(), n++) {
        if (el.shadowRoot) videos.push(...el.shadowRoot.querySelectorAll('video'));
      }
    }
    state.videoCache = videos;
    state.videoCacheAt = now;
    videos.forEach(attachVideoListeners);
    return videos;
  }

  function isPlaying(v) {
    return !v.paused && !v.ended && v.readyState >= 2;
  }

  /** The largest visible video, preferring one that is playing. */
  function findActiveVideo() {
    const minWidth = document.fullscreenElement ? 0 : innerWidth * CONFIG.minVideoWidthFrac;
    let best = null;
    let bestScore = 0;
    for (const v of collectVideos()) {
      const r = v.getBoundingClientRect();
      if (!isVisibleRect(r) || r.width < minWidth) continue;
      const score = r.width * r.height * (isPlaying(v) ? 4 : 1);
      if (score > bestScore) {
        best = v;
        bestScore = score;
      }
    }
    return best;
  }

  function attachVideoListeners(v) {
    if (state.listened.has(v)) return;
    state.listened.add(v);
    v.addEventListener('ratechange', safe(() => onRateChange(v), 'ratechange'), { passive: true });
    const wake = safe(() => {
      state.lastDetect = 0; // scan on the next tick
    }, 'wake');
    ['play', 'playing', 'loadedmetadata', 'durationchange', 'emptied', 'ended'].forEach((ev) =>
      v.addEventListener(ev, wake, { passive: true })
    );
  }

  function onRateChange(v) {
    const expected = state.expectedRate.get(v);
    const actual = v.playbackRate;
    if (state.accelerating && state.originals.has(v)) {
      // Rate changes during an ad are handled, throttled, from the tick. Never synchronously
      // here: answering every player reset instantly is what caused the freeze-and-max-CPU loop.
      return;
    }
    if (state.inAd) return; // ad playing but we are not driving it: not the user's speed
    if (expected !== undefined && Math.abs(actual - expected) < 0.01) {
      state.expectedRate.delete(v); // the echo of our own restore
    }
    // The user's speed is learned in the tick, from stable rates only (see learnContentRate).
    // Learning from single events is what once turned a buffering 0 into a 0.25x "user speed".
  }

  /* ------------------------------------------------------------------ */
  /* Ad detection                                                       */
  /* ------------------------------------------------------------------ */

  /** Highest ancestor that is still roughly the size of the video: the player box with its overlays. */
  function playerRoot(video) {
    const vr = video.getBoundingClientRect();
    const vArea = Math.max(1, vr.width * vr.height);
    let root = video.parentElement || video;
    let el = root;
    for (let i = 0; i < CONFIG.maxPlayerClimb && el && el !== document.body; i++) {
      const r = el.getBoundingClientRect();
      if (r.width * r.height > vArea * CONFIG.playerAreaSlack) break;
      root = el;
      el = el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null);
    }
    return root;
  }

  function tokensOf(el) {
    const out = [];
    const cls = typeof el.className === 'string' ? el.className : el.getAttribute('class') || '';
    if (cls) out.push(...cls.split(/\s+/));
    if (el.id) out.push(el.id);
    const tid = el.getAttribute('data-testid') || el.getAttribute('data-test');
    if (tid) out.push(...tid.split(/\s+/));
    return out;
  }

  function shownOver(el, vr) {
    if (!el || !el.isConnected || el.closest(DETECTORS.selfSelector)) return false;
    const r = isShown(el);
    return !!(r && overlaps(r, vr));
  }

  function markerSignal(root, vr) {
    const candidates = root.querySelectorAll(DETECTORS.markerSelector);
    const limit = Math.min(candidates.length, CONFIG.maxCandidates);
    for (let i = 0; i < limit; i++) {
      const el = candidates[i];
      if (el.closest(DETECTORS.selfSelector)) continue;
      const tokens = tokensOf(el);
      if (tokens.some((t) => DETECTORS.excludePattern.test(t))) continue;
      const tokenHit = tokens.some((t) => DETECTORS.tokenPattern.test(t));
      const aria = el.getAttribute('aria-label');
      const ariaHit = aria ? DETECTORS.ariaPattern.test(aria) && !DETECTORS.excludePattern.test(aria) : false;
      if (!tokenHit && !ariaHit) continue;
      const r = isShown(el);
      if (r && overlaps(r, vr)) {
        return {
          label: tokenHit ? `class:${tokens.find((t) => DETECTORS.tokenPattern.test(t))}` : `aria:${aria}`,
          still: (vr2) => shownOver(el, vr2)
        };
      }
    }
    return null;
  }

  function textSignal(root, vr) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n = 0;
    for (let node = walker.nextNode(); node && n < CONFIG.maxTextNodes; node = walker.nextNode(), n++) {
      const text = node.nodeValue.trim();
      if (text.length < 2 || text.length > 60) continue;
      if (DETECTORS.excludePattern.test(text)) continue;
      if (!DETECTORS.textPatterns.some((re) => re.test(text))) continue;
      const parent = node.parentElement;
      if (!parent || parent.closest(DETECTORS.selfSelector) || parent.closest(DETECTORS.textExcludeSelector)) continue;
      const r = isShown(parent);
      if (r && overlaps(r, vr)) {
        return {
          label: `text:${text}`,
          still: (vr2) => node.isConnected && DETECTORS.textPatterns.some((re) => re.test(node.nodeValue.trim())) && shownOver(parent, vr2)
        };
      }
    }
    return null;
  }

  function strongSignal(vr) {
    for (const sel of DETECTORS.strongSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        const r = isShown(el);
        if (r && r.width > 100 && r.height > 50 && overlaps(r, vr)) {
          if (el.tagName === 'VIDEO' && !isPlaying(el)) continue;
          return `strong:${sel}`;
        }
      }
    }
    return null;
  }

  /** A short video playing on top of a paused, larger one: a separate ad element. */
  function overlayVideoSignal(active) {
    if (!isPlaying(active) || !isFinite(active.duration) || active.duration > CONFIG.maxAdDuration) return null;
    const ar = active.getBoundingClientRect();
    for (const other of collectVideos()) {
      if (other === active) continue;
      const r = other.getBoundingClientRect();
      if (!isVisibleRect(r) || !overlaps(r, ar)) continue;
      if (other.paused && (!isFinite(other.duration) || other.duration > active.duration * 3)) {
        return 'overlay-video';
      }
    }
    return null;
  }

  function detectAd(video) {
    const vr = video.getBoundingClientRect();
    // Cheap path: the element that matched last time is still there and still says "Ad".
    if (state.hit) {
      if (state.hit.still(vr)) return [state.hit.label];
      state.hit = null;
    }
    const root = playerRoot(video);
    const signals = [];
    const m = markerSignal(root, vr);
    if (m) {
      signals.push(m.label);
      state.hit = m;
    }
    const t = m ? null : textSignal(root, vr);
    if (t) {
      signals.push(t.label);
      state.hit = t;
    }
    const s = strongSignal(vr);
    if (s) signals.push(s);
    const o = overlayVideoSignal(video);
    if (o) signals.push(o);
    return signals;
  }

  /* ------------------------------------------------------------------ */
  /* Speed control                                                      */
  /* ------------------------------------------------------------------ */
  function applyRate(v, rate) {
    const r = clamp(rate, 0.0625, CONFIG.maxRate);
    if (state.accelerating) state.expectedRate.set(v, r);
    if (Math.abs(v.playbackRate - r) < 0.01) return;
    state.expectedRate.set(v, r);
    try {
      v.playbackRate = r;
    } catch (err) {
      log('playbackRate rejected', r, err);
    }
  }

  function canAccelerate(v) {
    if (!settings.enabled || showDisabled()) return false;
    // Live streams with server-side ads: speeding up just hits the live edge. Leave them alone.
    if (!isFinite(v.duration) || v.duration > 1e6) return false;
    return true;
  }

  /** Remember how a video was set before we touched it. */
  function captureOriginal(v) {
    if (state.originals.has(v)) return;
    const isContentEl = v === state.contentVideo;
    state.originals.set(v, {
      rate: isContentEl ? state.contentRate : sanitizeRate(v.playbackRate),
      muted: state.userMuted ?? v.muted,
      volume: state.userVolume ?? v.volume
    });
    if (state.preAdMuted === null) state.preAdMuted = state.originals.get(v).muted;
  }

  const plausibleUserRate = (r) => r >= CONFIG.userRateMin && r <= CONFIG.userRateMax;
  const sanitizeRate = (r) => (plausibleUserRate(r) ? r : 1);

  /** Outside ads: adopt a rate as the user's speed only after it holds steady during smooth playback. */
  function learnContentRate(v, now) {
    const r = v.playbackRate;
    if (Math.abs(r - state.rateSeen.rate) > 0.01) {
      state.rateSeen = { rate: r, since: now };
      return;
    }
    if (now - state.adEndedAt < CONFIG.postAdCooldownMs) return;
    if (v.readyState < 3 || !plausibleUserRate(r)) return;
    if (now - state.rateSeen.since >= CONFIG.userRateStableMs && Math.abs(state.contentRate - r) > 0.01) {
      state.contentRate = r;
      log('user speed learned', r);
    }
  }

  /** Safety net: content crawling below 0.5x is never what the user wants. Put their speed back. */
  function healContentRate(v, now) {
    const r = v.playbackRate;
    if (r > 0 && r < CONFIG.userRateMin && !v.paused) {
      if (!state.lowRateSince) state.lowRateSince = now;
      if (now - state.lowRateSince >= CONFIG.healLowRateMs) {
        log('content stuck at', r, '- restoring', state.contentRate);
        state.lowRateSince = 0;
        applyRate(v, sanitizeRate(state.contentRate));
      }
    } else {
      state.lowRateSince = 0;
    }
  }

  const recentUserInput = (now) => now - state.lastUserInput < CONFIG.userInputWindowMs;

  /** Outside ads: learn whether the user wants sound. A change right after a click/key counts at once. */
  function learnUserMute(v, now) {
    if (v.muted !== state.muteSeen.muted) state.muteSeen = { muted: v.muted, since: now };
    if (recentUserInput(now)) {
      state.userMuted = v.muted;
      if (v.volume > 0) state.userVolume = v.volume;
      return;
    }
    if (now < state.muteGuardUntil) return; // the player may still be re-applying ad state
    if (now - state.muteSeen.since >= CONFIG.userMuteStableMs) {
      state.userMuted = v.muted;
      if (v.volume > 0) state.userVolume = v.volume;
    }
  }

  /** After a break we muted: undo a mute the user did not ask for (the player re-applying our ad mute). */
  function guardMute(v, now) {
    if (!state.weMuted || now >= state.muteGuardUntil || (state.userMuted ?? state.preAdMuted) !== false) return;
    if (recentUserInput(now)) return; // the user is touching the controls: leave it
    let fixed = false;
    if (v.muted) {
      v.muted = false;
      fixed = true;
    }
    if (v.volume === 0 && state.userVolume) {
      v.volume = state.userVolume;
      fixed = true;
    }
    if (fixed) log('player re-muted the show after the ad; unmuted');
  }

  function targetRate(v) {
    const target = clamp(settings.speed, 1, CONFIG.maxRate);
    if (settings.style !== 'natural' || target <= 1) return target;

    const t = (performance.now() - state.adStartWall) / 1000;

    // Ramp: like holding a speed key, 1.2 s at low targets up to 2.2 s at 16x.
    const rampDur = 1.2 + (target / 16);
    const p = easeInOutCubic(clamp(t / rampDur, 0, 1));
    let r = 1 + (target - 1) * p;

    // Wobble: two out-of-phase sines, about ±6 %, faded in with the ramp.
    const wobble = Math.sin(t * 2.1) * 0.04 + Math.sin(t * 5.3 + 1.3) * 0.02;
    r *= 1 + wobble * p;

    // Ease off near the end, only when the element is clearly a single ad with a known length.
    if (isFinite(v.duration) && v.duration <= CONFIG.maxAdDuration) {
      const remaining = v.duration - v.currentTime;
      const easeWindow = clamp(target * 0.25, 1, 4); // media seconds
      const floor = Math.min(target, 2);
      if (remaining >= 0 && remaining < easeWindow) {
        const k = easeInOutCubic(clamp(remaining / easeWindow, 0, 1));
        r = floor + (r - floor) * k;
      }
    }
    return clamp(r, 1, CONFIG.maxRate);
  }

  function accelerate(v, now) {
    captureOriginal(v);
    if (settings.muteAds && !v.muted) {
      v.muted = true;
      state.weMuted = true;
    }
    if (!settings.muteAds) {
      const orig = state.originals.get(v);
      if (orig && v.muted !== orig.muted) v.muted = orig.muted; // mute toggled off mid-ad
    }
    const desired = Math.min(targetRate(v), state.cap);
    const cur = v.playbackRate;
    const expected = state.expectedRate.get(v);
    const canReapply = state.reapplyCount < CONFIG.maxReapplyPerBreak && now - state.lastReapply >= CONFIG.reapplyMinGapMs;
    if (cur === 0) {
      // Player paused the clock to buffer. Leave it, except to hand it a lower speed once the
      // governor has cut the cap, so it resumes at something this machine can sustain.
      if (expected !== undefined && desired < expected - 0.05 && canReapply) {
        state.reapplyCount++;
        state.lastReapply = now;
        applyRate(v, desired);
      }
    } else if (expected !== undefined && Math.abs(cur - expected) > 0.05) {
      // The player set its own rate. Take it back, but slowly, and give up if it keeps insisting.
      if (canReapply) {
        state.reapplyCount++;
        state.lastReapply = now;
        applyRate(v, desired);
        if (state.reapplyCount === CONFIG.maxReapplyPerBreak) log('player keeps resetting the rate; leaving it alone this break');
      }
    } else if (Math.abs(cur - desired) > (settings.style === 'natural' ? 0.2 : 0.01)) {
      applyRate(v, desired); // the 0.2 dead-band keeps Natural from firing ratechange every tick
    }

    // Time saved = media time advanced minus wall time spent.
    const prevMedia = state.lastMedia.get(v);
    const wall = state.lastTickWall ? (now - state.lastTickWall) / 1000 : 0;
    if (prevMedia !== undefined && wall > 0 && !v.paused) {
      const media = v.currentTime - prevMedia;
      // Ignore seeks and source swaps: a real tick advances at most maxRate * wall.
      if (media > 0 && media <= wall * (CONFIG.maxRate + 1) + 0.25) {
        const saved = Math.max(0, media - wall);
        state.breakSaved += saved;
        state.pendingSaved += saved;
      }
    }
    state.lastMedia.set(v, v.currentTime);
    updateBadge(v.playbackRate);
  }

  function bufferedAhead(v) {
    const b = v.buffered;
    const t = v.currentTime;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) <= t + 0.25 && b.end(i) >= t) return b.end(i) - t;
    }
    return 0;
  }

  /**
   * Speed governor. 16x means the browser must download and decode 16 seconds of video every
   * second. Many laptops and connections cannot, so the player stalls and the CPU pegs.
   * Each tick: if playback is stuck, the player zeroed the rate, or our own timer is running late
   * (main thread overloaded), lower the cap. After a healthy stretch, raise it again.
   */
  function govern(v, gapMs) {
    const media = v.currentTime;
    const progressed = state.govLastMedia === undefined || media > state.govLastMedia + 0.005;
    state.govLastMedia = media;
    const nearEnd = isFinite(v.duration) && v.duration - media < 1.5;
    const lagging = document.visibilityState === 'visible' && gapMs > CONFIG.govLagMs;
    const struggling = !v.paused && !nearEnd &&
      (v.playbackRate === 0 || v.readyState < 3 || !progressed || lagging);

    if (struggling) {
      state.stallMs += gapMs;
      state.okMs = 0;
    } else {
      state.okMs += gapMs;
      state.stallMs = Math.max(0, state.stallMs - gapMs);
    }

    if (state.stallMs >= CONFIG.govStallMs && state.cap > CONFIG.govMinRate) {
      state.cap = Math.max(CONFIG.govMinRate, Math.floor(state.cap * CONFIG.govBackoff));
      state.stallMs = 0;
      state.okMs = 0;
      state.learnedCap = state.cap;
      api.storage.local.set({ learnedCap: state.cap }).catch?.(() => {});
      log('struggling, speed cap ->', state.cap, { readyState: v.readyState, ahead: bufferedAhead(v).toFixed(1), lagging });
    } else if (state.okMs >= CONFIG.govRecoverMs && state.cap < settings.speed &&
               (bufferedAhead(v) > Math.max(2, state.cap * 0.5) || nearEnd)) {
      state.cap = Math.min(settings.speed, Math.ceil(state.cap * CONFIG.govStep));
      state.okMs = 0;
      state.learnedCap = state.cap;
      api.storage.local.set({ learnedCap: state.cap }).catch?.(() => {});
      log('healthy, speed cap ->', state.cap);
    }
  }

  function restoreAll() {
    for (const [v, orig] of state.originals) {
      if (!v.isConnected) continue;
      orig.rate = sanitizeRate(orig.rate);
      try {
        if (Math.abs(v.playbackRate - orig.rate) > 0.01) {
          state.expectedRate.set(v, orig.rate);
          v.playbackRate = orig.rate;
        } else {
          state.expectedRate.delete(v);
        }
        v.muted = orig.muted;
        v.volume = orig.volume;
      } catch (err) {
        log('restore failed', err);
      }
    }
    // If content resumed in an element we never touched and the player reset its rate, put the user's speed back.
    const v = state.contentVideo;
    if (v && v.isConnected && !state.originals.has(v) && v.playbackRate > 0 &&
        Math.abs(v.playbackRate - state.contentRate) > 0.01) {
      applyRate(v, sanitizeRate(state.contentRate));
    }
    state.originals.clear();
    if (state.weMuted) state.muteGuardUntil = performance.now() + CONFIG.muteGuardMs;
  }

  /* ------------------------------------------------------------------ */
  /* Ad break lifecycle                                                 */
  /* ------------------------------------------------------------------ */
  function enterAd(signals) {
    state.inAd = true;
    state.adStartWall = performance.now();
    state.breakSaved = 0;
    state.reapplyCount = 0;
    state.lastReapply = 0;
    state.weMuted = false;
    state.preAdMuted = null;
    state.lastMedia = new WeakMap(); // no carry-over from the previous break
    // Start from what this machine managed last time, one step higher so it can find its limit again.
    const target = clamp(settings.speed, 1, CONFIG.maxRate);
    state.cap = state.learnedCap ? Math.min(target, Math.ceil(state.learnedCap * CONFIG.govStep)) : target;
    state.stallMs = 0;
    state.okMs = 0;
    state.govLastMedia = undefined;
    log('ad break started', signals);
  }

  function exitAd(reason) {
    if (!state.inAd) return;
    log('ad break ended', reason, `saved ${state.breakSaved.toFixed(1)}s`, `player resets: ${state.reapplyCount}`);
    const counted = state.breakSaved >= CONFIG.minCountedSaving;
    state.inAd = false;
    state.adEndedAt = performance.now();
    state.accelerating = false;
    restoreAll();
    hideBadge();
    commitStats(counted);
    state.breakSaved = 0;
  }

  /* ------------------------------------------------------------------ */
  /* Badge                                                              */
  /* ------------------------------------------------------------------ */
  let badgeEl = null;
  let badgeRateEl = null;

  function badgeHost() {
    const fs = document.fullscreenElement;
    // A <video> cannot hold children, so fall back to the body in that case.
    return fs && fs.tagName !== 'VIDEO' ? fs : document.body;
  }

  function ensureBadge() {
    if (badgeEl) {
      const host = badgeHost();
      if (badgeEl.parentNode !== host) host.appendChild(badgeEl);
      return badgeEl;
    }
    badgeEl = document.createElement('div');
    badgeEl.id = 'adspeed-badge';
    badgeEl.setAttribute('role', 'status');
    badgeEl.title = 'AdSpeed: drag to move';
    badgeEl.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5.5v13l8.5-6.5L3 5.5zm9 0v13l8.5-6.5L12 5.5z"/></svg>' +
      '<span class="adspeed-rate">16×</span><span class="adspeed-label">AD</span>';
    badgeRateEl = badgeEl.querySelector('.adspeed-rate');
    positionBadge();
    makeDraggable(badgeEl);
    badgeHost().appendChild(badgeEl);
    return badgeEl;
  }

  function positionBadge() {
    if (!badgeEl) return;
    if (badgePos && typeof badgePos.x === 'number') {
      const w = badgeEl.offsetWidth || 90;
      const h = badgeEl.offsetHeight || 34;
      badgeEl.style.left = clamp(badgePos.x * innerWidth, 4, innerWidth - w - 4) + 'px';
      badgeEl.style.top = clamp(badgePos.y * innerHeight, 4, innerHeight - h - 4) + 'px';
      badgeEl.style.right = 'auto';
    } else {
      badgeEl.style.left = 'auto';
      badgeEl.style.right = '20px';
      badgeEl.style.top = '20px';
    }
  }

  function makeDraggable(el) {
    let start = null;
    el.addEventListener('pointerdown', (e) => {
      const r = el.getBoundingClientRect();
      start = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      el.setPointerCapture(e.pointerId);
      el.classList.add('adspeed-dragging');
      e.preventDefault();
      e.stopPropagation(); // keep the player from toggling play/pause
    });
    el.addEventListener('pointermove', (e) => {
      if (!start) return;
      const x = clamp(e.clientX - start.dx, 4, innerWidth - el.offsetWidth - 4);
      const y = clamp(e.clientY - start.dy, 4, innerHeight - el.offsetHeight - 4);
      el.style.left = x + 'px';
      el.style.top = y + 'px';
      el.style.right = 'auto';
    });
    const end = (e) => {
      if (!start) return;
      start = null;
      el.classList.remove('adspeed-dragging');
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {}
      const r = el.getBoundingClientRect();
      badgePos = { x: r.left / innerWidth, y: r.top / innerHeight };
      api.storage.local.set({ badgePos }).catch?.(() => {});
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('click', (e) => e.stopPropagation());
  }

  function updateBadge(rate) {
    if (!settings.showBadge) {
      hideBadge();
      return;
    }
    const el = ensureBadge();
    const shown = rate >= 9.95 ? Math.round(rate) : Math.round(rate * 10) / 10;
    const text = rate === 0 ? '…' : `${shown}×`; // 0 = player is buffering
    if (badgeRateEl.textContent !== text) badgeRateEl.textContent = text;
    if (!el.classList.contains('adspeed-visible')) {
      positionBadge();
      el.classList.add('adspeed-visible');
    }
  }

  function hideBadge() {
    if (badgeEl) badgeEl.classList.remove('adspeed-visible');
  }

  /** Small toast for the keyboard shortcut. */
  let toastTimer = 0;
  function toast(text) {
    if (document.visibilityState !== 'visible') return;
    let el = document.getElementById('adspeed-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'adspeed-toast';
    }
    badgeHost().appendChild(el);
    el.textContent = text;
    el.classList.add('adspeed-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('adspeed-visible'), 1600);
  }

  /* ------------------------------------------------------------------ */
  /* Main loop                                                          */
  /* ------------------------------------------------------------------ */
  function onNavigation() {
    state.href = location.href;
    state.showKey = computeShowKey();
    state.videoCacheAt = 0;
    if (state.inAd) exitAd('navigation');
    log('page', state.showKey);
  }

  const tick = safe(() => {
    const now = performance.now();
    if (location.href !== state.href) onNavigation();

    const video = findActiveVideo();
    state.activeVideo = video;

    if (!video) {
      if (state.inAd) exitAd('video gone');
      state.lastTickWall = now;
      return;
    }

    // During a break, scan every tick so speed is released the moment the ad UI disappears.
    const period = state.inAd ? CONFIG.detectMsAd : isPlaying(video) ? CONFIG.detectMsPlaying : CONFIG.detectMsIdle;
    if (now - state.lastDetect >= period) {
      state.lastDetect = now;
      const signals = detectAd(video);
      const key = signals.join(' | ');
      if (key !== state.lastSignals) {
        log(signals.length ? 'signals: ' + key : 'no ad signals');
        state.lastSignals = key;
      }
      if (signals.length) {
        state.posHits++;
        state.negHits = 0;
        if (!state.inAd && state.posHits >= CONFIG.enterHits) enterAd(signals);
      } else {
        state.negHits++;
        state.posHits = 0;
        if (state.inAd && state.negHits >= CONFIG.exitMisses) exitAd('signals cleared');
      }
    }

    if (state.inAd) {
      // Release speed on the FIRST negative scan; the break itself only ends after exitMisses.
      // If one <video> carries both ad and content, waiting would play content at 16x.
      if (state.negHits === 0 && canAccelerate(video)) {
        state.accelerating = true;
        govern(video, state.lastTickWall ? Math.min(now - state.lastTickWall, 2000) : CONFIG.tickMs);
        accelerate(video, now);
        flushStats(false);
      } else if (state.accelerating) {
        // Ad UI gone, turned off mid-ad, or the show was disabled: hand control back now.
        state.accelerating = false;
        restoreAll();
        hideBadge();
        state.lastMedia = new WeakMap(); // no time-saved credit across the gap
      } else {
        guardMute(video, now); // released inside a break (ad UI flicker): keep the show audible
      }
    } else {
      // Outside ads, learn which element holds content and at what speed the user watches it.
      if (isPlaying(video)) {
        state.contentVideo = video;
        learnContentRate(video, now);
      }
      if (video === state.contentVideo) healContentRate(video, now);
      learnUserMute(video, now);
      guardMute(video, now);
    }

    state.lastTickWall = now;
  }, 'tick');

  /* ------------------------------------------------------------------ */
  /* Wiring                                                             */
  /* ------------------------------------------------------------------ */
  function wireStorage() {
    api.storage.onChanged.addListener(
      safe((changes, area) => {
        if (area === 'sync') {
          for (const [k, { newValue }] of Object.entries(changes)) {
            if (k in DEFAULT_SETTINGS) settings[k] = newValue ?? DEFAULT_SETTINGS[k];
          }
          settings.speed = clamp(Number(settings.speed) || 16, 1, CONFIG.maxRate);
          if (changes.enabled) toast(settings.enabled ? 'AdSpeed on' : 'AdSpeed off');
          if (changes.showBadge && !settings.showBadge) hideBadge();
        }
        if (area === 'local' && changes.badgePos) {
          badgePos = changes.badgePos.newValue || null;
          positionBadge();
        }
      }, 'storage.onChanged')
    );
  }

  function wireMessages() {
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'adspeed:getPageInfo') {
        sendResponse({
          showKey: state.showKey,
          showLabel: showLabel(),
          inAd: state.inAd,
          disabled: showDisabled()
        });
      }
      return false;
    });
  }

  function wireDom() {
    // Only real (trusted) input counts as the user's intent. Capture phase so the player cannot swallow it.
    const markInput = (e) => {
      if (e.isTrusted && !(e.target && e.target.closest && e.target.closest(DETECTORS.selfSelector))) {
        state.lastUserInput = performance.now();
      }
    };
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((ev) =>
      window.addEventListener(ev, markInput, { capture: true, passive: true })
    );

    // New players arrive with SPA navigation: drop the video cache and scan soon.
    let pending = false;
    const mo = new MutationObserver(() => {
      if (pending) return;
      pending = true;
      setTimeout(() => {
        pending = false;
        state.videoCacheAt = 0;
        if (performance.now() - state.lastDetect > CONFIG.detectMsPlaying) state.lastDetect = 0;
      }, 150);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener('popstate', () => setTimeout(tick, 0));
    document.addEventListener('fullscreenchange', safe(() => {
      if (badgeEl) {
        badgeHost().appendChild(badgeEl);
        positionBadge();
      }
    }, 'fullscreenchange'));
    window.addEventListener('resize', safe(positionBadge, 'resize'), { passive: true });
    window.addEventListener('pagehide', () => {
      if (state.inAd) exitAd('pagehide');
      flushStats(true);
    });
  }

  async function init() {
    try {
      await loadSettings();
      state.showKey = computeShowKey();
      wireStorage();
      wireMessages();
      wireDom();
      setInterval(tick, CONFIG.tickMs);
      log('ready on', state.showKey, settings);
    } catch (err) {
      log('init failed', err);
    }
  }

  init();
})();
