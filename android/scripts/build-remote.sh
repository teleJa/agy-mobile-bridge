#!/usr/bin/env bash
# Remotely builds libagytsnet.so (Go c-shared + Android NDK) and the Android
# arm64-v8a APK on a user-specified SSH build host (macOS or Linux) using a
# persistent signing keystore, pulls the APK into android/dist/, and atomically
# publishes latest.apk + manifest.json into the local Desktop Bridge plugin data
# updates/ directory.
#
# Usage:
#   REMOTE_HOST=user@build-host ./android/scripts/build-remote.sh [options]
#   ./android/scripts/build-remote.sh --host user@build-host [options]
#
# Options:
#   --host <user@host|host>  Remote SSH target (required unless REMOTE_HOST is set)
#   --user <username>        SSH username when --host / REMOTE_HOST omits user@
#   --proxy <url>            Optional HTTP proxy URL on remote host (e.g. http://127.0.0.1:8080)
#   --so-only                Build only libagytsnet.so and verify 13/13 JNI exports
#   --skip-tests             Skip Gradle testDebugUnitTest on remote host
#   --version-code <N>       Override Android versionCode (-Pagymobile.versionCode=<N>)
#   --version-name <X.Y.Z>   Override Android versionName (-Pagymobile.versionName=<X.Y.Z>)
#   --notes "<text>"         Release notes written into manifest.json
#   --install                Run `adb install -r` on the remote host after build
#   --no-publish             Skip publishing latest.apk + manifest.json locally
#   -h, --help               Show this help
#
# Optional env overrides:
#   REMOTE_HOST=...          Remote SSH host or user@host (required if --host omitted)
#   REMOTE_USER=...          SSH username if REMOTE_HOST omits user@
#   REMOTE_DIR=...           Remote relative build dir under $HOME (default: build/agy-mobile-android)
#   REMOTE_PROXY_URL=...     Optional HTTP proxy URL on remote host (e.g. http://127.0.0.1:8080)
#   NDK_VERSION=...          Preferred NDK version on remote host (default: auto-detect latest)
#   AGY_MOBILE_DATA_DIR=...  Local plugin data dir (default: ~/.gemini/antigravity/plugin_data/agy-mobile-bridge)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ANDROID_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DIST_DIR="$ANDROID_DIR/dist"
OUT_APK="$DIST_DIR/agy-mobile-connect-debug.apk"

REMOTE_HOST="${REMOTE_HOST:-}"
REMOTE_USER="${REMOTE_USER:-}"
REMOTE_DIR_REL="${REMOTE_DIR:-build/agy-mobile-android}"
REMOTE_PROXY_URL="${REMOTE_PROXY_URL:-}"
NDK_VERSION="${NDK_VERSION:-}"

SO_ONLY=0
SKIP_TESTS=0
DO_INSTALL=0
NO_PUBLISH=0
VERSION_CODE_OVERRIDE=""
VERSION_NAME_OVERRIDE=""
RELEASE_NOTES=""
HAS_CUSTOM_NOTES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --host)
      [ $# -ge 2 ] || { echo "Error: --host requires a value" >&2; exit 2; }
      REMOTE_HOST="$2"
      shift 2
      ;;
    --host=*)
      REMOTE_HOST="${1#*=}"
      shift
      ;;
    --user)
      [ $# -ge 2 ] || { echo "Error: --user requires a value" >&2; exit 2; }
      REMOTE_USER="$2"
      shift 2
      ;;
    --user=*)
      REMOTE_USER="${1#*=}"
      shift
      ;;
    --proxy)
      [ $# -ge 2 ] || { echo "Error: --proxy requires a value" >&2; exit 2; }
      REMOTE_PROXY_URL="$2"
      shift 2
      ;;
    --proxy=*)
      REMOTE_PROXY_URL="${1#*=}"
      shift
      ;;
    --so-only)
      SO_ONLY=1
      shift
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    --install)
      DO_INSTALL=1
      shift
      ;;
    --no-publish)
      NO_PUBLISH=1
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

