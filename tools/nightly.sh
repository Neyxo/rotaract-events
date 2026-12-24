#!/bin/bash
# Reads the clubs, pushes the result to the `data` branch and has GitHub publish it. Runs every night from launchd on a Mac, in a
# clone of its own (docs/tracking.md, "The nightly reading"). In a function, so the pull can replace this file while it runs.
set -euo pipefail
main() {
  cd "$(dirname "$0")/.."
  echo "== $(date)"
  for _ in {1..30}; do curl -sfo /dev/null -m 5 https://github.com && break; sleep 10; done  # just woken up: no network yet
  git pull -q --ff-only origin main
  git -C data pull -q --rebase --autostash origin data
  .venv/bin/python polaris_feed.py --read clubs.toml public data
  git -C data add -A
  git -C data diff --cached --quiet || git -C data commit -qm "Update event history"
  git -C data push -q origin data
  gh workflow run feeds.yml --ref main
  echo "== done"
}
main "$@"
exit
