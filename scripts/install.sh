#!/usr/bin/env bash
set -euo pipefail

PLATFORM=""
VERSION="latest"
REPO="EncoTime/Model_Scheduler"
PROFILE="web"
DRY_RUN=0

usage() {
  cat <<'EOF'
Model Scheduler cross-platform installer (macOS / Linux)

Usage:
  install.sh --platform <agy|dsh|opencode|codex> [options]

Options:
  --platform <agy|dsh|opencode|codex>  Target client platform (required)
  --version <latest|tag>               Release tag (e.g. v3.0.2) or "latest" (default: latest)
  --repo <owner/repo>                  GitHub repository (default: EncoTime/Model_Scheduler)
  --profile <name>                     DSH profile name (default: web)
  --dry-run                            Print planned download URLs and install actions without modifying disk
  -h, --help                           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --platform)
      PLATFORM="${2:-}"
      shift 2
      ;;
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --repo)
      REPO="${2:-}"
      shift 2
      ;;
    --profile)
      PROFILE="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$PLATFORM" in
  agy|dsh|opencode|codex) ;;
  *)
    echo "Error: --platform must be one of 'agy', 'dsh', 'opencode', or 'codex'." >&2
    usage >&2
    exit 1
    ;;
esac

if [[ ! "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "Error: Invalid --repo value: $REPO" >&2
  exit 1
fi

if [[ ! "$PROFILE" =~ ^[A-Za-z0-9-]+$ ]]; then
  echo "Error: Invalid --profile value: $PROFILE" >&2
  exit 1
fi

if [[ "$VERSION" != "latest" && ! "$VERSION" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]; then
  echo "Error: Invalid --version value: $VERSION" >&2
  exit 1
fi

if [[ "$VERSION" == "latest" ]]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
fi

SUMS_URL="${BASE_URL}/SHA256SUMS.txt"
AGY_TARGET_DIR="${HOME}/.gemini/config/plugins/model-scheduler"
AGY_DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/model-scheduler"
OPENCODE_DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
OPENCODE_TARGET_DIR="${OPENCODE_DATA_HOME}/opencode/plugins/opencode-model-scheduler"
CODEX_HOME_DIR="${CODEX_HOME:-${HOME}/.codex}"
CODEX_MARKETPLACE_DIR="${CODEX_HOME_DIR}/marketplaces/model-scheduler-marketplace"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Platform: ${PLATFORM}"
  echo "[dry-run] Checksums URL: ${SUMS_URL}"
  case "$PLATFORM" in
    agy)
      echo "[dry-run] Asset URL: ${BASE_URL}/model-scheduler-plugin.zip"
      echo "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      echo "[dry-run] Target plugin dir: ${AGY_TARGET_DIR} (prunes stale files)"
      echo "[dry-run] Preserves: ~/.gemini/config/config.json and ${AGY_DATA_DIR}"
      ;;
    dsh)
      echo "[dry-run] Asset pattern: dsh-model-scheduler-*.tgz (resolved from SHA256SUMS.txt)"
      echo "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      echo "[dry-run] Install command: dsh plugin --profile ${PROFILE} add <verified-tarball.tgz>"
      ;;
    opencode)
      echo "[dry-run] Asset pattern: opencode-model-scheduler-*.tgz (resolved from SHA256SUMS.txt)"
      echo "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      echo "[dry-run] Target plugin dir: ${OPENCODE_TARGET_DIR}"
      echo "[dry-run] Next step: register \"${OPENCODE_TARGET_DIR}\" in opencode.jsonc plugins[]"
      ;;
    codex)
      echo "[dry-run] Asset pattern: codex-model-scheduler-*.zip (resolved from SHA256SUMS.txt)"
      echo "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      echo "[dry-run] Marketplace dir: ${CODEX_MARKETPLACE_DIR}"
      echo "[dry-run] Install commands: codex plugin marketplace add \"${CODEX_MARKETPLACE_DIR}\" && codex plugin add model-scheduler@model-scheduler-marketplace"
      ;;
  esac
  exit 0
fi

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  else
    echo "Error: Neither sha256sum nor shasum is available." >&2
    exit 1
  fi
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: Required command not found: $1" >&2
    exit 1
  fi
}