if [ -z "$REMOTE_HOST" ]; then
  echo "Error: remote build host is required. Pass --host user@host or set REMOTE_HOST." >&2
  exit 2
fi
if [ -n "$VERSION_CODE_OVERRIDE" ] && ! [[ "$VERSION_CODE_OVERRIDE" =~ ^[1-9][0-9]*$ ]]; then
  echo "Error: --version-code must be a positive integer (got: $VERSION_CODE_OVERRIDE)" >&2
  exit 2
fi
if [ -n "$VERSION_NAME_OVERRIDE" ] && ! [[ "$VERSION_NAME_OVERRIDE" =~ ^[0-9A-Za-z._+-]+$ ]]; then
  echo "Error: --version-name contains invalid characters (got: $VERSION_NAME_OVERRIDE)" >&2
  exit 2
fi

if [[ "$REMOTE_HOST" == *@* ]] || [ -z "$REMOTE_USER" ]; then
  TARGET="$REMOTE_HOST"
else
  TARGET="${REMOTE_USER}@${REMOTE_HOST}"
fi

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=5 -o LogLevel=ERROR)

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

find_local_build_tools() {
  local sdk bt latest=""
  for sdk in \
    "${ANDROID_HOME:-}" \
    "${ANDROID_SDK_ROOT:-}" \
    "/opt/homebrew/share/android-commandlinetools" \
    "$HOME/Library/Android/sdk" \
    "$HOME/Android/Sdk"; do
    if [ -n "$sdk" ] && [ -d "$sdk/build-tools" ]; then
      while IFS= read -r bt; do
        if [ -n "$bt" ] && [ -x "$bt/apksigner" ] && [ -x "$bt/aapt2" ]; then
          latest="$bt"
        fi
      done < <(ls -d "$sdk"/build-tools/* 2>/dev/null | sort -V)
      if [ -n "$latest" ]; then
        echo "$latest"
        return 0
      fi
    fi
  done
  return 1
}

echo "==> Verifying SSH connectivity to ${TARGET}"
if ! ssh "${SSH_OPTS[@]}" "$TARGET" "true" >/dev/null 2>&1; then
  echo "Error: cannot reach remote build host '${TARGET}' via SSH (BatchMode=yes)." >&2
  exit 1
fi

echo "==> Syncing ${ANDROID_DIR}/ -> ${TARGET}:~/${REMOTE_DIR_REL}/"
ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p \"\$HOME/${REMOTE_DIR_REL}\""
rsync -az --delete \
  --exclude='.gradle/' \
  --exclude='.kotlin/' \
  --exclude='build/' \
  --exclude='app/build/' \
  --exclude='dist/' \
  --exclude='local.properties' \
  --exclude='app/src/main/jniLibs/' \
  --exclude='.idea/' \
  --exclude='.DS_Store' \
  -e "ssh ${SSH_OPTS[*]}" \
  "${ANDROID_DIR}/" "${TARGET}:${REMOTE_DIR_REL}/"

# Seed the Gradle wrapper distribution from the local cache when present
# and missing on the remote host.
GRADLE_VER="$(grep -E '^distributionUrl=' "${ANDROID_DIR}/gradle/wrapper/gradle-wrapper.properties" | sed -E 's/.*gradle-([0-9.]+-bin)\.zip.*/\1/' || true)"
if [ -n "$GRADLE_VER" ]; then
  LOCAL_DIST_ZIP="$(ls "$HOME/.gradle/wrapper/dists/gradle-${GRADLE_VER}"/*/gradle-"${GRADLE_VER}".zip 2>/dev/null | head -1 || true)"
  if [ -n "$LOCAL_DIST_ZIP" ] && [ -f "${LOCAL_DIST_ZIP}.ok" ]; then
    DIST_HASH="$(basename "$(dirname "$LOCAL_DIST_ZIP")")"
    REMOTE_DIST_DIR="\$HOME/.gradle/wrapper/dists/gradle-${GRADLE_VER}/${DIST_HASH}"
    if ! ssh "${SSH_OPTS[@]}" "$TARGET" "[ -f \"${REMOTE_DIST_DIR}/gradle-${GRADLE_VER}.zip.ok\" ]"; then
      echo "==> Seeding Gradle ${GRADLE_VER} zip from local cache over SSH..."
      ssh "${SSH_OPTS[@]}" "$TARGET" "rm -rf \"${REMOTE_DIST_DIR}\" && mkdir -p \"${REMOTE_DIST_DIR}\""
      scp "${SSH_OPTS[@]}" "$LOCAL_DIST_ZIP" "${TARGET}:.gradle/wrapper/dists/gradle-${GRADLE_VER}/${DIST_HASH}/gradle-${GRADLE_VER}.zip"
      ssh "${SSH_OPTS[@]}" "$TARGET" "cd \"${REMOTE_DIST_DIR}\" && unzip -q -o \"gradle-${GRADLE_VER}.zip\" && touch \"gradle-${GRADLE_VER}.zip.ok\""
    fi
  fi
fi

REMOTE_ENV_PREFIX="$(printf 'REMOTE_DIR_REL=%q NDK_VERSION=%q REMOTE_PROXY_URL=%q SO_ONLY=%q SKIP_TESTS=%q DO_INSTALL=%q VERSION_CODE_OVERRIDE=%q VERSION_NAME_OVERRIDE=%q' \
  "$REMOTE_DIR_REL" "$NDK_VERSION" "$REMOTE_PROXY_URL" "$SO_ONLY" "$SKIP_TESTS" "$DO_INSTALL" "$VERSION_CODE_OVERRIDE" "$VERSION_NAME_OVERRIDE")"

echo "==> Running remote build on ${TARGET} (SO_ONLY=${SO_ONLY}, SKIP_TESTS=${SKIP_TESTS}, DO_INSTALL=${DO_INSTALL})"
ssh "${SSH_OPTS[@]}" "$TARGET" "${REMOTE_ENV_PREFIX} bash -s" <<'REMOTE_EOF'
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:$HOME/.local/bin:$HOME/go/bin:$PATH"
export GOTOOLCHAIN=auto

remote_sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
  else
    sha256sum "$1" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
  fi
}

ANDROID_SDK=""
for cand in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "/opt/homebrew/share/android-commandlinetools" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do
  if [ -n "$cand" ] && [ -d "$cand" ]; then
    ANDROID_SDK="$cand"
    break
  fi
done
if [ -z "$ANDROID_SDK" ]; then
  echo "Error: Android SDK not found on remote host." >&2
  exit 1
fi
export ANDROID_HOME="$ANDROID_SDK"
export ANDROID_SDK_ROOT="$ANDROID_SDK"

REMOTE_DIR="$HOME/$REMOTE_DIR_REL"
NDK_DIR=""
if [ -n "${ANDROID_NDK_HOME:-}" ] && [ -d "${ANDROID_NDK_HOME}" ]; then
  NDK_DIR="${ANDROID_NDK_HOME}"
elif [ -n "$NDK_VERSION" ] && [ -d "$ANDROID_HOME/ndk/$NDK_VERSION" ]; then
  NDK_DIR="$ANDROID_HOME/ndk/$NDK_VERSION"
elif [ -d "$ANDROID_HOME/ndk" ]; then
  NDK_DIR="$(ls -d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -1 || true)"
fi
if [ -z "$NDK_DIR" ] || [ ! -d "$NDK_DIR" ]; then
  echo "Error: Android NDK not found under $ANDROID_HOME/ndk on remote host" >&2
  exit 1
fi

TOOLCHAIN=""
case "$(uname -s)" in
  Darwin)
    for tag in darwin-arm64 darwin-x86_64; do
      if [ -x "$NDK_DIR/toolchains/llvm/prebuilt/$tag/bin/aarch64-linux-android26-clang" ]; then
        TOOLCHAIN="$NDK_DIR/toolchains/llvm/prebuilt/$tag"
        break
      fi
    done
    ;;
  Linux)
    if [ -x "$NDK_DIR/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android26-clang" ]; then
      TOOLCHAIN="$NDK_DIR/toolchains/llvm/prebuilt/linux-x86_64"
    fi
    ;;
