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

## Remote API

Set `"apiToken"` in `data/config.json`, then send it as `Authorization: Bearer <token>` or `X-API-Key: <token>`.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/status` | status, file, progress, layer, time left, temps |
| POST | `/api/v1/stop` | cancels the current print (only while printing/paused) |
| POST | `/api/v1/pause` | only while printing |
| POST | `/api/v1/resume` | only while paused |
| POST | `/api/v1/light/on`, `/api/v1/light/off` | chamber light |

Add `?dry=1` to any POST to check the token and what it *would* do without touching the printer.
Every real command is logged and also sent as a phone alert.

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" http://192.168.68.117:8484/api/v1/stop
```

Home Assistant (`configuration.yaml`):

```yaml
rest_command:
  k2_stop:
    url: http://192.168.68.117:8484/api/v1/stop
    method: post
    headers:
      Authorization: !secret k2_studio_bearer   # "Bearer <token>"
```

The web UI itself has **no login**, so keep it on your LAN or Tailscale, or put it behind an auth proxy (Cloudflare Access, NPM + auth). Only expose `/api/v1` publicly, if at all.

## Notes and limits

- Creality presets use a few things OrcaSlicer doesn't accept. Out-of-range values are clamped and Creality-only G-code variables are replaced the way Creality Print does for single-filament jobs. Each change is listed with the slice result.
- Multi-colour CFS slicing (more than one filament) is **not tested yet**. Single-filament prints use the slot the printer has active.
- Headless OrcaSlicer can't render plate thumbnails, so the printer screen shows no preview for K2 Studio slices.
- The WebRTC camera connects but doesn't show video yet (experimental).

## License

AGPL-3.0-or-later, the same family as OrcaSlicer and Creality Print, whose presets this reads.
