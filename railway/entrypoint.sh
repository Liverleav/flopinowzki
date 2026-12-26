#!/bin/sh
# Fix volume ownership (Railway mounts /data as root), then run as node.
set -eu
mkdir -p /data/state /data/logs /data/wallets
chown -R node:node /data 2>/dev/null || true
chmod 700 /data /data/state /data/logs /data/wallets 2>/dev/null || true
exec runuser -u node -- "$@"
