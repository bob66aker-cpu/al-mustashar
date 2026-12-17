#!/usr/bin/env bash
# Builds a Capacitor Android APK that bundles the whole web app locally (works offline from first launch).
set -euo pipefail
ROOT="$(pwd)"; W="$ROOT/_cap"; rm -rf "$W"; mkdir -p "$W/www"
VER="$(node -p "require('./version.json').version")"
# 1) web assets: everything the app serves, minus dev-only folders
rsync -a --exclude='/.git' --exclude='/.github' --exclude='/_cap' --exclude='/android-build' --exclude='/tests' --exclude='/docs' \
  --exclude='/archive' --exclude='/tools' --exclude='/sources' --exclude='/config' --exclude='node_modules' --exclude='*.md' \
  --exclude='/gallery' --exclude='/scripts' --exclude='/out*' --exclude='/*.apk' --exclude='/*.jks' ./ "$W/www/"
# LIGHT=1 (for stores with a size limit, e.g. IzzyOnDroid 30 MB): keep the pest/disease photo gallery only for a few
# priority crops; the rest of the gallery stays on the website. The gallery code already hides the section when a crop has no manifest.
if [ "${LIGHT:-0}" = "1" ]; then
  python3 - "$W/www/data/tws/gallery" <<'PY'
import json,os,sys
g=sys.argv[1]; keep={'potato','tomato','pepper','eggplant'}
used=set()
for f in os.listdir(g):
    if not f.endswith('.json') or f=='index.json': continue
    if f[:-5] in keep:
        used|={x['file'] for x in json.load(open(os.path.join(g,f)))['items']}
    else: os.remove(os.path.join(g,f))
for f in os.listdir(os.path.join(g,'img')):
    if f not in used: os.remove(os.path.join(g,'img',f))
ip=os.path.join(g,'index.json'); ix=json.load(open(ip))
ix['crops']={k:v for k,v in ix['crops'].items() if k in keep}
json.dump(ix,open(ip,'w'),ensure_ascii=False,separators=(',',':'))
print('LIGHT gallery kept:',sorted(keep),len(used),'images')
PY
fi
# CSP of the bundled copy only: allow contacting the app's own website for database updates (src/remote-data.js)
sed -i "s#connect-src 'self'#connect-src 'self' https://al-mustashar.pages.dev#" "$W/www/index.html"
grep -q "connect-src 'self' https://al-mustashar.pages.dev" "$W/www/index.html" || { echo "CSP patch failed"; exit 1; }
# Android packaging unzips *.gz assets and drops the extension (ara/eng.traineddata.gz became *.traineddata -> 404).
# Ship the language files unzipped under their final names and tell the OCR engine not to expect gzip (bundled copy only).
for f in "$W"/www/vendor/tesseract/lang/*.traineddata.gz; do gunzip -f "$f"; done
sed -i "s#gzip: true,#gzip: false,#" "$W/www/src/ocr.js"
grep -q "gzip: false," "$W/www/src/ocr.js" || { echo "gzip patch failed"; exit 1; }
ls "$W"/www/vendor/tesseract/lang/
cd "$W"
npm init -y >/dev/null
npm i --no-audit --no-fund @capacitor/core@6 @capacitor/cli@6 @capacitor/android@6 >/dev/null
cat > capacitor.config.json <<J
{ "appId": "ly.almustashar.app", "appName": "المستشار الزراعي", "webDir": "www",
  "server": { "androidScheme": "https" }, "android": { "allowMixedContent": false } }
J
npx cap add android >/dev/null
npx cap sync android >/dev/null
# 2) version + camera permission (label scanning) + icons
G=android/app/build.gradle
sed -i "s/versionCode [0-9]*/versionCode ${VERSION_CODE:-7}/; s/versionName \"[^\"]*\"/versionName \"${VER}\"/" "$G"
M=android/app/src/main/AndroidManifest.xml
sed -i 's#<uses-permission android:name="android.permission.INTERNET" />#<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.CAMERA" />\n    <uses-feature android:name="android.hardware.camera" android:required="false" />#' "$M"
grep -q 'permission.CAMERA' "$M" || { echo "camera permission not inserted"; exit 1; }
python3 - <<'P'
import os,shutil
from PIL import Image
res='android/app/src/main/res'
for d in os.listdir(res):
    if d.startswith('mipmap-anydpi'): shutil.rmtree(os.path.join(res,d))
sizes={'mdpi':48,'hdpi':72,'xhdpi':96,'xxhdpi':144,'xxxhdpi':192}
src=Image.open('www/icons/icon-512.png').convert('RGBA')
for k,s in sizes.items():
    p=os.path.join(res,'mipmap-'+k); os.makedirs(p,exist_ok=True)
    for n in ('ic_launcher.png','ic_launcher_round.png','ic_launcher_foreground.png'):
        src.resize((s,s),Image.LANCZOS).save(os.path.join(p,n))
P
# 3) build unsigned release
( cd android && chmod +x gradlew && ./gradlew --no-daemon -q assembleRelease )
UNS="$(ls android/app/build/outputs/apk/release/*.apk | head -1)"
BT="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"
# 4) signing: the owner's release key from GitHub Secrets (KEYSTORE_B64, KS_PASS). Without them a throw-away key is used and the
#    file is named *-TEMPKEY.apk: it must NOT be published (updates need the same key every time).
OUT="$ROOT/al-mustashar-${VER}.apk"; [ "${LIGHT:-0}" = "1" ] && OUT="$ROOT/al-mustashar-${VER}-light.apk"
KALIAS=mustashar; KPW=""
if [ -n "${PWA_KEYSTORE_B64:-}" ] && [ -n "${PWA_KS_PASS:-}" ]; then
  # the original PWABuilder key (the one Uptodown's first upload was signed with); alias is read from the keystore
  printf '%s' "$PWA_KEYSTORE_B64" | tr -d '[:space:]' | base64 -d > mustashar-release.jks
  PW="$PWA_KS_PASS"; KPW="${PWA_KEY_PASS:-$PWA_KS_PASS}"; TEMPKEY=0
  KALIAS="$(keytool -list -keystore mustashar-release.jks -storepass "$PW" 2>/dev/null | awk -F, '/PrivateKeyEntry/{print $1; exit}')"
  [ -n "$KALIAS" ] || { echo "PWA keystore: could not read alias (wrong store password?)"; exit 1; }
  echo "Signing with the PWABuilder key (alias read from keystore)"
elif [ -n "${KEYSTORE_B64:-}" ] && [ -n "${KS_PASS:-}" ]; then
  printf '%s' "$KEYSTORE_B64" | base64 -d > mustashar-release.jks
  PW="$KS_PASS"; TEMPKEY=0
else
  PW="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-24)"; TEMPKEY=1
  OUT="${OUT%.apk}-TEMPKEY.apk"
  keytool -genkeypair -keystore mustashar-release.jks -storepass "$PW" -keypass "$PW" -alias mustashar \
    -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Abubakr Altashani, C=LY" >/dev/null 2>&1
fi
"$BT/zipalign" -p -f 4 "$UNS" aligned.apk
"$BT/apksigner" sign --ks mustashar-release.jks --ks-pass "pass:$PW" --key-pass "pass:${KPW:-$PW}" --ks-key-alias "$KALIAS" --out "$OUT" aligned.apk
"$BT/apksigner" verify --print-certs "$OUT" | head -4
"$BT/apksigner" verify --print-certs "$OUT" | grep -i "SHA-256 digest" | head -1
rm -f mustashar-release.jks
ls -la "$ROOT"/*.apk