esac
if [ -z "$TOOLCHAIN" ]; then
  echo "Error: aarch64-linux-android26-clang not found under $NDK_DIR/toolchains/llvm/prebuilt" >&2
  exit 1
fi

if [ -z "${JAVA_HOME:-}" ] || [ ! -x "${JAVA_HOME}/bin/java" ]; then
  if [ "$(uname -s)" = "Darwin" ] && [ -x /usr/libexec/java_home ]; then
    JAVA_HOME="$(/usr/libexec/java_home -v 21 2>/dev/null || /usr/libexec/java_home -v 17 2>/dev/null || true)"
  elif command -v java >/dev/null 2>&1; then
    JAVA_BIN="$(readlink -f "$(command -v java)" 2>/dev/null || command -v java)"
    JAVA_HOME="$(cd "$(dirname "$JAVA_BIN")/.." && pwd)"
  fi
fi
if [ -z "${JAVA_HOME:-}" ] || [ ! -x "${JAVA_HOME}/bin/java" ]; then
  echo "Error: JDK 17/21 not found on remote host" >&2
  exit 1
fi
export JAVA_HOME

echo "--- Toolchain ---"
echo "Go:      $(go version)"
echo "Java:    $JAVA_HOME"
echo "SDK:     $ANDROID_HOME"
echo "NDK:     $NDK_DIR"
echo "Clang:   $TOOLCHAIN/bin/aarch64-linux-android26-clang"

