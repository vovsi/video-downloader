# video-downloader

Chrome extension that downloads the video currently selected in a page's player
(season / episode / voice-over) using [yt-dlp](https://github.com/yt-dlp/yt-dlp).

## How it works

```
page player (iframe) ──requests hls.m3u8──▶ background.js (webRequest captures URL + Referer/Origin)
content.js: "⬇ Скачать" button + current labels ──▶ background.js ──Native Messaging──▶ native-host/host.py ──▶ yt-dlp
```

- Players such as the one on uakinogo (a `cinemar.cc` iframe) keep their playlist encrypted,
  so the extension does not parse it. Instead it watches network requests: switching
  season / episode / voice makes the player load a new master playlist (`hls.m3u8`) right away,
  even without pressing Play. The latest captured playlist is exactly the selected version.
- yt-dlp downloads that playlist (up to 1080p) with the captured `Referer` / `Origin` headers.
- Players with a known layout (adapters in `extension/content.js`) get the button next
  to their dropdowns, and the file is named like `Title S06E03 [Дубляж (Пифагор)].mp4`.
- Any other page with a `<video>` gets a floating button over it.
- If the selection changed but the player has not loaded the new stream yet, the button
  asks you to press Play for a second and retry.

## Components

| Path | Role |
|---|---|
| `extension/content.js` | Injects the button, reads the player's current selection |
| `extension/background.js` | Captures stream requests per tab, builds file names, talks to the native host |
| `extension/popup.*` | Detected streams, download progress, cancel, settings |
| `native-host/host.py` | Native Messaging host: runs yt-dlp, reports progress, cancels, reveals files |
| `native-host/install.sh` | Registers the host for Chrome / Chromium / Brave / Arc |

## Install

```bash
brew install yt-dlp ffmpeg
./native-host/install.sh
```

Then in Chrome: `chrome://extensions` → Developer mode → **Load unpacked** → `extension/`.

The extension id is fixed (`inbddbhdcfjodebpnlhodkomoimbeddf`) by `key` in `manifest.json`,
so `install.sh` already allows it. Re-run `install.sh` if you move the project folder.

## Usage

- Pick season / episode / voice in the player and click **⬇ Скачать**. The button shows
  progress; a notification appears when the file is ready (click it to reveal the file).
- Popup:
  - **Скачать выбранное** — download the latest captured stream.
  - **Страница → yt-dlp** — pass the page URL to yt-dlp for sites it supports natively
    (YouTube, Vimeo, ...).
  - Settings: output folder (default `~/Downloads/Videos`), quality (best / 1080p / 720p /
    480p / audio only), cookies from a browser, number of parallel fragments.

## Adding a player

Add an entry to `ADAPTERS` in `extension/content.js`:

- `detect` — returns truthy when the player is on the page;
- `root` — container to put the button into;
- `labels` — texts of the selected season / episode / voice;
- `mount` — inserts the button.

Players without an adapter still work through the generic `<video>` button.

## Why not fork yt-dlp

Not needed: yt-dlp is used as an external tool installed via Homebrew and updated with
`brew upgrade yt-dlp`. If a site ever needs a custom extractor, yt-dlp supports plugins
(`yt_dlp_plugins`) without forking.
