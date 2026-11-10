#!/usr/bin/env bash
# Mirror Creality Print's profiles from this Windows PC (Git Bash) to K2 Studio.
# Usage: scripts/sync-from-creality-print.sh [ssh-host] [remote-dir]
#   defaults: root@192.168.68.117  /root/projects/k2-studio
# Copies system/Creality + every user/<id> folder (newest Creality Print version), replacing the
# old copy so presets you deleted or renamed in Creality Print disappear here too.
set -euo pipefail
HOST="${1:-root@192.168.68.117}"
REMOTE="${2:-/root/projects/k2-studio}"
CP="${APPDATA:?run from Git Bash on Windows}/Creality/Creality Print"
VER=$(ls -1 "$CP" | grep -E '^[0-9]+\.[0-9]+$' | sort -t. -k1,1n -k2,2n | tail -1)
[ -n "$VER" ] || { echo "no Creality Print profile folder found in $CP" >&2; exit 1; }
SRC="$CP/$VER"
echo "Creality Print $VER -> $HOST:$REMOTE/data/creality-import"
cd "$SRC"
tar -cf - system/Creality system/Creality.json user | ssh "$HOST" "
  set -e
  D='$REMOTE/data/creality-import'
  mkdir -p \"\$D.new\"
  tar -xf - -C \"\$D.new\"
  rm -rf \"\$D.old\"; [ -d \"\$D\" ] && mv \"\$D\" \"\$D.old\"
  mv \"\$D.new\" \"\$D\" && rm -rf \"\$D.old\"
  curl -s -X POST http://localhost:8484/api/profiles/reload; echo
"
