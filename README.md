<div align="center">

# TVNOW Viewer

**A self-hosted IPTV engine + web player for [tvnow.st](https://tvnow.st) — 175 live channels, event tracking, M3U playlists, XMLTV guide, and a built-in HLS proxy that just works.**

![Node](https://img.shields.io/badge/node-26-339933?logo=node.js&logoColor=white&labelColor=1a1a1a)
![Docker](https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white&labelColor=1a1a1a)
![License](https://img.shields.io/badge/license-MIT-yellow?labelColor=1a1a1a)
![Channels](https://img.shields.io/badge/live%20channels-175-red?labelColor=1a1a1a)
![Dependencies](https://img.shields.io/badge/dependencies-2-green?labelColor=1a1a1a)

[Quick start](#-quick-start) · [Screenshots](#-screenshots) · [IPTV setup](#-use-it-in-tivimate--any-iptv-app) · [Endpoints](#-endpoints) · [Troubleshooting](#-troubleshooting)

</div>

---

## Screenshots

<table>
  <tr>
    <td align="center"><b>Live player</b> — real-time video with the event rail alongside<br><img src="docs/screenshot-player.png" alt="Live player" width="100%"></td>
    <td align="center"><b>Multiview wall</b> — four channels at once, per-tile audio, drag to swap<br><img src="docs/screenshot-multiview.png" alt="Multiview wall" width="100%"></td>
  </tr>
  <tr>
    <td align="center"><b>Playlists &amp; EPG</b> — every playlist URL with a QR code and TiviMate instructions<br><img src="docs/screenshot-playlists.png" alt="Playlists dialog" width="100%"></td>
    <td align="center"><b>Event tracking</b> — LIVE NOW badges, countdowns, multi-source fixtures<br><img src="docs/screenshot-events.png" alt="Events" width="100%"></td>
  </tr>
</table>
</div>

## Why this exists

tvnow.st gives you a channel list, an EPG, and HLS streams — but no playlist files, no guide URL for IPTV apps, and stream URLs that break outside their own website (WAF checks, CORS, rotating segment CDNs). This project glues it all together:

- **M3U playlists** regenerated on every request — never stale
- **XMLTV guide** with real timestamps, so players show now/next and countdowns
- **A hardened HLS proxy** that handles everything the provider throws at it
- **A fast dark web player** with favorites, search, events, and a multiview wall
- **A live event engine** that tracks "Live: …" broadcasts through their lifecycle

## Features

| | |
|---|---|
| 📺 **Web player** | Dark app-style UI, favorites, instant search, PiP, quality/source switching |
| 🎬 **Event tracking** | Live Now / Starting Soon / Later / Upcoming sections with countdowns and live badges |
| 🖼 **Multiview** | 2/4/6-tile wall, grid or featured layout, per-tile audio, drag to swap, shareable URL |
| 📋 **Playlists** | `/playlist/247.m3u`, `/playlist/events.m3u`, `/playlist/all.m3u` — filtered by group, category, or live-only |
| 🗓 **XMLTV EPG** | `/epg.xml` with real start/stop times |
| 🔁 **Resilience** | Exponential-backoff retries, infinite 30 s auto-recovery probe, clear error overlays |
| 🔍 **Diagnostics** | `/api/diag` probes the whole upstream chain and reports exactly which stage fails |
| 🐳 **Docker** | One command, Node 26 Alpine, health check included |

## Quick start

### Docker (recommended)

```bash
git clone https://github.com/Lunatic16/tvnow-viewer.git
cd tvnow-viewer
docker compose up -d
```

Open **http://localhost:3000** — done. Logs: `docker compose logs -f`.

Or without Compose:

```bash
docker build -t tvnow-viewer .
docker run -d -p 3000:3000 --restart unless-stopped --name tvnow-viewer tvnow-viewer
```

### Local (Node 20+, designed on Node 26)

```bash
npm install
npm start          # or: node server.js
```

> The server needs Node's native `fetch` → **Node 20 or newer**. It refuses to start with a clear message on anything older.

## Use it in TiviMate / any IPTV app

The web UI's **Playlists** dialog shows every URL with a scannable QR code and step-by-step TiviMate instructions. The short version:

| Setting | URL |
|---|---|
| Playlist (M3U) | `http://<your-host>:3000/playlist/all.m3u` |
| EPG (XMLTV) | `http://<your-host>:3000/epg.xml` |

Playlist variants:

```
/playlist/247.m3u              all 24/7 channels
/playlist/247.m3u?group=Sports only sports channels
/playlist/events.m3u           upcoming + live event channels
/playlist/events.m3u?live=1    live-right-now events only
/playlist/all.m3u              channels + events combined
```

## Endpoints

| Endpoint | What it gives you |
|---|---|
| `GET /` | Web player |
| `GET /healthz` | Liveness probe |
| `GET /api/channels` | Channel catalog (proxied playback URLs) |
| `GET /api/events` | Events with computed lifecycle (`upcoming` → `live` → `ended`) |
| `GET /api/epg?channels=<slugs>` | Raw upstream EPG JSON |
| `GET /api/hls/<slug>/master.m3u8` | Proxied HLS playlist for a channel |
| `GET /api/diag` | Full upstream health probe (channels → manifest → segment) |
| `GET /playlist/:kind.m3u` | M3U playlists — see variants above |
| `GET /epg.xml` | XMLTV guide |
| `GET /api/qr?u=<url>` | QR code (SVG) for any of the above |
| `GET /api/config` | Current engine configuration |

## Configuration

Everything works with defaults; these env vars tune the event engine:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `PRE_START_MINUTES` | `15` | Minutes before start an event turns "live" (watchable) |
| `POST_END_GRACE_MINUTES` | `30` | Minutes after end an event stays playable |
| `RETENTION_HOURS` | `24` | How long ended events remain listed before pruning |

## How the proxy stays unbreakable

The provider changes its stream infrastructure without notice. This is what the built-in proxy deals with automatically:

1. **WAF fingerprinting** — upstream CDNs reject non-browser user agents with 403. The proxy sends full browser-style headers.
2. **Rotating segment CDNs** — segment URLs silently move to third-party domains (e.g. `*.workers.dev`). The proxy maintains a **dynamic host allowlist**: any domain discovered inside a playlist it legitimately fetched is trusted for 6 hours, so rotations never break playback.
3. **Short-lived segment tokens** — tokenized segment URLs expire in seconds and the CDN occasionally answers 404/502 under load. The proxy retries transient failures at 0.6 s / 1.5 s before giving up.
4. **CORS** — everything is same-origin through the proxy; the player never talks to the upstream directly.

## Troubleshooting

<details>
<summary><b>Playback says "upstream unavailable"</b></summary>

That's the provider's own CDN failing (it happens to their website too — check any channel on tvnow.st). The player keeps probing every 30 s and resumes automatically when the stream returns. Individual channels (ESPN, etc.) can be down for hours while others work fine.
</details>

<details>
<summary><b>Streams work on one machine but not another</b></summary>

Run `curl http://<host>:3000/api/diag` on the failing machine. It probes channels → manifest → segment in sequence and names the exact failing stage. Segment-stage failures are usually IP/region restrictions on the provider's CDN.
</details>

<details>
<summary><b>Channel list is empty</b></summary>

The upstream API was unreachable when the server started and the cache is empty. It refreshes automatically every 2 minutes — or restart the container.
</details>

<details>
<summary><b>TiviMate shows no guide data</b></summary>

Make sure the EPG URL is exactly `http://<host>:3000/epg.xml` (not a playlist URL), then refresh the guide in TiviMate settings.
</details>

## Project layout

```
tvnow-viewer/
├── server.js           # everything: API, playlist/EPG engines, event engine, HLS proxy
├── public/             # single-page player (vanilla JS, no framework)
│   ├── index.html
│   ├── app.js
│   └── style.css
├── Dockerfile          # Node 26 Alpine, non-root, healthcheck
├── docker-compose.yml
└── package.json
```

## Disclaimer

This is a personal media-integration project for streams the provider exposes publicly. All channel content belongs to its respective owners and tvnow.st. Use it for personal viewing only — and consider supporting the provider's MediaPass if you enjoy the service.

## License

[MIT](LICENSE)
