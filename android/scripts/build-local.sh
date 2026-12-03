#!/usr/bin/env bash
# Locally builds libagytsnet.so (Go c-shared + Android NDK) and the Android
# arm64-v8a APK on macOS (arm64/x86_64) or Linux (x86_64), copies the APK into
# android/dist/, and optionally publishes latest.apk + manifest.json into the
# local Desktop Bridge plugin data updates/ directory.
#
# Usage:
#   ./android/scripts/build-local.sh [options]
#
# Options:
#   --so-only                Build only libagytsnet.so and verify 13/13 JNI exports
#   --skip-tests             Skip Gradle testDebugUnitTest
#   --version-code <N>       Override Android versionCode (-Pagymobile.versionCode=<N>)
#   --version-name <X.Y.Z>   Override Android versionName (-Pagymobile.versionName=<X.Y.Z>)
#   --notes "<text>"         Release notes written into manifest.json (with --publish)
#   --persistent-signing     Use or create ~/.agy-mobile-signing/agy-mobile-release.p12
#                            so subsequent APKs share one signing cert for in-app updates
#   --publish                Atomically publish latest.apk + manifest.json locally
#   --install                Run `adb install -r` on a locally attached device after build
#   -h, --help               Show this help
#
# Optional env overrides:
#   ANDROID_HOME / ANDROID_SDK_ROOT   Android SDK root path
#   ANDROID_NDK_HOME                  Explicit Android NDK directory
#   NDK_VERSION                       Preferred NDK version under $ANDROID_HOME/ndk/
#   JAVA_HOME                         JDK 17+ / 21 installation directory
#   AGY_KEYSTORE_FILE, AGY_KEYSTORE_PASSWORD, AGY_KEY_ALIAS, AGY_KEY_PASSWORD
#                                     Explicit persistent signing keystore credentials
#   AGY_SIGNING_DIR                   Directory for auto-created signing keystore
#                                     (default: ~/.agy-mobile-signing)
#   AGY_MOBILE_DATA_DIR               Local plugin data dir for --publish
#                                     (default: ~/.gemini/antigravity/plugin_data/agy-mobile-bridge)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ANDROID_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DIST_DIR="$ANDROID_DIR/dist"
OUT_APK="$DIST_DIR/agy-mobile-connect-debug.apk"

NDK_VERSION="${NDK_VERSION:-}"
SO_ONLY=0
SKIP_TESTS=0
PERSISTENT_SIGNING=0
DO_PUBLISH=0
DO_INSTALL=0
VERSION_CODE_OVERRIDE=""
VERSION_NAME_OVERRIDE=""
RELEASE_NOTES=""
HAS_CUSTOM_NOTES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --so-only)
      SO_ONLY=1
      shift
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    --persistent-signing)
      PERSISTENT_SIGNING=1
      shift
      ;;
    --publish)
      DO_PUBLISH=1
      shift
      ;;
    --install)
      DO_INSTALL=1
      shift
      ;;
    --version-code)
      [ $# -ge 2 ] || { echo "Error: --version-code requires a value" >&2; exit 2; }
      VERSION_CODE_OVERRIDE="$2"
      shift 2
      ;;
    --version-code=*)
      VERSION_CODE_OVERRIDE="${1#*=}"
      shift
      ;;
    --version-name)
      [ $# -ge 2 ] || { echo "Error: --version-name requires a value" >&2; exit 2; }
      VERSION_NAME_OVERRIDE="$2"
      shift 2
      ;;
    --version-name=*)
      VERSION_NAME_OVERRIDE="${1#*=}"
      shift
      ;;
    --notes)
      [ $# -ge 2 ] || { echo "Error: --notes requires a value" >&2; exit 2; }
      RELEASE_NOTES="$2"
      HAS_CUSTOM_NOTES=1
      shift 2
      ;;
    --notes=*)
      RELEASE_NOTES="${1#*=}"
      HAS_CUSTOM_NOTES=1
      shift
      ;;
    -h|--help)
      sed -n '2,32p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [ -n "$VERSION_CODE_OVERRIDE" ] && ! [[ "$VERSION_CODE_OVERRIDE" =~ ^[1-9][0-9]*$ ]]; then
  echo "Error: --version-code must be a positive integer (got: $VERSION_CODE_OVERRIDE)" >&2
  exit 2
