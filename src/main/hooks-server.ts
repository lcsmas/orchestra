import { hookBodyCap } from '../shared/hook-body-cap.ts';
import { thrownIsRefusal } from '../shared/feature-report.ts';
import { hostSocketName } from '../shared/host-socket-name.ts';
import { closeAllWatchStreams, startWatchStream } from './watch-host.ts';
import { watchHostDeps } from './watch-wiring.ts';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {
  dispatchRenameRequest,
  dispatchSetBaseRequest,
  dispatchAgentSpawnRequest,
  dispatchPeersRequest,
  dispatchResolveHandleRequest,
  dispatchMessageRequest,
  dispatchBroadcastMessageRequest,
  dispatchAddRepoRequest,
  dispatchDeleteWorkspaceRequest,
  dispatchAttachRequest,
  dispatchSetRepoAssociationRequest,
  dispatchAdoptRepoRequest,
  dispatchVerifyLandedRequest,
  dispatchWhoamiRequest,
  dispatchMigrateAccountRequest,
  dispatchAccountsListRequest,
  dispatchStatusRequest,
  dispatchRunRefreezeRequest,
} from './workspaces';
import { dispatchFanoutAcceptanceRequest } from './fanout-acceptance-wiring.ts';
import { busDivergenceReport } from './bus-mirror.ts';
import { getBus, badRecipientRows as busBadRecipientRows } from './bus.ts';
import { busStatusRunView } from './bus-runs.ts';
import { asleepWaves } from './asleep-wave.ts';
import { workerReleaseAwaitingView } from './worker-release-auto-host';
import { busStatusPausePayload } from './soft-pause.ts';
import { getMemoryGuardSnapshot } from './memory-guard.ts';
import { memoryPausedRunViews } from './pause-memory.ts';
import { countMemberScopes, scopeSupportCached } from './memory-scope.ts';
import { GIB } from '../shared/memory-guard.ts';
import { listHeldStarts } from './admission.ts';
import { listDockerHolds } from './docker-hold-host.ts';
import { getContainerAccounting } from './container-accounting.ts';
import { accountingView } from '../shared/container-accounting.ts';
import { currentMemberMemory } from './member-memory-host.ts';
import { currentBrowserTabMemory } from './browser-tab-memory.ts';
import { watchersStatus } from './watchers.ts';
import { hostSidecarsView } from './host-sidecars.ts';
import { heldStartLabel } from '../shared/admission.ts';
import { store } from './store';
import { resumeStatusView } from './pause-resume.ts';
import { getLiveSwitches } from './bus-settings.ts';
import { serializeSwitches } from '../shared/bus-switches.ts';
import {
  dispatchLinearAddRequest,
  dispatchLinearListRequest,
  dispatchLinearPinRequest,
  dispatchLinearRemoveRequest,
} from './linear-tickets';
import { classifyMessageRoute } from '../shared/broadcast-targets.ts';
import { dispatchLoginUrlRequest } from './login-url';
import { connectedClientKinds, parkedRequests, slackUnreachable } from './host-clients';
import { dispatchAccountsAdmin } from './accounts-admin';
import { collectHostDown } from './host-down';
import { dispatchReloadSkillsRequest } from './agent-sdk';
import { dispatchRestartRequest } from './restart-workspace.ts';
import { dispatchIdentityRequest } from './session-identity-host.ts';
import { dispatchSlackReadRequest } from './slack-read-host.ts';
import { dispatchSlackReplyRequest } from './slack-reply-host.ts';
import { dispatchSlackEditRequest } from './slack-edit-host.ts';
import { slackListeningRulesReply } from './slack-listening-rules-host.ts';
import { dispatchSlackListenRequest } from './slack-listening-host.ts';
import { dispatchNoAgentStart } from './noagent.ts';
import { dispatchHandoffRequest } from './handoff-host.ts';
import { dispatchBrowserRequest, panelsAreLocal } from './browser-cdp-host.ts';
import { dispatchCallRequest } from './call-route-host.ts';
import { followBrowserTabSource } from './browser-tab-source-remote.ts';
import { log } from './logger';
import { orchestraHome } from './platform';
import { prepareSocketForBind } from '../shared/socket-probe.ts';

// Tiny HTTP server bound to a Unix socket. Each workspace's
// .claude/settings.local.json registers Claude Code lifecycle hooks
// (UserPromptSubmit, Stop) whose command POSTs `{id, event}` JSON here, so
// activity tracking is driven 1:1 by Claude's own events instead of by
// scraping the PTY or sampling /proc.
//
// The socket path is exposed to agent sessions via ORCHESTRA_SOCK; the workspace
// id rides on ORCHESTRA_WS_ID. The hook command is env-guarded so it's a
// silent no-op when claude is run outside orchestra.

