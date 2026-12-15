# AdSpeed

Unofficial. Not affiliated with or endorsed by JioStar or JioHotstar.

AdSpeed plays JioHotstar ads at up to 16× instead of blocking them. When the ad break ends, it puts your playback speed, mute state and volume back.

It blocks no requests and rewrites no network traffic. The ad media plays from start to finish, just faster.

## Install

### Chrome, Edge, Brave (desktop)
1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder (the one holding `manifest.json`).
3. Pin AdSpeed from the puzzle-piece menu.

### Firefox 121+ (desktop and Android)
1. Open `about:debugging#/runtime/this-firefox` and click **Load Temporary Add-on…**.
2. Pick `manifest.json`. A temporary add-on lasts until Firefox restarts. To keep it, sign it through addons.mozilla.org as an unlisted add-on.
3. Firefox treats MV3 host access as opt-in. Open the add-on's **Permissions** tab and allow the Hotstar sites, or click the extension icon on Hotstar and grant access.

Firefox mutes audio above 4× on its own. That is browser behavior, not a bug.

**Mobile:** Chrome on Android has no extensions. Firefox for Android and Kiwi/Lemur-type Chromium browsers can load it. The badge supports touch dragging.

## Use

| Control | What it does |
|---|---|
| Master switch (top right) | Turns acceleration on or off. **Alt+Shift+A** does the same anywhere. While off, the toolbar icon shows `OFF`. |
| Ad speed | 1× to 16×. 16× is the browser ceiling for `playbackRate`. |
| Speed style | **Natural** ramps up over 1–2 s, wobbles about ±6 %, and eases off in the last few seconds of the ad. **Max** jumps straight to the target. |
| Show on-screen badge | A small `16× AD` chip that shows only during ads. Drag it anywhere. The position is saved. |
| Mute ads while fast | Mutes during the break, then restores your previous mute state. |
| Pause on *this show* | Shown when the active tab is a Hotstar title. It stops acceleration for that show only. |
| Time saved / Reset | Total wall-clock time saved and the number of breaks. Reset asks for a second click. |

You can change the shortcut at `chrome://extensions/shortcuts` or in Firefox under **Manage Extension Shortcuts**.

## How it works

```
content.js
 ├─ CONFIG / DETECTORS   every selector, pattern and threshold in one place
 ├─ video discovery      largest visible <video>, including open shadow roots
 ├─ ad detection         4 independent signals, debounced (2 hits in, 4 misses out)
 ├─ speed controller     Natural ramp or Max, re-applied when the player resets the rate
 ├─ restore              per-element rate / muted / volume captured on first touch
 ├─ badge + toast        draggable chip, follows fullscreen
 └─ main loop            100 ms tick, detection every 200 ms while playing, all in try/catch
background.js            default settings, Alt+Shift+A, toolbar OFF badge
popup.*                  settings UI, storage.sync for settings, storage.local for stats
```

**Detection signals.** Any one of them, seen on two scans in a row, starts a break:
1. **Class, id or test-id markers** inside the player box, such as `ad-badge`, `adContainer`, `ima-ad-container` or `preroll`. Matching respects word boundaries, so `header`, `loading` and `download` don't match. Upsell UI such as "Go Ad-Free" is excluded.
2. **Short visible text** over the video: `Ad`, `Ad · 0:15`, `Ad 1 of 2`, `Advertisement`, `Skip ad`, `Your video will resume in…`. Subtitles are ignored.
3. **Google IMA** ad video or iframe sized over the player.
4. **A separate short video** playing on top of a paused content video.

**Time saved.** On each tick during a break, this is media time advanced minus wall time spent. Seeks and source swaps are filtered out. A break counts once it saves 0.3 s or more.

**Live streams** report `duration = Infinity`, and their ads are spliced in server-side. Speeding them up just jumps to the live edge, so AdSpeed leaves live ads alone.

**Speed governor.** 16× means the browser has to download and decode 16 seconds of video every second, and most laptops and connections can't. When the player stalls, sets the rate to 0 to buffer, or the page's own timer runs late (CPU overloaded), AdSpeed cuts the speed to 60 %. After 2.5 s of smooth playback it steps back up by 25 %. The level it settles on is remembered for the next break. It never fights a player that is buffering, and it re-applies the speed at most twice a second and 20 times per break. The console logs `speed cap -> N` whenever this kicks in.

**Release is immediate.** Speed drops back on the first scan without ad signals, within about 100 ms. The break is only closed and counted after 4 misses, so a flickering "Ad" label doesn't split one break into several.

**Natural ease-off** needs to know how long the ad is. That works when the ad has its own `<video>` (180 s or shorter). When one element plays both ad and content, the length isn't known, so Natural ramps and wobbles but holds speed to the end.

**Your own speed.** If you watch at 1.25×, AdSpeed learns that outside ads and restores it after each break, even when the player reset it to 1×.

## When detection stops working

The detectors are heuristics. **They have not been checked against the live Hotstar player**, because that needs a logged-in account. Expect to tune them once.

1. Turn on logging. Open the extension's console (Chrome: `chrome://extensions` → AdSpeed → *service worker*; Firefox: `about:debugging` → AdSpeed → *Inspect*) and run `(globalThis.browser || chrome).storage.local.set({ debug: true })`.
2. Play something with ads. Open DevTools → Console and filter by `[AdSpeed]`. You'll see `signals: …` when a break is detected and `no ad signals` otherwise.
3. If nothing fires during an ad, right-click the "Ad" label or countdown → **Inspect**. Copy its class name or text into `DETECTORS` at the top of `content.js`, by adding to `tokenPattern`, `textPatterns` or `strongSelectors`.
4. If it fires during normal content, the log line names the matching class or text. Add it to `excludePattern` or `textExcludeSelector`.
5. Reload the extension and the tab.

### Offline test

`tools/test/harness.html` runs `content.js` against a fake player, using a storage stub and a silent WAV. `node tools/test/run.mjs` drives it in headless Chrome and prints the rate, mute and badge state on a timeline. It covers two ad breaks, the player resetting the rate mid-ad, switching style and speed, turning the extension off mid-ad, and the "Go Ad-Free" false positive. Re-run it after editing the detectors.

## Honest caveats

- **"Ads still count" isn't guaranteed.** The ad's own tracking events fire as its media plays, but they fire up to 16× sooner than normal. Hotstar or its ad partners could detect that from timestamps, from `playbackRate`, or from the session as a whole. They could ignore those impressions, or flag the account. AdSpeed is far less visible than a network blocker, but it is not invisible. Use it knowing that.
- Speeding up ads may conflict with Hotstar's terms of use.
- A player redesign can break detection until `DETECTORS` is updated (see above).

## Privacy

There is no telemetry, analytics or remote code, and the extension makes zero network requests. Settings live in `storage.sync`, so they follow your browser profile. Stats and the badge position live in `storage.local`. The only permission requested is `storage`, plus access to `hotstar.com`, `jiohotstar.com` and `jiocinema.com` pages.

## Files

```
manifest.json      MV3; service_worker for Chrome, scripts for Firefox (each browser ignores the other key)
background.js      defaults, shortcut, toolbar badge
content.js         detection + acceleration
styles.css         badge and toast
popup.html/.css/.js
icons/icon.svg     source; PNGs rendered by tools/make_icons.py (stdlib only)
tools/test/        offline harness (run.mjs generates its silent WAV on first run)
store/             addons.mozilla.org listing text and screenshots
```

## License

MIT, see [LICENSE](LICENSE).
