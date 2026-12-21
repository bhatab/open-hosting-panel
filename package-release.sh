#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
VERSION=${1:-$(node -p "require('./package.json').version")}
STAGING_ROOT=${PANEL_RELEASE_STAGING_DIR:-"$ROOT/.release-staging"}
STAGING="$STAGING_ROOT/open-hosting-panel-$VERSION"
DEPLOY_WORKSPACE="$STAGING_ROOT/.deploy-workspace-$VERSION"
NODE_BIN=${PANEL_RELEASE_NODE_BIN:-$(command -v node)}
[ -x "$NODE_BIN" ] || { echo "Node.js is unavailable: $NODE_BIN" >&2; exit 69; }
NODE_BIN_DIR=$(dirname "$NODE_BIN")
PATH="$NODE_BIN_DIR:$PATH"
export PATH

case "$VERSION" in
  ''|*[!A-Za-z0-9._+-]*) echo "Invalid release version: $VERSION" >&2; exit 2 ;;
esac

trap 'rm -rf -- "$DEPLOY_WORKSPACE" "$STAGING"' EXIT HUP INT TERM
rm -rf -- "$STAGING" "$DEPLOY_WORKSPACE"
mkdir -p "$STAGING/api" "$STAGING/web" "$STAGING/bin" "$STAGING/native"

cd "$ROOT"
# Run installed tool binaries directly. Calling pnpm through the managed
# desktop launcher can attempt to reconcile the workspace before it builds.
(cd "$ROOT/packages/web" && ./node_modules/.bin/tsc -b && ./node_modules/.bin/vite build)
(cd "$ROOT/packages/api" && "$ROOT/node_modules/.bin/tsc" -p tsconfig.json)
# pnpm deploy may recreate node_modules. Run it from an isolated copy so
# packaging cannot alter the developer or CI workspace's installed modules.
STORE_DIR=${PANEL_RELEASE_PNPM_STORE:-$(sed -n 's/^  "storeDir": "\(.*\)",$/\1/p' "$ROOT/node_modules/.modules.yaml")}
if [ -z "$STORE_DIR" ]; then
  echo "Unable to find the pnpm content store used by this workspace." >&2
  exit 1
fi
if ! STORE_PROBE=$(mktemp -d "$STORE_DIR/.open-hosting-panel-release-check.XXXXXX" 2>/dev/null); then
  echo "The pnpm store is not writable. Set PANEL_RELEASE_PNPM_STORE to a writable store directory." >&2
  exit 1
fi
rmdir "$STORE_PROBE"
mkdir -p "$DEPLOY_WORKSPACE/packages/api"
cp "$ROOT/package.json" "$ROOT/pnpm-lock.yaml" "$DEPLOY_WORKSPACE/"
printf 'packages:\n  - packages/api\n' > "$DEPLOY_WORKSPACE/pnpm-workspace.yaml"
cp "$ROOT/packages/api/package.json" "$DEPLOY_WORKSPACE/packages/api/"
cp -R "$ROOT/packages/api/dist" "$DEPLOY_WORKSPACE/packages/api/dist"
cd "$DEPLOY_WORKSPACE"
pnpm --store-dir "$STORE_DIR" --filter @open-hosting-panel/api --prod deploy --legacy "$STAGING/api"
cp -R "$ROOT/packages/web/dist" "$STAGING/web/dist"
cp "$ROOT/native/hosting-panel-hostops" "$STAGING/bin/hosting-panel-hostops"
cp "$ROOT/native/hosting-panel-start" "$STAGING/bin/hosting-panel-start"
cp "$ROOT/native/hosting-panel-backup" "$STAGING/bin/hosting-panel-backup"
cp "$ROOT/native/hosting-panel-uninstall" "$STAGING/bin/hosting-panel-uninstall"
cp "$ROOT/native/hosting-panel.service" "$STAGING/native/hosting-panel.service"
printf '%s\n' "$VERSION" > "$STAGING/VERSION"

# macOS provenance attributes become noisy PAX headers that GNU tar cannot
# interpret. Clear metadata from the staged copy only before creating a
# portable release archive.
if command -v xattr >/dev/null 2>&1; then xattr -cr "$STAGING" 2>/dev/null || true; fi
tar --no-xattrs -C "$STAGING_ROOT" -czf "$ROOT/open-hosting-panel-$VERSION.tar.gz" "open-hosting-panel-$VERSION"
printf 'Created %s\n' "$ROOT/open-hosting-panel-$VERSION.tar.gz"
