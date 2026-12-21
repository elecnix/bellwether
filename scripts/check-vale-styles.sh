#!/usr/bin/env bash
# Fails when a style that .vale.ini applies is missing from the vendored copy,
# before vale reports every document as a missing style. No check downloads a
# rule: .vale.ini declares no package, and the styles are in .github/vale/styles.
#
# It also compares every file the pinned release wrote against the digest that
# .github/vale/packages.sha256 records, so a deleted or edited rule fails here
# by name rather than leaving vale to lint with one rule fewer. And it checks
# that every patch in .github/vale/patches is applied to the vendored styles:
# the patches carry this repository's fixes to release files (issue #825), and
# a copy restored from the release alone fails here by name.
#
# Usage: scripts/check-vale-styles.sh [STYLES_DIR]
# Exit:  0 every style is there, every release file matches its digest and
#          every patch is applied,
#        1 a style, a file or the digest list is missing, a file differs, or
#          a patch is not applied.

set -uo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
styles=${1:-$here/.github/vale/styles}
config=$here/.vale.ini
manifest=$here/.github/vale/packages.sha256

# The styles this repository lints with, read from the line vale reads.
styles_in_use() {
	local line
	line=$(grep -E '^[[:space:]]*BasedOnStyles[[:space:]]*=' "$config" | head -n 1) || return 0
	# macOS tr reads \012, and writes a literal n for \n. sed keeps the lines that tr -d would eat.
	printf '%s\n' "${line#*=}" | tr ',' '\012' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | while IFS= read -r style; do
		[[ -n $style ]] && printf '%s\n' "$style"
	done
}

missing=()
named=0
rules=0
while IFS= read -r style; do
	[[ -n $style ]] || continue
	named=$((named + 1))
	dir=$styles/$style
	shopt -s nullglob
	files=("$dir"/*.yml "$dir"/*.yaml)
	shopt -u nullglob
	if [[ ! -d $dir ]]; then
		missing+=("$dir is missing")
	elif ((${#files[@]} == 0)); then
		missing+=("$dir holds no rule file")
	else
		rules=$((rules + ${#files[@]}))
	fi
done < <(styles_in_use)

if ((named == 0)); then
	echo "prose: .vale.ini applies no style, so the prose check would pass every file" >&2
	exit 1
fi

# Each release file against its recorded digest. A line sha256sum -c reports
# as anything but OK names a file that is gone or that differs from the release.
# It prints that word in the caller's language, Réussi on a French machine, so
# the check pins the C locale, where a match is OK.
release_files=0
if [[ ! -f $manifest ]]; then
	missing+=("${manifest#"$here"/} is missing, so nothing proves the copy matches the release")
else
	if command -v sha256sum >/dev/null 2>&1; then digest=(sha256sum); else digest=(shasum -a 256); fi
	release_files=$(grep -c . "$manifest")
	# Each file is hashed here and compared with the manifest, rather than read
	# back through the tool's -c verdict: GNU sha256sum and macOS's BSD one write
	# a missing file to stderr in their own words, and only shasum prints a
	# FAILED line, so a check that parsed that output passed on a machine with
	# sha256sum while one rule was gone. 160 files, one hash each.
	while read -r want path; do
		[[ -n $want && -n $path ]] || continue
		got=$(cd "$styles" 2>/dev/null && LC_ALL=C "${digest[@]}" "$path" 2>/dev/null | awk '{ print $1 }')
		[[ $got == "$want" ]] && continue
		missing+=("$styles/$path does not match the release: FAILED")
	done <"$manifest"
fi

# Each patch must still apply in reverse to the vendored copy: that dry run
# succeeds only when the patched text is there, so a file refreshed from the
# release alone fails here by name. -N keeps patch from trying the other way:
# macOS's patch finds an unpatched file, asks "Ignore -R? [y]", takes the yes
# from the closed input, and exits 0, so without it the check passed there
# with the patch missing.
patches=$here/.github/vale/patches
patched=0
if [[ -d $patches ]]; then
	shopt -s nullglob
	for patch_file in "$patches"/*.patch; do
		[[ -n $patch_file ]] || continue
		patched=$((patched + 1))
		name=${patch_file#"$here"/}
		if ! patch -d "$styles" -p1 -R -N --dry-run -i "$patch_file" </dev/null >/dev/null 2>&1; then
			missing+=("$name is not applied to the vendored styles: FAILED")
		fi
	done
	shopt -u nullglob
fi

if ((${#missing[@]} > 0)); then
	{
		echo "prose: the vendored Vale styles are incomplete or differ from the pinned release, so vale would lint with the wrong rules:"
		printf '  %s\n' "${missing[@]}"
		echo "Restore them from git, or refresh them on a machine with network and commit .github/vale/styles:"
		echo "  scripts/vendor-vale-styles.sh"
	} >&2
	exit 1
fi

printf 'prose: %d styles and %d rule files in %s, %d release files match their digests, patches applied: %d\n' "$named" "$rules" "${styles#"$here"/}" "$release_files" "$patched"
