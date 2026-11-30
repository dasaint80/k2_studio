# K2 Studio

Self-hosted dashboard, slicer and camera for **3D printers of most brands**: Creality, Klipper (Voron, Sovol, Elegoo Neptune, Qidi…), Bambu Lab, Prusa, Elegoo Centauri, Flashforge, and anything on OctoPrint. It runs on any small Linux box or in Docker. You use it from any browser, or from the Android app, and it can manage several printers at once.

It started as a better app for the Creality K2, hence the name.

- **Live status for every printer:** progress, layer, time left and finish time, temperatures (including the chamber), fans, flow, errors. A printer switcher sits in the header.
- **Filament:** multi-material units (Creality CFS, Bambu AMS) with colour, material, humidity and **grams left**, plus a "**not enough filament for this job**" check. Printers without a unit get one tracked "Spool".
- **Slicing for any printer:** upload an STL, 3MF, OBJ or STEP, then check it in the **3D preview** on the printer's build volume. You can scale, rotate, find the best angle, lay a face flat, or fit it to the bed. The **OrcaSlicer CLI** slices it with **OrcaSlicer's own profiles for 72 brands (1,200+ printers)**, or with your Creality Print presets. The result is sent to the printer and can be started.
- **Profile library:** OrcaSlicer, Creality Print and your own presets with inheritance resolved, with copy, edit, import and export. It also checks presets for problems, for example an "ASA" that inherits PLA temperatures.
- **Files:** browse, inspect (thumbnail, time, filament), start, upload and delete files on the printer.
- **Camera:** Creality K2 WebRTC (relayed and fixed, see below), Bambu X1 RTSP, and the MJPEG webcams of Klipper, OctoPrint, Elegoo and Flashforge.
- **Phone alerts** through a Home Assistant webhook: finished, paused/error/AI detection, 25/50/75 %, not enough filament, spool low. Each alert names the printer.
- **Remote API** with a token (stop, pause, resume, light, firmware restart) for Home Assistant and scripts.
- **Android app** with live progress in the notification shade and the same printer switcher.

## Supported printers

