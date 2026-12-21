// #515 — production wiring of the `/fanoutAcceptance` route: the app's agent-spawn route and the bus behind the pure host half (shared/fanout-acceptance-host.ts).
// Not importable under plain node --test (store / platform seam); fanout-acceptance-wiring.test.ts pins it by source, the rig drives the shared half.
import { dispatchFanoutAcceptance, type AcceptanceHostDeps, type AcceptanceHostResult } from '../shared/fanout-acceptance-host.ts';
import { ackedThrough, send, getBus } from './bus.ts';
import { closeRunsCoordinatedBy, reopenRunsCoordinatedBy } from './bus-run-close.ts';
import { LOOP_REAP_EVERY_MS, reapDeadLoops } from '../shared/fanout-loop-reaper.ts';
import { createLiveForge } from '../shared/fanout-loop-live-forge.ts';
import { log } from './logger';
import { endNoticeDeps, launcherOf } from './fanout-end-notice-host.ts';
import { noticeOf } from '../shared/fanout-acceptance-host.ts';
import { orchestraHome } from './platform/index.ts';
import { store } from './store';
import { detectRemoteUrl, refResolves } from './git';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureTicketBranch } from '../shared/fanout-ticket-branch.ts';
import { sessionKeys } from './session-identity-host.ts';
import { idleClockOf } from './idle-clock.ts';
import { archiveWorkspace, dispatchAgentSpawnRequest, installOrchestraHooks, resolveWaveRunId } from './workspaces';
import { sdkGateProbe, sdkTurnClock, transcriptDirOfWorkspace } from './agent-sdk';
import { sdkHasBackgroundTasks, sdkStartAndDeliver } from './sdk-delivery';
import { wakeHeldForMemory } from './admission-wake';
import { getContainerAccounting } from './container-accounting';
import { cliOfMember } from './pause-trap-host';
import { realKillDeps } from './pause-kill';
import { planToolTrees } from '../shared/pause-procs.ts';
import { idleSinceOf, mergedTurnStart } from '../shared/turn-clock.ts';
import { endedRunning, idleReading, lastAnswerFromTranscript } from '../shared/fanout-loop-idle.ts';

const idleVias = new Map<string, 'ended-running'>(); // #756 rule 3: how the last `idleMs` of each member was read (set by `idleMs`, read by `idleVia` in the same `live` op)

/** #747 cases 1 + 4: the loop's order as a TURN of the member's session — through the Réveil's own delivery (a sleeping member is started, resuming its conversation) behind the same Admission gate (held under low memory, re-entered on release). */
async function deliverOrderNow(id: string, text: string): Promise<'sent' | 'held' | 'failed'> {
  const ws = store.getWorkspace(id);
  if (!ws) return 'failed';
  if (await wakeHeldForMemory(ws, () => deliverOrderNow(id, text), { site: 'fanout-order' })) return 'held';
  return (await sdkStartAndDeliver(id, text)) ? 'sent' : 'failed';
}

/** #747 case 3: is this member WORKING though its session reads idle? A background task its SDK session owns, or a tool process tree of its CLI (the Pause's own planner, read-only). Unknown is never "working". #756 rule 2: a container it started is NOT work (`containersOf` counts it; the loop frees it). */
async function workingByNow(id: string): Promise<'process' | null> {
  if (sdkHasBackgroundTasks(id)) return 'process';
  try {
    const who = await cliOfMember({ wsId: id });
    const cli = who && 'cli' in who ? who.cli : undefined;
    if (cli && planToolTrees(realKillDeps().readTable(), cli).members.length > 0) return 'process';
  } catch { /* unreadable: not working as far as anyone can prove */ }
  return null;
}

