# Feature report (#1044, tracer #1045)

Which features are used, by whom, which fail — counted on this computer only; no off switch, nothing sent. Read with `orchestra feature report [--feature <id|name>] [--verdict <name>] [--json]`.

| Piece | Where |
|---|---|
| The 56 features (53 of the spec, « Insights » and Neovim removed, + Écoute Slack, #1075, + T'attend, #1135, + Remote machines, ADR 0021) and their parts (`act` / `background` / plumbing), `partOf(surface, name)` | `src/shared/feature-catalogue.ts` |
| Store rows → report (7 / 30 / 90 days, by source, durations, gaps) | `src/shared/feature-report.ts` |
| Verdicts (#1049): `judgeFeature` (the rules) and `buildJudgedReport` (report rows → facts) | `src/shared/feature-verdicts.ts` |
| The verdict flow (one test per criterion, days shifted by a clock preload) | `scripts/feature-verdicts-flow.mjs`, `src/cli/feature-verdicts-rig.test.ts` |
| The store: `recordUse` / `recordAbandon` / `readFeatureRows` / `openFeatureStore` | `src/main/feature-store.ts` |
| #1137: the judge's figures under « T'attend » (`judge` per window; its own table `judge_figures`) | `src/shared/wait-figures.ts`, `docs/codebase-map/human-waits.md` |
| The CLI counter (source, outcome, duration) | `src/cli/feature-count.ts`, started and finished by `runCli` (`src/cli/index.ts`) |
| The window counter (app process only) | `src/shared/window-usage.ts`, `src/main/window-usage-host.ts`; details in `renderer-ipc-ui.md` § Window usage counting |
| The verb | `src/cli/feature-cmd.ts` (reads the file: works with the host down) |
| `feature import` (#1050): the run, the transcripts, one line of one, the shell words | `src/cli/feature-import.ts`, `src/cli/feature-transcripts.ts`, `src/shared/feature-import.ts`, `src/shared/shell-commands.ts`; one test per criterion `src/cli/feature-import-rig.test.ts` |
| The composed flow (one test per criterion) | `scripts/feature-report-flow.mjs`, `src/cli/feature-report-rig.test.ts` |

## Rules a change must keep

- **Every member has a part.** `feature-catalogue.test.ts` reads the host / frontend method lists, the CLI registry, the verb routes, the legacy verb parsers and the phone / Slack route files; a new one is red until the catalogue names it. A method that serves both a gesture and a refresh is `background`, and the window reports the gesture itself. A mécanisme (45–55) has no `act` part.
- **Counted once, where the act starts.** The CLI counts in `runCli`. Neither `/call` nor the handler counts; a window / phone / Slack counter therefore sits at that entry, never in a shared handler.
- **Nothing a caller typed is stored**: day, feature id, catalogue part name, enums, a duration bucket. `recordUse` drops a feature or part the catalogue does not declare.
- **Counting never breaks a feature**: `record*` never throws; a failed write adds its day to `<ORCHESTRA_HOME>/feature-gaps.log` (once a day). The store is `<ORCHESTRA_HOME>/feature-usage.sqlite` (not `bus.sqlite`), schema versioned by `user_version` (append to `MIGRATIONS`), rows older than 365 days dropped on open.
- **A test run never counts in the real home**: `writeFeatureStore` drops a write to `~/.orchestra` when `NODE_TEST_CONTEXT` is set and `ORCHESTRA_HOME` is not (many CLI tests pass none).
- `counted_since` is seeded the first time a store sees an `act` part (or a window gesture's part) on a `COUNTED_SURFACES` surface (or a real emploi); a feature nothing counts yet reads « not counted yet ». A ticket that starts counting a surface adds it there. Rebuilt rows (no outcome, no duration) never move it.
- The window re-calls `browserDesignArm` by itself: it is `background`, and the window reports that gesture itself. `jumpPalette` names a gesture that calls no method (#1046).

## CLI specifics

- Source: no workspace id in the env = `human`; one = `agent`; `ORCHESTRA_BOUCLE_WS` equal to it (set by the host on a no-agent command, inherited by the verbs it runs) = `host`.
- A generated hook script that runs `orchestra` sets `ORCHESTRA_FROM_HOOK=1` on that call: not counted. A new such script must do the same.
- Outcome: exit 0 = ok; a refusal (usage, host said no, a handler's own plain `throw`, exit 2 / 4) = refused; something broke (`thrownIsRefusal` false → `failed: true`, unreachable host, unopenable bus, unexpected error) = failed. `workspace verify-landed` exit 2, `fanout run` exit 3 and an expired `agent wait --timeout` are answers (ok).
- Socket routes that catch a throw and answer `{ok:false}` add `brokeFlag(e)`; a new one must too, else a breakage reads « refused ». `watch` / `agent wait` mark their own refusals (`WatchCmdIo.refused`).
- `watch` is one emploi whatever its spelling, for the first word that names a feature; `watch all` and plumbing pushes are not counted.
- `settings get|set|clear <key>` counts as the registry verb of the key's method (`settings set bloc-html` → `settings set-bloc-html`); `settings list` is plumbing.
- No duration for the verbs that wait by design (`WAITS_BY_DESIGN`, every `watch`, `browser wait` — counted as `browser *`).
- Help requests and unknown commands are not counted.

## Verdicts (#1049)

First match: `safety-net`, `improve`, `too-early`, `remove-candidate`, `ok`; each row carries `verdict` + `rule`.

- `improve`: refused + failed strictly over 20 % of 10+ emplois in 90 days (mécanisme: no-effect over effect + no-effect, pending / unknown left out), or a 30-day median above 1 s and doubled against the 30 days before. « Doubled » compares histogram buckets (4 apart): the bucket medians are rounded, and resolve no finer than about ±10 %.
- The 30 days before = the same `buildFeatureReport` as of `now - 30d`; a change that stops bounding its windows by `now` breaks the rule.
- `too-early`: under 90 days since `countedSince` (null = never counted), a gap day inside the 90, or an unreadable store.
- A rebuilt emploi in the window blocks `remove-candidate` but never enters the clock or the rate; abandons count for neither.

## Phone and Slack specifics (#1047)

- Counter: `src/main/feature-remote.ts`, at the entry (`mobileRpcHandlers.call`, `createSlackRoutes`). An `act` part counts one emploi of its feature AND one of `mobile-access` / `slack-bot`, source human.
- Outcome: `{ok:false}` = refused, or failed when it carries `failed` (`brokeFlag`); a throw follows `thrownIsRefusal`. A workspace created but not started is failed.
- Rewind abandon (phone): the page sends `/api/rewind-cancel`, another preview replaces the pending one, or 30 min pass. A Slack demande refused at the repo step is reported on `/slack/refused`.
- A refusal the phone server makes itself (400 / 413 / 415 / 429) is counted refused through `/mobile/refused` (operation name only). Tests: `src/main/feature-remote-phone.test.ts`, `src/slack-bot/slack-feature-count.test.ts`.


## Import of past agent commands (#1050)

- Read: `<configDir>/projects/**/*.jsonl` of the default login dir, `$CLAUDE_CONFIG_DIR` and every account in the app's `store.json`; `Bash` / `Monitor` tool calls only. Nothing exists for the window, phone or Slack.
- A run is a command word `orchestra` in the shell's sense: a quoted string (`ssh '…'`, `bash -c '…'`) or a heredoc body is never one, `$(…)` and backticks are.
- Named like a live one: old names are rewritten (`todaysArgv`, from `VERB_ROUTES`), then `commandName` + `partOf`; only `act` parts.
- Source `agent`, `rebuilt`, no outcome or duration (a call the human denied counts too). A day `>= countedSince(feature)` is never imported.
- Once per tool call id (`imported_runs`, a feature-store migration): forks, migrations and later imports add nothing. Ids and rows are written in ONE transaction (`recordRebuiltUses`): all or nothing.
- One line that is not JSON = a torn transcript: nothing of that file is imported, it is counted as skipped and a later import reads it again.
