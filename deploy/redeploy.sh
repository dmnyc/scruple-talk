#!/usr/bin/env bash
# Redeploy Scruple Talk to CT 304 on the Proxmox host.
set -euo pipefail

HOST="${PROXMOX_HOST:-root@192.168.0.100}"
CTID="${CTID:-304}"

ssh "$HOST" "pct exec $CTID -- bash -c '
  set -e
  cd /opt/scruple-talk
  git fetch --depth 1 origin main
  git reset --hard origin/main
  pnpm install --frozen-lockfile
  pnpm build
  install -d -o scruple-talk -g scruple-talk /var/lib/scruple-talk/blossom
  grep -q BLOSSOM_STORAGE_DIR= /etc/scruple-talk/scruple-talk.env || echo BLOSSOM_STORAGE_DIR=/var/lib/scruple-talk/blossom >> /etc/scruple-talk/scruple-talk.env
  grep -q BLOSSOM_PUBLIC_URL= /etc/scruple-talk/scruple-talk.env || echo BLOSSOM_PUBLIC_URL=https://talk.scruple.money/media >> /etc/scruple-talk/scruple-talk.env
  systemctl restart scruple-talk
  sleep 5
  systemctl is-active scruple-talk
  curl -fsS http://127.0.0.1:3001/api/health >/dev/null
  curl -fsS http://127.0.0.1:3001/media >/dev/null
'"

echo "Deployed to CT $CTID; https://talk.scruple.money"
