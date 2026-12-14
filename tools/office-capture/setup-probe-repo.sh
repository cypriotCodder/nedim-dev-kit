#!/usr/bin/env sh
# TEMPORARY: Office build step 1. Creates a throwaway git repo to run the capture session in.
#   tools/office-capture/setup-probe-repo.sh [folder]     default: ~/office-probe
set -eu
DIR="${1:-$HOME/office-probe}"
if [ -e "$DIR" ]; then
  echo "$DIR already exists. Pick another folder or remove it first." >&2
  exit 1
fi
mkdir -p "$DIR/src"
cd "$DIR"
git init -q
git config user.email "probe@example.com"
git config user.name "Office probe"

i=1
while [ "$i" -le 30 ]; do
  n=$(printf "%02d" "$i")
  printf 'export const value%s = %s;\n' "$n" "$i" > "src/file-$n.ts"
  i=$((i + 1))
done
git add -A
git commit -q -m "probe files"
BASE=$(git rev-parse HEAD)

echo "# Office probe" > README.md
git add -A
git commit -q -m "readme"
HEAD_SHA=$(git rev-parse HEAD)

# A long prompt with a known start and end, to check it reaches PreToolUse unshortened.
{
  echo "OFFICE-RUN: r-probe SCOPE: $BASE..$HEAD_SHA"
  echo "Changed files: src/file-01.ts src/file-02.ts"
  j=1
  while [ "$j" -le 60 ]; do
    echo "Filler line $j to make this prompt long enough to show whether hooks shorten it."
    j=$((j + 1))
  done
  echo "END-OF-PROBE-PROMPT"
} > probe-prompt.txt

echo "Probe repo ready: $DIR"
echo "probe-prompt.txt is $(wc -c < probe-prompt.txt | tr -d ' ') bytes."
