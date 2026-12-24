#!/bin/sh
# Copies Blood's own parser into extractor/parser/vendor, so the extractor reads the same grammar as the compiler.
# Usage: scripts/vendor-parser.sh <blood source checkout>
#
# Three mechanical changes and nothing else:
#   - namespace `blood`, which Blood trusts as its own, becomes `contract.blood_parser`, and
#     `blood.codec` becomes `contract.blood_codec`: an installed package may only declare names under its own
#   - surface.blood loses the helpers that read companion functions for the resolver
#   - parse.blood does not call the pass that marks those companion functions
# extractor/parser/support.blood and numbers.blood hold the few compiler types the parser needs.
set -eu

[ $# -eq 1 ] || { echo "usage: $0 <blood source checkout>" >&2; exit 2; }
source="$1"
root="$(cd "$(dirname "$0")/.." && pwd)"
target="$root/extractor/parser/vendor"
syntax="$source/compiler/syntax"

[ -f "$syntax/parse.blood" ] || { echo "no compiler/syntax/parse.blood in $source" >&2; exit 2; }

rename() {
    sed -E \
        -e 's/^namespace blood;?$/namespace contract.blood_parser/' \
        -e 's/(^|[^A-Za-z0-9_.])blood\.codec([^a-z_])/\1contract.blood_codec\2/g' \
        -e 's/(^|[^A-Za-z0-9_.])blood\./\1contract.blood_parser./g' "$1"
}

rm -rf "$target"
(cd "$syntax" && find parse parse.blood parse_foreign.blood -name '*.blood' ! -name '*_tests.blood') | while read -r file; do
    mkdir -p "$target/$(dirname "$file")"
    rename "$syntax/$file" | grep -v '^        mark_local_companions(mut tree)$' > "$target/$file"
done
companions='/^\/\/\/ Whether `kind` may be declared as a dotted companion/'
bindings='/^\/\/\/ An extern op.s written binding/'
rename "$syntax/surface.blood" | awk "$companions { skip = 1 } $bindings { skip = 0 } !skip" > "$target/surface.blood"

cp "$source/LICENSE" "$target/LICENSE"
git -C "$source" rev-parse HEAD > "$target/COMMIT"