const productionDeps: AcceptanceHostDeps = {
  get home() { return orchestraHome(); },
  now: () => new Date().toISOString(),
  isWorkspace: (id) => !!store.getWorkspace(id),
  isLoopRun: (run) => store.getWorkspace(run)?.noAgent === true, // #724
  repoPath: ({ from, repo, implementer, run }) => {
    const byRemote = repo ? store.repos.find((r) => (r.remoteUrl ?? '').replace(/\.git$/, '').toLowerCase().endsWith(`/${repo.toLowerCase()}`) || (r.remoteUrl ?? '').toLowerCase().endsWith(`:${repo.toLowerCase()}`))?.path : undefined;
    return [implementer, from, run].map((id) => (id ? store.getWorkspace(id)?.repoPath : undefined)).find(Boolean) ?? byRemote;
  },
  // The role table does the rest: the `accept-` prefix pins the model (Opus 5.5) and freezes spawnRole='acceptor' (#465/#489).
  spawn: async (i) => {
    const r = await dispatchAgentSpawnRequest({ from: i.from, repoPath: i.repoPath, task: i.task, agent: 'claude', name: i.name });
    return { ok: r.ok, id: r.id, error: r.error };
  },
  verifyCaller: (id, key) => sessionKeys().verify(id, key), // #588: `op: review` is re-proved here, not only by the CLI
  isLive: (id) => { const w = store.getWorkspace(id); return !!w && !w.archived; }, // #588: a deleted or archived reviewer is replaced, a live one woken
  idleMs: (id) => { // idle-rule: the Boucle's idle rule — idle time only for a session that is idle with NOTHING queued or in dispatch for it (`idleReading`); running / waiting / a queued turn = null
    const w = store.getWorkspace(id);
    if (!w) return null;
    const probe = sdkGateProbe(id);
    const clock = sdkTurnClock(id), now = Date.now();
    const endedRunningMs = endedRunning({ status: w.status, gateHeld: probe?.gateHeld, turnStartedAt: clock?.startedAt ?? null, turnEndedAt: clock?.endedAt ?? null, lastStreamMessageAt: probe?.lastStreamMessageAt, now }); // #756 rule 3
    const ms = idleReading({ status: w.status, archived: w.archived, gateHeld: probe?.gateHeld, queuedCount: probe?.queuedCount, pendingPromptCount: probe?.pendingPromptCount, queuedPrompts: w.queuedPrompts?.length, parkedInboxCount: w.parkedInboxCount, idleSince: idleSinceOf(idleClockOf(w), clock), now, endedRunningMs }); // #747: idle SINCE the last turn's end, whatever the spool has applied
    if (ms !== null && w.status === 'running') idleVias.set(id, 'ended-running'); else idleVias.delete(id);
    return ms;
  },
  idleVia: (id) => idleVias.get(id) ?? null,
  turnStartMs: (id) => mergedTurnStart(store.getWorkspace(id)?.lastTurnStartAt, sdkTurnClock(id)), // #731: with `idleMs`, what a wake PRODUCED — a turn started after it, running or ended; #747: the session's own start stamp beside the spool's (case 2)
  workingBy: workingByNow,
  containersOf: (id) => getContainerAccounting().countByWorkspace.get(id) ?? 0, // #753 rule 2: the monitor's cached accounting of the relay-labelled containers
  deliverOrder: deliverOrderNow,
  ackedSeq: (id, seq) => { const db = getBus(); return db ? ackedThrough(db, id, seq) : null; }, // #774 rule 4: the member's receipt, read from the bus cursor
  lastAnswerOf: (id) => { // #731: the tail of the session's transcript (the last 256 KiB), its last assistant text — quoted in the one explicit re-order
    const w = store.getWorkspace(id);
    const dir = w ? transcriptDirOfWorkspace(w) : null;
    if (!w?.sdkSessionId || !dir) return null;
    try {
      const fd = fs.openSync(path.join(dir, `${w.sdkSessionId}.jsonl`), 'r');
      try { const size = fs.fstatSync(fd).size, n = Math.min(size, 256 * 1024), buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, size - n); return lastAnswerFromTranscript(buf.toString('utf8')); } finally { fs.closeSync(fd); }
    } catch { return null; }
  },
  // #587 PR B: `fanout start` — the implementer spawn (the one `impl-` door of a seatRecords run), and liveness = the workspace exists and is not archived
  implementerLive: (id) => { const w = store.getWorkspace(id); return !!w && !w.archived; },
  spawnImplementer: async (i) => {
    const r = await dispatchAgentSpawnRequest({ from: i.from, repoPath: i.repoPath, task: i.task, agent: 'claude', name: i.name, ...(i.baseBranch ? { baseBranch: i.baseBranch } : {}), ...(i.reuseBranch ? { reuseBranch: true } : {}) }, { viaFanoutStart: true });
    return { ok: r.ok, id: r.id, branch: r.branch, held: r.held, error: r.error };
  },
  vouches: (id, key) => !!key && sessionKeys().verify(id, key) === 'ok',
  // the spawn answered but the state write was lost: a live child of the run already named for the ticket is adopted, never duplicated
  orphanImplementer: ({ run, name, recorded, others }) => {
    const named = (b: string): boolean => b === name || (b.startsWith(`${name}-`) && /^\d+$/.test(b.slice(name.length + 1)));
    const w = store.workspaces.find((x) => x.parentId === run && !x.archived && !recorded.includes(x.id) && named(x.branch) && !others.includes(x.branch));
    return w ? { id: w.id, branch: w.branch } : null;
  },
  // #682: a shallow read-only checkout of each target repo at the run target (host-owned dir, reused), so the plan agent READS the code the tickets name; the brief renders these paths
  checkouts: async ({ run, repos, target }) => {
    const run1 = (cmd: string, args: string[]) => new Promise<void>((resolve, reject) => execFile(cmd, args, { timeout: 300_000, maxBuffer: 1 << 20 }, (err, _o, stderr) => (err ? reject(new Error(`${cmd} ${args[0]}: ${String(stderr).trim().slice(0, 200) || err.message}`)) : resolve())));
    const out: Array<{ repo: string; path: string }> = [];
    for (const repo of repos) {
      const dir = path.join(orchestraHome(), 'fanout', run, 'plan-src', repo.replace('/', '__'));
      if (!fs.existsSync(path.join(dir, '.git'))) {
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        await run1('gh', ['repo', 'clone', repo, dir, '--', '--depth', '1', '--no-single-branch']);
        await run1('git', ['-C', dir, 'checkout', '--detach', `origin/${target}`]).catch(() => undefined); // a target that is not a branch of it: the default branch stays
      }
      out.push({ repo, path: dir });
    }
    return out;
  },
  // #683: the loop creates the ticket branch in the target repo (gh API, from the target tip) before the implementer is told its name
  prepareTicketBranch: async ({ repo, target, branch }) => {
    const gh = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => execFile('gh', args, { timeout: 60_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) })));
    await ensureTicketBranch({ repo, target, branch, gh });
  },
  // #599: which repository the implementers' worktrees are made in (the coordinator's, as `repoPath` above) and whether the run target is a ref of it
  worktreeRepo: async ({ run, repoPath }) => {
    const p = repoPath ?? store.getWorkspace(run)?.repoPath;
    const r = store.repos.find((x) => x.path === p);
    return { remote: r?.remoteUrl ?? (p ? (await detectRemoteUrl(p)) ?? null : null), defaultBranch: r?.defaultBranch ?? null }; // remoteUrl is backfilled lazily: ask git when the store has none
  },
  refExists: ({ run, repoPath, ref }) => { const p = repoPath ?? store.getWorkspace(run)?.repoPath; return p ? refResolves(p, ref) : Promise.resolve(true); },
  childrenOf: (run) => store.workspaces.filter((w) => w.parentId === run).map((w) => w.id), // #554 m1: the run owner's direct children
  // #554: the stamp carries the run's switches, so this rewrites the skill only when they changed
  refreshSkills: async (ids) => {
    const done: string[] = [];
    for (const id of ids) { const ws = store.getWorkspace(id); if (ws && ws.host?.kind !== 'sandbox') { await installOrchestraHooks(ws.worktreePath); done.push(id); } }
    return done;
  },
  transcriptDirOf: (id) => { const w = store.getWorkspace(id); return w ? transcriptDirOfWorkspace(w) : null; }, // #614: the Boucle's cost-per-ticket reads these
  closeRun: (run) => { const db = getBus(); if (db) closeRunsCoordinatedBy(db, [run]); }, // #788 rule 1: the run's loop is over — mail of a closed run wakes nobody (the wake sweep, #437)
  reopenRun: (run) => { const db = getBus(); if (db) reopenRunsCoordinatedBy(db, [run]); }, // #788: the loop runs again
  archive: (id) => archiveWorkspace(id), // #629 plan-release (the plan agent once its plan is accepted) / #628 release (an implementer the Boucle replaces)
  post: ({ to, sender, body }) => {
    const ws = store.getWorkspace(to);
    if (!ws) throw new Error(`unknown workspace ${to}`);
    const db = getBus();
    if (!db) throw new Error('the bus is not open');
    send(db, { runId: resolveWaveRunId(ws), sender, recipient: to, kind: 'status', body });
  },
  parentOf: launcherOf, // #1014: the Avis de fin de boucle goes to the Boucle's live parent, nobody else
};

