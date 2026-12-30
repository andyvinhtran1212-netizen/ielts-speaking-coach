#!/usr/bin/env bash
# Shell of every `run:` step in the two browser parts of next-native-browser.yml
# (`defaults.run.shell`). Runs the step like GitHub's default shell, then, only if
# it passed, adds the verifiers it called to $RUNNER_TEMP/ran-checks. The last job
# compares that list with the full one (next-native-gate.mjs).
set -euo pipefail
bash -e "$1"
# awk ends every line it prints; sed would glue names together, because the file of
# a one-line `run:` has no newline at its end.
awk '$1 == "node" && $2 ~ /^tooling\/verify-[a-z0-9-]+\.mjs$/ { sub("tooling/", "", $2); print $2 }' "$1" >> "$RUNNER_TEMP/ran-checks"