echo "--- Compiling Go c-shared libagytsnet.so (android/arm64) ---"
cd "$REMOTE_DIR/go-tsnet"
SO_OUT="../app/src/main/jniLibs/arm64-v8a/libagytsnet.so"
mkdir -p "$(dirname "$SO_OUT")"

GOOS=android GOARCH=arm64 CGO_ENABLED=1 \
  CC="$TOOLCHAIN/bin/aarch64-linux-android26-clang" \
  CXX="$TOOLCHAIN/bin/aarch64-linux-android26-clang++" \
  go build -buildmode=c-shared -trimpath -buildvcs=false -ldflags="-s -w" \
  -o "$SO_OUT" .

echo "--- Verifying JNI exports in libagytsnet.so (13/13) ---"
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
SO_SHA="$(remote_sha256 "$SO_OUT")"
echo "libagytsnet.so OK: size=${SO_SIZE} sha256=${SO_SHA} (all ${#EXPECTED_SYMBOLS[@]}/${#EXPECTED_SYMBOLS[@]} JNI symbols verified)"

if [ "$SO_ONLY" = "1" ]; then
  echo "--- SO_ONLY=1: skipping Gradle build ---"
  exit 0
fi

echo "--- Ensuring persistent signing keystore on remote host ---"
SIGNING_DIR="$HOME/.agy-mobile-signing"
KEYSTORE_FILE="$SIGNING_DIR/agy-mobile-release.p12"
SIGNING_ENV="$SIGNING_DIR/signing.env"

if [ -f "$KEYSTORE_FILE" ] && [ -f "$SIGNING_ENV" ]; then
  chmod 700 "$SIGNING_DIR"
  chmod 600 "$KEYSTORE_FILE" "$SIGNING_ENV"
  # shellcheck disable=SC1090
  set -a
  source "$SIGNING_ENV"
  set +a
  if [ -z "${AGY_KEYSTORE_FILE:-}" ] || [ -z "${AGY_KEYSTORE_PASSWORD:-}" ] || [ -z "${AGY_KEY_ALIAS:-}" ] || [ -z "${AGY_KEY_PASSWORD:-}" ]; then
    echo "Error: $SIGNING_ENV is missing required AGY_KEYSTORE_* variables; refusing to overwrite keystore." >&2
    exit 1
  fi
  echo "Using existing persistent keystore: $AGY_KEYSTORE_FILE (alias=$AGY_KEY_ALIAS)"
elif [ -e "$KEYSTORE_FILE" ] || [ -e "$SIGNING_ENV" ]; then
  echo "Error: partial signing state detected under $SIGNING_DIR; refusing to overwrite existing signing identity." >&2
  exit 1
