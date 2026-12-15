# addons.mozilla.org listing for AdSpeed

Paste each block into the matching field on the submission form.

## Name
AdSpeed

## Add-on URL (slug)
adspeed-ad-accelerator

## Summary (max 250 characters)
Plays JioHotstar ads faster, up to 16×, instead of blocking them, then puts your show back at your normal speed. It adapts to your device, collects nothing, and makes no network requests.

## Description
AdSpeed doesn't block JioHotstar ads. It plays them faster.

When an ad break starts, AdSpeed raises the video's playback speed. When the break ends, it puts your show back at the speed, volume and mute state you had before. It blocks no requests and hides nothing: the ad plays from start to finish, just in less time.

<b>Features</b>
• <b>Ad speed</b> from 1× to 16×
• <b>Natural</b> style ramps up gradually and eases off at the end. <b>Max</b> jumps straight to your chosen speed.
• <b>Adaptive</b>: if your device or connection can't keep up, AdSpeed lowers the speed so playback doesn't freeze
• Optional <b>mute</b> during ads
• Draggable on-screen <b>speed badge</b>, shown only during ads
• <b>Time saved</b> counter and ad-break count
• Pause AdSpeed for <b>individual shows</b>
• <b>Alt+Shift+A</b> turns it on or off

<b>Privacy</b>
AdSpeed has no analytics and no tracking, and it makes no network requests. Settings and stats are stored in your browser and never leave it.

<b>Notes</b>
• Live streams are left alone, because their ads are part of the stream and can't be sped up.
• Firefox mutes audio above 4×. That is browser behavior.
• JioHotstar's player changes from time to time. If ads stop being detected, please report it.

This is an unofficial extension. It is not affiliated with or endorsed by JioStar or JioHotstar. JioHotstar is a trademark of its owner.

## Categories
Photos, Music & Videos (desktop and Android)

## Tags
video, ads, playback speed, streaming

## License
MIT

## Privacy policy
Not required: the extension collects no data. The manifest declares `data_collection_permissions: { required: ["none"] }`.

## Notes to reviewer
- No remote code, no minification, no build step. The submitted files are the source.
- No network requests of any kind and no `declarativeNetRequest`/`webRequest`. The only permission is `storage`, plus content-script matches for hotstar.com, jiohotstar.com and jiocinema.com.
- `content.js` detects ad breaks from on-page UI (an "Ad" label or ad-related class names over the video) and changes `HTMLMediaElement.playbackRate`. It restores the original rate, mute state and volume afterwards.
- `background` declares both `service_worker` (Chrome) and `scripts` (Firefox). Firefox uses `scripts`.
- Testing needs a JioHotstar account in India, so `tools/test/harness.html` is included in the source repo as an offline harness that simulates ad breaks. It is not part of the submitted package.

## Screenshots
- store/screenshot-1280x800.png (caption: "Ad speed, style and time saved")
- store/popup.png (caption: "The settings popup")
