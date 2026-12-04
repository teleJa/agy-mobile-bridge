#!/bin/sh
# Unified uninstaller for Antigravity Mobile Connect (agy-mobile-bridge)
# Supports macOS and Linux (POSIX sh). Preserves plugin_data by default;
# pass --purge-data to also delete paired devices, settings, and audit logs.
set -eu

PLUGIN_NAME="agy-mobile-bridge"
DRY_RUN=0
PURGE_DATA=0
KEEP_EXPLICIT=0
TARGET_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_NAME}"
DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/${PLUGIN_NAME}"

usage() {
  cat <<'EOF'
Usage: sh ./uninstall.sh [options]

Uninstall the Antigravity Mobile Connect (agy-mobile-bridge) desktop plugin.

Options:
  --plugin-dir <path>  Plugin directory to remove
                       (default: $HOME/.gemini/config/plugins/agy-mobile-bridge)
  --data-dir <path>    Plugin data directory
                       (default: $HOME/.gemini/antigravity/plugin_data/agy-mobile-bridge)
  --purge-data         Also delete plugin_data (paired devices, default model
                       settings, audit log, and cached local APK updates)
  --keep-settings      Keep plugin_data (default behavior; accepted for compatibility)
  --keep-data          Alias for --keep-settings
  --dry-run            Show planned actions without deleting anything
  -h, --help           Show this help message and exit

Notes:
  - By default, ~/.gemini/antigravity/plugin_data/agy-mobile-bridge/ is PRESERVED
    so re-installing keeps your paired devices and default model preference.
  - Other plugins, ~/.gemini/config/config.json, accounts, and conversations are
    never modified.
EOF
}

die() {
  printf '[uninstall] Error: %s\n' "$1" >&2
  exit 1
}

info() {
  printf '[uninstall] %s\n' "$1"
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
    --purge-data)
      PURGE_DATA=1
      shift
      ;;
    --keep-settings|--keep-data)
      KEEP_EXPLICIT=1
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
    --data-dir)
      [ $# -ge 2 ] || die "--data-dir requires a path argument."
      DATA_DIR="$2"
      shift 2
      ;;
    --data-dir=*)
      DATA_DIR="${1#*=}"
      shift
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

if [ "${PURGE_DATA}" -eq 1 ] && [ "${KEEP_EXPLICIT}" -eq 1 ]; then
  die "Cannot combine --purge-data with --keep-settings / --keep-data."
fi

TARGET_DIR=$(validate_safe_dir "${TARGET_DIR}" "--plugin-dir")
DATA_DIR=$(validate_safe_dir "${DATA_DIR}" "--data-dir")

if [ "${DRY_RUN}" -eq 1 ]; then
  info "Dry run — no files will be deleted."
  if [ -e "${TARGET_DIR}" ]; then
    info "  Would remove plugin: ${TARGET_DIR}"
  else
    info "  Plugin not present:  ${TARGET_DIR} (nothing to remove)"
  fi
  if [ "${PURGE_DATA}" -eq 1 ]; then
    if [ -e "${DATA_DIR}" ]; then
      info "  Would purge data:    ${DATA_DIR}"
    else
      info "  Plugin data absent:  ${DATA_DIR} (nothing to purge)"
    fi
  else
    info "  Would preserve data: ${DATA_DIR}"
  fi
  info "  Untouched:           other plugins, ~/.gemini/config/config.json, accounts, conversations"
  exit 0
fi

if [ -e "${TARGET_DIR}" ]; then
  rm -rf "${TARGET_DIR}"
  info "Removed plugin directory: ${TARGET_DIR}"
else
  info "Plugin directory not found (already uninstalled): ${TARGET_DIR}"
fi

if [ "${PURGE_DATA}" -eq 1 ]; then
  if [ -e "${DATA_DIR}" ]; then
    rm -rf "${DATA_DIR}"
    info "Purged plugin data directory: ${DATA_DIR}"
  else
    info "Plugin data directory not found: ${DATA_DIR}"
  fi
else
  if [ -e "${DATA_DIR}" ]; then
    info "Preserved plugin data (paired devices & settings): ${DATA_DIR}"
    info "Pass --purge-data if you also want to remove saved settings and paired devices."
  else
    info "No plugin data directory found at ${DATA_DIR} (preserved by default)."
  fi
fi

info "Uninstall complete. Other plugins, accounts, config.json, and conversations were untouched."
