# The host's start, split from the window's — and the lock that decides the role (#455, spec #448, ADR 0013)

**No behaviour change: the app is still the only host.** The fleet host's start (bus, hooks socket, every `start*` of a mechanism the fleet needs) no longer lives in `createMainWindow`: it is `startHostServices()` in `src/main/host-services.ts`, which the **app role** calls after its window exists and the **windowless role** (`ORCHESTRA_ROLE=hostd`) calls with no window. ONE lock record decides **host / client / exit**. The daemon itself (socket handover, attach transport, systemd unit) is #456 and after; this ticket is B0, the prefactor.

## Files
| File | Role |
|---|---|
| `src/shared/host-role.ts` | PURE. `HostLockRecord` `{pid, startTicks, bootId}` (never a bare pid: a reused pid would make an app the client of nothing, #139 finding 4 / #138); `decideHostRole({lockRecord, probe, ownIdentity}) → 'host' \| 'client' \| 'exit'`; `lockState` (`free` / `torn` / `other-boot` / `dead` / `pid-reused` / `self` / `live`); `parseLockRecord` (strict — anything short of a complete record is `torn`), `processKindFromEnv` (`ORCHESTRA_ROLE=hostd` → `hostd`, else `app`). Unit: `host-role.test.ts` (every state × both process kinds) |
| `src/main/host-lock.ts` | Electron-free file locks over `<ORCHESTRA_HOME>/host.lock` and `client.lock`. `acquireHostRole(kind, deps)` = read → `decideHostRole` → take only when `host`; stale files are renamed aside (and put back if what was moved is not what was judged stale) and the record published with `link()` (exclusive: two takers cannot both win). `acquireClientLock()` (frozen v1 `() => boolean`) = the app-side lock; refusal signals the holder `SIGUSR2` (**focus**) — the holder's identity is proven by its record, a reused pid is never signalled. Unit + real-process rig: `host-lock.test.ts` |
| `src/main/host-services.ts` | `startHostServices()` — the ONE host start list (moved verbatim from `createMainWindow`: bus open + boot sweeps, hooks server, Slack / phone hosts, memory guard, Admission, every watcher, wake, liveness, Relance, Vague, Pause trap, hibernation…). Also `loadHostState` (store, account inheritance, Orchestra root), `hostPreBoot` (CLI + GUI-launch shims, keeper runtime — before any session), `hostBootSweeps`, `startRepoSync`, `hostPostBoot` (seal secrets, `reconcileKeepersAtStartup`, loop scan, CLI shim) and `stopHostServices` (every host stop). Imports no `BrowserWindow` / `ipcMain` / `dialog` |
| `src/main/index.ts` | the FRONTEND: `registerFrontend()` (panel, profiles, voice, every `ipcMain` registrar — called ONCE at module scope, only for the `app` role), `createMainWindow` (window + renderer recovery + `await startHostServices()`), `bootWindowless()` (the same list, no window), `shutdownFrontend()`, `checkDependencies` (the only `dialog.*` besides `dialog:pickDir`) |

## The role decision (c1 of the run)
`decideHostRole`: free / torn / stale (other boot, dead pid, **same pid with another start time**) ⇒ **host**; our own record ⇒ host; a live holder ⇒ **client** for the app, **exit** for the windowless role (one host at a time). Order matters: a record from another boot is judged before its pid is probed (a pid of another boot says nothing here); an alive pid whose start time is unreadable (non-Linux) counts as LIVE, never as stale.

At start (`index.ts`, before `ready`, never in CLI mode): the **app** takes the CLIENT lock, then the host lock; if a live host that is not this window holds it, the app exits — it has no transport to attach yet (#457). The **windowless** role skips the client lock and exits when a live host holds the lock, touching neither socket nor store.

## The client lock replaces Electron's `requestSingleInstanceLock` (Linux)
Electron's lock is a second lock: once a daemon holds it, it would fence the CLIENT app. So on Linux the app's single-instance guard is `client.lock` (decision 2 of #448: one app window/client at a time for now): a second launch exits (`app.exit(0)` before `ready`, so the lifecycle wiring never runs) and the first window is focused through `SIGUSR2` (`setClientFocusHandler(focusMainWindow)`, installed BEFORE the record is published so a racing second launch can never hit the signal's default action). Off Linux the Electron lock + `second-instance` stay (the daemon is Linux-only). The **host role never reads the client lock** (`host-lock.test.ts` drives real node processes: second app exits and focuses the first; a windowless host takes over from a SIGKILLed app; a new app is a client of it).

## Module-top-level side effects the windowless role must not run
`initBrowserProfiles`, `initVoice`, `initBrowserPanels` and the `register*Ipc` calls are in `registerFrontend()`, gated on `ROLE === 'app'`. The headless ozone switch (`--ozone-platform=headless`) is appended BEFORE `ready` for the daemon role (#404 F-B1: without it Chromium SIGSEGVs with no display) and the ozone relaunch is skipped for it. `ORCHESTRA_ROLE` is in `PROCESS_LOCAL_ENV_VARS` (`src/shared/child-env.ts`) so a child Orchestra (a dev build in a Run tab) never boots as a daemon. `selectLinuxPasswordStore` still runs for both roles (the daemon needs the same keyring).

## The test that keeps the split (`src/main/host-split.test.ts`)
A frozen table of the 55 `start*` / `init*` / `register*` / `install*` calls of the pre-split `index.ts` (cross-checked against git when reachable) → `host` | `frontend` | `both-guarded`; asserts each lives only where its class says, and that a call in NEITHER table fails — a later `start*` cannot silently stay in the window path. Also pins: the whenReady host steps run in `hostPreBoot` / `hostPostBoot`, `checkDependencies` is app-only, `grep dialog\.` in `src/main` names only `index.ts`.

## Not done here (later tickets)
Socket handover and the unlink-after-probe (#456), attach/forward/reconnect (#457), no-client contract (#458), migration + keeper version (#459), the systemd unit (#460). The wiring tests that used to pin `index.ts` text now read `index.ts + host-services.ts`.

## The daemon (#456, parent #448)
`ORCHESTRA_ROLE=hostd` runs the host with no window: one process of the packaged binary, the CLI finds it at the fixed hooks socket. **One host at a time**; the Settings value `fleetHost` (`'app'` default | `'daemon'`) says which. The attach client (#457) and the systemd unit (#460) are later tickets: an app that meets a live daemon steps aside.

| File | Role |
|---|---|
| `src/main/hostd.ts` | `decideRoleAtStart(envRole, lockVerdict)` (reads `fleetHost` sync before the store loads, then the pure `decideStartRole`, logs `hostd:` / `start-role:`), `hostdGate()` (fleetHost `app` ⇒ exit 78 before the lock is touched), `runHostd()` (frozen entry; `bootWindowless` calls it) = `hostdPreflight` (live-listener precheck on the socket → SIGTERM/SIGINT ⇒ `setAppQuitting` (keepers DETACH) + `app.quit()` → `loadHostState` → `startHostServices` → wait for the socket to bind (`hostdSocketBound`, else release + exit 3) → sweeps → repo sync. Not node-enterable: host-services imports Electron, so a rig drives it through the packaged app `HOSTD_EXIT`: 0 another host holds the lock (a unit must not restart-loop), 78 fleetHost `app`, 3 socket held by a live listener |
| `src/shared/fleet-host.ts` (+ `fleet-host-file.ts`) | `FleetHost`, `normalizeFleetHost` (only the exact `daemon` selects it), pure `decideStartRole({envRole, fleetHost, hostVerdict})` → `host \| hostd \| client \| exit`; `readFleetHostFromFile` = the sync read of store.json (`store.readFleetHostSync`) |
| `src/shared/socket-probe.ts` | `probeSocket` (`live` / `dead` = ECONNREFUSED·ENOENT only / `unknown`), `prepareSocketForBind`: a socket file is unlinked ONLY after the probe says dead; live/unknown throws `SocketInUseError`, file untouched |
| `src/main/hooks-server.ts` | binds through `prepareSocketForBind`; a failed bind sets `server = null` so `stopHooksServer` never unlinks the live host's socket/pointer; `hostSocketPath()` = fixed per-home path (a keeper's frozen `ORCHESTRA_SOCK` stays valid) |
| `src/main/index.ts` | the hostd branch of the lock block calls `hostdGate()` first; the platform reports `hasAttachedUi: true` for the daemon (the events spool would freeze with no window); the app role logs its `decideRoleAtStart` |
| `src/main/store.ts`, `api-handlers.ts`, `preload/index.ts`, `shared/ipc.ts` | `fleetHost` field, `getFleetHost`/`setFleetHost`, channels `settings:fleetHost` / `settings:setFleetHost`. Decides the NEXT start; not a frozen `run_flags` switch |

Sidecars (Slack, phone, update strip) are in `startHostServices`, so the daemon — the host — runs them once; #844 moves them behind its own pair.

**Rig** `pnpm run test:hostd` (`scripts/hostd-rig/run.mjs`, mutants `mutants.mjs`): packaged app in a contained headless sway, scratch home, REAL keepers + `claude` against the fake API (zero tokens). Arms: `wake` (member woken by the daemon, no app; latency), `keeper` (same pid+start across daemon stop → next daemon), `secondhost` (second daemon + app exit; socket inode, pointer, lock unchanged), `liveprobe` (live squatter never unlinked, stale file is), `fleethost` (default `app`: exit 78, nobody woken). Must-FAIL arms: `mf-keeper-respawn`, `mf-secondhost-unguarded`, `mf-liveprobe-unguarded` (build-level mutants, PATTERN-GONE = void), `mf-fleethost-ignored`. Unit: `socket-probe.test.ts` (4), `fleet-host.test.ts` (5), `hostd-rig.test.ts` (6, 7).
## Host role — who migrates the bus, and which keeper protocol is served (#459, parent #448, ADR 0013)

Only the process that holds the host lock migrates the bus schema. The CLI never does. Contract c5 of the run; the host-lock side (`decideHostRole`, `startHostServices`) is ticket #455 and lives in `src/shared/host-role.ts` / `src/main/host-services.ts` once merged.

## The bus: one migrator
| Piece | Where | Rule |
|---|---|---|
| `openBus` = `open` + `migrate` | `src/main/bus.ts` | called only by `initBus` (the lock holder's boot: `startHostServices`, `src/main/host-services.ts`) and by rigs |
| `openBusNoMigrate(file?, opts?)` | `src/main/bus.ts:623` | the CLI's open. Reads `user_version` through a READONLY handle first, so a refusal touches nothing: a NEWER file → the `migrate` refusal (« schema vN is newer than this build supports »), an OLDER / empty file → « start Orchestra (only the running app migrates the bus) », an ABSENT file → « no database … start Orchestra » and no file is created |
| the CLI call | `src/cli/index.ts:726` (`openBusForVerb`) | `bus.openBusNoMigrate` — the only CLI path to the bus |
| grep gate | `scripts/check-bus-single-migrator.mjs` (`--list`, `--self-test`) | lists the non-test callers of `openBus` / `migrate(` / `initBus` under `src/` (renderer excluded); anything outside `ALLOWED` is DIRTY; positive control (the boot's own calls must be seen) + injected-caller negative control |

Tests: `src/main/bus-single-migrator.test.ts` (built CLI against a newer / older / absent bus, `user_version` + `sqlite_master` hash before/after; the gate; must-FAIL arms: a migrating open DOES change both reads, an injected caller turns the gate DIRTY). A CLI test that wants a bus on a fresh home seeds it with `bus.openBus` first (the app boot's role), e.g. `send-unknown-run.test.ts`.

## The keeper: a protocol integer in `hello`
- `KEEPER_PROTOCOL` (= 1), `KEEPER_SERVED_PROTOCOLS` (`[0, 1]`) and the pure `decideHelloProtocol(field)` (`src/shared/keeper-protocol.ts:28`). `hello` is a CLIENT → keeper frame: the client puts `protocol` in it (`keeper-client.ts`, both senders); the keeper judges it (`src/keeper/index.ts:719`).
- no field (an older client) → served as protocol 0, logged ONCE per keeper process (`loggedLegacyHello`) — kept for one release so keepers/clients running across the upgrade are not cut; a served integer → served; anything else → `err` frame naming BOTH versions (the client's and the ones this keeper serves) + the socket closed, no `helloAck`.
- Test: `src/main/keeper-hello-protocol.test.ts` — the real keeper daemon over its socket, plus the real `keeper-client.killKeeper` proving the client sends the field.


---

## The fanout loop under the daemon (#845, spec #448, ADR 0013)

One host runs at a time: the app, or the windowless daemon (`fleetHost`, #456). This doc is the map of what the daemon serves; each B ticket adds its section. Verify every `file:line` against live source.

`orchestra fanout run` is a detached command owned by a no-agent workspace (#612, `src/main/noagent-runner.ts`, `detached: true`): it outlives any host, but every decision it takes is a host op on the hooks socket (`/fanoutAcceptance` ops `live` / `order` / `end` / `review` / `start` / `release`, the vouched verbs `fanout record|choice|open-point|nominate|status`, `/identity`). With NO host those calls fail closed (`unreachable`, `[…-caller] the host could not vouch…`). With the daemon as host they are served the same as by the app, because **none of the host pieces below needs a window** (pinned by `src/main/fanout-hostd-wiring.test.ts` W1–W4: no `electron` import, no `mainWindow` / `BrowserWindow`, no `platform.hasAttachedUi|canBroadcast|isFocused` in them):

| Host piece | Where | Daemon note |
|---|---|---|
| `/noagent/start { id }` (start or confirm the command; mints + registers its session key BEFORE the process exists) | `hooks-server.ts` route → `noagent.ts` `dispatchNoAgentStart` → `noagent-runner.ts` `start` | idempotent: a live command (pid + `/proc` start ticks) is `reused`, never re-keyed |
| the no-agent restart (#640): `orchestra restart <id>` / toolbar / row | `restart-workspace.ts` → `restartNoAgent` (`shared/noagent.ts`) → the same route | a command that died is started again (new pid) |
| the vouch: `/identity` | `session-identity-host.ts` + `<ORCHESTRA_HOME>/session-keys.json` (hashes, 0600) | **the keys persist**: a cold daemon vouches the command it did not start |
| the loop's host ops (`live`, `order`, `end`, `release`, `review`, `start`, `last-answer`, `transcripts`) | `fanout-acceptance-wiring.ts` `productionDeps` → `shared/fanout-acceptance-host.ts` | `order` = the member's PROMPT through the Réveil's delivery + the Admission gate (`deliverOrderNow`, #747) |
| the Reprise's host release of a no-agent coordinator's members (#710) + the resume turn (#756) | `pause-reprise.ts` `sweepReprise` ← `pause-trap.ts` sweep; `pause-trap-host.ts` `resumeTurn` | one turn per member whose turn the Pause interrupted, never twice; recorded in the loop's journal (`pause-record`, `resume-turn`) |
| **the dead-loop reaper** (#788) | `fanout-acceptance-wiring.ts` `startFanoutLoopReaper()` (idempotent), started in the host's bus boot block (`index.ts`, after the bus opens) | a loop whose beat is older than 10 min, not paused / ended, is ended at host start then every 10 min: members archived, run closed, journal `end` (`loop-dead`, step `reaper`) |

**Not in this path, owned elsewhere:** `events-spool.ts` `drain()` returns early when `platform.hasAttachedUi()` is false — with no window the hook events (status dot, `idleMs` readings) are not applied; the loop's idle readings lean on them (`fanout-acceptance-wiring.ts` `idleMs`). That gate is #458 (B3, « the `hasAttachedUi()` spool gate is removed »). The CLI's « is Orchestra running » refusals (`src/cli/index.ts`) and « the CLI starts the daemon when none answers » are #460 / #461.

### The rig `pnpm run test:fanout-hostd` (`scripts/e2e-fanout-hostd.mjs`)

Node-hosted WINDOWLESS host (`scripts/fanout-hostd-host.mjs`: real hooks-server + store + bus + reaper + Pause trap, `hasAttachedUi` false, its own process the rig SIGKILLs and starts COLD) — the same host services the packaged binary runs under `ORCHESTRA_ROLE=hostd`, minus Electron. Real: the built CLI, git worktrees, the detached command (`scripts/fanout-hostd-loop.mjs` runs the loop's host calls with the identity the host gave it), the Pause trap + Reprise. Fake: the agents (the SDK delivery seam records each turn; HOSTD_FORGE_MIDTURN makes the Pause find members mid-turn). One arm per acceptance criterion, each with its must-FAIL (same step, no host):

| Arm | Criterion | must-FAIL |
|---|---|---|
| `c1_pass_with_host` | the REAL `orchestra fanout run` (live ports, `gh` stubbed) is vouched and takes pass 1; order → member's prompt; vouched `fanout choice` accepted; journal advances | host killed: real loop `refusing to run`, op `unreachable`, nothing delivered, record refused, journal still |
| `c2_start_restart` | `/noagent/start`, `orchestra restart`, idempotent, vouched | no host: restart fails, nothing started |
| `c3_pause_reprise` | Pause → Bilan per member → Reprise → ONE resume turn each, once | host down at the resume: 0 turns until a (cold) host runs |
| `c4_reaper` | killed loop (beat 11 min) ended at host start; a beating loop is not | no host: stays unended |
| `c5_cold_restart` | SIGKILL + cold start: same command reused + vouched, loop op + member verb succeed | `session-keys.json` lost: both refused |
| `c6_existing_rigs` | PARTIAL: `test:fanout-run` (in-memory dummy: never opens the host socket) + the no-agent / resume-turn node suites stay green — a regression guard, not host-dependent | — |

**NOT covered (needs #456's binary + #847's harness):** the same arms against the packaged app with `ORCHESTRA_ROLE=hostd`, and the packaged no-agent rig (`scripts/e2e-no-agent-workspace.sh`, drives a window by CDP) with the daemon as host.

### Criteria tests (#845) — one executable test per acceptance criterion

All in `scripts/e2e-fanout-hostd.mjs` (`pnpm run test:fanout-hostd`, 56 checks, green) unless noted:

1. `scripts/e2e-fanout-hostd.mjs::c1_pass_with_host` — an order reaches the member as its prompt, its vouched record is accepted, the journal advances; the same pass with no host fails.
2. `scripts/e2e-fanout-hostd.mjs::c2_start_restart` — `/noagent/start` and `orchestra restart` start the loop's command with no app; no host ⇒ nothing starts.
3. `scripts/e2e-fanout-hostd.mjs::c3_pause_reprise` — a host Pause + its Reprise: each interrupted member gets ONE resume turn; no host ⇒ none until a host runs.
4. `scripts/e2e-fanout-hostd.mjs::c4_reaper` — a killed loop is ended by the host's reaper; a beating loop is not; with no host it stays unended.
5. `scripts/e2e-fanout-hostd.mjs::c5_cold_restart` — SIGKILL + cold start: the same command is reused and vouched, the loop's next call and a member's vouched verb succeed; session keys lost ⇒ refused.
6. `scripts/e2e-fanout-hostd.mjs::c6_existing_rigs` — PARTIAL: `test:fanout-run` (in-memory dummy fleet, host-independent) and the no-agent / resume-turn suites stay green; the real loop on a host is c1. NOT covered: the packaged-app no-agent rig with the daemon binary (needs #456 + #847).
Plus `src/main/fanout-hostd-wiring.test.ts` W1–W4 (no window in the loop's host side; reaper idempotent).

---

# #460 — the systemd unit, the CLI that starts it, the ADR 0008 fallback removed

Spec #448; tickets #456 (the `hostd` role + lock, `runHostd`), #459 (lock holder migrates), **#460 (this doc: unit + `ensureHostd` + ADR 0008 fallback removed)**, #846 (relaunch → `restartHostdUnit`).
Verify every `file:line` against live source; anchors below are by symbol.

## The unit — `src/main/hostd-unit.ts` (pure node, no electron import)
- `renderHostdUnit(opts)` — deterministic text. The lines that matter:
  - `KillMode=process` + `SendSIGKILL=no`: a stop / restart signals ONLY the main process. Keepers, tool commands, Docker relays and Reliquats of a top-level / plain agent live in THIS unit's cgroup (only a member WITH a coordinator runs in its own `systemd-run --user --scope`, `shared/memory-scope.ts`), so the default `control-group` would kill every session. Only the rig's must-FAIL arm passes `killMode: 'control-group'`.
  - `ExecStart="<bin>" … "--ozone-platform=headless"` (without it Electron SIGSEGVs with no display, #404) + `Environment=ORCHESTRA_ROLE=hostd` + `Environment=ELECTRON_OZONE_PLATFORM_HINT=headless` (`HOSTD_OZONE_ENV`; `src/main/index.ts` relaunches the daemon out of the unit unless the hint is already `headless` — #460 review f1; the foreground env sets it too) + `UnsetEnvironment=DISPLAY WAYLAND_DISPLAY WAYLAND_SOCKET SWAYSOCK` (the user manager imports the compositor's variables after a desktop login; a stale one makes Chromium dial a dead socket).
  - `Restart=on-failure` `RestartSec=5` `StartLimitBurst=5/300 s`: a crash restarts, a clean exit (a second host that found the lock held, `systemctl stop`) does not. Logs: the journal (`journalctl --user -u orchestra-hostd`); the foreground-spawned host logs to `<home>/hostd.log`.
  - `[Install] WantedBy=default.target`; `installHostdUnit` also runs `loginctl enable-linger` (linger ON by default; `--no-linger` opts out; a failure is a warning, not an error).
- `installHostdUnit` / `uninstallHostdUnit` / `startHostdUnit` / `stopHostdUnit` / `restartHostdUnit` (`systemctl --user`; `restartHostdUnit` is the one #846's relaunch calls — keepers keep pid + start time) / `hostdUnitInstalled` (`ours` = our marker line is the first line; a foreign file is never overwritten or removed).
- `ORCHESTRA_HOSTD_UNIT_NAME` renames the unit ONLY to `orchestra-hostd-test-<8 hex>.service` (a rig); anything else throws. `hostdUnitHome` reads the `ORCHESTRA_HOME` the unit pins: a CLI of another instance (dev build) never starts this unit.
- `resolveHostdCommand`: `ORCHESTRA_HOSTD_BIN`(+`_ARGS` JSON) > `$APPIMAGE` > the electron exec > the agent shim's `exec "<AppImage>" cli`. `wireHostdUnitRestart(setter)` hands `restartHostdUnit` to app-update-host's `setHostdUnitRestart` — the daemon boot (#456 `runHostd`) calls it (#846 open point; neither is on this branch).
- Env: the host captures the login-shell env at START (`src/main/login-env.ts` `applyLoginEnv` = what `main/index.ts` ran inline: drop `npm_*`, merge `$SHELL -ilc env`; shell-env reads the PASSWD shell, not `$SHELL`). The unit pins `HOME` / `SHELL`; the snapshot is per daemon lifetime — `orchestra hostd restart` refreshes it.

## The CLI starts it — `src/cli/ensure-hostd.ts`
`request()` (`cli/index.ts`) retries ONCE after `ensureHostd()` when the socket is unreachable (`ECONNREFUSED` / `ENOENT` / no pointer). `ensureHostd`: a host answers → nothing; an Orchestra process alive on this home (Chromium's `<userData>/SingletonLock` → live pid: an app booting / relaunching, a daemon starting) → WAITED for, never joined; else OUR unit installed + a user manager → `systemctl --user start`; else a detached foreground host (`<bin> --ozone-platform=headless`, `ORCHESTRA_ROLE=hostd`, no display). `fleetHost` is not read by the decision (it only shows in `orchestra hostd status`). `ORCHESTRA_NO_AUTOSTART=1` disables it (rigs). A started host that never answers (`ORCHESTRA_HOSTD_WAIT_MS`, 60 s) throws a message naming the journal / log.
`orchestra hostd install|uninstall|start|stop|restart|status|print-unit|run` — `src/cli/hostd-cmd.ts`; `run` = the foreground mode (a container's command, no systemd).

## ADR 0008 fallback removed
Gone: `refuseIfStaleRun`, the `.orchestra/bus-run-stale` marker (written by nobody, read by nobody), the env fallback. `resolveHostIdentity` (shared/session-identity.ts) now THROWS `HostCannotVouchError` for a keyed session whose host does not answer / cannot vouch; the CLI `fail()`s before any bus opens (the vouched fanout verbs keep their own `refusing to …` lines). A keyless caller (a human's shell) reads its env. Session keys persist (`session-keys.json`, hashes), so a cold daemon vouches. Grep gate `scripts/check-no-bus-run-stale.mjs` (test `src/cli/no-bus-run-stale.test.ts`; a test that asserts absence opts in with `// gate: asserts-absence`).

## Boot with nobody logged in
The keyring is locked until the first login: Slack (« jetons Slack manquants ») and accounts whose env needs `${VAR}` / a stored key stay down. Accepted, and SHOWN: `orchestra bus-status` prints a `down:` block (`shared/host-down.ts`, host side `main/host-down.ts` ← `/busStatus` in `hooks-server.ts`; the cause « keyring locked since boot » comes from `secrets.ts keyringSelectionReason()`).

## Rigs
`pnpm run test:hostd-unit` — `scripts/hostd-unit/hostd-unit.rig.test.ts`: REAL `systemctl --user`, unique unit names + a stale-unit sweep. Criteria 1 (KillMode, with the `control-group` must-FAIL arm), 2, 3, 4, 6, 7. The host the unit runs is `scripts/hostd-unit/host-standin.mjs` (the real `applyLoginEnv` + the real session-key registry, kept honest by its header) for the unit-text arms; the `REAL Electron daemon` arms run the built bundle (`vite build` + `node_modules/electron`, `HOSTD_TEST_NO_ELECTRON=1` skips them explicitly) under the product's unit and under `hostd run`: unit active after 10 s with `MainPID` = the `host.lock` holder, restart replaces the host pid, stop ends it, 0 pages over CDP, `hostd run` blocks (must-FAIL: drop the hint → red). `/proc/<pid>/environ` of an Electron process is overwritten by Chromium — read the env from `systemctl show`. `ORCHESTRA_HOSTD_BIN` points the rig at the packaged app. #846 point: `runHostd` calls `wireHostdUnitRestartFrom(appUpdateHost)` once the socket is bound — `restartHostdUnit` becomes the daemon-role relaunch (a no-op `false` on a build without #846's `setHostdUnitRestart`). LOCAL_ONLY in `.github/ci-rigs.json` (no user manager on a hosted runner). Criterion 5: `src/cli/host-down.test.ts`; criterion 8: `src/cli/no-bus-run-stale.test.ts`; unit text + decisions: `src/main/hostd-unit.test.ts`.
