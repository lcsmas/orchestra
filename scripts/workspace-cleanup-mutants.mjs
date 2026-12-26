#!/usr/bin/env node
// #352 — mutation sweep of the delayed delete (archived, agent-spawned workspaces): each mutant edits a COPY of src/ (nothing in the repo) and must turn
// scripts/workspace-cleanup.real-host.rig.ts red (the real host over real git repositories). Controls: the unmutated copy passes with 0 skipped; every anchor
// resolves exactly once. Run: node scripts/workspace-cleanup-mutants.mjs [--only M01,M07] [--check-anchors]  (pnpm run test:workspace-cleanup-mutants)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureReport, linkRuntime } from './mutant-rig-copy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const RIG = 'scripts/workspace-cleanup.real-host.rig.ts';
const DL = 'src/shared/workspace-cleanup-delay.ts', PU = 'src/shared/workspace-cleanup.ts';
const SW = 'src/main/workspace-cleanup.ts', LO = 'src/main/workspace-loss.ts', WS = 'src/main/workspaces.ts';

/** [id, file, [[from, to], …]] — `from` must occur exactly once in `file`. */
export const MUTANTS = [
  ['M01-delay-ignored', SW, [['if (now - ws.archivedAt < delayDays * DAY_MS)', 'if (false as boolean)']]],
  ['M02-zero-is-not-off', SW, [['|| delayDays === 0 ||', '||']]],
  ['M03-human-workspaces-are-candidates', SW, [["ws.host?.kind !== 'sandbox' && isAgentSpawned(ws)", "ws.host?.kind !== 'sandbox'"]]],
  ['M04-dirty-files-are-clean', LO, [['if (dirty.length) lost.push', 'if (false as boolean) lost.push']]],
  ['M05-nested-repos-not-searched', LO, [["if (e.name === '.git') repos.push", "if (e.name === '.git' && !rel) repos.push"]]],
  ['M06-detached-commit-is-safe', LO, [["if (branch === null && head !== null &&", 'if (false as boolean && head !== null &&']]],
  ['M07-unpushed-commit-is-safe', LO, [['if (unpushed) lost.push', 'if (false as boolean) lost.push']]],
  ['M08-stash-is-safe', LO, [["!== null) lost.push(`stash in ${rel}`);", "=== 'never') lost.push(`stash in ${rel}`);"]]],
  ['M09-git-error-is-clean', LO, [['lost.push(`git error in ${rel}: ${errorLine(e)}`);', 'void e;']]],
  ['M10-broken-repo-answered-by-its-parent', LO, [['if ((await realpath(top)) !== dir) throw', 'if (false as boolean) throw']]],
  ['M11-host-files-block', LO, [['!(hostFile?.(p)) && ', '']]],
  ['M12-linked-worktree-judged-as-a-clone', LO, [["!inside(commonDir, root) ? 'worktree' : 'clone';", "!inside(commonDir, root) ? 'clone' : 'clone';"]]],
  ['M13-nested-worktree-left-registered', SW, [['await unregister(root, repos);', 'void unregister;']]],
  ['M14-no-record', SW, [["await record({ at: clock(), event: 'deleting',", "void ({ at: clock(), event: 'deleting',"]]],
  ['M15-unarchive-during-the-check-loses', SW, [["if (!w || !w.archived || w.archivedAt !== archivedAt) return 'unarchived during the sweep';", "if (!w) return 'gone';"]]],
  ['M16-unarchive-during-the-delete-loses', WS, [["  await passDeleteGuard(id, opts, 'removing');\n  clearScrollback(id);\n  await clearInbox(id);\n  try {", '  clearScrollback(id);\n  await clearInbox(id);\n  try {']]],
  ['M17-no-check-at-the-instant-of-deletion', SW, [['blocked = again.lost;', 'blocked = [];']]],
  ['M18-kept-is-rechecked-at-once', SW, [["if (awaitingRecheck(ws.cleanupBlocked?.at, archivedAt, clock())) return 'keep';", '']]],
  ['M19-reason-not-recorded', SW, [['await store.upsertWorkspace({ ...fresh, cleanupBlocked: { at: now, reasons } });', 'void fresh;']]],
  ['M20-pause-ignored', SW, [["if (pauseRefusal(ws, 'auto') !== null) return 'its run is paused';", ''], ["return pauseRefusal(w, 'auto') !== null ? 'paused during the sweep' : null;", 'return null;']]],
  ['M21-shared-directory-deleted', SW, [['return { lost: [...sharing.map(', 'return { lost: [...[].map(']]],
  ['M22-clone-with-an-outside-worktree-deleted', LO, [['if (outside.length) lost.push', 'if (false as boolean) lost.push']]],
  ['M23-files-without-a-repository-are-clean', LO, [['if (files.length) lost.push', 'if (false as boolean) lost.push']]],
  ['M24-all-at-once', SW, [['    for (const { id } of candidates()) {\n      try {', '    await Promise.all(candidates().map(async ({ id }) => {\n      try {'], ["        log.warn(`cleanup: ${id} skipped`, e);\n      }\n    }", "        log.warn(`cleanup: ${id} skipped`, e);\n      }\n    }));"]]],
  ['M26-no-last-look-before-the-directory-goes', SW, [['const again = await check(ws);', "const again = phase === 'removing' ? { lost: [], repos } : await check(ws);"]]],
  ['M27-hidden-edits-are-clean', LO, [['dirty.push(...(await hiddenEdits(dir))', 'void (await hiddenEdits(dir))']]],
  ['M28-bare-repository-deleted', LO, [["&& has('refs', true)) bare.push(rel);", "&& has('refs', true)) void rel;"]]],
  ['M29-a-parent-rename-reads-as-a-spawn', 'src/shared/naming-policy.ts', [['return !!ws.namedByParent && !ws.namedByRename;', 'return !!ws.namedByParent;']]],
  ['M30-a-frozen-role-is-enough', 'src/shared/worker-release.ts', [['if (!namedAtSpawn(ws)) return false;', 'if (!namedAtSpawn(ws)) return !!ws.spawnRole;']]],
  ['M31-a-pending-dispatch-is-deleted', SW, [["return 'a dispatch is bringing it back';", 'return null;']]],
  ['M32-report-never-lists-a-delete', SW, [["verdict: reasons.length ? 'keep' : 'delete', reasons });", "verdict: 'keep', reasons });"]]],
  ['M33-report-drops-the-reasons', SW, [['const reasons = early !== null ? [early] : (await check(ws)).lost;', "const reasons = early !== null ? [early] : (await check(ws)).lost.map(() => 'kept');"]]],
  ['M34-a-live-workspace-is-a-candidate', SW, [['return !!ws.archived && ws.host', 'return ws.host']]],
  ['M35-a-sandbox-workspace-is-a-candidate', SW, [["ws.host?.kind !== 'sandbox' && isAgentSpawned", 'isAgentSpawned']]],
  ['M36-default-is-not-7-days', DL, [['DEFAULT_CLEANUP_DELAY_DAYS = 7;', 'DEFAULT_CLEANUP_DELAY_DAYS = 8;']]],
  ['M37-the-setting-is-not-stored', SW, [['await store.setCleanupDelayDays(next as number);', '']]],
  ['M38-kept-is-never-rechecked', PU, [['now - blockedAt < CLEANUP_RECHECK_MS;', 'now >= 0;']]],
  ['M39-a-missing-directory-is-clean', LO, [['return { lost: [`the workspace directory cannot be read: ${errorLine(e)}`], repos };', 'void e; return { lost: [], repos };']]],
  ['M40-unarchive-accepted-during-the-removal', WS, [['if (tree.some((w) => removingWorktrees.has(w.id))) throw', 'if (false as boolean) throw']]],
  ['M41-no-timer', SW, [['timers = [setTimeout(tick, FIRST_SWEEP_MS), setInterval(tick, SWEEP_EVERY_MS)];', 'void tick;']]],
  ['M42-a-no-agent-row-is-not-agent-spawned', 'src/shared/worker-release.ts', [['return !!ws.spawnRole || !ws.formerBranch;', 'return !!ws.spawnRole;']]],
  ['M25-two-sweeps-overlap', SW, [['if (sweeping || delayDays === 0', 'if (delayDays === 0']]],
];

