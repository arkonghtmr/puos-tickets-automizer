#!/bin/bash
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="$HOME/Library/Application Support/puos-tickets-updater"
mkdir -p "$INSTALL_DIR"

cp "$DIR/updater/native_host.sh" "$INSTALL_DIR/native_host.sh"
cp "$DIR/updater/native_host.py" "$INSTALL_DIR/native_host.py"
printf "%s\n" "$DIR" > "$INSTALL_DIR/target_dir.txt"
chmod +x "$INSTALL_DIR/native_host.sh" "$INSTALL_DIR/native_host.py" "$DIR/updater/native_host.sh" "$DIR/updater/native_host.py"
xattr -cr "$INSTALL_DIR" 2>/dev/null || true

HOST_SH="$INSTALL_DIR/native_host.sh"

JSON_CONTENT=$(cat <<EOF
{
  "name": "com.puos.tickets_updater",
  "description": "PUOS Tickets Extension Auto-Updater",
  "path": "$HOST_SH",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://mphcojodjommhkkfpniljdclhfnpnmoa/"
  ]
}
EOF
)

TARGETS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  "$HOME/Library/Application Support/Yandex/YandexBrowser/NativeMessagingHosts"
)

for T in "${TARGETS[@]}"; do
  mkdir -p "$T"
  printf "%s\n" "$JSON_CONTENT" > "$T/com.puos.tickets_updater.json"
  echo "Registered: $T/com.puos.tickets_updater.json"
done

echo "Installed runner to: $INSTALL_DIR"
echo "Target extension repo: $DIR"
echo "Done! 1-click auto-updater is ready for Chrome, Edge and Yandex Browser on macOS."
