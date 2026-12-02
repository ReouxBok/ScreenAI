#!/usr/bin/env bash
# Build a clean Chrome extension zip ready for CWS upload.
# Usage: bash scripts/build-extension.sh
#
# DEL-2348: the « Limova » product (the Limova app's agent driving Chrome) ships only in
# test builds, never published:
#   LIMOVA_PRODUCT=pairing bash scripts/build-extension.sh  Core production pairing only
#   LIMOVA_PRODUCT=on bash scripts/build-extension.sh    product on, Limova production
#   LIMOVA_ENV=staging bash scripts/build-extension.sh   product on, Limova staging
#   LIMOVA_ENV=local bash scripts/build-extension.sh     product on, api localhost:3033,
#                                                        site localhost:3010
# Their zips go to dist/local-DO-NOT-PUBLISH/. The default build is the store package:
# Charly only, its manifest unchanged.
#
# Layout: the zip mirrors the repo — manifest.json at root,
# runtime code in src/, images in assets/.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
BUILD_DIR="$ROOT_DIR/build"
DIST_DIR="$ROOT_DIR/dist"
VERSION="$(node -p "JSON.parse(require('fs').readFileSync('$ROOT_DIR/manifest.json','utf8')).version")"
LIMOVA_ENV="${LIMOVA_ENV:-production}"
LIMOVA_PRODUCT="${LIMOVA_PRODUCT:-off}"
if [ "$LIMOVA_PRODUCT" = "pairing" ] && [ "$LIMOVA_ENV" != "production" ]; then
  echo "ERROR: the pairing-only build uses Core production"; exit 1
fi
case "$LIMOVA_ENV" in
  production) ;;
  staging|local) LIMOVA_PRODUCT=on ;;
  *) echo "ERROR: LIMOVA_ENV must be production, staging or local"; exit 1 ;;
esac
case "$LIMOVA_PRODUCT" in on|off|pairing) ;; *) echo "ERROR: LIMOVA_PRODUCT must be on, off or pairing"; exit 1 ;; esac
ZIP_NAME="limova-ai-extension-${VERSION}.zip"
# A build with the Limova product is never a store package: its artefacts live apart.
if [ "$LIMOVA_PRODUCT" = "on" ]; then
  DIST_DIR="$DIST_DIR/local-DO-NOT-PUBLISH"
  ZIP_NAME="limova-ai-extension-${VERSION}-limova-${LIMOVA_ENV}-DO-NOT-PUBLISH.zip"
elif [ "$LIMOVA_PRODUCT" = "pairing" ]; then
  DIST_DIR="$DIST_DIR/local-DO-NOT-PUBLISH"
  ZIP_NAME="limova-ai-extension-${VERSION}-limova-pairing-DO-NOT-PUBLISH.zip"
fi
ZIP_PATH="$DIST_DIR/$ZIP_NAME"

echo "==> Cleaning previous build..."
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR"
mkdir -p "$DIST_DIR"

# Files copied verbatim from the repo root
ROOT_FILES=(
  manifest.json
  LICENSE
)

# Directories shipped inside the zip (preserving structure)
DIRS=(
  src
  assets
)

echo "==> Copying root files..."
for f in "${ROOT_FILES[@]}"; do
  if [ -f "$ROOT_DIR/$f" ]; then
    cp "$ROOT_DIR/$f" "$BUILD_DIR/"
  else
    echo "  WARNING: $f not found, skipping"
  fi
done

echo "==> Copying directories..."
for d in "${DIRS[@]}"; do
  if [ -d "$ROOT_DIR/$d" ]; then
    rsync -a \
      --exclude='node_modules' \
      --exclude='*.entry.js' \
      --exclude='*.code-workspace' \
      --exclude='.DS_Store' \
      "$ROOT_DIR/$d" "$BUILD_DIR/"
  else
    echo "  WARNING: $d/ not found, skipping"
  fi
done

CONFIG="$BUILD_DIR/src/team/build-config.js"
SIDEBAR="$BUILD_DIR/src/sidebar/sidebar.html"
if [ "$LIMOVA_PRODUCT" = "on" ]; then
  echo "==> Limova product switched on, environment ${LIMOVA_ENV} (never publish this build)"
  sed -i.bak \
    -e "s/limovaProduct: false/limovaProduct: true/" \
    -e "s/defaultEnvironment: 'production'/defaultEnvironment: '${LIMOVA_ENV}'/" \
    "$CONFIG"
  if [ "$LIMOVA_ENV" = "local" ]; then sed -i.bak "s/allowLocal: false/allowLocal: true/" "$CONFIG"; fi
  rm -f "$CONFIG.bak"
  if ! grep -q "limovaProduct: true" "$CONFIG" || ! grep -q "defaultEnvironment: '${LIMOVA_ENV}'" "$CONFIG"; then
    echo "ERROR: could not switch the Limova product on in $CONFIG"
    exit 1
  fi
  if [ "$LIMOVA_ENV" = "local" ]; then
    node "$ROOT_DIR/scripts/limova-manifest.mjs" "$BUILD_DIR/manifest.json" --local
  else
    node "$ROOT_DIR/scripts/limova-manifest.mjs" "$BUILD_DIR/manifest.json"
  fi
