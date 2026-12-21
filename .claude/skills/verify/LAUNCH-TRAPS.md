# Launch traps — reached only when you launch the instance yourself

Everything here bites between "I typed the launch command" and "I have a CDP
target I trust". Each entry is a failure that presents as a working drive
against the wrong subject, so each one ends in an assertion.

## You are a child of the installed AppImage — strip its env

Your agent process is a child of the running Orchestra AppImage. As of the
`stripProcessLocalEnv` fix (`shared/child-env.ts`) the app no longer passes
`APPIMAGE`/`APPDIR`/`ARGV0`/`OWD` to the PTYs it spawns — but you inherit them
from ANY older installed build, which is most of the time, so keep stripping
them explicitly. The ozone-relaunch block (`src/main/index.ts:67-91`) re-execs
`$APPIMAGE` when the platform hint disagrees — so `npx electron .` silently
hands off to the *packaged* app, which happily reports a healthy CDP target
while running code from months ago.

Launch with the env sanitized and the relaunch suppressed:

```bash
env -u APPIMAGE -u APPDIR -u OWD -u ARGV0 \
  WAYLAND_DISPLAY=wayland-N ELECTRON_OZONE_PLATFORM_HINT=wayland \
  ORCHESTRA_OZONE=wayland ORCHESTRA_OZONE_RELAUNCHED=1 \
  ORCHESTRA_HOME=<tmp> ORCHESTRA_DEBUG_PORT=<port> \
  ./node_modules/electron/dist/electron . --ozone-platform=wayland
```

Then ASSERT it: the `/json` target `url` must contain your worktree path.
`app.asar` in that url means you are driving the installed build — abort.

Keep `APPIMAGE` unset for a second reason: `cli-shim.ts` rewrites
`~/.local/bin/orchestra` on every GUI startup from that value, so a stub path
silently breaks the user's real `orchestra` command. With `APPIMAGE` unset the
shim install no-ops on Linux; if a run did set it, restore
`~/.local/bin/orchestra` afterwards.

## Pick a port and a tmp dir that no sibling agent shares

- **Port**: pick a UNIQUE debug port (e.g. 93xx derived from your workspace id).
  Sibling agents run identical harnesses and 9322 specifically has collided.
  After connecting, confirm the `/json` target's `url` points at YOUR worktree.
- **Tmp dir**: name it after YOUR workspace, e.g. `orch-<workspace-id>`. Sibling
  agents run this same harness concurrently and clean up with globs, so a shared
  prefix like `orch-verify*` gets your `ORCHESTRA_HOME` deleted mid-drive
  (observed: the app died and the seeded store vanished between two runs).

## A fresh `ORCHESTRA_HOME` boots a real `claude -p /insights`

An empty `selfTuneRuns` makes the monthly self-tune due, so ~1-2 min after boot
the app spawns a detached (`ppid 1`) `claude -p /insights --dangerously-skip-permissions`
with `cwd=$HOME` — real tokens, and it inherits the CDP port fd, so killing the
app leaves `:<port>` held by a `claude` pid (`ss -ltnp`). Launch with
`ORCHESTRA_SELF_TUNE_CMD=/bin/true` (the `claudeCmd()` seam, `src/main/self-tune.ts`;
source-read, not re-driven), and kill any leftover by its resolved pid at teardown.
Same for `orchestra workspace spawn` children: `delete` leaves their `keeper.js` + `claude` alive.

## Kill by resolved pid

`pkill -f <your tmp path>` kills your own shell — the pattern appears in the
Bash tool's own command line. Resolve the pid first (`ss -ltnp | grep <port>`)
and kill by that pid. Keep a Bash call containing a kill free of any other
command: if the kill takes out the wrapper shell, every later command in that
same invocation silently never runs.

## Run every step with the Bash sandbox DISABLED

A sandboxed call gets a private `/tmp`, so the sway config / store seed you
write in one call is invisible to the unsandboxed app in the next — presenting
as "sway: config not found" and an empty sidebar.

## Seed state instead of clicking it in

