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


## Sidecars in the host (#844)

Three opt-in sidecars used to die with the app window (`shutdownSubsystems`). None needs a window, so they follow the **host role**, whichever process holds it
(the app while `fleetHost` is `app`, the `hostd` role under `fleetHost: daemon`):

| Sidecar | Module (start / stop) | Gate | What runs |
|---|---|---|---|
| Bot slack (#813, ADR 0015) | `slack-host.ts` `startSlackBotHost` / `stopSlackBotHost` | `slackBot.enabled` + both tokens USABLE | the Slack process (Socket Mode), fd-3 RPC, tap on `onBroadcast('agent:event')` |
| Accès mobile (#334, ADR 0006) | `acces-mobile-host.ts` `startAccesMobileHost` / `stopAccesMobileHost` | `accesMobile.enabled` + `allowedLogin` | the phone server process, 0600 socket, fd-3 RPC |
| « Mise à jour disponible » | `claude-code-update-host.ts` `startClaudeCodeUpdate` / `stopClaudeCodeUpdate` | none (always on) | the monitor: network 6 h, installed version 30 s |

- **ONE start, ONE stop**: `src/main/host-sidecars.ts` `startHostSidecars()` / `stopHostSidecars()` — 
  `startHostServices` / `stopHostServices` (`host-services.ts`) call the pair; the role shown in `bus-status` is set once by `index.ts` (`setHostSidecarsRole`, captured from `ROLE` BEFORE `stripProcessLocalEnv` deletes `ORCHESTRA_ROLE` — never re-read from the env, #844 review F1); there is no other start site, pinned by `host-sidecars.test.ts`. A stop → start cycle in
  one process restarts the enabled ones (`quitting` is cleared; the update monitor is rebuilt).
- **Off ⇒ nothing**: Slack's `reconcile` and the phone's `applyAccesMobile` stop the child when the setting is off; no process, no connection.
- **Locked keyring (#460)**: Slack's start reads the DECRYPTED tokens (`getSlackTokens`), not « stored » — `slackTokenVerdict` (`shared/host-sidecars.ts`). Stored-but-undecryptable
  ⇒ no process, reason **« jetons Slack manquants »**, and a recheck every 60 s (`KEYRING_RECHECK_MS`) until the first login unlocks the keyring.
- **`orchestra bus-status`** prints a `sidecars (hosted by the app|daemon):` block (`/busStatus` → `sidecars`, `hostSidecarsView()`, `formatSidecarsLines`): slack / phone / claude update.
- **The update strip with no UI**: the monitor ticks and keeps its state (the push goes nowhere); an attaching client PULLS `claudeCodeUpdateState()`. « Mettre à jour » is the host method
  `runClaudeCodeUpdate()` (the IPC handler and #457's forwarded `claudeCodeUpdate:run` share it). There is deliberately no phone / CLI route for it (`claude-code-update-wiring.test.ts`: updating is the human's gesture).
- **Settings dialogs** (`slackBot`, `accesMobile`, …) are host methods of #457's forwarded table; Slack and the phone count as attached clients for #458.

**Rig `pnpm run test:sidecars-hostd`** (`scripts/sidecars-hostd-rig/run.mjs`, criterion 6): the PACKAGED app as `ORCHESTRA_ROLE=hostd` + `fleetHost: daemon`, no app, no window, in the contained sway, real slack-bot / acces-mobile processes + `claude` against a fake Slack and a fake API. Arms `slack` (a demande starts a workspace, answered in the thread) · `phone` (`/api/workspaces` + `/api/send` as the human) · `update` (`bus-status` reads « available ») · `off` (settings off ⇒ no process, nothing connects) · `stopstart` (daemon stopped ⇒ the SAME slack + phone steps FAIL, started ⇒ they answer) · `locked` (undecryptable tokens ⇒ « jetons Slack manquants »). Tokens are seeded as plaintext (`enc:false`) or garbage (`enc:true`); no real gnome-keyring lock is simulated. `test:slack-bot` / `test:acces-mobile` stay CDP-driven on the app host.

Tests: `src/main/host-sidecars.test.ts`, `src/slack-bot/host-sidecars-slack.test.ts`, `src/acces-mobile/host-sidecars-phone.test.ts`, `src/cli/bus-status-sidecars.test.ts`
(each « criterion N » test names the ticket's acceptance line). The `hostd` boot itself is #456's rig.
