# #448 — re-reading the daemon tickets against master (2026-12-10)

Scope: [#455](https://github.com/lcsmas/orchestra/issues/455) B0 prefactor · [#456](https://github.com/lcsmas/orchestra/issues/456) B1 daemon runs the fleet · [#457](https://github.com/lcsmas/orchestra/issues/457) B2 app attaches · [#458](https://github.com/lcsmas/orchestra/issues/458) B3 no app attached · [#459](https://github.com/lcsmas/orchestra/issues/459) B4 lock holder migrates · [#460](https://github.com/lcsmas/orchestra/issues/460) B5 systemd + CLI starts it · [#461](https://github.com/lcsmas/orchestra/issues/461) B6 switch · [#462](https://github.com/lcsmas/orchestra/issues/462) B7 remove in-app host · [#463](https://github.com/lcsmas/orchestra/issues/463) C1 Orchestra on the resource service. Read with spec [#448](https://github.com/lcsmas/orchestra/issues/448) (fleet host in a windowless daemon), [#140](https://github.com/lcsmas/orchestra/issues/140) (closed ADR issue: process model / attach / version skew) and map [#136](https://github.com/lcsmas/orchestra/issues/136) (wayfinder).

Base: `origin/master` @ `758775e2` (2026-12-10). Tickets are dated 2026-11-19. Since then: 704 commits on master, 108 touching `src/main`. Nothing of the daemon exists on master (`grep hostd|ORCHESTRA_ROLE` finds only a research note); the prototype `origin/prototype/139-hostd-spike` and ADR 0013 `origin/adr-0013-hostd-resource-service` are both still unmerged.

Evidence method: tickets read in full with comments (the spec, #140 and #136 each have one comment, none of the B/C tickets has any); every claim below is checked against the live source on `origin/master`; `file:line` are on that tree.

## 1. Verdicts at a glance

| Ticket | Verdict | One line |
|---|---|---|
| [#455](https://github.com/lcsmas/orchestra/issues/455) B0 prefactor | **needs rewrite** (scope doubled, lock design under-specified) | 29 `start*` calls + 9 registrar modules + a second boot block outside `createMainWindow` |
| [#456](https://github.com/lcsmas/orchestra/issues/456) B1 daemon runs the fleet | **still valid, add criteria** | the unconditional socket unlink is still there; the fleet now includes the fanout loop, Slack, phone |
| [#457](https://github.com/lcsmas/orchestra/issues/457) B2 app attaches | **split** | "6 registrars" is 9; PTYs and browser are frontend-only; the browser needs a host→client call the transport lacks |
| [#458](https://github.com/lcsmas/orchestra/issues/458) B3 no app attached | **needs rewrite** | permission prompts already park in host memory and 3 surfaces answer them; more `platform.*` window calls than listed |
| [#459](https://github.com/lcsmas/orchestra/issues/459) B4 migrate | **still valid, first criterion already true** | the "newer schema" refusal exists; what is left is "the CLI must not migrate" + the keeper version |
| [#460](https://github.com/lcsmas/orchestra/issues/460) B5 systemd | **needs rewrite** | `KillMode`, headless ozone, env, keyring, AppImage path, relaunch are all missing |
| [#461](https://github.com/lcsmas/orchestra/issues/461) B6 switch | **still valid, ACs need rigs that exist** | 2 of the 4 composed rigs are `LOCAL_ONLY`, one is red on the runner today |
| [#462](https://github.com/lcsmas/orchestra/issues/462) B7 remove in-app host | **still valid, human-gated** | time-gated (two waves); the removal list is longer |
| [#463](https://github.com/lcsmas/orchestra/issues/463) C1 Orchestra → resctl | **obsolete as written — re-grill before launch** | each of the three mechanisms is bigger in Orchestra than what the service offers |

Part A (#449–#454) is closed; what C1 assumes of it is checked in § 11.

## 2. What changed in the host since 2026-11-19 that the daemon must host or that the tickets ignore

For each: does it need Electron / a window, or can it live in the daemon?

| Subsystem (added/reshaped) | Where it runs today | Needs a window / Electron? | Daemon? |
|---|---|---|---|
| **Slack bot** (#813 and #814–#819, ADR 0015; latest #840 mrkdwn) | `src/main/slack-host.ts` spawns `process.execPath` with `ELECTRON_RUN_AS_NODE=1` (`:208-213`) on an fd-3 RPC (`:216`); routes in `slack-routes.ts`; the question bridge hooks `onBroadcast('agent:event')` (`:260`); tokens via `getSlackTokens` = safeStorage. The reply is formatted in main (`src/shared/slack-core.ts`). Started in `createMainWindow` (`index.ts:519`), stopped by `shutdownSubsystems` (`:1032`). | No window. Needs safeStorage → keyring reachable (#404 measured an UNLOCKED keyring only). | **Yes — the strongest case.** `docs/codebase-map/slack-bot.md:4` says « a demande sent while the app is closed is lost »; that is the exact problem the daemon removes. **No ticket covers it.** |
| **Fanout loop** (`orchestra fanout run`, #605…#823; no-agent workspace #612) | the loop is a detached command (`noagent-runner.ts:109`, `detached: true`) owned by a no-agent workspace; EVERY decision goes through host ops on the hooks socket (`order`, `end`, `review`, `start`, `record`, `open-point`, `choice`; vouched by `/identity`, e.g. `src/cli/index.ts:2637-2728` refuse « is Orchestra running » when the host cannot vouch). The host also runs the dead-loop reaper (`fanout-acceptance-wiring.ts:152`, started `index.ts:497`), the Reprise's host release of a no-agent coordinator's members (#710), the Pause resume turn (#756). | No window. | **Yes.** A vague can survive the app (its command is detached) but not the host: with the app closed every loop call fails closed. Rig arm needed: a loop pass completes with the app closed. **No ticket mentions it.** |
| **Accès mobile** (#333/#334, ADR 0006) | `acces-mobile-host.ts` spawns a separate server process on a 0600 unix socket, private fd-3 channel to main (`acces-mobile-routes.ts`). The desktop banner's « Relancer » is reachable from the phone (`acces-mobile-routes.ts:137-140` → `relaunchApp`). | No window. | **Yes** (a phone is a surface that works with no desktop). Its relaunch route is wrong in a daemon world — see § 8. |
| **« Mise à jour disponible » (Claude Code update strip)** | `claude-code-update-host.ts`: 3 `ipcMain` channels (`:89-94`) + the monitor + `claude update` run | No window | Yes; its 3 channels are registrars to move (B2). |
| **« Nouvelle version installée » (app update)** | `app-update-host.ts`: watches the installed AppImage, `relaunchApp` = spawn a shell then `app.quit()` (`:104-118`) | `app.quit`, `app.getVersion` | Yes, but its semantics change: § 8. |
| **Accounts admin** (#762) | `accounts-admin.ts` — a `/accountsAdmin` route; `login` needs the app window: `if (!platform.hasAttachedUi()) reject('no-ui' …)` then `platform.broadcast('accounts:loginRequest')` (`:198-200`) | `login` only | Host, except `login` (client). This is a SECOND `hasAttachedUi` caller; B3 names only the events spool. |
| **Keeper / Docker relay limits** (#695, #772), host sweep (#696), OOM alert | `src/keeper/docker-relay.ts` in the keeper, `src/shared/docker-limits.ts`, `src/main/docker-cleanup.ts`, `docker-sweep-host.ts` (`startDockerSweep`, `index.ts:588`) | No | Yes; matters for C1 (§ 11). |
| **Watchers** (#330) | `watchers.ts` + `watchers-host.ts` (1 `ipcMain` channel `:10`) | No | Yes; registrar to move. |
| **Browser panel / CDP proxy / `orchestra browser`** (#395–#407) | `browser-panel.ts` makes per-workspace `WebContentsView`s on the main window (`:853`, `:938` throw « main window not ready »); `browser-cdp-host.ts` serves the hooks `/browser` route (`hooks-server.ts:622`) + a loopback CDP proxy + the agent-browser daemon, all driving those views; browser profiles (`browser-profiles-ipc.ts:44` refuses any sender that is not the app window); tab-memory billing (`browser-tab-memory.ts`, imported by `hooks-server.ts:42`) | **Yes, window-bound.** | **No — it stays in the app** (spec: browser = frontend-only). But the agent's call arrives at the HOST socket, so the host must call DOWN to the app. That reverse call is not in any ticket (§ 5, B2c). |
| **Handoff / role guard / fleet roles** (#466, #468, #465) | `handoff-host.ts`, `role-sentinel.ts` — main-side | No | Yes, nothing to do. |
| **Turn error retry** (#789), Relance (#427), Vague endormie (#428/#429) | `turn-error-retry.ts`, `relance-host.ts`, `vague-endormie-host.ts` (the last has 2 `ipcMain` channels `:88-90` + `platform.notify` `:66`) | No | Yes; 2 more registrar channels. |
| **Bloc HTML navigation guard** (#414) | `bloc-html-guard.ts:129-130` (2 channels, top-frame sender check) | Renderer-bound | Stays in the app (frontend-only). |
| **Voice dictation** | `voice.ts:371-390` (4 channels, PCM from the renderer) | Renderer-bound | Stays in the app. |
| **Memory guard / Admission / Pause trap / Reliquats / Plafond** (#285…#343) | host | No | Yes — unchanged from the tickets' assumption. |
| **Session identity** (#379) | `session-identity-host.ts:18` persists hashes in `<home>/session-keys.json` | No | Yes. Good news: a cold daemon can vouch keys with no re-registration, so « the CLI starts the daemon and the verb succeeds » works for vouched verbs. |

Electron imports in `src/main` are confined to 15 files (grep `from 'electron'`): `index.ts`, `platform/electron.ts`, `browser-panel.ts`, `browser-popups.ts`, `browser-profiles-host.ts`, `login-browser.ts`, `voice.ts` (window-bound), and the 8 registrar / host files `app-update-host`, `bus-pane`, `claude-code-update-host`, `memory-banner-host`, `pause-ui-host`, `vague-endormie-host`, `watchers-host`, `browser-cdp-host`. #137's « 3 import edges » is no longer a description of the tree.

## 3. #455 — B0 Prefactor

**Verdict: needs rewrite.** The idea is right and the prototype confirms it (`createMainWindow` split into `loadHostState` / `startHostServices` / `hostBootSweeps` / `startRepoSync`). What changed:

- `createMainWindow` (`index.ts:404`) now calls **29 `start*` functions** and a long list of one-shot boot steps between `index.ts:470` and `:728` (bus open + 4 boot sweeps, hooks server, mobile, Slack, browser CLI host, memory guard, Admission, Docker hold, events spool, usage, prompt queue, inbox, gates, Pause UI, watchdog, resource monitor, docker sweep, wake, liveness, turn-error retry, Relance, Vague, memory notices, Pause trap, memory pause/alert/banner, app update, Claude Code update, hibernation). The prototype carved 4 groups out of ~25.
- Host boot ALSO lives outside `createMainWindow`, in `app.whenReady` (`index.ts:1121-1171`): `checkDependencies()` (opens a native dialog, `:962`), `installAgentCliShim` (`:1143`), `installKeeper` (`:1149`), `reconcileKeepersAtStartup` (`:1165`), `startLoopScan` (`:1170`), `installCliShim` (`:1171`), `reencryptInBackground`. The ticket says only « the app's start is split ».
- Module-top-level side effects that a windowless host must not run, or must run differently: `initBrowserProfiles` (`:309`), `initVoice` (`:313`), the nine registrar calls (`:907-926`), `selectLinuxPasswordStore` (`:379`) and the `app.commandLine` switches (headless ozone must be appended **before `ready`** for the hostd role, #404 F-B1).
- « A file lock decides the role » is under-specified. #138 and the prototype finding 4 both say: a bare pid is wrong (a reused pid makes the app a client of nothing); the record is `{pid, start ticks, bootId}`. Electron's `requestSingleInstanceLock` (`index.ts:1090`) is a **second** lock that already fences a second host (prototype claim 5) but would also fence the CLIENT app, because the daemon holds it; the prototype's client skipped it. Then « a second app instance still exits as today » has no owner: two clients can attach (not tested by the prototype, « more than one client attached » is in its NOT-verified list).
- userData is shared: `store.json`, `secrets.json`, `usage.json`, `browser-tabs.json` all live in `platform.getUserDataDir()/orchestra` (`store.ts:97`, `secrets.ts:54`, `usage.ts:77`, `index.ts:302`). A client must never write them; two live Electron processes on one userData dir is what the prototype ran, but only for minutes.

**Proposed acceptance criteria**
- [ ] `src/main/index.ts` has one `startHostServices()` list that the app role and the hostd role both call; a test enumerates every `start*`/`init*`/`register*` call of the pre-split file and asserts each lands in exactly one of {host, frontend, both-guarded} (so a new `start*` added later cannot silently stay in the window path).
- [ ] `whenReady` host steps (`installKeeper`, shims, `reconcileKeepersAtStartup`, `startLoopScan`) run in the host path; `checkDependencies` and every `dialog.*` stay frontend (`grep dialog\.` in `src/main` returns only frontend files).
- [ ] The role decision is a pure function over `{lockRecord, probe, ownPid}`; the unit test covers: lock free, held by a live process, stale (dead pid), **pid reused (same pid, different start time)**, **record from another boot**, lock file torn/unreadable.
- [ ] The app role keeps today's behaviour byte for byte (second app instance exits, `second-instance` focuses); the full suite is green with `# skipped` 0.
- [ ] `docs/codebase-map/` has the new host-boot map (routing-table row in `CLAUDE.md`) — the repo rule « the map is part of done ».

## 4. #456 — B1 The daemon runs the fleet with the app closed

**Verdict: still valid; add criteria.** Verified still true:
- `startHooksServer` unlinks the socket path **unconditionally** before bind (`hooks-server.ts:146-152`, comment « Stale socket left over by a prior crashed run »): the « unlink only after a failed probe » criterion is a real change, not already done.
- The socket path is already stable per home (`hooks-server.ts:84-112`, `<XDG_RUNTIME_DIR|tmpdir>/orchestra-<hash>.sock`, pointer file `~/.orchestra/sock`) and `ORCHESTRA_SOCK` is frozen into session env — so « fixed path across a handover » mostly exists; the probe is what is missing.
- Keepers: `{t:'hello', wsId}` (`src/shared/keeper-protocol.ts:23`) — unchanged.

What is missing:
- « Runs the fleet » now includes things that did not exist on 2026-11-19: the fanout loop's host ops, Slack, the phone, the Reprise release, the turn-error retry. B1's rig only asserts a réveil. Add: a fake-API fanout pass with the app closed, a Slack demande (the fake Slack harness `slack-fake-thread.ts` exists, rig `test:slack-bot`) answered with the app closed, a phone `/mobile/*` call with the app closed.
- `.github/ci-rigs.json` (CLAUDE.md « a new `test:*` rig must be classified there or the suite shards fail »): the rig is a headless-sway Electron rig; post-#265 (commit `148ae588`, « drop 34 rigs, 58 nightly-only ») the per-PR budget is 15 min. The ticket must say which class it ships in.
- A host-level setting that says which host runs (spec: « Each mechanism moved into the daemon keeps its switch »). No ticket creates it; B6 « becomes the default host » presupposes it. Frozen per-run `run_flags` do not fit (a host choice is not a run mechanism).

**Proposed acceptance criteria** (keeps the five, adds)
- [ ] The rig also shows, with no app and the daemon as the only host: a fanout loop order delivered; a fake-Slack demande answered; a `/mobile/list` answer; each with a must-FAIL arm (host stopped → the same step fails).
- [ ] `hooks-server.ts` unlinks a socket only after a connect probe fails (ECONNREFUSED/ENOENT); a live listener makes the second host exit with the socket and pointer file untouched (inode compared before/after).
- [ ] A host-level setting `fleetHost: 'app' | 'daemon'` (default `app` until B6) is read at start by both roles.
- [ ] The rig is classified in `.github/ci-rigs.json` (class + `paths`) and listed in `docs/codebase-map/`.
- [ ] A must-FAIL arm forces a keeper respawn (prototype claim 4's identity check was never red-armed: « NOT RUN »).

## 5. #457 — B2 The app attaches to the daemon

**Verdict: split.** Three things in it are three different pieces of work.

Still true: the API table (`api-handlers.ts`, 160 methods, `METHOD_IPC_CHANNELS` at `:272`) can be forwarded as the prototype did, and a client with no store is exactly what B2 describes.

Stale or wrong:
1. « The 6 `ipcMain` registrars »: current host-side channel groups are 9 modules + 3 inline handlers: `bus-pane` (`bus:snapshot|listRuns|switches|capSummary|humanGates`, `bus-pane.ts:370-377`), inline `bus:setSwitches` + `bus:resolveHumanGate` (`index.ts:932-942`), `pause-ui-host` (4, `:94-105`), `memory-banner-host` (1), `vague-endormie-host` (2, #429), `app-update-host` (2), `claude-code-update-host` (3), `watchers-host` (1) — about **20 host channels**. Frontend-only and NOT to forward: `voice` (4), `bloc-html-guard` (2), `browser-profiles-ipc` (5, rejects any sender that is not the app window), `dialog:pickDir` (`index.ts:948`). Two of the nine are new since #137 (`vague-endormie`, `claude-code-update`).
2. The table itself contains frontend-local members that must be removed from the forwarded set: `ptyWrite`/`ptyResize` (`api-handlers.ts:337-338`) — the spec says interactive PTYs stay in the app —, all 17 `browser*` members, `openExternal`, `revealLogs`, `getAppVersion` (the prototype finding: it answers the daemon's version), `openSelfTuneReport`, `pickDirectory`.
3. « A browser action works from an attached app » tests the wrong direction. The panel is window-bound (§ 2), but the **agent** reaches it through the host: `orchestra browser` → hooks `/browser` (`hooks-server.ts:622`) → `dispatchBrowserRequest` (`browser-cdp-host.ts`) → panel. With a daemon the socket server is in the daemon and the `WebContentsView`s are in the app, so the host needs a **host→client request/response channel** (with timeout, one provider, a clear refusal with no provider = story 29). The prototype transport is client→host only. This is the largest hidden piece of the whole spec.
4. No criterion for what the prototype listed as failing item 3: the client must send its focus / active workspace (`platform.isFocused()` and `getActiveWorkspaceId()` gate « seen » in `activity.ts:322-329, 536, 714`), and receive the notification push (`platform.notify`, `activity.ts:381,546`, `vague-endormie-host.ts:66`, `index.ts:673`) and the host's `workspace:focus` response.
5. The prototype's NOT-verified list is still open and is on B2's path: the agent view's streaming `agent:event` volume over one NDJSON socket, permission prompts / AskUserQuestion answered from a client, image/PDF composer sends (large lines vs the socket's body cap — the hooks routes have a pinned cap, `hookBodyCap` #774), and more than one client attached.

**Proposed split**
- **B2a — attach, forward, reconnect** (criteria: table split host/frontend pinned by a test that fails when a new `OrchestraAPI` member is in neither list; the 20 host channels reachable through the transport; sidebar + live status during a réveil; bus pane and Pause banner read real state; reconnect after a daemon restart; an attached app streams a turn live with tool cards, answers a permission request and an AskUserQuestion, sends a PDF, interrupts, rewinds; 2 clients attached see the same state).
- **B2b — client focus, active workspace, notifications** (client→host `setFocus`/`setActive`, host→client `notify`; « finished unseen » only when no client has the workspace in focus).
- **B2c — the browser through the host** (host→client call; `orchestra browser snapshot` from an agent works with an app attached; refuses with the story-29 message with none; CDP proxy + agent-browser daemon + profiles + tab-memory billing stay in the app).

## 6. #458 — B3 With no app attached, nothing fails silently

**Verdict: needs rewrite.**
- « A member's permission request becomes a parked question on the bus » describes a design that the code solved differently. Permission requests (`canUseTool`, `agent-sdk.ts:927`) and AskUserQuestion already **park in the host's session** (`pending`, `pendingAsks`, `liveAnswerables`, `agent-sdk.ts:326-335`) and are answerable from **three** surfaces: the desktop, the phone (`sdkAnswerAskUserQuestion`, `:3922`) and Slack (`slack-question.ts`, #818). They are not lost with the window closed; what is lost is the in-memory map on a **daemon restart** (and the Admission held queue, `admission.ts:3-4` « IN MEMORY »). The right question is persistence across a restart, and whether « no client » should also count the phone / Slack as clients.
- `platform.hasAttachedUi()` has **two** callers, not one: `events-spool.ts:172` (the spool gate) and `accounts-admin.ts:198` (`login`, #762).
- OS-touching calls from host code that fail or misfire in a daemon with no display (`DISPLAY`/`WAYLAND_DISPLAY` absent under a systemd user unit): `platform.openExternal(url)` for the MCP OAuth URL (`agent-sdk.ts:5369`) and the login URL (`login-url.ts:29`); `openAccountLoginUrl` (`login-url.ts:26`, `login-browser.ts` BrowserWindow); `platform.openPath`/`showItemInFolder` (`self-tune.ts:133`, `logger.ts:279-281`); `dialog.showOpenDialog` (`index.ts:949`). #404 measured that headless Electron needs `--ozone-platform=headless` or it SIGSEGVs.
- Story 28 (« notifications queued ») has no spec for the queue's bound or its ordering.

**Proposed acceptance criteria**
- [ ] A permission request and an AskUserQuestion raised with no desktop client stay answerable from the phone and from Slack (rig arms exist: `slack-question.test.ts`, acces-mobile iPhone rig) and from a desktop that attaches later; the member waits, nothing is auto-denied.
- [ ] A daemon restart with a parked request: the decision is written down (re-raised after reattach, or the member is told) and has a rig arm. (Open decision 4.)
- [ ] Every `platform.*` UI call and every `dialog.*` in host code is classified (grep gate, like `check-run-position-single-reader.mjs`): `broadcast` (queued/pushed), `openExternal`/`openAccountLoginUrl`/`openPath`/`showItemInFolder` (pushed to the client or refused with a message; never run on the daemon's display), `notify` (queued, bounded, replayed on attach).
- [ ] `accounts login` and the agent browser with no client fail with a message that names « open Orchestra » (story 29/30), `accounts-admin.ts:198` kept.
- [ ] The events spool drains with no client attached; the #139 must-FAIL arm (old gate ⇒ no `.cursor`) stays red.
- [ ] `hasAttachedUi` is deleted, not left unused.

## 7. #459 — B4 Only the lock holder migrates; the keeper sends its version

**Verdict: still valid; criterion 1 already holds.**
- `bus.ts:578-584`: `migrate()` already throws « database schema vN is newer than this build supports (vM) — upgrade Orchestra » when the file is newer; the CLI hits it through `bus.openBus` (`src/cli/index.ts:726`). « An old CLI against a newer schema refuses and changes nothing » is true today. (`open` still sets `journal_mode=WAL`/`synchronous` on a writable open, `bus.ts:560-562`, which does not change the schema; the criterion should say « `user_version` and `sqlite_master` unchanged » to be mechanical.)
- What is still real: `openBus = open + migrate` (`bus.ts:615-619`) is « the single call the app boot and every rig uses », and the CLI uses it. So the CLI **does** migrate an older file. `SCHEMA_VERSION` is now 10 (`bus.ts:151`).
- The keeper handshake has no version (`keeper-protocol.ts:23`).
- New risk: dozens of rigs and tests call `openBus` directly; making « CLI never migrates » means an `openBusNoMigrate` for the CLI and an explicit migrate for the lock holder, with the rigs staying on the migrating call.
- Dependency on B5: if the CLI refuses an older schema and the daemon is the only migrator, the CLI must start the daemon first (B5) — otherwise an app upgrade followed by a CLI call from a live agent fails until an app starts. That ordering is not in the tickets.

**Proposed acceptance criteria**
- [ ] Old CLI vs newer schema: refuses; `PRAGMA user_version` and a hash of `sqlite_master` are identical before and after.
- [ ] CLI vs OLDER schema: refuses with « start Orchestra (it migrates) » or starts the daemon (after B5); `user_version` unchanged by the CLI.
- [ ] The lock holder (app role until B6, daemon after) is the only caller of `migrate`; a grep gate lists the non-test callers of `bus.openBus`/`migrate`.
- [ ] `hello` carries `protocol: <int>`; the host answers `helloAck` or a refusal naming both versions; a keeper without the field is served as protocol 0 during one release (the 2026-11 keepers still running across the upgrade) — decision 5.

## 8. #460 — B5 systemd user service, linger, CLI starts it

**Verdict: needs rewrite.** The acceptance list is three lines; the unit is where this fails in practice.
1. **`KillMode`.** A systemd service stop/restart kills every process in the unit's cgroup (`KillMode=control-group`, default). Keepers are detached (`setsid`) but are **not in their own scope** unless `memory_cap` applies: only a session of a workspace WITH a coordinator runs in its own `systemd-run --user --scope` (`src/shared/memory-scope.ts:143-152`; the run-switch text: « Only a top-level workspace … runs in no scope »). So the top-level LEAD's keeper, plain agents' keepers, tool commands, Docker relays and Reliquats would all die with `systemctl --user stop/restart orchestra-hostd` — contradicting B1 « keepers survive a daemon stop ». The unit needs `KillMode=process` (and `Delegate`/`SendSIGKILL` decisions) or every keeper must be launched into its own scope. This is the first thing to prove with a real `systemctl --user`.
2. **Headless display.** The unit must pass `--ozone-platform=headless` (#404 F-B1: without it SIGSEGV with no display) and must not inherit a stale `WAYLAND_DISPLAY`.
3. **Environment.** The app captures the login shell env at start (`index.ts:123-167`, `$SHELL -ilc env`). A user unit starts with the systemd user manager's env (no `SSH_AUTH_SOCK`, no `DISPLAY`, a thin `PATH`); every agent the daemon spawns inherits it. The snapshot is also taken once per daemon lifetime — days — not per app launch.
4. **Keyring under linger.** `secrets.ts` (Slack tokens, Linear key, account env) needs safeStorage; #404 measured a keyring **unlocked** by a login session; « A locked keyring » is in its NOT-measured list. Linger means « survives logout », not « starts after reboot with nobody logged in », where gnome-keyring is locked. A daemon started then cannot decrypt: Slack reads « jetons Slack manquants », accounts with `${VAR}` env fail closed (#762). Open decision 3.
5. **The installed binary.** The unit's `ExecStart` is the AppImage path (`app-image.ts` `APPIMAGE_PATH`). An update replaces the file under a running daemon; the daemon keeps running the old mounted image while a new app attaches (version skew app↔daemon, which the tickets only handle for bus schema and keeper). `app-update-host.relaunchApp` (`:104-118`) quits the process and spawns a detached `sh` with `env: process.env`; under systemd that child escapes the unit, MainPID dies, `Restart=` starts a second daemon. It needs a daemon form (`systemctl --user restart`), and the phone's relaunch route (`acces-mobile-routes.ts:137`) calls the same function.
6. **ADR 0008 fallback removal** is still correct (`docs/adr/0008-…`: « This fallback is transitional: with the fleet host extracted into a daemon … the fallback goes »), but the CLI fallback is now a dozen verbs deep: `refuseIfStaleRun` (`src/cli/index.ts:1803`) and the « refusing to … the host could not vouch this session (is Orchestra running …) » refusals (`:2634-2728`, `fanout freeze/review/record/open-point/choice`). The AC must list that these refuse **and** the CLI starts the daemon first.
7. Log destination (journald vs `logs/`), `Restart=`/`RestartSec`, a `StartLimit` so a crash loop does not wake nothing, and the « CLI starts the unit » rule when the unit does not exist (no install) must be specified.

**Proposed acceptance criteria**
- [ ] A real `systemctl --user` rig (like `packages/resource-service/test/unit.test.ts`, which uses unique unit names and sweeps stale ones): `stop` and `restart` leave every keeper and detached Reliquat alive with the same pid + start time (must-FAIL arm: default `KillMode` kills them).
- [ ] The unit starts with no `DISPLAY`/`WAYLAND_DISPLAY` and `--ozone-platform=headless`; windows = 0.
- [ ] The daemon's agent env equals what the app would give (PATH, secrets from the shell env), asserted by an agent printing its env.
- [ ] Linger: after a simulated logout (`loginctl terminate-user` on a scratch user, or the rig's equivalent) the daemon keeps waking a member. Reboot-without-login behaviour is written down and the Slack/phone/accounts failure is visible in `orchestra bus-status` (decision 3).
- [ ] CLI with no host: starts the unit (or the foreground mode when no unit is installed), waits for the socket probe, runs the verb; a vouched verb (`fanout record`) works from a cold daemon.
- [ ] `relaunchApp` in a daemon role restarts the unit; the app's relaunch relaunches only the client.
- [ ] The ADR 0008 fallback is gone: the `bus-run-stale` marker and the env fallback are removed, with the vouched-verb refusals reworded.

## 9. #461 — B6 Switch

**Verdict: still valid; acceptance criteria need rigs that run.** Today (`.github/ci-rigs.json` after #265):
- `test:composed-night` — `RUNS_IN_CI`, 52 s; `test:relance` — `RUNS_IN_CI` but `nightly: true`;
- `canary:pause` — **`LOCAL_ONLY`** (« 26 min is over the per-PR time budget », 10 real workers);
- `test:vague` — **`LOCAL_ONLY`, red on the runner**: « exit 1 after 1050 s: `vague: DIRTY (1)` ».
« The 4 composed rigs pass with the daemon as host » is therefore (a) a manual local run for two of them, (b) conditional on `test:vague` being green on master first. The rigs must be parametrised on the host role (the harness `scripts/pause-canary/` and `scripts/e2e-composed-night.mjs` start the packaged app; they need `ORCHESTRA_ROLE=hostd` + a client or none).
- « One real wave on the daemon » is run on the human's machine, from the app we are working in: the host swap restarts the host under live agents. It needs the human and a time window.

**Proposed acceptance criteria**
- [ ] `test:vague` is green on master before B6 starts (its own ticket if not).
- [ ] The 4 rigs take `HOST_ROLE=hostd` and their result lines are recorded for both roles.
- [ ] One real wave: Lucas picks the wave and the day; the ledger records the run id, the wall time, the count of réveils, and a before/after of `orchestra bus-status`.
- [ ] Rollback tried once: `systemctl --user stop`, then the app becomes host at its next start with keepers and sessions intact (same pid + start time).
- [ ] The default (`fleetHost`) flips in a separate commit so a revert is one line.

## 10. #462 — B7 Remove the in-app host

**Verdict: still valid; human-gated.** Not launchable by an agent until two waves ran on the daemon (a calendar fact, not a code fact). The removal list is longer than at 2026-11-19: both roles' boot, the second `ipcMain` registration path, `platform.hasAttachedUi`, the `ElectronPlatform` host methods, the `fleetHost` setting, the in-app copies of the 9 registrars, and (if kept) the ADR 0013 rollback documentation. Add « the app with no daemon starts the daemon (via the CLI helper of B5) or shows a one-line prompt, and the first attach shows the fleet live ».

## 11. #463 — C1 Orchestra uses the resource service

**Verdict: obsolete as written; do not launch — re-grill first.** The three blockers it lists (#450 A2, #451 A3, #452 A4) are closed and the service exists (`packages/resource-service/`, `docs/codebase-map/resource-service.md`), but what Orchestra has grew while the service was being built, and the shapes differ:

| Mechanism | Orchestra today | `resctl` (Part A) | Gap |
|---|---|---|---|
| **Admission** | an in-memory **queue** with ordering (coordinators first, then arrival, one at a time, each release preceded by a fresh reading — `src/main/admission.ts:1-6`, `src/shared/admission.ts`), 8 importers pinned by a wiring test (`admission-wiring.test.ts:148-152`), HELD markers silencing liveness (`livenessSilencedByAdmission`), thresholds from Settings read per sample, the memory Pause + banner + alert on the same guard | `admit` = a blocking one-shot gate on MemAvailable + free disk, env/`admit.conf` thresholds (`docs/codebase-map/resource-service.md` § A3) | The service has no queue, no ordering, no « held » state to report, no Pause coupling. Replacing it = one `resctl admit` child per start inside the wake/restart/Reprise paths; the guard's other outputs (Pause, banner) stay. |
| **Docker relay** | in-process in each keeper (no extra process), stamps `orchestra.ws` + `orchestra.run`, **limits** (Memory/Swap/Pids/NanoCpus/CpuShares clamped), a per-member and a host-wide memory + CPU **budget** refusing with 403, the Admission **hold** on create/start (#321), an **OOM** escalation, `docker-limits.json` (#695, #772), host sweep (#696), `orchestra delete` removing containers + anonymous volumes | per-run relay **process**, stamps `resctl.run` + `resctl.token`, no limits, no budget, no hold, no OOM (§ A2). « Measured: one relay child = VmRSS ≈ 95 MB … the keeper's in-process relay costs none per member » | 30 members ⇒ ≈ 2.9 GB of RSS for the privilege. About 18 non-test source files read the `orchestra.*` labels (`pause-containers.ts`, `docker-cleanup.ts`, `container-accounting.ts`, `fanout-loop-ports.ts`, `fanout-acceptance-host.ts`, `pause-trap.ts`, `workspaces.ts`, `keeper/docker-relay.ts`, `keeper/docker-oom.ts`, the Resources page, `bus-status`…) and the existing labelled containers on upgrade would all need a migration. |
| **Reliquat cleanup / scopes** | the Plafond mémoire: a delegated scope per capped member with two leaves (`k` keeper+CLI, `w` tool commands) and a kernel hard limit, kill watch, scope-net, Relance on Reliquat end, Veille waiting for Reliquats (#320–#343) | `exec --mem` = one scope per lane, `MemoryMax` + swap 0 + `OOMPolicy=kill` (§ A4); `stop-scopes` on cleanup | Different shape: the service starts the lane; Orchestra's keeper starts the session and the host reads its census. |
| **Run lifecycle** | A member session is stopped by Veille at 5 min idle and **restarted** later; deleting a workspace is the only point where its containers should go (#696). | A run's liveness is its owner process; **after the owner dies, 15 min later everything of the run is removed** (§ A1) | « Each member is a run » ⇒ whichever process is the owner (keeper? CLI? daemon?), a Veille or a daemon stop reaps the containers/Reliquats of a member Orchestra means to keep. The only workable owner is the daemon with an explicit `run end` at delete, which makes the grace and `--max-life` irrelevant to Orchestra. |
| **Baseline rigs** | `test:admission-hold` and `test:pause-containers` `RUNS_IN_CI`; `test:docker-relay` **`LOCAL_ONLY`, red on the runner** (« arm kill_relay red — the relay is a NEW listener (socket inode changed) »); `test:memory-cap` `LOCAL_ONLY`, 40/42 arms; the criterion « the Reliquats rigs pass through the service » names no rig. | | |

**Recommendation.** Do not launch C1. Replace it with: (1) a short decision ticket that fills the table above and decides per mechanism « stay / adopt / adopt-with-changes » with the human (is the value « one implementation » worth a 95 MB process per member, or does the service gain an in-process library form?), and (2) only then the adopted subset as tickets. A plausible narrow, valuable subset: the daemon calls `resctl run start/end` for the **fleet as one run** (so a crashed daemon's leftovers are reaped by an independent process) and nothing else.

**If kept, proposed acceptance criteria**
- [ ] A written table « Orchestra mechanism → resctl verb → what is lost » signed off by the human.
- [ ] Rigs named exactly, with their baseline recorded green on master before the change (`test:docker-relay` first).
- [ ] No per-member extra process (RSS budget stated), or an in-process relay form of the service.
- [ ] Labels: both label sets read for one release (migration of the label readers).
- [ ] Each move behind its own switch (`docker_relay`, `memory_cap` precedents, `src/main/docker-relay-switch.ts`), default off.

## 12. Missing tickets

1. **Host-hosted sidecars: Slack bot + Accès mobile + Claude Code update strip in the daemon** (rig: fake-Slack demande and a phone call with no app; Settings views go through the forwarded table). Today they die with the app (`stopSlackBotHost`, `stopAccesMobileHost` in `shutdownSubsystems`, `index.ts:1032-1033`).
2. **Fanout loop and no-agent workspace on the daemon**: criterion « a vague continues with the app closed » (loop ops, reaper `fanout-acceptance-wiring.ts:152`, Reprise release #710, Pause resume #756).
3. **Browser through the host** (host→client call) — see B2c; and the story-29 message for each caller.
4. **App/daemon version skew**: the attach handshake carries a protocol integer and the app's build; the update strip compares against the **running** daemon; relaunch semantics (§ 8); what the app does when the daemon is older/newer (refuse, or offer « restart the daemon »). Spec decided schema + keeper only.
5. **Rig harness**: parametrise `canary:pause`, `test:vague`, `test:relance`, `test:composed-night` on the host role; classify the new hostd rig in `.github/ci-rigs.json`; green `test:vague` on master first.
6. **Per-ticket doc duty**: `docs/codebase-map/hostd.md` + a `CLAUDE.md` routing row (the repo rule). Not in any ticket.
7. **C0 decision ticket** (§ 11).

## 13. Dependency order I would launch

```
B0 (rewritten) ──┬─ B4 (CLI no-migrate + keeper version; can run alone after B0)
                 └─ B1 (daemon + lock + probe + sidecars/loop arms)
                        ├─ B5 (unit, KillMode, env, CLI starts it)  ← needs B4 for the « CLI refuses older schema » order
                        ├─ B2a (attach/forward/reconnect)
                        │     ├─ B2b (focus/notify)
                        │     └─ B2c (browser through host)
                        ├─ B3 (no-client contract)           ← needs B2a for the « answerable later » arm
                        └─ sidecars + fanout-loop ticket     ← parallel with B2
rigs harness (+ test:vague green) ──┐
B2a B2b B2c B3 B4 B5 sidecars ──────┴─► B6 (human picks the wave) ─► … two waves … ─► B7
C0 decision ─► (adopted subset of C1)   — independent of B6, but after B5 if the daemon becomes the resctl owner
```

B0 first, alone, because everything else rebases on the split. After B0, B1 and B4 in parallel; then B5/B2a/B3 in parallel on B1 (disjoint files: unit + CLI start vs transport vs `platform` classification). Verifier seat: all of B1/B5/B6 need real Electron, headless sway and `systemctl --user` (the keyring-incident rule: private XDG for Electron rigs).

## 14. Open decisions only the human can take

1. **Slack/phone count as « clients » for « no client attached »?** If yes, a permission request is not « parked » while Slack or the phone is connected; if no, a member waits for a desktop.
2. **Two app windows / two clients at once?** The prototype never tested it. If allowed, the single-instance lock goes away for clients and notifications/focus need a rule; if not, a client lock is needed.
3. **Reboot with nobody logged in.** Linger gives « survives logout », not a decrypted keyring. Accept « Slack/accounts stay down until the first login » (visible in `bus-status`), or store the tokens in a file the daemon can read (owner-only env file like #762), or require unlocking.
4. **Parked permission requests across a daemon restart**: persist them (on the bus, as the ticket says — a schema change, which the spec lists out of scope), re-raise on reattach, or tell the member to retry.
5. **Keepers from before the upgrade have no protocol integer** — serve them as protocol 0 for one release (my proposal) or refuse and restart them (cuts running agents).
6. **Where the host choice lives**: a Settings value, a file in `ORCHESTRA_HOME`, or the presence of the unit. Spec says « keeps its switch »; nothing says which.
7. **C1**: drop, narrow to « fleet = one run », or fund the per-mechanism table (§ 11)?
8. **B6 timing**: which wave runs on the daemon first, and may the LEAD session itself move mid-wave?
9. **Order of the sidecar and loop tickets vs B6**: should the daemon be promoted before Slack/phone/loop run on it (smaller B6), or after (the daemon is the reason those matter)? My recommendation is after: B6 should promote the whole host, otherwise B6 flips a host that still loses Slack when the app closes.

## 15. Not verified

- No daemon, unit or rig was run: this is a read of the tickets, the prototype's findings and the live source. The `KillMode` claim (§ 8.1) follows from the memory-scope launch code and systemd's documented default; it was not exercised with a real unit.
- « 20 host channels », « 29 `start*` calls » are greps (`sed -n 404,870p src/main/index.ts | grep -c 'start[A-Z]…('` = 29, `ipcMain.handle` sites listed in § 5); not a call-graph. « 18 non-test source files read the `orchestra.*` labels » is a grep of `DOCKER_LABEL_WS|DOCKER_LABEL_RUN|orchestra.ws` over non-test `src`.
- The Slack flow with the app closed is inferred from `slack-host.ts` + `slack-bot.md:4`, not run.
- `test:vague` / `test:docker-relay` red status is read from `.github/ci-rigs.json` (`reason` fields written by #265), not re-run.
- The prototype's keeper identity claim (no respawn arm), single-client-only, and PTY-through-client results are quoted from its findings, not re-measured.
- This worktree was one commit behind `origin/master` (Slack mrkdwn, #840); that commit touches only Slack formatting and was read via `git diff --stat`, not otherwise.
