#!/usr/bin/env bash
# #843 — `orchestra browser` with the DAEMON as host (ORCHESTRA_ROLE=hostd, no window) and the app attached as its client, against a BUILT Orchestra under
# its OWN headless sway (scripts/e2e-contained-rig.sh). Driver + arms + must-FAIL mutant: scripts/e2e-browser-daemon.mjs.
# Usage: scripts/e2e-browser-daemon.sh <app-dir> [--mutant daemon-serves-locally] [--list]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for a in "$@"; do [[ "$a" == "--list" ]] && exec node "${HERE}/e2e-browser-daemon.mjs" --list; done
APP_DIR="${1:-}"
[[ -n "${APP_DIR}" && "${APP_DIR}" != --* ]] || { echo "usage: $0 <app-dir> [--mutant <name>] [--list]" >&2; exit 2; }
shift
APP_DIR="$(cd "${APP_DIR}" 2>/dev/null && pwd)" || { echo "ABORT: app dir does not exist" >&2; exit 2; }
for f in package.json dist/index.html dist-electron/main.js dist-electron/cli.js dist-electron/keeper.js build/agent-browser/agent-browser; do
  [[ -f "${APP_DIR}/${f}" ]] || { echo "ABORT: ${APP_DIR}/${f} missing — pnpm run build:bundles && pnpm run fetch:agent-browser && pnpm run build:bus-abi" >&2; exit 2; }
done
MEM_KB="$(awk '/MemAvailable/ {print $2}' /proc/meminfo)"
[[ "${MEM_KB}" -ge 6000000 ]] || { echo "ABORT: MemAvailable ${MEM_KB} kB < 6 GB" >&2; exit 2; }
export E2E_RIG_BASE="${E2E_RIG_BASE:-/var/tmp/b843-$(id -u)}"
mkdir -p -m 700 "${E2E_RIG_BASE}"
[[ -O "${E2E_RIG_BASE}" && ! -L "${E2E_RIG_BASE}" ]] || { echo "ABORT: rig base ${E2E_RIG_BASE} is not mine / is a symlink" >&2; exit 2; }
[[ "$(findmnt -no FSTYPE -T "${E2E_RIG_BASE}")" != "tmpfs" ]] || { echo "ABORT: rig base is on tmpfs" >&2; exit 2; }
exec nice -n 10 "${HERE}/e2e-contained-rig.sh" node --experimental-strip-types "${HERE}/e2e-browser-daemon.mjs" "${APP_DIR}" --live-home "${HOME}" "$@"
