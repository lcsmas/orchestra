# Build system, release pipeline & tooling

Files: `package.json`, `vite.config.ts`, `vite.cli.config.ts`, `tsconfig.json`,
`index.html`, `scripts/release.sh`, `.github/workflows/release.yml`,
`.claude/skills/`.

## Two builds, one binary
The same artifact is both the GUI and the CLI (`<app> cli …`).

- **`vite.config.ts`** — main + preload + renderer via `vite-plugin-electron/simple`.
  Outputs `dist/` (React SPA, entry `index.html`→`src/renderer/main.tsx`),
  `dist-electron/main.js` (CJS, externals: electron, node-pty, simple-git),
  `dist-electron/preload.js`. Alias `@shared → src/shared`.
- **`vite.cli.config.ts`** — standalone CLI (`src/cli/index.ts` → `dist-electron/cli.js`).
  `target: node18`, `minify:false`, `emptyOutDir:false` (shares the dir with the
  main build — don't clobber main.js/preload.js). **Node built-ins kept external**
  (`/^node:/` + bare forms) or Vite's browser default would stub them as `{}` and
  crash at runtime. Shebang injected via Rollup **output banner**
  (`#!/usr/bin/env node`), not source. `resolve.conditions:['node']`.
- **electron-builder** (config in `package.json`): `appId dev.orchestra.app`,
  bundles `dist/**` + `dist-electron/**` → `release/`. Targets: Linux **AppImage**
  (`Orchestra.AppImage`), macOS **dmg**, Windows **nsis**.
  **Pruned from the package** (`build.files` negations + `electronLanguages`): the
  SDK's per-platform `claude` binaries (`@anthropic-ai/claude-agent-sdk-*`, ~670 MB
  unpacked, never run — sessions use the host `claude`, see `agent-sdk.ts`
  `resolveClaudeBinary`), better-sqlite3's compile sources/intermediates, and every
  Chromium locale but `en-US`/`fr`. AppImage 298 → 102 MB. Rationale:
  `docs/research/bundle-claude-cli.md`.
