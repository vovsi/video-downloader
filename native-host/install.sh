#!/usr/bin/env bash
# Registers the native messaging host for Chrome (and Chromium-based browsers).
set -euo pipefail

HOST_NAME="com.ovsi.video_downloader"
EXT_ID="inbddbhdcfjodebpnlhodkomoimbeddf"   # fixed by "key" in extension/manifest.json

DIR="$(cd "$(dirname "$0")" && pwd)"
PYTHON="$(command -v python3)"
WRAPPER="$DIR/run-host.sh"

if ! command -v yt-dlp >/dev/null; then
  echo "yt-dlp not found. Install: brew install yt-dlp ffmpeg" >&2
  exit 1
fi
command -v ffmpeg >/dev/null || echo "warning: ffmpeg not found, merging video+audio will fail (brew install ffmpeg)" >&2

# Chrome starts the host with a minimal PATH, so pin python and PATH here.
HOST_PATH="$(dirname "$(command -v yt-dlp)"):$(dirname "$(command -v ffmpeg || echo /usr/bin/ffmpeg)"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
export PATH="$HOST_PATH"
exec "$PYTHON" "$DIR/host.py" "\$@"
EOF
chmod +x "$WRAPPER" "$DIR/host.py"

if [[ "$(uname)" == "Darwin" ]]; then
  TARGETS=(
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    "$HOME/Library/Application Support/Arc/User Data/NativeMessagingHosts"
  )
else
  TARGETS=(
    "$HOME/.config/google-chrome/NativeMessagingHosts"
    "$HOME/.config/chromium/NativeMessagingHosts"
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
fi

for T in "${TARGETS[@]}"; do
  [[ -d "$(dirname "$T")" ]] || continue
  mkdir -p "$T"
  cat > "$T/$HOST_NAME.json" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Video Downloader (yt-dlp) host",
  "path": "$WRAPPER",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF
  echo "installed: $T/$HOST_NAME.json"
done