| Type in K2 Studio | Printers | Connection | Tested |
|---|---|---|---|
| **Creality OS** | K2 / K2 Plus / K2 Pro, K1 / K1C / K1 Max, Hi, Ender-3 V3 / KE (stock firmware) | Moonraker + Creality socket :9999, WebRTC camera | ✅ on a K2 |
| **Klipper (Moonraker)** | Voron, RatRig, Sovol SV06/SV07/SV08, Elegoo Neptune 4, Qidi, Snapmaker U1, any Klipper printer | Moonraker :7125 (API key optional) | ✅ (against a K2's Moonraker) |
| **OctoPrint** | Any printer run through OctoPrint (Ender 3, Prusa i3 MK3, Anycubic…) | REST + API key | ✅ OctoPrint 2.0 virtual printer |
| **Bambu Lab** | X1 / X1C / X1E, P1P / P1S, A1 / A1 mini, H2D | MQTT :8883 + FTPS :990, needs **LAN Only + Developer Mode** | ⚠️ not on a real printer yet |
| **Prusa (PrusaLink)** | MK4 / MK4S, MK3.9, Core One, XL, MINI | PrusaLink API v1 (Digest login) | ⚠️ not on a real printer yet |
| **Elegoo (SDCP)** | Centauri Carbon and other SDCP v3 printers | WebSocket :3030 | ⚠️ not on a real printer yet |
| **Flashforge** | Adventurer 5M / 5M Pro, AD5X (LAN-only mode) | HTTP :8898 + serial + check code | ⚠️ not on a real printer yet |

The ⚠️ drivers follow the printers' published or community-documented protocols. If you own one, please try it and open an issue with what works and what doesn't. Adding a brand means writing one file in `src/drivers/` (see `base.js`).

## Install with Docker (easiest)

```bash
docker run -d --name k2studio -p 8484:8484 -v k2studio-data:/data --restart unless-stopped ghcr.io/dasaint80/k2_studio:latest
```

Or use the `docker-compose.yml` in this repo (`docker compose up -d`). Then open `http://<host>:8484` and go to **Settings → Printers → Add printer**. Pick the type, enter the address (and the access code, API key or password if the type needs one), press **Test connection**, choose the slicer profile, and save.

The image (amd64 and arm64) contains OrcaSlicer 2.5.0, its profiles for all brands, and go2rtc. Everything you set up lives in the `/data` volume.

## Manual install (Debian / Ubuntu)

```bash
git clone https://github.com/dasaint80/k2_studio.git /opt/k2-studio && cd /opt/k2-studio
npm ci --omit=dev
mkdir -p data && cp config.example.json data/config.json     # optional: alerts.webhookUrl, apiToken
node src/server.js                                           # http://<host>:8484
```

- **Slicing:** download the OrcaSlicer Linux AppImage, run `./OrcaSlicer*.AppImage --appimage-extract` in `/opt/orcaslicer`, and point `slicer.orcaPath` at `squashfs-root/AppRun`. On a minimal system it needs the GUI and codec libraries listed in the `Dockerfile`, even though it runs headless.
- **Profiles for all brands:**
  ```bash
  git clone --depth 1 --branch v2.5.0 --filter=blob:none --sparse https://github.com/OrcaSlicer/OrcaSlicer.git data/orca-src
  cd data/orca-src && git sparse-checkout set --no-cone '/resources/profiles/**/*.json'
  ```
  OrcaSlicer 2.5 packs the profiles inside the AppImage, so they come from the repo instead.
- **Cameras:** install [go2rtc](https://github.com/AlexxIT/go2rtc) with `deploy/go2rtc.service` and `deploy/go2rtc.yaml`. Its config must be writable, because K2 Studio adds one stream per printer.
- **Service:** see `deploy/k2-studio.service`.

## Creality K2 camera notes

The K2's camera speaks WebRTC, but its encryption stack ignores the larger DTLS handshake current Chrome sends, and it stamps its ~4 fps video as ~1 ms per frame. go2rtc connects to the printer (`webrtc:http://<printer>:8000/call/webrtc_local#format=creality`), and K2 Studio re-times the fragments from the wall clock (`src/camera.js`) before the browser or app plays them. Expect 5–10 s to connect and ~2 s of delay.

## Profiles, import and export

- **Profiles tab:** filaments, processes and printers from every source, with your own presets listed first. Export a preset **flattened** (self-contained) or **with inheritance kept**.
- **Creality Print users:** copy Creality Print's `system/Creality` and `user/<id>` folders into `data/creality-import/`. From Windows, `scripts/sync-from-creality-print.sh <ssh-host> <remote-dir>` mirrors them.
- **Settings → Import & export:**
  - **Backup:** your presets, spool weights and settings.
  - **Import:** preset `.json`, Creality Print or Orca bundles, zipped Creality Print folders, `.3mf` projects with settings, or a backup.
  - **Printer config:** a read-only download of a Klipper printer's config folder.

## Remote API

Set `"apiToken"` in `data/config.json`, then send it as `Authorization: Bearer <token>` or `X-API-Key: <token>`. Add `?printer=<id>` to pick a printer; the default is the first one.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/printers` | every printer with status |
| GET | `/api/v1/status` | status, file, progress, layer, time left, temps |
| POST | `/api/v1/stop` | cancels the current print (only while printing/paused) |
| POST | `/api/v1/pause`, `/api/v1/resume` | |
| POST | `/api/v1/light/on`, `/api/v1/light/off` | printers with a controllable light |
| POST | `/api/v1/firmware-restart` | Klipper printers, only when not printing |

Add `?dry=1` to any POST to check the token and what it *would* do without touching the printer. Every real command is logged and also sent as a phone alert.

```yaml
# Home Assistant configuration.yaml
rest_command:
  printer_stop:
    url: http://<k2studio-host>:8484/api/v1/stop?printer=k2
    method: post
    headers:
      Authorization: !secret k2_studio_bearer   # "Bearer <token>"
```

The web UI has **no login**. Keep it on your LAN or Tailscale, or put it behind an auth proxy (Cloudflare Access, Nginx Proxy Manager + auth).

## Android app

`android/` is a native Kotlin/Compose app. GitHub Actions builds it, and K2 Studio serves the newest build at `/android/k2studio.apk` (download it from **Settings → Android app**). Release signing uses the `ANDROID_KEYSTORE_*` repository secrets. Without them, builds are debug-signed.

## Notes and limits

- Creality Print presets use a few things OrcaSlicer rejects. Out-of-range values are clamped, Creality-only G-code variables are replaced the way Creality Print does, and each change is listed with the slice result.
- OrcaSlicer's own `--scale` leaves models floating above the bed, so K2 Studio scales STL geometry itself and sets it on the bed.
- Multi-material slicing (more than one filament) isn't tested yet.
- Headless OrcaSlicer can't render plate thumbnails, so printer screens show no preview for K2 Studio slices.
- Bambu P1/A1 cameras (port 6000) aren't supported yet. X1/H2D (RTSP) are.

## License

MIT, see [LICENSE](LICENSE).

K2 Studio runs [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer) (AGPL-3.0) as a separate program through its command line. The Docker image includes the unmodified official OrcaSlicer release and its profile files (AGPL-3.0, source at github.com/OrcaSlicer/OrcaSlicer, tag v2.5.0) and [go2rtc](https://github.com/AlexxIT/go2rtc) (MIT). Each keeps its own license. Creality Print's profiles are only read from your own copy and are never part of this repo. three.js, Fastify, ws, fflate, mqtt and basic-ftp are MIT; the Android app's libraries (AndroidX, Media3, OkHttp) are Apache-2.0.