fi
if [ -n "$VERSION_NAME_OVERRIDE" ] && ! [[ "$VERSION_NAME_OVERRIDE" =~ ^[0-9A-Za-z._+-]+$ ]]; then
  echo "Error: --version-name contains invalid characters (got: $VERSION_NAME_OVERRIDE)" >&2
  exit 2
fi

sha256_file() {
  local target="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
  else
    echo "Error: neither shasum nor sha256sum found" >&2
    return 1
  fi
}

file_size_bytes() {
  local target="$1"
  stat -f%z "$target" 2>/dev/null || stat -c%s "$target"
}

detect_android_sdk() {
  local cand
  for cand in \
    "${ANDROID_HOME:-}" \
    "${ANDROID_SDK_ROOT:-}" \
    "/opt/homebrew/share/android-commandlinetools" \
    "$HOME/Library/Android/sdk" \
    "$HOME/Android/Sdk"; do
    if [ -n "$cand" ] && [ -d "$cand" ]; then
      echo "$cand"
      return 0
    fi
  done
  return 1
}

detect_ndk_dir() {
  local sdk="$1"
  local cand=""
  if [ -n "${ANDROID_NDK_HOME:-}" ] && [ -d "${ANDROID_NDK_HOME}" ]; then
    echo "${ANDROID_NDK_HOME}"
    return 0
  fi
  if [ -n "$NDK_VERSION" ] && [ -d "$sdk/ndk/$NDK_VERSION" ]; then
    echo "$sdk/ndk/$NDK_VERSION"
    return 0
  fi
  if [ -d "$sdk/ndk" ]; then
    cand="$(ls -d "$sdk"/ndk/* 2>/dev/null | sort -V | tail -1 || true)"
    if [ -n "$cand" ] && [ -d "$cand" ]; then
      echo "$cand"
      return 0
    fi
  fi
  if [ -d "$sdk/ndk-bundle" ]; then
    echo "$sdk/ndk-bundle"
    return 0
  fi
  return 1
}

detect_ndk_toolchain() {
  local ndk_dir="$1"
  local host_os host_arch
  host_os="$(uname -s)"
  host_arch="$(uname -m)"
  local candidates=()
  case "$host_os" in
    Darwin)
      if [ "$host_arch" = "arm64" ]; then
        candidates=("darwin-arm64" "darwin-x86_64")
      else
        candidates=("darwin-x86_64" "darwin-arm64")
      fi
      ;;
    Linux)
      candidates=("linux-x86_64")
      ;;
    *)
      echo "Error: unsupported host OS for NDK prebuilt toolchain: ${host_os}" >&2
      return 1
      ;;
  esac
  local tag dir
  for tag in "${candidates[@]}"; do
    dir="$ndk_dir/toolchains/llvm/prebuilt/$tag"
    if [ -d "$dir" ] && [ -x "$dir/bin/aarch64-linux-android26-clang" ]; then
      echo "$dir"
      return 0
    fi
  done
  return 1
}

detect_java_home() {
  if [ -n "${JAVA_HOME:-}" ] && [ -x "${JAVA_HOME}/bin/java" ]; then
    echo "${JAVA_HOME}"
    return 0
  fi
  if [ "$(uname -s)" = "Darwin" ] && [ -x /usr/libexec/java_home ]; then
    local jh=""
    jh="$(/usr/libexec/java_home -v 21 2>/dev/null || /usr/libexec/java_home -v 17 2>/dev/null || true)"
    if [ -n "$jh" ] && [ -x "$jh/bin/java" ]; then
      echo "$jh"
      return 0
    fi
  fi
  if command -v java >/dev/null 2>&1; then
    local java_bin
    java_bin="$(command -v java)"
    if command -v readlink >/dev/null 2>&1; then
      java_bin="$(readlink -f "$java_bin" 2>/dev/null || echo "$java_bin")"
    fi
    local jh
    jh="$(cd "$(dirname "$java_bin")/.." && pwd)"
    if [ -x "$jh/bin/java" ]; then
      echo "$jh"
      return 0
    fi
  fi
  return 1
}

