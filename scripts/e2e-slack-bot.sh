#!/usr/bin/env bash
# Bot slack #813 — end to end on a BUILT Orchestra, in the contained rig (own headless sway, private runtime dir, env allowlist, scratch ORCHESTRA_HOME + scratch
# account dir): a FAKE Slack (Socket Mode + Web API recorder) on one side, the real claude CLI against a LOCAL FAKE Anthropic API on the other (zero tokens).
# Driver: scripts/e2e-slack-bot.mjs.   Usage: scripts/e2e-slack-bot.sh <app-dir> [--out <dir>]   (build first: pnpm run build:bundles && pnpm run build:bus-abi)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${1:-}"
[[ -n "${APP_DIR}" && "${APP_DIR}" != --* ]] || { echo "usage: $0 <app-dir> [--out <dir>]" >&2; exit 2; }
shift
APP_DIR="$(cd "${APP_DIR}" && pwd)"
for f in package.json dist/index.html dist-electron/main.js dist-electron/keeper.js dist-electron/slack-bot.js; do
  [[ -f "${APP_DIR}/${f}" ]] || { echo "ABORT: ${APP_DIR}/${f} missing — pnpm run build:bundles first" >&2; exit 2; }
done
export E2E_RIG_BASE="${E2E_RIG_BASE:-$HOME/.cache/e2e-slack-bot}"
mkdir -p "${E2E_RIG_BASE}"
[[ "$(findmnt -no FSTYPE -T "${E2E_RIG_BASE}")" != "tmpfs" ]] || { echo "ABORT: rig base on tmpfs" >&2; exit 2; }
SCRATCH_CFG="$(mktemp -d "${E2E_RIG_BASE}/cfg-XXXXXX")"
export CLAUDE_CONFIG_DIR_PIN="${SCRATCH_CFG}"
exec "${HERE}/e2e-contained-rig.sh" node --experimental-strip-types --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${HERE}/e2e-slack-bot.mjs" "${APP_DIR}" --live-home "${HOME}" "$@"
