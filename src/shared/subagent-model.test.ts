// #728 — a member of a fanout run starts its subagents on the run's model only. The INSTALLED hook string runs through bash (like role-guard.matrix.ts): refused = another model; allowed = no model / the same model / `inherit`.
// Only a loop member gets the hook; a refusal is journaled (`subagent-model-refused`) and `fanout audit` counts it; the bench trace counter reads 0 on a clean run. Mutants: scripts/subagent-model-mutants.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOOK_SUBAGENT_MODEL_CMD, SUBAGENT_MODEL_FILE, SUBAGENT_MODEL_GUARD_SCRIPT, SUBAGENT_MODEL_MATCHER, subagentAvailableModels, subagentModelSentinel, subagentModelWiring } from './subagent-model-guard.ts';
import { summarize, renderSummary } from './fanout-audit.ts';
import { EVENT_KINDS, eventsFile, readEvents } from './fanout-loop-events.ts';
import { newState, stateFile, updateState } from './fanout-state.ts';
import { addTraces, traceModels } from './model-trace.ts';
import { runSubagentModelRefusedVerb } from '../cli/fanout-member.ts';
import { writeSubagentModelSentinel } from '../main/subagent-model-sentinel.ts';

const SONNET = 'claude-sonnet-5-5';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-model-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