Write `<home>/userData/orchestra/store.json`
(`{repos, workspaces, accounts, selfTuneRuns}`) before launch. Point
`worktreePath` at REAL git-registered worktrees (`git worktree list`) —
`pruneOrphanedWorkspaces` deletes records it can't verify, silently emptying a
fabricated store.

### REQUIRED: pin the account in that seed — never leave it to the default login

The seeded store MUST carry `accounts: [{ id, label, configDir }]` AND the
workspace's `accountId` pointing at it, written BEFORE any live drive. This is
not optional polish: with no `accountId`, `workspaceAccountConfigDir`
(`src/main/workspaces.ts:86-91`) returns `''` and its callers fall back to the
default `~/.claude` login. That fallback is applied at MANY sites, not one —
enumerate them rather than trusting any list (line numbers rot):
`grep -rn 'workspaceAccountConfigDir' src/` → 12 call sites, of which 8 apply the
`|| path.join(os.homedir(), '.claude')` fallback. That login can be OAuth-expired MACHINE-WIDE — and
the resulting auth failure IMPERSONATES THE FEATURE UNDER TEST (measured twice:
the #29 keeper harness and a wave-2 live gate each burned a blocked cycle on
it). The fallback is correct behaviour; the rig is what's wrong when it relies
on it.

**⛔ NEVER point the rig's `configDir` (or the child's `CLAUDE_CONFIG_DIR` /
`HOME`) at a LIVE Claude dir (`~/.claude`, `~/.claude-*`, your own
`$CLAUDE_CONFIG_DIR`).** App boot runs account-inheritance sync against the
rig's FAKE `HOME`, finds no inheritance source, and STRIPS the live dir: its
CLAUDE.md/settings/LESSONS/skills symlinks and its MCP servers (measured twice on
2026-09-29 — `~/.claude-mc` emptied at 22:57 and again at 23:39 local by two
rigs following the old version of this recipe). Use a SCRATCH config dir per
boot, and copy only `.credentials.json` into it when the drive needs a real login.
It is unsafe under the REAL `HOME` too (the #225 review measured a real-HOME boot pinned to a mirror dir dropping
links and MCP servers: no `inherit` ⇒ BASE-only set, and the sync removes what its manifest tracks). And a copied
`.credentials.json` that REFRESHES may rotate the source login's refresh token (UNVERIFIED) — copy it only while the
access token has hours left (`claudeAiOauth.expiresAt`; `scripts/verify-keeper-detach.mjs` refuses under 2 h).

**The LOGIN is DERIVED from the INVOKING agent's own `CLAUDE_CONFIG_DIR`,
falling back to `~/.claude` — NEVER a hardcoded account.** The rig must run as
WHOEVER RUNS IT: your sibling agents run this same recipe under different
logins, so a path copied out of someone else's run pins THEIR account and drives
a login you cannot renew. Resolve it in YOUR shell at seed time — do not write a
literal `${CLAUDE_CONFIG_DIR}` into the store, because `expandConfigDir`
(`src/shared/accounts.ts:142-157`) expands `${VAR}` against the ORCHESTRA MAIN
PROCESS's env, not yours.

