#!/usr/bin/env bash
set -euo pipefail
exec bash "$(dirname "$0")/run-e2e.sh" --check-only "$@"
