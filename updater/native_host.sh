#!/bin/bash
DIR="$(cd "$(dirname "$0")" && pwd)"
LOG="/tmp/puos-tickets-updater.log"
echo "[$(date '+%Y-%m-%d %H:%M:%S')] native_host.sh started from $DIR" >> "$LOG" 2>/dev/null || true
for PY in /opt/homebrew/bin/python3 /usr/local/bin/python3 /Library/Frameworks/Python.framework/Versions/Current/bin/python3 /usr/bin/python3; do
  if [ -x "$PY" ] && "$PY" -c "import sys" >/dev/null 2>&1; then
    exec "$PY" "$DIR/native_host.py" 2>> "$LOG"
  fi
done
exec python3 "$DIR/native_host.py" 2>> "$LOG"