```bash
LIVE="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"  # the login to borrow — READ ONLY
[ -d "$LIVE" ] || { echo "ABORT: config dir $LIVE does not exist"; exit 1; }
CFG="$ORCHESTRA_HOME/claude-config"         # SCRATCH — the app may rewrite it freely
case "$(realpath -m "$CFG")" in "$(realpath -m "$LIVE")"|"$HOME"/.claude|"$HOME"/.claude-*) echo "ABORT: CFG is a live Claude dir"; exit 1;; esac
mkdir -p "$CFG" && { [ -f "$LIVE/.credentials.json" ] && cp "$LIVE/.credentials.json" "$CFG/" || true; }
# Both of these silently produce a BROKEN-BUT-PLAUSIBLE store if empty: an
# unset ORCHESTRA_WS_ID seeds a workspace with id "" that still self-checks
# (accountId "rig-" matches account id "rig-"), so the pin looks applied and
# matches no real workspace. Fail loudly instead.
: "${ORCHESTRA_HOME:?ABORT: ORCHESTRA_HOME must be set to your isolated tmp home}"
: "${ORCHESTRA_WS_ID:?ABORT: ORCHESTRA_WS_ID must be set (empty id seeds a store that pins nothing)}"
node -e '
  const fs = require("fs"), path = require("path");
  const cfg = process.argv[1], wsId = process.argv[2], wt = process.argv[3];
  const dir = path.join(process.env.ORCHESTRA_HOME, "userData", "orchestra");
  fs.mkdirSync(dir, { recursive: true });
  const account = { id: "rig-" + wsId, label: "rig (" + cfg + ")", configDir: cfg };
  const ws = { id: wsId, worktreePath: wt, accountId: account.id /* the pin */ };
  fs.writeFileSync(path.join(dir, "store.json"),
    JSON.stringify({ repos: [], workspaces: [ws], accounts: [account] }, null, 2));
  console.log("pinned configDir =", cfg);
' "$CFG" "$ORCHESTRA_WS_ID" "$PWD"
```

Then ASSERT the pin landed, rather than assuming it: the printed `configDir`
is the SCRATCH dir under `$ORCHESTRA_HOME` (never `$LIVE`), and the seeded
workspace's `accountId` matches the seeded account's `id`. A pin that silently
did not apply looks exactly like a pin that did, until the drive fails as the
feature.

**Why that seed omits `repoPath`, and what happens if you add one.** The record
above survives `pruneOrphanedWorkspaces` only because `repoPath` is ABSENT:
pruning buckets by `ws.repoPath` and skips any bucket whose path fails
`existsSync` (`workspaces.ts:783`), and `existsSync(undefined)` is false. It is
NOT protected by being scratch-like — `isScratchLike` (`shared/types.ts:501-509`)
keys off `kind`, and this record has no `kind`, so it returns false and the
record IS pruning-eligible. So if you follow the paragraph above and point
`worktreePath` at a real git worktree, add `repoPath` too — and then the record
is only safe while `git worktree list` in that repo still lists your
`worktreePath` EXACTLY. Add `repoPath` without that, and Orchestra hard-deletes
your seeded workspace on the next launch, along with its ptys and scrollback.
Either omit `repoPath` (as above) or make both fields real and verify with
`git worktree list <repoPath>` before launching.

## What the env vars actually reach

- `ORCHESTRA_HOME` relocates userData (store/logs/login dirs) and the events
  spool — but NOT scratch dirs or worktrees, which the app still creates under
  the real `~/.orchestra`; clean up any workspace you let it create.
- `ORCHESTRA_DEBUG_PORT` enables CDP (`src/main/index.ts` also sets
  `remote-allow-origins=*`, so websockets don't 403).

## The compositor that renders frames

The headless sway recipe is owned by the **`headless-sway-e2e` skill** — invoke
it for the compositor launch, the socket-discovery steps and its own gotchas.
The compositor AND the app run under a PRIVATE `XDG_RUNTIME_DIR` (`scripts/e2e-contained-rig.sh` does this for you; the
recipe's `/run/user/1000` socket listing is obsolete for anything that launches Electron/Chromium) — never hand either the real
runtime dir or the real D-Bus address (incident Q2, ledger #405). sway names its socket `wayland-1` in a fresh private dir; the rig
hands the child the alias `wayland-rig`.
What that recipe needs from this app: `WAYLAND_DISPLAY=wayland-N`
`ELECTRON_OZONE_PLATFORM_HINT=wayland` plus the sanitized-env launch above, and
a minimal config of `output HEADLESS-1 resolution 1600x1000` (a "Could not find
config for output" warning is harmless). Kill the compositor and the app when
the drive ends.

A hidden window produces no frames, which blocks CDP INPUT and hit-testing too,
not just pixels (clicks silently no-op) — on the user's desktop the test window
usually sits on a hidden Sway workspace and `Page.captureScreenshot` hangs.
The headless compositor is what makes both halves possible, and it leaves the
user's focus alone.
