#!/bin/sh
# Publish a new version of Djari: friends who start it are offered the update.
#   sh scripts/release.sh 0.2.0 "What changed, in a few lines (shown to them, in French)"
set -e
cd "$(dirname "$0")/.."
V="$1"; NOTES="$2"
[ -n "$V" ] && [ -n "$NOTES" ] || { echo 'Usage: sh scripts/release.sh 0.2.0 "Ce qui change"'; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "Commit or set aside the changes first:"; git status --short; exit 1; }
npm version "$V" --no-git-tag-version > /dev/null
git commit -q -am "Version $V"
git tag "v$V"
git push -q && git push -q origin "v$V"
gh release create "v$V" --title "Djari $V" --notes "$NOTES"
