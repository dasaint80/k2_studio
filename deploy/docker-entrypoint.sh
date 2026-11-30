#!/bin/sh
# Starts go2rtc (camera relay, local only) and K2 Studio in one container.
set -e
mkdir -p "$K2_DATA"
if [ ! -f "$K2_DATA/go2rtc.yaml" ]; then
  cat > "$K2_DATA/go2rtc.yaml" <<'EOF'
# Camera relay for K2 Studio. K2 Studio adds one stream per printer through this API.
api:
  listen: "127.0.0.1:1984"
rtsp:
  listen: ""
webrtc:
  listen: ""
log:
  level: warn
streams: {}
EOF
fi
go2rtc -config "$K2_DATA/go2rtc.yaml" &
exec node /app/src/server.js
