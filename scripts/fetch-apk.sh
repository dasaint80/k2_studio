#!/usr/bin/env bash
# Download the newest successful Android build from GitHub Actions into data/android/,
# where K2 Studio serves it at /android/k2studio.apk for the phone to install.
# Needs the GitHub CLI logged in (gh auth login). Usage: scripts/fetch-apk.sh [owner/repo]
set -euo pipefail
REPO="${1:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
cd "$(dirname "$0")/.."
RUN=$(gh run list --repo "$REPO" --workflow android.yml --status success --limit 1 --json databaseId --jq '.[0].databaseId')
[ -n "$RUN" ] || { echo "no successful Android build yet" >&2; exit 1; }
TMP=$(mktemp -d)
gh run download "$RUN" --repo "$REPO" --name k2studio-apk --dir "$TMP"
APK=$(ls "$TMP"/*.apk | head -1)
mkdir -p data/android
cp "$APK" data/android/k2studio.apk
basename "$APK" > data/android/version.txt
rm -rf "$TMP"
echo "Saved $(basename "$APK") (run $RUN) -> data/android/k2studio.apk"
