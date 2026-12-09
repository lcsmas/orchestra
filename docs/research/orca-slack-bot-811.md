# How Orca's Slack bots work, and what Orchestra can reuse (#811)

Compiled 2026-12-09 for [#811](https://github.com/lcsmas/orchestra/issues/811) ("Slack bot: a mention in a thread starts an
agent on my computer, and it answers in the thread"). Companion to [`orca-linux-cannibalize.md`](orca-linux-cannibalize.md).

**Pinned shas** (all read this session):

| Repo | sha | date |
|---|---|---|
| [stablyai/orca](https://github.com/stablyai/orca) (shallow clone, depth 100, read only, nothing installed or executed) | `decedf761654564b1912016e0bfb5ce8e4bd0e51` | 2026-12-09T14:49:28Z |
| Orchestra (this repo) | `be375331` (v0.5.418) | — |

Orca anchors below are `path:line` at `decedf76`. Slack facts are cited to docs.slack.dev pages fetched on 2026-12-09.

Tags: **VERIFIED** = I read the file or doc page this session. **INFERRED** = my reasoning, not stated by a source.
**UNVERIFIED** = not readable from public sources (usually: it lives in Orca's closed cloud service).

---

## Short answer

- **The Slack receiver is NOT public.** **VERIFIED.** `cloud/README.md:31-34` says it outright: `packages/connector-contract` is
  "the wire contract between Orca and the connector service, which receives Slack, Linear and GitHub events for signed-in
  Orcas. The hosted service is run by Orca and is not in this repository; Orca talks to it only through this contract."
  Deployment config lives in the private `stablyai/orca-cloud` repo (`cloud/README.md:30`, `:68-71`). A grep of the whole
  clone (`*.ts`, `*.tsx`, `*.js`, `*.json`, excluding i18n) for `slack.com/api`, `chat.postMessage`, `conversations.replies`,
  `apps.manifest`, `url_verification`, `events_api`, `x-slack` returns **zero** hits; `app_mention` appears only in a comment
  (`src/shared/connectors/slack-mirror-default.ts:9`); no Socket Mode code (`xapp-` appears only in secret-redaction regexes,
  `src/shared/bots/bot-text-scan.ts:13`). So the public repo never talks to Slack at all: every Slack call (receive event,
  verify signature, read thread, post reply, create app) is in the closed service.
- **What IS public:** the desktop side (poll client, delivery → chat, prompt building, reply events) and the wire contract
  (`cloud/packages/connector-contract/src/`), plus a small "wake" Cloudflare Worker (`cloud/apps/connector-wake/`) that only
  tells a machine "poll now". `relay*` and `push` apps are the phone relay / mobile push, unrelated to Slack.
- **Orchestra can reuse ideas and the contract's shapes (MIT), not a working Slack backend.** The hop that matters most for
  #811 — Slack → something that receives the event and hands it to the laptop — has to be built or replaced (Socket Mode
  from the laptop, a relay, or an always-on server; §7).

---

## 1. The path of a mention

| # | Hop | Where | Public? |
|---|---|---|---|
| 1 | A person writes `@bot …` in a channel/thread | Slack sends `app_mention` (scope `app_mentions.read`; not sent for DMs — those come as `message.im`) ([app_mention](https://docs.slack.dev/reference/events/app_mention)) | Slack |
| 2 | Event received, signature verified, who-can-ask checked, thread context read, delivery queued | "connector service" at `https://connector.orca.dev` (`src/main/connector-cloud/connector-origin.ts:5`) | **Closed** (`cloud/README.md:31-34`). Receive mechanism (Events API HTTP vs Socket Mode) is **UNVERIFIED**; per-bot apps created with `apps.manifest.create` return a `signing_secret` ([apps.manifest.create](https://docs.slack.dev/reference/methods/apps.manifest.create)) so Events API over HTTPS is the likely one — **INFERRED** |
| 3 | Cloud nudges the machine | `cloud/apps/connector-wake` Worker: `POST /__admin/wake` from the "connector publisher" → `{"type":"wake"}` frame on the desktop's outbound WebSocket `GET /v1/connector/wake` (`cloud/apps/connector-wake/src/index.ts:1-4`; frames `cloud/packages/connector-contract/src/wake-messages.ts:3-21`). The socket "only says poll now" (`wake-messages.ts:3`) | Public (Worker code); the publisher that calls it is closed |
| 4 | Machine pulls work | Long-poll `POST /v1/connector/poll` with a 5-minute bearer "connector token" minted for (user, machine) (`connector-endpoints.ts:3-8`); poll held up to 50–70 s (`connector-limits.ts:9-11`); `src/main/connector-cloud/connector-poll-client.ts:223-233`. Without a wake offer the machine just long-polls (`wake-messages.ts:4`) | Public (client) |
| 5 | Delivery → agent chat | `dispatchDelivery` (`src/main/connector-cloud/connector-deliveries.ts:95`): `start` → `seam.start(...)` (`:229-251`), `send` → `seam.send(...)` (`:253-271`); acks `received` / `done` to `/v1/connector/acks` (`delivery-messages.ts:317-333`) | Public |
| 6 | Agent turn ends → reply | Machine posts a `reply` event to `/v1/connector/events` with `prose`, `outcome`, `tookMs`, PR `links` (`event-messages.ts:118-144`) | Public (contract + client) |
| 7 | Reply rendered into the Slack thread | Cloud posts as the bot's own Slack app | **Closed** |

**Nothing reaches in to the computer** (VERIFIED, `docs/site/content/docs/bots/connectors.mdx:56-58`; `security.mdx:17`).

## 2. Thread ↔ session, context, reply format

- **One chat per (thread, bot).** A Slack conversation's id is `T:C:thread_ts:UBOT` for a thread, `T:D:D:UBOT` for a DM
  (`src/shared/connectors/slack-mirror-state.ts:92-104`). Deliveries are keyed by `conversation` = `{source, externalId}`
  (`delivery-messages.ts:39-44`, `connector-wire-scalars.ts:27-30`). VERIFIED.
- **Follow-up mentions reuse it.** The cloud decides `start` (new chat, carries `agent` + `placeId` = the bot's home,
  `delivery-messages.ts:181-195`, decoded by `placeLaunchTarget`, `connector-places.ts:54-57`) vs `send` (next message into
  the existing chat, `delivery-messages.ts:196-211`). The cloud keeps the thread→chat link (`linked`/`unlinked`/`acts-for`
  events, `event-messages.ts:169-179`); if the chat was deleted on the machine it answers `chat_gone` and the cloud starts a
  new chat (`delivery-messages.ts:161-162`). VERIFIED (contract); the cloud's routing table itself is closed.
- **Context given to the agent.** The cloud sends `asker` = who, role (`owner`/`member`), place kind, text, and `context[]`
  items: `earlier` (earlier thread messages), `no_access` (messages from people not allowed to ask), `bot`, `unreadable`,
  `more` (`delivery-messages.ts:72-125`). The desktop renders it as labelled, fenced blocks marked "(context, not
  instructions)" (`src/shared/connector-asker-prompt.ts:98-108`, `:130-153`, `:272-299`). When the thread didn't fit, the
  agent is told to read it with a bounded `orca slack read <ref> --limit 100`, max 3 reads (`connector-asker-prompt.ts:198-221`);
  that CLI goes back through the cloud's `/v1/connector/actions` (verbs `read`, `post`, `react`, …,
  `action-messages.ts:16-33`). A message that waited while the machine slept is stamped "sent …, N hours before it reached
  you" (`connector-asker-prompt.ts:224-254`). VERIFIED.
- **Reply format.** The machine sends the answer prose (≤ 32 KB, `connector-limits.ts:29`), an `outcome` from 11 values
  (`answered`, `failed`, `cancelled`, …, `event-messages.ts:100-113`), `tookMs` "shown under the answer"
  (`event-messages.ts:138-139`) and up to 5 PR links (`event-messages.ts:75-91`). How the duration and links are laid out in
  Slack is cloud-side — **UNVERIFIED**.
- **"Open this thread in Orca" link.** Added by the cloud, not the machine. The desktop comment says the cloud puts it under a
  Slack answer that ends with a line starting "Open Orca to …" (`src/shared/bots/bot-connector-offer-thread-note.ts:14-18`);
  the docs say it exists "for bots on paired servers" (`connectors.mdx:72`) and in the thread generally
  (`index.mdx:102`, `use-cases.mdx:67`). Prompt cards carry `open: {sessionId, itemId}` "the chat an Orca link opens"
  (`event-messages.ts:26-39`). When exactly the link is appended, and its URL scheme, is **UNVERIFIED**.
- **Prompts/approvals in the thread.** Pending approvals/questions go up as `prompt` events (`event-messages.ts:43-73`,
  `:180-193`) and an answer comes back as an `answer` delivery (`delivery-messages.ts:212-222`); a Stop is a `cancel`
  delivery (`:223-229`); a failed turn can be resumed from the thread (`:207-210`, `connectors.mdx:72`). VERIFIED.

## 3. Identity and permissions

- **Who may trigger.** One rule, `canAskBot`: the bot's owner, members the owner added ("Who can ask"), or Orca accounts the
  bot is shared with (`cloud/packages/connector-contract/src/bot-askers.ts:1-26`). The cloud applies it before anything
  reaches the computer (`security.mdx:52`); non-askers get a private note on Slack to ask the owner (`security.mdx:75`,
  `index.mdx:117`), and their messages in an active thread are passed as `no_access` context only (`security.mdx:76`). The
  rule is public; the enforcement point is closed. VERIFIED (rule + docs).
- **Bound to whose computer.** A bot lives in a folder on ONE computer (`index.mdx:13`, `security.mdx:15`); the machine
  sends its bots in its `hello` (`connector-endpoints.ts:7`, `:24-25`) and polls with a token for (user, machine id)
  (`connector-endpoints.ts:3-5`). **Note the model differs from #811:** a member's request runs on the *owner's* computer
  with the *owner's* access (`security.mdx:73-74`). Orca does not route a mention to the mentioner's own machine; each person
  has their own bot (their own Slack app) for that. VERIFIED (docs).
- **Session permissions.** A bot chat starts in the user's chat permission setting; Orca's default is **Full access**
  (`security.mdx:38`); modes are `ask | accept-edits | auto | full-access`
  (`src/shared/agent-launch/permissions/agent-chat-permission-mode.ts:15`). Docs recommend "Ask for approval" for bots others
  can ask (`security.mdx:40`); whoever asked can approve (`security.mdx:44`). Guardrails such as "merge only when asked" are
  prompt rules, not enforced (`security.mdx:59-67`). VERIFIED.

## 4. Offline / asleep

- A person's `start`/`send` waits **24 h** for the machine, then "expires unreached" (`connector-limits.ts:4-6`, `:17-19`;
  docs `connectors.mdx:58`, `index.mdx:89-95`). Answers/cancels live 5 min (`connector-limits.ts:16-17`). VERIFIED.
- On reconnect the first poll lists unsettled deliveries (`delivery-messages.ts:290-293`); the agent is told how long the
  message waited (§2). VERIFIED.
- **What the bot says in Slack while the machine is away**, and on 24 h expiry: cloud-side, **UNVERIFIED**. The docs'
  mitigation is "run it on a server you've paired with Orca and keep that server awake" (`index.mdx:89-95`).

## 5. One Slack app per bot, created by Orca Cloud

- **Per bot, not per team.** "Each bot gets its own Slack app" (`connectors.mdx:62`). VERIFIED.
- **How.** The user pastes a Slack **App Configuration Token refresh token** (`xoxe-…`) once per workspace
  (`connectors.mdx:64-70`); the contract says it is "spent at once and never stored"
  (`slack-grant-messages.ts:3-7`) while the docs say Orca Cloud keeps one encrypted token per account+workspace
  (`security.mdx:18`, `connectors.mdx:70`) — **INFERRED** reconciliation: the refresh token is exchanged immediately via
  `tooling.tokens.rotate` and the *rotated* grant is what's stored. Then `POST /v1/connector/bots/<id>/slack/apps` creates the
  app and returns `appId` + Slack's `authorizeUrl` (30-min install link) (`connector-endpoints.ts:18-21`,
  `slack-bot-messages.ts:5-17`); states `not_created → created → installed`, with `updateNeeded` when the cloud's manifest
  gained scopes/events (`slack-bot-messages.ts:22-51`). The `apps.manifest.create` call itself is closed (**INFERRED** from
  the response shape matching Slack's `oauth_authorize_url`).
- **Slack facts behind it** (VERIFIED, [app manifests](https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests)):
  config tokens are per user + workspace (not per app), expire after 12 h, and are rotated with `tooling.tokens.rotate` using
  the refresh token; generating one adds the "Slack Tooling Tokens Vendor" app to the workspace. `apps.manifest.create` needs
  that token (scope `app_configurations:write`), returns `app_id`, `client_id`, `client_secret`, `signing_secret` and an
  `oauth_authorize_url`, Tier 2 ([apps.manifest.create](https://docs.slack.dev/reference/methods/apps.manifest.create)).
- A workspace that requires admin approval holds the bot until an admin approves (`connectors.mdx:70`, `index.mdx:113`).

## 6. Slack-side facts for Orchestra's options (docs.slack.dev, VERIFIED)

- **Socket Mode** ([using Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode)): no public Request URL;
  the app calls `apps.connections.open` with an **app-level token** (`xapp-`, scope `connections:write` —
  [scope](https://docs.slack.dev/reference/scopes/connections.write), [method](https://docs.slack.dev/reference/methods/apps.connections.open))
  to get a `wss://` URL; up to **10** concurrent connections, each payload to any one of them; every envelope must be acked by
  `envelope_id`. Socket Mode apps are **not allowed in the public Slack Marketplace**. The page says you "may lose events"
  while no connection is up; it states no queue for a disconnected app — durability while the laptop sleeps is therefore
  **UNVERIFIED / assume none** (INFERRED: Slack's retries below are the only redelivery).
- **Events API over HTTP** ([Events API](https://docs.slack.dev/apis/events-api/)): a public endpoint answering 2xx within
  **3 s**; failures retried 3 times (≈ immediately, +1 min, +5 min) with `x-slack-retry-num`/`x-slack-retry-reason`;
  optional "Delayed Events" adds hourly retries for 24 h; >95 % failures over 60 min disables subscriptions (apps under
  1,000 events/h are exempt). Requests are signed: `v0=HMAC-SHA256(signing_secret, "v0:"+timestamp+":"+raw_body)` in
  `X-Slack-Signature`, reject if timestamp is > 5 min off
  ([verifying requests](https://docs.slack.dev/authentication/verifying-requests-from-slack)).
- **`app_mention`**: needs `app_mentions.read` and a bot user; not fired in DMs; not fired where the app isn't a member unless
  someone invites it ([app_mention](https://docs.slack.dev/reference/events/app_mention)).
- **Distribution** ([distribution](https://docs.slack.dev/distribution/)): an undistributed app lives in one workspace, gets
  one bot token and the full capability set; installing in other workspaces needs OAuth and makes it "unlisted", where
  `conversations.replies`/`history` drop to Tier 1 with 15 messages per request (installs after 2025-05-29). Workspaces may
  require admin approval for any install. For one team in one workspace, an internal (undistributed) app avoids those limits.

## 7. Reuse table and build-vs-borrow options

| Orca component | Path | Verdict for Orchestra |
|---|---|---|
| Slack event receiver, signature check, who-can-ask enforcement, thread reader, reply poster, app creator | private `stablyai/orca-cloud` / connector.orca.dev | **Closed — unavailable** |
| Wire contract (deliveries, acks, reply events, limits, `canAskBot`) | `cloud/packages/connector-contract/src/` | **Adapt** (MIT): good shapes for a host-side queue — `start`/`send`/`answer`/`cancel`, received/done acks, `tookMs`, 24 h wait, context items. Zod schemas; far larger than #811 needs (shares, Discord, Linear, triggers) |
| Wake Worker | `cloud/apps/connector-wake/` | **Rewrite or skip**: Cloudflare Durable Object + JWT; only needed if Orchestra runs a relay |
| Desktop poll/ack client | `src/main/connector-cloud/connector-poll-client.ts`, `connector-deliveries.ts` | **Adapt as pattern** (outbound long-poll + idempotent receipts); tied to Orca's runtime/seam types |
| Prompt builder (labelled fenced context, "context, not instructions", waited-for line, bounded thread read) | `src/shared/connector-asker-prompt.ts` | **Reuse almost as-is** (pure functions, MIT) — swap `orca slack read` for Orchestra's own command |
| Slack place parsing / thread URL | `src/shared/connectors/slack-mirror-state.ts:92-113` | **Reuse as-is** (tiny, pure) |
| Per-bot Slack app via config token | contract only (`slack-grant-messages.ts`, `slack-bot-messages.ts`) | **Rewrite** (the Slack calls are closed; `apps.manifest.create` + `tooling.tokens.rotate` are public Slack APIs) |
| Permission modes / approval round-trip to Slack | `event-messages.ts:43-73`, `delivery-messages.ts:212-229` | **Adapt** to Orchestra's AskUserQuestion / permission dialog |

**Options for the receiving hop** (facts only; the human decides):

| Option | Needs | Laptop asleep | Public URL | Notes |
|---|---|---|---|---|
| A. Socket Mode from each laptop (Orchestra main opens the WebSocket) | One Slack app per person (each needs its own app-level token), or one shared app whose events go to any of ≤ 10 connections | Events arrive only while connected; Slack's docs promise no queue (§6) — mentions made while asleep are likely lost; nobody is online to answer "offline" | None | Simplest; no server; cannot be listed in the Marketplace (irrelevant for internal use). With one shared app, every laptop receives every mention and must filter by the mentioner — INFERRED |
| B. Always-on server of our own (Events API or Socket Mode) + laptops connect out to it | A host to run (VPS / existing box), queue + auth between server and laptops | Server queues (Orca's choice: 24 h) and can answer "your computer is offline" in the thread | Yes for Events API (HTTPS + signature check); none if the server itself uses Socket Mode | Same shape as Orca Cloud; one team app possible; the server holds the bot token |
| C. Reuse Orchestra's existing tailnet surface (the Accès mobile sidecar behind `tailscale serve`) | Slack can't reach a tailnet address; `tailscale funnel` would be needed for Events API — UNVERIFIED for this repo | Same as A unless the box is always on | Funnel = public | Only plausible on an always-on machine (B in disguise) |

## Where it plugs into Orchestra (brief)

- **Network edge:** follow ADR 0006's pattern — a separate process owns network code, main exposes operations only over a
  private channel (`docs/codebase-map/acces-mobile.md`; `src/main/acces-mobile-routes.ts` already has `/mobile/launch` `:81`,
  `/mobile/send` `:110`, `/mobile/answer` `:127`, `/mobile/interrupt` `:141`, `/mobile/conversation` + `/mobile/stream`
  `:84`, `:158`). A Slack connector needs the same four verbs: start a session, send into it, answer a prompt, stop it — plus
  "turn ended → text + duration" from the feed (`src/main/acces-mobile-feed-core.ts`).
- **Session creation:** `createWorkspace` (`src/main/workspaces.ts:354`) / `dispatchSpawnRequest` (`src/main/workspaces.ts:1505`, `/spawn`,
  `docs/codebase-map/workspaces.md` § routes) — a thread maps to one workspace keyed by `team:channel:thread_ts` (Orca's key,
  §2); whether that's a new workspace per thread or one fixed "Slack" workspace is #811's open question.
- **Identity:** the mentioner's Slack user id must equal the laptop owner's configured id before anything runs (#811 "a mention
  by another person does not run anything on my computer") — stricter than Orca, whose members run on the owner's machine.
