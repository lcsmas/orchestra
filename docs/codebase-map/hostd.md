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


## No-client contract (#458)
> **#458**: what the host does when no client is attached. #456 (daemon role / lock) and #457 (client transport) add their own sections.

## Who is a « client »
`src/main/host-clients.ts` — `connectedClientKinds()` → `Array<'desktop'|'phone'|'slack'>` (frozen, c4).
- `desktop` = the platform can push to a window (`platform.canBroadcast()`; on the daemon: the hostd client of #457).
- `phone` = an Accès mobile stream is open (`mobileFeedState().listeners > 0`, wired in `index.ts`).
- `slack` = the Slack process reports `connected` AND an owner is paired (`slackBotView()`).
`parkedRequests()` is the ONE reader of « parked »: empty while any client is connected, else the live parked answerables (`sdkParkedByWorkspace`) + the requests that outlived the host. `orchestra bus-status` prints it as the `clients:` line (`shared/host-clients-status.ts`, `hooks-server.ts` `/busStatus`).

## Answerable with no desktop
- **Permission request** (`canUseTool`, `agent-sdk.ts` `makeCanUseTool`): parks in the session, never auto-denied. Phone: `POST /api/permission` → `/mobile/permission` → `sdkAnswerPermission` (buttons « Autoriser / Refuser », `acces-mobile/conversation.ts` `renderPermission`). Slack (fil lié only): the bridge posts it, the owner's `oui` / `non` answers (`slack-question.ts`, `parseSlackPermission`). Desktop: the dialog's `sdkPermissionReply`. First answer wins (all three end in `sdkPermissionReply`).
- **AskUserQuestion**: phone `/mobile/answer`, Slack thread (unchanged), desktop card.

## Parked across a daemon restart
The in-memory `pending` map dies with the host; the keeper + CLI live on. MEASURED (docs/spikes/keeper-findings.md S4 + rig arm `restart`): attaching to the keeper redelivers the CLI's parked `can_use_tool` through the SAME `canUseTool`.
- `noteParked` / `noteSettled` (called from `makeCanUseTool`) keep `<ORCHESTRA_HOME>/parked-requests.json` (`{wsId: [requestId]}`).
- `noteClientsChanged()` is called at every client's connect edge (window `did-finish-load`, phone stream open, Slack health change); a kind going absent → attached runs `reraiseParkedRequests` → `sdkAttachIfDetached(ws)` for each record with no live session. A record whose keeper is gone is dropped (nothing waits on it).

## Host code never touches the daemon's display
`openOnClient(req)` is the ONE funnel for `openExternal` / `openPath` / `showItemInFolder` / `openAccountLoginUrl`: local in the single-process app; on the daemon (`ORCHESTRA_ROLE=hostd`) pushed as `host:open` to the attached desktop or refused with `NO_CLIENT_MESSAGE` (« … open Orchestra, then run this again »). Callers: `agent-sdk.ts` MCP OAuth URL, `login-url.ts`, `self-tune.ts`, `logger.ts` `revealLogs`, `api-handlers.ts` (`openUrlExternally`, task transcript). `requireDesktopClient()` gates `accounts login` (`accounts-admin.ts`) and the agent browser (`browser-cdp-host.ts` → `code: 'no-client'`).
Gate: `scripts/check-host-ui-calls.mjs` classifies every `platform.*` UI member and `dialog.*` / `shell.*` / `clipboard.*` of `src/main` (broadcast / notify / open / frontend); `--self-test` is its positive + negative control; run by `host-clients.test.ts`.

## The spool
`hasAttachedUi` is deleted (`platform/index.ts`, `electron.ts`). `events-spool.ts` `drain` has no UI gate: a member's spool drains and `.cursor` is persisted with no window (rig `scripts/no-client-spool-probe.mjs`; `--old-gate` = the #139 must-FAIL arm).

## Rigs
- `pnpm run test:no-client` (`scripts/session-budget/no-client.mjs`): real keeper + real `claude` against the fake API; arms `no-client` (phone / Slack / late desktop answer, « parked » only with none) and `restart` (host SIGKILLed with a request parked, a client attaches, the answer reaches the turn). `test:no-client-mutants` = `--proof` (mutants `nc-*` in `session-budget/mutants.mjs`, each reds exactly its clause).
- `src/main/host-clients.test.ts`: the criteria tests of the suite (one per criterion).
- Not yet wired (belongs to #457's client): the desktop client executing a pushed `host:open` — `openLocal` of `host-clients.ts` is what it must call.
