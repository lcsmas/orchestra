# Accounts & usage metering

Multi-account Claude login, usage bars, and the usage-limit prompt queue.
Files: `src/shared/accounts.ts` (+ `.test.ts`, pure logic),
`src/main/account-inherit.ts`, `account-usage.ts`, `usage.ts`,
`prompt-queue.ts`. UI: `AccountBadge.tsx`, `AccountsSettings.tsx`,
`AccountLoginModal.tsx`, `UsageBars.tsx`, `PromptQueueBanner.tsx`.
(Linear issue badges live in [linear.md](linear.md).)

## Accounts model
An "account" is a separate Claude Code **`CLAUDE_CONFIG_DIR`** with its own
`.credentials.json` OAuth token and conversation history. Orchestra runs agents
under different accounts by injecting that dir into the spawned `claude` PTY.
**Orchestra never mints/refreshes tokens** — Claude Code does; Orchestra only
reads them transiently to query usage.

`Account = {id, label, configDir, scratchDefault?, inherit?, env?, envFile?, auth?, artifact?}` (`accounts.ts:18`).
`configDir` supports templates (`~`, `${VAR}`) expanded by
`expandConfigDir(template, home, source)` `:230`.

- **Per-account env + auth ownership:** `env` is `{KEY: template}` (same `~`/`${VAR}`
  expansion, so store.json holds `${ANTHROPIC_API_KEY}`, never the secret;
  `sanitizeAccountEnv` / `expandAccountEnv` / `accountAgentEnv` in `accounts.ts`,
  `## per-account env`). `accountAgentEnv(account, home, process.env)` returns
  `{set, strip}`: `set` is injected right after `CLAUDE_CONFIG_DIR`, `strip` is the
  subset of `ACCOUNT_AUTH_ENV_VARS` (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
  `ANTHROPIC_BASE_URL`) the account does NOT re-supply — deleted from the inherited
  env for every PINNED account. Why: Orchestra merges the login shell's exports at
  boot (`shellEnvSync`, `index.ts`), and Claude Code sends `x-api-key` over an
  existing OAuth login whenever `ANTHROPIC_API_KEY` is in its env (measured
  2026-09-09 with a capture proxy) — an rc export would silently hijack every
  login-dir account. Unpinned (default-login) sessions keep the ambient env
  untouched. Applied by SDK sessions in `buildSdkEnv` (`agent-sdk.ts`) — the only agent launch
  path since #233 (the terminal-PTY env resolvers and `startPty`'s strip-env option went with the
  agent-PTY launcher).
  NOT applied to self-tune runs (`self-tune.ts` passes only `configDirEnv`).
  UI: the "Extra env" textarea in `AccountsSettings` (`KEY=value` lines,
  `parseEnvLines`/`formatEnvLines`).

- **Pinning:** a workspace snapshots its repo's `accountId` at creation and keeps
  it for life (else `claude --continue` finds no session). `resolveWorkspaceAccountId(pinned,
  known)` `:245` → `null` falls back to the default `~/.claude` login. Changing a
  repo's account only affects *new* workspaces.
