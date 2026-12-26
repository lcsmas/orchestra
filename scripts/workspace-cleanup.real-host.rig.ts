// #352 criteria tests: the REAL host modules (createWorkspace → archiveWorkspace → the sweep → deleteWorkspace; `orchestra workspace
// cleanup-report` through the real /call route) over a scratch HOME, real git repositories with a bare remote and gitignored nested repos.
// Run by src/main/workspace-cleanup.test.ts under scripts/.r2-register.mjs (store.ts imports directory modules the plain suite loader cannot resolve).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Workspace } from '../src/shared/types.ts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-cleanup-')));
process.env.HOME = tmp;
process.env.ORCHESTRA_HOME = path.join(tmp, '.orchestra');
process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n');
fs.mkdirSync(path.join(tmp, '.orchestra'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'userdata', 'orchestra'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'userdata', 'orchestra', 'store.json'), JSON.stringify({ repos: [], workspaces: [] }));

const { initPlatform } = await import('../src/main/platform/index.ts');
initPlatform({
  kind: 'headless-cleanup-test', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => path.join(tmp, 'userdata'), getLogsDir: () => path.join(tmp, 'logs'), getAppVersion: () => '0.0.0-test', getAppMetrics: () => [],
  isEncryptionAvailable: () => false, encryptString: (s: string) => s, decryptString: (s: string) => s,
} as never);
const { store } = await import('../src/main/store.ts');
await store.load();
const { initBus, getBus } = await import('../src/main/bus.ts');
initBus();
const { setLiveSwitches } = await import('../src/main/bus-settings.ts');
const { initialNaming } = await import('../src/shared/naming-policy.ts');
const { setRunPause } = await import('../src/main/bus-pause.ts');
const { send } = await import('../src/main/bus.ts');
const { sweepWorkerReleases } = await import('../src/main/worker-release.ts');
const ws$ = await import('../src/main/workspaces.ts');
const { runCleanupSweep, cleanupRecordPath, startWorkspaceCleanup, stopWorkspaceCleanup } = await import('../src/main/workspace-cleanup.ts');
const { log } = await import('../src/main/logger.ts');
const { apiHandlers } = await import('../src/main/api-handlers.ts');
const { callRouteReply } = await import('../src/main/call-route-host.ts');
const { resolveHostHandler } = await import('../src/main/host-method-table.ts');
const { runGrammarCommand } = await import('../src/cli/grammar-cmd.ts');
const { runNounCommand } = await import('../src/cli/settings-cmd.ts');

const DAY = 86_400_000;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const inDays = (n: number) => () => Date.now() + n * DAY + 60_000;
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (file: string, body = 'x\n'): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};
const commit = (dir: string, file: string, body = 'x\n'): string => {
  write(path.join(dir, file), body);
  git(dir, 'add', '-f', file);
  git(dir, 'commit', '-qm', file);
  return git(dir, 'rev-parse', 'HEAD');
};
/** A repository with a bare remote; `stacks/` is gitignored, as in a metarepo. */
let seq = 0;
function repoWithRemote(name: string, extra: Record<string, string> = {}): { repo: string; remote: string } {
  const base = path.join(tmp, `${name}-${++seq}`);
  const remote = `${base}.git`;
  const repo = base;
  git(tmp, 'init', '-q', '--bare', remote);
  git(tmp, 'clone', '-q', remote, repo);
  for (const [f, body] of Object.entries({ '.gitignore': 'stacks/\n', 'README.md': 'hi\n', ...extra })) write(path.join(repo, f), body);
  git(repo, 'add', '-A', '-f');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  return { repo, remote };
}

const main = repoWithRemote('app');
const stack = repoWithRemote('risk');
const tf = repoWithRemote('terraform');

/** The product's own creation: a worktree, the host's files in it, the record. `namedBy` + `exactName` = what `orchestra workspace spawn --name`
 *  passes when an agent runs it (branch `impl-<name>`); `namedBy: null` with no `exactName` = the window's New Workspace. */
