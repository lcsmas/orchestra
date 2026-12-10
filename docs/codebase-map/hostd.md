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

## The switch (#461) — which host runs: `fleetHost`
- `src/shared/fleet-host.ts` — `FleetHost = 'app' | 'daemon'`, `normalizeFleetHost` (absent / malformed ⇒ the default).
- `src/shared/fleet-host-default.ts` — `DEFAULT_FLEET_HOST`, **one code line in its own file**: the flip is one commit touching only this file (criterion 4, pinned by `host-switch-evidence.test.ts`). Revert that commit = back to the app as default.
- `src/main/store.ts` — `fleetHost?` field, `getFleetHost()` / `setFleetHost()`. An explicit value in `store.json` always wins over the default.

## The go / no-go (evidence before the flip)
- `src/shared/host-switch-evidence.ts` — pure `judgeHostSwitch(records)`: GO needs (1) the 4 composed rigs (`canary:pause`, `test:relance`, `test:vague`, `test:composed-night`) green under BOTH `HOST_ROLE=app` and `hostd` (#847), (2) one real wave ON the daemon (`host: daemon`) with run id, who chose it, wall time, réveil count, `orchestra bus-status` before + after, (3) one rollback started FROM the daemon (`hostBefore`) after which the app is host and every keeper keeps (workspace, pid, start time). Missing = PENDING, red / mismatch = NO-GO. `readKeeperIdentities` reads keepers from `/proc` (`parseKeeperArgv` + `parseProcIdentity`).
- `scripts/host-switch-evidence.mjs` — `keepers | rig | wave | rollback | judge` over `docs/evidence/461-host-switch.jsonl` (`EVIDENCE=` overrides). `judge` exits 0 GO · 1 NO-GO · 2 PENDING.
- `scripts/hostd-rollback-drill.sh` — the rollback, run once by the human (stops the live unit). Never run by an agent.
- Order: rigs → real small wave (chosen by Lucas; the LEAD never changes host mid-wave, the swap is between waves) → rollback tried once → `judge` GO → flip commit stays; otherwise drop it.
- Tests: `src/shared/host-switch-evidence.test.ts` (one per criterion, through the CLI; criterion 3 on real keeper-shaped `/proc` processes).