find_build_tools() {
  local sdk="$1"
  local bt latest=""
  if [ -d "$sdk/build-tools" ]; then
    while IFS= read -r bt; do
      if [ -n "$bt" ] && [ -x "$bt/apksigner" ] && [ -x "$bt/aapt2" ]; then
        latest="$bt"
      fi
    done < <(ls -d "$sdk"/build-tools/* 2>/dev/null | sort -V)
  fi
  if [ -n "$latest" ]; then
    echo "$latest"
    return 0
  fi
  return 1
}

ensure_persistent_signing() {
  if [ -n "${AGY_KEYSTORE_FILE:-}" ] && [ -n "${AGY_KEYSTORE_PASSWORD:-}" ] && [ -n "${AGY_KEY_ALIAS:-}" ] && [ -n "${AGY_KEY_PASSWORD:-}" ]; then
    echo "Using persistent keystore from environment: ${AGY_KEYSTORE_FILE} (alias=${AGY_KEY_ALIAS})"
    return 0
  fi

  local signing_dir="${AGY_SIGNING_DIR:-$HOME/.agy-mobile-signing}"
  local keystore_file="${signing_dir}/agy-mobile-release.p12"
  local signing_env="${signing_dir}/signing.env"

  if [ -f "$keystore_file" ] && [ -f "$signing_env" ]; then
    chmod 700 "$signing_dir"
    chmod 600 "$keystore_file" "$signing_env"
    # shellcheck disable=SC1090
    set -a
    source "$signing_env"
    set +a
    if [ -z "${AGY_KEYSTORE_FILE:-}" ] || [ -z "${AGY_KEYSTORE_PASSWORD:-}" ] || [ -z "${AGY_KEY_ALIAS:-}" ] || [ -z "${AGY_KEY_PASSWORD:-}" ]; then
      echo "Error: $signing_env is missing required AGY_KEYSTORE_* variables; refusing to overwrite keystore." >&2
      exit 1
    fi
    echo "Using existing persistent keystore: $AGY_KEYSTORE_FILE (alias=$AGY_KEY_ALIAS)"
  elif [ -e "$keystore_file" ] || [ -e "$signing_env" ]; then
    echo "Error: partial signing state detected under $signing_dir; refusing to overwrite existing signing identity." >&2
    exit 1
  else
    if ! command -v openssl >/dev/null 2>&1; then
      echo "Error: openssl is required to generate a random keystore password" >&2
      exit 1
    fi
    local keytool_bin="${JAVA_HOME}/bin/keytool"
    if [ ! -x "$keytool_bin" ]; then
      keytool_bin="$(command -v keytool 2>/dev/null || true)"
    fi
    if [ -z "$keytool_bin" ] || [ ! -x "$keytool_bin" ]; then
      echo "Error: keytool not found; install JDK 17/21 to generate persistent signing keystore." >&2
      exit 1
    fi

    (umask 077 && mkdir -p "$signing_dir")
    chmod 700 "$signing_dir"
    local gen_pass key_alias tmp_env
    gen_pass="$(openssl rand -hex 24)"
    key_alias="agy-mobile"
    export AGY_KEYSTORE_FILE="$keystore_file"
    export AGY_KEYSTORE_PASSWORD="$gen_pass"
    export AGY_KEY_ALIAS="$key_alias"
    export AGY_KEY_PASSWORD="$gen_pass"

    "$keytool_bin" -genkeypair -noprompt \
      -storetype PKCS12 \
      -keystore "$keystore_file" \
      -alias "$key_alias" \
      -keyalg RSA \
      -keysize 2048 \
      -validity 10000 \
      -storepass:env AGY_KEYSTORE_PASSWORD \
      -keypass:env AGY_KEY_PASSWORD \
      -dname "CN=Antigravity Mobile Connect, OU=Mobile, O=AgyMobileBridge"

    tmp_env="${signing_dir}/.signing.env.tmp.$$"
    (
      umask 077
      cat >"$tmp_env" <<ENV_EOF
export AGY_KEYSTORE_FILE="$keystore_file"
export AGY_KEYSTORE_PASSWORD="$gen_pass"
export AGY_KEY_ALIAS="$key_alias"
export AGY_KEY_PASSWORD="$gen_pass"
ENV_EOF
    )
    chmod 600 "$keystore_file" "$tmp_env"
    mv -f "$tmp_env" "$signing_env"
    unset gen_pass
    echo "Created persistent signing keystore: $keystore_file (alias=$key_alias)"
  fi
}

export GOTOOLCHAIN="${GOTOOLCHAIN:-auto}"

if ! command -v go >/dev/null 2>&1; then
  echo "Error: go binary not found in PATH" >&2
  exit 1
fi

ANDROID_HOME="$(detect_android_sdk || true)"
if [ -z "$ANDROID_HOME" ]; then
  echo "Error: Android SDK not found. Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
  exit 1
fi
export ANDROID_HOME
export ANDROID_SDK_ROOT="$ANDROID_HOME"

NDK_DIR="$(detect_ndk_dir "$ANDROID_HOME" || true)"
if [ -z "$NDK_DIR" ]; then
  echo "Error: Android NDK not found. Set ANDROID_NDK_HOME or install NDK under $ANDROID_HOME/ndk/." >&2
  exit 1
fi

TOOLCHAIN="$(detect_ndk_toolchain "$NDK_DIR" || true)"
if [ -z "$TOOLCHAIN" ]; then
  echo "Error: aarch64-linux-android26-clang not found under $NDK_DIR/toolchains/llvm/prebuilt" >&2
  exit 1
fi

echo "==> Toolchain"
echo "    Go:    $(go version)"
echo "    SDK:   $ANDROID_HOME"
echo "    NDK:   $NDK_DIR"
echo "    Clang: $TOOLCHAIN/bin/aarch64-linux-android26-clang"

echo "==> Compiling Go c-shared libagytsnet.so (android/arm64)"
SO_OUT="$ANDROID_DIR/app/src/main/jniLibs/arm64-v8a/libagytsnet.so"
mkdir -p "$(dirname "$SO_OUT")"
(
  cd "$ANDROID_DIR/go-tsnet"
  GOOS=android GOARCH=arm64 CGO_ENABLED=1 \
    CC="$TOOLCHAIN/bin/aarch64-linux-android26-clang" \
    CXX="$TOOLCHAIN/bin/aarch64-linux-android26-clang++" \
    go build -buildmode=c-shared -trimpath -buildvcs=false -ldflags="-s -w" \
    -o "$SO_OUT" .
)

echo "==> Verifying JNI exports in libagytsnet.so (13/13)"
LLVM_NM="$TOOLCHAIN/bin/llvm-nm"
EXPECTED_SYMBOLS=(
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeStart
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeStop
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeGetState
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeConnectQr
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeDisconnectTarget
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeProbeTarget
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeLogoutAndReset
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeGetRecentLogs
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeNotifyNetworkChanged
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeCheckUpdate
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeDownloadUpdate
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeGetUpdateProgress
  Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeCancelUpdate
)
EXPORTS="$("$LLVM_NM" -D --defined-only "$SO_OUT")"
for sym in "${EXPECTED_SYMBOLS[@]}"; do
  if ! grep -qw "$sym" <<<"$EXPORTS"; then
    echo "Error: missing JNI export symbol: $sym" >&2
    exit 1
  fi
done
SO_SIZE="$(ls -lh "$SO_OUT" | awk '{print $5}')"
SO_SHA="$(sha256_file "$SO_OUT")"
echo "    libagytsnet.so OK: size=${SO_SIZE} sha256=${SO_SHA} (${#EXPECTED_SYMBOLS[@]}/${#EXPECTED_SYMBOLS[@]} JNI symbols verified)"

if [ "$SO_ONLY" = "1" ]; then
  echo "==> Done (--so-only)."
  exit 0
fi

JAVA_HOME="$(detect_java_home || true)"
if [ -z "$JAVA_HOME" ]; then
  echo "Error: JDK 17/21 not found. Set JAVA_HOME." >&2
  exit 1
fi
export JAVA_HOME
echo "    Java:  $JAVA_HOME"

if [ "$PERSISTENT_SIGNING" = "1" ]; then
  echo "==> Ensuring persistent signing keystore"
  ensure_persistent_signing
fi

GRADLE_EXTRA_ARGS=()
if [ -n "$VERSION_CODE_OVERRIDE" ]; then
  GRADLE_EXTRA_ARGS+=("-Pagymobile.versionCode=${VERSION_CODE_OVERRIDE}")
fi
if [ -n "$VERSION_NAME_OVERRIDE" ]; then
  GRADLE_EXTRA_ARGS+=("-Pagymobile.versionName=${VERSION_NAME_OVERRIDE}")
fi

GRADLE_TASKS=(assembleDebug)
if [ "$SKIP_TESTS" != "1" ]; then
  GRADLE_TASKS=(testDebugUnitTest assembleDebug)
fi

echo "==> Building Android APK via Gradle (${GRADLE_TASKS[*]})"
(
  cd "$ANDROID_DIR"
  chmod +x ./gradlew
  ./gradlew \
    "${GRADLE_TASKS[@]}" \
    ${GRADLE_EXTRA_ARGS[@]+"${GRADLE_EXTRA_ARGS[@]}"} \
    --no-daemon --console=plain
)

BUILT_APK="$ANDROID_DIR/app/build/outputs/apk/debug/app-debug.apk"
if [ ! -f "$BUILT_APK" ]; then
  echo "Error: expected APK not found at $BUILT_APK" >&2
  exit 1
fi

mkdir -p "$DIST_DIR"
TMP_LOCAL_APK="${OUT_APK}.tmp.$$"
TMP_PUB_APK=""
TMP_PUB_MANIFEST=""
trap 'rm -f "$TMP_LOCAL_APK" "$TMP_PUB_APK" "$TMP_PUB_MANIFEST"' EXIT
cp "$BUILT_APK" "$TMP_LOCAL_APK"
mv -f "$TMP_LOCAL_APK" "$OUT_APK"

LOCAL_SIZE_HUMAN="$(ls -lh "$OUT_APK" | awk '{print $5}')"
LOCAL_SIZE_BYTES="$(file_size_bytes "$OUT_APK")"
LOCAL_SHA="$(sha256_file "$OUT_APK")"

BUILD_TOOLS_DIR="$(find_build_tools "$ANDROID_HOME" || true)"
APKSIGNER_BIN="${BUILD_TOOLS_DIR:+${BUILD_TOOLS_DIR}/apksigner}"
AAPT2_BIN="${BUILD_TOOLS_DIR:+${BUILD_TOOLS_DIR}/aapt2}"
if [ -z "$APKSIGNER_BIN" ] || [ ! -x "$APKSIGNER_BIN" ]; then
  APKSIGNER_BIN="$(command -v apksigner 2>/dev/null || true)"
fi
if [ -z "$AAPT2_BIN" ] || [ ! -x "$AAPT2_BIN" ]; then
  AAPT2_BIN="$(command -v aapt2 2>/dev/null || true)"
fi

CERT_SHA256=""
APK_PACKAGE_NAME=""
APK_VERSION_CODE=""
APK_VERSION_NAME=""
APK_MIN_SDK=""
APK_ABI="arm64-v8a"

if [ -n "$APKSIGNER_BIN" ] && [ -n "$AAPT2_BIN" ]; then
  echo "==> Inspecting APK metadata (apksigner + aapt2)"
  CERT_OUTPUT="$("$APKSIGNER_BIN" verify --print-certs "$OUT_APK")"
  CERT_SHA256="$(printf '%s\n' "$CERT_OUTPUT" | sed -nE 's/^Signer #1 certificate SHA-256 digest: ([0-9a-fA-F]{64}).*/\1/p' | head -1 | tr '[:upper:]' '[:lower:]')"
  BADGING="$("$AAPT2_BIN" dump badging "$OUT_APK")"
  PKG_LINE="$(printf '%s\n' "$BADGING" | grep -m1 '^package: ' || true)"
  APK_PACKAGE_NAME="$(printf '%s\n' "$PKG_LINE" | sed -nE "s/^package:[[:space:]]+name='([^']+)'.*/\1/p")"
  APK_VERSION_CODE="$(printf '%s\n' "$PKG_LINE" | sed -nE "s/.*[[:space:]]versionCode='([0-9]+)'.*/\1/p")"
  APK_VERSION_NAME="$(printf '%s\n' "$PKG_LINE" | sed -nE "s/.*[[:space:]]versionName='([^']+)'.*/\1/p")"
  APK_MIN_SDK="$(printf '%s\n' "$BADGING" | sed -nE "s/^(minSdkVersion|sdkVersion):'([0-9]+)'.*/\2/p" | head -1)"
  APK_ABI_DETECTED="$(printf '%s\n' "$BADGING" | sed -nE "s/^native-code: '([^']+)'.*/\1/p" | head -1)"
  APK_ABI="${APK_ABI_DETECTED:-arm64-v8a}"
