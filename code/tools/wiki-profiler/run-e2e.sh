#!/usr/bin/env bash
set -euo pipefail
umask 077
tool_dir="$(cd "$(dirname "$0")" && pwd)"
node -e 'if (parseInt(process.versions.node)<24) throw Error("Node.js 24+ required")'
python3 -c 'import sys; assert sys.version_info >= (3,9), "Python 3.9+ required"'
exec node "$tool_dir/run.mjs" --managed "$@"
