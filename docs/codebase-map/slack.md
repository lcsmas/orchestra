# Bot Slack — setup, manifest and visible state (#817, spec #812, ADR 0015)

A mention of the bot slack (or a DM to it) starts a top-level workspace on the owner's own computer and the turn's answer goes back to the thread. Vocabulary: `CONTEXT.md` § Slack. Receiving hop: `docs/adr/0015-…` (Socket Mode from the laptop, no server). Orca research: `docs/research/orca-slack-bot-811.md`. This doc covers what #817 built — the manifest, the wizard, the Settings state — and the seams the other tickets plug into.

## Files
| File | Role |
|---|---|
| `docs/slack/app-manifest.json` | the versioned Slack app manifest the wizard has the owner paste: bot user, Messages tab, Socket Mode on, no Request URL, 8 bot scopes, 4 bot events (`app_mention`, `message.channels`, `message.groups`, `message.im`). The app-level token (`connections:write`) is NOT a manifest field — the wizard has the owner create it |
| `src/shared/slack-manifest.ts` | what the code needs from Slack: `SLACK_METHOD_SCOPES` (Web API method → scope), `SLACK_EVENT_SCOPES` (event → scope), `SLACK_MANIFEST_VERSION`, token-shape checks (`looksLikeBotToken` / `AppToken` / `SlackUserId`). A new Slack call ships with its row here and its scope in the manifest, or the test fails |
| `src/shared/slack-manifest.test.ts` | manifest ≡ table: scopes = methods ∪ events exactly, events = subscriptions, Socket Mode on, no `request_url`; scans every non-test source whose path says `slack` for a quoted Web API method not in the table (the scanner is proven on a planted call) |
| `scripts/slack-bot-wizard.sh` | the `/wizard` script, 6 stages: before you start → create the app from the manifest (clipboard / printed) → install + bot token → app-level token → invite the bot (`/invite @Orchestra`) → Slack user id + paste into Settings. Tokens are shape-checked and dropped (`ENV_FILE=/dev/null`): nothing is written; the app's Settings keeps them in the keyring. `SLACK_WIZARD_DRY=1` = no browser/clipboard (test seam). Never run it for a test beyond `src/shared/slack-wizard.test.ts` (piped stdin) |
| `src/shared/slack-state.ts` | pure wording of the state: `SlackBotView` (the part of the host's `slackBotView()` Settings reads), `SlackStatus` = view + `lastDemandeAt`, `slackStatusCopy` (connected / disconnected + reason / off + which cause), `formatLastDemande`, `SLACK_VIEW_UNREPORTED` (host not started ⇒ off, never connected) |
| `src/main/slack-status.ts` | `slackStatus()` = the bound host view + the last demande; `bindSlackBotView(fn)` binds `slackBotView` of `slack-host.ts` (#813); a view source that throws reads `disconnected` with the reason; `recordSlackDemande(at)` |
| `src/main/slack-last-demande.ts` | `<ORCHESTRA_HOME>/slack/last-demande.json` (`{at}`), atomic tmp + rename, read/write never throw (dir injected → real file ops under `node --test`) |
| `src/renderer/components/SlackSettings.tsx` | the « Bot Slack » panel (sidebar header, `data-slack-open`): `data-slack-state` (ok/bad/off), `data-slack-reason`, `data-slack-last-demande`; polls `settings:slackStatus` every 2 s; read-only, no token ever reaches the renderer |
| IPC | `settings:slackStatus` — `api-handlers.ts` channel map + handler, `preload/index.ts`, `OrchestraAPI.slackStatus` in `shared/ipc.ts`; wiring pinned by `src/main/slack-settings-wiring.test.ts` |

## Rules this doc pins
- **Off unless the host says otherwise.** The state is only ever what `slackBotView().health` reports (#813, contract c5); the renderer never derives « connected ». A dev instance with no tokens reads « Off — nothing connects » with the cause. Two Orchestras with the same tokens split events at random (ADR 0015): the wizard says to paste them only in the real app.
- **Last demande = arrival.** `recordSlackDemande()` must be called by main when an OWNER event reaches `/slack/start` or `/slack/send` (not on the bot's reply, not on a refused non-owner event).
- **Manifest ≡ code.** Edit `SLACK_METHOD_SCOPES` / `SLACK_EVENT_SCOPES` and `docs/slack/app-manifest.json` together; bump `SLACK_MANIFEST_VERSION` when an installed app must be updated (the wizard's stage 2 re-run reinstalls).

## Seams owned by other tickets (names frozen in the run, files land with them)
`slack-core.ts` in shared/ (`decideSlackEvent`, `formatSlackReply`) · `slack-fil-lie.ts` in main/ (`filLieKey`, `resolveFilLie`, `recordFilLie`, `setFilLieReply`) · `slack-routes.ts` in main/ (`POST /slack/start`, `/slack/send` on the private fd-3 channel) · `slack-host.ts` in main/ (`slackBotView`, supervision + backoff) — #813. Update this doc's table when they land.