const copy = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-cleanup-mut-'));
  fs.cpSync(path.join(REPO, 'src'), path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (const f of fs.readdirSync(path.join(REPO, 'scripts'))) if (f.startsWith('.r2-') || f === path.basename(RIG)) fs.copyFileSync(path.join(REPO, 'scripts', f), path.join(dir, 'scripts', f));
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO, f), path.join(dir, f));
  linkRuntime(REPO, dir);
  return dir;
};
const runRig = (dir) =>
  spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--test', '--test-reporter=tap', '--test-force-exit', RIG], {
    cwd: dir, encoding: 'utf8', timeout: 240_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ORCHESTRA_SESSION_KEY: '', ORCHESTRA_WS_ID: '', ORCHESTRA_SOCK: '' },
  });
const apply = (dir, [id, file, subs]) => {
  const p = path.join(dir, file);
  let text = fs.readFileSync(p, 'utf8');
  for (const [from, to] of subs) {
    const n = text.split(from).length - 1;
    if (n !== 1) throw new Error(`${id}: anchor occurs ${n} times in ${file}: ${from}`);
    text = text.replace(from, () => to);
  }
  fs.writeFileSync(p, text);
};

const picked = MUTANTS.filter((m) => !only || only.has(m[0].split('-')[0]));
if (args.includes('--check-anchors')) {
  for (const [id, file, subs] of picked) {
    const text = fs.readFileSync(path.join(REPO, file), 'utf8');
    for (const [from] of subs) if (text.split(from).length !== 2) { console.error(`${id}: anchor not unique/absent in ${file}: ${from}`); process.exit(1); }
  }
  console.log(`${picked.length} anchors ok`);
  process.exit(0);
}

let failed = 0;
{
  const dir = copy();
  const r = runRig(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.status !== 0 || !/^# skipped 0$/m.test(r.stdout)) {
    console.error(`CONTROL dirty (exit ${r.status}):\n${failureReport(r.stdout, r.stderr)}`);
    process.exit(1);
  }
  console.log('control: green');
}
for (const m of picked) {
  const dir = copy();
  apply(dir, m);
  const r = runRig(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  // killed = a test FAILED (a timeout or a crash that never ran a test proves nothing)
  const killed = r.status !== 0 && /^not ok /m.test(r.stdout);
  console.log(`${killed ? 'killed ' : 'SURVIVED'}  ${m[0]}`);
  if (!killed) failed++;
}
console.log(`${picked.length - failed}/${picked.length} killed`);
process.exit(failed ? 1 : 0);
