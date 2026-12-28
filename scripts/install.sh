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
  install.sh --platform <agy|dsh> [options]

Options:
  --platform <agy|dsh>    Target client platform (required)
  --version <latest|tag>  Release tag (e.g. v3.0.0) or "latest" (default: latest)
  --repo <owner/repo>     GitHub repository (default: EncoTime/Model_Scheduler)
  --profile <name>        DSH profile name (default: web)
  --dry-run               Print planned download URLs and install actions without modifying disk
  -h, --help              Show this help message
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

if [[ "$PLATFORM" != "agy" && "$PLATFORM" != "dsh" ]]; then
  echo "Error: --platform must be 'agy' or 'dsh'." >&2
  usage >&2
  exit 1
fi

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

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Platform: ${PLATFORM}"
  echo "[dry-run] Checksums URL: ${SUMS_URL}"
  if [[ "$PLATFORM" == "agy" ]]; then
    echo "[dry-run] Asset URL: ${BASE_URL}/model-scheduler-plugin.zip"
    echo "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
    echo "[dry-run] Target plugin dir: ${AGY_TARGET_DIR}"
    echo "[dry-run] Preserves: ~/.gemini/config/config.json and ${AGY_DATA_DIR}"
  else
    echo "[dry-run] Asset pattern: dsh-model-scheduler-*.tgz (resolved from SHA256SUMS.txt)"
    echo "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
    echo "[dry-run] Install command: dsh plugin --profile ${PROFILE} add <verified-tarball.tgz>"
  fi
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

require_cmd curl

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/model-scheduler-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

SUMS_FILE="${TMP_DIR}/SHA256SUMS.txt"
echo "Downloading checksums from ${SUMS_URL}..."
curl -fsSL "$SUMS_URL" -o "$SUMS_FILE"

if [[ "$PLATFORM" == "agy" ]]; then
  ASSET_NAME="model-scheduler-plugin.zip"
else
  ASSET_NAME="$(awk '{print $2}' "$SUMS_FILE" | sed 's/^\*//' | grep -E '^dsh-model-scheduler-[0-9A-Za-z.-]+\.tgz$' | head -n 1 || true)"
  if [[ -z "$ASSET_NAME" ]]; then
    echo "Error: Could not find a dsh-model-scheduler-*.tgz entry in SHA256SUMS.txt." >&2
    exit 1
  fi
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

if [[ "$PLATFORM" == "agy" ]]; then
  require_cmd unzip
  STAGE_DIR="${TMP_DIR}/stage"
  mkdir -p "$STAGE_DIR"
  unzip -q "$ASSET_FILE" -d "$STAGE_DIR"
  if [[ ! -f "${STAGE_DIR}/plugin.json" ]]; then
    echo "Error: Extracted archive is missing plugin.json." >&2
    exit 1
  fi
  mkdir -p "$AGY_TARGET_DIR"
  # Copy in place without touching ~/.gemini/config/config.json or plugin_data
  cp -R "${STAGE_DIR}/." "${AGY_TARGET_DIR}/"
  echo "Installed Model Scheduler for Antigravity -> ${AGY_TARGET_DIR}"
  echo "Reload the plugin in Antigravity: Plugins -> Model Scheduler (toggle off/on)."
else
  require_cmd dsh
  echo "Installing ${ASSET_NAME} into DeepSeek Harness profile '${PROFILE}'..."
  dsh plugin --profile "$PROFILE" add "$ASSET_FILE"
  echo "Installed Model Scheduler for DeepSeek Harness (profile: ${PROFILE})."
fi