sync_stage_to_target() {
  local stage_dir="${1%/}"
  local target_dir="${2%/}"
  mkdir -p "$target_dir"
  while IFS= read -r -d '' src; do
    local rel="${src#"${stage_dir}/"}"
    if [[ -z "$rel" || "$rel" == "$src" ]]; then
      continue
    fi
    local dest="${target_dir}/${rel}"
    if [[ -d "$src" && ! -L "$src" ]]; then
      if [[ -L "$dest" || ( -e "$dest" && ! -d "$dest" ) ]]; then
        rm -f "$dest"
      fi
      mkdir -p "$dest"
    elif [[ -f "$src" && ! -L "$src" ]]; then
      if [[ -L "$dest" || -d "$dest" ]]; then
        rm -rf "$dest"
      fi
      mkdir -p "$(dirname "$dest")"
      cp -f "$src" "$dest"
    fi
  done < <(find "$stage_dir" -mindepth 1 -print0)
}

prune_stale_files() {
  local stage_dir="${1%/}"
  local target_dir="${2%/}"
  while IFS= read -r -d '' existing; do
    local rel="${existing#"${target_dir}/"}"
    if [[ -z "$rel" || "$rel" == "$existing" ]]; then
      continue
    fi
    if [[ ! -e "${stage_dir}/${rel}" && ! -L "${stage_dir}/${rel}" ]]; then
      rm -rf "$existing"
    fi
  done < <(find -H "$target_dir" -mindepth 1 -depth -print0)
}

require_cmd curl

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/model-scheduler-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

SUMS_FILE="${TMP_DIR}/SHA256SUMS.txt"
echo "Downloading checksums from ${SUMS_URL}..."
curl -fsSL "$SUMS_URL" -o "$SUMS_FILE"

case "$PLATFORM" in
  agy)
    ASSET_NAME="model-scheduler-plugin.zip"
    ;;
  dsh)
    ASSET_NAME="$(awk '{print $2}' "$SUMS_FILE" | sed 's/^\*//' | grep -E '^dsh-model-scheduler-[0-9A-Za-z.-]+\.tgz$' | head -n 1 || true)"
    ;;
  opencode)
    ASSET_NAME="$(awk '{print $2}' "$SUMS_FILE" | sed 's/^\*//' | grep -E '^opencode-model-scheduler-[0-9A-Za-z.-]+\.tgz$' | head -n 1 || true)"
    ;;
  codex)
    ASSET_NAME="$(awk '{print $2}' "$SUMS_FILE" | sed 's/^\*//' | grep -E '^codex-model-scheduler-[0-9A-Za-z.-]+\.zip$' | head -n 1 || true)"
    ;;
esac

if [[ -z "${ASSET_NAME:-}" ]]; then
  echo "Error: Could not find a release asset for platform '${PLATFORM}' in SHA256SUMS.txt." >&2
  exit 1
fi

