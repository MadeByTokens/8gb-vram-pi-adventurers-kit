#!/usr/bin/env bash
# One-shot installer for the whole 8gb-vram-pi-adventurers-kit set. Everything is installable
# from this repo: deps → Playwright Chromium → symlink into pi → (optionally) the
# embedding backend.
#
# Usage:  ./setup.sh [--yes] [--force|--relink] [--prune]
#   --yes               non-interactive: also pull + persist embeddings without prompting.
#   --force, --relink   forwarded to install.sh: replace existing links / stale copies.
#   --prune             forwarded to install.sh: drop our orphaned extension symlinks.
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
YES="no"; INSTALL_ARGS=()
for a in "$@"; do
  case "$a" in
    --yes)                    YES="yes" ;;
    --force|--relink|--prune) INSTALL_ARGS+=("$a") ;;
    -h|--help)                sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "setup.sh: unknown option '$a' (try --help)" >&2; exit 2 ;;
  esac
done

echo "== 8gb-vram-pi-adventurers-kit setup =="

# 1. dependencies
if [ ! -d "$SRC/node_modules" ]; then
  echo "[1/4] installing npm deps…"
  ( cd "$SRC" && npm install )
else
  echo "[1/4] npm deps present."
fi

# 2. Playwright's Chromium: web-search and fetch-page use it when Google Chrome is not
#    installed at /opt/google/chrome. Idempotent: a no-op when present.
echo "[2/4] Playwright Chromium (for fetch-page / web-search)…"
( cd "$SRC" && npx playwright install chromium )

# 3. link extensions + shared node_modules into pi
echo "[3/4] linking extensions into ~/.pi/agent/extensions…"
"$SRC/install.sh" ${INSTALL_ARGS[@]+"${INSTALL_ARGS[@]}"}

# 4. embedding backend for semantic-memory (optional)
echo "[4/4] semantic-memory embedding backend"
do_embed="no"
if [ "$YES" = "yes" ]; then
  do_embed="yes"
elif [ -t 0 ]; then
  printf "  Pull EmbeddingGemma via Ollama and enable semantic recall now? [Y/n] "
  read -r reply || reply=""
  case "$reply" in [Nn]*) do_embed="no" ;; *) do_embed="yes" ;; esac
else
  echo "  (non-interactive without --yes: skipping; run semantic-memory/setup-embeddings.sh later)"
fi

if [ "$do_embed" = "yes" ]; then
  if [ "$YES" = "yes" ]; then
    "$SRC/semantic-memory/setup-embeddings.sh" --persist
  else
    "$SRC/semantic-memory/setup-embeddings.sh"   # will prompt about persisting
  fi
fi

cat <<EOF

== Done. Restart or /reload pi to pick up the extensions. ==
Tests:  ./run-tests.sh
EOF
