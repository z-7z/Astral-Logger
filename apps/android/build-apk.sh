#!/usr/bin/env bash
# Builds AstralLogger.apk (arm64-v8a) without Gradle: javac + d8 +
# aapt2 + zipalign + apksigner from the Android SDK build-tools.
#
# Requirements: JDK 17 (JAVA_HOME or java on PATH), Android SDK with
# platforms;android-34 and build-tools;34.0.0 (ANDROID_SDK_ROOT or
# ANDROID_HOME), node (payload packing), python3 (icon), zip.
# Run apps/android/fetch-node.sh first to stage jniLibs/.
#
# The APK is signed with a debug key (generated locally / in CI, never
# committed): installable directly on a phone. A Play Store release
# would need the owner's own release keystore.
set -euo pipefail
OUT_ARG="${1:-}"
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"
case "$OUT_ARG" in
  "") OUT="$ROOT/dist/AstralLogger.apk" ;;
  /*) OUT="$OUT_ARG" ;;
  *) OUT="$OLDPWD/$OUT_ARG" ;;
esac
SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
[ -n "$SDK" ] || { echo "ANDROID_SDK_ROOT is not set" >&2; exit 1; }
BUILD_TOOLS="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
ANDROID_JAR="$(ls "$SDK"/platforms/android-*/android.jar | sort -V | tail -1)"
VERSION="$(node -p "require('$ROOT/package.json').version")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

[ -f jniLibs/arm64-v8a/libnode.so ] || {
  echo "jniLibs/arm64-v8a/libnode.so missing: run apps/android/fetch-node.sh first" >&2
  exit 1
}

echo "payload + gui assets"
mkdir -p "$WORK/assets/gui"
node "$ROOT/apps/shared/pack-payload.js" "$WORK/assets/payload.zip"
cp "$ROOT/apps/gui/index.html" "$ROOT/apps/gui/style.css" "$ROOT/apps/gui/fonts.css" "$ROOT/apps/gui/app.js" "$WORK/assets/gui/"
cp -r "$ROOT/apps/gui/icons" "$ROOT/apps/gui/fonts" "$WORK/assets/gui/"

echo "icon + resources"
python3 make-icon.py "$WORK/res"
"$BUILD_TOOLS/aapt2" compile --dir "$WORK/res" -o "$WORK/res.zip"
"$BUILD_TOOLS/aapt2" link -o "$WORK/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest AndroidManifest.xml \
  --version-code 1 --version-name "$VERSION" \
  --min-sdk-version 26 --target-sdk-version 34 \
  -A "$WORK/assets" \
  "$WORK/res.zip"

echo "compile + dex"
mkdir -p "$WORK/classes"
javac -source 8 -target 8 -classpath "$ANDROID_JAR" \
  -d "$WORK/classes" src/xyz/zeox/astrallogger/MainActivity.java
"$BUILD_TOOLS/d8" --lib "$ANDROID_JAR" --min-api 26 \
  --output "$WORK" $(find "$WORK/classes" -name '*.class')

echo "package native libraries + dex"
cp "$WORK/base.apk" "$WORK/unsigned.apk"
(cd "$WORK" && zip -q unsigned.apk classes.dex)
mkdir -p "$WORK/lib/arm64-v8a"
cp jniLibs/arm64-v8a/*.so "$WORK/lib/arm64-v8a/"
(cd "$WORK" && zip -q -r unsigned.apk lib)

"$BUILD_TOOLS/zipalign" -f 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"

KEYSTORE="${ASTRAL_KEYSTORE:-$WORK/debug.keystore}"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
    -alias astral -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Astral Logger, O=Zeox, C=SA" >/dev/null 2>&1
fi
mkdir -p "$(dirname "$OUT")"
"$BUILD_TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android \
  --key-pass pass:android --out "$OUT" "$WORK/aligned.apk"
"$BUILD_TOOLS/apksigner" verify --verbose "$OUT" | head -5
echo "built $OUT ($(du -h "$OUT" | cut -f1))"
