#!/usr/bin/env bash
# Reads changed paths on stdin, one per line, and prints each checker whose
# inputs they touch. CI (.github/workflows/ci.yml) and the git hooks both use
# it, so all three agree on what a change needs checked.
set -euo pipefail

files=$(cat)
deps='(^|/)package(-lock)?\.json$'

check() {
	if grep -qE "$2" <<<"$files"; then echo "$1"; fi
}

check typecheck "^src/|^site/src/lib/|^tsconfig\.json$|$deps"
check lint "\.(ts|js|mjs|json|jsonc|css)$|^biome\.json$"
check markdown "\.md$|^\.markdownlint-cli2\.jsonc$|$deps"
check shell "\.sh$|^\.githooks/"
# Unit tests also read site/src/lib (shared helpers) and deploy/systemd
# (scrape-groups.test.ts checks every group ships a timer).
check unit "^src/|^scripts/|^site/src/lib/|^deploy/systemd/|^tsconfig\.json$|$deps"
check site "^site/"
check integration "^tests/integration/|^scripts/|^deploy/|^src/|$deps"
check fallow "\.(ts|js|mjs|astro)$|^\.fallowrc\.json$|$deps"
