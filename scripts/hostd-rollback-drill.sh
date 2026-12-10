#!/usr/bin/env bash
# #461 — the rollback drill, run ONCE by the human on the real machine (never by an agent, never in CI): it STOPS the live host.
#   scripts/hostd-rollback-drill.sh            # unit name: $HOSTD_UNIT (default orchestra-hostd.service, #460's renderHostdUnit)
# Snapshots every keeper (workspace, pid, start time) → stops the unit → you start the app → snapshots again → records the rollback line
# in docs/evidence/461-host-switch.jsonl. The verdict (`host-switch-evidence.mjs judge`) is GO only if every keeper kept pid AND start time.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unit="${HOSTD_UNIT:-orchestra-hostd.service}"
ev=(node --experimental-strip-types --no-warnings "$root/scripts/host-switch-evidence.mjs")
work="$(mktemp -d)"
"${ev[@]}" keepers > "$work/before.json"
echo "keepers before: $(cat "$work/before.json")"
systemctl --user is-active "$unit" >/dev/null || { echo "$unit is not active — nothing to roll back"; exit 1; }
cmd="systemctl --user stop $unit"
echo "+ $cmd"; $cmd
read -r -p "Start the Orchestra app now; press Enter once its window shows the fleet live (it holds the lock) > " _
read -r -p "Is the APP the host (daemon unit inactive, window live)? [y/N] " yn
[ "${yn,,}" = y ] && host=app || host=none
systemctl --user is-active "$unit" >/dev/null 2>&1 && host=daemon
"${ev[@]}" keepers > "$work/after.json"
echo "keepers after:  $(cat "$work/after.json")"
"${ev[@]}" rollback "$cmd" daemon "$work/before.json" "$work/after.json" "$host"
"${ev[@]}" judge || true
