#!/usr/bin/env bash
# End-to-end: ingest PDFs -> review compile (semantic merge) -> sanitize ->
# candidate fast/full eval -> approve only eligible -> lint.
# Usage: scripts/run-e2e.sh <PDF目录> <Wiki目录> [full-sample]
set -euo pipefail
PDF_DIR="${1:?用法: scripts/run-e2e.sh <PDF目录> <Wiki目录> [full-sample]}"
WIKI_DIR="${2:?用法: scripts/run-e2e.sh <PDF目录> <Wiki目录> [full-sample]}"
FULL_SAMPLE="${3:-20}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Load .env from the repo root, then the current directory, without overriding
# variables already exported by the caller.
for CANDIDATE in ${ENV_FILE:+"$ENV_FILE"} "$REPO/.env" "$PWD/.env"; do
  if [[ -f "$CANDIDATE" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$CANDIDATE"
    set +a
    break
  fi
done
export LLMWIKI_EMBEDDING_PROVIDER="${LLMWIKI_EMBEDDING_PROVIDER:-ollama}"
export LLMWIKI_EMBEDDING_MODEL="${LLMWIKI_EMBEDDING_MODEL:-bge-m3}"
export OLLAMA_HOST="${OLLAMA_HOST:-http://127.0.0.1:11434/v1}"
export OLLAMA_EMBEDDINGS_HOST="${OLLAMA_EMBEDDINGS_HOST:-$OLLAMA_HOST}"
export LLMWIKI_OUTPUT_LANG="${LLMWIKI_OUTPUT_LANG:-zh-CN}"
node "$REPO/scripts/pdf-to-wiki.mjs" "$PDF_DIR" "$WIKI_DIR" --full-sample "$FULL_SAMPLE"
