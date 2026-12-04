#!/bin/sh
# Unified installer for Antigravity Mobile Connect (agy-mobile-bridge)
# Supports macOS and Linux (POSIX sh). Installs prebuilt Release ZIPs with zero
# npm install, or builds from source when plugin/dist/ is not yet present.
set -eu

PLUGIN_NAME="agy-mobile-bridge"
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
PLUGIN_SRC="${SCRIPT_DIR}/plugin"

DRY_RUN=0
SKIP_BUILD=0
TARGET_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_NAME}"
DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/${PLUGIN_NAME}"

usage() {
  cat <<'EOF'
Usage: sh ./install.sh [options]

Install or upgrade the Antigravity Mobile Connect (agy-mobile-bridge) desktop plugin.

Options:
  --plugin-dir <path>  Target plugin directory
                       (default: $HOME/.gemini/config/plugins/agy-mobile-bridge)
  --skip-build         Skip npm install & build (requires prebuilt plugin/dist/)
  --dry-run            Show planned actions without modifying any files
  -h, --help           Show this help message and exit

Notes:
  - If plugin/dist/ artifacts are already present (for example from a Release ZIP),
    install.sh installs directly without running npm install.
  - Upgrades replace the plugin directory atomically and NEVER modify
    ~/.gemini/config/config.json or delete paired devices / settings under
    ~/.gemini/antigravity/plugin_data/agy-mobile-bridge/.
EOF
}

die() {
  printf '[install] Error: %s\n' "$1" >&2
  exit 1
}

info() {
  printf '[install] %s\n' "$1"
}

warn() {
  printf '[install] Warning: %s\n' "$1" >&2
}

strip_trailing_slashes() {
  p="$1"
  while [ "${p}" != "/" ] && [ "${p%/}" != "${p}" ]; do
    p="${p%/}"
  done
  printf '%s' "${p}"
}

