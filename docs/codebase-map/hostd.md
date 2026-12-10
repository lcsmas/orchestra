# hostd — the daemon host role (epic #448)

> This file starts with the part #847 (B11) owns: the composed rigs under the daemon role. The daemon itself (`src/main/hostd.ts`, `runHostd`, `fleetHost`, the lock, the fixed socket — #456) adds its own sections here.

## Composed rigs under `HOST_ROLE=app|hostd` (#847)

The four composed rigs take the host role from the env and print ONE result line per run:

`HOST-ROLE rig=<id> role=app|hostd client=n/a|none|attached verdict=PASS|FAIL|VOID why=…` (`scripts/lib/host-role.mjs` `formatRoleLine`; `HOST_ROLE_RECORD=<file>` also appends it).

- **The one reader:** `scripts/lib/host-role.mjs` — `roleFromEnv` (`HOST_ROLE`, `HOST_CLIENT`), `enterHostdInProcess` (this process BECOMES the daemon of the scratch home: `ORCHESTRA_ROLE=hostd`, then `runHostd()` of `src/main/hostd.ts`, after `seedFleetHost` wrote `fleetHost: 'daemon'` to the store BEFORE `store.load()`), `startHostdChild` (packaged binary as a child daemon), `witness` / `daemonVerdict` (same pid + `/proc` start ticks AND the pointer-file socket answers). `missingRoleRuns` = the completeness rule (app, hostd/none, hostd/attached each need a PASS line).
- **A role the tree cannot start is VOID (exit 3), never PASS:** no `src/main/hostd.ts` (#456 not on the tree), `HOST_CLIENT=attached` for the headless rigs (needs the attach protocol, #457), `canary:pause` without a window (`HOST_CLIENT=none`: its prompts go through the window, #458).
- **Where each rig takes the role:**

| Rig | Entry | hostd = | Daemon witness | Must-FAIL arm |
|---|---|---|---|---|
| `test:composed-night` | `scripts/e2e-composed-night.mjs` | the rig process is the daemon (hand wiring re-seats what it measures) | per arm (`daemon_still_the_host_at_the_end_of_the_arm`) | `HOST_ROLE_STOP_AT_MS=<ms>`: SIGTERM at +ms ⇒ `process.on('exit')` prints `FAIL … no verdict` + the FAIL line, exit 1 |
| `test:vague` | `scripts/session-budget/vague-endormie.mjs` → `-runner.mjs` | the runner is the daemon; the daemon's own production sweep is stopped and the rig's shortened one re-seated | judge clause `daemon` | `--only vague-daemon-stopped` (also in `--proof` under hostd): stop at +20 s, arm must read RED |
| `test:relance` | `scripts/session-budget/relance.mjs` → `-runner.mjs` | the runner is the daemon (its start list starts the Relance; control arm = `ORCHESTRA_RELANCE=0`) | judge clause `daemon` | `--only relance-daemon-stopped`: stop at +25 s |
| `canary:pause` | `scripts/pause-canary/run.mjs` → `drive.mjs` / `lib.mjs launchApp` | the packaged binary as a child daemon first, then the window = its client | `daemon_still_the_host_mid_work` / `_at_cycle_end` checks | `--inject daemon-stop` (cycle 1, SIGKILL) |

- **Where each rig runs** (`.github/ci-rigs.json`): `test:composed-night` RUNS_IN_CI (per PR, ~1 min); `test:relance` RUNS_IN_CI nightly; `test:vague` LOCAL_ONLY (over the per-PR budget); `canary:pause` LOCAL_ONLY (26 min, 10 real workers, heavy-rig token); `test:host-role` RUNS_IN_CI (the plumbing, 5 s); `test:host-role-rigs` LOCAL_ONLY (the criteria drive of the real rigs, by hand before the switch #461).
- **Stand-in entry (tests only):** `HOST_ROLE_ENTRY=scripts/host-role/standin-hostd.ts` replaces `src/main/hostd.ts` (hooks socket only, exits 0 on SIGTERM); its lines are recorded as `rig=<id>+standin` and never count toward `missingRoleRuns`.
- **Tests:** `pnpm run test:host-role` (`scripts/host-role/host-role.test.mjs`), `pnpm run test:host-role-rigs` (`scripts/host-role/criteria.test.mjs`).
