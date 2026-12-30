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
  install.sh --platform <agy|dsh|opencode|codex|pi|hermes> [options]

Options:
  --platform <agy|dsh|opencode|codex|pi|hermes>  Target client platform (required)
  --version <latest|tag>               Release tag (e.g. v3.1.0) or "latest" (default: latest)
  --repo <owner/repo>                  GitHub repository (default: EncoTime/Model_Scheduler)
  --profile <name>                     DSH profile name (default: web)
  --dry-run                            Print planned download URLs and install actions without modifying disk
  -h, --help                           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --platform)
      [[ $# -ge 2 ]] || { echo "Error: --platform requires a value." >&2; usage >&2; exit 1; }
      PLATFORM="$2"
      shift 2
      ;;
    --version)
      [[ $# -ge 2 ]] || { echo "Error: --version requires a value." >&2; usage >&2; exit 1; }
      VERSION="$2"
      shift 2
      ;;
    --repo)
      [[ $# -ge 2 ]] || { echo "Error: --repo requires a value." >&2; usage >&2; exit 1; }
      REPO="$2"
      shift 2
      ;;
    --profile)
      [[ $# -ge 2 ]] || { echo "Error: --profile requires a value." >&2; usage >&2; exit 1; }
      PROFILE="$2"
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
  agy|dsh|opencode|codex|pi|hermes) ;;
  *)
    echo "Error: --platform must be one of 'agy', 'dsh', 'opencode', 'codex', 'pi', or 'hermes'." >&2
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

if [[ "$VERSION" != "latest" ]]; then
  if [[ ! "$VERSION" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]; then
    echo "Error: Invalid --version value: $VERSION" >&2
    exit 1
  fi
  if [[ "$VERSION" != v* ]]; then
    VERSION="v${VERSION}"
  fi
fi

if [[ "$VERSION" == "latest" ]]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
fi

SUMS_URL="${BASE_URL}/SHA256SUMS.txt"
AGY_TARGET_DIR="${HOME}/.gemini/config/plugins/model-scheduler"
AGY_DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/model-scheduler"
XDG_DATA_HOME_TRIMMED="$(printf '%s' "${XDG_DATA_HOME:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
OPENCODE_DATA_HOME="${XDG_DATA_HOME_TRIMMED:-${HOME}/.local/share}"
OPENCODE_TARGET_DIR="${OPENCODE_DATA_HOME}/opencode/plugins/opencode-model-scheduler"
DSH_HOME_TRIMMED="$(printf '%s' "${DSH_HOME:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
DSH_HOME_DIR="${DSH_HOME_TRIMMED:-${HOME}/.dsh}"
DSH_CACHE_DIR="${DSH_HOME_DIR}/plugin_cache/model-scheduler"
CODEX_HOME_TRIMMED="$(printf '%s' "${CODEX_HOME:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
CODEX_HOME_DIR="${CODEX_HOME_TRIMMED:-${HOME}/.codex}"
CODEX_MARKETPLACE_DIR="${CODEX_HOME_DIR}/marketplaces/model-scheduler-marketplace"
PI_AGENT_DIR_TRIMMED="$(printf '%s' "${PI_CODING_AGENT_DIR:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
PI_AGENT_DIR="${PI_AGENT_DIR_TRIMMED:-${HOME}/.pi/agent}"
PI_TARGET_DIR="${PI_AGENT_DIR}/plugins/pi-model-scheduler"
HERMES_HOME_TRIMMED="$(printf '%s' "${HERMES_HOME:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
HERMES_HOME_DIR="${HERMES_HOME_TRIMMED:-${HOME}/.hermes}"
HERMES_TARGET_DIR="${HERMES_HOME_DIR}/plugins/model-scheduler"
HERMES_DATA_DIR="${HERMES_HOME_DIR}/plugin-data/model-scheduler"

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
    pi)
      echo "[dry-run] Asset pattern: pi-model-scheduler-*.tgz (resolved from SHA256SUMS.txt)"
      echo "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      echo "[dry-run] Target plugin dir: ${PI_TARGET_DIR}"
      echo "[dry-run] Install command: pi install \"${PI_TARGET_DIR}\" (if pi CLI is available)"
      ;;
    hermes)
      echo "[dry-run] Asset pattern: hermes-model-scheduler-*.zip (resolved from SHA256SUMS.txt)"
      echo "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      echo "[dry-run] Target plugin dir: ${HERMES_TARGET_DIR}"
      echo "[dry-run] Preserves: ${HERMES_DATA_DIR}, Hermes .env, and Hermes auth.json"
      echo "[dry-run] Enable command: hermes plugins enable model-scheduler (if hermes CLI is available)"
      ;;
  esac
  exit 0
fi

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | sed 's/^\\//' | awk '{print tolower($1)}'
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
    if [[ "$1" == "unzip" ]]; then
      case "$(uname -s 2>/dev/null || true)" in
        MINGW*|MSYS*|CYGWIN*)
          echo "Hint: On Windows, use scripts/install.ps1 instead of install.sh." >&2
          ;;
      esac
    fi
    exit 1
  fi
}

sync_stage_to_target() {
  local stage_dir="${1%/}"
  local target_dir="${2%/}"
  mkdir -p "$target_dir" || return 1
  while IFS= read -r -d '' src; do
    local rel="${src#"${stage_dir}/"}"
    if [[ -z "$rel" || "$rel" == "$src" ]]; then
      continue
    fi
    local dest="${target_dir}/${rel}"
    if [[ -d "$src" && ! -L "$src" ]]; then
      if [[ -L "$dest" || ( -e "$dest" && ! -d "$dest" ) ]]; then
        rm -f "$dest" || return 1
      fi
      mkdir -p "$dest" || return 1
    elif [[ -f "$src" && ! -L "$src" ]]; then
      if [[ -L "$dest" || -d "$dest" ]]; then
        rm -rf "$dest" || return 1
      fi
      mkdir -p "$(dirname "$dest")" || return 1
      cp -pf "$src" "$dest" || return 1
    fi
  done < <(find "$stage_dir" -mindepth 1 -print0)
}

sync_with_backup() {
  local stage_dir="${1%/}"
  local target_dir="${2%/}"
  local backup_dir="${TMP_DIR}/backup-$(basename "$target_dir")"
  local had_existing=0
  rm -rf "$backup_dir" || return 1
  if [[ -L "$target_dir" || ( -e "$target_dir" && ! -d "$target_dir" ) ]]; then
    echo "Error: Target path exists as a symlink or non-directory: ${target_dir}" >&2
    return 1
  fi
  if [[ -d "$target_dir" ]]; then
    had_existing=1
    mkdir -p "$backup_dir" || return 1
    cp -a "${target_dir}/." "$backup_dir/" || return 1
  fi
  if ! (sync_stage_to_target "$stage_dir" "$target_dir" && prune_stale_files "$stage_dir" "$target_dir"); then
    echo "Error: Failed syncing ${target_dir}; attempting rollback..." >&2
    if [[ "$had_existing" -eq 1 && -d "$backup_dir" ]]; then
      sync_stage_to_target "$backup_dir" "$target_dir" || true
      prune_stale_files "$backup_dir" "$target_dir" || true
    elif [[ "$had_existing" -eq 0 ]]; then
      rm -rf "$target_dir" || true
    fi
    return 1
  fi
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
      rm -rf "$existing" || return 1
    fi
  done < <(find -H "$target_dir" -mindepth 1 -depth -print0)
}

if [[ "$PLATFORM" == "agy" && -e "${AGY_TARGET_DIR}/.marketplace-managed" ]]; then
  echo "Error: ${AGY_TARGET_DIR} is managed by the Antigravity Marketplace (.marketplace-managed marker present). Update via Antigravity Plugins UI instead." >&2
  exit 1
fi

require_cmd curl

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/model-scheduler-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

SUMS_FILE="${TMP_DIR}/SHA256SUMS.txt"
echo "Downloading checksums from ${SUMS_URL}..."
curl -fsSL "$SUMS_URL" -o "$SUMS_FILE"
tr -d '\r' < "$SUMS_FILE" > "${SUMS_FILE}.lf" && mv "${SUMS_FILE}.lf" "$SUMS_FILE"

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
  pi)
    ASSET_NAME="$(awk '{print $2}' "$SUMS_FILE" | sed 's/^\*//' | grep -E '^pi-model-scheduler-[0-9A-Za-z.-]+\.tgz$' | head -n 1 || true)"
    ;;
  hermes)
    ASSET_NAME="$(awk '{print $2}' "$SUMS_FILE" | sed 's/^\*//' | grep -E '^hermes-model-scheduler-[0-9A-Za-z.-]+\.zip$' | head -n 1 || true)"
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
    sync_with_backup "$STAGE_DIR" "$AGY_TARGET_DIR"
    echo "Installed Model Scheduler for Antigravity -> ${AGY_TARGET_DIR}"
    echo "Reload the plugin in Antigravity: Plugins -> Model Scheduler (toggle off/on)."
    ;;
  dsh)
    require_cmd dsh
    mkdir -p "$DSH_CACHE_DIR"
    CACHED_TARBALL="${DSH_CACHE_DIR}/${ASSET_NAME}"
    cp -pf "$ASSET_FILE" "$CACHED_TARBALL"
    echo "Installing ${ASSET_NAME} into DeepSeek Harness profile '${PROFILE}'..."
    DSH_HOME="$DSH_HOME_DIR" dsh plugin --profile "$PROFILE" add "$CACHED_TARBALL"
    find "$DSH_CACHE_DIR" -maxdepth 1 -type f -name 'dsh-model-scheduler-*.tgz' ! -name "$ASSET_NAME" -delete 2>/dev/null || true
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
    sync_with_backup "$STAGE_DIR" "$OPENCODE_TARGET_DIR"
    echo "Installed Model Scheduler for OpenCode -> ${OPENCODE_TARGET_DIR}"
    local escaped_oc_dir
    escaped_oc_dir="$(printf '%s' "$OPENCODE_TARGET_DIR" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    echo "Ensure your opencode.jsonc includes:"
    echo "  { \"plugins\": [\"${escaped_oc_dir}\"] }"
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
    sync_with_backup "$STAGE_DIR" "$CODEX_MARKETPLACE_DIR"
    echo "Installed Codex marketplace files -> ${CODEX_MARKETPLACE_DIR}"
    add_err=""
    if ! add_err="$(CODEX_HOME="$CODEX_HOME_DIR" codex plugin marketplace add "$CODEX_MARKETPLACE_DIR" 2>&1)"; then
      if printf '%s' "$add_err" | grep -iqE 'already added from a different source'; then
        echo "Marketplace points to a different local directory; replacing registration..." >&2
        if ! rem_err="$(CODEX_HOME="$CODEX_HOME_DIR" codex plugin marketplace remove model-scheduler-marketplace 2>&1)"; then
          echo "Error: codex plugin marketplace remove failed: ${rem_err}" >&2
          exit 1
        fi
        if ! readd_err="$(CODEX_HOME="$CODEX_HOME_DIR" codex plugin marketplace add "$CODEX_MARKETPLACE_DIR" 2>&1)"; then
          echo "Error: codex plugin marketplace add failed after remove: ${readd_err}" >&2
          exit 1
        fi
      elif printf '%s' "$add_err" | grep -iqE 'already (added|configured)'; then
        echo "Marketplace already configured; refreshing plugin..."
      else
        echo "Error: codex plugin marketplace add failed: ${add_err}" >&2
        exit 1
      fi
    fi
    plugin_out=""
    if ! plugin_out="$(CODEX_HOME="$CODEX_HOME_DIR" codex plugin add model-scheduler@model-scheduler-marketplace 2>&1)"; then
      if printf '%s' "$plugin_out" | grep -iqE 'already[[:space:]]+installed'; then
        echo "Plugin already installed; reinstalling updated version from marketplace..."
        if ! rem_p_err="$(CODEX_HOME="$CODEX_HOME_DIR" codex plugin remove model-scheduler@model-scheduler-marketplace 2>&1)"; then
          echo "Error: codex plugin remove failed: ${rem_p_err}" >&2
          exit 1
        fi
        if ! readd_p_err="$(CODEX_HOME="$CODEX_HOME_DIR" codex plugin add model-scheduler@model-scheduler-marketplace 2>&1)"; then
          echo "Error: codex plugin add failed after remove: ${readd_p_err}" >&2
          exit 1
        fi
      else
        echo "Error: codex plugin add failed: ${plugin_out}" >&2
        exit 1
      fi
    fi
    echo "Installed Model Scheduler for OpenAI Codex (model-scheduler@model-scheduler-marketplace)."
    ;;
  pi)
    require_cmd tar
    STAGE_DIR="${TMP_DIR}/stage"
    mkdir -p "$STAGE_DIR"
    tar -xzf "$ASSET_FILE" -C "$STAGE_DIR" --strip-components=1
    if [[ ! -f "${STAGE_DIR}/package.json" || ! -f "${STAGE_DIR}/dist/extension.js" ]]; then
      echo "Error: Extracted Pi archive is missing package.json or dist/extension.js." >&2
      exit 1
    fi
    sync_with_backup "$STAGE_DIR" "$PI_TARGET_DIR"
    echo "Installed Model Scheduler for Pi Coding Agent -> ${PI_TARGET_DIR}"
    if command -v pi >/dev/null 2>&1; then
      pi_out=""
      if pi_out="$(PI_CODING_AGENT_DIR="$PI_AGENT_DIR" pi install "$PI_TARGET_DIR" 2>&1)"; then
        echo "Registered Model Scheduler in Pi Coding Agent."
      elif printf '%s' "$pi_out" | grep -iqE 'already[[:space:]]+(installed|added|configured)'; then
        echo "Model Scheduler is already registered in Pi Coding Agent; files updated in place."
      else
        echo "Error: 'pi install \"${PI_TARGET_DIR}\"' failed: ${pi_out}" >&2
        exit 1
      fi
    else
      echo "Pi CLI ('pi') not found in PATH. Register the package manually after installing Pi:"
      echo "  pi install \"${PI_TARGET_DIR}\""
      echo "Or install directly from the distribution branch:"
      echo "  pi install git:github.com/${REPO}@dist/pi"
    fi
    ;;
  hermes)
    require_cmd unzip
    STAGE_DIR="${TMP_DIR}/stage"
    mkdir -p "$STAGE_DIR"
    unzip -q "$ASSET_FILE" -d "$STAGE_DIR"
    if [[ ! -f "${STAGE_DIR}/plugin.yaml" || ! -f "${STAGE_DIR}/__init__.py" || ! -f "${STAGE_DIR}/dist/bridge.mjs" ]]; then
      echo "Error: Extracted Hermes archive is missing plugin.yaml, __init__.py, or dist/bridge.mjs." >&2
      exit 1
    fi
    sync_with_backup "$STAGE_DIR" "$HERMES_TARGET_DIR"
    echo "Installed Model Scheduler for Hermes Agent -> ${HERMES_TARGET_DIR}"
    if command -v hermes >/dev/null 2>&1; then
      set +e
      HERMES_ENABLE_OUT="$(HERMES_HOME="$HERMES_HOME_DIR" hermes plugins enable model-scheduler 2>&1)"
      HERMES_ENABLE_RC=$?
      set -e
      if [[ "$HERMES_ENABLE_RC" -eq 0 ]]; then
        echo "Enabled Model Scheduler in Hermes Agent."
      elif printf '%s' "$HERMES_ENABLE_OUT" | grep -qiE 'already[[:space:]]+(enabled|active)'; then
        echo "Model Scheduler is already enabled in Hermes Agent."
      else
        echo "Error: 'hermes plugins enable model-scheduler' failed (exit ${HERMES_ENABLE_RC}): ${HERMES_ENABLE_OUT}" >&2
        exit "$HERMES_ENABLE_RC"
      fi
    else
      echo "Hermes CLI ('hermes') not found in PATH. Enable manually after installing Hermes:"
      echo "  hermes plugins enable model-scheduler"
    fi
    ;;
esac