elif [ "$DO_PUBLISH" = "1" ]; then
  echo "Error: apksigner/aapt2 not found; required for --publish. Install Android SDK build-tools." >&2
  exit 1
fi

if [ "$DO_PUBLISH" = "1" ]; then
  if ! [[ "$CERT_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Error: failed to extract 64-hex signing cert SHA-256 from apksigner output" >&2
    exit 1
  fi
  if [ -z "$APK_PACKAGE_NAME" ] || [ -z "$APK_VERSION_CODE" ] || [ -z "$APK_VERSION_NAME" ] || [ -z "$APK_MIN_SDK" ]; then
    echo "Error: failed to parse required metadata from aapt2 dump badging" >&2
    exit 1
  fi
  if [ "$APK_PACKAGE_NAME" != "work.tbruce.agymobile" ]; then
    echo "Error: unexpected packageName '${APK_PACKAGE_NAME}' (expected work.tbruce.agymobile)" >&2
    exit 1
  fi

  if [ "$HAS_CUSTOM_NOTES" != "1" ]; then
    RELEASE_NOTES="Antigravity Mobile Connect v${APK_VERSION_NAME} (build ${APK_VERSION_CODE})"
  fi
  PUBLISHED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

  DATA_DIR="${AGY_MOBILE_DATA_DIR:-$HOME/.gemini/antigravity/plugin_data/agy-mobile-bridge}"
  UPDATES_DIR="${DATA_DIR}/updates"
  echo "==> Publishing update package atomically to ${UPDATES_DIR}"
  (umask 077 && mkdir -p "$UPDATES_DIR")
  chmod 700 "$UPDATES_DIR"

  TMP_PUB_APK="${UPDATES_DIR}/.latest.apk.tmp.$$"
  TMP_PUB_MANIFEST="${UPDATES_DIR}/.manifest.json.tmp.$$"

  cp "$OUT_APK" "$TMP_PUB_APK"
  chmod 600 "$TMP_PUB_APK"
  mv -f "$TMP_PUB_APK" "${UPDATES_DIR}/latest.apk"

  if command -v jq >/dev/null 2>&1; then
    (
      umask 077
      jq -n \
        --arg packageName "$APK_PACKAGE_NAME" \
        --argjson versionCode "$APK_VERSION_CODE" \
        --arg versionName "$APK_VERSION_NAME" \
        --argjson minSdk "$APK_MIN_SDK" \
        --arg abi "$APK_ABI" \
        --argjson sizeBytes "$LOCAL_SIZE_BYTES" \
        --arg sha256 "$LOCAL_SHA" \
        --arg certSha256 "$CERT_SHA256" \
        --arg publishedAt "$PUBLISHED_AT" \
        --arg notes "$RELEASE_NOTES" \
        '{
          schemaVersion: 1,
          packageName: $packageName,
          versionCode: $versionCode,
          versionName: $versionName,
          minSdk: $minSdk,
          abi: $abi,
          sizeBytes: $sizeBytes,
          sha256: $sha256,
          certSha256: $certSha256,
          publishedAt: $publishedAt,
          notes: $notes,
          apkFile: "latest.apk"
        }' >"$TMP_PUB_MANIFEST"
    )
  elif command -v python3 >/dev/null 2>&1; then
    (
      umask 077
      python3 - "$TMP_PUB_MANIFEST" "$APK_PACKAGE_NAME" "$APK_VERSION_CODE" "$APK_VERSION_NAME" \
        "$APK_MIN_SDK" "$APK_ABI" "$LOCAL_SIZE_BYTES" "$LOCAL_SHA" "$CERT_SHA256" "$PUBLISHED_AT" "$RELEASE_NOTES" <<'PY_EOF'
import json, sys
out, pkg, vc, vn, min_sdk, abi, size_bytes, sha, cert_sha, published_at, notes = sys.argv[1:]
manifest = {
    "schemaVersion": 1,
    "packageName": pkg,
    "versionCode": int(vc),
    "versionName": vn,
    "minSdk": int(min_sdk),
    "abi": abi,
    "sizeBytes": int(size_bytes),
    "sha256": sha,
    "certSha256": cert_sha,
    "publishedAt": published_at,
    "notes": notes,
    "apkFile": "latest.apk",
}
with open(out, "w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)
    f.write("\n")
PY_EOF
    )
  else
    echo "Error: neither jq nor python3 found to generate manifest.json safely" >&2
    exit 1
  fi
  chmod 600 "$TMP_PUB_MANIFEST"
  mv -f "$TMP_PUB_MANIFEST" "${UPDATES_DIR}/manifest.json"
fi

if [ "$DO_INSTALL" = "1" ]; then
  echo "==> Installing APK via adb (--install)"
  ADB_BIN=""
  for cand in "$ANDROID_HOME/platform-tools/adb" "$(command -v adb 2>/dev/null || true)"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      ADB_BIN="$cand"
      break
    fi
  done
  if [ -z "$ADB_BIN" ]; then
    echo "Error: adb not found; install Android SDK platform-tools or add adb to PATH." >&2
    exit 1
  fi
  "$ADB_BIN" install -r "$OUT_APK"
fi

echo "==> Build complete!"
echo "    APK:         ${OUT_APK}"
if [ -n "$APK_PACKAGE_NAME" ]; then
  echo "    Package:     ${APK_PACKAGE_NAME} v${APK_VERSION_NAME} (versionCode=${APK_VERSION_CODE}, minSdk=${APK_MIN_SDK}, abi=${APK_ABI})"
fi
echo "    Size:        ${LOCAL_SIZE_HUMAN} (${LOCAL_SIZE_BYTES} bytes)"
echo "    SHA256:      ${LOCAL_SHA}"
if [ -n "$CERT_SHA256" ]; then
  echo "    Cert SHA256: ${CERT_SHA256}"
fi
if [ "$DO_PUBLISH" = "1" ]; then
  echo "    Published:   ${UPDATES_DIR}/manifest.json + latest.apk"
fi
