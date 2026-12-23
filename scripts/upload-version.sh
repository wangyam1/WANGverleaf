#!/usr/bin/env bash
# Fast CLI helper: zip a local LaTeX folder, upload as a new version branch on WANGverleaf, and trigger online compile.
#
# Usage:
#   ./scripts/upload-version.sh <SERVER_URL> <PROJECT_ID> <PAPER_DIR> [LABEL] [MAIN_TEX] [ACCESS_PASSWORD]
#
# Example:
#   ./scripts/upload-version.sh http://1.2.3.4:5432 <project-uuid> ./my-paper "Revise Section 3" main.tex your-pwd
set -euo pipefail

if [[ $# -lt 3 ]]; then
  echo "Usage: $0 <SERVER_URL> <PROJECT_ID> <PAPER_DIR> [LABEL] [MAIN_TEX] [ACCESS_PASSWORD]" >&2
  exit 1
fi

SERVER_URL="${1%/}"
PROJECT_ID="$2"
PAPER_DIR="$3"
LABEL="${4:-CLI upload $(date +%m-%d\ %H:%M)}"
MAIN_TEX="${5:-main.tex}"
ACCESS_PWD="${6:-${WANGVERLEAF_PASSWORD:-}}"

if [[ ! -d "$PAPER_DIR" ]]; then
  echo "Error: directory not found: $PAPER_DIR" >&2
  exit 1
fi

TMP_ZIP="$(mktemp -t wangverleaf-upload-XXXXXX.zip)"
trap 'rm -f "$TMP_ZIP"' EXIT
rm -f "$TMP_ZIP"

echo "==> Packaging $PAPER_DIR ..."
(
  cd "$PAPER_DIR"
  zip -rq "$TMP_ZIP" . \
    -x "*.aux" "*.log" "*.out" "*.fls" "*.fdb_latexmk" "*.synctex.gz" "*.blg" "*.pdf" ".git/*" ".DS_Store" "__MACOSX/*"
)

if [[ -n "$ACCESS_PWD" ]]; then
  echo "==> Unlocking IP access gate..."
  ENCODED_PWD="$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1]))' "$ACCESS_PWD")"
  curl -sS "${SERVER_URL}/?pwd=${ENCODED_PWD}" >/dev/null
fi

ENCODED_LABEL="$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1]))' "$LABEL")"
echo "==> Uploading new version branch to ${SERVER_URL}/api/projects/${PROJECT_ID}/branches/upload-zip ..."
curl -sS -f -X POST \
  "${SERVER_URL}/api/projects/${PROJECT_ID}/branches/upload-zip?label=${ENCODED_LABEL}" \
  -F "file=@${TMP_ZIP};filename=paper.zip"
echo ""

echo "==> Triggering online compile (${MAIN_TEX})..."
curl -sS -f -X POST \
  "${SERVER_URL}/api/projects/${PROJECT_ID}/compile" \
  -H "Content-Type: application/json" \
  -d "{\"mainFile\":\"${MAIN_TEX}\"}"
echo ""
echo "==> Done! Open ${SERVER_URL}/projects/${PROJECT_ID}"
