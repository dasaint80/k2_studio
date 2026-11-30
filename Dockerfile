# K2 Studio: dashboard, slicer (OrcaSlicer CLI) and camera relay (go2rtc) for 3D printers.
#   docker run -d -p 8484:8484 -v k2studio-data:/data ghcr.io/dasaint80/k2_studio
# Then open http://<host>:8484 → Settings → Printers → Add printer.
FROM debian:trixie-slim

ARG ORCA_VERSION=2.5.0
ARG GO2RTC_VERSION=1.9.15
ARG TARGETARCH=amd64

ENV DEBIAN_FRONTEND=noninteractive \
    K2_DATA=/data \
    K2_ORCA_PROFILES=/opt/orca-profiles/resources/profiles \
    NODE_ENV=production \
    TZ=Etc/UTC

# Node.js + the libraries the OrcaSlicer binary links against (it runs headless; none of these
# open a window). Same list as a manual install on Debian 13.
RUN apt-get update && apt-get install -y --no-install-recommends \
      nodejs npm ca-certificates curl git tini tzdata \
      libatk1.0-0t64 libavcodec61 libavformat61 libavutil59 libcairo2 libcairo-gobject2 libdrm2 libegl1 \
      libfontconfig1 libgdk-pixbuf-2.0-0 libgl1 libglib2.0-0t64 libglx0 libgstreamer1.0-0 \
      libgstreamer-plugins-base1.0-0 libgtk-3-0t64 libharfbuzz0b libice6 libjavascriptcoregtk-4.1-0 \
      libmspack0t64 libopengl0 libpango-1.0-0 libpangocairo-1.0-0 libpangoft2-1.0-0 libsecret-1-0 libsm6 \
      libsoup-3.0-0 libswscale8 libwayland-client0 libwayland-egl1 libwayland-server0 libwebkit2gtk-4.1-0 \
      libx11-6 libxext6 libxkbcommon0 \
    && rm -rf /var/lib/apt/lists/*

# OrcaSlicer (official Linux AppImage, extracted so no FUSE is needed).
RUN set -eux; \
    case "$TARGETARCH" in amd64) A="OrcaSlicer_Linux_AppImage_Ubuntu2404_V${ORCA_VERSION}.AppImage";; \
                          arm64) A="OrcaSlicer_Linux_AppImage_Ubuntu2404_aarch64_V${ORCA_VERSION}.AppImage";; \
                          *) echo "unsupported arch $TARGETARCH"; exit 1;; esac; \
    mkdir -p /opt/orcaslicer && cd /opt/orcaslicer; \
    curl -fsSL -o Orca.AppImage "https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v${ORCA_VERSION}/${A}"; \
    chmod +x Orca.AppImage && ./Orca.AppImage --appimage-extract >/dev/null && rm Orca.AppImage; \
    /opt/orcaslicer/squashfs-root/AppRun --help | head -1

# OrcaSlicer's printer/filament/process profiles for every brand, as plain JSON (the AppImage
# ships them packed). Only the profile JSON files are fetched.
RUN git clone -q --depth 1 --branch "v${ORCA_VERSION}" --filter=blob:none --sparse \
      https://github.com/OrcaSlicer/OrcaSlicer.git /opt/orca-profiles \
    && cd /opt/orca-profiles && git sparse-checkout set --no-cone '/resources/profiles/**/*.json' \
    && rm -rf .git

# go2rtc camera relay.
RUN set -eux; \
    curl -fsSL -o /usr/local/bin/go2rtc "https://github.com/AlexxIT/go2rtc/releases/download/v${GO2RTC_VERSION}/go2rtc_linux_${TARGETARCH}"; \
    chmod +x /usr/local/bin/go2rtc; go2rtc -version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src
COPY web ./web
COPY scripts ./scripts
COPY config.example.json LICENSE README.md ./
COPY deploy/docker-entrypoint.sh /usr/local/bin/k2studio-entrypoint
RUN chmod +x /usr/local/bin/k2studio-entrypoint

VOLUME /data
EXPOSE 8484
HEALTHCHECK --interval=60s --timeout=5s --start-period=60s CMD curl -fs http://127.0.0.1:8484/api/auth/status >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "k2studio-entrypoint"]
