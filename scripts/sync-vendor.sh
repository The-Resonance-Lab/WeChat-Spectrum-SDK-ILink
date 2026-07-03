#!/usr/bin/env bash
#
# Build this SDK and copy the prebuilt dist into a consumer's vendor/ directory,
# mirroring emo.studio's file:vendor consumption of photon-wechat-sdk.
#
# Usage:
#   scripts/sync-vendor.sh /path/to/consumer   # e.g. ~/code/emo.studio
#
# The consumer then references it as:
#   "wechat-ilink-photon-sdk": "file:vendor/wechat-ilink-photon-sdk"
#
# After running, `npm install` in the consumer to refresh the lockfile's vendor
# entry, and commit dist/ + lockfile together.
set -euo pipefail

CONSUMER="${1:-}"
if [[ -z "$CONSUMER" ]]; then
  echo "usage: $0 /path/to/consumer" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$CONSUMER/vendor/wechat-ilink-photon-sdk"

echo "==> Building SDK"
cd "$ROOT"
pnpm install --frozen-lockfile || pnpm install
pnpm test
pnpm build

echo "==> Syncing dist to $DEST"
mkdir -p "$DEST/dist"
# --delete keeps stale artifacts (incl. sourcemaps) from lingering; a prior
# manual sync of photon-wechat-sdk once left stale .map files behind — don't repeat.
rsync -a --delete "$ROOT/dist/" "$DEST/dist/"
cp "$ROOT/package.json" "$DEST/package.json"
cp "$ROOT/README.md" "$DEST/README.md"
cp "$ROOT/LICENSE" "$DEST/LICENSE"
cp "$ROOT/UPSTREAM.md" "$DEST/UPSTREAM.md"

echo "==> Done. Now in the consumer:"
echo "    npm install   # refresh lockfile vendor entry"
echo "    git add vendor/wechat-ilink-photon-sdk package-lock.json && git commit"
