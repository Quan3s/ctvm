#!/usr/bin/env bash
# Build APK WebView không cần Gradle (chỉ Android SDK + JDK).
set -euo pipefail
cd "$(dirname "$0")"

SDK="${ANDROID_SDK_ROOT:-/opt/android-sdk}"
BT="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
PLATFORM="$(ls -d "$SDK"/platforms/android-* | sort -V | tail -1)/android.jar"
OUT=build
APK_NAME=ctvm.apk

rm -rf "$OUT"
mkdir -p "$OUT/classes" "$OUT/dex"

echo "== javac =="
javac -encoding UTF-8 -source 11 -target 11 -classpath "$PLATFORM" -d "$OUT/classes" \
  $(find src -name '*.java')

echo "== d8 =="
"$BT/d8" --lib "$PLATFORM" --min-api 26 --output "$OUT/dex" \
  $(find "$OUT/classes" -name '*.class')

echo "== aapt2 link =="
"$BT/aapt2" link -o "$OUT/base.apk" -I "$PLATFORM" \
  --manifest AndroidManifest.xml -A assets \
  --min-sdk-version 26 --target-sdk-version 35

echo "== add classes.dex =="
(cd "$OUT/dex" && zip -q -j ../base.apk classes.dex)

echo "== zipalign =="
"$BT/zipalign" -f 4 "$OUT/base.apk" "$OUT/aligned.apk"

echo "== sign =="
KS="$OUT/ctvm.keystore"
if [ ! -f "$KS" ]; then
  keytool -genkeypair -keystore "$KS" -alias ctvm -keyalg RSA -keysize 2048 \
    -validity 10000 -storepass ctvm123 -keypass ctvm123 \
    -dname "CN=CTVM, O=CTVM, C=VN" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:ctvm123 --key-pass pass:ctvm123 \
  --out "$OUT/$APK_NAME" "$OUT/aligned.apk"

echo "✅ $OUT/$APK_NAME"
ls -la "$OUT/$APK_NAME"
