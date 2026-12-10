# The daemon host (`ORCHESTRA_ROLE=hostd`, #448 / ADR 0013) — sidecars section (#844, B8)

This doc is the daemon's map. #456 (B1: lock, `runHostd`, `startHostServices`, `fleetHost`) adds its own sections here; **this change adds only the sidecars**.

## Sidecars in the host (#844)

Three opt-in sidecars used to die with the app window (`shutdownSubsystems`). None needs a window, so they follow the **host role**, whichever process holds it
(the app while `fleetHost` is `app`, the `hostd` role under `fleetHost: daemon`):

| Sidecar | Module (start / stop) | Gate | What runs |
|---|---|---|---|
| Bot slack (#813, ADR 0015) | `slack-host.ts` `startSlackBotHost` / `stopSlackBotHost` | `slackBot.enabled` + both tokens USABLE | the Slack process (Socket Mode), fd-3 RPC, tap on `onBroadcast('agent:event')` |
| Accès mobile (#334, ADR 0006) | `acces-mobile-host.ts` `startAccesMobileHost` / `stopAccesMobileHost` | `accesMobile.enabled` + `allowedLogin` | the phone server process, 0600 socket, fd-3 RPC |
| « Mise à jour disponible » | `claude-code-update-host.ts` `startClaudeCodeUpdate` / `stopClaudeCodeUpdate` | none (always on) | the monitor: network 6 h, installed version 30 s |

- **ONE start, ONE stop**: `src/main/host-sidecars.ts` `startHostSidecars(role)` / `stopHostSidecars()` — `index.ts` calls them (`'app'`); the daemon's
  `startHostServices` / shutdown must call the same pair with `'daemon'` (there is no other start site — pinned by `host-sidecars.test.ts`). A stop → start cycle in
  one process restarts the enabled ones (`quitting` is cleared; the update monitor is rebuilt).
- **Off ⇒ nothing**: Slack's `reconcile` and the phone's `applyAccesMobile` stop the child when the setting is off; no process, no connection.
- **Locked keyring (#460)**: Slack's start reads the DECRYPTED tokens (`getSlackTokens`), not « stored » — `slackTokenVerdict` (`shared/host-sidecars.ts`). Stored-but-undecryptable
  ⇒ no process, reason **« jetons Slack manquants »**, and a recheck every 60 s (`KEYRING_RECHECK_MS`) until the first login unlocks the keyring.
- **`orchestra bus-status`** prints a `sidecars (hosted by the app|daemon):` block (`/busStatus` → `sidecars`, `hostSidecarsView()`, `formatSidecarsLines`): slack / phone / claude update.
- **The update strip with no UI**: the monitor ticks and keeps its state (the push goes nowhere); an attaching client PULLS `claudeCodeUpdateState()`. « Mettre à jour » is the host method
  `runClaudeCodeUpdate()` (the IPC handler and #457's forwarded `claudeCodeUpdate:run` share it). There is deliberately no phone / CLI route for it (`claude-code-update-wiring.test.ts`: updating is the human's gesture).
- **Settings dialogs** (`slackBot`, `accesMobile`, …) are host methods of #457's forwarded table; Slack and the phone count as attached clients for #458.

Tests: `src/main/host-sidecars.test.ts`, `src/slack-bot/host-sidecars-slack.test.ts`, `src/acces-mobile/host-sidecars-phone.test.ts`, `src/cli/bus-status-sidecars.test.ts`
(each « criterion N » test names the ticket's acceptance line). NOT run against the real `hostd` role until #456 lands — see the PR.
