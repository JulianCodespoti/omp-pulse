#!/usr/bin/env bash
# Keep the original SQL benchmark byte-for-byte intact. Substitute only
# the fixture entry point; model isolation, caps and accounting stay the same.
set -euo pipefail
sed 's@bench/director/push.mjs@bench/director/field.mjs@' bench/director/run.mjs | node --input-type=module - "$@"