- **A child's account (#480, closes #477) — ONE resolver.** `resolveChildAccount`
  (`src/shared/spawn-account.ts`, pure; `spawn-account.test.ts`) decides the pin of every NEW child:
  explicit `orchestra workspace spawn --account <id|label|default>` > the CALLER's pinned account (when it still
  names a configured one) > the repo's account > default login. A caller on the default login or pinned
  to a deleted account falls through to the repo's (unchanged behaviour); an unknown/ambiguous
  `--account` is refused with nothing created. It is called ONCE, from `createWorkspace`
  (`workspaces.ts`) before any worktree exists — via `CreateWorkspaceInput.account` (explicit) and
  `.accountFrom` (the caller: `dispatchSpawnRequest` sets it from `from`, also for `--detached`; the
  fork in `agent-sdk.ts` sets its source). Every child path funnels there: hooks `/spawn` (CLI),
  the sandbox `spawn` rpc, pinned-Linear `--spawn` (agent: has `from`), accès mobile / sidebar clicks
  (no caller → repo's account), fork. The first spawn into a repo just registered by `add-repo` needs no
  special case: a new repo has no account, so the caller's wins. Restart / `--fresh` create no child.
  Grep gate `scripts/check-spawn-account-single-resolver.mjs` (+ `src/main/spawn-account-wiring.test.ts`).
  A first turn that fails with `Not logged in · Please run /login` gets ONE appended line from
  `loginFailureHint` naming `orchestra account migrate <id> <account>` (no restart advice: the kept-child message already carries it).
  Rig: `scripts/e2e-spawn-account-inherit.mjs [tree]` (real dispatch + store over the fake SDK seam,
  scratch home; run it against an `origin/master` worktree for the must-FAIL arm).
- **Accounts + repo accounts from the CLI (#762).** Map: accounts live in `store.json` `accounts` (`Account`, `shared/accounts.ts:18`; `env` = `{NAME: "${VAR}"}` templates, `inherit`, new `envFile` = a PATH);
  a repo's default is `repos[].accountId`; `buildSdkEnv` (`agent-sdk.ts`) expands the templates at EVERY session start; the dialog saves through `apiHandlers.setAccounts`; `migrate-account` is the `/migrateAccount` socket route.
  `orchestra account [list|add|set|remove|env set|env unset|env show|env-file|login|check]` and `orchestra repo [list|set-account]` (`cli/accounts-cmd.ts`, pure argv → request → printing) call ONE route, `/accountsAdmin`
  (`main/accounts-admin.ts`), which plans with the pure rules of `shared/accounts-admin.ts` (named refusal + exit code: 2 usage/secret, 3 env file, 4 unknown/ambiguous, 5 conflict/in use, 6 check) and saves through `commitAccounts` —
  the SAME path as the dialog (inherit sync, badge refresh, keystore prune), so it is live with no hand restart; a live session keeps the env it started with (`orchestra agent restart <id>`). Secrets: never an argument
  (`scanArgvForSecrets`: value flags + secret-shaped tokens, CLI and host), `env set` builds `${VAR}` itself, the env file (`account-env-file.ts`) is opened once and judged by `fstat` (regular, own uid, no group/other bit) and only
  its variable NAMES are ever reported. `accountLaunchEnv` feeds the file's variables to the templates (file wins over ambient) and FAILS CLOSED on an unreadable file (no account env, no ambient fallback).
  `accounts check` = the same `accountAgentEnv` the launch runs, no model call: api-key (+ base URL) vs OAuth login vs none; an unresolved `${VAR}` refuses (exit 6). `accounts login` broadcasts `accounts:loginRequest`; the Sidebar
  opens the Accounts dialog straight onto that account's login terminal (no window attached → `no-ui`). Proofs: unit `shared/accounts-admin.test.ts`, `cli/accounts-cmd.test.ts`, `main/account-env-file.test.ts`; rig
  `pnpm run test:accounts-admin` (built CLI → real `/accountsAdmin` over a unix socket → real store, scratch home, leak scan); mutants `pnpm run test:accounts-admin-mutants` (28).
- **Artifact tool (#700):** Claude Code turns the `Artifact` tool OFF in SDK mode unless `CLAUDE_CODE_ARTIFACT` is set (the `enableArtifact`
  setting alone does not — measured on 2.1.332). `buildSdkEnv` (`agent-sdk.ts`, the ONE launch env of every SDK session: start / restart / wake
  via `ensureSessionInner`, plus the probe / `/status` / `!cmd` callers) calls `applyArtifactEnv(env, account)` (`accounts.ts`) AFTER the account
  env: sets `=1` unless the account has `artifact: false` (Accounts dialog checkbox "Artifact tool"; only a literal `false` is stored) or the env
  already carries a non-blank value (ambient or the account's own `env` — an explicit `0` wins). No-account (default login) is always ON unless
  ambient. Not set in `self-tune.ts` (headless `claude -p` pipeline, no agent). Tests `shared/artifact-env.test.ts` +
  `main/artifact-env-wiring.test.ts`, mutants `node scripts/artifact-env-mutants.mjs`.
- **Scratch default:** scratch/orchestrator sessions have no repo to take an
  account from, so creation pins the one account flagged `scratchDefault: true`
  (`scratchDefaultAccountId(accounts)`, pure; `createScratchLikeWorkspace` in
  `workspaces.ts`). `store.setAccounts` keeps the flag on at most one account
  (first wins); the AccountsSettings checkbox ("Default for scratch sessions")
  behaves radio-like. No flag → default login, as before.
- **Migration** (existing workspace → another account): re-pinning alone breaks
  the resume (its transcript lives in the *old* config dir), so migration
  relocates the conversation too. `dispatchMigrateAccountRequest` (`workspaces.ts`)
  stops the SDK session if one is live (`sdkStopIfLive`; for a scoped member the old keeper and scope too, #327), `moveWorkspaceTranscripts` moves
  `<old>/projects/<mangled-worktree>/*` → the new account's config dir, re-pins `ws.accountId` and
  `syncAccountInheritance(target)`. **#240 — the move never deletes what it did not first move elsewhere:** the two dirs are compared
  by IDENTITY (`sameDir`, `same-dir.ts`: a trailing slash, `~` vs absolute, a symlink alias, a shared `projects/` symlink, a bind mount are
  all "the same dir" ⇒ nothing moves, nothing is removed; master compared strings, "moved" the dir onto itself and `rm -r`'d it), first on
  the config dirs (`moveWorkspaceTranscripts`) then on the project dirs (`moveProjectTranscripts`, which also covers a shared `projects/`).
  `src/main/transcript-move.ts` (pure node:fs, tested by `transcript-move.test.ts`): same filesystem ⇒ per-entry `rename` (atomic; a failure
  renames back what THIS call moved); EXDEV ⇒ copy ALL to tmp names, verify (size + sha256), rename into place, then remove each source entry
  only if it is a distinct object and unchanged since it was read (a live writer's growth keeps the entry + a warning); a same-named
  destination entry is NEVER overwritten (source entry kept + warning); the source dir goes by non-recursive `rmdir` (a session that started
  mid-move keeps its file). The `warnings` reach the log and the reply (`MigrateAccountResult.warnings`, absent = clean). **One migration per
  workspace** (`migrationsInFlight`, taken with no `await` after the validation, released in a `finally`): a 2nd call answers
  `ok:false` "already in progress" — two movers of one dir to DIFFERENT accounts would split the history, so the guard is the lock, not the
  mover (which only converges two same-target movers). Proofs: `migrate-account-wiring.test.ts` (source pins), `pnpm run test:migrate-transcripts`
  (REAL dispatch over scratch config dirs, `scripts/e2e-migrate-transcripts.mjs`, incl. a `unshare -Urm` bind mount; must-FAIL on master:
  slash / tilde_default / symlink / shared_projects / bindmount, and the same-tick refusal), `test:migrate-transcripts-mutants`. Known gap:
  a session START racing the move (it captures the old config dir) and a keeper alive WITHOUT a session in this process are not fenced/stopped by the migration (unchanged; `stopAgentSessionForMove` would make the stop fail-closed — not wired here, it would change the #327 scope-stop pins). **There is no main-side resume (#232):** the Agent view's next
  send/open starts a fresh session under the new account resuming `ws.sdkSessionId` from the relocated
  transcript. (The old PTY resume — at the winsize the PTY had before the stop — and the
  `resumed` field of the reply / the CLI's `(resumed)` suffix are gone; the fleet-Pause row that skipped
  that resume with them.) Pure decision `planAccountMigration(current, rawTarget, known)`
  (`accounts.ts`) returns `error`/`noop`/`migrate` (empty target = default login).
  Works for git workspaces AND scratch/orchestrator sessions (the pin drives
  `CLAUDE_CONFIG_DIR` identically; a never-run session just has no transcript to
  move); refuses only an archived workspace. Reached from the socket
  `/migrateAccount` route, the `workspaces:migrateAccount` IPC, and the CLI
  `orchestra account migrate`. UI: clicking the sidebar `WorkspaceAccountBadge`
  (`migratable` prop) opens `WorkspaceAccountMenu` — pick an account or "default
  login" to migrate that one workspace. The menu popover is `createPortal`'d to
  `document.body` and fixed-positioned from the trigger's rect (clamped to the
  viewport) so the sidebar's `overflow:hidden` can't clip it.
- **Inheritance** (`account-inherit.ts`): alternate logins inherit selected
  pieces of global `~/.claude` so they behave like the default. Files & skills →
  **symlink**; MCP servers → **merge** into the login dir's `.claude.json`
  (can't symlink — holds per-project trust). Manifest `.orchestra-inherited.json`
  tracks injections for clean removal and stamps `source` (the `~/.claude` the
  links were built from). Key fns: `listInheritables` `:128`,
  `defaultInheritForAccount` `:155`, `seedAccountInheritDefaults` `:176`,
  `syncAccountInheritance(account, opts)` `:576` (idempotent; run on account changes &
  each spawn). **A sync never strips because of its source (#235):** (1) `~/.claude`
  not a readable dir (`isReadableDir` `:190`) ⇒ return before ANY write (mkdir,
  dangling-link drop, prune, MCP removal, manifest) + one WARN; (2) PROVENANCE
  (D10, `builtFromElsewhere` `:245`): a manifest whose `source` differs from the
  current `~/.claude` (`sameDir`: same path or realpath) — or, legacy manifest
  without `source`, a link resolving outside it — ⇒ refused, no write, one WARN
  naming the OTHER source dir and the manifest to delete to re-home it. A source /
  link target that is definitely GONE (`isGone` `:232`: ENOENT/ENOTDIR, so a moved
  HOME, a poisoned stamp whose scratch HOME was deleted, a dangling link) is no
  evidence ⇒ re-home like master; ELOOP/EACCES stay refused. This protects a live
  config dir from a fake-HOME app whose readable-but-skeletal `~/.claude`
  (self-tune `ensureFoldTargets`, `claude -p`) a "source has entries?" test cannot
  tell apart; a first sync on a fresh account still writes + stamps. (3)
  `syncMcpServers` (`:489`) keeps injected servers + manifest list when
  `~/.claude.json` is missing/unparseable. (4) FULL PRUNE (#235 residual/C10,
  incident #3), keyed on EFFECT not selection shape: when the dir HOLDS inherited state
  (`heldInherited` `:274` — manifest links still symlinks + manifest MCP keys still in the login
  `.claude.json`, by presence; FAILS CLOSED — only ENOENT/ENOTDIR is "not held", a torn/unreadable
  `.claude.json` or an unreadable lstat (`linkState` `:260`) counts as held) and the sync would
  leave NO inherited item (`alive === 0`: empty/absent `inherit`, or a selection naming only
  missing sources, invalid names, an MCP server the global config lacks, or a slot holding the
  user's real dir — `linkWouldBeLive` `:291`; an unreadable MCP source keeps the held servers)
  ⇒ no write + ONE WARN naming the dir, held counts and `[caller= pid= HOME= ORCHESTRA_HOME=]`,
  unless `opts.userDeselected`. A swap to other existing items still applies. Only the Accounts UI
  setter grants that flag, PER ACCOUNT AND DIR: `apiHandlers.setAccounts` (`api-handlers.ts:534`, the
  only writer that can take a selection to empty — `seedAccountInheritDefaults` also writes
  `inherit`, absent → non-empty only) captures `store.accounts` BEFORE the save and
  `syncAfterAccountsSave` (`:697`) grants `deselectedAccountIds(before, saved, sameDir)`
  (`shared/accounts.ts:118`: non-empty → empty on an UNCHANGED resolved `configDir`, so an unrelated save
  of an already-empty account, a new account, or a save that also repoints `configDir` is NOT a
  de-selection of the dir it names). Runs after the D10 guard (a foreign-source dir is refused first,
  even for a UI de-selection). Every
  caller tags itself (`caller`: `boot` / `ui-save` / `spawn-sdk` / `spawn-pty` / `migrate` /
  `sandbox-import` / `login`) so a stray blocked sync is attributable from the WARN; a
  successful sync logs NOTHING, so "the live app logged no sync" is not evidence.
  Pre-existing: boot's seed re-seeds an account whose `inherit` is ABSENT (a UI
  de-select-all does not survive a restart); only `inherit: {}` reaches boot's sync empty. Known
  gaps (safe direction): a UI de-select whose sync is skipped (unreadable/foreign source) burns the
  grant — re-select then de-select; two accounts on one dir. Out of scope: an account whose
  `configDir` IS `~/.claude` (no `sameDir(loginDir, globalDir)` guard).
  (5) TORN-SAFE LOGIN `.claude.json` (#238/C11; `syncMcpServers` is its only writer). Premise, measured on claude
  2.1.284 (inotify): the CLI writes it as `mkdir <file>.lock` → tmp in the same dir → rename → `rmdir`, so THAT CLI
  never leaves a torn file — the producer of the field tear is UNEXPLAINED (the old in-place `writeFileSync` here is
  one candidate); fail-closed is right regardless. `viewFile` `:389` reads bytes + mtime through one fd — ONLY
  ENOENT/ENOTDIR is "absent" (start from `{}`); an empty/torn/non-JSON/non-object file (`parseJsonObject` `:413`;
  a leading UTF-8 BOM is stripped, the CLI tolerates one) or any other read error (EACCES…: rename would replace an
  unreadable file) ⇒ ONE WARN, file byte-identical, `prevKeys` returned so the manifest never claims servers it
  did not write and still owns the ones the file holds (a skip never orphans them), the link half of the sync still
  runs, the NEXT sync retries. A write is `replaceIfUnchanged` `:450`: tmp in the SAME dir (`.claude.json.orchestra-tmp-*`,
  created at the target's mode — 0600 for a fresh file, like the CLI — then fsync) → take the CLI's own lock
  (`mkdir <realpath>.lock`; EEXIST ⇒ `locked`: skip + WARN, retried next sync; a lock we did not create is NEVER broken,
  so a lock left by a crashed CLI blocks MCP writes for that dir — one WARN per sync — until the CLI's own next write
  clears it or the user removes it) → fresh re-read → replace only if bytes AND mtime still equal what was read (else
  `stale`) → `rename` → `rmdir` (always, in `finally`). An absent file is created by `link` (EEXIST ⇒ stale); on a
  filesystem WITHOUT hard links (EPERM…) it falls back to `rename`, which can overwrite a file created in that gap
  (accepted: the lock already keeps a lock-honouring CLI out). A symlinked `.claude.json` is written through
  (`resolveWriteTarget` `:426`; the lock sits next to the real file; dangling ⇒ skipped) — a symlink into a READ-ONLY
  dir with a writable file now fails to write (tmp cannot be created there; one "failed to write" WARN per sync;
  in-place writing used to work — accepted-gap). A merge that already equals the file writes NOTHING. Measured
  (`~/.orchestra/ops-wave-c/reviewer-c11/p4.mjs` shape, lock-honouring writer, 8 s): without our lock the sync lost
  166/867 CLI increments (writer 108/s) and 363/103096 (writer flat out); with it 0/843 and 0/76170. Residual: a
  writer that does NOT take the lock can still land between the re-read and the rename (sub-ms). Arms:
  `account-inherit.test.ts` "#238 …" (torn table ×12 incl. BOM-only, interleave ×6 via `hookOnce` on the write seam,
  link-gap, rename-fail, re-read-fail, 000-mode, symlink/dangling, mode incl. 0664, idempotent, literal normal file,
  BOM, link→EPERM, F1 lock held / lock held-and-released, F3 manifest retention at each of the 5 skip sites, F2 INFO
  counts) and rig arms `torn_json_boot` / `torn_json_ui_save`. A UI de-select-all that lands on a torn/locked file
  is never completed (MCP prune skipped, then every later plain sync is blocked by (4)) — accepted, safe direction,
  same class as the burnt UI grant above.
  ALIASED ENTRIES (#241/C14): a login `skills/` symlinked to the source's `skills/` makes every `skills/<n>` slot one of
  the SOURCE's own links (often dotfile links) — the sync used to `unlink`/repoint them as "ours" (`ensureSymlink` `:300`
  repoint, stale-drop, `removeOurSymlink` `:376`), destroying the source's. `slotOwner` `:362` realpaths the slot's PARENT and
  decides 'source' by IDENTITY — `sameDir` (`src/main/same-dir.ts`, the ONE shared definition: path | realpath | dev+ino) of that
  parent and `<source>/dirname(rel)` — so a source `skills/` folded OUTSIDE `~/.claude` (stow/dotfiles), a bind-mounted `skills/`
  and an ANCESTOR login dir (`configDir=~`, `~/skills` -> the source's) are recognised; failing that, a slot inside the real
  source but outside the real login dir (an alias onto ANY source dir) is 'source' too. 'ok' = the login dir's own slot (a
  child account inside the source, a not-yet-existing parent); 'unknown' = unresolvable (ELOOP…), fail closed. Those rels
  (wanted now OR listed in the manifest) form `untouchable` `:524`: ONE WARN per sync, skipped in the apply and prune loops, out of
  the C10 alive count AND out of `held` (the source's links seen through the alias are not "held": no bogus block, the UI log
  reports what was actually pruned). Manifest: a 'source' slot is shed (never ours); an 'unknown' one that the previous manifest
  listed is RETAINED verbatim, so a transient ELOOP cannot orphan our own links (the next sync prunes them). Accepted gaps: an alias
  into ANOTHER account's login dir is managed as that account's dir (its links are claimed, and pruned on de-selection until
  its next sync re-creates them); a legacy (unstamped) manifest + alias is refused by D10 first ("built from <dotfiles>",
  safe direction); aliasing of the MCP `.claude.json` file is C12's same-file guard.
  grant — re-select then de-select; two accounts on one dir.
  SELF-LOOP GUARD (#239/C12, `:635`, right after the source-readable check): an account whose `configDir`
  IS the source — `sameDir(loginDir, globalDir)` (`src/main/same-dir.ts`, the ONE shared definition: path | realpath | dev+ino,
  so `~`/`${HOME}` templates, `..`, a trailing `/`, a symlink alias, a symlinked HOME and a BIND MOUNT of the source all
  count) — ⇒ return before ANY write + ONE WARN. Unguarded, the sync moved the SOURCE's own
  settings.json/CLAUDE.md/imports/statusline to `.orchestra-bak`, left self-loops and wrote a manifest +
  `.claude.json` into `~/.claude` (measured on the scratch rig and under a real `bwrap --bind`). Equality only: a look-alike
  (`~/.claude-mc`), a child or a link to another dir still sync. SAME-FILE MCP GUARD (#239 review F1, `:559` in
  `syncMcpServers`): a login whose `.claude.json` IS the global `~/.claude.json` (`configDir=~`, a symlink — caught already by C11's
  `resolveWriteTarget` realpath — or a HARD LINK, which only the inode identity catches) ⇒ MCP servers left untouched
  + ONE WARN, `prevKeys` returned: without it de-selecting a server would `delete` it from the user's GLOBAL config.
  Rig: `scripts/e2e-inherit-empty-no-prune.mjs all` (REAL `setAccounts` + store + logger,
  scratch HOME, live-dir `find` canary). Same-source partial prune/de-selection is
  unchanged. Rig traps: a fake-HOME boot pinned to a LIVE configDir stripped
  `~/.claude-mc` twice (2026-09-29) — never point a rig's configDir at a live
  `~/.claude*` (`account-inherit.test.ts` scratch-only harness refuses one).
  Accepted gaps: links present but an empty/absent/torn manifest (unattributable
  until the first same-source sync stamps it; also invisible to (4)); the MCP source `~/.claude.json` is
  not stamped (needs a fake HOME whose `~/.claude` symlinks the live one).
- **Login flow:** interactive `claude /login` in a dedicated PTY
  (`account-login:<accountId>`); `armLoginWatch` (`account-usage.ts:284`) +
  `watchForLogin` `:101` watch `.credentials.json` for a new token via the shared
  resilient watcher (#330, `watchers.md`: name `login-watch`, registered only while
  the login is watched) + 1.5s poll, then fire `onLoggedIn` → refresh. UI: `AccountLoginModal.tsx`
  hosts the xterm; on PTY exit it calls `refreshAccounts()`.
- **Per-account OAuth browser** (`src/main/login-browser.ts`): the browser half
  of `/login` must NOT land in the system browser — its one claude.ai cookie
  jar is already the user's main account, so a secondary account's login would
  silently authorize the wrong account. Each account instead gets its own
  **isolated Chromium profile**: `openLoginChromium` spawns a real
  Chromium-family browser (`CHROMIUM_CANDIDATES`, resolved by an explicit
  PATH probe in `findChromium` — on Fedora `chromium` is a shell alias with no
  executable, so a bare spawn ENOENTs) against
  `<orchestraHome>/login-profiles/login-<accountId>`. `--user-data-dir` is the
  load-bearing flag: `--profile-directory` would attach to the user's RUNNING
  browser and inherit the main account's session. Pure helpers live in
  `src/shared/login-chromium.ts` (`isLaunchableUrl` refuses a leading `-`, so a
  crafted URL can't smuggle Chromium switches into argv).
  *Why a real browser:* Electron cannot run a Manifest V3 extension's service
  worker (measured on Electron 33 vs 1Password 8.12 — `chrome.action` /
  `offscreen` / `privacy` / `windows` are all missing, the worker throws at
  startup and never registers), so password managers are inert inside a
  `BrowserWindow`. Isolation was only ever a cookie-jar requirement, and a
  dedicated user-data-dir satisfies it while keeping the user's real extensions.
  The `BrowserWindow` on a persistent session partition
  (`persist:claude-login-<id>`, UA stripped of Electron/Orchestra tokens so
  Google's embedded-webview OAuth block doesn't trip) remains the **fallback**
  when no Chromium is installed. `closeLoginBrowser` tears down both: it
  signals the browser's process GROUP (`-pid`, since the child is `detached`) —
  signalling the bare pid leaves the renderer/zygote children on screen.
  URLs reach it two ways,
  both via `dispatchLoginUrlRequest` (host-anchored `isClaudeAuthUrl` in
  `accounts.ts` gates which URLs get the partition; others → `openExternal`):
  (1) claude's auto-open, intercepted by the `xdg-open`/`open` PATH shim
  (`installLoginBrowserShim`, `cli-shim.ts`) → `orchestra login-url` →
  `/loginUrl` socket route (the login PTY carries `ORCHESTRA_LOGIN_ACCOUNT` +
  `ORCHESTRA_SOCK` + shimmed PATH/`BROWSER`); (2) the modal's link handler →
  `accounts:loginOpenUrl` IPC. Token detection and `accounts:loginStop` both
  `closeLoginBrowser`. Right-click menu offers a system-browser escape hatch.
  Windows has no shim (powershell opener) — link-click routing still applies.

## Usage metering — two pollers
The endpoint is `https://api.anthropic.com/api/oauth/usage` (headers:
`Authorization: Bearer`, `anthropic-beta: oauth-2025-04-20`, CC user-agent) —
the same source Claude Code's `/usage` reads. Pure parsers in `accounts.ts`:
`parseCredentials` `:159`, `isExpired` `:177` (60s grace), `parseUsageResponse`
`:210` (tolerates null windows; an **enabled** `extra_usage` pool with
null/absent `utilization` parses as `extraUtilization: 0`, not null — a freshly
enabled pay-as-you-go pool must read as "0% used, absorbing overflow", else a
maxed 5h/7d account stays limited and the queue banner never clears),
`classifyHttpError` (403→`no-scope`, 429→`rate-limited`). The Fable-scoped
weekly cap has NO top-level window — it's a `weekly_scoped` entry in the
response's `limits[]` whose `scope.model.display_name` is "Fable";
`parseFableWindow` maps it to `UsageData.fable` (null when the plan has none).
It is display-only: `usageLimitedUntil` deliberately ignores it, since a maxed
Fable window only blocks Fable requests while other models keep answering.

- **Global poller — usage.ts** (default login): one snapshot every ~60s,
  persisted to disk (bars paint immediately next launch), exponential backoff to
  10 min on 429. `getLastUsage` `:109`, `startUsagePolling(window)` `:210`. IPC
  `usage:update`/`usage:get`. Feeds workspaces with no pinned account. Its
  `parseSnapshot` delegates to the shared `parseUsageResponse` so the default
  login carries `extraUtilization` too (`UsageSnapshot.extraUtilization`,
  optional) — without it a maxed default account would ignore extra credits and
  stay "limited" in the queue banner.
- **Per-account poller — account-usage.ts**: each configured account, **≥180s
  cache per account** (API hard floor), 30s wake loop refreshing stale accounts.
  Detects expired tokens (keeps showing cached data, flags expiry).
  `snapshotAccountUsage` `:265`, `getAccountUsage` `:272`,
  `computeWorkspaceAccounts` `:309` (workspace→account *identity* map — never
  paths/tokens), `startAccountUsagePolling` `:356`, `refreshAccountsNow` `:373`.
  IPC `accounts:usageUpdate`/`accounts:usage`/`accounts:usageAll`/
  `accounts:workspaceAccounts`. The workspace→account map is re-broadcast each
  30s tick, but creation and migration don't wait for it: `createWorkspace`,
  `createScratchLikeWorkspace`, and `dispatchMigrateAccountRequest`
  (`workspaces.ts`) each call `refreshAccountsNow` so the new/changed
  workspace's badge and usage bars show the pinned account immediately instead
  of "default" for up to 30s.

Shapes (`accounts.ts`): `UsageData = {fiveHour, sevenDay, extraUtilization}`
(each window `{utilization 0–100, resetsAt}`); `AccountUsageStatus = {accountId,
ok, data, errorKind, errorMessage, fetchedAt, expired?}`; `UsageErrorKind =
'no-dir'|'not-logged-in'|'no-scope'|'rate-limited'|'error'`.

**Security:** tokens never leave the main process — the renderer sees only
account identity (id/label) and usage numbers.

## Structural rate-limit detection from a turn result (#26 item 2)
Besides `rate_limit_event` (the quota surface above), a TURN can terminate on a
usage limit. `classifyTurnError(api_error_status)` in `src/shared/agent-events.ts`
reads the HTTP status structurally — **429 → `rate-limit`**, **529 → `overload`**,
else `error` — and a 429 emits the same `rate-limit` notice this UX already
renders, so a limit-terminated turn stops looking like a generic error.
**529 is deliberately excluded**: it is transient upstream overload, not a quota
problem, so it must never park prompts on the queue. See
[structured-agent-view.md](structured-agent-view.md).

## Auto-resume when the usage limit resets (#74)

A session whose turn DIED on the usage limit is now restarted automatically
when the window resets — the fleet-freeze fix (a coordinator died on "resets
6pm" and nothing noticed for 75 minutes). Distinct from the prompt queue above:
the queue delivers prompts a USER parked; this resumes an agent that was cut
off mid-task and had nothing queued.

- **Detection is STRUCTURAL, never the error prose.** Two producers, both in
  `src/shared/agent-events.ts`, and both now set `rejected: true` on the
  `rate-limit` notice: the SDK's `rate_limit_event` (`status === 'rejected'`,
  carrying `resetsAt`) and the 429 turn result via `classifyTurnError` (see the
  section above; it carries NO reset time). The `rejected` flag exists because
  normalization otherwise collapses a real rejection and a mere
  `allowed_warning` into one notice kind distinguishable only by its English
  text — which is UI copy, free to be reworded.
- **Pure logic** (`src/shared/usage-resume.ts`, tested in `usage-resume.test.ts`):
  - `resetsAtMsFromNotice` — **the unit boundary**. The notice's `resetsAt` is
    epoch **SECONDS**; `usageLimitedUntil` and `Workspace.usageLimitResetsAt`
    are epoch **MS**. The conversion happens here and nowhere else, and refuses
    a value already in ms rather than silently producing a year-51000 date.
  - `decideResume` — the whole policy: only `lastStopReason === 'usage_limit'`
    is eligible (never blanket-wake idle workspaces); the reset must have
    passed; **banner-queued prompts WIN over the nudge** (user intent beats a
    synthesized one); then staggering — coordinators resume at the reset,
    everyone else additionally needs a usage reading fetched after the block.
  - `isActionableStopReason` / `ACTIONABLE_STOP_REASONS` — the shared predicate
    replacing what were **seven** hardcoded `'max_turns' || 'error'` copies
    across the renderer (`Sidebar.tsx` ×2 /
    `JumpPalette.tsx` / `ResourcesView.tsx`, plus the `stopReason` prop type in
    `WorkspaceStatusGlyph.tsx` and the tooltip in `status-glyph-title.ts`).
  - `RESUME_NUDGE_TEXT` — a GENERIC nudge. The interrupted input is **never**
    replayed: the killed turn may have half-executed, so a replay re-runs side
    effects. It tells the agent to re-read its own durable state instead.
- **Producer** (`src/main/agent-sdk.ts`): a rejection seen mid-turn is LATCHED
  on the session (`rateLimitHit`) and applied at `turn-end` only if the turn
  actually ended in error — a limit the CLI retried through is not a stopped
  session. The latch is cleared at every turn boundary so it cannot mark a
  later healthy turn.
- **Store** (`src/main/activity.ts`): `markStoppedOnUsageLimit(id, resetsAtMs)`,
  the sibling of `markStoppedOnMaxTurns`, writing `lastStopReason:
  'usage_limit'` plus `Workspace.usageLimitResetsAt`; `clearStopReason(id)`
  drops it once resumed (without which every 20s tick would nudge again).
  Both are called directly from `emitFrom` (the SDK's own hooks carry no reason field).
- **Driver** (`src/main/prompt-queue.ts`): `resumeUsageLimited(now)` runs at the
  head of the existing flusher tick — same inputs, same cadence, and one place
  where the queue-vs-nudge precedence is decided. Candidates are sorted
  coordinators-first so a coordinator is back up before its fleet asks it for
  work, and capped at `MAX_RESUMES_PER_TICK` so a large fleet spreads over
  successive ticks instead of waking in one pass (the budget is spent only by a
  real resume — a `wait` costs nothing, or not-yet-due workspaces would starve
  the due ones).
- **The failure compensator is load-bearing.** The nudge path clears the pause
  marker BEFORE waking (so a slow wake is not started twice) and **re-marks on
  failure**. Without that re-mark a failed wake leaves the workspace outside the
  `lastStopReason === 'usage_limit'` candidate filter, so no later tick
  reconsiders it: frozen forever, with the ⏸ glyph gone so nothing on screen
  says to look. Reachable — `wakeAgentWithPrompt` returns false (#227/#232) when the
  SDK session cannot start (there is no PTY fallback and no PTY check any more), on a sandbox pause or on a
  fleet-Pause refusal. `flushQueuedPrompts`
  pairs the same ordering with `requeue()`; this path needs its own equivalent.
- **Session death is a SECOND detection site.** `consume()`'s `finally`
  (`src/main/agent-sdk.ts`) builds its own `turn-end` and emits it directly,
  bypassing `emitFrom` where the latch lives (`emitFrom` has exactly one call
  site). So a rejection followed by the subprocess dying before any `result`
  must be marked there too, or the die-before-result shape — plausibly the
  original incident — is never detected. Interrupted sessions are excluded on
  both paths.
- **The gate excludes `max_turns` AND `interrupted`.** Enumerated over the
  reachable `result` shapes: 429-limit and plain error → (`'error'`, true);
  `error_during_execution` → (`'interrupted'`, true); clean success →
  (`'end_turn'`, **false**); max_turns → (`'max_turns'`, true). The pair
  (`'end_turn'`, true) is impossible by construction, since `toStopReason`
  returns `'error'` whenever `is_error` is truthy. Without the `interrupted`
  exclusion a user who hits the limit and then stops the turn would be
  auto-resumed against their own interrupt.
- **Surface**: the sidebar/inbox/palette/Resources glyph gains a pause shape
  (`.ws-glyph-usagelimit`, muted rather than red — nothing is wrong and nobody
  is needed), and the tooltip reads `⏸ limit reached — resumes ~6pm`, dropping
  the ETA when the reset time is unknown rather than inventing one.
- **Scope**: STRUCTURED (SDK) sessions — the only agent mode since #230. A `/loop` wakeup armed before a limit hit is still
  not re-armed at the reset (`src/main/loop-scan.ts`): declared OUT of v1.

## Auto Pause on a usage limit / auto Reprise (#256, wave E ledger #276 D6)

A usage-limit stop on a **structured** member puts its run in **Pause dure** (`docs/codebase-map/pause-trap.md`), and the host starts the
**Reprise** (#255 `beginReprise`, `{host:true, reason:'usage_limit'}`) once the PINNED account of every triggering member has quota again — at the
reset, on a fresh reading, after an account switch or a re-login. It plugs into #74's tick (no 2nd poller/timer). PTY members never record a limit
stop: out of scope. **Switch `pause` OFF on every run above the member ⇒ nothing is written, and the tick adds ONE `SELECT` (rig arm `off_identity`).**

- **Files.** Pure policy `src/shared/pause-auto.ts` (`memberVerdict` `:103`, `decideRunReprise` `:134`, the `pause_auto` codec `parsePauseAuto` `:42` /
  `mergePauseAuto` `:60`); bus half, Electron-free like `bus-pause.ts`, `src/main/pause-auto.ts` (`autoPauseOnLimit` `:170`, `autoPausedRuns` `:256`,
  `evaluateAutoPaused` `:353`, `afterAccountChange` `:524`, `clearRepriseDeliveredMarkers` `:480`); host binding `src/main/pause-auto-host.ts` (real store / pollers / activity observer);
  the ONE cache read #74, the queue flusher and the Reprise share: `src/main/usage-reading.ts` (`usageForAccount`).
- **Trigger.** `markStoppedOnUsageLimit` (`activity.ts:450`) notifies `usageLimitStopObserver` (`:500`, registered by `startPromptQueueFlusher`
  `prompt-queue.ts:367`) once the marker is persisted — NOT for #74's own failed-wake re-mark (`{remark:true}`, `prompt-queue.ts:316`: re-marking is not a
  new limit). Carrier = the FIRST run walking up the LIVE `parentId` chain whose FROZEN `pause` switch is ON **and EVERY coordinator the Reprise would address has its frozen `wake` switch ON in the run its `reprise` row is sent in** (`wakeOffAddressees` → #255's OWN plan `repriseAddressees` ⇐ `planRoster` in `pause-reprise.ts`: the LIVE workspace tree first — a re-attached OPS counts, a bus-only run the live tree never attached does not —, the bus run tree only for ids the live tree does not know; minus workspaces that no longer exist / are archived, so a deleted OPS's historical run row is nobody to wake; one enumeration shared by the roster seed, the Reprise and this guard, pinned by the INTEGRATION addressees arm. `no-wake`: the flags freeze per run and the flag of the run a row is sent in governs the wake of the coordinator it addresses; with wake OFF the row wakes nobody and #74's nudge is refused by the pause, so the fleet would stall for good — write nothing, = master, one WARN per carrier naming the addressee and its run); the nearest switch-ON run decides, no farther run stands in) (`carrierRunFor` `pause-auto.ts:91`; the
  bus `parent_run_id` tree only when the chain dangles). Write = the hard-pause columns + `pause_auto` (no `setRunPause`: a host caller has no coordinator
  handle), `paused_by = 'host:usage_limit'`, an EMPTY origin chain recorded (`recordPauseOrigin`) so the trap neither waits its 3 s origin grace nor spares anybody.
  Already governed by a pause: an AUTO one absorbs the member; a MANUAL one still PAUSED (`pause_auto` NULL) is left byte-identical; a run that is RESUMING and has
  RELEASED the member no longer governs it — a RESUMING auto (or human-led) run goes back to `paused` in a NEW epoch through #255's `revertResumeToPaused({auto})` (the old
  epoch's Bilan rows read "fully trapped"; nothing stays released), while a FARTHER resuming run leaves the new pause to the NEAREST switch-ON run.
- **`runs.pause_auto`** = the frozen `PauseAutoReason` JSON (`{reason:'usage_limit', wsIds, accountIds}`, index-parallel) **+ `epoch` (= `runs.paused_at`)**: a
  reader that finds another `paused_at` — or malformed JSON, or an unknown reason — reads **MANUAL**, so a stale column that survived a lift can never turn a
  later manual pause into one the host lifts. Manual pauses are never selected (`autoPausedRuns`).
- **Evaluation** (`evaluatePausedRuns`, head of `resumeUsageLimited`, `prompt-queue.ts:214`; every 20 s `TICK_MS`; ancestor runs first; one run throwing never starves the
  others). Per triggering member, on its CURRENT pinned account (a migration moved it; a deleted trigger falls back to the stored account): a reading fetched AFTER the
  block (`lastStopReasonAt`, else the pause time) **and after the last account change** is conclusive — usable ⇒ OK (**this overrides the stored reset time**, which #74 alone
  waits out), still limited until a reset that is ahead ⇒ wait; a "limited" reading whose own reset has passed is stale. No conclusive reading: a known reset + `RESET_GRACE_MS`
  (5 min, `shared/pause-auto.ts:21`) is the last resort — but never the OLD account's reset after a migration. **The lift date lives ON the pause (#710)**: `pause_auto.resetsAtMs` = the latest reset any trigger reported (the 429's `earliest resets in Ns` → notice `resetsAt` → marker, or a header window at 100 %), read through `liftResetMs` — a trigger that starts a turn while paused LOSES its #74 marker (`setStatus(…,'running',null)`), and with it the date the verdict used to read (host-2 9b: the pause never lifted); no date at all ⇒ pause + `UNKNOWN_RESET_LIFT_MS` (15 min) + grace, so an auto pause ALWAYS lifts (a new limit stop re-pauses; the flap guard backs off). Log: one `pause-auto: LIFT run …` line per lift. A human's pause (`pause_auto` NULL) never lifts. The Reprise then releases the members of a no-agent coordinator's run itself (`pause-trap.md` § No-agent coordinator). The run is Reprised when EVERY trigger is OK,
  **no ancestor run is still fully paused** (the gates govern a member by its nearest paused carrier — a child Reprised under a paused parent would leak; the LIVE
  workspace tree decides, the bus `parent_run_id` tree only when the live chain dangles; a switch-OFF ancestor's stale column is inert), the **flap guard** has elapsed,
  and **the host trap stamped** (`pause_trap_at`: the Bilans are the Consigne's source; `TRAP_WAIT_MAX_MS` 10 min, `shared/pause-auto.ts:33`, bounds a trap that never stamps). Flap guard
  (`repriseBackoffMs`): a limit the 5h/7d windows cannot show (a Fable-only cap, a non-plan 429) reads as "quota" at once — without it the fleet loops pause → trap (snapshot +
  kill tool trees) → Reprise → limit; a run Reprised in the last 2 h waits 5, 10, 20, 40, then 60 min after its LATEST limit stop (in-memory streak: a restart forgets it; an
  explicit account switch / re-login ends it). **The addressee set is re-read at the Reprise** (a wake-OFF run created or attached after the pause): such a Reprise is HELD — recorded in `runs.pause_auto.held` (`{at, addressees:['ws@run'…], to}`, epoch-bound, preserved by a merge / migration, cleared once the offender is gone or the run closes; shown by `orchestra run status` as `Auto-Reprise: HELD since … could not wake … told …`, JSON key `autoHeld` only while held) and told ONCE per addressee set (a changed set is news; no in-memory latch, so an app restart repeats nothing) — to the NEAREST ancestor coordinator that can read it (`escalationTarget`: an `escalation` row from the host in ITS run; skipped when its run has wake OFF, its workspace is gone/archived, or it is itself still paused — e.g. unreleased by a resuming ancestor; the live tree first, the bus run tree only for a dangling live chain), else the HUMAN (`openGate` addressed to `human`, asked by the carrier's coordinator, #161 Asks tray). The paused carrier's OWN coordinator is never the recipient: it is a member of the paused run and cannot read. The row/gate and the `held` record are ONE transaction (a failed write records nothing, logs no "escalated", and is retried at the next tick); the run stays PAUSED and is re-evaluated every tick, so detaching the offending run lets the next tick Reprise. Nothing is evaluated while the workspace store is unloaded (every trigger would read as deleted). The row is re-read right before `beginReprise` (a human lift / manual re-pause in between is never Reprised). **#74's `usage_limit` marker of a member is dropped once ITS `reprise` row was sent** (`clearRepriseDeliveredMarkers`, run by `evaluatePausedRuns` after the tick's Reprises and BEFORE #74's candidates, only for a `kind='reprise'` row whose RUN has wake ON — else nothing would deliver it and #74's nudge stays the only restart, manual `run resume` path included: the coordinator's Bilan row at `beginReprise`, a worker's Consigne at `run release`; incremental over `messages.sequence`, a row older than the marker clears nothing) — else #74's generic nudge (429 path: reset unknown + fresh reading ⇒ at once) wakes it a SECOND time next to the Consigne. A trigger whose row was not sent yet (a blocked worker) keeps its marker: #74 stays its safety net. A reset that passed / is unknown with no conclusive reading asks the poller for one (`requestRefresh`, ≤ once per 120 s per account).
- **Account switch / re-login** (`afterAccountChange`; `workspaces.ts:2978` after the migrate re-pin, `api-handlers.ts` in the login watcher and after a saved API key / base URL).
  Only when an auto-paused run has the member as a trigger (migrate) or a trigger pinned to that account (login): the member is stamped `accountChangedAt` (a reading older than
  it was taken for the OLD account / login), the account(s) are **forced** — `refreshAccountsNow({force})` bypasses the ≥180 s cache (`account-usage.ts:296/347`), the default
  login goes through `refreshUsageNow()` — and the runs are re-evaluated AT ONCE: measured 20–25 ms from the switch to `resume_started_at` (rig, fake API), vs "waits for the stored
  reset" on the base. Nothing waiting ⇒ nothing forced (no extra fetch when the switch is OFF). Two overlapping refreshes (the handler's plain one + the forced one) can land out of order: a plain refresh ISSUED BEFORE a forced one never replaces its reading (`setUnlessSuperseded`, `account-usage.ts`; `poll(forced)` / `forcedSeq`, `usage.ts` for the default login) — ordered by ISSUE sequence, never wall-clock, and only against entries a FORCED refresh wrote, so with no forced refresh (switch OFF) every write is master's replace-always (rig arms `relogin_race`, `usage_newer_wins`).
- **Not covered / known limits.** The #249 addendum (an expired / revoked **Connexion** as a second cause) is NOT built: no structural producer exists (`classifyTurnError` reads 429/529
  only) and `PauseAutoReason.reason` is frozen to `'usage_limit'`. A re-login of the DEFAULT `~/.claude` login has no hook (the 60 s global poller picks it up). The default login's
  extra-credit pool is not part of its reading (`usage-reading.ts`, same as #74 today). `run status` shows the auto pause as `paused by host:usage_limit` plus the HELD line while the Reprise is held. An auto pause whose trigger account never yields a usable reading (a gateway stripping the rate-limit headers ⇒ `data` null) and whose reset is unknown stays hard-paused: `TRAP_WAIT_MAX_MS` bounds only the trap and nothing escalates to the coordinator (accepted gap, reviewer-e3 m4). The ancestor check
  walks the live tree first (see Evaluation). A human `run pause` over an auto pause adopts it (`pause_auto` NULL — `setRunPause`, also when it loses a race to the host's write) but still prints "already paused … unchanged".
- **Gates.** `src/shared/pause-auto.test.ts` (policy) · `src/main/pause-auto.test.ts` (real bus, fake seams: carrier rules, merge, repause, evaluation, account change) ·
  `src/main/pause-auto-wiring.test.ts` (the Electron-bound seams, comments stripped before matching) · `src/main/pause-auto-rig.test.ts` over `scripts/e2e-pause-auto.mjs` (the
  `limit_pause` arm drives the REAL agent-sdk producer → activity → bus; the others call `markStoppedOnUsageLimit` and then the real tick, `dispatchMigrateAccountRequest` and
  `accountLoginStart`; fake usage API on a local port, every other fetch refused; scratch
  `ORCHESTRA_HOME`/`HOME`/`CLAUDE_CONFIG_DIR` — `PAUSE_AUTO_REPO=<tree>` runs the SAME script on another tree: the must-FAIL base) · `node scripts/pause-auto/mutate-unit.mjs`
  (in-place mutants, byte-exact restore + `cmp`, every anchor once).

## Prompt queue on usage limit — prompt-queue.ts
While a workspace's account is over its 5h/7d limit, prompts can be parked on
the workspace record (`Workspace.queuedPrompts`, `types.ts` — persisted, so a
queue survives restarts) instead of burning turns on "limit reached" errors.

- **Pure logic** (`accounts.ts`): `usageLimitedUntil(data, now)` — a window
  blocks at utilization ≥ 100; enabled extra-usage under 100% absorbs it;
  returns the LATER blocked reset (or null = usable). `canAutoFlushQueue`
  — auto-delivery requires a reading **fetched after** the newest queued
  prompt that shows the account un-limited (a stale pre-limit snapshot must
  not flush straight into the wall). Both covered in `accounts.test.ts`.
- **Main** (`src/main/prompt-queue.ts`): `addQueuedPrompt` / `removeQueuedPrompt`
  / `flushQueuedPrompts` (clears the queue *before* delivery so a tick +
  "Send now" race can't double-send; failure paths re-queue). Delivery joins
  the queue into ONE turn and reuses the peer-message path: the exported
  `wakeAgentWithPrompt` (`workspaces.ts`; a live SDK session takes it as its next turn, #232 — no typing into a PTY)
  with the same 5s died-immediately insurance (`sdkSessionLive`). `startPromptQueueFlusher`
  ticks every 20s over pure cache reads (`getAccountUsage` / `getLastUsage` —
  no network of its own) and, once a blocked reset time passes, nudges
  `refreshAccountsNow` (throttled 120s per workspace) so the ≥180s account
  cache proves the reset promptly.
- **IPC**: `queue:add` / `queue:remove` / `queue:flush` (force — skips the
  limit check); queue state travels on the normal `workspace:update` events.
- **UI**: `PromptQueueBanner.tsx` above the pane row (see
  [renderer-ipc-ui.md](renderer-ipc-ui.md)).

## Behind a gateway (#766) — `src/shared/usage-gateway.ts`

An API-key account with a custom base URL (Dario) gets ONE upstream subscription's `anthropic-ratelimit-unified-*` headers on every call, even a served one (HTTP 200 + `status: rejected`). Rules, one mutant each (`pnpm run test:usage-gateway-mutants`):
1. HTTP 2xx ⇒ `served`; **every gate reads `gatingWindows(status)`, never `status.data`** — `usage-reading.ts` (queue flush, #74, fleet-Pause auto) and `PromptQueueBanner`.
2. `isGatewayBaseUrl` (host ≠ `api.anthropic.com`) ⇒ `data: null` (no bars) + `gateway {account, routing}` from `x-dario-account` / `x-dario-routing`; `AccountBadge`, `UsageBars` panel and `ResourcesView` show `gatewayText` (« via gateway · gcn-01 · paid »).
3. Only a gateway **429** probe (`refusal`) gates; a direct 429 keeps its header windows; a real turn's usage-limit error is `activity.ts`, untouched. OAuth path unchanged.
`fetchApiKeyUsage` (`account-usage.ts`) calls `readUsageProbe` + `probeStatus`.

**Pool bars (#766 pt 2, `src/shared/dario-pool.ts`)** — for a gateway reading, `fetchDarioPool` (`account-usage.ts`) does `GET <base>/accounts` with the account key (same ≥180 s cache) and `readDarioPool` builds `status.pool`: seats / serviceable / at limit (`status: rejected`), the coolest serviceable seat (its bars show in the strip, panel row and Resources card), and `paid` = no seat serves + a paid route ready, or the probe's `x-dario-routing: paid` (« served by paid fallback — billed », red `PAID` chip). Display-only: never read by a gate. Dario 6.25.2's `/accounts` has no `serviceable` / `paidFallback` field (named in #766): read when present, else derived from `status` + `action`. Measured 2026-12-07 on a live 6.25.2 gateway: it DOES send `serviceable: true` on a `rejected` seat (paid fallback ready), so an explicit verdict only vetoes — a `rejected` seat is never serviceable; the best seat is the gateway's own `bestAccount` when serviceable (a never-read seat reads 0 % yet expiring-first routes to it last), else the coolest.

**Pool breakdown in the usage panel (#766 follow-up)** — `readDarioPool` also returns `seatList` (every seat's 7-day %, `atLimit`, coolest first) and `fetchDarioPool` fetches `GET <base>/analytics/ledger` beside `/accounts`: `readDarioLedgerUsers` (`dario-pool.ts`) sums the ledger's `users` split (day → Tailscale login → model, `priced.users` for USD, both buckets; mobile-club/dario#313, empty before 2026-12-10) over the last `LEDGER_USER_DAYS` = 7 UTC days, per model, most expensive first → `users` + `usersDays` (« Last 7 days · legend · $N »; each row (`PoolUserRow`) = the person's USD at right, the bar cut by model family — `costByFamily` / `MODEL_FAMILIES`, CSS `.model-*`; a click opens one « opus-5-6 $18 » line per model VERSION costing ≥ $1 — `costByModel`, `.usage-pool-models`; every model's calls/cost in the row tooltip; the `/analytics` fallback has no models: one grey bar). No split or nothing in range ⇒ null ⇒ fallback `GET <base>/analytics`: `readDarioUsers` (`dario-pool.ts`) folds its `perClient` (address → `user` = Tailscale login, `perModelCost`) into one row per person, most expensive first (null when absent). `PoolBreakdown` (`UsageBars.tsx`) renders both in the gateway row of the hover panel: a bar only for the seats NOT at their limit (severity colour), the full ones on one « 6 full a, b… » line; the row head says « 3 of 9 seats free » (`gatewayHeadText`, `usage-gateway.ts`) and keeps the whole `gatewayText` when the pool is paid or refused; the variants tried are on the local branch `prototype/usage-pool`; user bars = share of API-equivalent cost over the gateway's in-memory window (« last N requests », Dario keeps 10 000). Wiring pins in `usage-gateway-wiring.test.ts`, mutants P3/P4 in `scripts/usage-gateway-mutants.mjs`.

## UI components
- **AccountBadge.tsx** — `RepoAccountBadge` `:105`, `WorkspaceAccountBadge` `:119`,
  `WorkspaceContextBadge` `:92`. Colour tint by the hotter window
  (≥90% crit/≥75% warn); `loginColor` `:36` hashes the name to a stable HSL.
- **UsageBars.tsx** — slim 5h/7d bars (plus a "Fable" bar when the account has
  a Fable-scoped weekly limit; panel rows show it as "F7D", and an "EX"/"ex"
  bar when the account's pay-as-you-go pool is enabled — `extraUtilization`
  non-null. The extra-credits cell is a spend meter, not a rolling window: it
  has no `resetsAt`, so its tooltip omits the "resets in" clause; it hides
  entirely when the pool is disabled) for the active
  workspace's account, plus a
  hover panel of all accounts sorted hottest-first. An "updated Xm ago" stamp
  (from the snapshot's `fetchedAt`) sits directly on the strip — centered in
  the 7d bar's head, mirroring the account name on the 5h bar — and on each
  panel row, so staleness is visible without hovering.
- **AccountsSettings.tsx** — manage accounts + inheritance checkboxes/chips
  (populated from `listGlobalInheritables`); saves via `setAccounts` then syncs.

## Tests
`accounts.test.ts` covers `expandConfigDir`, `parseCredentials`, `isExpired`,
`parseUsageResponse`, `classifyHttpError`, `resolveWorkspaceAccountId`,
`planAccountMigration` (migrate/noop/error, default-login clear, trimming),
`sanitizeAccountInherit`, `usageLimitedUntil`, and `canAutoFlushQueue`.
`usage-resume.test.ts` covers the auto-resume policy above: the
seconds→ms conversion (both wrong-direction failures), the shared
stop-reason predicate, and every `decideResume` clause — each proven by
mutation to fail on the unfixed logic.