- **App icon**: source of truth is `build/icon.svg` (the "conductor's fan" mark —
  root node splitting into four lanes ending in dots). `build/icon.png` (512², a
  raster of the same SVG) feeds electron-builder via `linux.icon`. Copies in
  `public/` land in `dist/` at build time: `dist/icon.svg` is the favicon
  (`index.html`), `dist/icon.png` the runtime `BrowserWindow` icon (set in
  `src/main/index.ts` `createClientWindow` (#462; was `createMainWindow`), guarded by `existsSync` since dev runs
  may predate any build). Regenerate the PNGs from the SVG with `@resvg/resvg-js`
  if the mark changes, and keep `build/` and `public/` in sync. Launchers (rofi
  etc.) resolve the desktop entry's `Icon=orchestra` via the XDG icon theme, not
  the AppImage — `release.sh --install` copies the icon into
  `~/.local/share/icons/hicolor/{512x512,scalable}/apps/`.

`tsconfig.json`: ES2022, `module:ESNext`, `moduleResolution:bundler`,
`jsx:react-jsx`, `strict`, `@shared/*` path. **Excludes `src/**/*.test.ts`** (tests
use explicit `.ts` imports for Node's loader, which conflicts with bundler
resolution).

## Commands (package.json scripts)
- `pnpm run dev` — `ORCHESTRA_HOME=$HOME/.orchestra-dev vite` (isolated dev data,
  HMR + Electron).
- `pnpm run build` — `pnpm run build:bundles && electron-builder`.
- `pnpm run build:bundles` — every JS bundle the package needs, in one place:
  `vite build && pnpm run build:cli && pnpm run build:keeper`. **CI calls this
  same script** — the list of bundles is never restated, because a CI build that
  inlined only `vite build` shipped every AppImage up to v0.5.221 without
  `keeper.js` (structured sessions then died with `connect ENOENT
  …/keepers/<wsId>.sock`).
- `pnpm run build:cli` — CLI only.
- `pnpm run build:keeper` — detached session keeper only (`dist-electron/keeper.js`,
  see `session-keeper.md`).
- `pnpm run start` — `electron .` (runs the built `dist-electron/main.js`).
- `pnpm run lint` — `eslint src --ext .ts,.tsx`.
- `pnpm run test` — `node --test --experimental-strip-types 'src/**/*.test.ts'`
  (built-in runner; no Jest/Vitest). Current tests: `events-spool`,
  `git-merge-state`, `orchestra-hook`, `accounts`, `linear`.
  Its `pretest` runs `scripts/full-suite-guard.mjs` first: in an agent session
  (`ORCHESTRA_WS_ID` set) outside CI (`GITHUB_ACTIONS` / `CI` unset) it exits 1
  before anything is built, unless `FULL_SUITE=1` — the PR's CI is the suite gate.
  `suite:shard` and the `test:*` rigs are not guarded; `fanout deliver`'s printed
  `combinedSuite` sets `FULL_SUITE=1` itself. Test `src/shared/full-suite-guard.test.ts`.
- **Mutant rigs never run in an agent session**: the tracked `.claude/settings.json` hook runs `scripts/mutant-guard.mjs`, which refuses the
  command (dry `--check-anchors` stays open; `MUTANTS=1` in front overrides, on the human's word). Test `src/shared/mutant-guard.test.ts`.
- **Untouched tests never run in an agent session**: `hermetic-test.mjs` asks `scripts/touched-tests-guard.mjs` (edited since the merge-base with
  origin/master, or the test of an edited source beside it); `ALL_TESTS=1` for a file the CI reports red. Test `src/shared/touched-tests-guard.test.ts`.
- `pnpm` `onlyBuiltDependencies: [electron, node-pty]` — always rebuilt on install
  (native bindings differ per platform/arch). After install, run
  `pnpm exec electron-rebuild` for node-pty against Electron's ABI.
- `pnpm run test:gates` — **the compositor-dependent gate aggregate**
  (`scripts/run-gates.sh`, issue #80). Runs the two fail-closed E2E gates #76
  (PR #79) shipped runnable-but-uninvoked: `test:rig-selftest`
  (`scripts/run-rig-selftest.sh` — boots its own headless sway, so called
  DIRECTLY) and `test:cli-pipe` (run THROUGH `scripts/e2e-contained-rig.sh`,
  which exports `RIG_WAYLAND`; a bare invocation exits `rc=3`). It is
  **deliberately NOT in `pnpm run test`**: both need a live compositor, and a
  compositor-dependent test in the headless suite would self-skip → a false
  green (the wave-6 shape). **Fail-closed and never papered over with
  `|| true`/`continue-on-error`** (`run-gates.sh:20,45-58`): the aggregate rc is
  the STRONGEST outcome — `1` (a gate ran red) dominates `2`
  (`PRECONDITION-UNMET`, no compositor → surfaced as "not exercised", NEVER
  green) dominates `0` (all exercised+green). See the `raise()` severity ladder
  (`run-gates.sh:39-49`).
  - **A full `/tmp` is a PROVISION precondition, not a red (issue #80, F1).** A
    disk-full mount makes the contained rig's disk-guard exit `DISK_FULL_EXIT=17`,
    which would otherwise score as an investigate-the-code failure (`rc=1`). An
    up-front preflight (`run-gates.sh`, same `disk-guard.cjs --preset e2e-rig
    /tmp` the rig uses) catches it BEFORE either gate and exits `rc=2` (`disk full
    → provision the box`), so it can't be masked as a red; gate 2 keeps a
    `ORCHESTRA_DISK_FULL`-marker re-check for a mid-run fill.
  - **DECISION ON RECORD (issue #80's three valid answers): gate it in the
    release/verifier flow, NOT a CI job.** The repo's only GitHub Actions
    workflow (`.github/workflows/release.yml`) is release-only (triggers on `v*`
    tag push / `workflow_dispatch`) with no compositor and no test/PR job — there
    is nowhere in existing CI to wire a compositor gate. So the enforcement is the
    fleet model: the build-verifier runs `pnpm run test:gates` and the release
    checklist names it. Provisioning sway in CI and a scheduled runner were the
    two alternatives; both were rejected because no verification-CI surface exists
    to attach to.
  - **PATH trap (issue #80, T80.3):** the no-compositor `rc=2` reproduces only
    with a FULLY usable PATH minus the compositor binaries. A hand-stripped PATH
    that also drops `grep`/`uname` breaks the wrapper's OWN toolchain and
    fabricates a spurious "produced NO outcome line" `rc=1` — the exact PATH trap
    #76 carried. The aggregate inherits the invoker's PATH; the contained rig sets
    its own `PATH=/usr/local/bin:/usr/bin:/bin` for the Electron child.

## Pinned Node bundled for the keepers (#390, spec #388)

The package ships a pinned Node (linux arm64 + x64) as `resources/pinned-node/{node,manifest.json}`; the runtime side (copy-out, pick, versioned dir) is in
`session-keeper.md` § Pinned Node runtime. Build side, all under `scripts/pinned-node/`:

- **`pins.json`** — the pin: Node **22.23.4** (LTS Jod), per arch the tarball name + `tarballSha256` (the `linux-<arch>.tar.gz` lines of the release's
  `SHASUMS256.txt`, whose `.asc` was GPG-verified 2026-10-25) + `nodeSha256`/`nodeBytes` of the `bin/node` inside. `lib.cjs` `loadPins` refuses any malformed pin.
  **Bumping Node** = edit this file (version, tarball names, the six hashes), `pnpm run test:pinned-node` (its `pins_match_upstream` arm re-checks the tarball
  hashes against nodejs.org), rebuild.
- **`before-pack.cjs`** (electron-builder `beforePack`, linux only) → `lib.cjs` `prepareRuntime`: tarball cached in `build/pinned-node/.cache` (gitignored; **re-hashed on
  every use**, a poisoned cache is deleted and re-fetched), downloaded to a `.part` file and hashed BEFORE extraction, `tar` extracts only `bin/node`, the binary is hashed
  against `nodeSha256`, written with `manifest.json` to `build/pinned-node/<arch>/` by atomic rename. Offline + no cache = the build fails (never a silent skip).
- **`package.json` `build.linux.extraResources`** `build/pinned-node/${arch}` → `resources/pinned-node`. electron-builder SKIPS a missing `from` silently — that is
  why the next step re-verifies what actually landed.
- **`pack-check.cjs`** (called at the end of `scripts/after-pack-check.cjs`'s `afterPack`; linux only) → `checkPackedRuntime`: the packaged `node` exists, is a regular
  executable, has the pinned size and SHA-256, its `manifest.json` agrees with the pin, then **`smoke.cjs` `smokeKeeper`** — the runtime executes and reports the
  pinned version, STARTS the packaged `keeper.js` (read out of `app.asar`), answers a `hello`, relays a child's stdio (`spawn` → echo → `kill`), and
  `/proc/<keeper>/exe` is that very runtime (an exec-proxy wrapper fails). Any failure throws → electron-builder fails → `pnpm run build` fails → `release.sh`
  stops before tag/publish (and the CI build job goes red — CI runs the same hooks via `electron-builder`). A pack for the OTHER arch than the host is
  **refused** (cannot be executed) unless `ORCHESTRA_PINNED_NODE_ALLOW_CROSS=1`, which ships it hash-verified but UNSMOKED and says so.
- **Gates**: `pnpm run test:pinned-node` (28 arms: fetch/hash must-FAILs, packaged-runtime must-FAILs incl. corrupted byte / truncated / non-exec / manifest / cross-arch,
  smoke-has-teeth arms with the hash gate neutralised, launcher arms) · `pnpm run test:pinned-node-mutants` · `pnpm run test:pinned-node-pack` (the REAL
  electron-builder `--linux dir` chain under `flock $PKG_LOCK`: good pack passes; corrupted runtime and missing runtime FAIL the pack; with the `packCheck` call
  removed the corrupted runtime ships) · `pnpm run test:pinned-node-app` (built AppImage, see `session-keeper.md`). The AppImage grows by ~40 MB (measured 339 MB vs 298–304 MB for sibling builds of the same tree family; node is 28 MB xz / 44 MB gzip).

## Electron update rig (#1159)

`pnpm run test:electron-upgrade` (`scripts/electron-upgrade/upgrade.rig.test.mjs`): the previous release writes data and a keeper, the packaged app of the tree opens them, one test per criterion of the update. LOCAL_ONLY — the runner cannot open a keyring-backed packaged app. Run it before shipping an Electron change; point `PREV` at the release it updates from.

## Rig shutdown (#1178) — how a rig closes its Electron

A badly stopped Electron writes a 0.6–3.3 GB core. One shared way, enforced by `scripts/check-rig-electron.mjs` (in `check:repo`):

- **Supervisor** `scripts/lib/rig-run.py` — a subreaper in its own session. However the rig ends (ok, red, SIGTERM/SIGINT/SIGKILL), it closes its descendants: Electron mains by SIGTERM (bounded 10 s, `ORCHESTRA_RIG_TERM_MS`, then SIGKILL and it says so), then everything else (detached keepers and loops included), the compositor and the private bus LAST. A Chromium `--type=` process never gets SIGTERM.
- **Entry**: a node rig's first import is `lib/rig-supervise.mjs`; a shell rig sources `lib/rig-supervise.sh` (`e2e-contained-rig.sh` does). Libraries never import it — the rig that imports their `launchApp` does.
- **Mid-rig stop**: `closeApp(app)` (`scripts/lib/rig-app.mjs`). Only SIGKILL may go to a process group; no rig stops its compositor itself.
- **One rig at a time (#1180)**: before the rig command starts, `rig-run.py` takes the computer's turn (`flock` on `/var/tmp/orchestra-rig-turn-<uid>/turn.lock`, held by the supervisor alone, so a killed or vanished rig gives it back). A waiter prints every 30 s who holds it and for how long; in-rig time limits start after. A rig started by a rig does not queue (ancestor check, survives `env -i`); CI (`CI` set) does not queue. A waiting agent reads as working to the Boucle (its tool tree). A rig never sets `CI` or `ORCHESTRA_RIG_TURN_DIR` (check).
- **Short homes (#1201)**: an arm's `ORCHESTRA_HOME` is `rigArmDir(RIG_DIR[, arm])/oh` (`scripts/lib/rig-home.mjs`): never named after the worktree / `--label`, and refused at the rig's start (exit 3, one line) when the daemon's socket would pass 107 bytes (`src/main/rig-home.test.ts`).
- Tests: `src/shared/rig-turn.test.ts`, `src/shared/rig-shutdown.test.ts` (fake processes), `src/shared/rig-electron-check.test.ts`, `pnpm run test:rig-shutdown` (real Electron: the old orders still crash).

**Electron crash causes seen in rig dumps (2026-12-24/26):**

| dump | cause | state |
|---|---|---|
| SIGTRAP `GPU process isn't usable` (most) | SIGTERM to the app's process group (same stack offsets on 45.8.2) | closed by the above |
| SIGTRAP `Failed to shutdown` after `Fatal Wayland communication error` | compositor stopped before the app (on 45.8.2's minimal app: exit 1, no dump) | closed |
| SIGTRAP `D-Bus connection was disconnected` | private bus stopped before the app | closed |
| SIGSEGV, `electron --ozone-platform=headless` / `<binary> cli …` | Electron **33** started with no display (headless start with `ELECTRON_OZONE_PLATFORM_HINT=wayland`, or a `cli` call with no ozone flag); ~1000 came from orphan rig loops restarting it | 45.8.2 does not segfault; the orphans are what the supervisor kills |
| SIGSEGV in `xkb_state_update_mask` (45.8.2) | keyboard modifiers from a rig's virtual keyboard | not reproduced |
| SIGBUS of GPU / network-service processes | **not found**; seen only in processes run from an AppImage mount | — |

## Cookie-encryption fuse (#407) — measured, NOT flipped (ADR 0010, `browser-panel.md` § At rest)

- **State of the shipped binary:** `EnableCookieEncryption` is **disabled** (Electron 45.8.2; `package.json` `build` has no `electronFuses`). `afterPack` reads it on every
  pack and fails on anything else (`COOKIE_ENCRYPTION_FUSE_SHIPPED`, #1159; a configured `electronFuses` fails too). It is read from the packaged
  `release/linux-arm64-unpacked/orchestra` by `scripts/lib/fuse-wire.cjs` `parseFuseWire` (CommonJS so `afterPack` and the `.mjs` rigs share it; pure, never throws, refuses a missing /
  duplicated sentinel, an unknown version or a garbage state byte; `src/shared/fuse-wire.test.ts`), cross-checked against `@electron/fuses` `getCurrentFuseWire`. The wire is `sentinel
  dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX · version · length · one byte per fuse ('0' disabled, '1' enabled)`.
- **Where a flip + its check must live:** electron-builder 26.15.3 runs the app's `afterPack` hook BEFORE its own `electronFuses` flip (`app-builder-lib/out/platformPackager.js`:
  `emitAfterPack` … `doAddElectronFuses` — "the fuses MUST be flipped right before signing"), so an `afterPack` wire check can never see an `electronFuses` flip. A flip and the
  check that proves it both belong in `afterPack`, through `context.packager.addElectronFuses(context, { version: '1', 1: true })` (index 1 = `EnableCookieEncryption`) and a re-read.
- **Rig:** `scripts/e2e-cookie-fuse.sh <unpacked-dir>` (never touches the source tree; copies the unpacked app twice under `E2E_RIG_BASE`, default `/var/tmp/c407-<uid>`), driver
  `scripts/e2e-cookie-fuse.mjs`, flip helper `scripts/lib/flip-cookie-fuse.cjs` (resolves `@electron/fuses` THROUGH electron-builder: it is not a direct dependency). Needs the packaged
  build (`pnpm run build:bus-abi && rm -rf dist-electron && flock /var/tmp/orch-1000-b17728/pkg-388.lock pnpm run build`), MemAvailable ≥ 8 GB, `gnome-keyring-daemon`, `dbus-run-session`,
  `bwrap`, `sway`; runs behind the GUI-slot semaphore. Evidence `docs/evidence/407-cookie-fuse.jsonl` (+ `.verdict.txt`), must-FAIL build `docs/evidence/407-cookie-fuse-mutant-on-is-off.jsonl`.

## Release — scripts/release.sh
**Worktree-safe** (never checks out master). Invoke via
`pnpm run release [patch|minor|major|X.Y.Z] [flags]`.

Preflight (fails before any mutation): `gh auth status`; not detached HEAD;
clean tree; branch not behind `origin/<branch>`; for `--to-master`, that
`origin/master` fast-forwards to HEAD; for `--install`, resolvable destination.

**Tag-vs-master preflight (issue #78, the `rp_two_way_discriminator` call in `release.sh`, after the version is
computed and before the bump).** The bare `git rev-parse "$TAG"` check
(the `git rev-parse "$TAG"` check) only sees the LOCAL tag namespace; the "3rd race shape" (stale
`package.json` version + an ORIGIN tag that does not contain the work being
released) fired on v0.5.257/260/261. `release.sh` `git fetch origin master --tags`
(FAILS CLOSED on a non-dry-run fetch failure — a no-network release can't push a
tag, and skipping the guard is how the 3rd shape shipped; `--dry-run` tolerates
offline), then sources `scripts/release-preflight.sh` and calls:
- `rp_two_way_discriminator <newest-origin-tag> HEAD` — compares against **HEAD**,
  the ref `pnpm version` tags, NOT `origin/master` (review F1: `ship --to-master`
  advances `origin/master` to HEAD only later, so at preflight time it still equals
  the newest tag → comparing against it would false-refuse every real release).
  Resolves the newest tag by **version sort** (`sort -V`, not ls-remote's
  alphabetical order), runs both `tag..HEAD` and `HEAD..tag`:
  - HEAD adds 0 → rc 3, `tag already contains this ref → refuse to cut a duplicate`
  - tag diverged (`HEAD..tag` nonzero) → rc 6, `DIVERGED tag → refuse` (review F2:
    the tag carries commits HEAD lacks; shipping HEAD would orphan them)
  - clean superset (ahead>0, behind==0) → rc 0, `ahead by N commits → shipping them`
  - range uncomputable → rc 4, fail closed
- `rp_next_version_free <tag>` — the chosen `NEW` tag must be absent from BOTH
  `git ls-remote --tags` AND `gh release list` (the v0.5.253 race took the number
  between the two reads); rc 5 if taken.

Both functions read every external surface through injectable `RP_*` env seams so
`scripts/verify-release-preflight.sh` (`pnpm run test:release-preflight`) can
exercise all arms — the duplicate/diverged/instrument-error refuse arms, the F1
vs-master-would-false-refuse vs vs-HEAD-proceeds pair, the F3 fetch-fail arm that
drives the real `release.sh` in a temp repo with an unreachable origin, a
**call-site arm** that drives the real `release.sh --dry-run` in a temp repo where
`origin/master`==tag but HEAD is ahead (asserts it PROCEEDS on HEAD; the must-FAIL
control mutates the call site HEAD→origin/master and requires it to REFUSE — so
the arm depends on the shipped call site's ref, not just the library), and a
mutation of the refuse condition — with stubbed ls-remote/gh, never driving a real
release. The preflight is read-only, so it runs under `--dry-run` too.

**`release.sh` does not verify (owner decision, 2026-12).** The #207 local gate (the deleted `release-gate.sh`: tsc, suite, session-budget, Admission rigs, the #484 PASS receipt, `--skip-release-gate`) and the #595 `full-ci` check (a green `workflow_dispatch` / reused PR run on the tag's tree) are gone, with their rigs (`test:release-gate`, `test:release-receipt[-mutants]`, `test:release-reuse-pr-ci`). Verification is PR CI (`ci.yml`, below): merge only green PRs, then release. What stays is about releasing: the preflights above, `pnpm run build:bus-abi` before a local build (a prior `pnpm run test` leaves better-sqlite3 on node's ABI, the package needs Electron's — `bus.md`), the `package.json` integrity guard, and — after publishing — `gh workflow run mutants.yml --ref <tag> -f release_tag=<tag>` ALWAYS (red ⇒ the release is marked pre-release + a `ci-mutants` issue). `--dry-run` prints the plan and runs nothing. Pinned by `ci-rigs.test.ts` (#820 test: no gate text in `release.sh`, the `mutants.yml` dispatch present).

Then: compute version → (if `--to-master`) `git push origin HEAD:master` →
`pnpm version` (bump+commit+tag) → (unless `--ci-only`) `pnpm run build` +
validate AppImage → (if `--install`) **atomic** cp-to-temp, the version sidecar
`<AppImage>.version` = `<version> <inode> <size>` of the tmp file (a rename keeps the inode; the running app's
« Nouvelle version installée » banner reads it — `src/shared/app-update.ts`), then `mv` over the
launcher's AppImage → `git push --follow-tags` → (if `--to-master`) push master
again → (unless `--ci-only`) `gh release create $TAG` with the local AppImage
and `--notes-file` (or `--generate-notes`). `--dry-run` prints every step.

Flags: `--to-master` (land on master via ff push), `--install` (swap local
launcher AppImage; dest from `$ORCHESTRA_INSTALL_PATH` or the
`orchestra.desktop` `Exec=` line), `--ci-only` (skip local build/release; let CI
do it), `--notes-file`. On build failure it prints the undo
(`git tag -d $TAG && git reset --hard HEAD~1`).

## CI — .github/workflows/release.yml (~90 lines)
**The release BUILDER** (issue #80, T80.0): it triggers on `push` tag `v*` /
`workflow_dispatch`, so it never runs on a push or PR, and its ubuntu runners
have no compositor. The verification CI is the separate **Pull-request CI**
workflow (`.github/workflows/ci.yml`, #568) — next section.
Triggers on `push` tag `v*` (or manual `workflow_dispatch` with a tag). Build
matrix: `ubuntu-latest`→x64, `ubuntu-24.04-arm`→arm64. Each: checkout the tag,
pnpm + Node 22 (Electron 45's installer needs ≥ 22.12), `apt install build-essential libfuse2`, `pnpm install
--frozen-lockfile`, `electron-rebuild`, `pnpm run build:bundles` then `pnpm exec
electron-builder --publish never`, rename to `Orchestra-<arch>.AppImage`, upload
artifact. Two non-obvious constraints on that build step, both learned by
shipping breakage:
- It calls the shared `build:bundles` script rather than restating the bundle
  list — the inlined `vite build` it used to run silently omitted the CLI and
  keeper bundles from every published AppImage.
- electron-builder is invoked via `pnpm exec`, NOT `pnpm run build -- --publish
  never`: `pnpm run <script> -- <args>` forwards the `--` itself, so argv
  becomes `["--","--publish","never"]`, the parser reads the separator as a
  positional and leaves `publish` undefined — the exact condition that turns on
  implicit publishing (`app-builder-lib` `PublishManager.js`: git tag first,
  then CI detection), which then aborts with "GitHub Personal Access Token is
  not set". The build job only uploads artifacts; publishing is the `publish`
  job's role.

Publish job
(`needs: build`, only on real tags) downloads both and attaches them to the
release via `softprops/action-gh-release` — **appends** to a release the local
`pnpm run release` already created, or creates one in `--ci-only` mode.

## Pull-request CI — .github/workflows/ci.yml (#568)
Runs on `pull_request` → `master` ONLY (#586: the former `push` trigger ran a second copy per
head, the two shared the concurrent-job limit and a PR's CI took 25–45 min instead of ~24):
one run per push on a branch with a PR, none on a push with no PR; `fanout deliver`/`gate`
read that run's check on the head. `permissions: contents: read`, no secret, no token;
`concurrency` group `ci-pr-<PR number>` with `cancel-in-progress` (a new push cancels the previous head's run); `ubuntu-latest` x64; pnpm via `pnpm/action-setup` + Node 22
(`--experimental-strip-types`).

**20 jobs at once per PR (#594, #623)** = `typecheck` + 2 `tests` shards + 17 `rigs` groups, then `suite` (the verdict, `needs` all of them so it never overlaps; `jobCount` in `src/shared/ci-rigs.ts` excludes it, ≤ `MAX_JOBS` = 40 = the GitHub Pro account's concurrent limit since #820 (20 on the free plan), enforced by `validateRigs`). **#623 mutants off the PR path**: a rig whose id contains `mutants` (and the `test:role-guard-matrix*` rigs) — `isMutantRig` in `src/shared/ci-rigs.ts` — never runs on a `pull_request` (`currentSelection` in `scripts/ci/selection.mjs` moves them to `skipped`, even when a shared file selects every rig; the `ci-full` label, a dispatch and a local run keep them); `ci-rigs.json` `prGroups` = the first N groups hold the non-mutant rigs (`rigs.mjs assign` is two-phase), the other groups are mutant-only and end green in seconds on a PR. They run in `.github/workflows/mutants.yml` (dispatch only since #820: release.sh on the tag + by hand; 8 parts = `mutantParts`, `run-group.mjs mutants --part=i/8`); a red run opens a GitHub issue labelled `ci-mutants` (`scripts/ci/mutants-report.mjs`: failing rigs + the merge commit; a part with no result is red). `fanout deliver` pins the check `suite`, which still exists on every PR (the skipped groups are green jobs), so it never waits for an absent check. **#623 speed**: the mutant rigs run their mutants in parallel (`scripts/lib/mutant-pool.mjs`: `MUTANT_JOBS`, default min(4, cpus); a parent re-launches itself per mutant with `MUT_CHILD=<id>`, each child in its own scratch; child exit 0 killed / 3 survived), the two role-guard matrices are the rig `test:role-guard-matrix` (`src/shared/role-guard*.matrix.ts`, out of the unit suite), groups rebalanced from the measured `wallSec` of run 45786335634. **No inventory job**: both matrices are static lists in `ci.yml` (`shard: [1, 2]`, `group: [1..34]` since #820), pinned to `suiteShards` / `groups` of `.github/ci-rigs.json` by `ci-rigs.test.ts` (and at run time: `run-group.mjs` refuses an empty/absent group, `run-job.mjs suite` refuses a shard count that is not the file's). `rigs.mjs matrix` / `shards` still print the include lists (a dynamic matrix = re-add an inventory job, #595).

| Job | What it runs | Verdict |
|---|---|---|
| `typecheck` | `npx tsc --noEmit`, then the step **`mutant anchors`** (#665, `scripts/ci/mutant-anchors.mjs`, ~3 s incl. `build:cli`; `if: !cancelled()`, `fetch-depth: 2`) — see below | exit 0 AND every selected mutant rig's anchors resolve exactly once |
| `tests (shard i/n)` | `pnpm run suite:shard > suite.tap` (= `scripts/hermetic-test.mjs --test-shard=$SUITE_SHARD/$SUITE_SHARDS` — `node --test` with every `ORCHESTRA_*` but `ORCHESTRA_TEST_CLI` dropped + `ORCHESTRA_NO_AUTOSTART=1` + a throwaway `ORCHESTRA_HOME`, removed at the end (unset, a store writes the real home: `src/main/hermetic-home.test.ts`), so an agent session's identity never reaches a spawned CLI — over the same `src/**/*.test.ts` as `test`, same `build:cli` pre-hook; step `continue-on-error`), then the verdict step `scripts/ci/run-job.mjs suite` (reads the step's `outcome`; env `SUITE_SHARD`/`SUITE_SHARDS` → result file `suite_shard_i_n.json` with `shard`/`shards`; full TAP uploaded as artifact `suite-tap-shard-i` on failure) | TAP summary of the shard: red if tests = 0, fail > 0, **skipped > 0** unless the test is in `.github/ci-skips.json` `skips` with a reason (3 btrfs-only tests measured on the runner), or no summary (truncated run). There is NO list of tolerated failures (#780: the old `knownFail` hid a flaky relay test and four uid-1000 tests; `src/shared/ci-rigs.test.ts` pins that `ci-skips.json` has none and that one failed test reds the shard) — a red test is fixed or removed |
| `rigs (group N)` | the `RUNS_IN_CI` rigs of `.github/ci-rigs.json` — **those the changed files select (#595, below)** — spread over `groups` jobs (D5, ledger #569; `fail-fast: false`): each group installs once, then `scripts/ci/run-group.mjs N` runs its rigs **in sequence** through `scripts/ci/run-job.mjs rig <id>`; a red rig does NOT stop the group, the step fails at the end, and ONE per-rig table (pass/fail, counts, duration, attempts) goes to the job summary | per rig: exit 0 **and** ≥ 1 PASS arm counted (TAP summary, else the rig's own PASS lines / `passPattern`), and no VOID / BROKEN / not-exercised line (counted as skipped). A contained rig whose headless sway never came up (`[rig] ABORT: could not set the marker…`) ran no arm: it is retried up to 3 attempts; any other red (not a timeout) gets ONE fresh re-run (a timing clause that flakes once on a shared runner — measured: e2e-pause-gates `redrive`, e2e-acces-mobile `distinct-request-ids` — passes on a fresh process, a regression is red twice); attempts are printed and shown in the table, a timeout is final. After each rig the runner SIGKILLs its process group (what the rig left behind must not reach the next rig of the group). Per-rig timeout = `timeoutMin` |
| `suite` | **THE check `orchestra fanout deliver --require-check suite` pins** (the job id is the name — never add `name:`); `needs: [typecheck, tests, rigs]`, `if: always()`; downloads every `result-*` artifact, runs `scripts/ci/rigs.mjs summary` (the former `summary` job, renamed) | red if ANY suite shard is red, **missing / cancelled** (no result file, `judgeShards`), or ran 0 tests, if a shard's `shards` ≠ the file's `suiteShards`, if typecheck or any needed job failed / was cancelled / was skipped, or a `RUNS_IN_CI` rig did not report. Prints the per-job table, the suite total (`N tests over S shards`) and the LOCAL-ONLY list |

**JUnit reports (#929).** The fanout loop proves a criterion test from a JUnit XML artifact of the head's run (`git.md` § #929), so the CI publishes them: each `tests` shard runs `suite:shard` with `CI_JUNIT_FILE` (`scripts/hermetic-test.mjs` adds `--test-reporter=tap` → stdout, unchanged, + `scripts/ci/junit-reporter.mjs` → the file: one testcase per test WITH its `file`, which Node 22's own `junit` reporter drops) and uploads `junit-tests-shard-<n>` (`if: always()`, 3 days); `scripts/ci/run-group.mjs` writes `junit-rigs-group-<n>.xml` (one testcase per rig, `file` = the rig's script via `rigScriptOf`, a red rig = a failure) and the `rigs` job uploads `junit-rigs-group-<n>`. The writer is `scripts/ci/junit.mjs`; test `src/shared/ci-junit.test.ts` (real reporter run + the workflow steps). A group with no selected rig publishes none.

**Slow mutant rigs are split, a timeout is named (#758).** The audit and journal rigs run ONE full test run per mutant (~60 s on a runner, measured on Mutants run 46994474709: 59 s/mutant, 45 + 57 mutants back to back = the 45/60-min caps hit with every arm green, #761/#769/#784/#785). Each declares `const PARTS = N` (audit 3, journal 4; #966: `fanout-ci-read-mutants` 6 — 69 arms, 63 passed in 32 min then the cap hit after #929) and takes `--part i/N` (`scripts/lib/mutant-part.mjs`: contiguous slice, control + anchors always run, `--only` wins); `package.json` has `test:fanout-<rig>-mutants` (part 1), `-2` …, `.github/ci-rigs.json` one entry per part (`timeoutMin` 40, `wallSec` 950), so `mutantParts` spreads them over the runners. `PART_BUDGET` (20 mutants per part) fails `--check-anchors` and the run when a rig outgrows its split; `src/shared/mutant-part.test.ts` pins partition + wiring. A rig killed at its cap is judged by `judgeTimeout` (`src/shared/ci-rigs.ts`: ≥ 1 arm passed, 0 failed/skipped, no SURVIVED / UNEXPECTED-KILL / ANCHOR-BAD / DIRTY line) → result `timeoutClean`; `mutantVerdict` / `mutants-report.mjs` exit **3** = only clean timeouts (named `TIMED OUT`, the table shows ⏱, an issue `ci-mutants: TIMEOUT …` opens, the run stays red, **no pre-release**), exit 1 = red (pre-release as before).

**A full run in ~15–20 min, not ~60 (#820).** Measured on run 47921938697: 576 min of rig work, 444 of it the 70 mutant rigs (one full `node --test` per mutant); a rig is wall-bound (~1.4 of the runner's 4 vCPUs), and the rigs of a group ran one after the other. Setup is ~1 min a job (the one outlier: the apt step, 7 min on 2 of 17 jobs when the Azure mirror stalls — the .debs are now cached, `.github/actions/setup`). What changed, with the guarantee untouched (every rig still runs once on the tree):
- **Pooled rigs.** `ci-rigs.json` `rigConcurrency` (6) + per-rig `parallel`: `scripts/ci/run-group.mjs` runs the non-`parallel` rigs alone first, then the `parallel` ones `rigConcurrency` at a time, each in a private copy of the checkout (`scripts/ci/rig-copy.mjs`: `tar` minus `node_modules`, which is symlinked) so an in-place mutator, a `build:cli` or a scratch write never reaches a sibling. Output is buffered per rig under its own `::group::`; each rig still goes through `run-job.mjs` (retry, timeout, judge). The step summary ends with a `cpu N% mean` line per group (`/proc/stat` every 15 s). Pooling inflated a rig's wall by ~13 % at 3 at a time (27 rigs measured).
- **Desktop rigs stay alone (tried, reverted).** Electron / sway / browser rigs pooled 4 (then 2) at a time in `sudo unshare --net` copies went red on `CDP Page.enable timed out after 20000ms` (runs 48387958438, 48394394240: 4 vCPUs cannot host two Electron apps + compositors) and the netns has no internet (`npx node-gyp` EAI_AGAIN). Only rigs that count processes / memory, use docker or systemd, or drive a display are excluded from `parallel`; the 26 desktop rigs run alone in a group, as before.
- **Weights.** `wallSec` = the sequential measure (a `parallel` rig weighs `wallSec / rigConcurrency`: `rigWeight`); `rigs.mjs assign` balances on it. `lateGroups` (3): the last groups queue behind `typecheck` / the 2 suite shards and take a lighter load (60 / 420 s offsets); `jobCount` does not count them as simultaneous.
- **Pro plan, 40 jobs (#820).** typecheck + 2 shards + 37 groups = 40 jobs at once (`MAX_JOBS`; `prGroups` 14, 20 since the release run no longer holds mutants — below). Run 48409252594 (34 groups): wall 24.4 min; run 48414922255 (37 groups, `wallSec` = measured): wall 18.2 min, groups 1–16 (desktop rigs alone) ~11 min but the mutant-only groups 17–37 14–18 min. Cause: the mutant rigs are CPU-bound (1.4 of 4 vCPUs alone) so pooling 6 wide buys **~1.8×, not 6×** (CPU 90% mean, a rig's duration doubles; measured per group in the step summary).
- **Host-role rigs (#847 → #461): `.github/workflows/host-role-rigs.yml`** runs `pnpm run test:host-role-rigs` (the 4 composed rigs under `HOST_ROLE=app|hostd`, packaged canary included, fake API) on runners — 13 parallel legs (`HOST_ROLE_LEG`, ~25 min instead of ~90 in series) + the full `canary:pause` per role — dispatch, or a PR touching the workflow / `scripts/host-role/**`. LOCAL_ONLY in `ci-rigs.json` (over the per-PR budget); its green run is the gate before the daemon becomes the default host.
- **The release run leaves the mutant rigs out (#820, Lucas 2026-12-10: release-ready CI ≤ 15 min).** A `ci.yml` `workflow_dispatch` runs EVERY non-mutant rig (the 38 `nightly` e2e rigs included) and NOT the mutant rigs (`isMutantRig`: 85 rigs, ~480 of 610 sequential runner-min). Mechanism: workflow env `CI_SKIP_MUTANTS` (`'1'` on a dispatch whose boolean input `mutants` is false) → `currentSelection` (`scripts/ci/selection.mjs`) moves them to `skipped` (mode stays `all`; `run-group.mjs`, `rigs.mjs summary` and `renderSelection` read the same selection, so the verdict job expects exactly the non-mutant rigs and a group of mutants only ends green after `--plan`). Everything runs as before with `mutants: true`, the `ci-full` label, `rigs.mjs select` with the env unset and a local run; the `typecheck` job's anchor step (`keepMutants`) still checks every mutant rig's anchors on a dispatch. `release.sh` no longer requires this run; the mutant rigs gate the release's STATUS after it: `release.sh` → `gh workflow run mutants.yml --ref <tag> -f release_tag=<tag>` (red ⇒ pre-release + `ci-mutants` issue; also nightly). It always runs `mutants.yml` after. `rigs.mjs assign`: every non-mutant rig is balanced over the first `prGroups` (20) groups, the mutant rigs onto the lightest of all 37 (the old split balanced only the non-`nightly` ones over 14, leaving the nightly e2e rigs on mutant-heavy groups). Groups 21–37 hold mutants only: they start, run `--plan` and end green in ~30 s. Pinned by `ci-rigs.test.ts` (#820 selection test, balance, `release.sh` key). **Measured (branch `impl-ci-quinze-min-820`, queue apart): dispatch run 48527735290 GREEN 41/41, wall 9.25 min (first job start → last job end), longest job 9.0 min (group 1: `test:handoff-role` 490 s alone + setup), max queue 24 s** — down from 20.4 min (48435993557, mutants included). Run 48525224404 (13.7 min) was red on one shard only: the workflow's `CI_SKIP_MUTANTS` leaked into the summary test's child process (fixed) — its longest job (13.4 min) was a `test:bloc-budget-2` flake (`failed-height` arm red once → the whole rig re-ran, 2 × ~300 s): a flaky rig re-run adds its full wall. The floor is now the biggest desktop rig (8 min) + ~1 min setup.
- **Final measured walls (#820, queue apart).** Baseline 61–76 min (runs 47921938697 / 47723984910 / 47716009740). Proof runs on `impl-ci-rapide-820`: 48403216842 (20 groups) 41.7 min; 48409252594 (34) 24.4; 48414922255 (37, measured `wallSec`) 18.2 (red: my anchors miss); 48422418705 (+poolSpeedup/overlap 1) 19.6 (red: apt, runner image 20261207.23.1 has no Ubuntu source); 48425986273 (overlap 2) green, 27.9 wall = 11.6 min queue behind a Mutants run + 19.3 longest job; **48435993557 green 41/41, 20.4 min wall, max queue 0.7 min, longest job 20.2 (group 26)**. The ≤ 15 min target needs less work, not more balance: ~430 weighted runner-min / 37 groups ≈ 11.6 min + 1 min setup + the CPU contention the 1.8× speedup hides.
- **`poolSpeedup` / `rigOverlap` / `slots` (#820).** `rigWeight`: a `parallel` rig weighs `wallSec / min(rigConcurrency/slots, poolSpeedup)` (`poolSpeedup` 1.8; `wallSec` is the SEQUENTIAL figure); `slots` = pool slots a heavy rig holds (the 16 `fanout-run-mutants` parts: 3 = two at once); `rigOverlap` (1): while the alone (desktop) rigs run — they leave ~80% of the 4 vCPUs idle — one pool slot already runs pooled rigs, from a tree snapshot taken before any alone rig edits it (`rig-copy.mjs` `makeRigSnapshot`), the whole pool opens when the alone rigs end; alone rigs then weigh `1 − 0.85/poolSpeedup` of their time. `run-job.mjs`: a red rig is re-run up to 2× (a sway-flake retry no longer uses one up). An alone MUTANT rig runs first and is never overlapped (`e2e-browser-tabs-mutants` took 1098 s instead of 554 s with a pooled rig beside it); `rigOverlap` 2 + `fanout-run-mutants` `slots: 2`; the fanout-run control run has 600 s (240 s gave NaN under a pooled group). The desktop apt step falls back to adding the Ubuntu archive when the runner image ships no source.
- **Split rigs.** `fanout-contract-intent-mutants` (44 mutants) is 4 parts (`--part i/4`); `role-guard-matrix-vf2` (one test of 80 mutants = 12.5 min) is 4 parts: env `RG_MUTANT_PART=i/4`, parts 2–4 run only the `baseline is clean` test (`--test-name-pattern`).
- **Finer mutant parts.** `fanout-ladder` (was one 39 min rig) 8 parts, `fanout-audit` 10, `fanout-journal` 12 (`--part i/N`, `scripts/lib/mutant-part.mjs`; each part re-runs the control). A rig above ~10 min is the next thing to split — the slowest unit bounds the wall.
- **`mutants.yml` has no push trigger (#820).** 8 long jobs per master push (7 queued runs once) competed with the PR CI for the 20-job account limit (jobs waited up to 53 min). It still runs nightly, by `workflow_dispatch` and from `release.sh` on the released tag (`release_tag` input, red ⇒ pre-release + `ci-mutants` issue). `strategy.max-parallel: 4` (the 8 parts never hold more than 4 runners). A cancelled run / a rig with no verdict opens no issue (`mutantVerdict` rc 4 NO VERDICT; a release stays a pre-release). Concurrency `mutants-<ref>-<event>` with `cancel-in-progress`. Queue wait is NOT run time: report both.
- **`runs-on` is configurable (#820).** Every ci.yml job (and mutants.yml, with a `runs_on` input) takes `fromJSON(vars.CI_RUNS_ON || '"ubuntu-latest"')` — set the repo variable to `["self-hosted","x64","ci"]` to switch pools without editing a job. A pull_request from a FORK always gets `ubuntu-latest` (pinned by `ci-rigs.test.ts`). Self-hosted needs passwordless `sudo` (apt, sysctl, the `netns` wrapper).
- **Why 2 PRs in 3 ran EVERY rig (#820, measured by replaying the selection on the last 40 merged PRs).** 25 fell back on `.github/ci-rigs.json: top-level pathSets changed` (the GENERATED sets, rewritten by `rigs.mjs paths --write` whenever a rig is added — now allowed in `rigsJsonDelta`: the source files that moved select their rigs themselves) and 21 on `scripts/ci/mutant-anchors.json` (matched `sharedPaths` `scripts/ci/**`; it is read only by the typecheck job's anchor step, so it is now `!`-excluded from `sharedPaths` and listed in `noRigPaths`). Replay: PRs selecting every rig 31/40 → 8/40, mean non-mutant rigs run 95.9 → 67.0 of 118. What is left is legitimate: `scripts/ci/run-job.mjs`, workflows, `package.json` dependencies / non-rig scripts, a few unclaimed files. A flip of a rig's `parallel` / `netns` selects that rig (`RIG_RUN_FIELDS`).
Adding a rig: `parallel: true` only if it works in its own scratch (own `mkdtemp`, no fixed port, no display / Electron), never counts processes / memory / containers.

**Mutant anchors on the PR (#665).** Mutant rigs run only after the merge (#623), so a PR that moved code a mutant anchors on used to turn master red (#642, #645, #662). The `typecheck` job's step `scripts/ci/mutant-anchors.mjs` takes the `RUNS_IN_CI` mutant rigs the PR's paths select (`currentSelection(…, { keepMutants: true })` — the #623 move out of a PR run is not applied) and checks that every mutant's anchor (`find`) occurs **exactly once** in the PR tree, without running a rig; a stale one fails the step naming rig · script · mutant · file. The registry `scripts/ci/mutant-anchors.json` says where each rig script keeps its list: `"check": "own"` runs the rig's own `--check-anchors` dry mode (11 rigs have one); the others are read by `scripts/lib/mutant-anchors.mjs` (parses the script, evaluates only the declarations the list needs, never the runner; a shape it does not know throws). Rigs anchored on the BUILT CLI (`dist-electron/cli.js`) make the step run `pnpm run build:cli` first. A new mutant rig must reach a registered script or be `exempt` with a reason — `src/shared/mutant-anchors.test.ts` pins it. Only `RUNS_IN_CI` rigs are checked: the LOCAL_ONLY ones never run in CI. Local: `node --experimental-strip-types --no-warnings scripts/ci/mutant-anchors.mjs [--all] [--root <tree>]`.

Every job writes `$GITHUB_STEP_SUMMARY`: run / passed / failed / skipped (rigs: their
own arm counts). **No silent green**: a job that ran 0 tests/arms is red. The
`suite` job prints the per-job table and the **LOCAL-ONLY rig list with each reason**
on every run.

**Files.** `.github/ci-rigs.json` (the ONE rig list: `id`, `command`, `class` =
`RUNS_IN_CI` | `LOCAL_ONLY`, `reason`, optional `pre` / `timeoutMin` / `passPattern` /
`failPattern` / `wallSec` / #595 `paths` / `pathsExtra`; top level `groups` = rig-group jobs, `suiteShards` = suite-shard jobs, #594; #595 `sharedPaths` / `noRigPaths` / `pathSets`) · `src/shared/ci-paths.ts` + `ci-closure.ts` + `scripts/ci/selection.mjs` (#595 path selection) · `src/shared/ci-rigs.ts` (reader, validator, job budget, TAP + arm
parsers, `judge`, `judgeShards`) · `src/shared/ci-rigs.test.ts` (the guard) · `scripts/ci/run-job.mjs`
(runs/judges one job) · `scripts/ci/rigs.mjs` (`matrix` / `shards` / `select` / `paths` / `assign` / `summary`) ·
`scripts/ci/run-group.mjs` (one group: the non-`parallel` rigs alone, then the `parallel` ones `rigConcurrency` at a time, #820) · `scripts/ci/rig-copy.mjs` (the private checkout copy of a pooled rig) · `scripts/ci/each-arm.mjs` (one-arm-per-process rigs, arms read from the rig's own source, an arm gets up to 3 fresh-process attempts — all printed, a deterministic red fails 3×,
`--expect-abort` for a must-abort self-test arm) · `scripts/ci/rig-table.mjs` (renders the
classification table) · `.github/actions/setup` (pnpm, Node 22, install, **runner prep**,
`build:bus-abi` — its two ~80 s node-gyp compiles are cached, below —, bundles, and the desktop stack for rigs).

**bus-abi cache (#594).** `.github/actions/setup` restores `build/bus-abi` (`actions/cache@v4`, key = image + arch + `hashFiles(pnpm-lock.yaml, scripts/build-bus-abi.mjs)`); on an exact hit it runs `build:bus-abi` with `BUS_ABI_REUSE=true`, which skips both compiles, copies the cached Electron binding into `node_modules` and STILL runs the 4 construct arms + the require-trap on the reused files (a corrupt cache is red, never reused blindly). A PR's caches are readable by that PR and by master only: the first run of a PR compiles in every job (no master run warms it), its next pushes hit.

**Runner prep the rigs assume** (environment only — no rig is rewritten, nothing mocked):
`node` on `/usr/local/bin:/usr/bin:/bin` (the rigs resolve it on that PATH; the image's own node
there is ABI 137), a git identity, the "live" dirs/files a dev machine has (`~/.claude`,
`~/.local/bin`, `~/.claude.json`: the scratch guards classify them as live only when they exist), unprivileged user
namespaces (`apparmor_restrict_unprivileged_userns=0`: bwrap/unshare rigs), and — for every
rig job — `sway grim bubblewrap neovim xwayland gnome-keyring …`, the `claude` CLI pinned to
2.1.325 (the session-budget family drives it against its LOCAL FAKE API: **no token, no
account**) and the pinned `agent-browser`.

**Adding a rig.** A new `package.json` `test:*` / `canary:*` script, or a new top-level
`scripts/e2e-*.{mjs,sh}` that no such script reaches, makes `src/shared/ci-rigs.test.ts` (in the
suite job) fail until `.github/ci-rigs.json` has an entry: `RUNS_IN_CI` with the command that
proves it, or `LOCAL_ONLY` with the reason seen on a runner. Try it on a runner first (push the
branch with the entry as `RUNS_IN_CI`; a red job tells you the reason). A stale entry also fails.

**Path selection (#595) — what a green pull request means now.** A PR runs `typecheck`, the FULL suite and
**only the rigs its changed files select**; a `workflow_dispatch` (or the `ci-full` label) runs every rig.
- **Pre-push check (#805)**: `node --experimental-strip-types scripts/ci/rigs.mjs paths --check` (`prepushProblems`, `src/shared/ci-paths.ts`; tree = tracked + staged + untracked via `repoTreeWithUntracked`, `ci-closure.ts`) exits 1 with the exact fix when a rig import is missing from its `paths` (`recallProblems`) or is an UNTRACKED file (`paths --write` run before `git add` leaves it out for good). Wired in `.githooks/pre-push` (installed by `pnpm run hooks:install` / `prepare` → `scripts/install-git-hooks.sh`, never overrides a set `core.hooksPath`; skip once with `git push --no-verify`). Regenerate with ALL rigs, files tracked first: `…rigs.mjs paths --write`.
- Data (`.github/ci-rigs.json`): per rig `paths` (repo-root globs: `**` crosses dirs, `*` does not, a leading `!` negates, the LAST matching entry wins; a rig with no `paths` runs always), top-level
  `sharedPaths` (a change there runs EVERYTHING: package.json, lockfile, tsconfig, vite configs, `.github/workflows|actions`, `.github/ci-rigs.json`, `scripts/ci/**`, `src/shared/ci-*.ts`), `noRigPaths`
  (files NO rig covers on purpose — docs, test files, fixtures: the suite gates them, they select no rig) and the GENERATED `pathSets` (`@bundle:app|cli|keeper|acces-mobile`, the import graph of one built bundle,
  referenced by the rigs that read it). A changed file that no rig `paths` (any class), `sharedPaths` or `noRigPaths` claims is **unclaimed ⇒ everything runs**. `LOCAL_ONLY` rigs declare `paths` too: the summary names the ones a change touches (CI does not run them).
- Logic: `src/shared/ci-paths.ts` (`selectRigs(file, changed, full?, ctx?)` — changed-file list in → rigs + reasons out; pure) and `scripts/ci/selection.mjs` (the env: `git diff HEAD^1 HEAD` of the merge commit, `CI_FULL_REASON`,
  `CI_PATH_SELECTION=1` on `pull_request` only). **Forced full**: the `ci-full` label (mutant rigs included) (read from the run's event payload; `on.pull_request.types` includes `labeled`, so adding it after the push re-runs with everything — another label re-runs with the same selection), every non-PR event (`workflow_dispatch` = the full run — #820: every NON-mutant rig, `mutants: true` adds the mutant ones, see § #820 below), an empty/unreadable
  file list, a shared or unclaimed file. **Delta files**: `package.json` and `ci-rigs.json` are shared, but when their edit is readable at base and head and touches only `test:`/`canary:` scripts / rig entries (`command`, `pre`, patterns, `timeoutMin`, `class` — not `group`/`wallSec`/`paths`) it selects exactly those rigs (every rig PR edits both).
- Jobs: each `rigs (group N)` job runs `run-group.mjs N --plan` right after checkout; a group with no selected rig ends green before its install + bundles. `rigs.mjs summary` recomputes the SAME selection, expects only those rigs and prints `## Rig selection` (rigs ran / **skipped by path** with the reason, LOCAL_ONLY rigs touched).
  `fanout gate` (`rigSelection`, detail + checklist) and `fanout deliver` (`rigSelection` / `rigSelectionNote` on a merge) say when the target's PR CI selects rigs by path (marker: `CI_PATH_SELECTION` in the PR workflow).
- What a rig "covers" (`src/shared/ci-closure.ts`, `rigs.mjs paths [--write] [id…]`): the closure of its own command — `pnpm run` hops (commands and `.sh` files), scripts and their relative imports / repo-path mentions (comments and a test file's `src/` mentions excluded; a dir named in text only when ≤ 60 files), and a
  built bundle it reads (`dist-electron/cli.js`, `dist/…`) = that bundle's WHOLE import graph. A `src/` file a script imports or names directly is in, **its own imports are not** (a god module's transitive graph would claim the whole backend) — the full suite covers those deep edges, the release gate runs every rig.
  A script of the closure that WALKS a repo dir (`walk(path.join(root, 'src'))`, readdirSync over `src/main`; a `cpSync` copy is not a walk) puts `<dir>/**` in the rig's paths (`Closure.walked`; recall-checked) — the three single-reader gates; a path built from literal `path.join(REPO, 'scripts', 'fixtures', …)` segments is read like a string path. A changed `package.json` script selects every rig whose closure reaches it through commands AND script files (`Closure.scripts`, `scriptsReachedBy`). `pathsExtra` (hand-owned, appended on regeneration) holds a dependency the walk cannot see. Regenerate after adding/moving a rig script: `node --experimental-strip-types scripts/ci/rigs.mjs paths --write`.
- Recall check (`src/shared/ci-paths.test.ts`): for every rig with `paths`, a walk of its own command must be covered by its declared paths or the shared paths (must-FAIL arms: a fixture rig and a truncated real rig are refused); one changed file inside each rig's closure selects that rig; shared / unclaimed / `ci-full` each select all; docs-only selects none.
- Release: `release.sh` runs none of this — it verifies nothing; a PR's green CI is the gate (see § Release above).

**Groups (D5, measured).** Same content, same classification: one job per rig (140 jobs) 49 / 63 min (queue-bound);
`groups: 4` 71 min (rigs run sequentially, ~65 min of rigs per group); `groups: 12` **28 min** (groups 16–25 min). Local gate of
the same content: 20–50 min. `rigs.mjs assign` re-balances from `wallSec` (longest-first onto the lightest group).

**Shards + groups (#594, measured on run 45652549477, PR #597 tree, 2026-11-25).** Rigs total **14,906 s** measured (the file's `wallSec` was stale: 5 rigs unmeasured, 119 off; now refreshed from that run), the suite 946–1,074 s for 9,439 tests, setup 79 s (suite job) to 86–142 s (rig job: 85 s of it is the two bus-abi compiles). Time of a PR ≈ setup + rig work / groups: groups = 12 → ~27 min unqueued (4 jobs more than needed idle for the suite). With the 20-job budget (`typecheck`, `suite` fixed → 18 left) every job given to the suite is one taken from the rigs, so the suite gets 2 shards (~10 min each, never the longest job) and the rigs 16 groups of ~15.5 min of rigs + ~60 s of setup (bus-abi cached). **16 min is not reachable inside 20 jobs**: 14,906 s / 16 groups = 932 s + 60 s setup + the spread of the slowest of 16 runners (measured ±8 %) ≈ 17.5 min; even 17 groups give ≈ 16.5 min, and the largest single rig (861 s) + setup is already 15.4 min. Only less rig work (path selection, #595) or running rigs two-at-a-time per runner goes under it. A second PR in flight queues behind the first (20 jobs = the whole account).

**Plancher d'un PR (#644).** (1) `OMIT_FANOUT` (`src/shared/ci-paths.ts`): a rig that boots `@bundle:app` and runs nothing of the fanout family itself carries `!src/shared/fanout-*.ts` … in its generated `paths` (so a `fanout-*` change no longer selects `test:bloc-html-chrome` & co; `recallProblems` ignores the family for a rig that negates it; `rigs.mjs paths --write` writes it); cli-only rigs keep it. (2) `test:bloc-html-chrome` (797 s) → 3 rigs by `--arms` (~290 s each), `test:bloc-budget` (606 s) → 2. (3) `prGroups` = `groups` = 17, `wallSec` refreshed from run 45847177995: PR non-mutant groups 451–488 s of rigs (+~50 s job) — `ci-rigs.test.ts` pins PR balance; a full run with mutants is bound by `test:reliquats-memory-mutants` (dropped, #265) 568 s / `…browser-design-proxy-mutants` 500 s / `…browser-tabs-mutants` 458 s.

**Rig calibration cleanup (#265, report `docs/research/rig-calibration-265.md`, data `…/rigs.json`; window 2026-11-24 → 12-09: 5 real catches, all but 2 from the fanout-loop mutants).**
- **Dropped (34 rigs, deleted — entry, `package.json` script, driver when no other rig runs it, `mutant-anchors.json` entry):** the 7 `refuse-real-runtime` shims (+ the shim), `test:render` (aggregate of 5 rigs that run apart; its 13 `*-render-smoke.mjs` stay as scripts), and 26 mutant rigs with 0 catch while their closure was touched ≥ 10×. A deleted mutant rig whose driver also runs a base rig (`e2e-fanout-open.mjs --mutants` …) leaves the driver and its `--mutants` mode in place, runnable by hand. The report's `DROP` of the fanout-loop family was NOT applied (human ruling, #823 rewrites the loop's CI/ladder code): those 20 mutant rigs are kept as `nightly` — `fanout-journal/audit/ladder/contract-intent-mutants` (9) + the loop-feature ones `delivery`, `reprise`, `ci-read`, `ci-missing`, `empty-carrier`, `reread`, `preuve-ci`, `criteria-tests`, `run-end`, `close-prs`, `bus-orders` (11).
- **`nightly: true` (58 rigs, `RigEntry.nightly`, `isOffPrRig` = mutant id OR `nightly`):** off the pull_request path exactly like a mutant rig (`selection.mjs`, `rigs.mjs assign`), part of `mutantParts` so they run in `mutants.yml` (the `17 3` nightly cron, by hand, after a release; no push trigger since #820). A full run (dispatch / `ci-full`) still runs the non-mutant ones (#820: the mutant ones only with `mutants: true` / `ci-full`). 38 were per-PR non-mutant UNKNOWN rigs (≥ 30 s, 0 catch), 20 the kept fanout-loop mutants. A red one opens a `ci-mutants` issue (the title says « mutant rig(s) »).
- **Stay per-PR on purpose (security / data-loss / pause-kill, in the report's UNKNOWN list):** `scripts/e2e-acces-mobile.sh` (token + Tailscale identity), `scripts/e2e-browser-cli.sh` (CDP proxy token / Origin / Host guard, CLI allowlist), `scripts/e2e-browser-profiles.sh` (profile cookies, delete clears storage, agent CDP policy), `scripts/e2e-keeper-lifecycle.mjs` (delete stops session + keeper), `test:pause-reliquats` + `test:pause-containers` (Pause kills), `scripts/e2e-pause-auto.mjs` + `scripts/e2e-pause-gates.mjs` (Pause gates, usage-limit auto Pause + account tokens), `test:composed-night` (memory Pause + trap composed), `test:pinned-node` (hash check of the downloaded runtime).
- After a change of `nightly`/rig walls run `rigs.mjs assign` (balances every non-mutant rig over `prGroups`, then the mutant ones onto the lightest group).

**Rig time budget.** A `RUNS_IN_CI` rig finishes in < 15 min on the runner; slower ones are
`LOCAL_ONLY` ("over the per-PR time budget"). The classification table (rig, class, reason or
wall time, command) is rendered by `node --experimental-strip-types scripts/ci/rig-table.mjs`
and lives in the body of issue #568.

**The LOCAL-ONLY list** (rendered in every run's summary; reasons seen in the runner logs).
Families: the heavy-rig token canaries, rigs that need a packaged AppImage / `gh` auth /
a running Orchestra's generated files, systemd/cgroup specifics of the hosted runner, rigs that are red on
master (mutant anchors no longer match, an OFF-by-default switch, a stubbed `window`), and rigs
over the time budget. The authoritative list is `node scripts/ci/rig-table.mjs --local-only`.

**For the verifier and `fanout deliver`.** The suite shards' step is `continue-on-error` (a verdict step decides),
so `fanout gate` cannot DERIVE the suite check (`suiteJobsOf` refuses such a step — pinned by
`ci-rigs.test.ts`): run it with `--require-check suite`. A PR that edits `.github/` (every new rig does: its `ci-rigs.json` entry) is gated `fullSuite: verifier` by design — the CI that ran is the candidate's own — so "green CI ⇒ rerun nothing" does not apply to it. The `suite` check's table row of a shard prints `failed 5 (tolerated: …  — NOT covered by CI)`: those tests are the verifier's to run. With a green PR CI on exactly the verified head
(`orchestra fanout gate --require-check suite` says `fullSuite: ci`, `ciGreenOnHead`) the verifier does NOT rerun
tsc, the suite or the CI-run rigs: it runs only the LOCAL-ONLY rigs the diff touches and its
own probes. `fanout deliver` needs no change: `ciVerdict` (src/shared/fanout-deliver.ts)
already refuses a head with a failed check (`ci-red`), waits on pending ones, refuses
`no-checks` after the grace and `zero-steps` for a green job that ran no step — so a PR
with this workflow can only merge on a green `typecheck` + every `tests` shard + every rig + `suite`
(`suite` also fails when a needed job was skipped or cancelled, or a shard's result is missing or empty, which `deliver`
reads as neutral; the pinned `suite` check is that job — one check, however many shards).

## Bundled skills (.claude/skills/, version-controlled)
`.gitignore` ignores `.claude/*` but **un-ignores** `.claude/skills/` so these
ship with the repo:
- **ship** — drives `release.sh` (rebase → notes → `release patch --to-master
  --install`). No `verify` evidence step since #854: `verify` runs only for a
  change to what the window displays.
- **orchestra-spawn / -comms / -rename / -status / -workspace-admin / -browser** — the
  agent capability skills (`orchestra-promote` and the other split-era skills are in `RETIRED_SKILLS`, evicted at install; no promote since #440) also installed per-worktree (see
  [hooks-cli-socket.md](hooks-cli-socket.md)).
- **codebase-map** — this index.

### The bundled `verified-fanout` v2 skill (#470, verified-fanout v2 ledger #471)
Not a file of this repo's `.claude/skills/`: the text is `src/shared/verified-fanout-skill.ts` (`VERIFIED_FANOUT_SKILL`, `¤` = backtick), v1's `references/` (4 files) + `scripts/ledger-set` are
`src/shared/verified-fanout-files.ts` (D8: GENERATED byte-identical from the frozen v1 by `scripts/gen-verified-fanout-files.mjs <skills-v1 dir>`, ledger-set 0755; the same generator also embeds, as `VERIFIED_FANOUT_V2_REFERENCES`, the **6 v2-only
situational references** from their ONE source dir `src/shared/verified-fanout-refs/*.md` — `lead-ops-tiers`, `budget-and-gates`, `fleet-bus`, `verifier-and-review`, `closeout-and-gates`, #474, and `acceptance-tests`, #510; re-run it after editing one, the test reds on a stale embedding). `installVerifiedFanoutSkill(skillsDir)`
(`src/main/verified-fanout-install.ts`, called from `installOrchestraHooks` beside the `orchestra-*` skills; text, v1 files and v2 references are in the `HOOKS_VERSION` hash, so an edit reinstalls once; nothing evicted) writes them to
`<worktree>/.claude/skills/verified-fanout/`. **It never overwrites a repo's own `verified-fanout`**: only a SKILL.md with the generated-marker LINE (`<!-- VERIFIED_FANOUT_MARKER … -->`; an empty one counts as ours) is rewritten, else
`skipped-foreign` and nothing is added beside it; a symlinked skill dir is never written through. SKILL.md is written LAST (a failed reference write never leaves a new SKILL.md pointing at refs that did not land, #474). **It never throws** (an fs error → `skipped-error`, logged): it sits BEFORE the `settings.local.json` merge and the
stamp, so a throw would silently drop every hook (probed: dangling symlink / SKILL.md as a dir / a file at the dir). Writes are tmp+rename.
The text is the frozen v1 (tag `verified-fanout-v1-prose`, never modified) where a rule did not move, and **ONE line per rule that a verb or guard now enforces** (#472): the rule + its verb/guard + what to do on its
refusal (`fanout deliver|state|resume`, `handoff`, the role guard incl. `AskUserQuestion` and the check-then-destructive chain, the `scribe-` role) — v1's prose of such a rule and #470's `In code (v2)` paragraphs are gone, prose stays only
for judgement rules (review stance, gate specification, close-out writing, tone, LEAD/OPS split). Size (rendered text): v1 649 lines / 6,358 words / 40,690 B; #470 v2 753 / 7,536 / 48,213 (+18.5 %); #472 v2 689 / 6,943 / 44,795 (+10.1 %, the new verbs'
lines); **#474 (lever S3): the ALWAYS-READ SKILL.md was 322 lines / 3,962 words / 25,978 B (#476: 3,957, no named scribe jobs: a scribe only for steps needing turns between them) (budget < 4,000 words)** — each moved section left a "read when …" pointer, its long form is a reference (words: lead-ops-tiers 1,495, budget-and-gates 1,085,
verifier-and-review 867, closeout-and-gates 746, fleet-bus 470 = 4,663; v1's 4 refs unchanged). Resident in SKILL.md: every enforced one-liner (#472) + the every-turn judgement rules (`SKILL_RESIDENT` = `RULE_PINS` + `JUDGEMENT_PINS`, read from SKILL.md ALONE);
moved sentences are pinned in their reference (`REFERENCE_PINS`). #495/#497: §0b carries the verifier's full-suite rule (per `orchestra fanout gate`) and the implementer's no-full-suite-in-fix-rounds rule — `fullSuiteConflicts` pins that exactly those two bullets name the suite and do not contradict. `src/shared/verified-fanout-skill.test.ts` pins one phrase per enforced rule (`RULE_PINS`) and per judgement rule (`JUDGEMENT_PINS`; must-FAIL: delete any one rule's line) and the budgets (`wordCount` < 4,000 words — must-FAIL arm over budget; 32,000 B). `docs/evidence/470-v1-vs-v2.diff` is the full-context `diff -u`
(regenerate: `scripts/verified-fanout-v1-vs-v2-diff.mjs <v1 SKILL.md>`).
**#510 (acceptance tests, ledger #511 track B):** SKILL.md §1b « Acceptance tests » (≈170 words) POINTS at the verbs — the coordinator registers the ticket with `state set --spec` and Orchestra spawns the `accept-` writer itself (#515: Opus 5.5 in the fleet role table; D4's manual `--model` spawn line is gone — the test `#515: the skill has NO manual writer spawn line` pins that and resolves `accept-` through `resolveSpawnRoleDefaults`), the writer freezes its own ticket to `acceptance/<run>`, `fanout gate --cwd` / `fanout deliver --acceptance` check bytes, `fanout acceptance amend` needs a ledger decision — and the **routing rule** sits in §1 (an upstream gap is fixed by a follow-up ON the upstream, never by changing the dependent's spec interface); the long form is `references/acceptance-tests.md`. Pins: 4 `RULE_PINS` + 1 `JUDGEMENT_PINS` + 3 `REFERENCE_PINS`; the existing `orchestra <verb> --flag` lint covers every acceptance span against `fanout`'s real help (checked at A's tip 523a0781); the always-read text stayed < 4,000 words by trimming prose no pin names (3,997 words). Mutants: `drop/replace the --model`, rename each verb/flag, drop the routing rule or the pointer, pad past the budget — all red.
**#514:** the merge-rule line now says every MINOR is `noted` (no follow-up PR) and the « ONE follow-up branch » bullet names `state set --finding / --follow-up-of / --fixes`; the code that enforces it is `followUpRefusal` (`hooks-cli-socket.md`). SKILL.md 3,999 words; `docs/evidence/470-v1-vs-v2.diff` regenerated. **#552:** the merge-rule line now reads « 0 BLOCKING, 0 MAJOR and no unsettled spec-sentence MINOR »; the specSentence / `kind: process` / `--settle` / `--decide` text is in `references/verifier-and-review.md` (diff + `verified-fanout-files.ts` regenerated).
**#514:** the merge-rule line now says every MINOR is `noted` (no follow-up PR) and the « ONE follow-up branch » bullet names `state set --finding / --follow-up-of / --fixes`; the code that enforces it is `followUpRefusal` (`hooks-cli-socket.md`). SKILL.md 3,999 words; `docs/evidence/470-v1-vs-v2.diff` regenerated.
**#572 (`minorPolicy=demonstrated`):** five `<!--sw minorPolicy=demonstrated-->` blocks — SKILL.md's merge rule (« no unsettled demonstrated finding »), the deliver paragraph (« Only an accepted demonstration refuses a finding »), the follow-up bullet, a one-line « Reviewer brief » in §3b (points at the reference), and `legacy|demonstrated` shares MERGE-ELIGIBLE's dispositions — plus the full section in `references/verifier-and-review.md` carrying the REVIEWER SENTENCE (« for each finding about product behaviour give `input` (the concrete situation), `observed` (what the code does, with a product `file:line`) and `expected` (…), or say plainly that you cannot; never invent an input you did not trace »), how the coordinator records / settles / decides it, and the limit. Present only under that value: the default, `refuse` and `spec` renders (SKILL.md and every reference, also with `verifier=off` / `acceptance=on`) are byte-identical to master, pinned by sha256 in `src/cli/fanout-demonstrated.test.ts`; the demonstrated render stays under the 4,000-word budget (3,999 with `acceptance=on` — no room left: a further addition must move prose to a reference). `verified-fanout-files.ts` regenerated with `scripts/gen-verified-fanout-files.mjs`.
**#564:** the `<!--sw preNominationChecks=on-->` block (one bullet in §0b, `orchestra fanout check` before nominating) is present only when that switch is on — the default render is byte-identical. **#554 (switches, ledger D2):** the installed SKILL.md is RENDERED from the run's frozen switches — `VERIFIED_FANOUT_SKILL_TEMPLATE` carries `<!--sw earlyGate=on-->`/`<!--sw acceptance=on-->`/`<!--sw minorPolicy=refuse|spec-->`/`=legacy` blocks (+ the `earlyGate=off` variant: « a dependent waits for its upstream's MERGE »), `renderVerifiedFanoutSkill(switches)` (`renderSwitchBlocks` in `src/shared/fanout-switch-render.ts`) drops a block whole, `VERIFIED_FANOUT_SKILL` = the default render (#559: acceptance off, minorPolicy legacy = the v0.5.375 text — no § 1b, no routing rule, no acceptance reference, the pre-#514 merge sentence; `acceptance=on,minorPolicy=spec` is byte-identical to v0.5.378's render, pinned by sha256 in `fanout-switches.test.ts`, evidence `scripts/diff-fanout-skill-vs-375.mjs`); the installer renders EVERY bundled `.md` the same way (`references/budget-and-gates.md` carries an `earlyGate` pair); with `acceptance` off `references/acceptance-tests.md` is not installed (an earlier copy is removed — `verifiedFanoutReferenceWanted`). `installOrchestraHooks` (`workspaces.ts`) reads the switches with `switchesForRun(orchestraHome(), resolveWaveRunId(ws))` and stamps `.hooks-version` as `HOOKS_VERSION` (+ `+sw:<non-defaults>` only when a switch is off its default: `switchesStamp` — a run that keeps the v0.5.378 defaults is stamped, it re-renders once), so a default run keeps the plain stamp and a switch flip re-renders once; the digest also hashes the TEMPLATE. A child's skill is rendered at ITS session start (the state is frozen before any child exists); the coordinator's own is re-rendered by the host after `state set --switch`. The off-switch sentences are tested ABSENT on the rendered text (`src/cli/fanout-switches.test.ts`).
**#554 (switches, ledger D2):** the installed SKILL.md is RENDERED from the run's frozen switches — `VERIFIED_FANOUT_SKILL_TEMPLATE` carries `<!--sw earlyGate=on-->`/`<!--sw acceptance=on-->`/`<!--sw minorPolicy=refuse|spec-->`/`=legacy` blocks (+ the `earlyGate=off` variant: « a dependent waits for its upstream's MERGE »), `renderVerifiedFanoutSkill(switches)` (`renderSwitchBlocks` in `src/shared/fanout-switch-render.ts`) drops a block whole, `VERIFIED_FANOUT_SKILL` = the default render (#559: acceptance off, minorPolicy legacy = the v0.5.375 text — no § 1b, no routing rule, no acceptance reference, the pre-#514 merge sentence; `acceptance=on,minorPolicy=spec` is byte-identical to v0.5.378's render, pinned by sha256 in `fanout-switches.test.ts`, evidence `scripts/diff-fanout-skill-vs-375.mjs`); the installer renders EVERY bundled `.md` the same way (`references/budget-and-gates.md` carries an `earlyGate` pair); with `acceptance` off `references/acceptance-tests.md` is not installed (an earlier copy is removed — `verifiedFanoutReferenceWanted`). `installOrchestraHooks` (`workspaces.ts`) reads the switches with `switchesForRun(orchestraHome(), resolveWaveRunId(ws))` and stamps `.hooks-version` as `HOOKS_VERSION` (+ `+sw:<non-defaults>` only when a switch is off its default: `switchesStamp` — a run that keeps the v0.5.378 defaults is stamped, it re-renders once), so a default run keeps the plain stamp and a switch flip re-renders once; the digest also hashes the TEMPLATE. A child's skill is rendered at ITS session start (the state is frozen before any child exists); the coordinator's own is re-rendered by the host after `state set --switch`. The off-switch sentences are tested ABSENT on the rendered text (`src/cli/fanout-switches.test.ts`). **#563 `verifier`**: `<!--sw verifier=on-->` / `<!--sw verifier=off-->` pairs in the SKILL template (description, roles, `verif-` prefix, role-guard line, handoff, full-suite + gate bullets, §3 « No gating seat: the CI and the reviewer », §4 bullets, the deliver paragraph, the refs list; §1b has `acceptance=on verifier=on|off` variants — the directive takes several space-separated terms, all must hold) and in four v2 references (`acceptance-tests`, `budget-and-gates`, `lead-ops-tiers`, `verifier-and-review` head); `verifier=on` is byte-identical to master (sha256 pins in `src/cli/fanout-verifier-switch.test.ts`); the off render has no verifier ROLE in SKILL.md or any v2 reference (the file name `verifier-and-review.md` stays; v1's frozen references are untouched). After editing a reference run `node --experimental-strip-types scripts/gen-verified-fanout-files.mjs`.
**#590 (vague #585, `seatRecords=on`: one text per role):** the coordinator text stays `verified-fanout-skill.ts`; the reviewer's and the implementer's rules MOVED (D4, not rewritten) to `src/shared/fanout-reviewer-skill.ts` / `fanout-implementer-skill.ts` (`renderFanoutReviewerSkill` / `renderFanoutImplementerSkill`, rendered by the run's switches), installed by `installFanoutRoleFiles` (`src/main/verified-fanout-install.ts`, called from `installOrchestraHooks` beside the skill) as `<worktree>/.orchestra/roles/reviewer.md` / `implementer.md` — Orchestra's own dir, so they land even when the repo carries its own `verified-fanout` (list + `fanoutRoleFilesWanted` in `src/shared/fanout-role-files.ts`; off ⇒ none, an earlier install's copies are removed; both templates are in the `HOOKS_VERSION` hash). In the template every moved line sits in a `<!--sw seatRecords=off-->` block (a multi-term directive where it already sat in a `verifier=` / `minorPolicy=` block — blocks do not nest) and the ON-only text (plan / interface / follows / run-decision / `fanout review` / `fanout record` / the deliver paragraph without `--review-verdict`) in `<!--sw seatRecords=on-->`; `references/verifier-and-review.md` loses the reviewer's half under ON (→ reviewer file) and `closeout-and-gates.md` §553 swaps the coordinator's `state set --json/--settle` for the reviewer's record. The coordinator's spawn rule (§2) names the implementer file, §3b the reviewer's; the implementer's code brief (`renderImplementerBrief`, `fanout start`, #587b) carries `FANOUT_IMPLEMENTER_SKILL_PATH` and its `IMPLEMENTER_RULES` is a pointer too (its five rules live in the role file's « Your brief's rules »); the reviewer's brief (`renderReviewerBrief`, #588) carries `FANOUT_REVIEWER_SKILL_PATH` (`briefInputOf` defaults it) and its `REVIEWER_RULES` is now only the pointer to that file (one copy of the rules); no host code builds an implementer brief — the coordinator writes it. Test `src/shared/fanout-role-texts.test.ts`: (1) OFF byte-identical over the 64-point switch matrix, sha256 oracle `src/shared/fixtures/seat-records-off-snapshot.json` taken on master BEFORE the edits (`scripts/gen-seat-records-off-snapshot.mjs`); (2) the LIST `RULES` (marker → C/R/I role, `n`ew / `r`eworded / `o`ff-only flags) classifies every unit of master's text and of the three ON texts — an unclassified, misplaced, stale, reworded-moved or missing rule fails (9 must-fail arms); (3) ON names the new verbs, none of `--review-verdict` / `--no-review-gate` / `--finding-json` / `--settle` / `--finding`. Sizes: `node --experimental-strip-types scripts/measure-role-texts.mjs` (words before → after in the ticket comment). `references/budget-and-gates.md` loses the report-cap bullets, the implementer's self-gate / pre-review / rebase / mutation paragraphs under ON (review F1; `REF_ROLE_MARKERS` in the test).
**#609 (vague #601, ledger #613): the Boucle section of the coordinator skill.** Under `<!--sw seatRecords=on-->`, right after the intro blockquote of `verified-fanout-skill.ts` ("## The Boucle: `orchestra fanout run` leads the vague"): prepare → launch `orchestra fanout run --tickets …` from a no-agent workspace (#612) → read the report (exit 0 merged · 3 parked · 4 paused · 2 refused · 1 could not run; park causes `question`/`situation`/`ci`/`upstream`; `state set <ticket> --unpark`, run again). §§1–4 stay as the hand path for a parked ticket. **No new switch** (reversible default: a 7th key would change `SWITCH_NAMES`, every brief's "Switches of this run" line and the literals the mutant rigs quote): the section's switch IS `seatRecords`, which `fanout run` sets for its own run, so `seatRecords=off`/absent renders are byte-identical to master — pinned by the #590 sha256 oracle (`fixtures/seat-records-off-snapshot.json`) and again, with must-FAIL arms, by `src/shared/fanout-loop-skill.test.ts` (the section's closing blank line sits INSIDE the block; a blank line outside it shifts the off render by one byte). The text names only verbs/flags of `orchestra fanout loop-help` (`LOOP_USAGE`, `src/cli/fanout-loop-help.ts`: its own help like `seat-help`, so `help fanout` stays byte-identical); the loop profile (`seatRecords=on verifier=off minorPolicy=demonstrated`) renders 3,943 words < 4,000 (the #474 budget is pinned on the off render; the all-features-ON render was already 4,021 before this section). fanout-loop-skill-mutants.mjs (deleted, #265) (`test:fanout-loop-skill-mutants` (dropped, #265), RUNS_IN_CI): 18 mutants on a scratch copy of `src/`. DELIVERY ORDER: this section names verbs that exist only once #603/#604/#605/#612 are merged — it must not ship before them (stack D after A, B, C). Open until they merge: `PARK_CAUSES` is mirrored in the test (import it from `fanout-state.ts`), and `orchestra workspace spawn --no-agent …` is held to its frozen spelling in the test, not to a help text.
**#476:** SKILL.md (was 3,985 words) names the four `scribe-` jobs the coordinator must delegate (ledger writes, `state set` relays, CI polling, close-out sweep greps) + the handoff lever; the severity scale moved to `references/verifier-and-review.md`. The measurement that picked the lever: `scripts/vf2-trial/cache-split.mjs` (per-role/workspace/model token split of the trial transcripts; OPS 35% of cache-read).
- **Precedence (D3, MEASURED on Claude Code 2.1.325 only).** `scripts/skill-precedence/measure-skill-precedence.mjs` (a MANUAL rig, not in `pnpm test`: re-run it after a CLI update; the real CLI against the
  local fake API, scratch HOME + config dir, positive controls personal-only / project-only, then both; 3 runs, same verdict, `docs/evidence/470-skill-precedence.jsonl`; the `claude` on PATH): with a personal
  `<config dir>/skills/verified-fanout` AND the worktree's `.claude/skills/verified-fanout`, the **personal one is listed and loaded; the worktree one is not**. So v2 applies on a machine with NO personal
  copy (the benchmark VPS) and, on that CLI, does not shadow a personal v1.
- **VPS install.** Install an Orchestra AppImage release that contains this change (a release is the owner's call, ledger D5); any worktree install (a spawn) writes the skill. No personal
  `verified-fanout` there ⇒ nothing shadows it. To make v2 load on a machine that has a personal copy, move the personal copy aside (never done by the app).
- Tests: `src/shared/verified-fanout-skill.test.ts` — every `orchestra <verb> [sub] [--flag]` span of the text must exist in `COMMANDS` (flags scoped to the sub-verb's usage; must-FAIL: fake verb, the deleted
  `orchestra link`, fake sub-verb, sibling/near-miss flag), the "Roles are typed" claims vs `roleSpec()` (`roleClaimDrift`, 4 must-FAIL), `RULE_PINS` + `JUDGEMENT_PINS` (one pin per enforced / judgement rule, must-FAIL per rule) + the size budget, the diff artifact rebuilds BOTH sides (v2 == the module, v1 == sha256 of the
  frozen file), each shipped v1 file's sha256 == the frozen v1's `SHA256SUMS` (must-FAIL: one byte, a dropped/stray file), the v2 references == their source dir byte-for-byte (`v2Drift`: stale embedding / missing / stray / v1-name collision / mode), every `references/x.md` pointer of SKILL.md and of the references reaches a shipped file and every new reference has a "read when/before" trigger (`pointerProblems`, 5 must-FAIL), the CLI-verb lint and the role-guard claims also run over the references, the `workspaces.ts` wiring pin (import / call / both hashed / not in `RETIRED_SKILLS`, each with a
  must-FAIL), `installVerifiedFanoutSkill` on scratch dirs (fresh, marked-old rewrite + exec bit restored, a repo's own unmarked / marker-quoting skill untouched, symlinks, the 3 error shapes, an empty SKILL.md, a throwing reporter); `src/shared/verified-fanout-skill-guard.test.ts` (the guard-SCRIPT claims of "Roles are typed" — 56 allow/deny probes through master's real `role-guard.sh` via `HOOK_ROLE_GUARD_CMD`, must-FAIL: chain rule / all Bash rules removed, always-allow script), and the REAL `installOrchestraHooks` through
  `scripts/e2e-verified-fanout-skill-install.mjs` (lands + files, rewritten on a spawn after an upgrade, `orchestra-*` untouched, a same-version install is a no-op, a repo's own skill kept, and the 3 fs-error shapes still leave `settings.local.json` + the stamp written — the unfixed installer fails all 3).

## Storage / .gitignore
Build outputs (`dist/`, `dist-electron/`, `release/`, `.vite/`), `node_modules/`,
`*.log`, and user `.claude/*` (except `skills/`) and `.planning/` are ignored.
`pnpm-lock.yaml` is the dependency source of truth.

## Packaged-run proof for #431 (prep, #442)
- `scripts/build-pre-update-fixture.mjs --out <dir under $TMPDIR>` — synthetic pre-update `ORCHESTRA_HOME` (run-less plain tree, LEAD→OPS→workers fleet, a delivery-OFF vague with unread mail, `default`-run short-recipient rows), written by MASTER's own `Store` + `bus.ts` (`git archive <base>` of `src/`, refuses a base carrying ADR 0012); `MANIFEST.json` = the shape the "before" arm must see.
- `scripts/pre-update-fixture-census.mjs` — readonly census of which workspace has a run (`ownRun` / `inRun`), shared by the builder and the rig.
- `scripts/e2e-packaged-run-proof.sh --exe <AppImage|binary> --arm before|after|fleet` — packaged app on that fixture inside `e2e-contained-rig.sh`'s second headless sway; `before` on master MUST show run-less workspaces, `after`'s mail clause is filled by the final #442 run. Evidence: `docs/evidence/431/`.

## Glossary check (ADR 0020)

`src/shared/glossary.ts` (`GLOSSARY`) is the source; `GLOSSARY.md` is generated from it. `scripts/check-glossary.mjs` runs in `check:repo` and fails on a stale page, a term whose `code` anchor (`<file>#<top-level declaration>`) is gone, or an identifier / file name of `src/` (tests out) holding a term's `banned` word (whole words after a camelCase split). Names older than the rule sit in `scripts/glossary-debt.json`; a renamed one must leave the list, `--write` drops it and never adds one. The texts of `src/` (strings, templates, JSX) are scanned for a term's `offScreen` words: the app shows exactly its `french`. Comments are not scanned. What is left in the list is stored on disk, crosses the CLI / app / daemon seam (`conge`, `lot`, `bilan`, `vagueDelays`, `slackEcoutes`, …) or belongs to « coordinator »: each needs its own migration. Tests: `src/shared/glossary.test.ts`.
