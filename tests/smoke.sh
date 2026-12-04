#!/bin/bash
# Run each focused suite in an independent temporary HOME.
set -euo pipefail
ROOT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for suite in core adapters runs herdr; do
  printf '\nTesting %s\n' "$suite"
  /bin/bash "$ROOT_DIR/tests/test_$suite.sh"
done
echo 'Smoke suite complete: 4 suites passed, 0 failed, 0 skipped (T1–T15).'
