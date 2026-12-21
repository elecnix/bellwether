#!/usr/bin/env bash
# Fetches the ai-tells rules that .github/vale/packages.ini pins, into the
# .github/vale/styles this repository commits. Run it on a machine with
# network, then commit what changed: no check downloads a rule, because
# .vale.ini declares no package.
#
# noslop is this repository's own style, so nothing fetches it.
#
# It then applies every patch in .github/vale/patches to the freshly fetched
# styles. A patch records a fix to a release file, such as the word-set
# hoisting in ContentDuplication.tengo (issue #825), so a refresh keeps it
# instead of restoring the upstream copy. A patch that no longer applies stops
# the refresh before it writes the digests or the notice.
#
# It then writes .github/vale/packages.sha256, one digest per file the release
# put there, which scripts/check-vale-styles.sh compares against the copy, and
# .github/vale/LICENSE-ai-tells, the release's MIT notice, which the license
# requires with every copy. The notice sits beside the styles and has no digest,
# because the release archives do not carry it.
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

# The patches this repository applies on top of the release, in path order.
# The patches name the files from the styles directory, so -p1 strips the a/
# and b/ prefix of the unified diff. A failure stops the refresh (set -e).
styles=$here/.github/vale/styles
patches=$here/.github/vale/patches
if [[ -d $patches ]]; then
	shopt -s nullglob
	for patch_file in "$patches"/*.patch; do
		printf 'vendor-vale-styles: applying %s\n' "${patch_file#"$here"/}"
		patch -d "$styles" -p1 -i "$patch_file" </dev/null
	done
	shopt -u nullglob
fi

# The files the release writes: its two styles, and the scripts and templates
# its rules load from config/. config/vocabularies is this repository's own.
if command -v sha256sum >/dev/null 2>&1; then digest=(sha256sum); else digest=(shasum -a 256); fi
(cd "$styles" && find ai-tells ai-tells-experimental config/scripts config/templates -type f | LC_ALL=C sort | xargs "${digest[@]}") >"$here/.github/vale/packages.sha256"

# The notice comes from the same tag the archives come from.
version=$(grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+/ai-tells\.zip' "$pin" | head -n 1)
version=${version%%/*}
{
	printf 'The styles ai-tells and ai-tells-experimental in .github/vale/styles are\n'
	printf 'copied from tbhb/vale-ai-tells %s, under the license below.\n\n' "$version"
	curl -fsSL "https://raw.githubusercontent.com/tbhb/vale-ai-tells/$version/LICENSE"
} >"$here/.github/vale/LICENSE-ai-tells.tmp"
mv "$here/.github/vale/LICENSE-ai-tells.tmp" "$here/.github/vale/LICENSE-ai-tells"

printf '\nWhat changed under .github/vale/styles:\n'
git -C "$here" status --short -- .github/vale
