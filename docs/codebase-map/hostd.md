# hostd — the host with no window (ADR 0013) — the no-client contract (#458)

> This doc is shared by the B tickets of #448. This section is **#458**: what the host does when no client is attached. #456 (daemon role / lock) and #457 (client transport) add their own sections.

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
