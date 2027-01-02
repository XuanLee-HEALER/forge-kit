#!/bin/sh
set -eu

bin=${0%/*}
{
  IFS= read -r sha
  IFS= read -r git
} < "$bin/checkout-git-shim.data"

if [ "${FORGE_VERIFY_ACTIVE_SHA:-}" = "$sha" ]; then
  for arg do
    if [ "$arg" = "--template=" ]; then
      exec bun "$bin/../block-git.ts"
    fi
  done
fi
exec "$git" "$@"
