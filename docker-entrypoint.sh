#!/bin/sh
set -e
# Run as PUID:PGID (Unraid uses 99:100) and make sure /config is writable by it.
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$CONFIG_DIR"
  chown -R "$PUID:$PGID" "$CONFIG_DIR"
  exec su-exec "$PUID:$PGID" "$@"
fi
exec "$@"
