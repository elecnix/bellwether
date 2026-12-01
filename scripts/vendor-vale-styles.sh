#!/usr/bin/env bash
# Fetches the ai-tells rules that .github/vale/packages.ini pins, into the
# .github/vale/styles this repository commits. Run it on a machine with
# network, then commit what changed: no check downloads a rule, because
# .vale.ini declares no package.
#
# noslop is this repository's own style, so nothing fetches it.
#
# It then writes .github/vale/packages.sha256, one digest per file the release
# put there, which scripts/check-vale-styles.sh compares against the copy.
#
# Usage: scripts/vendor-vale-styles.sh
# Exit:  0 vale fetched the pinned release, 1 it could not.

set -euo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
pin=$here/.github/vale/packages.ini

if ! command -v vale >/dev/null 2>&1; then
	echo "vendor-vale-styles: vale is not installed" >&2
	exit 1
fi

vale --no-global --config "$pin" sync

# The files the release writes: its two styles, and the scripts and templates
# its rules load from config/. config/vocabularies is this repository's own.
styles=$here/.github/vale/styles
if command -v sha256sum >/dev/null 2>&1; then digest=(sha256sum); else digest=(shasum -a 256); fi
(cd "$styles" && find ai-tells ai-tells-experimental config/scripts config/templates -type f | LC_ALL=C sort | xargs "${digest[@]}") >"$here/.github/vale/packages.sha256"
printf '\nWhat changed under .github/vale/styles:\n'
git -C "$here" status --short -- .github/vale
