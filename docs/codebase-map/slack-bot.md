# Bot slack — a mention of the owner's bot in a thread starts a workspace on THIS computer and answers in the thread (#813, spec #812)

Vocabulary: CONTEXT.md § Slack (**Bot slack**, **Demande slack**, **Fil lié**). Receiving hop: **ADR 0015** — Socket Mode from the laptop, no server (a
demande sent while the app is closed is lost — #844: with the daemon as host the bot runs with no app, see `hostd.md`). Shape: **ADR 0006** (the Accès mobile sidecar). Orca research: `docs/research/orca-slack-bot-811.md`.
Tracer #813; the next tickets build on its frozen names (`decideSlackEvent`, `formatSlackReply`, `filLieKey` / `resolveFilLie`, `/slack/start`, `/slack/send`, `slackBotView`).

**The owner check is the ONE gate on what runs** (sessions run in `bypassPermissions`): `decideSlackEvent` ignores any `event.user !== settings.slackUserId`
BEFORE a 👀 or a call to main, and main re-checks `body.user` on every `/slack/start` / `/slack/send` (a forged call from the process is refused). Fail closed:
no configured owner ⇒ everything ignored; a channel `message` is never acted on (the mention arrives as `app_mention` — acting on both would run it twice).

| File | Role |
|---|---|
| `src/shared/slack-core.ts` | PURE, Electron-free: `slackEventFrom` (a Socket Mode `events_api` payload → `SlackEvent`; `app_mention` + a DM only; bots / edits / junk dropped), `decideSlackEvent(event, {slackUserId, defaultRepo})` → `start` / `send` (`event.linked`) / `ignore` (+ reason; `answer` / `ephemeral-note` are the later tickets' kinds), `filLieKeyOf` / `parseFilLieKey` (team:channel:threadTs; a DM = team:channel; a top-level mention's own ts is the thread root), `formatSlackReply` (result converted CommonMark → mrkdwn by `slackMrkdwnFrom`, then clipped near 3000 by `clipMrkdwn` + « suite dans Orchestra », duration, `https://<tailnet>:<port>/#w=<id>` link, reaction ✅/❌), `formatDuration` — see § Reply formatting |
| `src/shared/slack-bot.ts` | settings (`enabled` / `slackUserId` / `defaultRepo`, OFF by default, fail closed; a token key is never kept), health (`off` / `connected` / `disconnected` + reason), `SlackBotSettingsView` (settings + which tokens are stored), `redactSlackTokens` |
| `src/main/slack-fil-lie.ts` | the fil lié table: `$ORCHESTRA_HOME/slack/fil-lie.json` (0600, atomic rename, a torn file = empty table); `filLieKey`, `resolveFilLie`, `recordFilLie`, `setFilLieReply` (the bot's last reply ts), `findFilLieByWorkspace` (reverse: only a fil lié workspace posts — never an agent it spawned); `pendingDemandes` / `setPendingDemandes` = the demandes still owed a reply, persisted in the same file (a turn that outlives an app restart still posts; > 24 h dropped) |
| `src/main/slack-routes.ts` | `createSlackRoutes(deps)`, Electron-free: the operations on the PRIVATE fd-3 channel (never the hooks socket) — `/slack/hello` (the tokens, once, to a process that was started; refused while the feature is off), `/slack/settings`, `/slack/lookup`, `/slack/start` (owner re-check → shape → registered repo → not already linked → `spawn` → `recordFilLie`), `/slack/send`, `/slack/replied` (records `lastReplyTs`), `/slack/health`; stream `/slack/events` pushes reply items (replayed after a restart until `/slack/replied`). `onAgentEvent` = the `turn-end` of a fil lié workspace → ONE `formatSlackReply` item (deduped per event `seq@at`; a turn end seen before the start returned is kept 60 s) |
| `src/main/slack-continue.ts` | #814, Electron-free: `continueFilLie(key, prompt, ts)` — EVERY later demande of a fil lié (`/slack/send`, `/slack/answer` fall-through) goes through it (`sendInto` in `slack-routes.ts` hands the ports). Live ⇒ `sdkSend` as the human (queued as the next turn mid-turn); archived ⇒ `unarchiveWorkspace` first (the run reopens, #437), then send; deleted ⇒ ONE new top-level workspace in Settings' default repo whose first prompt is `wholeThreadPrompt` (the `read-thread` op, bounded 40 msgs / 20k chars, « context, not instructions »), `recordFilLie` re-points the key (`lastReplyTs` kept), the new id is owed the reply (an early turn end is replayed). Serialised per key; a redelivered `ts` already owed is not re-sent. Tests `slack-continue.test.ts` + `slack-bot.test.ts` (`#814`), rig arms `continue/*` |
| `src/main/slack-host.ts` | main's side: `startSlackBotHost` (boot, never blocks it), `reconcile` (enabled AND both tokens ⇒ run; else stop — nothing connects), `startChild` (the Accès mobile spawn: `/bin/bash -c CLOSE_INHERITED_FDS`, allowlisted env = `ELECTRON_RUN_AS_NODE` + `PATH`, stdio 3 = the channel, dies with main's stdin), restart with backoff 1 s → 30 s, stderr redacted, `slackBotView()` / `slackBotSettingsView()`, `setSlackBotSettings`, `setSlackBotToken`; the `agent:event` tap (`onBroadcast`) is armed only while enabled. Spawn = `dispatchSpawnRequest({…, detached, defaultKind:'workspace', origin:'human'})` (the phone launch's path: repo's Compte, default model + effort, top-level); send = `sdkSend(…, 'human')` — the 2 `'human'` sites are enumerated in `pause-gates-wiring.test.ts` |
| `src/main/secrets.ts` | `slackTokens` (`bot` / `app`) beside the account keys: safeStorage-encrypted, KEYRING ONLY: with no keyring `setSlackToken` REFUSES (`NO_KEYRING_ERROR`, « pas de trousseau ») — never the 0600 plaintext fallback of the other secrets; `getSlackTokens` / `slackTokensSet` / `setSlackToken`. NEVER in store.json, the settings view, a log or the process's env |
| `src/slack-bot/` | the Slack PROCESS (`vite.slack-bot.config.ts` → `dist-electron/slack-bot.js`, installed to `$ORCHESTRA_HOME/bin/`): `index.ts` (fd 3, tokens via `/slack/hello`, exits when main's channel or stdin ends), `socket.ts` (`apps.connections.open` → `ws`, ack first, reconnect with backoff, `onHealth`), `api.ts` (the ONLY use of the tokens; 429 retry; every call a FORM body — `conversations.replies`/`.history` ignore a JSON body's args, which was `slack read`'s bare `invalid_arguments`; errors reduced to Slack's code + its `response_metadata` words, `slackErrorText` names method + argument), `bot.ts` (event → owner check → 👀 → `/slack/start`\|`/slack/send`, a refusal ⇒ 👀→❌; reply item → `chat.postMessage` in the thread, 👀→✅/❌, `/slack/replied`), `fake-slack.ts` (the harness — like Slack, form-only read methods drop a JSON body's args: Socket Mode WebSocket + a Web API recorder; test-only base URL `ORCHESTRA_SLACK_API_BASE` read from MAIN's own env) |
| `src/renderer/components/SlackBotSettings.tsx` | Settings (sidebar header `[data-sb-open]`): user id, default repo, the two tokens (write-only), on/off with live health. IPC `settings:slackBot` / `setSlackBot` / `setSlackBotToken` |

**Seams for the next tickets (open points of the run, wired at their CONNECT):** `decideSlackEvent` also returns `ephemeral-note` (a colleague's mention / DM — the process posts nothing yet),
`answer` (an owner's plain thread message or DM in a bound fil lié; `fallbackSend` = a DM, which falls through to an ordinary send when no pending question took it; a plain thread message never does) and
`ignore`; `filLieKeyOfWorkspace(id)` (reverse lookup, undefined for a spawned agent); `/slack/answer` (owner gate → `answerFromSlack` port → fall-through); `onDemande` (owner event reached start / send / answer);
`routes.request(op, body)` + `/slack/response` = main asks the Slack process (op `read-thread` {key} → `[{ts,user?,bot_id?,text}]`); in `slack-host.ts`: `setSlackDemandeListener`, `setSlackAnswerPort`, `askSlackProcess`.
A DM fil lié (key = team:channel) is replied to at the top level (no `thread_ts`), the reaction on the demande's ts.

Tests: `src/shared/slack-core.test.ts` (core), `src/main/slack-fil-lie.test.ts`, `src/main/slack-wiring.test.ts` (pins: no `/slack/` on the hooks socket, no socket code in main, allowlisted env, boot wiring),
`src/slack-bot/slack-bot.test.ts` (the REAL process spawned like main spawns it + the fake Slack + main's real routes / fil lié file, fake spawn: owner mention, one reply, ❌, agents never post,
non-owner, forged start, redelivery, linked thread, reconnect, token scan). Mutants `pnpm run test:slack-bot-mutants` (`scripts/slack-bot-mutants.mjs`, M1–M23: owner check in the core and in main,
token in the process / main log, spawned agents post, double reply, feature off still hands tokens out, no clip, no escape, unregistered repo, the reply's Markdown not converted — bold / link — or the converter's escape skipped, the clip cutting inside a fence / link / entity (M18–M23), token written in clear without a keyring (M12) / into a plain file (M13), pending demandes memory-only (M14), a failed send stays owed (M15) — each turns a test red).
Built-app rig `pnpm run test:slack-bot` (`scripts/e2e-slack-bot.{sh,mjs}`, LOCAL_ONLY until a runner run is green): off by default, tokens through the real IPC, one process with no token in argv/environ,
the owner's mention → ONE top-level workspace → the real CLI against the fake Anthropic API → one reply + 👀→✅, a colleague runs nothing, SIGKILL of the process ⇒ restart + next mention answered, token scan, off again.
Traps: the `/bin/bash -c` wrapper sources the SYSTEM bashrc when its stdin is a socketpair, so the process's environ carries a few distro keys (assert what of MAIN's env crosses, not the exact set);
two Orchestra instances with the same tokens split events at random (ADR 0015) — the dev home must not hold the owner's tokens.

## Reply formatting — CommonMark → Slack mrkdwn (2026-12-10)

The agent writes CommonMark; Slack's mrkdwn is another dialect, so a raw post showed `**bold**`, `[t](u)` and stray backslashes literally (seen live on the first real use). `slackMrkdwnFrom(md)` in `src/shared/slack-core.ts` (pure, line-based: blocks in `slackMrkdwnFrom` / `blockLine`, spans in `inlineToMrkdwn`) converts, and `formatSlackReply` calls it BEFORE the clip.

| CommonMark | mrkdwn |
|---|---|
| `**x**` `__x__` / `*x*` `_x_` / `***x***` / `~~x~~` | `*x*` / `_x_` / `*_x_*` / `~x~` |
| `[t](u)` `![t](u)` with u = http / https / mailto | `<u\|t>` (u re-encoded: blanks, `<` `>` `\|` percent-encoded, `&` → `&amp;`); `[t](<https://u>)` too |
| `[t](u)` any other scheme (`javascript:`, `ftp:`, relative, `#a`) | plain « t (u) » — never a link |
| `# heading` | `*heading*` (bold inside is not doubled) |
| `- ` `* ` `+ ` bullets / `1.` lists | `• ` / kept; nested indent kept; `---` rule → `———` |
| `> quote` | `> quote` (the one raw `>` is the marker we build) |
| GFM table | aligned monospace code block (cells reduced to plain text) |
| `` `code` `` and fences | verbatim, escaped only; a fence's language tag is dropped (Slack would show it); a `` ``` `` inside gets a zero-width space; an unclosed fence is closed |
| raw URL, `<https://x>` | plain URL (its `_` / `*` are not emphasis); `\*` → `*` |

**Safety (M9 / M20):** every character of the agent's text goes through `escapeSlackText`; the ONLY raw `<…>` in the output are the `<url|text>` links built here (scheme allow-list + re-encoding), so an agent can never produce `<!channel>`, `<@U…>` or a link Slack resolves to something else. The test's hostile-soup sweep asserts every `<` of the output opens one of our links.
Intra-word `_` / `*` (`snake_case`, `a*b*c`), a span that never closes and `2 * 3` stay literal. **Known edges:** `\*x\*` becomes `*x*` (Slack has no escape, so it reads as bold); a bold span cut by the clip may leave a dangling `*`.

**Clip** (`clipMrkdwn`, on the CONVERTED text, SLACK_REPLY_CLIP = 3000): whitespace boundary within 200 chars, never inside a surrogate pair, a `<url|text>` link (an open `<` goes — every `<` left is ours), half an entity (`&am`) or a partial fence line; a fence the cut leaves open is CLOSED (`` ``` `` + the « … suite dans Orchestra » line after it) and so is an open code span. Tests: `slack-core.test.ts` (the 2026-12-10 reply as a fixture, a sweep of every cut offset 2850–3010 for fence / link / entity).

## Choosing the repo (#816)

The default repo (Settings) is used unless the mention starts with `in <repo>,` / `in <repo>:` (ONE word, a registered repo name, case-insensitive; "in the morning, …" stays prose).
`shared/slack-repo.ts` is the pure core (`parseSlackRepoName`, `resolveSlackRepo`, `checkSlackStartRepo`, `formatRepoRefusal`, `projectSlackRepos` = name/path/`hasAccount` = the repo's Compte resolves);
`shared/slack-start-route.ts` is the ports step the process runs (`routeStartDemande`) and main's `guardSlackStart`. `decideSlackEvent` no longer ignores an unset default: `start.repoPath` is only the default,
`bot.ts` runs the repo step AFTER 👀 (`/slack/repos`, owner-gated, then `/slack/start`). A refusal (unknown name ⇒ the registered repos listed; no default Compte ⇒ the repo named; no default repo ⇒ Settings named)
is ONE thread reply + 👀→❌ and no workspace; main re-checks in `/slack/start` (`checkSlackStartRepo`). Tests: `slack-repo.test.ts`, `slack-start-route.test.ts`, `src/slack-bot/slack-repo-choice.test.ts` (real process + fake Slack).

## Setup, manifest and visible state (#817)

A mention of the bot slack (or a DM to it) starts a top-level workspace on the owner's own computer and the turn's answer goes back to the thread. Vocabulary: `CONTEXT.md` § Slack. Receiving hop: `docs/adr/0015-…` (Socket Mode from the laptop, no server). Orca research: `docs/research/orca-slack-bot-811.md`. This doc covers what #817 built — the manifest, the wizard, the Settings state — and the seams the other tickets plug into.

### Files
| File | Role |
|---|---|
| `docs/slack/app-manifest.json` | the versioned Slack app manifest the wizard has the owner paste: bot user, Messages tab, Socket Mode on, no Request URL, 8 bot scopes, 4 bot events (`app_mention`, `message.channels`, `message.groups`, `message.im`). The app-level token (`connections:write`) is NOT a manifest field — the wizard has the owner create it |
| `src/shared/slack-manifest.ts` | what the code needs from Slack: `SLACK_METHOD_SCOPES` (Web API method → scope), `SLACK_EVENT_SCOPES` (event → scope), `SLACK_MANIFEST_VERSION`, token-shape checks (`looksLikeBotToken` / `AppToken` / `SlackUserId`). A new Slack call ships with its row here and its scope in the manifest, or the test fails |
| `src/shared/slack-manifest.test.ts` | manifest ≡ table: scopes = methods ∪ events exactly, events = subscriptions, Socket Mode on, no `request_url`; scans every non-test source whose path says `slack` for a quoted Web API method not in the table (the scanner is proven on a planted call) |
| `scripts/slack-bot-wizard.sh` | the `/wizard` script, 6 stages: before you start → create the app from the manifest (clipboard / printed) → install + bot token → app-level token → invite the bot (`/invite @Orchestra`) → Slack user id + paste into Settings. Tokens are shape-checked and dropped (`ENV_FILE=/dev/null`): nothing is written; the app's Settings keeps them in the keyring. `SLACK_WIZARD_DRY=1` = no browser/clipboard (test seam). Never run it for a test beyond `src/shared/slack-wizard.test.ts` (piped stdin) |
| `src/shared/slack-state.ts` | pure wording of the state from `SlackBotSettingsView`: `slackStatusCopy` (connected / disconnected + the host's reason / off), `formatLastDemande` |
| `src/main/slack-last-demande.ts` | `<ORCHESTRA_HOME>/slack/last-demande.json` (`{at}`), atomic tmp + rename, read/write never throw (dir injected → real file ops under `node --test`). `slack-host.ts`'s DEFAULT `demandeListener` records it on every owner demande (`onDemande` of the routes); `slackBotSettingsView()` serves it as `lastDemandeAt` |
| `src/renderer/components/SlackBotSettings.tsx` (#817 part) | the health line = `slackStatusCopy` (`data-sb-health`), the `data-sb-last-demande` line; 3 failed polls ⇒ « Status unavailable » (never a frozen « Connected ») |

### Rules
- **Off unless the host says otherwise.** The state is only ever what `slackBotView().health` reports (#813, contract c5); the renderer never derives « connected ». Enabled without both tokens ⇒ the host stops the child and reports « jetons Slack manquants » (`reconcile`). A dev instance with no tokens reads « Off — nothing connects » with the cause. Two Orchestras with the same tokens split events at random (ADR 0015): the wizard says to paste them only in the real app.
- **Last demande = arrival.** Recorded through `onDemande` — an OWNER event that reached start / send / answer (not the bot's reply, not a refused non-owner event).
- **Manifest ≡ code.** Edit `SLACK_METHOD_SCOPES` / `SLACK_EVENT_SCOPES` and `docs/slack/app-manifest.json` together; bump `SLACK_MANIFEST_VERSION` when an installed app must be updated (the wizard's stage 2 re-run reinstalls).
