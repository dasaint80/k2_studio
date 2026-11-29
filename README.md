# K2 Studio

Self-hosted web app for the **Creality K2 / K2 Plus / K2 Pro**. It runs on any small Linux box (Node 20+), and you open it from any browser or install it on your phone as a PWA.

- **Live status:** progress, layer, time left, finish time, temperatures, fans, flow, AI camera, and errors, read from the printer's native WebSocket (port 9999) plus Moonraker (port 7125).
- **CFS / filament:** every slot with colour, material, and humidity, plus **grams left**. Grams are tracked live from the printer's filament counter, and you'll see a "**not enough filament for this job**" warning.
- **Filament library:** imports **all of your Creality Print presets** (system and your own), resolves their inheritance, flags broken ones (for example an "ASA" that inherits PLA temperatures), and lets you copy and edit them.
- **Slice and send:** upload an STL, 3MF, or STEP, pick a process and filament, and the server slices it with the **OrcaSlicer CLI** using your Creality presets, then uploads it and optionally starts the print.
- **Files:** browse, inspect, start, upload, and delete G-code on the printer. Creality Print thumbnails and filament totals are read from the G-code header.
- **Phone alerts** go out through a Home Assistant webhook: finished, paused/error/AI, 25/50/75%, not enough filament, and spool low.
- **Remote API** with a token for stop, pause, resume, and the light.

## Install

```bash
git clone <this repo> k2-studio && cd k2-studio
npm install --omit=dev
mkdir -p data && cp config.example.json data/config.json   # edit printer.host, alerts.webhookUrl, apiToken
node src/server.js                                         # http://<host>:8484
```

**Profiles:** copy Creality Print's profile folders into `data/creality-import/`. On Windows they're at
`%APPDATA%\Creality\Creality Print\<version>\system\Creality` and `...\user\<id>`.

**Slicing** needs the OrcaSlicer Linux AppImage extracted somewhere, with `slicer.orcaPath` pointing at `squashfs-root/AppRun`:

```bash
./OrcaSlicer_Linux_AppImage_*.AppImage --appimage-extract
```

A systemd unit example is in `deploy/k2-studio.service`.

## Camera

The K2 camera speaks WebRTC, but its old encryption stack ignores the larger DTLS handshake current Chrome sends, so browsers can't connect directly. It also stamps ~4 fps video as ~1 ms per frame. K2 Studio solves both:

1. [go2rtc](https://github.com/AlexxIT/go2rtc) on the server connects to the printer (`webrtc:http://<printer>:8000/call/webrtc_local#format=creality`). Its API listens on localhost only.
2. K2 Studio proxies go2rtc's MSE WebSocket at `/api/camera/ws`, re-timing each fragment from the wall clock (`src/camera.js`), and the page plays it with Media Source Extensions. There's a plain fragmented-MP4 fallback at `/api/camera/stream.mp4`.

Setup: put the static `go2rtc_linux_amd64` binary in `/opt/go2rtc/`, then copy `deploy/go2rtc.yaml` (set your printer IP) and `deploy/go2rtc.service`. Set `camera.go2rtc` in the config (default `http://127.0.0.1:1984`). Expect 5–10 s to connect and ~2 s of delay.

## Import and export

On the **Profiles** tab (filaments, processes, printers), your own presets are listed first under "Yours". Each preset can be exported as **flattened** JSON (self-contained) or **with inheritance kept**, which re-imports cleanly into Creality Print or OrcaSlicer when they already have the parent preset.

**Settings → Import & export**:

| | |
|---|---|
| Backup K2 Studio | .zip of your presets, spool weights and settings. The webhook and API token are left out unless you tick the box. |
| Import / restore | A K2 Studio backup, a preset `.json`, a Creality Print/Orca preset bundle `.zip`, a zipped Creality Print profile folder, or a `.3mf` project with embedded settings (split into printer, process and filament presets). Name clashes get "(imported)" added, identical presets are skipped, and Creality's own presets are never overwritten. |
| Printer config | Read-only .zip of the K2's Klipper config (printer.cfg, box.cfg, macros...), downloaded through Moonraker. |
| Your presets | A bundle of everything you created or imported. |

API: `GET /api/export/preset?type=&name=&mode=flat|own`, `GET /api/export/bundle`, `GET /api/export/backup[?secrets=1]`, `GET /api/export/printer-config`, `POST /api/import` (multipart `file`, plus optional `overwrite`/`restoreSettings`).

**Keep Creality Print in sync:** after changing presets in Creality Print on Windows, run this from Git Bash:

```bash
scripts/sync-from-creality-print.sh            # root@192.168.68.231 /opt/k2-studio by default
```

It mirrors the newest Creality Print version's `system/Creality` and `user` folders, so presets you renamed or deleted there also disappear here.

## Remote API

Set `"apiToken"` in `data/config.json`, then send it as `Authorization: Bearer <token>` or `X-API-Key: <token>`.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/status` | status, file, progress, layer, time left, temps |
| POST | `/api/v1/stop` | cancels the current print (only while printing/paused) |
| POST | `/api/v1/pause` | only while printing |
| POST | `/api/v1/resume` | only while paused |
| POST | `/api/v1/light/on`, `/api/v1/light/off` | chamber light |
| POST | `/api/v1/firmware-restart` | Klipper firmware restart (only when not printing). A full reboot isn't possible: the K2's OpenWrt can't run Moonraker's reboot. |

Add `?dry=1` to any POST to check the token and what it *would* do without touching the printer.
Every real command is logged and also sent as a phone alert.

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" http://192.168.68.231:8484/api/v1/stop
```

Home Assistant (`configuration.yaml`):

```yaml
rest_command:
  k2_stop:
    url: http://192.168.68.231:8484/api/v1/stop
    method: post
    headers:
      Authorization: !secret k2_studio_bearer   # "Bearer <token>"
```

The web UI itself has **no login**, so keep it on your LAN or Tailscale, or put it behind an auth proxy (Cloudflare Access, NPM + auth). Only expose `/api/v1` publicly, if at all.

## Notes and limits

- Creality presets use a few things OrcaSlicer doesn't accept. Out-of-range values are clamped and Creality-only G-code variables are replaced the way Creality Print does for single-filament jobs. Each change is listed with the slice result.
- Multi-colour CFS slicing (more than one filament) is **not tested yet**. Single-filament prints use the slot the printer has active.
- Headless OrcaSlicer can't render plate thumbnails, so the printer screen shows no preview for K2 Studio slices.

## License

MIT, see [LICENSE](LICENSE).

K2 Studio runs [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer) (AGPL-3.0) as a separate program through its command line. OrcaSlicer is not bundled here; you install it yourself. Creality Print's profiles are read from your own copy (`data/creality-import`) and are never part of this repo. three.js, Fastify, ws and fflate are MIT; the Android app's libraries (AndroidX, Media3, OkHttp) are Apache-2.0.