validate_safe_dir() {
  dir_val="$1"
  flag_name="$2"
  if [ -z "${dir_val}" ]; then
    die "${flag_name} must not be empty."
  fi
  case "${dir_val}" in
    .|..) die "Refusing unsafe ${flag_name}: ${dir_val}" ;;
    /*) ;;
    *) dir_val="$(pwd)/${dir_val}" ;;
  esac
  dir_val=$(strip_trailing_slashes "${dir_val}")
  home_norm=$(strip_trailing_slashes "${HOME}")
  if [ "${dir_val}" = "/" ] || [ "${dir_val}" = "${home_norm}" ]; then
    die "Refusing unsafe ${flag_name}: ${dir_val}"
  fi
  printf '%s' "${dir_val}"
}

has_prebuilt_artifacts() {
  [ -f "${PLUGIN_SRC}/dist/bridge-sidecar.mjs" ] &&
  [ -f "${PLUGIN_SRC}/dist/mcp-server.mjs" ] &&
  [ -f "${PLUGIN_SRC}/dist/desktop-ui/panel.html" ] &&
  [ -f "${PLUGIN_SRC}/dist/mobile-ui/index.html" ]
}

list_missing_artifacts() {
  for rel in \
    dist/bridge-sidecar.mjs \
    dist/mcp-server.mjs \
    dist/desktop-ui/panel.html \
    dist/mobile-ui/index.html
  do
    if [ ! -f "${PLUGIN_SRC}/${rel}" ]; then
      printf '  - plugin/%s\n' "${rel}" >&2
    fi
  done
}

find_agy_bin() {
  if command -v agy >/dev/null 2>&1; then
    command -v agy
    return 0
  fi
  for candidate in \
    "${HOME}/.local/bin/agy" \
    "/opt/homebrew/bin/agy" \
    "/usr/local/bin/agy"
  do
    if [ -x "${candidate}" ]; then
      printf '%s' "${candidate}"
      return 0
    fi
  done
  return 1
}

find_tailscale_bin() {
  if command -v tailscale >/dev/null 2>&1; then
    command -v tailscale
    return 0
  fi
  for candidate in \
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale" \
    "/opt/homebrew/bin/tailscale" \
    "/usr/local/bin/tailscale"
  do
    if [ -x "${candidate}" ]; then
      printf '%s' "${candidate}"
      return 0
    fi
  done
  return 1
}

check_node_version() {
  node_bin=$(command -v node 2>/dev/null || true)
  if [ -z "${node_bin}" ]; then
    return 1
  fi
  node_ver=$("${node_bin}" -p "process.versions.node" 2>/dev/null || true)
  node_major=${node_ver%%.*}
  case "${node_major}" in
    ''|*[!0-9]*) return 2 ;;
  esac
  if [ "${node_major}" -lt 20 ]; then
    return 2
  fi
  NODE_FOUND_VER="${node_ver}"
  return 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --plugin-dir)
      [ $# -ge 2 ] || die "--plugin-dir requires a path argument."
      TARGET_DIR="$2"
      shift 2
      ;;
    --plugin-dir=*)
      TARGET_DIR="${1#*=}"
      shift
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

TARGET_DIR=$(validate_safe_dir "${TARGET_DIR}" "--plugin-dir")

# Verify plugin manifest & static descriptors
for required_static in plugin.json mcp_config.json sidecars/bridge/sidecar.json; do
  if [ ! -f "${PLUGIN_SRC}/${required_static}" ]; then
    die "Missing plugin/${required_static} under ${SCRIPT_DIR}. Run this script from the repository root or extracted Release archive."
  fi
done

PLUGIN_VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${PLUGIN_SRC}/plugin.json" | head -n 1)
if [ -z "${PLUGIN_VERSION}" ]; then
  PLUGIN_VERSION="unknown"
fi

if has_prebuilt_artifacts; then
  BUILD_MODE="prebuilt"
elif [ "${SKIP_BUILD}" -eq 1 ]; then
  printf '[install] Error: --skip-build was specified, but required built artifacts are missing:\n' >&2
  list_missing_artifacts
  die "Run without --skip-build, or run 'npm run build' first."
else
  BUILD_MODE="source"
  if [ ! -f "${SCRIPT_DIR}/package.json" ]; then
    printf '[install] Error: Built plugin artifacts are missing and no package.json was found:\n' >&2
    list_missing_artifacts
    die "Re-download a complete Release archive or clone the source repository."
  fi
  NODE_FOUND_VER=""
  if ! check_node_version; then
    die "Node.js >= 20 is required to build from source (found: ${NODE_FOUND_VER:-not installed}). Install Node.js 20+ or use a prebuilt Release ZIP."
  fi
  if ! command -v npm >/dev/null 2>&1; then
    die "npm is required to build from source (not found in PATH)."
  fi
fi

IS_UPGRADE=0
if [ -e "${TARGET_DIR}" ]; then
  IS_UPGRADE=1
fi

AGY_BIN=""
if AGY_BIN_FOUND=$(find_agy_bin 2>/dev/null); then
  AGY_BIN="${AGY_BIN_FOUND}"
fi

if [ "${DRY_RUN}" -eq 1 ]; then
  info "Dry run — no files will be modified."
  info "  Plugin:       ${PLUGIN_NAME} v${PLUGIN_VERSION}"
  info "  Mode:         ${BUILD_MODE}"
  if [ "${IS_UPGRADE}" -eq 1 ]; then
    info "  Action:       Upgrade existing installation"
  else
    info "  Action:       Fresh install"
  fi
  info "  Source:       ${PLUGIN_SRC}"
  info "  Target:       ${TARGET_DIR}"
  info "  Preserved:    ${DATA_DIR} (untouched)"
  info "  Config file:  ${HOME}/.gemini/config/config.json (untouched)"
  if [ "${BUILD_MODE}" = "source" ]; then
    if [ -f "${SCRIPT_DIR}/package-lock.json" ]; then
      info "  Build plan:   npm ci --no-audit --no-fund (fallback: npm install) && npm run build"
    else
      info "  Build plan:   npm install --no-audit --no-fund && npm run build"
    fi
  else
    info "  Build plan:   None (using prebuilt plugin/dist/ artifacts)"
  fi
  if [ -n "${AGY_BIN}" ]; then
    info "  Validation:   ${AGY_BIN} plugin validate --strict ${TARGET_DIR}"
  else
    info "  Validation:   agy CLI not found in PATH (will skip strict validation)"
  fi
  exit 0
fi

if [ "${BUILD_MODE}" = "prebuilt" ]; then
  info "Using prebuilt plugin artifacts for ${PLUGIN_NAME} v${PLUGIN_VERSION} (zero npm install)."
else
  info "Building ${PLUGIN_NAME} v${PLUGIN_VERSION} from source with Node.js v${NODE_FOUND_VER}..."
  if [ -f "${SCRIPT_DIR}/package-lock.json" ]; then
    if ! (cd "${SCRIPT_DIR}" && npm ci --no-audit --no-fund); then
      warn "npm ci failed; falling back to npm install --no-audit --no-fund..."
      (cd "${SCRIPT_DIR}" && npm install --no-audit --no-fund)
    fi
  else
    (cd "${SCRIPT_DIR}" && npm install --no-audit --no-fund)
  fi
  (cd "${SCRIPT_DIR}" && npm run build)
  if ! has_prebuilt_artifacts; then
    printf '[install] Error: Build completed, but required plugin artifacts are still missing:\n' >&2
    list_missing_artifacts
    exit 1
  fi
fi

# Atomic staging and swap (never leaves a half-installed plugin; never touches plugin_data or config.json)
PARENT_DIR=$(dirname -- "${TARGET_DIR}")
mkdir -p "${PARENT_DIR}"

STAGE_DIR="${TARGET_DIR}.staging.$$"
BACKUP_DIR="${TARGET_DIR}.backup.$$"

cleanup_on_abort() {
  rm -rf "${STAGE_DIR}" 2>/dev/null || true
  if [ -e "${BACKUP_DIR}" ] && [ ! -e "${TARGET_DIR}" ]; then
    mv "${BACKUP_DIR}" "${TARGET_DIR}" 2>/dev/null || true
  fi
}
trap cleanup_on_abort EXIT INT TERM

rm -rf "${STAGE_DIR}" "${BACKUP_DIR}"
mkdir -p "${STAGE_DIR}"
cp -R "${PLUGIN_SRC}/." "${STAGE_DIR}/"

if [ ! -f "${STAGE_DIR}/plugin.json" ] || [ ! -f "${STAGE_DIR}/dist/bridge-sidecar.mjs" ]; then
  die "Staged copy failed integrity check at ${STAGE_DIR}."
fi

if [ -e "${TARGET_DIR}" ]; then
  mv "${TARGET_DIR}" "${BACKUP_DIR}"
fi

if mv "${STAGE_DIR}" "${TARGET_DIR}"; then
  rm -rf "${BACKUP_DIR}"
else
  if [ -e "${BACKUP_DIR}" ] && [ ! -e "${TARGET_DIR}" ]; then
    mv "${BACKUP_DIR}" "${TARGET_DIR}" || true
  fi
  die "Failed to install staged plugin into ${TARGET_DIR}."
fi

trap - EXIT INT TERM

if [ "${IS_UPGRADE}" -eq 1 ]; then
  info "Upgraded ${PLUGIN_NAME} v${PLUGIN_VERSION} at ${TARGET_DIR}"
else
  info "Installed ${PLUGIN_NAME} v${PLUGIN_VERSION} to ${TARGET_DIR}"
fi

# Validate strictly with agy CLI if available
if [ -n "${AGY_BIN}" ]; then
  info "Validating installed plugin with: ${AGY_BIN} plugin validate --strict ${TARGET_DIR}"
  "${AGY_BIN}" plugin validate --strict "${TARGET_DIR}"
else
  info "agy CLI not found in PATH; skipped 'agy plugin validate --strict'."
fi

# Helpful non-fatal environment hints
NODE_FOUND_VER=""
if ! check_node_version; then
  warn "Node.js >= 20 was not detected in PATH (found: ${NODE_FOUND_VER:-none}). Antigravity requires Node.js >= 20 to run the Mobile Connect Sidecar and MCP server."
fi

if TAILSCALE_BIN=$(find_tailscale_bin 2>/dev/null); then
  info "Tailscale detected: ${TAILSCALE_BIN}"
else
  info "Tip: Tailscale was not found in PATH. Install Tailscale on this desktop and enable MagicDNS + HTTPS Certificates at https://login.tailscale.com/admin/dns before clicking Start Bridge."
fi

cat <<EOF

=== Installation Complete ===
  Plugin:        ${PLUGIN_NAME} v${PLUGIN_VERSION}
  Installed to:  ${TARGET_DIR}
  User data:     ${DATA_DIR} (preserved — paired devices & default model untouched)

Next steps:
  1. Open Antigravity Desktop -> left sidebar: Plugins -> Mobile Connect.
  2. Click "Start Bridge" to expose the private Tailscale Serve HTTPS endpoint & QR code.
  3. Scan the QR code with the Android app (embedded tsnet, no phone VPN app needed)
     or any mobile browser on your Tailscale Tailnet.
EOF

if [ "${IS_UPGRADE}" -eq 1 ]; then
  cat <<'EOF'

Upgrade note:
  If Mobile Connect was already running before this upgrade, toggle the plugin
  off and back on once in Antigravity Customizations (or restart Antigravity)
  so the updated Sidecar takes effect.
EOF
fi