else
  (umask 077 && mkdir -p "$SIGNING_DIR")
  chmod 700 "$SIGNING_DIR"
  GEN_PASS="$(openssl rand -hex 24)"
  KEY_ALIAS="agy-mobile"
  export AGY_KEYSTORE_FILE="$KEYSTORE_FILE"
  export AGY_KEYSTORE_PASSWORD="$GEN_PASS"
  export AGY_KEY_ALIAS="$KEY_ALIAS"
  export AGY_KEY_PASSWORD="$GEN_PASS"

  "$JAVA_HOME/bin/keytool" -genkeypair -noprompt \
    -storetype PKCS12 \
    -keystore "$KEYSTORE_FILE" \
    -alias "$KEY_ALIAS" \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -storepass:env AGY_KEYSTORE_PASSWORD \
    -keypass:env AGY_KEY_PASSWORD \
    -dname "CN=Antigravity Mobile Connect, OU=Mobile, O=AgyMobileBridge"

  TMP_ENV="$SIGNING_DIR/.signing.env.tmp.$$"
  (
    umask 077
    cat >"$TMP_ENV" <<ENV_EOF
export AGY_KEYSTORE_FILE="$KEYSTORE_FILE"
export AGY_KEYSTORE_PASSWORD="$GEN_PASS"
export AGY_KEY_ALIAS="$KEY_ALIAS"
export AGY_KEY_PASSWORD="$GEN_PASS"
ENV_EOF
  )
  chmod 600 "$KEYSTORE_FILE" "$TMP_ENV"
  mv -f "$TMP_ENV" "$SIGNING_ENV"
  unset GEN_PASS
  echo "Created persistent signing keystore: $KEYSTORE_FILE (alias=$KEY_ALIAS)"
fi

echo "--- Building Android APK via Gradle ---"
cd "$REMOTE_DIR"
chmod +x ./gradlew

GRADLE_PROXY_ARGS=()
if [ -n "${REMOTE_PROXY_URL:-}" ]; then
  PROXY_STRIPPED="${REMOTE_PROXY_URL#http://}"
  PROXY_STRIPPED="${PROXY_STRIPPED#https://}"
  PROXY_STRIPPED="${PROXY_STRIPPED%%/*}"
  PROXY_HOST="${PROXY_STRIPPED%:*}"
  PROXY_PORT="${PROXY_STRIPPED##*:}"
  if [ -z "$PROXY_HOST" ] || ! [[ "$PROXY_PORT" =~ ^[0-9]+$ ]]; then
    echo "Error: invalid REMOTE_PROXY_URL '${REMOTE_PROXY_URL}' (expected http://host:port)" >&2
    exit 2
  fi
  echo "Configuring remote Gradle proxy ${PROXY_HOST}:${PROXY_PORT}"
  export http_proxy="$REMOTE_PROXY_URL"
  export https_proxy="$REMOTE_PROXY_URL"
  export GRADLE_OPTS="${GRADLE_OPTS:-} -Dhttp.proxyHost=${PROXY_HOST} -Dhttp.proxyPort=${PROXY_PORT} -Dhttps.proxyHost=${PROXY_HOST} -Dhttps.proxyPort=${PROXY_PORT} -Dhttp.nonProxyHosts=localhost|127.0.0.1"
  GRADLE_PROXY_ARGS=(
    "-Dhttp.proxyHost=${PROXY_HOST}"
    "-Dhttp.proxyPort=${PROXY_PORT}"
    "-Dhttps.proxyHost=${PROXY_HOST}"
    "-Dhttps.proxyPort=${PROXY_PORT}"
    "-Dhttp.nonProxyHosts=localhost|127.0.0.1"
  )
fi

GRADLE_EXTRA_ARGS=()
if [ -n "${VERSION_CODE_OVERRIDE:-}" ]; then
  GRADLE_EXTRA_ARGS+=("-Pagymobile.versionCode=${VERSION_CODE_OVERRIDE}")
fi
if [ -n "${VERSION_NAME_OVERRIDE:-}" ]; then
  GRADLE_EXTRA_ARGS+=("-Pagymobile.versionName=${VERSION_NAME_OVERRIDE}")