let server: http.Server | null = null;
let socketPath: string | null = null;
/** #843: the daemon reads the attached app's browser tabs for billing; inert in the app-host (it owns its panels). */
let tabFollower: { stop(): void } | null = null;

function defaultSocketPath(): string {
  // STABLE per-ORCHESTRA_HOME name (hash of the home path), NOT per-PID. The
  // detached session keeper (keeper-client.ts) lets a CLI child OUTLIVE the
  // app process, with ORCHESTRA_SOCK frozen in its env at spawn — a per-PID
  // socket name would go stale at the first app restart and silently break
  // every `orchestra` CLI call and hook (they hard-gate on $ORCHESTRA_SOCK,
  // env-before-pointer-file precedence in cli/index.ts) for the rest of that
  // CLI's life. A stable name keeps the frozen env valid across restarts:
  //  - one binder per home is guaranteed by the single-instance lock (userData
  //    lives under ORCHESTRA_HOME — index.ts), and dev/prod homes differ, so
  //    the hash keeps their sockets distinct;
  //  - a crashed run's stale socket file is unlinked before bind (below), the
  //    same recovery the per-PID name relied on the name change for.
  // The name is ONE definition (shared/host-socket-name.ts): the CLI's live-host guard reads it back (#934).
  // Windows has no filesystem unix sockets — Node's net/http layer instead
  // listens on a named pipe addressed as \\.\pipe\<name>. Both server.listen()
  // and http.request({ socketPath }) accept that string, so the rest of the
  // plumbing (and the pointer file) is identical to the POSIX path.
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${hostSocketName(orchestraHome())}`;
  }
  const dir = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  return path.join(dir, hostSocketName(orchestraHome()));
}

// Stable, well-known pointer file whose contents are the absolute path of the
// live socket. Agents/PTYs get the socket via $ORCHESTRA_SOCK, but a standalone
// CLI launched from an ordinary terminal has no such env var — it reads this
// file to discover where to connect. The socket itself is named per-PID (so a
// crashed run can't collide), which is exactly why we need a fixed indirection.
function pointerFilePath(): string {
  // Relocated under ORCHESTRA_HOME for the dev build so a dev terminal's CLI
  // discovers the dev app's socket, not the packaged app's. Packaged default is
  // the canonical ~/.orchestra/sock. Keep in sync with the CLI's reader
  // (src/cli/index.ts), which applies the same override.
  if (process.env.ORCHESTRA_HOME) return path.join(process.env.ORCHESTRA_HOME, 'sock');
  return path.join(os.homedir(), '.orchestra', 'sock');
}

function writePointerFile(target: string): void {
  try {
    const p = pointerFilePath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, target, { mode: 0o600 });
  } catch (e) {
    log.warn('failed to write socket pointer file', e);
  }
}

function removePointerFile(): void {
  try {
    fs.unlinkSync(pointerFilePath());
  } catch {
    /* missing is fine */
  }
}

/** The fixed socket path of this home — the same across restarts, daemon handovers and app/daemon alternation (a keeper's frozen ORCHESTRA_SOCK stays valid). */
export function hostSocketPath(): string {
  return defaultSocketPath();
}

export function getHookSocketPath(): string | null {
  return socketPath;
}

export async function startHooksServer(): Promise<void> {
  if (server) return;
  const target = defaultSocketPath();
  // A stale socket left by a crashed run is dropped before bind — but ONLY after a connect probe proves nobody listens (#456): the old
  // unconditional unlink let a second host delete the LIVE host's socket. A live listener throws (the caller exits) and the file stays.
  // Filesystem-socket only: Windows named pipes are not files (and auto-release when the owner dies).
  if (process.platform !== 'win32') await prepareSocketForBind(target);

  server = http.createServer((req, res) => {
    // A CLI client can vanish mid-response — `orchestra verify-landed | head -1`
    // closes the pipe as soon as it has its first line, and the socket write
    // then raises EPIPE/ECONNRESET. An 'error' event with no listener on an
    // http.ServerResponse is THROWN (issue #62 B2).
    //
    // Scope of the claim, deliberately narrow: what happens next is that the
    // throw escapes into `process.on('uncaughtException')` in logger.ts, which
    // currently LOGS WITHOUT RETHROWING OR EXITING — so today the process
    // survives and the incident is a log line, not a crash. NOBODY HAS DRIVEN
    // this to a crash, and an earlier version of this comment asserted one; that
    // was unverified and is retracted.
    //
    // This guard is therefore defence in depth, and it is worth having on two
    // counts: it stops a routine client hang-up from being reported as an
    // uncaught exception at all, and it keeps the behaviour correct if that
    // last-resort handler is ever tightened to exit (the usual reason to add
    // one). Handled at the WRITE SITE rather than by widening the process-wide
    // catch-all, which would also hide unrelated crashes.
    // Anything that is not a hang-up is re-surfaced as a warning, not dropped.
    const onHangUp = (err: NodeJS.ErrnoException): void => {
      if (err.code === 'EPIPE' || err.code === 'ECONNRESET') return;
      console.warn('[hooks-server] response error:', err.message);
    };
    res.on('error', onHangUp);
    req.on('error', onHangUp);
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const route = req.url ?? '/';
    // Per-route body cap. Activity/rename payloads are tiny JSON; /spawn carries
    // the new agent's full opening prompt, which routinely runs past a few KB.
    // A too-small cap used to silently `req.destroy()` the connection — the
    // caller saw an empty reply and had to guess that the payload was the
    // culprit — so /spawn gets a generous ceiling while other routes stay
    // locked down, and an over-cap request now answers with a clear 413.
    const maxBytes = hookBodyCap(route); // #774: /fanoutAcceptance carries the loop's orders (≤ 20 000 chars), not a 4 KB JSON
    let body = '';
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooLarge) return; // already over cap — discard the rest, don't buffer
      body += chunk;
      if (body.length > maxBytes) tooLarge = true;
    });
    req.on('end', () => {
      void (async () => {
        const send = (code: number, obj: unknown): void => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (tooLarge) {
          send(413, { ok: false, error: 'payload too large' });
          return;
        }
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(body) as Record<string, unknown>;
        } catch {
          send(400, { ok: false, error: 'invalid JSON' });
          return;
        }
        if (route === '/watch') {
          // #898: `orchestra watch` / `agent wait` — the ONE streaming route: NDJSON of the host's pushes until the client closes (watch-host.ts).
          startWatchStream(req, res, msg, watchHostDeps);
          return;
        }
        try {
          if (route === '/rename') {
            if (typeof msg.id === 'string' && typeof msg.branch === 'string') {
              // `from` = the caller's ORCHESTRA_WS_ID (as /spawn); absent (old CLI, plain shell) = unknown caller (#383).
              send(200, await dispatchRenameRequest(msg.id, msg.branch, typeof msg.from === 'string' ? msg.from : undefined, typeof msg.spaceName === 'string' ? msg.spaceName : undefined));
            } else {
              send(200, { ok: false, error: 'missing id or branch' });
            }
          } else if (route === '/setBase') {
            if (typeof msg.id === 'string' && typeof msg.baseBranch === 'string') {
              send(200, await dispatchSetBaseRequest(msg.id, msg.baseBranch));
            } else {
              send(200, { ok: false, error: 'missing id or baseBranch' });
            }
          } else if (route === '/reloadSkills') {
            // Transient runtime action, so no persistence and nothing to
            // validate beyond the selector: `--all` fans out over live
            // sessions, an explicit id targets one. A workspace with no live
            // session reports `skipped`, not an error — see
            // dispatchReloadSkillsRequest.
            send(
              200,
              await dispatchReloadSkillsRequest({
                id: typeof msg.id === 'string' ? msg.id : undefined,
                all: msg.all === true,
                plugins: msg.plugins === true,
              }),
            );
          } else if (route === '/restart') {
            // orchestra restart <id> [--fresh]: relaunch the workspace's claude
            // process so a fresh boot re-reads CLAUDE.md/settings, WITHOUT
            // touching worktree/branch/commits (issue #111). The surface routing
            // (SDK session, legacy terminal-only wake #228) lives in
            // restart-workspace.ts (classifyRestartMode). `fresh` maps
            // to --fresh (vierge / sdkClear-equivalent).
            if (typeof msg.id === 'string') {
              send(
                200,
                await dispatchRestartRequest({
                  id: msg.id,
                  fresh: msg.fresh === true,
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing id' });
            }
          } else if (route === '/spawn') {
            // #612: `--no-agent --run-command <cmd>` carries no task (no agent will ever read one).
            const noAgentSpawn = msg.noAgent === true;
            if (typeof msg.task === 'string' || noAgentSpawn) {
              send(
                200,
                // #382: the agent route — `name` REQUIRED (an old CLI/skill sends none → refused, nothing created).
                await dispatchAgentSpawnRequest({
                  from: typeof msg.from === 'string' ? msg.from : undefined,
                  repoPath: typeof msg.repoPath === 'string' ? msg.repoPath : undefined,
                  baseBranch: typeof msg.baseBranch === 'string' ? msg.baseBranch : undefined,
                  task: typeof msg.task === 'string' ? msg.task : '',
                  agent: 'claude',
                  detached: msg.detached === true,
                  ...(noAgentSpawn ? { noAgent: { runCommand: typeof msg.runCommand === 'string' ? msg.runCommand : '' } } : {}),
                  model: typeof msg.model === 'string' ? msg.model : undefined,
                  effort: typeof msg.effort === 'string' ? msg.effort : undefined,
                  name: typeof msg.name === 'string' ? msg.name : undefined,
                  ...(typeof msg.spaceName === 'string' ? { spaceName: msg.spaceName } : {}),
                  ...(typeof msg.ticket === 'string' ? { ticket: msg.ticket } : {}),
                  profile: typeof msg.profile === 'string' ? msg.profile : undefined, // #401/#1160: answered, never applied
                  // #480: explicit account (absent → the caller's, resolved host-side by resolveChildAccount).
                  account: typeof msg.account === 'string' ? msg.account : undefined,
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing task' });
            }
          } else if (route === '/peers') {
            send(
              200,
              await dispatchPeersRequest({
                from: typeof msg.from === 'string' ? msg.from : undefined,
                stats: msg.stats === true,
              }),
            );
          } else if (route === '/resolveHandle') {
            // #144 — id+name of every live workspace, for the CLI `send --to`
            // canonicalizer. Read-only, no caller context needed.
            send(200, dispatchResolveHandleRequest());
          } else if (route === '/message') {
            // THREE shapes on one route (issue #86). The discrimination is pure
            // and lives in `shared/broadcast-targets.ts` so it is actually
            // testable — this file imports Electron transitively and cannot be
            // reached by the test runner.
            //   { to: '<id>' }        -> single target, the ORIGINAL contract,
            //                            answering the ORIGINAL {ok,delivery,branch}
            //                            so an older CLI is byte-for-byte unaffected
            //   { to: ['<id>', ...] } -> broadcast to an explicit list
            //   { children: true }    -> broadcast to the caller's DIRECT children
            // Broadcasts answer `{ok, results:[...]}` instead: a per-target
            // report cannot be squeezed into one `delivery` field without lying
            // about which target it describes.
            const from = typeof msg.from === 'string' ? msg.from : undefined;
            // #169 — the surviving out-of-band escape, and the SINGLE explicit
            // bypass for BOTH the single-target and broadcast paths (F3 /
            // D-W8-1). A broadcast is NOT exempt by virtue of being a broadcast:
            // `dispatchBroadcastMessageRequest` threads this same flag per target,
            // so the #86 group-stop bypasses the refusal ONLY when the caller
            // passed --emergency, while a plain `--to <peer>` of coordination text
            // is refused (#441: every target) exactly like the positional send.
            const emergency = msg.emergency === true;
            const shape = classifyMessageRoute(msg);
            if (shape.kind === 'single') {
              send(
                200,
                await dispatchMessageRequest({ from, to: shape.to, text: msg.text as string, emergency }),
              );
            } else if (shape.kind === 'broadcast') {
              send(
                200,
                await dispatchBroadcastMessageRequest({
                  from,
                  to: shape.to,
                  children: shape.children,
                  text: msg.text as string,
                  // #169 P4 (F3 / D-W8-1): the broadcast is gated too — only an
                  // explicit --emergency bypasses, and it does so by threading
                  // this flag through, not by being a broadcast.
                  emergency,
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing to or text' });
            }
          } else if (route === '/addRepo') {
            if (typeof msg.path === 'string') {
              send(200, await dispatchAddRepoRequest({ path: msg.path }));
            } else {
              send(200, { ok: false, error: 'missing path' });
            }
          } else if (route === '/deleteWorkspace') {
            if (typeof msg.id === 'string') {
              send(200, await dispatchDeleteWorkspaceRequest({ id: msg.id, removeVolumes: msg.removeVolumes === true }));
            } else {
              send(200, { ok: false, error: 'missing id' });
            }
          } else if (route === '/attach') {
            if (typeof msg.id === 'string') {
              send(
                200,
                await dispatchAttachRequest({
                  id: msg.id,
                  parentId: typeof msg.parentId === 'string' ? msg.parentId : null,
                  noRestart: msg.noRestart === true, // #142
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing id' });
            }
          } else if (route === '/setRepoAssociation') {
            if (typeof msg.id === 'string') {
              send(
                200,
                await dispatchSetRepoAssociationRequest({
                  id: msg.id,
                  // Absent → clear, mirroring how /attach reads a missing
                  // parentId as a detach.
                  repoPath: typeof msg.repoPath === 'string' ? msg.repoPath : null,
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing id' });
            }
          } else if (route === '/adoptRepo') {
            if (typeof msg.id === 'string') {
              send(
                200,
                await dispatchAdoptRepoRequest({
                  id: msg.id,
                  repoPath: typeof msg.repoPath === 'string' ? msg.repoPath : undefined,
                  baseBranch: typeof msg.baseBranch === 'string' ? msg.baseBranch : undefined,
                  noRestart: msg.noRestart === true, // #142
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing id' });
            }
          } else if (route === '/verifyLanded') {
            if (typeof msg.id === 'string') {
              send(
                200,
                await dispatchVerifyLandedRequest({
                  id: msg.id,
                  from: typeof msg.from === 'string' ? msg.from : undefined,
                  into: typeof msg.into === 'string' ? msg.into : undefined,
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing id' });
            }
          } else if (route === '/busStatus') {
            // #116. Read-only: the shadow mirror's divergence counters, in the
            // frozen ledger-#123 shape. Same builder the IPC method uses, so
            // `orchestra bus-status` and #118's pane can never print different
            // numbers.
            //
            // #134 — when the CLI supplies its own resolved `runId` (from the
            // plumbed `$ORCHESTRA_RUN_ID`), also return that run's FROZEN flags
            // beside the LIVE ones, and echo the run id the CLI addressed. The
            // report's own `runId` is the MAIN process's mirror id (a per-boot
            // `host-…`, D1); the CLI must print the WAVE run it belongs to, not
            // the host's. Read-only: `runFlags` and `getLiveSwitches` never
            // write, and there is still no input that mutates anything.
            const report = busDivergenceReport();
            const cliRunId = typeof msg.runId === 'string' ? msg.runId.trim() : '';
            let runFlagsExtra: Record<string, unknown> = {};
            if (cliRunId) {
              // Frozen flags come from the run row (all-OFF for an unknown run / a null
              // bus — the coexistence-safe direction); live from the store; the hold
              // (#204) rides along. One pure view, pinned by bus-run-hold.test.ts (H1).
              runFlagsExtra = busStatusRunView(getBus(), cliRunId, serializeSwitches(getLiveSwitches()));
              // #254: the pause governing this run + its roster ("N/M en pause — manquent : …"); absent when not paused (older shape unchanged).
              try {
                const pdb = getBus();
                if (pdb) runFlagsExtra = { ...runFlagsExtra, ...busStatusPausePayload(pdb, cliRunId, (id) => { const w = store.getWorkspace(id); return w ? (w.name ?? w.branch ?? id) : null; }) };
              } catch {
                /* a pause read never breaks bus-status */
              }
              // #255: "N/M repris — manquent : …" while a Reprise is open (read-only; absent otherwise, so a never-paused run's reply is unchanged).
              try {
                const repDb = getBus();
                const reprise = repDb ? resumeStatusView(repDb, cliRunId) : null;
                if (reprise) runFlagsExtra = { ...runFlagsExtra, reprise };
              } catch {
                /* an unreadable roster never breaks bus-status */
              }
              // #351: finished workers still waiting for a Congé.
              try {
                const conge = workerReleaseAwaitingView(cliRunId);
                if (conge) runFlagsExtra = { ...runFlagsExtra, conge };
              } catch {
                /* an unreadable roster never breaks bus-status */
              }
            }
            // #144 — flag any message whose recipient is not a full workspace id
            // (the canary's short handles). Cross-run: a bad recipient anywhere
            // in the bus is a delivery hazard, not scoped to the caller's run.
            // Null bus → count 0 (nothing to report, D1). `badRecipientCount` is
            // the authoritative total; `badRecipients` is a capped sample so a
            // huge bus does not return an unbounded list.
            // D1 (ledger #329): the runs REALLY under a memory Pause on the bus. A failed read is OMITTED (null) so the CLI falls back to the guard's word — never a fabricated "none".
            const memPausedRuns = memoryPausedRunViews(getBus(), (id) => { const w = store.getWorkspace(id); return w ? (w.name ?? w.branch ?? undefined) : undefined; });
            const containersView = accountingView(getContainerAccounting()); // ONE read: the view and its labels must come from the same snapshot (a read across the stale limit would pair 'ok' with no labels)
            const membersView = currentMemberMemory();
            const browserTabsView = currentBrowserTabMemory(); // #394: a read of the tabs' own pids, not the table; undefined (no panel module) → the CLI prints no line
            const down = await collectHostDown().catch(() => null); // #460: what a boot with nobody logged in left down (Slack, accounts) and why; a failed read is OMITTED, never « nothing »
            const badDb = getBus();
            const allBad = badDb ? busBadRecipientRows(badDb) : [];
            const badRecipientCount = allBad.length;
            const badRecipients = allBad.slice(0, 50).map((r) => ({
              sequence: r.sequence,
              run_id: r.run_id,
              sender: r.sender,
              recipient: r.recipient,
            }));
            send(200, {
              ok: true,
              ...report,
              ...runFlagsExtra,
              badRecipientCount,
              badRecipients,
              // #285: the host-wide memory guard state (not run-scoped) — the CLI prints it as the `memory:` line.
              memoryGuard: getMemoryGuardSnapshot(),
              // D1 (ledger #329): the runs REALLY under a memory Pause on the bus — the guard's own `pause` only means "due now".
              ...(memPausedRuns ? { memoryPausedRuns: memPausedRuns } : {}),
              // #320: the Plafond mémoire as configured NOW (levels from Garde mémoire, applied at each member's next session start) + what exists on this host.
              memoryCap: (() => {
                const st = store.getMemoryGuardSettings();
                const sup = scopeSupportCached();
                return { softBytes: Math.round(st.capSoftGb * GIB), hardBytes: Math.round(st.capHardGb * GIB), scopes: sup.ok ? (countMemberScopes()?.total ?? null) : null, unlimited: sup.ok ? (countMemberScopes()?.unlimited ?? 0) : 0, supported: sup.ok, ...(sup.ok ? {} : { unsupportedReason: sup.reason }) };
              })(),
              // #293: container memory per workspace + unattributed containers (the LAST monitor tick's accounting — never a Docker call here); the CLI prints the `containers:` line.
              containers: containersView,
              containerLabels: Object.fromEntries(containersView.attributed.map((a) => [a.wsId, heldStartLabel(store.getWorkspace(a.wsId), a.wsId)])),
              // #286: starts HELD for low memory (release order is the CLI's `held starts:` line); empty = nothing held.
              // #328: per-member scope memory + live Reliquats (a fresh short-cached read; sysfs only); the CLI prints the `reliquats:` line.
              members: membersView,
              memberLabels: Object.fromEntries(membersView.tracked.map((m) => [m.wsId, heldStartLabel(store.getWorkspace(m.wsId), m.wsId)])),
              // #394: browser tabs per workspace (renderer memory, already part of each workspace's row on the Resources page); the CLI prints the `browser tabs:` line.
              ...(browserTabsView ? { browserTabs: browserTabsView, browserTabLabels: Object.fromEntries(browserTabsView.byWorkspace.map((w) => [w.wsId, heldStartLabel(store.getWorkspace(w.wsId), w.wsId)])) } : {}),
              // #330: the directory watchers' health (every armed watcher; a degraded one has its since / last error / fallback) — the CLI prints the `watchers:` block.
              watchers: watchersStatus(),
              // #458: which clients are attached (desktop / phone / slack) and the requests parked with NONE of them — the CLI prints the `clients:` line.
              clients: connectedClientKinds(),
              parked: parkedRequests().map((r) => ({ ...r, label: heldStartLabel(store.getWorkspace(r.wsId), r.wsId) })),
              slackUnreachable: slackUnreachable().map((r) => ({ ...r, label: heldStartLabel(store.getWorkspace(r.wsId), r.wsId) })),
              // #844: the opt-in sidecars the host runs (Slack bot, phone, Claude Code update) — the CLI prints the `sidecars:` block.
              sidecars: hostSidecarsView(),
              ...(down ? { down } : {}),
              // #428: the vagues asleep right now (an open episode: since when, what remains, was the coordinator told); empty = none — the CLI prints no line.
              asleepWaves: asleepWaves(),
              // #321: container create/start HELD at a member's Docker relay for low memory; the CLI prints the `docker holds:` line (absent when none).
              dockerHolds: listDockerHolds().map((h) => ({ wsId: h.wsId, label: heldStartLabel(store.getWorkspace(h.wsId), h.wsId), hold: h.hold })),
              heldStarts: listHeldStarts().map((h) => {
                const w = store.getWorkspace(h.wsId);
                return { wsId: h.wsId, label: heldStartLabel(w, h.wsId), kind: h.kind, since: h.since, coordinator: h.coordinator, seq: h.seq };
              }),
            });
          } else if (route === '/runRefreeze') {
            // #156 — ADMIN re-freeze of a FLAT mission's frozen switch flags. A
            // flat orchestrator (plain children only, never a promoted sub-OPS)
            // never hits D1b's wave-boundary re-freeze, so its mission's flags are
            // stuck at its first anchor forever; this is the explicit operator path
            // to pick up a later flip. The gate (mission-only, refuse while a child
            // is live mid-turn, no late insert) lives in dispatchRunRefreezeRequest
            // + the pure refreezeMissionRun — the store side owns the live-child
            // observable (`isRunning`) the bus cannot see.
            send(
              200,
              dispatchRunRefreezeRequest({
                runId: typeof msg.runId === 'string' ? msg.runId : undefined,
                only: typeof msg.only === 'string' ? msg.only : undefined,
              }),
            );
          } else if (route === '/whoami') {
            if (typeof msg.id === 'string') {
              send(200, dispatchWhoamiRequest({ id: msg.id, key: typeof msg.key === 'string' ? msg.key : undefined })); // #401: the key vouches the caller for the held-profile row
            } else {
              send(200, { ok: false, error: 'missing id' });
            }
          } else if (route === '/migrateAccount') {
            if (typeof msg.id === 'string') {
              send(
                200,
                await dispatchMigrateAccountRequest({
                  id: msg.id,
                  // A null/empty accountId migrates back to the default login.
                  accountId: typeof msg.accountId === 'string' ? msg.accountId : null,
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing id' });
            }
          } else if (route === '/loginUrl') {
            // Browser-open intercepted inside an account login PTY (via the
            // xdg-open/open shim → `orchestra login-url`): open it in that
            // account's isolated login window instead of the system browser.
            if (typeof msg.accountId === 'string' && typeof msg.url === 'string') {
              send(200, await dispatchLoginUrlRequest({ accountId: msg.accountId, url: msg.url }));
            } else {
              send(200, { ok: false, error: 'missing accountId or url' });
            }
          } else if (route === '/linearAdd') {
            if (typeof msg.ref === 'string') {
              send(
                200,
                await dispatchLinearAddRequest({
                  ref: msg.ref,
                  repoPath: typeof msg.repoPath === 'string' ? msg.repoPath : undefined,
                  spawn: msg.spawn === true,
                  model: typeof msg.model === 'string' ? msg.model : undefined,
                  from: typeof msg.from === 'string' ? msg.from : undefined,
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing ref' });
            }
          } else if (route === '/linearList') {
            send(200, await dispatchLinearListRequest({ mine: msg.mine === true }));
          } else if (route === '/linearRemove') {
            if (typeof msg.ref === 'string') {
              send(200, await dispatchLinearRemoveRequest({ ref: msg.ref }));
            } else {
              send(200, { ok: false, error: 'missing ref' });
            }
          } else if (route === '/linearPin') {
            if (typeof msg.ref === 'string') {
              send(
                200,
                await dispatchLinearPinRequest({
                  ref: msg.ref,
                  workspaceId: typeof msg.workspaceId === 'string' ? msg.workspaceId : undefined,
                  from: typeof msg.from === 'string' ? msg.from : undefined,
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing ref' });
            }
          } else if (route === '/status') {
            // Agent-authored one-line status note (`orchestra status`). An
            // absent/empty `text` clears the note.
            if (typeof msg.id === 'string') {
              send(
                200,
                await dispatchStatusRequest({
                  id: msg.id,
                  text: typeof msg.text === 'string' ? msg.text : undefined,
                }),
              );
            } else {
              send(200, { ok: false, error: 'missing id' });
            }
          } else if (route === '/accounts') {
            send(200, dispatchAccountsListRequest());
          } else if (route === '/accountsAdmin') {
            // #762: `orchestra accounts add|set|remove|env|env-file|login|check` and `orchestra repos list|set-account` — acts on the running store (main/accounts-admin.ts).
            send(200, await dispatchAccountsAdmin(msg));
          } else if (route === '/identity') {
            // #379 / ADR 0008: a session's CURRENT run + generation, resolved by the host on every bus CLI call
            // (`{id, key}` → `{ok, runId, generation}`; a replaced session's key → `superseded`). Never logs/echoes the key.
            send(200, dispatchIdentityRequest(msg));
          } else if (route === '/noagent/start') {
            // #612: start (or confirm) the DETACHED command of a no-agent workspace — the host mints + registers its session key, so `/identity` vouches it as the run's coordinator. Idempotent: a live command is never re-keyed.
            send(200, await dispatchNoAgentStart(msg));
          } else if (route === '/handoff') {
            // #466: `orchestra handoff` — `{id, key, summary}`; the summary shape + the open run are checked host-side, the context ends at the turn end.
            send(200, dispatchHandoffRequest(msg));
          } else if (route === '/fanoutAcceptance') {
            // #515: `orchestra fanout state set --spec` / `acceptance freeze|spawn` ask the HOST to spawn a ticket's `accept-` writer / post the freeze status (shared/fanout-acceptance-host.ts).
            send(200, await dispatchFanoutAcceptanceRequest(msg));
          } else if (route === '/browser') {
            // #395 / ADR 0009: `orchestra browser` asks for ITS workspace's agent-browser endpoint — `{id, key}` is verified against
            // the session-key registry (no key / stale key / another workspace's id = refused); the reply carries a proxy URL, never a key.
            send(200, await dispatchBrowserRequest(msg));
          } else if (route === '/call') {
            // #904 / ADR 0016: the generated grammar's ONE route — `{id, key, method, args, target?}`; the method must be a CLI_REGISTRY entry, caller + target resolved here, every write journaled (call-route-host.ts).
            send(200, await dispatchCallRequest(msg));
          } else if (route === '/slackRead') {
            // #815: `orchestra slack read` — more of THIS workspace's fil lié thread; `{id, key}` verified, the thread never an argument (slack-read-host.ts).
            send(200, await dispatchSlackReadRequest(msg));
          } else if (route === '/slackReply') {
            // #850: `orchestra slack reply` — the fil lié agent posts ONE message in ITS thread; `{id, key}` verified, only the fil lié workspace allowed (slack-reply-host.ts).
            send(200, await dispatchSlackReplyRequest(msg));
          } else if (route === '/slackListeningRules') {
            send(200, slackListeningRulesReply(msg)); // #1078: the SessionStart hook's « does this workspace listen? »
          } else if (route === '/slackEdit') {
            // #873: `orchestra slack edit` — the fil lié agent corrects ONE message it posted with `reply` in ITS thread; `{id, key}` verified, the ts must be its own post (slack-edit-host.ts).
            send(200, await dispatchSlackEditRequest(msg));
          } else if (route === '/slackListen') {
            // #1075: `orchestra slack open | list | close` — this workspace's écoutes; `{id, key}` verified, the caller never an argument (slack-listening-host.ts).
            send(200, await dispatchSlackListenRequest(msg));
          } else {
            // Unknown route (incl. the retired `/event` activity POST — activity rides the spool, #378): answered empty, as ever.
            send(200, {});
          }
        } catch (e) {
          log.error(`hook route ${route} failed`, e);
          send(200, { ok: false, error: e instanceof Error ? e.message : 'internal error', ...(thrownIsRefusal(e) ? {} : { failed: true }) });
        }
      })();
    });
    req.on('error', () => {
      /* noop */
    });
  });

  server.on('error', (err) => {
    /* keep alive — a single connection error must not tear down the server */
    log.warn('hooks server connection error', err);
  });

  await new Promise<void>((resolve, reject) => {
    const onBindError = (err: Error): void => {
      server = null; // a bind that failed owns nothing: stopHooksServer must not touch the socket or pointer file of whoever holds them
      reject(err);
    };
    server!.once('error', onBindError);
    server!.listen(target, () => {
      server!.removeListener('error', onBindError);
      socketPath = target;
      log.info(`hooks server listening on ${target}`);
      // Tighten the socket file's mode (owner-only) on POSIX. Named pipes on
      // Windows have no file mode; their ACL is inherited and chmod is a no-op
      // that would just throw, so skip it there.
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(target, 0o600);
        } catch {
          /* best-effort: socket file mode tightening */
        }
      }
      writePointerFile(target);
      tabFollower ??= followBrowserTabSource({ enabled: () => !panelsAreLocal(), warn: (m, e) => log.warn(m, e) });
      resolve();
    });
  });
}

export function stopHooksServer(): void {
  closeAllWatchStreams(); // #898: a streaming `/watch` connection would keep `server.close` waiting
  tabFollower?.stop();
  tabFollower = null;
  if (server) {
    try {
      server.close();
    } catch {
      /* ignore */
    }
    server = null;
  }
  if (socketPath) {
    // POSIX socket files must be unlinked; Windows named pipes release on close.
    if (process.platform !== 'win32') {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        /* ignore */
      }
    }
    socketPath = null;
    removePointerFile(); // only the owner of the socket removes the pointer to it (#456: a refused second host leaves the live one's pointer)
  }
}