/** A worktree with the guard installed + a fake `orchestra` that logs its arguments; `sentinel` = the file's content (undefined = no file). */
function worktree(name: string, sentinel: string | undefined) {
  const wt = path.join(root, name);
  const bin = path.join(wt, 'bin');
  fs.mkdirSync(path.join(wt, '.orchestra'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(wt, '.orchestra', 'subagent-model-guard.sh'), SUBAGENT_MODEL_GUARD_SCRIPT, { mode: 0o755 });
  if (sentinel !== undefined) fs.writeFileSync(path.join(wt, '.orchestra', SUBAGENT_MODEL_FILE), sentinel);
  const log = path.join(wt, 'orchestra.log');
  fs.writeFileSync(path.join(bin, 'orchestra'), `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 });
  const run = (payload: string, cmd = HOOK_SUBAGENT_MODEL_CMD) => {
    const r = spawnSync('bash', ['-c', cmd], { input: payload, encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HOME: wt, ORCHESTRA_WORKTREE: wt } });
    return { code: r.status, stderr: r.stderr, journaled: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
  };
  return { wt, run };
}
const call = (input: Record<string, unknown>, tool = 'Agent') => JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 't1' });

test('#728 refused: an Agent call whose model is not the member\'s — exit 2, the reason says "remove the model", the refusal is journaled with both models', () => {
  const { run } = worktree('refused', subagentModelSentinel(SONNET));
  for (const model of ['opus', 'haiku', 'claude-opus-5-5', 'sonnet']) {
    const r = run(call({ description: 'pre-review', prompt: 'review my diff', subagent_type: 'general-purpose', model }));
    assert.equal(r.code, 2, `${model}: ${r.stderr}`);
    assert.match(r.stderr, /WITHOUT the model parameter/);
    assert.match(r.stderr, new RegExp(`session model \\(${SONNET}\\)`));
    assert.ok(r.journaled.some((l) => l === `fanout subagent-model-refused --asked ${model} --allowed ${SONNET}`), `${model}: ${JSON.stringify(r.journaled)}`);
  }
  const t = run(call({ description: 'd', prompt: 'p', model: 'opus' }, 'Task'));
  assert.equal(t.code, 2, 'the pre-rename tool name `Task` is guarded too');
});

test('#728 allowed: no model, the same model, `inherit`, an empty model, another tool — exit 0, nothing journaled', () => {
  const { run } = worktree('allowed', subagentModelSentinel(SONNET));
  const ok = [
    call({ description: 'd', prompt: 'review', subagent_type: 'general-purpose' }),
    call({ description: 'd', prompt: 'review', model: SONNET }),
    call({ description: 'd', prompt: 'review', model: 'inherit' }),
    call({ description: 'd', prompt: 'review', model: '' }),
    call({ command: 'echo', model: 'opus' }, 'Bash'), // not an Agent call: the matcher never sends it, and the script would not judge it either
    call({ description: 'd', prompt: 'a prompt that quotes JSON: {"model": "opus"} and "model":"haiku"' }), // a model named INSIDE the prompt text is not the parameter
  ];
  for (const p of ok) { const r = run(p); assert.equal(r.code, 0, `${p}\n${r.stderr}`); }
  assert.deepEqual(run(ok[0]).journaled, []);
  const multi = run(`{\n"tool_name": "Agent",\n"tool_input": {\n  "model": "${SONNET}",\n  "prompt": "x"\n}\n}\n`);
  assert.equal(multi.code, 0, 'a pretty-printed payload with the member\'s own model');
  assert.equal(run(`{\n"tool_name": "Agent",\n"tool_input": {\n  "model": "opus"\n}\n}\n`).code, 2, 'and with another one');
});

test('#728 no pin recorded (empty sentinel line): any explicit subagent model is refused, none is fine', () => {
  const { run } = worktree('unpinned', subagentModelSentinel(undefined));
  assert.equal(run(call({ description: 'd', prompt: 'p', model: 'opus' })).code, 2);
  assert.match(run(call({ description: 'd', prompt: 'p', model: 'opus' })).stderr, /the session model\./);
  assert.equal(run(call({ description: 'd', prompt: 'p' })).code, 0);
});

test('#728 inert without the sentinel (a workspace outside a loop run keeps no file): every call passes', () => {
  const { run } = worktree('inert', undefined);
  assert.equal(run(call({ description: 'd', prompt: 'p', model: 'opus' })).code, 0);
  assert.equal(run(call({ description: 'd', prompt: 'p', model: 'opus' }), 'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/missing.sh"; [ -f "$f" ] || exit 0; bash "$f"').code, 0, 'and a missing script file is a pass too (the installed command)');
});

test('#446 the installed command carries the deny through: no `|| true`; the swallowed form is the must-FAIL arm', () => {
  assert.ok(!/\|\|\s*true/.test(HOOK_SUBAGENT_MODEL_CMD));
  const { run } = worktree('swallow', subagentModelSentinel(SONNET));
  const p = call({ description: 'd', prompt: 'p', model: 'opus' });
  assert.equal(run(p).code, 2);
  assert.equal(run(p, `${HOOK_SUBAGENT_MODEL_CMD} || true`).code, 0, 'the broken form swallows the deny');
});

test('#728 only a loop member gets the hook: the wiring is empty for any other workspace, and the sentinel file follows it', async () => {
  assert.deepEqual(subagentModelWiring(false, SONNET), { hook: false, sentinel: null, availableModels: undefined });
  assert.deepEqual(subagentModelWiring(true, SONNET), { hook: true, sentinel: `${SONNET}\n`, availableModels: [SONNET] });
  assert.deepEqual(subagentModelWiring(true, undefined), { hook: true, sentinel: '\n', availableModels: undefined }, 'a member with no pin: the guard refuses any explicit model, no setting is written');
  assert.deepEqual(subagentAvailableModels('  '), undefined);
  const wt = path.join(root, 'sentinel');
  const file = path.join(wt, '.orchestra', SUBAGENT_MODEL_FILE);
  await writeSubagentModelSentinel(wt, subagentModelWiring(true, SONNET).sentinel);
  assert.equal(fs.readFileSync(file, 'utf8'), `${SONNET}\n`);
  const ino = fs.statSync(file).ino;
  await writeSubagentModelSentinel(wt, subagentModelWiring(true, SONNET).sentinel);
  assert.equal(fs.statSync(file).ino, ino, 'unchanged: no rewrite');
  await writeSubagentModelSentinel(wt, subagentModelWiring(true, 'claude-haiku-5-5').sentinel);
  assert.equal(fs.readFileSync(file, 'utf8'), 'claude-haiku-5-5\n', 'the model changed: the file follows');
  await writeSubagentModelSentinel(wt, subagentModelWiring(false, SONNET).sentinel);
  assert.ok(!fs.existsSync(file), 'a workspace outside a loop run: removed');
});

function codeOf(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8').split('\n').filter((l) => { const t = l.trim(); return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*'); }).join('\n');
}
test('#728 wiring (workspaces.ts is Electron-bound — pinned structurally): the script, the matcher and the command are in the hash; the hook is upserted only for `subModel.hook`, evicted otherwise; availableModels comes from the same wiring', () => {
  const w = codeOf('src/main/workspaces.ts');
  const hash = w.slice(w.indexOf('const HOOKS_VERSION'), w.indexOf('.digest('));
  for (const k of ['SUBAGENT_MODEL_GUARD_SCRIPT', 'HOOK_SUBAGENT_MODEL_CMD', 'SUBAGENT_MODEL_MATCHER']) assert.ok(hash.includes(k), `${k} in the HOOKS_VERSION hash`);
  assert.match(w, /subModel\.hook \? \[w\('subagent-model-guard\.sh', SUBAGENT_MODEL_GUARD_SCRIPT\)\]/);
  assert.match(w, /removeHookCommand\(preToolList, \(cmd\) => cmd === HOOK_SUBAGENT_MODEL_CMD\);\n\s+if \(subModel\.hook\) upsertMatcherHookCommand\(preToolList, SUBAGENT_MODEL_MATCHER, HOOK_SUBAGENT_MODEL_CMD\);/);
  assert.match(w, /const subModel = subagentModelWiring\(loopRun, roleWs\?\.model\);\n\s+await writeSubagentModelSentinel\(worktreePath, subModel\.sentinel\);/);
  assert.match(w, /if \(subModel\.availableModels\) settings\.availableModels = subModel\.availableModels;/);
  assert.ok(w.indexOf('writeSubagentModelSentinel(worktreePath') < w.indexOf('if (existsSync(stamp))'), 'the sentinel follows the model at every session start (outside the hash gate)');
  assert.equal(SUBAGENT_MODEL_MATCHER, 'Agent|Task');
});

// ── the journal + the audit ────────────────────────────────────────────────────────────────────────────────────────────
test('#728 the typed event: `subagent-model-refused` is a journal kind, written by the verb for a loop run only, counted by `fanout audit` per asked model', () => {
  assert.ok((EVENT_KINDS as readonly string[]).includes('subagent-model-refused'));
  const home = path.join(root, 'home');
  updateState(stateFile(home, 'loop'), () => newState('loop', { target: 'main', repo: null, now: '2026-01-01T00:00:00Z' })); // the loop's run has a state: a member (own id impl-a) falls back to it
  const deps = (loop: boolean) => ({ env: { ORCHESTRA_HOME: home, ORCHESTRA_WS_ID: 'impl-a', ORCHESTRA_RUN_ID: 'loop' } as NodeJS.ProcessEnv, cwd: root, runner: () => ({ code: 0, stdout: '', stderr: '' }), now: () => '2026-01-01T00:00:00Z', readStdin: () => '', isLoopRun: () => loop });
  const outside = runSubagentModelRefusedVerb(['--asked', 'opus', '--allowed', SONNET], deps(false));
  assert.equal(outside.code, 0);
  assert.deepEqual(readEvents(eventsFile(home, 'loop')).events, [], 'outside a loop run: nothing written');
  for (const asked of ['opus', 'opus', 'haiku']) assert.equal(runSubagentModelRefusedVerb(['--asked', asked, '--allowed', SONNET], deps(true)).code, 0);
  assert.equal(runSubagentModelRefusedVerb([], deps(true)).code, 1, 'usage: --asked is required');
  const { events } = readEvents(eventsFile(home, 'loop'));
  assert.equal(events.length, 3);
  assert.deepEqual({ kind: events[0].kind, actor: events[0].actor, asked: events[0].asked, allowed: events[0].allowed, reason: events[0].reason }, { kind: 'subagent-model-refused', actor: 'impl-a', asked: 'opus', allowed: SONNET, reason: 'model-not-the-runs' });
  const s = summarize({ run: 'loop', file: 'f', events, bad: 0, tickets: [] });
  assert.deepEqual(s.subagentModels, { refused: 3, byModel: { haiku: 1, opus: 2 } });
  assert.match(renderSummary(s, 'T').join('\n'), /subagent model\s+3 refused: haiku 1, opus 2/);
  const clean = summarize({ run: 'loop', file: 'f', events: [], bad: 0, tickets: [] });
  assert.match(renderSummary(clean, 'T').join('\n'), /subagent model\s+0 refused: none/, 'a clean run says 0, it does not stay silent');
});

// ── the bench proof ────────────────────────────────────────────────────────────────────────────────────────────────────
test('#728 bench proof: the trace counter reads 0 on a run on its model and counts every off-model row (a subagent\'s too); synthetic rows are not model rows', () => {
  const row = (model: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'assistant', message: { model, content: [] }, ...extra });
  const clean = [row(SONNET), row(SONNET, { isSidechain: true }), row('<synthetic>'), JSON.stringify({ type: 'user', message: {} }), ''].join('\n');
  assert.deepEqual(traceModels(clean, [SONNET]), { rows: 2, byModel: { [SONNET]: 2 }, other: 0, otherByModel: {}, subagentOther: 0, bad: 0 });
  const dirty = [row(SONNET), row('claude-opus-5-5', { isSidechain: true }), row('claude-opus-5-5', { parent_tool_use_id: 'toolu_1' }), row('claude-haiku-5-5'), 'not json'].join('\n');
  const t = traceModels(dirty, [SONNET]);
  assert.deepEqual({ rows: t.rows, other: t.other, subagentOther: t.subagentOther, bad: t.bad, otherByModel: t.otherByModel }, { rows: 4, other: 3, subagentOther: 2, bad: 1, otherByModel: { 'claude-opus-5-5': 2, 'claude-haiku-5-5': 1 } });
  assert.equal(addTraces(t, t).other, 6);
  assert.equal(traceModels(dirty, [SONNET, 'claude-opus-5-5', 'claude-haiku-5-5']).other, 0, 'several allowed models (a run with an acceptor on opus)');
});
test('#728 bench proof script: exit 0 + "off-model rows: 0" on a clean transcript dir, exit 1 naming the file on a dirty one, exit 2 when nothing was read', () => {
  const dir = path.join(root, 'traces');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const row = (m: string) => JSON.stringify({ type: 'assistant', message: { model: m } });
  fs.writeFileSync(path.join(dir, 'a.jsonl'), `${row(SONNET)}\n`);
  const go = (...a: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(process.cwd(), 'scripts', 'fanout-model-trace.mjs'), ...a], { encoding: 'utf8' });
  const clean = go('--model', SONNET, dir);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /off-model rows: 0/);
  fs.writeFileSync(path.join(dir, 'sub', 'agent-1.jsonl'), `${row('claude-opus-5-5')}\n`);
  const dirty = go('--model', SONNET, dir);
  assert.equal(dirty.status, 1);
  assert.match(dirty.stdout, /OFF-MODEL .*agent-1\.jsonl: 1 row/);
  assert.match(dirty.stdout, /off-model rows: 1/);
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  assert.equal(go('--model', SONNET, empty).status, 2, 'nothing read is UNVERIFIED, not clean');
  assert.equal(go(dir).status, 2, 'no --model: usage');
});
