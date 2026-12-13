#!/usr/bin/env bash
# Build and install the SIP-0002 scruple-cash CLI in CT 304.
# The binary is built from scruple-money/scruple-mint inside the container so it
# matches the container's glibc. Run this once, or after a container rebuild.
set -euo pipefail

HOST="${PROXMOX_HOST:-root@192.168.0.100}"
CTID="${CTID:-304}"
FORCE="${FORCE:-false}"

ssh "$HOST" "pct exec $CTID -- bash -s" <<REMOTE
set -euo pipefail

if [ -x /usr/local/bin/scruple-cash ] && [ "$FORCE" != "true" ]; then
  echo "scruple-cash already installed: \$(/usr/local/bin/scruple-cash --version)"
  exit 0
fi

if ! command -v cargo >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends git curl ca-certificates build-essential cmake pkg-config
  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
fi
. "\$HOME/.cargo/env"

rm -rf /tmp/scruple-mint-build
git clone --depth 1 https://github.com/scruple-money/scruple-mint.git /tmp/scruple-mint-build
cd /tmp/scruple-mint-build
cargo build --release --bin scruple-cash
install -m 0755 target/release/scruple-cash /usr/local/bin/scruple-cash
cd /
rm -rf /tmp/scruple-mint-build

echo "Installed: \$(/usr/local/bin/scruple-cash --version)"
REMOTE
