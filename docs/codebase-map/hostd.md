# The fleet host in a daemon (`ORCHESTRA_ROLE=hostd`, spec #448, ADR 0013)

One host runs at a time: the app, or the windowless daemon (`fleetHost`, #456). This doc is the map of what the daemon serves; each B ticket adds its section. Verify every `file:line` against live source.

## The fanout loop under the daemon (#845, B9)

`orchestra fanout run` is a detached command owned by a no-agent workspace (#612, `src/main/noagent-runner.ts`, `detached: true`): it outlives any host, but every decision it takes is a host op on the hooks socket (`/fanoutAcceptance` ops `live` / `order` / `end` / `review` / `start` / `release`, the vouched verbs `fanout record|choice|open-point|nominate|status`, `/identity`). With NO host those calls fail closed (`unreachable`, `[…-caller] the host could not vouch…`). With the daemon as host they are served the same as by the app, because **none of the host pieces below needs a window** (pinned by `src/main/fanout-hostd-wiring.test.ts` W1–W4: no `electron` import, no `mainWindow` / `BrowserWindow`, no `platform.hasAttachedUi|canBroadcast|isFocused` in them):

| Host piece | Where | Daemon note |
|---|---|---|
| `/noagent/start { id }` (start or confirm the command; mints + registers its session key BEFORE the process exists) | `hooks-server.ts` route → `noagent.ts` `dispatchNoAgentStart` → `noagent-runner.ts` `start` | idempotent: a live command (pid + `/proc` start ticks) is `reused`, never re-keyed |
| the no-agent restart (#640): `orchestra restart <id>` / toolbar / row | `restart-workspace.ts` → `restartNoAgent` (`shared/noagent.ts`) → the same route | a command that died is started again (new pid) |
| the vouch: `/identity` | `session-identity-host.ts` + `<ORCHESTRA_HOME>/session-keys.json` (hashes, 0600) | **the keys persist**: a cold daemon vouches the command it did not start |
| the loop's host ops (`live`, `order`, `end`, `release`, `review`, `start`, `last-answer`, `transcripts`) | `fanout-acceptance-wiring.ts` `productionDeps` → `shared/fanout-acceptance-host.ts` | `order` = the member's PROMPT through the Réveil's delivery + the Admission gate (`deliverOrderNow`, #747) |
| the Reprise's host release of a no-agent coordinator's members (#710) + the resume turn (#756) | `pause-reprise.ts` `sweepReprise` ← `pause-trap.ts` sweep; `pause-trap-host.ts` `resumeTurn` | one turn per member whose turn the Pause interrupted, never twice; recorded in the loop's journal (`pause-record`, `resume-turn`) |
| **the dead-loop reaper** (#788) | `fanout-acceptance-wiring.ts` `startFanoutLoopReaper()` (idempotent, `stopFanoutLoopReaper()`), started in the host's bus boot block (`index.ts`, after the bus opens) | a loop whose beat is older than 10 min, not paused / ended, is ended at host start then every 10 min: members archived, run closed, journal `end` (`loop-dead`, step `reaper`) |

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