/** #788 — a loop that was killed never ran its own release: at app start and every 10 min the host ends the runs whose loop stopped beating for 10 min (not paused, not ended) — archives their members, closes them on the bus, journals it. */
let reaperStarted = false;

export function startFanoutLoopReaper(): void {
  if (reaperStarted) return; // #845: ONE reaper per host process, whichever host path (app, hostd) starts it
  const look = (): void => {
    reapDeadLoops({
      home: orchestraHome(), now: () => Date.now(),
      isLive: (id) => { const w = store.getWorkspace(id); return w !== undefined && !w.archived; },
      archive: (id) => archiveWorkspace(id), transcriptDirOf: (id) => { const w = store.getWorkspace(id); return w ? transcriptDirOfWorkspace(w) : null; },
      closeRun: (run) => { const db = getBus(); if (db) closeRunsCoordinatedBy(db, [run]); },
      notice: noticeOf(endNoticeDeps()), // #1014: a dead loop's launcher is told once (the mark), a stopped Boucle's already was
      // #788 follow-up: `gh` from the coordinator's checkout (the run's repo, `st.repo` when it names one) closes the dead loop's open PRs
      forgeOf: (run, repo) => { const cwd = store.getWorkspace(run)?.repoPath; return cwd || repo ? createLiveForge({ gh: (args) => new Promise((resolve) => execFile('gh', args, { cwd: cwd || undefined, timeout: 60_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }))), ...(repo ? { repo } : {}) }) : null; },
      log: (l) => log.info(l),
    }).catch((e) => log.warn('fanout: the dead-loop reaper failed', e));
  };
  reaperStarted = true;
  look();
  setInterval(look, LOOP_REAP_EVERY_MS).unref();
}

export function dispatchFanoutAcceptanceRequest(msg: Record<string, unknown>): Promise<AcceptanceHostResult> {
  return dispatchFanoutAcceptance(msg, productionDeps);
}