async function spawned(name: string, repoPath = main.repo, opts: { namedBy?: string | null; parentId?: string; exactName?: boolean } = {}): Promise<Workspace> {
  const namedBy = opts.namedBy === undefined ? 'launcher-ws' : opts.namedBy;
  const exactName = opts.exactName ?? !!namedBy;
  return ws$.createWorkspace({ repoPath, baseBranch: 'main', branch: `impl-${name}`, ...(opts.parentId ? { parentId: opts.parentId } : {}) }, 'spawned', { ...(namedBy ? { namedBy } : {}), ...(exactName ? { exactName } : {}) });
}
const nestedClone = (w: Workspace, at = 'stacks/risk'): string => {
  const dir = path.join(w.worktreePath, at);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(tmp, 'clone', '-q', stack.remote, dir);
  return dir;
};
const listed = (repo: string): string => git(repo, 'worktree', 'list', '--porcelain');
const records = (): Array<Record<string, any>> => (fs.existsSync(cleanupRecordPath()) ? fs.readFileSync(cleanupRecordPath(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const reasons = (id: string): string => (store.getWorkspace(id)?.cleanupBlocked?.reasons ?? []).join('; ');

const handlers = apiHandlers as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
/** The real /call route over the real handlers; only the socket is skipped. */
const route = async (body: Record<string, unknown>) =>
  callRouteReply(body, {
    verify: () => 'unregistered', workspaces: () => store.workspaces,
    handlerFor: (m: string) => handlers[m] ?? resolveHostHandler(m, handlers), journal: () => {}, now: Date.now,
  } as never);
/** `orchestra <noun> <argv>` from a human's shell. */
const cli = (noun: string, ...argv: string[]) =>
  runGrammarCommand(noun, argv, { env: {}, now: Date.now, home: process.env.ORCHESTRA_HOME as string, post: async (_r, body) => (await route(body)) as never });
/** `orchestra settings set <key> <value>`. */
const setting = (key: string, value: string) =>
  runNounCommand('settings', ['set', key, value], {
    readStdin: () => '',
    call: async (method: string, args: unknown[]) => {
      const r = (await route({ method, args })) as { ok: boolean; result?: unknown; error?: string };
      return r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error };
    },
  } as never);

test('1. clean at 7 days: worktree gone, local branches still there, no stale worktree entry; at 6 days: kept', async () => {
  const w = await spawned('clean');
  const head = commit(w.worktreePath, 'work.txt'); // never pushed: the branch is kept by the delete
  const risk = nestedClone(w);
  const riskHead = git(risk, 'rev-parse', 'HEAD');
  const linked = path.join(w.worktreePath, 'stacks', 'terraform');
  git(tf.repo, 'worktree', 'add', '-q', linked, '-b', 'infra');
  const tfHead = commit(linked, 'main.tf');
  await ws$.archiveWorkspace(w.id);

  assert.deepEqual(await runCleanupSweep(inDays(6)), []);
  assert.ok(fs.existsSync(path.join(w.worktreePath, 'work.txt')) && store.getWorkspace(w.id), 'kept at 6 days');

  assert.equal((await setting('cleanup.delay-days', '0')).exit, 0);
  assert.deepEqual(await runCleanupSweep(inDays(30)), [], 'delay 0 = off');
  await store.setCleanupDelayDays(undefined as never); // never set: the default applies

  assert.deepEqual(await runCleanupSweep(inDays(7)), [w.id], '7 days is the default');
  assert.equal(fs.existsSync(w.worktreePath), false, 'worktree gone');
  assert.equal(store.getWorkspace(w.id), undefined);
  assert.equal(git(main.repo, 'rev-parse', 'refs/heads/impl-clean'), head, 'the local branch is still there');
  assert.equal(git(tf.repo, 'rev-parse', 'refs/heads/infra'), tfHead);
  assert.ok(!listed(main.repo).includes(w.worktreePath), 'no stale entry in the source repository');
  assert.ok(!listed(tf.repo).includes(linked), 'the nested worktree is unregistered from its own source repository');
  const rec = records().find((r) => r.event === 'deleting' && r.id === w.id)!;
  assert.deepEqual(
    rec.repos.map((r: { path: string; branch: string; head: string }) => [r.path, r.branch, r.head]).sort(),
    [['.', 'impl-clean', head], ['stacks/risk', 'main', riskHead], ['stacks/terraform', 'infra', tfHead]],
    'branch and head sha of each repo are kept',
  );
  assert.ok(records().some((r) => r.event === 'deleted' && r.id === w.id));
});

test('2. a squash-merged branch whose remote was deleted does not block', async () => {
  const w = await spawned('squashed');
  commit(w.worktreePath, 'feature.txt');
  git(w.worktreePath, 'push', '-q', '-u', 'origin', 'impl-squashed');
  git(main.repo, 'fetch', '-q', 'origin');
  git(main.repo, 'merge', '-q', '--squash', 'origin/impl-squashed');
  git(main.repo, 'commit', '-qm', 'squash of squashed');
  git(main.repo, 'push', '-q', 'origin', 'main');
  git(main.repo, 'push', '-q', 'origin', '--delete', 'impl-squashed');
  git(main.repo, 'fetch', '-q', '--prune', 'origin');
  assert.notEqual(git(w.worktreePath, 'rev-list', '-n1', 'HEAD', '--not', '--remotes'), '', 'control: its commit is on no remote');
  await ws$.archiveWorkspace(w.id);
  assert.deepEqual(await runCleanupSweep(inDays(7)), [w.id]);
  assert.equal(fs.existsSync(w.worktreePath), false);
});

test('3. a dirty file, a dirty nested file, a detached commit, an unpushed commit or a stash in a nested clone, a git error: each keeps the workspace, with its reason', async () => {
  const cases: Array<[string, (w: Workspace) => void, RegExp]> = [
    ['dirty', (w) => write(path.join(w.worktreePath, 'draft.txt')), /modified or untracked files in \. \(1\): draft\.txt/],
    ['modified', (w) => write(path.join(w.worktreePath, 'README.md'), 'changed\n'), /modified or untracked files in \. \(1\): README\.md/],
    ['nested-dirty', (w) => write(path.join(nestedClone(w), 'draft.tf')), /modified or untracked files in stacks\/risk \(1\): draft\.tf/],
    ['detached', (w) => { git(w.worktreePath, 'checkout', '-q', '--detach'); commit(w.worktreePath, 'loose.txt'); }, /detached commit [0-9a-f]{8} in \. is on no branch and no remote/],
    ['unpushed', (w) => { const d = nestedClone(w); git(d, 'checkout', '-qb', 'wip'); commit(d, 'wip.tf'); git(d, 'checkout', '-q', 'main'); }, /commits on no remote in stacks\/risk/],
    ['stashed', (w) => { const d = nestedClone(w); write(path.join(d, 'README.md'), 'stash me\n'); git(d, 'stash', 'push', '-q'); }, /^stash in stacks\/risk$/],
    ['broken', (w) => write(path.join(nestedClone(w), '.git', 'HEAD'), 'garbage\n'), /git error in stacks\/risk: /],
    ['skip-worktree', (w) => { git(w.worktreePath, 'update-index', '--skip-worktree', 'README.md'); write(path.join(w.worktreePath, 'README.md'), 'hidden\n'); assert.equal(git(w.worktreePath, 'status', '--porcelain', '--', 'README.md'), '', 'control: status does not see it'); }, /modified or untracked files in \. \(1\): README\.md/],
    ['bare', (w) => { const d = path.join(w.worktreePath, 'stacks', 'local.git'); git(tmp, 'init', '-q', '--bare', d); git(w.worktreePath, 'push', '-q', d, 'HEAD:refs/heads/only-here'); }, /commits on no remote in stacks\/local\.git/],
    ['outside', (w) => git(nestedClone(w), 'worktree', 'add', '-q', path.join(tmp, `elsewhere-${++seq}`), '-b', 'side'), /clone stacks\/risk has worktrees outside the workspace \(1\): /],
  ];
  const made: Array<[Workspace, RegExp]> = [];
  for (const [name, spoil, why] of cases) {
    const w = await spawned(`keep-${name}`);
    spoil(w);
    await ws$.archiveWorkspace(w.id);
    made.push([w, why]);
  }

  // the dry run says it, and changes nothing
  const report = await cli('workspace', 'cleanup-report');
  assert.equal(report.exit, 0, report.stderr);
  assert.match(report.stdout, /would delete 0, keep 10/);
  for (const [w] of made) assert.match(report.stdout, new RegExp(`KEEP\\s+${w.id.slice(0, 8)} .*not due`), 'not 7 days old yet');
  await store.setCleanupDelayDays(1);
  for (const [w] of made) await store.upsertWorkspace({ ...store.getWorkspace(w.id)!, archivedAt: Date.now() - 2 * DAY });
  const due = (await cli('workspace', 'cleanup-report')).stdout;
  for (const [w, why] of made) {
    const line = due.split('\n').find((l) => l.includes(w.id.slice(0, 8)))!;
    assert.match(line, /^KEEP/);
    assert.match(line.split(' — ')[1], why, line);
    assert.equal(store.getWorkspace(w.id)!.cleanupBlocked, undefined, 'a dry run writes nothing');
  }

  assert.deepEqual(await runCleanupSweep(), []);
  for (const [w, why] of made) {
    assert.ok(fs.existsSync(w.worktreePath) && store.getWorkspace(w.id)!.archived, `${w.branch} stays archived, on disk`);
    assert.match(reasons(w.id), why, w.branch);
  }

  // checked again the next day, not before
  const [first] = made[0];
  fs.rmSync(path.join(first.worktreePath, 'draft.txt'));
  assert.deepEqual(await runCleanupSweep(() => Date.now() + 3_600_000), []);
  assert.deepEqual(await runCleanupSweep(() => Date.now() + DAY + 60_000), [first.id]);
  await store.setCleanupDelayDays(7);
  for (const [w] of made.slice(1)) await store.removeWorkspace(w.id);
});

test('4. changes only in host-generated files do not block', async () => {
  // a repository that tracks the settings file and ignores nothing of the host's: every host write shows in `git status`
  const tracked = repoWithRemote('tracked', { '.claude/settings.local.json': '{}\n' });
  const w = await spawned('generated', tracked.repo);
  const status = git(w.worktreePath, 'status', '--porcelain', '--untracked-files=all');
  assert.match(status, /M \.claude\/settings\.local\.json/, 'control: the host modified a tracked file');
  assert.match(status, /\?\? \.claude\/skills\/orchestra-status\/SKILL\.md/, 'control: the host added untracked files');
  await ws$.archiveWorkspace(w.id);
  assert.deepEqual(await runCleanupSweep(inDays(7)), [w.id], reasons(w.id));
  assert.equal(fs.existsSync(w.worktreePath), false);
});

test('5. a workspace the human created is never a candidate', async () => {
  const parent = await spawned('agent-parent');
  const window = await spawned('human-made', main.repo, { namedBy: null });
  await apiHandlers.setWorkspaceParent(window.id, parent.id); // attached under an agent: still not spawned by one
  // `orchestra workspace spawn --name` typed by a human: a role is frozen, no agent named it
  const terminal = await spawned('human-cli', main.repo, { namedBy: null, exactName: true });
  // created by the human, then renamed by the agent it was attached to
  const renamed = await spawned('human-renamed', main.repo, { namedBy: null });
  await apiHandlers.setWorkspaceParent(renamed.id, parent.id);
  const rename = await ws$.dispatchRenameRequest(renamed.id, 'impl-named-by-parent', parent.id);
  assert.equal(rename.ok, true, JSON.stringify(rename));
  assert.equal(store.getWorkspace(renamed.id)!.namedByParent, parent.id, 'control: the rename pinned a namer');
  // typed by a human in a terminal (a role is frozen), then renamed by the parent: the rename's namer is still no spawn mark
  const both = await spawned('human-cli-renamed', main.repo, { namedBy: null, exactName: true });
  await apiHandlers.setWorkspaceParent(both.id, parent.id);
  const again = await ws$.dispatchRenameRequest(both.id, 'impl-renamed-twice', parent.id);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.ok(store.getWorkspace(both.id)!.namedByParent && store.getWorkspace(both.id)!.spawnRole, 'control: it carries both marks');
  const humans = [window, terminal, renamed, both];
  for (const h of humans) await ws$.archiveWorkspace(h.id);
  const report = (await cli('workspace', 'cleanup-report')).stdout;
  for (const h of humans) assert.ok(!report.includes(h.id.slice(0, 8)), report);
  assert.deepEqual(await runCleanupSweep(inDays(400)), []);
  for (const h of humans) assert.ok(fs.existsSync(h.worktreePath) && store.getWorkspace(h.id)!.archived, h.branch);
});

test('6. an unarchive during the sweep wins over the deletion', async () => {
  // while the check runs
  const a = await spawned('back-early');
  await ws$.archiveWorkspace(a.id);
  const sweep = runCleanupSweep(inDays(7));
  await ws$.unarchiveWorkspace(a.id);
  assert.deepEqual(await sweep, []);
  assert.ok(fs.existsSync(a.worktreePath) && store.getWorkspace(a.id)!.archived === false);

  // while the delete itself runs (the repository's archive script holds it)
  const held = repoWithRemote('held');
  const b = await spawned('back-late', held.repo);
  const started = path.join(tmp, 'script-started');
  const go = path.join(tmp, 'script-go');
  await store.addRepo({ path: held.repo, name: 'held', defaultBranch: 'main' } as never);
  await store.setRepoScripts(held.repo, { archive: `touch '${started}'; while [ ! -e '${go}' ]; do sleep 0.05; done` });
  await ws$.archiveWorkspace(b.id);
  const late = runCleanupSweep(inDays(7));
  for (let i = 0; !fs.existsSync(started); i++) {
    assert.ok(i < 400, 'the delete reached the archive script');
    await new Promise((r) => setTimeout(r, 25));
  }
  await ws$.unarchiveWorkspace(b.id);
  write(go);
  assert.deepEqual(await late, []);
  assert.ok(fs.existsSync(path.join(b.worktreePath, 'README.md')), 'its worktree is still there');
  assert.equal(store.getWorkspace(b.id)!.archived, false);
  assert.ok(!records().some((r) => r.event === 'deleted' && r.id === b.id));
  await ws$.archiveWorkspace(b.id); // and it can still be deleted later
  assert.deepEqual(await runCleanupSweep(inDays(7)), [b.id]);
});

test('rule: a Pause freezes the deletion', async () => {
  await setLiveSwitches({ pause: true });
  const lead = await spawned('lead', main.repo, { namedBy: null });
  await ws$.startRunsForParentlessWorkspaces();
  const w = await spawned('paused-worker', main.repo, { parentId: lead.id });
  await ws$.archiveWorkspace(w.id);
  assert.equal(setRunPause(getBus()!, lead.id, true, null, 'hard', { human: true }), 'paused');
  assert.deepEqual(await runCleanupSweep(inDays(7)), []);
  assert.ok(fs.existsSync(w.worktreePath));
  setRunPause(getBus()!, lead.id, false, null, 'hard', { human: true });
  assert.deepEqual(await runCleanupSweep(inDays(7)), [w.id]);
});

test('rule: the check is made at the instant of deletion: a file written after the delete began keeps the workspace', async () => {
  const w = await spawned('late-write');
  await ws$.archiveWorkspace(w.id);
  const info = log.info;
  // the delete announces itself before it stops the agent's processes: one of them writes as it goes
  log.info = (...args: Parameters<typeof info>) => {
    if (String(args[0]).startsWith('deleting workspace impl-late-write')) write(path.join(w.worktreePath, 'last-words.txt'));
    info.apply(log, args);
  };
  try {
    assert.deepEqual(await runCleanupSweep(inDays(7)), []);
  } finally {
    log.info = info;
  }
  assert.ok(fs.existsSync(path.join(w.worktreePath, 'last-words.txt')) && store.getWorkspace(w.id));
  assert.match(reasons(w.id), /last-words\.txt/);
});

test('rule: what the repository\'s archive script leaves behind is checked too: the directory goes only after a last look', async () => {
  const scripted = repoWithRemote('scripted');
  await store.addRepo({ path: scripted.repo, name: 'scripted', defaultBranch: 'main' } as never);
  await store.setRepoScripts(scripted.repo, { archive: 'echo late > written-by-the-script.txt' });
  const w = await spawned('last-look', scripted.repo);
  await ws$.archiveWorkspace(w.id);
  assert.deepEqual(await runCleanupSweep(inDays(7)), []);
  assert.ok(fs.existsSync(path.join(w.worktreePath, 'written-by-the-script.txt')) && store.getWorkspace(w.id));
  assert.match(reasons(w.id), /written-by-the-script\.txt/);
});

test('rule: a worker released by its Congé is deleted 7 days later, and a dispatch not yet carried out wins', async () => {
  const boss = await spawned('boss');
  const done = await spawned('released-done', main.repo, { namedBy: boss.id, parentId: boss.id });
  const recalled = await spawned('released-recalled', main.repo, { namedBy: boss.id, parentId: boss.id });
  for (const w of [done, recalled]) {
    const r = await cli('workspace', 'release', w.id); // #350: the launcher's Congé archives it
    assert.equal(r.exit, 0, r.stderr);
    assert.equal(store.getWorkspace(w.id)!.archived, true, w.branch);
  }
  send(getBus()!, { runId: boss.id, sender: boss.id, recipient: recalled.id, kind: 'dispatch', body: 'one more fix' });
  const deleted = await runCleanupSweep(inDays(7));
  assert.ok(deleted.includes(done.id) && !deleted.includes(recalled.id), JSON.stringify(deleted));
  assert.ok(fs.existsSync(recalled.worktreePath));
  await sweepWorkerReleases();
  assert.equal(store.getWorkspace(recalled.id)!.archived, false);
});

test('rule: the dry run lists what would be deleted and what is kept, changes nothing, and never lists a live or sandbox workspace', async () => {
  const due = await spawned('report-due');
  const dirty = await spawned('report-dirty');
  write(path.join(dirty.worktreePath, 'draft.txt'));
  const live = await spawned('report-live');
  const remote = await spawned('report-sandbox');
  for (const w of [due, dirty, remote]) {
    await ws$.archiveWorkspace(w.id);
    await store.upsertWorkspace({ ...store.getWorkspace(w.id)!, archivedAt: Date.now() - 8 * DAY });
  }
  await store.upsertWorkspace({ ...store.getWorkspace(remote.id)!, host: { kind: 'sandbox' } as never });
  const out = (await cli('workspace', 'cleanup-report')).stdout;
  const line = (w: Workspace): string | undefined => out.split('\n').find((l) => l.includes(w.id.slice(0, 8)));
  assert.match(line(due) ?? '', /^DELETE\s+\S+ .*impl-report-due.* 8d$/, out);
  assert.match(line(dirty) ?? '', /^KEEP .* — modified or untracked files in \. \(1\): draft\.txt$/, out);
  assert.equal(line(live), undefined, out);
  assert.equal(line(remote), undefined, out);
  assert.ok(fs.existsSync(due.worktreePath) && store.getWorkspace(due.id), 'a dry run deletes nothing');
  assert.equal(store.getWorkspace(dirty.id)!.cleanupBlocked, undefined);
  for (const w of [due, dirty, live, remote]) await store.removeWorkspace(w.id);
});

test('rule: a no-agent Boucle workspace an agent spawned is a candidate', async () => {
  const w = await ws$.createWorkspace({ repoPath: main.repo, baseBranch: 'main', branch: 'boucle-cleanup' }, 'spawned', { namedBy: 'launcher-ws', exactName: true, noAgent: { runCommand: 'true' } });
  assert.equal(w.spawnRole, undefined, 'control: it carries no role');
  await ws$.archiveWorkspace(w.id);
  assert.deepEqual(await runCleanupSweep(inDays(7)), [w.id], reasons(w.id));
});

test('rule: a workspace whose directory is gone is kept, with the reason', async () => {
  const w = await spawned('gone-dir');
  await ws$.archiveWorkspace(w.id);
  fs.rmSync(w.worktreePath, { recursive: true, force: true });
  assert.deepEqual(await runCleanupSweep(inDays(7)), []);
  assert.match(reasons(w.id), /the workspace directory cannot be read/);
  await store.removeWorkspace(w.id);
});

test('rule: an unarchive that arrives while the directory is already being removed is refused', async () => {
  const w = await spawned('too-late');
  await ws$.archiveWorkspace(w.id);
  const remove = store.removeWorkspace.bind(store);
  let answer = '';
  // the record is dropped last: the directory is already gone at this point
  store.removeWorkspace = async (id: string) => {
    answer = await ws$.unarchiveWorkspace(id).then(() => 'unarchived', (e: Error) => e.message);
    await remove(id);
  };
  try {
    assert.deepEqual(await runCleanupSweep(inDays(7)), [w.id]);
  } finally {
    store.removeWorkspace = remove;
  }
  assert.match(answer, /being deleted/);
});

test('rule: the host runs the first pass 5 minutes after it starts, not before', async (t) => {
  const w = await spawned('on-timer');
  await ws$.archiveWorkspace(w.id);
  await store.upsertWorkspace({ ...store.getWorkspace(w.id)!, archivedAt: Date.now() - 8 * DAY });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    startWorkspaceCleanup();
    t.mock.timers.tick(5 * 60_000 - 1);
    for (const end = performance.now() + 500; performance.now() < end; ) await new Promise((r) => setImmediate(r));
    assert.ok(store.getWorkspace(w.id), 'nothing before 5 minutes');
    t.mock.timers.tick(1);
  } finally {
    t.mock.timers.reset(); // the delete itself waits on real timers
    stopWorkspaceCleanup();
  }
  for (let i = 0; store.getWorkspace(w.id) && i < 2400; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(store.getWorkspace(w.id), undefined, 'deleted by the timer');
  for (let i = 0; !records().some((r) => r.event === 'deleted' && r.id === w.id) && i < 400; i++) await new Promise((r) => setTimeout(r, 25));
});

test('rule: one at a time: each delete ends before the next begins, and a second sweep does not overlap', async () => {
  const a = await spawned('pace-one');
  const b = await spawned('pace-two');
  await ws$.archiveWorkspace(a.id);
  await ws$.archiveWorkspace(b.id);
  const before = records().length;
  const [first, second] = await Promise.all([runCleanupSweep(inDays(7)), runCleanupSweep(inDays(7))]);
  assert.deepEqual([first, second], [[a.id, b.id], []]);
  assert.deepEqual(records().slice(before).map((r) => `${r.event} ${r.id}`), [`deleting ${a.id}`, `deleted ${a.id}`, `deleting ${b.id}`, `deleted ${b.id}`]);
});

test('rule: a workspace with no repository is kept while it holds a file', async () => {
  const w = await ws$.createScratchWorkspace();
  await store.upsertWorkspace({ ...store.getWorkspace(w.id)!, ...initialNaming({ namedBy: 'launcher-ws', spawnName: 'impl-scratch' }) });
  write(path.join(w.worktreePath, 'notes.md'));
  await ws$.archiveWorkspace(w.id);
  assert.deepEqual(await runCleanupSweep(inDays(7)), []);
  assert.match(reasons(w.id), /files in a workspace with no repository \(1\): notes\.md/);
  fs.rmSync(path.join(w.worktreePath, 'notes.md'));
  assert.deepEqual(await runCleanupSweep(inDays(9)), [w.id]);
  assert.equal(fs.existsSync(w.worktreePath), false);
});

test('rule: a directory another workspace also uses is kept', async () => {
  const w = await spawned('shared-dir');
  await store.upsertWorkspace({ ...store.getWorkspace(w.id)!, id: 'twin-of-shared', archived: false });
  await ws$.archiveWorkspace(w.id);
  assert.deepEqual(await runCleanupSweep(inDays(7)), []);
  assert.match(reasons(w.id), /also used by workspace twin-of-/);
});
