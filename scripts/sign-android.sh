set -euo pipefail
umask 077
unsigned=$1
previous=$2
version=$3
output=$4
tools="${ANDROID_HOME:?}/build-tools/35.0.0"
fingerprint=d517e3862dc16ce26d0d3d07a4674349a2f0c8f8ebd029d6b0b572afd3aa2bf7
staging=$(mktemp -d)
trap 'rm -f "$staging/key.p12" "$staging/release.apk"; rmdir "$staging"' EXIT

fail() {
  echo "$1" >&2
  exit 1
}

certificate() {
  local details
  details=$("$tools/apksigner" verify --print-certs "$1") || return 1
  printf '%s\n' "$details" | sed -n 's/^Signer #[0-9]* certificate SHA-256 digest: //p'
}

metadata() {
  local info
  info=$("$tools/aapt" dump badging "$1") || return 1
  [[ "$info" != *application-debuggable* || "$1" == "$previous" ]] || fail '不能发布调试包'
  printf '%s\n' "$info" | sed -n "s/^package: name='com\\.shiaho777\\.qsyy' versionCode='\\([0-9]*\\)' versionName='\\([^']*\\)'.*/\\1 \\2/p"
}

: "${QSYY_KEYSTORE_PASSWORD:?缺少签名密码}"
: "${QSYY_KEYSTORE_BASE64:?缺少正式签名密钥}"
printf '%s' "$QSYY_KEYSTORE_BASE64" | base64 --decode > "$staging/key.p12"
unset QSYY_KEYSTORE_BASE64
"$tools/apksigner" sign --ks "$staging/key.p12" --ks-type PKCS12 --ks-key-alias qsyy \
  --ks-pass env:QSYY_KEYSTORE_PASSWORD --key-pass env:QSYY_KEYSTORE_PASSWORD \
  --v4-signing-enabled false --out "$staging/release.apk" "$unsigned"
unset QSYY_KEYSTORE_PASSWORD
actual=$(certificate "$staging/release.apk")
[[ "$actual" == "$fingerprint" ]] || fail '正式签名证书指纹不匹配'
current=$(metadata "$staging/release.apk")
prior=$(metadata "$previous")
[[ -n "$current" && -n "$prior" ]] || fail '包名或版本信息异常'
read -r code name <<< "$current"
read -r old_code old_name <<< "$prior"
[[ "$name" == "$version" ]] || fail 'APK 版本名与发布版本不符'
(( code > old_code )) || fail 'versionCode 必须高于上一版'
old_cert=$(certificate "$previous")
if [[ "$old_cert" != "$fingerprint" ]]; then
  [[ "$prior" == '21 1.7.0' && "$current" == '22 1.7.0' ]] || fail '上一版签名不一致'
  digest=$(shasum -a 256 "$previous" | cut -d ' ' -f 1)
  [[ "$digest" == 5424e76e037958fb54e5978b71baffa22d74704065a2b450044c05af8b500a71 ]] || fail '旧版 APK 校验失败'
  echo 'v1.7.0 首次迁移到固定证书，旧调试包需备份后重装'
fi
"$tools/zipalign" -c 4 "$staging/release.apk"
mv "$staging/release.apk" "$output"
echo "qsyy $old_name ($old_code) -> $name ($code), SHA-256 $actual"