EXPECTED_HASH="$(awk -v name="$ASSET_NAME" '{f=$2; sub(/^\*/, "", f); if (f == name) {print tolower($1); exit}}' "$SUMS_FILE")"
if [[ ! "$EXPECTED_HASH" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Error: Valid SHA-256 entry for ${ASSET_NAME} not found in SHA256SUMS.txt." >&2
  exit 1
fi

ASSET_FILE="${TMP_DIR}/${ASSET_NAME}"
echo "Downloading ${ASSET_NAME}..."
curl -fsSL "${BASE_URL}/${ASSET_NAME}" -o "$ASSET_FILE"

ACTUAL_HASH="$(compute_sha256 "$ASSET_FILE")"
if [[ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]]; then
  echo "Error: SHA-256 mismatch for ${ASSET_NAME}!" >&2
  echo "  Expected: ${EXPECTED_HASH}" >&2
  echo "  Actual:   ${ACTUAL_HASH}" >&2
  exit 1
fi
echo "SHA-256 verified: ${ACTUAL_HASH}"

case "$PLATFORM" in
  agy)
    require_cmd unzip
    STAGE_DIR="${TMP_DIR}/stage"
    mkdir -p "$STAGE_DIR"
    unzip -q "$ASSET_FILE" -d "$STAGE_DIR"
    if [[ ! -f "${STAGE_DIR}/plugin.json" ]]; then
      echo "Error: Extracted archive is missing plugin.json." >&2
      exit 1
    fi
    sync_stage_to_target "$STAGE_DIR" "$AGY_TARGET_DIR"
    prune_stale_files "$STAGE_DIR" "$AGY_TARGET_DIR"
    echo "Installed Model Scheduler for Antigravity -> ${AGY_TARGET_DIR}"
    echo "Reload the plugin in Antigravity: Plugins -> Model Scheduler (toggle off/on)."
    ;;
  dsh)
    require_cmd dsh
    echo "Installing ${ASSET_NAME} into DeepSeek Harness profile '${PROFILE}'..."
    dsh plugin --profile "$PROFILE" add "$ASSET_FILE"
    echo "Installed Model Scheduler for DeepSeek Harness (profile: ${PROFILE})."
    ;;
  opencode)
    require_cmd tar
    STAGE_DIR="${TMP_DIR}/stage"
    mkdir -p "$STAGE_DIR"
    tar -xzf "$ASSET_FILE" -C "$STAGE_DIR" --strip-components=1
    if [[ ! -f "${STAGE_DIR}/package.json" ]]; then
      echo "Error: Extracted OpenCode archive is missing package.json." >&2
      exit 1
    fi
    sync_stage_to_target "$STAGE_DIR" "$OPENCODE_TARGET_DIR"
    prune_stale_files "$STAGE_DIR" "$OPENCODE_TARGET_DIR"
    echo "Installed Model Scheduler for OpenCode -> ${OPENCODE_TARGET_DIR}"
    echo "Ensure your opencode.jsonc includes:"
    echo "  { \"plugins\": [\"${OPENCODE_TARGET_DIR}\"] }"
    ;;
  codex)
    require_cmd unzip
    require_cmd codex
    STAGE_DIR="${TMP_DIR}/stage"
    mkdir -p "$STAGE_DIR"
    unzip -q "$ASSET_FILE" -d "$STAGE_DIR"
    if [[ ! -f "${STAGE_DIR}/.agents/plugins/marketplace.json" || ! -f "${STAGE_DIR}/plugins/model-scheduler/plugin.json" ]]; then
      echo "Error: Extracted Codex archive is missing marketplace metadata or plugin.json." >&2
      exit 1
    fi
    sync_stage_to_target "$STAGE_DIR" "$CODEX_MARKETPLACE_DIR"
    prune_stale_files "$STAGE_DIR" "$CODEX_MARKETPLACE_DIR"
    echo "Installed Codex marketplace files -> ${CODEX_MARKETPLACE_DIR}"
    add_err=""
    if ! add_err="$(codex plugin marketplace add "$CODEX_MARKETPLACE_DIR" 2>&1)"; then
      if printf '%s' "$add_err" | grep -iqE 'already added from a different source'; then
        echo "Marketplace points to a different local directory; replacing registration..." >&2
        if ! rem_err="$(codex plugin marketplace remove model-scheduler-marketplace 2>&1)"; then
          echo "Error: codex plugin marketplace remove failed: ${rem_err}" >&2
          exit 1
        fi
        if ! readd_err="$(codex plugin marketplace add "$CODEX_MARKETPLACE_DIR" 2>&1)"; then
          echo "Error: codex plugin marketplace add failed after remove: ${readd_err}" >&2
          exit 1
        fi
      else
        echo "Error: codex plugin marketplace add failed: ${add_err}" >&2
        exit 1
      fi
    fi
    plugin_out=""
    if ! plugin_out="$(codex plugin add model-scheduler@model-scheduler-marketplace 2>&1)"; then
      if [[ "$plugin_out" =~ already[[:space:]]+installed ]]; then
        echo "Plugin already installed; refreshing from marketplace..."
      else
        echo "Error: codex plugin add failed: ${plugin_out}" >&2
        exit 1
      fi
    fi
    echo "Installed Model Scheduler for OpenAI Codex (model-scheduler@model-scheduler-marketplace)."
    ;;
esac