fi

GRADLE_TASKS=(assembleDebug)
if [ "$SKIP_TESTS" != "1" ]; then
  GRADLE_TASKS=(testDebugUnitTest assembleDebug)
fi

GRADLE_OK=0
for attempt in 1 2 3; do
  if ./gradlew \
    "${GRADLE_TASKS[@]}" \
    ${GRADLE_EXTRA_ARGS[@]+"${GRADLE_EXTRA_ARGS[@]}"} \
    ${GRADLE_PROXY_ARGS[@]+"${GRADLE_PROXY_ARGS[@]}"} \
    --no-daemon --console=plain --max-workers=4; then
    GRADLE_OK=1
    break
  fi
  if [ "$attempt" -lt 3 ]; then
    echo "Gradle attempt ${attempt} failed; retrying..."
    sleep 2
  fi
done
if [ "$GRADLE_OK" != "1" ]; then
  echo "Error: Gradle build failed after 3 attempts" >&2
  exit 1
fi

APK_PATH="$REMOTE_DIR/app/build/outputs/apk/debug/app-debug.apk"
if [ ! -f "$APK_PATH" ]; then
  echo "Error: expected APK not found at $APK_PATH" >&2
  exit 1
fi
APK_SIZE="$(ls -lh "$APK_PATH" | awk '{print $5}')"
APK_SHA="$(remote_sha256 "$APK_PATH")"
echo "Remote APK OK: size=${APK_SIZE} sha256=${APK_SHA}"

if [ "$DO_INSTALL" = "1" ]; then
  echo "--- Installing APK onto device attached to remote host (--install) ---"
  ADB_BIN=""
  for cand in "$HOME/.local/bin/adb" "$ANDROID_HOME/platform-tools/adb" "$(command -v adb 2>/dev/null || true)"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      ADB_BIN="$cand"
      break
    fi
  done
  if [ -z "$ADB_BIN" ]; then
    echo "Error: adb not found on remote host" >&2
    exit 1
  fi
  "$ADB_BIN" install -r "$APK_PATH"
fi
REMOTE_EOF

if [ "$SO_ONLY" = "1" ]; then
  echo "==> Done (--so-only)."
  exit 0
fi

mkdir -p "$DIST_DIR"
TMP_LOCAL_APK="${OUT_APK}.tmp.$$"
TMP_PUB_APK=""
TMP_PUB_MANIFEST=""
trap 'rm -f "$TMP_LOCAL_APK" "$TMP_PUB_APK" "$TMP_PUB_MANIFEST"' EXIT
echo "==> Pulling APK to ${OUT_APK}"
scp "${SSH_OPTS[@]}" "${TARGET}:${REMOTE_DIR_REL}/app/build/outputs/apk/debug/app-debug.apk" "$TMP_LOCAL_APK"
mv -f "$TMP_LOCAL_APK" "$OUT_APK"

LOCAL_SIZE_HUMAN="$(ls -lh "$OUT_APK" | awk '{print $5}')"
LOCAL_SIZE_BYTES="$(stat -f%z "$OUT_APK" 2>/dev/null || stat -c%s "$OUT_APK")"
LOCAL_SHA="$(sha256_file "$OUT_APK")"

BUILD_TOOLS_DIR="$(find_local_build_tools || true)"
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
  echo "==> Inspecting pulled APK metadata (apksigner + aapt2)"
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
elif [ "$NO_PUBLISH" != "1" ]; then
  echo "Error: local apksigner/aapt2 not found; set ANDROID_HOME to Android SDK with build-tools or pass --no-publish." >&2
  exit 1
fi

if [ "$NO_PUBLISH" != "1" ]; then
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

  # Publish APK first, then atomically swap manifest.json so readers never observe
  # a manifest referencing a missing or differently-sized APK.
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
if [ "$NO_PUBLISH" != "1" ]; then
  echo "    Published:   ${UPDATES_DIR}/manifest.json + latest.apk"
else
  echo "    Published:   skipped (--no-publish)"
fi
