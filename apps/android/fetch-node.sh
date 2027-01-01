#!/usr/bin/env bash
# Fetches the pinned Termux Node.js LTS (aarch64) + its shared libraries
# and stages them as Android native libraries in apps/android/jniLibs/.
#
# Why Termux's build: it is the exact Node the CLI already runs on in
# Termux (permission-model isolation included), built for Android bionic.
# The node binary is a PIE, so shipped as libnode.so in jniLibs Android
# extracts it to the app's native library directory, the one place an app
# may execute code from -- and process.execPath then points at it, so the
# engine's forked isolation children work unchanged.
#
# Versioned sonames (libssl.so.4, libicuuc.so.79, ...) are not extracted
# by Android's native-library installer, which only handles lib*.so, so
# every library is renamed to libastral*.so and its DT_NEEDED/SONAME
# entries rewritten with patchelf. All downloads are sha256-pinned.
set -euo pipefail
cd "$(dirname "$0")"

OUT="jniLibs/arm64-v8a"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BASE="https://packages.termux.dev/apt/termux-main"

# path|sha256
DEBS="
pool/main/n/nodejs-lts/nodejs-lts_24.24.0-1_aarch64.deb|b7c171b8f490714933be33d522877fd933c49383e75646bb362019b2154a8678
pool/main/libc/libc++/libc++_30_aarch64.deb|53d0b84a7ba7459024257cb94d5b136fe13ef858567f65a8064b35950799f2ca
pool/main/o/openssl/openssl_1:4.1.1_aarch64.deb|7fc9cc8ce4e8212cabb70d782dbfdebffab1a42a5f9aee15b706be19e51a5368
pool/main/c/c-ares/c-ares_1.34.9_aarch64.deb|623d84855e176f3f2a415d24c0e1d2f529356f4b5439bb3313e6d7ff0da4585c
pool/main/libi/libicu/libicu_79.1_aarch64.deb|83c980a010e957738e3567127801d66a1b9bd7e404a4fda98788048ee57d606c
pool/main/libs/libsqlite/libsqlite_3.55.0_aarch64.deb|0c8374c392f60b43eb61437dae1b30d1a45807960a6b80f356a398b6b722ea3a
pool/main/z/zlib/zlib_1.4_aarch64.deb|e3027565ae50bcd8ba5113c988b589754ae192c9cc3e6afbe3e4ed7c06b2598e
"

mkdir -p "$WORK/usr"
for line in $DEBS; do
  path="${line%%|*}"; sha="${line##*|}"
  file="$WORK/$(basename "$path")"
  echo "fetch $path"
  curl -fsSL --retry 3 -o "$file" "$BASE/$path"
  echo "$sha  $file" | sha256sum -c - >/dev/null
  (cd "$WORK" && ar x "$file" && tar -xJf data.tar.xz -C "$WORK/usr" --strip-components=6 \
      ./data/data/com.termux/files/usr/bin ./data/data/com.termux/files/usr/lib 2>/dev/null || true)
  rm -f "$WORK/data.tar.xz" "$WORK/control.tar.xz" "$WORK/debian-binary"
done

echo "fetch patchelf"
curl -fsSL --retry 3 -o "$WORK/patchelf.tar.gz" \
  https://github.com/NixOS/patchelf/releases/download/0.18.0/patchelf-0.18.0-x86_64.tar.gz
echo "ce84f2447fb7a8679e58bc54a20dc2b01b37b5802e12c57eece772a6f14bf3f0  $WORK/patchelf.tar.gz" | sha256sum -c - >/dev/null
tar -xzf "$WORK/patchelf.tar.gz" -C "$WORK" ./bin/patchelf
PATCHELF="$WORK/bin/patchelf"

# source file in usr/lib -> staged name (soname rewrites below)
stage() { cp -L "$WORK/usr/lib/$1" "$OUT/$2"; chmod 755 "$OUT/$2"; }
rm -rf "$OUT"; mkdir -p "$OUT"
cp "$WORK/usr/bin/node" "$OUT/libnode.so"; chmod 755 "$OUT/libnode.so"
stage libz.so.1.4            libastralz.so
stage libcares.so            libastralcares.so
stage libsqlite3.so.3.55.0   libastralsqlite3.so
stage libcrypto.so.4         libastralcrypto.so
stage libssl.so.4            libastralssl.so
stage libicudata.so.79.1     libastralicudata.so
stage libicuuc.so.79.1       libastralicuuc.so
stage libicui18n.so.79.1     libastralicui18n.so
stage libc++_shared.so       libastralcxx.so

RENAMES="
libz.so.1:libastralz.so
libcares.so:libastralcares.so
libsqlite3.so:libastralsqlite3.so
libcrypto.so.4:libastralcrypto.so
libssl.so.4:libastralssl.so
libicudata.so.79:libastralicudata.so
libicuuc.so.79:libastralicuuc.so
libicui18n.so.79:libastralicui18n.so
libc++_shared.so:libastralcxx.so
"
for lib in "$OUT"/*.so; do
  for pair in $RENAMES; do
    "$PATCHELF" --replace-needed "${pair%%:*}" "${pair##*:}" "$lib" 2>/dev/null || true
  done
  "$PATCHELF" --set-rpath '$ORIGIN' "$lib"
done
# SONAMEs must match the staged names or the loader registers the old name.
"$PATCHELF" --set-soname libastralz.so        "$OUT/libastralz.so"
"$PATCHELF" --set-soname libastralcares.so    "$OUT/libastralcares.so"
"$PATCHELF" --set-soname libastralsqlite3.so  "$OUT/libastralsqlite3.so"
"$PATCHELF" --set-soname libastralcrypto.so   "$OUT/libastralcrypto.so"
"$PATCHELF" --set-soname libastralssl.so      "$OUT/libastralssl.so"
"$PATCHELF" --set-soname libastralicudata.so  "$OUT/libastralicudata.so"
"$PATCHELF" --set-soname libastralicuuc.so    "$OUT/libastralicuuc.so"
"$PATCHELF" --set-soname libastralicui18n.so  "$OUT/libastralicui18n.so"
"$PATCHELF" --set-soname libastralcxx.so      "$OUT/libastralcxx.so"

echo "staged native libraries:"
ls -lh "$OUT"