elif [ "$LIMOVA_PRODUCT" = "pairing" ]; then
  echo "==> Limova Core pairing only (never publish this build)"
  sed -i.bak "s/pairingOnly: false/pairingOnly: true/" "$CONFIG"
  sed -i.bak \
    -e '/id="limovaConnectBtn"/,/id="limovaMenuDivider"/d' \
    -e '/<!-- DEL-2348: while/,/^    <\/div>/d' \
    -e 's/limova-entry.js/pairing-entry.js/' \
    "$SIDEBAR"
  rm -f "$CONFIG.bak" "$SIDEBAR.bak"
  # Keep the existing worker entrypoint but omit the capable browser runtime entirely.
  team="$BUILD_DIR/src/team"
  mv "$team/pairing-service.js" "$team/team-service.js"
  for file in "$team"/*; do
    case "${file##*/}" in
      build-config.js|connections.js|pair-callback.html|pair-callback.js|pairing-entry.js|pairing.js|product-api.js|products.js|team-pages.css|team-service.js) ;;
      *) rm -f "$file" ;;
    esac
  done
  node "$ROOT_DIR/scripts/limova-manifest.mjs" "$BUILD_DIR/manifest.json" --pairing-only
else
  # Without the product, Charly's side panel never loads its menu entry.
  sed -i.bak '/<script src="..\/team\/limova-entry.js"><\/script>/d' "$SIDEBAR"
  rm -f "$SIDEBAR.bak"
  if grep -q 'limova-entry.js' "$SIDEBAR"; then
    echo "ERROR: could not leave the Limova menu entry out of $SIDEBAR"
    exit 1
  fi
fi

if [ "$LIMOVA_PRODUCT" != "pairing" ]; then
  rm -f "$BUILD_DIR/src/team/pairing-entry.js" "$BUILD_DIR/src/team/pairing-service.js"
fi

echo "==> Bundling the private training-video uploader..."
"$ROOT_DIR/node_modules/.bin/esbuild" \
  "$ROOT_DIR/src/sidebar/training-recording-upload.entry.js" \
  --bundle \
  --format=iife \
  --platform=browser \
  --target=chrome114 \
  --outfile="$BUILD_DIR/src/sidebar/training-recording-upload.js" \
  --log-level=warning

echo "==> Validating packaged resources..."
if [ "$LIMOVA_PRODUCT" = "pairing" ]; then
  node "$ROOT_DIR/scripts/validate-package.mjs" "$BUILD_DIR" --pairing-only
elif [ "$LIMOVA_ENV" = "local" ]; then
  node "$ROOT_DIR/scripts/validate-package.mjs" "$BUILD_DIR" --local
elif [ "$LIMOVA_PRODUCT" = "on" ]; then
  node "$ROOT_DIR/scripts/validate-package.mjs" "$BUILD_DIR" --test-build
else
  node "$ROOT_DIR/scripts/validate-package.mjs" "$BUILD_DIR"
fi

echo "==> Creating zip..."
cd "$BUILD_DIR"
rm -f "$ZIP_PATH" "$ZIP_PATH.sha256"
zip -r "$ZIP_PATH" . -x '*.DS_Store' '*__MACOSX*'

echo "==> Testing zip integrity and root layout..."
unzip -tq "$ZIP_PATH"
if ! unzip -Z1 "$ZIP_PATH" | grep -x 'manifest.json' >/dev/null; then
  echo "ERROR: manifest.json is not at the root of the zip"
  exit 1
fi
if ! unzip -Z1 "$ZIP_PATH" | grep -x 'src/sidebar/sidebar.html' >/dev/null; then
  echo "ERROR: side panel file is missing from the zip"
  exit 1
fi

cd "$DIST_DIR"
if command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "$ZIP_NAME" > "$ZIP_NAME.sha256"
else
  sha256sum "$ZIP_NAME" > "$ZIP_NAME.sha256"
fi

echo "==> Build complete: ${ZIP_PATH#"$ROOT_DIR"/} ($(du -h "$ZIP_PATH" | cut -f1))"
echo "    Checksum: ${ZIP_PATH#"$ROOT_DIR"/}.sha256"
echo "    Load unpacked from: $BUILD_DIR"
if [ "$LIMOVA_PRODUCT" != "off" ]; then
  echo "    TEST BUILD: load it unpacked only, never upload it to the Chrome Web Store."
else
  echo "    Upload zip to: https://chrome.google.com/webstore/devconsole"
fi
