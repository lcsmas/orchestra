#!/usr/bin/env bash
# #977 — the Boucle's phase on a no-agent workspace's sidebar row, on a BUILT Orchestra, in the contained rig (own headless sway, private runtime dir, scratch ORCHESTRA_HOME + scratch account dir). No agent runs.
# Usage: scripts/e2e-boucle-phase.sh <app-dir> [--out <dir>]   (build first: pnpm run build:bundles && pnpm run build:bus-abi). Driver: scripts/e2e-boucle-phase.mjs
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${1:-}"
[[ -n "${APP_DIR}" && "${APP_DIR}" != --* ]] || { echo "usage: $0 <app-dir> [--out <dir>]" >&2; exit 2; }
shift
APP_DIR="$(cd "${APP_DIR}" && pwd)"
for f in package.json dist/index.html dist-electron/main.js dist-electron/cli.js; do
  [[ -f "${APP_DIR}/${f}" ]] || { echo "ABORT: ${APP_DIR}/${f} missing — pnpm run build:bundles first" >&2; exit 2; }
done
export E2E_RIG_BASE="${E2E_RIG_BASE:-$HOME/.cache/e2e-boucle-phase-977}"
mkdir -p "${E2E_RIG_BASE}"
[[ "$(findmnt -no FSTYPE -T "${E2E_RIG_BASE}")" != "tmpfs" ]] || { echo "ABORT: rig base on tmpfs" >&2; exit 2; }
exec "${HERE}/e2e-contained-rig.sh" node --experimental-strip-types --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${HERE}/e2e-boucle-phase.mjs" "${APP_DIR}" --live-home "${HOME}" "$@"
