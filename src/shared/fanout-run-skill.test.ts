// The bundled orchestra-fanout-run skill: model-invocable, self-contained, held to the CLI it teaches, installed for everyone but a loop member.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FANOUT_RUN_SKILL, FANOUT_RUN_SKILL_NAME } from './fanout-run-skill.ts';
import { FANOUT_POINTER } from './loop-member-skills.ts';
import { TICKET_ID } from './fanout-plan.ts';

const src = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('frontmatter: its own name, a trigger description, and a model may invoke it', () => {
  const fm = FANOUT_RUN_SKILL.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(fm, 'frontmatter block');
  assert.match(fm[1], new RegExp(`^name: ${FANOUT_RUN_SKILL_NAME}$`, 'm'));
  assert.match(fm[1], /^description: Launch a vague .*Use when the user asks to launch/m);
  assert.doesNotMatch(fm[1], /disable-model-invocation/);
});

test('self-contained: it points at no other fan-out text (verified-fanout, a ledger, a raw send)', () => {
  assert.doesNotMatch(FANOUT_RUN_SKILL, FANOUT_POINTER);
});

test('every flag it teaches is one the CLI parses', () => {
  for (const [flag, file] of [['--no-agent', '../cli/index.ts'], ['--run-command', '../cli/index.ts'], ['--tickets', '../cli/fanout-run.ts'], ['--repo', '../cli/fanout-run.ts'], ['--criteria-tests', '../cli/fanout-run.ts'], ['--print', '../cli/fanout-plan.ts']] as const) {
    assert.ok(FANOUT_RUN_SKILL.includes(flag), `the skill names ${flag}`);
    assert.ok(src(file).includes(`'${flag}'`), `${file} parses ${flag}`);
  }
});

test('the id form it teaches passes the plan\'s id rule; the form it warns against is refused', () => {
  assert.match(FANOUT_RUN_SKILL, /bare number \(`813`\)/);
  assert.match('813', TICKET_ID);
  assert.doesNotMatch('#813', TICKET_ID);
});

test('install: written for every worktree, evicted for a member of a run the loop leads', () => {
  const ws = src('../main/workspaces.ts');
  const fn = ws.slice(ws.indexOf('export function genericSkillsFor('), ws.indexOf('export async function installOrchestraHooks('));
  assert.match(fn, /const coordinatorOnly: Array<\[string, string\]> = \[\[FANOUT_RUN_SKILL_NAME, FANOUT_RUN_SKILL\]\];/);
  assert.match(fn, /evict: \[\.\.\.all\.filter\(\(\[, b\]\) => teachesSend\(b\)\)\.map\(\(\[n\]\) => n\), \.\.\.coordinatorOnly\.map\(\(\[n\]\) => n\)\]/);
  assert.match(fn, /: \{ write: \[\.\.\.all, \.\.\.coordinatorOnly\], evict: \[\] \}/);
  // hashed into HOOKS_VERSION, so an existing worktree gets it (and each edit) once
  const hv = ws.slice(ws.indexOf('const HOOKS_VERSION ='), ws.indexOf('const HOOKS_VERSION =') + 4000);
  assert.match(hv, /^\s+FANOUT_RUN_SKILL,$/m);
});

test('#821: the launch is a plain `fanout run` — no `state init`, no copied switch values (the loop owns them)', () => {
  assert.doesNotMatch(FANOUT_RUN_SKILL, /state init/);
  assert.doesNotMatch(FANOUT_RUN_SKILL, /--switch/);
  assert.doesNotMatch(FANOUT_RUN_SKILL, /seatRecords|minorPolicy|verifier=|plan-tree-missing|seat-records-off/);
  assert.match(FANOUT_RUN_SKILL, /--run-command "orchestra fanout run --tickets <ids> --criteria-tests"/);
  assert.doesNotMatch(FANOUT_RUN_SKILL, /ORCHESTRA_WS_ID/, 'no run id is passed: the loop takes the workspace\'s own');
});

test('#977 a deferred launch uses the Boucle\'s own flags, never a shell wait loop — and both flags are ones the CLI parses', () => {
  for (const flag of ['--not-before', '--after-closed']) {
    assert.ok(FANOUT_RUN_SKILL.includes(flag), `the skill names ${flag}`);
    assert.ok(src('../cli/fanout-run.ts').includes(`'${flag}'`), `fanout-run.ts parses ${flag}`);
  }
  assert.match(FANOUT_RUN_SKILL, /\*\*Never\*\* a shell wait loop/);
  assert.match(FANOUT_RUN_SKILL, /différée/);
});

test('#1014 the launcher is told a notice will come, what it says, and what to do with it: read the audit, short report, stop — relaunch nothing, touch no parked ticket', () => {
  assert.match(FANOUT_RUN_SKILL, /## 5\. The Avis de fin de boucle/);
  assert.match(FANOUT_RUN_SKILL, /the host sends you ONE `status` mail/);
  assert.match(FANOUT_RUN_SKILL, /A pause is no end: no mail/);
  assert.match(FANOUT_RUN_SKILL, /read `orchestra fanout audit <run>`, give the human a short report/);
  assert.match(FANOUT_RUN_SKILL, /relaunch nothing, touch no parked ticket and message no member unless the human asks/);
  assert.doesNotMatch(FANOUT_RUN_SKILL, /you neither wait on it/, 'the old « never told » line is gone');
  assert.match(FANOUT_RUN_SKILL, /When the Boucle stops, the host tells you \(§ 5\)/);
});
