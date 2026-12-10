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
- `desktop` = the platform can push to a window (`platform.canBroadcast()` in the app; on the daemon `bindDaemonLink` (`host-clients.ts`, called by `startHostdAttachServer`) reads the #457 attach link: `server.clientCount() > 0`).
- `phone` = an Accès mobile stream is open (`mobileFeedState().listeners > 0`, wired in `index.ts`).
- `slack` = the Slack process reports `connected` AND an owner is paired (`slackBotView()`).
`parkedRequests()` is the ONE reader of « parked »: empty while ANY client (desktop, phone, Slack) is connected — a request in a workspace Slack alone cannot reach (no fil lié) is listed apart by `slackUnreachable()` (`bus-status`: « Slack cannot reach: … »), never hidden — else the live parked answerables (`sdkParkedByWorkspace`) + the requests that outlived the host. `orchestra bus-status` prints it as the `clients:` line (`shared/host-clients-status.ts`, `hooks-server.ts` `/busStatus`).

## Answerable with no desktop
- **Permission request** (`canUseTool`, `agent-sdk.ts` `makeCanUseTool`): parks in the session, never auto-denied. Phone: `POST /api/permission` → `/mobile/permission` → `sdkAnswerPermission` (buttons « Autoriser / Refuser », `acces-mobile/conversation.ts` `renderPermission`). Slack (fil lié only): the bridge posts it, the owner's `oui` / `non` answers (`slack-question.ts`, `parseSlackPermission`). Desktop: the dialog's `sdkPermissionReply`. First answer wins (all three end in `sdkPermissionReply`).
- **AskUserQuestion**: phone `/mobile/answer`, Slack thread (unchanged), desktop card.

## Parked across a daemon restart
The in-memory `pending` map dies with the host; the keeper + CLI live on. MEASURED (docs/spikes/keeper-findings.md S4 + rig arm `restart`): attaching to the keeper redelivers the CLI's parked `can_use_tool` through the SAME `canUseTool`.
- `noteParked` / `noteSettled` (called from `makeCanUseTool`) keep `<ORCHESTRA_HOME>/parked-requests.json` (`{wsId: [requestId]}`).
- `noteClientsChanged()` is called at every client's connect edge (window `did-finish-load`, phone stream open, Slack health change, and — on the daemon — #457's attach / detach edge through `bindDaemonLink`'s `onAttach` / `onDetach`); a kind going absent → attached runs `reraiseParkedRequests` → `sdkAttachIfDetached(ws)` for each record with no live session. A record whose keeper is gone is dropped (nothing waits on it).

## Host code never touches the daemon's display
`openOnClient(req)` is the ONE funnel for `openExternal` / `openPath` / `showItemInFolder` / `openAccountLoginUrl`: local in the single-process app; on the daemon (`processKindFromEnv` = `hostd`) pushed as `host:open` (`toWireOpen` → #457's `HostOpenRequest` `url|path|reveal|login`) to the attached desktop or refused with `NO_CLIENT_MESSAGE` (« … open Orchestra, then run this again »). Callers: `agent-sdk.ts` MCP OAuth URL, `login-url.ts`, `self-tune.ts`, `logger.ts` `revealLogs`, `api-handlers.ts` (`openUrlExternally`, task transcript). `requireDesktopClient()` gates `accounts login` (`accounts-admin.ts`) (the agent browser's refusal is #843's: the daemon forwards to the attached app, none → « open Orchestra », `hostd-reverse-call.ts`).
Gate: `scripts/check-host-ui-calls.mjs` classifies every `platform.*` UI member and `dialog.*` / `shell.*` / `clipboard.*` of `src/main` (broadcast / notify / open / frontend); `--self-test` is its positive + negative control; run by `host-clients.test.ts`.

## The spool
`hasAttachedUi` is deleted (`platform/index.ts`, `electron.ts`). `events-spool.ts` `drain` has no UI gate: a member's spool drains and `.cursor` is persisted with no window (rig `scripts/no-client-spool-probe.mjs`; `--old-gate` = the #139 must-FAIL arm).

## Rigs
- `pnpm run test:no-client` (`scripts/session-budget/no-client.mjs`): real keeper + real `claude` against the fake API; arms `no-client` (phone / Slack / late desktop answer, « parked » only with none) and `restart` (host SIGKILLed with a request parked, a client attaches, the answer reaches the turn). `test:no-client-mutants` = `--proof` (mutants `nc-*` in `session-budget/mutants.mjs`, each reds exactly its clause).
- `src/main/host-clients.test.ts`: the criteria tests of the suite (one per criterion).
- The attached app executes a pushed `host:open` in `index.ts` (`runHostOpen`, deps bound to `openLocal` of `host-clients.ts`; `reveal` added to `HostOpenDeps`). Criteria test `criterion 3 (daemon link)` drives a real attach server + client.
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


## No-client contract (#458)
> **#458**: what the host does when no client is attached. #456 (daemon role / lock) and #457 (client transport) add their own sections.

## Who is a « client »
`src/main/host-clients.ts` — `connectedClientKinds()` → `Array<'desktop'|'phone'|'slack'>` (frozen, c4).
- `desktop` = the platform can push to a window (`platform.canBroadcast()` in the app; on the daemon `bindDaemonLink` (`host-clients.ts`, called by `startHostdAttachServer`) reads the #457 attach link: `server.clientCount() > 0`).
- `phone` = an Accès mobile stream is open (`mobileFeedState().listeners > 0`, wired in `index.ts`).
- `slack` = the Slack process reports `connected` AND an owner is paired (`slackBotView()`).
`parkedRequests()` is the ONE reader of « parked »: empty while ANY client (desktop, phone, Slack) is connected — a request in a workspace Slack alone cannot reach (no fil lié) is listed apart by `slackUnreachable()` (`bus-status`: « Slack cannot reach: … »), never hidden — else the live parked answerables (`sdkParkedByWorkspace`) + the requests that outlived the host. `orchestra bus-status` prints it as the `clients:` line (`shared/host-clients-status.ts`, `hooks-server.ts` `/busStatus`).

## Answerable with no desktop
- **Permission request** (`canUseTool`, `agent-sdk.ts` `makeCanUseTool`): parks in the session, never auto-denied. Phone: `POST /api/permission` → `/mobile/permission` → `sdkAnswerPermission` (buttons « Autoriser / Refuser », `acces-mobile/conversation.ts` `renderPermission`). Slack (fil lié only): the bridge posts it, the owner's `oui` / `non` answers (`slack-question.ts`, `parseSlackPermission`). Desktop: the dialog's `sdkPermissionReply`. First answer wins (all three end in `sdkPermissionReply`).
- **AskUserQuestion**: phone `/mobile/answer`, Slack thread (unchanged), desktop card.

## Parked across a daemon restart
The in-memory `pending` map dies with the host; the keeper + CLI live on. MEASURED (docs/spikes/keeper-findings.md S4 + rig arm `restart`): attaching to the keeper redelivers the CLI's parked `can_use_tool` through the SAME `canUseTool`.
- `noteParked` / `noteSettled` (called from `makeCanUseTool`) keep `<ORCHESTRA_HOME>/parked-requests.json` (`{wsId: [requestId]}`).
- `noteClientsChanged()` is called at every client's connect edge (window `did-finish-load`, phone stream open, Slack health change, and — on the daemon — #457's attach / detach edge through `bindDaemonLink`'s `onAttach` / `onDetach`); a kind going absent → attached runs `reraiseParkedRequests` → `sdkAttachIfDetached(ws)` for each record with no live session. A record whose keeper is gone is dropped (nothing waits on it).

## Host code never touches the daemon's display
`openOnClient(req)` is the ONE funnel for `openExternal` / `openPath` / `showItemInFolder` / `openAccountLoginUrl`: local in the single-process app; on the daemon (`processKindFromEnv` = `hostd`) pushed as `host:open` (`toWireOpen` → #457's `HostOpenRequest` `url|path|reveal|login`) to the attached desktop or refused with `NO_CLIENT_MESSAGE` (« … open Orchestra, then run this again »). Callers: `agent-sdk.ts` MCP OAuth URL, `login-url.ts`, `self-tune.ts`, `logger.ts` `revealLogs`, `api-handlers.ts` (`openUrlExternally`, task transcript). `requireDesktopClient()` gates `accounts login` (`accounts-admin.ts`) and the agent browser (`browser-cdp-host.ts` → `code: 'no-client'`).
Gate: `scripts/check-host-ui-calls.mjs` classifies every `platform.*` UI member and `dialog.*` / `shell.*` / `clipboard.*` of `src/main` (broadcast / notify / open / frontend); `--self-test` is its positive + negative control; run by `host-clients.test.ts`.

## The spool
`hasAttachedUi` is deleted (`platform/index.ts`, `electron.ts`). `events-spool.ts` `drain` has no UI gate: a member's spool drains and `.cursor` is persisted with no window (rig `scripts/no-client-spool-probe.mjs`; `--old-gate` = the #139 must-FAIL arm).

## Rigs
- `pnpm run test:no-client` (`scripts/session-budget/no-client.mjs`): real keeper + real `claude` against the fake API; arms `no-client` (phone / Slack / late desktop answer, « parked » only with none) and `restart` (host SIGKILLed with a request parked, a client attaches, the answer reaches the turn). `test:no-client-mutants` = `--proof` (mutants `nc-*` in `session-budget/mutants.mjs`, each reds exactly its clause).
- `src/main/host-clients.test.ts`: the criteria tests of the suite (one per criterion).
- The attached app executes a pushed `host:open` in `index.ts` (`runHostOpen`, deps bound to `openLocal` of `host-clients.ts`; `reveal` added to `HostOpenDeps`). Criteria test `criterion 3 (daemon link)` drives a real attach server + client.

## The app attached to the daemon (#457, B2a)

An app started while the daemon (`ORCHESTRA_ROLE=hostd`, #456) runs is its **only client** on one NDJSON Unix socket `<ORCHESTRA_HOME>/hostd-attach.sock` (0600).
Verify `file:line` against live source — anchors drift.

### Wire (`src/shared/hostd-protocol.ts`, pure)
- app → daemon first line `hello {protocol, pid, appVersion, hostPid}`; daemon → `helloAck` or `refused {reason: client-attached|protocol|not-hello, message, holderPid}`.
- `req {id, m, args}` → `res {id, ok, result|error}`; `push {ch, args}` = every `platform.broadcast` of the host, same channel names as ever.
- `HOSTD_LINE_MAX` = 96 MiB per line (a 32 MB PDF is ~43 MB of base64; the hooks routes cap at 1 MiB — `hook-body-cap.ts`). `createLineReader` never buffers an over-cap line: it is refused BY ID (`reqIdOfPrefix`) and the link stays up.
- #846 handshake (bound, `src/main/hostd-handshake-wiring.ts`): the app sends `helloLine({build, protocol})` FIRST on every (re)connect (+ its `pid` and the attach token) and forwards NOTHING unless `checkHelloReply` says ok (`HostdLinkError` `refused`, `decision.message` in the error box); the daemon's attach server answers its first line with `answerHello` (+ its `hostPid`, which feeds `restarted`); a daemon with no handshake reads as protocol 0 and is refused. `daemonBuildSink` (`bindDaemonBuild`) gets the daemon build on attach and `null` on disconnect — #846's `app-update-host` binds `setDaemonBuild` to it. The pure policy `src/shared/hostd-handshake.ts` is #846's file (copied byte-for-byte so the two merge clean).

- #843 reverse calls (bound, `src/main/hostd-reverse-wiring.ts`; the module `hostd-reverse-call.ts` is #843's file, copied byte-for-byte so the two merge clean): the daemon's attach server takes `reverseServerSeams()` — the attached socket's writer becomes `attachClientLink`, every client frame that is not a `req` goes to `deliver` (a `{rp}` reply is consumed), the socket close calls `detach` — and the app's client takes `onUnknownFrame: reverseClientSeam()`, which answers a `{rq,method,payload}` frame through `answerHostRequest` with the handlers #843's browser-cdp-host registers via `bindHostRequestHandlers` (none bound = an error reply naming the method). `browser*` stay in `FRONTEND_ONLY_API_METHODS`. The lock: a hello from the SAME pid replaces its own stale socket (a reconnecting app is never refused), another pid is refused.

- Security (#843 point): the socket is created under umask 077 + chmod 0600, and every hello must carry the daemon's token (`hostd-attach.token`, 0600, fresh random per daemon start, written by `hostd-host.ts`); a missing/wrong token is `refused: auth` before anything is served (also checked on an injected #846 hello). A refused socket can run no request. `hostd.parked` (`PARKED_METHOD`): the app pulls what is parked after each `did-finish-load` (the attach-time replay lands before a window listens).

### Split (`src/shared/host-api-split.ts`)
`HOST_API_METHODS` (forwarded) / `FRONTEND_ONLY_API_METHODS` (ptyWrite/ptyResize, 17 `browser*`, voice, bloc guard, dialogs, openExternal, revealLogs, getAppVersion, openSelfTuneReport, terminal starts) + push lists. `HOST_REGISTRAR_CHANNELS` = the 20 members whose channel is owned by a registrar (bus-pane, pause-ui-host, memory-banner, vague-endormie, app-update, claude-code-update, watchers, `bus:setSwitches`, `bus:resolveHumanGate`). Pinned by `host-api-split.test.ts` (a new `OrchestraAPI` member in neither list fails).

### Daemon side
- `index.ts`: `hostdIpc = captureIpcHandle(ipcMain)` at module top (daemon role only) → every registration (METHOD_IPC_CHANNELS loop, registrars, inline bus handlers) lands in a map; `registerHostChannels()` (the METHOD_IPC_CHANNELS loop + host registrars + the two inline bus writes; the app role calls it from `registerFrontend`) runs under the capture; `bootWindowless` calls `startHostdAttachServer(handlers)` once the hooks socket is bound.
- `hostd-server.ts` (`createAttachServer`): one client, second attach refused with the holder's pid; probes before unlinking a socket (a live listener is never stolen); `parked()` re-raised right behind the ack (`hostd-host.ts parkedPushes` = `sdkLiveAnswerables` as `agent:event`; the renderer fold de-dupes by requestId).
- `hostd-methods.ts`: `buildHostMethods`, `missingHostMethods` (warned at start).

### App side (client)
- `index.ts`: the #455 lock decision `client` (a live host that is not this window) sets `attachAsClient` instead of exiting — the CLIENT lock (`client.lock`, one app at a time, a second launch exits and focuses the first) is #455's; `attachHostdClient` in `whenReady`; refused / unreachable → error box, release the client lock, exit. The app's `store` is read-only from the role decision (`store.setReadOnly`, `save` / `upsertWorkspace` / `setBrowserProfiles` refuse): an attached app never loads store.json, so a save would rewrite the daemon's fleet from the empty DEFAULT (browser profiles created while attached are refused for the same reason). `createClientWindow`: `installForwarders` replaces each host channel's handler with `client.call(member, args)`, the terminals (Run script / nvim / account login) run IN THE APP from `src/main/hostd-terminals.ts` (`createClientTerminals`, cwd / run script / account read from the daemon through `listWorkspaces` / `getRepoScripts` / `listAccounts`; a no-agent workspace's Run is refused — the host vouches that command), pushes re-sent on the same channel, `hostd:link` (`onHostLink`, `HostLinkBanner`) carries attached / reconnecting / refused; a reattach reloads the window. The client's quit closes the link + `shutdownFrontend()` only — never `stopHostServices()`.
- `hostd-client.ts`: backoff reconnect (250 ms → 2 s), `call` fails fast while down, `restarted` = daemon pid changed.

### Not here
Focus / notifications (#842), the browser through the host (#843), parked-request persistence across a daemon restart (#458), PTY streams.

### Tests
`src/main/hostd-transport.test.ts` (real registrars + api-handlers + store/bus + real socket, with must-FAIL arms), `hostd-wiring.test.ts`, `src/shared/host-api-split.test.ts`.

### Criteria tests (#457)
1. src/shared/host-api-split.test.ts::#457 C1 — every OrchestraAPI member is in HOST_API_METHODS or FRONTEND_ONLY_API_METHODS (+ must-FAIL arm: a new member in neither list)
2. src/main/hostd-transport.test.ts::#457 C2 — the ~20 host channels answer through the transport; bus pane + Pause banner read REAL state (+ must-FAIL: no bus → « not open »)
3. src/main/hostd-transport.test.ts::#457 C3 — sidebar + live status of a member during a réveil reach the attached app (+ must-FAIL: no push subscription)
4. src/main/hostd-transport.test.ts::#457 C4 — streamed events, permission/AskUserQuestion reply, interrupt, rewind, 30 MB PDF send (+ must-FAIL: over-cap line refused by id)
5. src/main/hostd-transport.test.ts::#457 C5 — daemon restart: same client reattaches, parked request re-raised (+ must-FAIL: no reconnect); pre-review test: `hostd.parked` pull after window load
6. src/main/hostd-transport.test.ts::#457 C6 — second app refused, first keeps working (+ must-FAIL arm); token/0600 test for the socket
7. each claim above carries its must-FAIL arm in the same file.

NOT verified: no packaged-app / headless-sway drive (the app role's `createClientWindow`, `did-finish-load` replay and window reload are pinned by hostd-wiring.test.ts source checks only); the terminals' PTYs were driven with fakes only (no real node-pty / `claude /login`), the account login skips the inheritance sync + `pauseAutoOnLogin` (host-side), a legacy workspace with no port gets no `ORCHESTRA_PORT`; #846 / #843 / #458 modules are bound through seams (not on any branch yet).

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

## The switch (#461) — which host runs: `fleetHost`
- `src/shared/fleet-host.ts` — `FleetHost = 'app' | 'daemon'`, `normalizeFleetHost` (absent / malformed ⇒ the default).
- `src/shared/fleet-host-default.ts` — `DEFAULT_FLEET_HOST`, **one code line in its own file**: the flip is one commit touching only this file (criterion 4, pinned by `host-switch-evidence.test.ts`). Revert that commit = back to the app as default.
- Readers: `store.getFleetHost()` / `readFleetHostSync()` (#456) → `normalizeFleetHost` → `DEFAULT_FLEET_HOST`; an explicit value in `store.json` always wins over the default. `orchestra hostd status` reads it through the same `readFleetHostFromFile` (test 4b).
- **Evidence on record** (`docs/evidence/461-host-switch.jsonl`, recorded by the implementer on tree `637fdfb0`+): `test:composed-night`, `test:vague`, `test:relance` × `app|hostd` = 6 green `HOST-ROLE` lines. STILL missing, by hand: `canary:pause` × 2 (`HOST_ROLE=app|hostd`, packaged app + headless sway, heavy-rig token — not run from a memory-capped seat; record each with `host-switch-evidence.mjs rig canary:pause <role> ok "<HOST-ROLE line>"`), the real wave (`host-switch-evidence.mjs wave …`), the rollback (`scripts/hostd-rollback-drill.sh`, stops the live unit) → judge PENDING until `node scripts/host-switch-evidence.mjs judge` exits 0; only then re-apply the one-line flip in its own commit.
- **The flip is NOT on this head** (default `'app'`; the flip commit is reverted until the evidence exists). Test 4 FAILS if `DEFAULT_FLEET_HOST` is `'daemon'` while `host-switch-evidence.mjs judge` on `docs/evidence/461-host-switch.jsonl` is not GO: after the human records the evidence, re-apply the one line (`git revert` of the revert) in its own commit.

## The go / no-go (evidence before the flip)
- `src/shared/host-switch-evidence.ts` — pure `judgeHostSwitch(records)`: GO needs (1) the 4 composed rigs (`canary:pause`, `test:relance`, `test:vague`, `test:composed-night`) green under BOTH `HOST_ROLE=app` and `hostd` (#847), (2) one real wave ON the daemon (`host: daemon`) with run id, who chose it, wall time, réveil count, `orchestra bus-status` before + after, (3) one rollback started FROM the daemon (`hostBefore`) after which the app is host and every keeper keeps (workspace, pid, start time). Missing = PENDING, red / mismatch = NO-GO. `readKeeperIdentities` reads keepers from `/proc` (`parseKeeperArgv` + `parseProcIdentity`).
- `scripts/host-switch-evidence.mjs` — `keepers | rig | wave | rollback | judge` over `docs/evidence/461-host-switch.jsonl` (`EVIDENCE=` overrides). `judge` exits 0 GO · 1 NO-GO · 2 PENDING.
- `scripts/hostd-rollback-drill.sh` — the rollback, run once by the human (stops the live unit). Never run by an agent.
- Order: rigs → real small wave (chosen by Lucas; the LEAD never changes host mid-wave, the swap is between waves) → rollback tried once → `judge` GO → flip commit stays; otherwise drop it.
- Tests: `src/shared/host-switch-evidence.test.ts` (one per criterion, through the CLI; criterion 3 on real keeper-shaped `/proc` processes).

## Composed rigs under `HOST_ROLE=app|hostd` (#847)

The four composed rigs take the host role from the env and print ONE result line per run:

`HOST-ROLE rig=<id> role=app|hostd client=n/a|none|attached verdict=PASS|FAIL|VOID why=…` (`scripts/lib/host-role.mjs` `formatRoleLine`; `HOST_ROLE_RECORD=<file>` also appends it).

- **The one reader:** `scripts/lib/host-role.mjs` — `roleFromEnv` (`HOST_ROLE`, `HOST_CLIENT`), `enterHostdInProcess` (this process BECOMES the daemon of the scratch home: `ORCHESTRA_ROLE=hostd`, then `runHostd()` of `src/main/hostd.ts`, after `seedFleetHost` wrote `fleetHost: 'daemon'` to the store BEFORE `store.load()`), `startHostdChild` (packaged binary as a child daemon), `witness` / `daemonVerdict` (same pid + `/proc` start ticks AND the pointer-file socket answers). `missingRoleRuns` = the completeness rule (app, hostd/none, hostd/attached each need a PASS line).
- **A role the tree cannot start is VOID (exit 3), never PASS:** no `src/main/hostd.ts` (#456 not on the tree), `HOST_CLIENT=attached` for the headless rigs (they have no window), a canary client that cannot be brought up under the daemon (`VOID-HOSTD-ATTACH` / `VOID-HOSTD-MOBILE`, never a PASS).
- **Where each rig takes the role:**

| Rig | Entry | hostd = | Daemon witness | Must-FAIL arm |
|---|---|---|---|---|
| `test:composed-night` | `scripts/e2e-composed-night.mjs` | the rig process runs the real `runHostd()` (lock + socket + host list), then `stopHostServices()` hands the services it measures to the rig's instrumented copies (`handOver`) | per arm (`daemon_still_the_host_at_the_end_of_the_arm`) | `HOST_ROLE_STOP_AT_MS=<ms>`: SIGTERM at +ms ⇒ `process.on('exit')` prints `FAIL … no verdict` + the FAIL line, exit 1 |
| `test:vague` | `scripts/session-budget/vague-endormie.mjs` → `-runner.mjs` | the runner is the daemon; the daemon's own production sweep is stopped and the rig's shortened one re-seated | judge clause `daemon` | `--only vague-daemon-stopped` (also in `--proof` under hostd): stop at +20 s, arm must read RED |
| `test:relance` | `scripts/session-budget/relance.mjs` → `-runner.mjs` | the runner is the daemon (its start list starts the Relance; control arm = `ORCHESTRA_RELANCE=0`) | judge clause `daemon` | `--only relance-daemon-stopped`: stop at +25 s |
| `canary:pause` | `scripts/pause-canary/run.mjs` → `drive.mjs` / `lib.mjs launchApp` | the packaged binary as a child daemon first; `HOST_CLIENT=attached`: the window = its client (#457), prompts via `agentSdkSend`; `HOST_CLIENT=none`: no window, prompts + account B (seeded `secrets.json`) go in through Accès mobile `/api/send` (`lib.mjs mobileHuman`, store `accesMobile` seeded) | `daemon_still_the_host_mid_work` / `_at_cycle_end` checks | `--inject daemon-stop` (cycle 1, SIGKILL) |

- **Where each rig runs** (`.github/ci-rigs.json`): `test:composed-night` RUNS_IN_CI (per PR, ~1 min); `test:relance` RUNS_IN_CI nightly; `test:vague` LOCAL_ONLY (over the per-PR budget); `canary:pause` LOCAL_ONLY (26 min, 10 real workers, heavy-rig token); `test:host-role` RUNS_IN_CI (the plumbing, 5 s); `test:host-role-rigs` LOCAL_ONLY (the criteria drive of the real rigs, by hand before the switch #461).
- **Stand-in entry (tests only):** `HOST_ROLE_ENTRY=scripts/host-role/standin-hostd.ts` replaces `src/main/hostd.ts` (hooks socket only, exits 0 on SIGTERM); its lines are recorded as `rig=<id>+standin` and never count toward `missingRoleRuns`.
- **Tests:** `pnpm run test:host-role` (`scripts/host-role/host-role.test.mjs`), `pnpm run test:host-role-rigs` (`scripts/host-role/criteria.test.mjs`).

## Daemon ↔ app skew: handshake, strip, relaunch (#846, B10 of #448)

Only the version-skew slice is here; the daemon itself (#456), the attach client (#457) and the systemd unit (#460) add their own sections.

### Attach handshake — `src/shared/hostd-handshake.ts` (pure)
- `HOSTD_PROTOCOL` (integer, bump on an incompatible app↔daemon wire change); a side = `{build, protocol}`.
- `decideAttach({client, daemon})`: same protocol ⇒ `{ok:true}` (builds may differ); client newer ⇒ `{ok:false, restart:'daemon'}`; client older ⇒ `restart:'app'`; a non-integer protocol is refused. The message (French) names both builds + both protocols + the side (« relancez le daemon / l’app »).
- Wire: the client's FIRST line is `helloLine(client)`; the daemon answers it with `answerHello(line, daemon)` (reply + `attach`; closes when refused); the client re-checks with `checkHelloReply` (a daemon with no `hello` = protocol 0 ⇒ refused). The client forwards NOTHING before an ok. The reply's `daemon.build` is what `setDaemonBuild` (below) gets.
- Hooked (#457 CONNECT): `hostd-handshake-wiring.ts` `clientHandshake`/`serverHandshake` carry the hello on every (re)connect; `app-update-host.ts` does `bindDaemonBuild(setDaemonBuild)` (build on an ok reply, null on disconnect). `HOSTD_PROTOCOL` lives in `hostd-protocol.ts` (re-exported by the handshake module).

### Strip — `shared/app-update.ts` `decideStrip`, `app-update-host.ts`
- `appUpdateState()` = `decideStrip({boot, installed, daemonBuild})`: with an attached daemon the installed file (sidecar version, `monitor.installed()`) is compared with the RUNNING daemon's build (`compareVersions`), never `getAppVersion`. State gains `daemon` (« … — le daemon tourne encore en vX »); `appUpdateStateKey` includes it. Without a daemon (in-app host, or the daemon itself — its `boot` already is its image) = today's behaviour.
- `publish()` pushes the combined state when its key changes (monitor change or `setDaemonBuild`).

### Relaunch — `src/main/app-relaunch.ts` (Electron-free) bound in `app-update-host.ts`
- `createRelauncher(deps)` → `relaunchApp({requireUpdate, quitDelayMs, by})`. `decideRelaunchMode({role, systemdManaged})`: only `role==='hostd'` inside a unit (`INVOCATION_ID` AND `ORCHESTRA_HOSTD_UNIT` — the unit sets the latter; `INVOCATION_ID` alone is inherited by a unit's children — captured at module load) takes `unit-restart` = `restartUnit()` (#460 `restartHostdUnit`, wired with `setHostdUnitRestart`), after `quitDelayMs`; no `sh`, no `app.quit()` — a detached sh escapes the unit and `Restart=` starts a second daemon. Everything else (app role, in-app host, a daemon in the foreground) = the old detached `sh` exec + quit.
- Role: `daemonBuild !== null` ⇒ `app`; `ORCHESTRA_ROLE=hostd` ⇒ `hostd`; else `host`.
- The 60 s guard covers both forms (a failed unit restart re-arms it). An unwired unit refuses (`no-unit-control`) before anything happens. The phone route (`/mobile/relaunch`) calls the same function, so it gets the daemon form in the daemon.
- « Relancer » on the desktop banner = `relaunchInstalled` = the app only.

### Tests
`hostd-handshake.test.ts` (real unix socket, both directions + must-FAIL arms), `app-relaunch.test.ts` (decision), `hostd-relaunch-rig.test.ts` (real processes: a supervisor playing systemd `Restart=`/`restart`/`KillMode=process` around `test-fixtures/hostd-relaunch-fixture.mjs`; arm `ignore-systemd` = today's sh form ⇒ two daemons).

### Attached app (#846 corrections)
`appUpdateState` + `relaunchInstalled` are HOST members but an attached app answers them ITSELF: `index.ts createClientWindow` passes `{...terminals, ...appLocal}` to `installForwarders` (else « Relancer » would run in the daemon = a unit restart, the app untouched) and starts its own monitor (`startAppUpdate`); the daemon's `appUpdate:update` push is dropped (`DAEMON_PUSH_DROPPED`, `hostd-methods.ts`). The strip state lives in `src/main/app-strip.ts` (`createAppStrip`, Electron-free), fed by `bindDaemonBuild(setDaemonBuild)`. Test: `hostd-app-update-attached.test.ts` (forwarded channel + daemon-role relauncher, hello → strip chain, must-FAIL arms).

# Focus + notifications of the attached client (#842, B2b of #448)

The windowless daemon has no window: « seen » is what its ATTACHED CLIENT (the app) last said.

`src/main/hostd-focus.ts` (Electron-free):
- **State** (`createHostdFocus`, one singleton behind module functions): `attached`, `focused`, `active` workspace, a notification queue. `isFocused()` = `attached && focused`; `isSeen(ws)` adds `active === ws`. **No client ⇒ never seen.**
- **Client → host calls**: `setFocus(bool)` (ignored while no client; a focus GAIN — false→true — runs `onFocusGained` once = the repo sync of the old `mainWindow.on('focus')`, `index.ts` ~872, still used in-app), `setActiveWorkspace(id|null)` (records + mirrors to hibernation's `setActiveWorkspace` — the reader of `activity.ts`' `getActiveWorkspaceId()`), `notificationClick(wsId)` (pushes `workspace:focus` — the channel the renderer already selects a workspace on). `HOSTD_FOCUS_METHODS` = the three, to merge into the daemon's handler table.
- **Host → client**: `hostd:notify` push `{epoch,id,n}` (one `UiNotification`), `hostd:focus-sync` push (right after an attach: « say your focus + that you listen »). `notificationsReady` (client → host) = « my push listeners are bound »: until it, an attached client's notifications are QUEUED (the first attach binds its listeners after the ack, a push before is lost); it drains the queue once.
- **Queue**: `enqueueNotification(n)` (producers reach it through the daemon platform's `notify` = `hostdFocusPlatform.notify`; producers: `activity.ts` fireFinished/fireNeedsInput, `vague-endormie-host.ts`, `index.ts` turn-error retry, `session-watchdog.ts` flap-limit). Client attached ⇒ pushed live. None ⇒ queued, **bound `NOTIFY_QUEUE_BOUND` = 50, oldest dropped** (`droppedNotifications()`), FIFO. `clientReady()` (the `notificationsReady` call) empties the queue BEFORE sending it (replayed once, oldest first); `attachFocusClient()` only opens the focus state and pushes `hostd:focus-sync`.
- **Client side** (`bindHostdFocusClient(client, win, showToast)`; `client` = #457's `HostdClient` slice `call`/`onPush`): reports `win.isFocused()` on focus/blur + on `hostd:focus-sync`; `createNotifyReceiver` dedupes by `epoch:id` (a duplicated delivery shows once); a toast click reveals the window and calls `notificationClick` on the daemon.
- **The gate change** (`activity.ts`): the OS toast of `fireFinished` / `fireNeedsInput` gates on `seen` (focused AND that workspace open), no longer on window focus alone — focused on A, a finish/question of B toasts. Applies in-app too.
- **Wiring**: `api-handlers.ts` calls `configureHostdFocus({push: platform.broadcast, onFocusGained: syncAllRepos, onActiveWorkspace: hibernation})` and its `setActiveWorkspace` handler goes through the singleton. Daemon: `index.ts` spreads `hostdFocusPlatform` (`isFocused`, `notify`) into the `ORCHESTRA_ROLE=hostd` platform; `hostd-host.ts` serves `focusHostMethods()` (`setFocus`, `notificationClick`, `notificationsReady` — no OrchestraAPI member) and wraps the attach seams with `withFocusSeams` (attach/detach of the single client). App: `createClientWindow` (`index.ts`) calls `bindHostdFocusClient(link, window, showToast)` (Electron `Notification`; click → `notificationClick` → daemon pushes `workspace:focus`) and its `workspaces:setActive` handler calls `noteActive(id)` then forwards. The daemon's focus-driven repo sync is `syncAllRepos` on a focus GAIN.
- **Open workspace across attach**: the daemon forgets `active` (and hibernation's mirror) on attach/detach; the client re-sends it with every focus report (`noteActive(id)` — the app's forwarder of the renderer's `setActiveWorkspace` must call it), so a reconnect restores it with the `hostd:focus-sync`.

## Tests
`src/main/hostd-focus.test.ts` — one test per acceptance criterion through the real `activity.ts` + `api-handlers.ts` (esbuild bundle, electron stubbed, `repo-sync` counted). `pnpm run test:hostd-focus-mutants` (`scripts/hostd-focus-mutants.mjs`): 27 mutants, each must turn that file red.

## The daemon asks the app: reverse call, `/browser`, tab memory (#843)

> The transport, the API split and `attachHostdClient` are #457's (`docs/codebase-map/hostd.md` §#457); this section is #843's: the **host → client** call.

The daemon (windowless host) owns the hooks socket, the store, the bus and the session keys; the **panels** (`WebContentsView`s, the loopback CDP proxy, the agent-browser daemon, profiles) stay in the app, because they need a window. An agent reaches them through the HOST: `orchestra browser` → hooks `/browser` → `dispatchBrowserRequest` (`src/main/browser-cdp-host.ts`) → the panel. With a daemon the last hop crosses a socket.

### The call: `requestClient` (`src/main/hostd-reverse-call.ts`)
- `requestClient(method, payload, {timeoutMs})` — async reply from the ONE attached app. Frames ride the client's NDJSON line, told apart by key: `{rq, method, payload}` host→client, `{rp, result|error}` client→host (the client→host call frames are `{id, method, args}`). Electron-free.
- It fails with a `ClientCallError`: `no-client` (message = `OPEN_ORCHESTRA_MESSAGE`, « open Orchestra », story 29 — immediate, no wait), `timeout` (late reply is dropped), `detached` (socket closed with a call in flight), `client-error` (the app's handler threw).
- **One provider, newest wins**: `attachClientLink(write)` returns `{deliver(frame), detach()}`; a second attach replaces the first and fails its calls `detached` (a reconnect can beat the host's view of the old socket closing). `onClientLinkChange` tells watchers.
- App side: `answerHostRequest(frame, handlers, write)`. The table the app serves is `browserHostRequestHandlers` (browser-cdp-host.ts): `browser.call`, `browser.tabSource`.
- **Transport (#457)**: `hostd-reverse-wiring.ts` (`reverseServerSeams` on the daemon, `reverseClientSeam` on the app) routes the frames; `initBrowserCliHost` binds `browserHostRequestHandlers` through `bindHostRequestHandlers`. Tested over a plain Unix socket in `browser-forward.test.ts`.

### `/browser` through the daemon
- `routeBrowserRequest` (`src/main/browser-request-route.ts`, Electron-free; `dispatchBrowserRequest` wires the real deps): **the host verifies `{id, key}`** (ADR 0008, no env fallback), checks the workspace is live, then either serves the panel here (`panelsHere()` = `bp.hasPanelHost()`: the process has a window → app-host) or forwards `{wsId, op?, shotDir?}` — the VERIFIED id only, never the key — to the app (`BROWSER_CALL_METHOD`). Timeouts 30 s (tabs op 12 s: under the CLI's 45 s / 15 s); `ORCHESTRA_BROWSER_FORWARD_TIMEOUT_MS` overrides for rigs.
- The app's handler (`serveForwardedBrowserCall` → `servePanelCall`) is the former body of `dispatchBrowserRequest`. The reply (`binary`, loopback `wsUrl`, `env`) is JSON; the CLI runs on the same machine and talks to the app's proxy directly.
- The app has no store: after the proxy comes up it relies on the panel teardown disposing the endpoint (`endpoints.get(id) !== pending`) instead of the archived check the host does BEFORE forwarding.

### Tab memory (#394) through the daemon
Samplers (Resources page, 60 s monitor, `bus-status`) read one synchronous `BrowserTabSource` (`browser-tab-memory.ts`). `followBrowserTabSource` (`browser-tab-source-remote.ts`, started by `startHooksServer`, inert when the process owns its panels) pulls `browser.tabSource` (tabs + renderer pids + the app's UI pids) every 3 s while an app is attached and installs a source over the cached copy. **No app, a copy older than 10 s, or an app with no panel module ⇒ no source ⇒ `undefined` = « no panel »** — never an empty view or 0 MB. The renderer pids are read from the daemon's own `/proc` (same machine).

### Tests / rigs
`src/main/browser-forward.test.ts` (one test per criterion, a real socket + #457's real attach transport) and `pnpm run test:browser-forward-mutants` (22 mutants, `scripts/browser-forward-mutants.mjs`).
**Rig `scripts/e2e-browser-daemon.sh`** (`.mjs`; CI id `scripts/e2e-browser-daemon.sh`, also runs its must-FAIL `--mutant daemon-serves-locally`): the packaged app TWICE in one scratch home — first `ORCHESTRA_ROLE=hostd` (fleetHost=daemon, windowless), then as the app (attaches) — and the real CLI as two workspaces' agents. Arms: `no-app` (« open Orchestra », fast), `attached` (open / snapshot / click / screenshot land on the caller's own workspace page, oracle = the app's own debug port), `detached` (app killed → « open Orchestra » again, daemon still the host). `e2e-browser-cli.sh` / `e2e-browser-profiles.sh` still run with the app as host.
**Traps found by the rig:** (1) the attach edge (`onClientLinkChange(true)`) is deferred (`setImmediate`): a listener that asks the app at once wrote an `rq` line AHEAD of the hello reply, which the app read as its handshake ("daemon protocol 0"); (2) the client-role app must run `initBrowserCliHost` (index.ts, once, before the attach branch) or it answers « no handler for browser.call ».
