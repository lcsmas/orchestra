# Daemon (hostd) ↔ app skew: handshake, strip, relaunch (#846, B10 of #448)

Only the version-skew slice is here; the daemon itself (#456), the attach client (#457) and the systemd unit (#460) add their own sections.

## Attach handshake — `src/shared/hostd-handshake.ts` (pure)
- `HOSTD_PROTOCOL` (integer, bump on an incompatible app↔daemon wire change); a side = `{build, protocol}`.
- `decideAttach({client, daemon})`: same protocol ⇒ `{ok:true}` (builds may differ); client newer ⇒ `{ok:false, restart:'daemon'}`; client older ⇒ `restart:'app'`; a non-integer protocol is refused. The message (French) names both builds + both protocols + the side (« relancez le daemon / l’app »).
- Wire: the client's FIRST line is `helloLine(client)`; the daemon answers it with `answerHello(line, daemon)` (reply + `attach`; closes when refused); the client re-checks with `checkHelloReply` (a daemon with no `hello` = protocol 0 ⇒ refused). The client forwards NOTHING before an ok. The reply's `daemon.build` is what `setDaemonBuild` (below) gets.
- Hooking (CONNECT with #457): `attachHostdClient` sends the hello on every (re)connect and calls `setDaemonBuild(build|null)`; the daemon's attach server routes its first line through `answerHello`.

## Strip — `shared/app-update.ts` `decideStrip`, `app-update-host.ts`
- `appUpdateState()` = `decideStrip({boot, installed, daemonBuild})`: with an attached daemon the installed file (sidecar version, `monitor.installed()`) is compared with the RUNNING daemon's build (`compareVersions`), never `getAppVersion`. State gains `daemon` (« … — le daemon tourne encore en vX »); `appUpdateStateKey` includes it. Without a daemon (in-app host, or the daemon itself — its `boot` already is its image) = today's behaviour.
- `publish()` pushes the combined state when its key changes (monitor change or `setDaemonBuild`).

## Relaunch — `src/main/app-relaunch.ts` (Electron-free) bound in `app-update-host.ts`
- `createRelauncher(deps)` → `relaunchApp({requireUpdate, quitDelayMs, by})`. `decideRelaunchMode({role, systemdManaged})`: only `role==='hostd'` inside a unit (`INVOCATION_ID` AND `ORCHESTRA_HOSTD_UNIT` — the unit sets the latter; `INVOCATION_ID` alone is inherited by a unit's children — captured at module load) takes `unit-restart` = `restartUnit()` (#460 `restartHostdUnit`, wired with `setHostdUnitRestart`), after `quitDelayMs`; no `sh`, no `app.quit()` — a detached sh escapes the unit and `Restart=` starts a second daemon. Everything else (app role, in-app host, a daemon in the foreground) = the old detached `sh` exec + quit.
- Role: `daemonBuild !== null` ⇒ `app`; `ORCHESTRA_ROLE=hostd` ⇒ `hostd`; else `host`.
- The 60 s guard covers both forms (a failed unit restart re-arms it). An unwired unit refuses (`no-unit-control`) before anything happens. The phone route (`/mobile/relaunch`) calls the same function, so it gets the daemon form in the daemon.
- « Relancer » on the desktop banner = `relaunchInstalled` = the app only.

## Tests
`hostd-handshake.test.ts` (real unix socket, both directions + must-FAIL arms), `app-relaunch.test.ts` (decision), `hostd-relaunch-rig.test.ts` (real processes: a supervisor playing systemd `Restart=`/`restart`/`KillMode=process` around `test-fixtures/hostd-relaunch-fixture.mjs`; arm `ignore-systemd` = today's sh form ⇒ two daemons).
