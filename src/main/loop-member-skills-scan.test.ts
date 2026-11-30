// #741 (#724 attempt 12B): a loop member's skill listing — by CONTENT over project, user and plugin skills; `delegate-or-do` ("the mechanics are verified-fanout") is gone, an unknown user skill that points at a ledger too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loopMemberSkillsOf } from './loop-member-skills-scan.ts';
import { FANOUT_POINTER, pointsAtFanout } from '../shared/loop-member-skills.ts';

const skill = (root: string, name: string, description: string, body = 'Do the thing.'): string => {
  const d = path.join(root, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
  return d;
};

test('#741 loop member skills: dropped by content — description, body or name — wherever the skill lives; the rest is kept, plugin names included', async (t) => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'loop-skills-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const project = path.join(tmp, 'wt'), cfg = path.join(tmp, 'cfg');
  const pr = path.join(project, '.claude', 'skills'), us = path.join(cfg, 'skills');
  skill(pr, 'orchestra-status', 'Keep the status line current.');
  skill(us, 'delegate-or-do', 'Decide whether to fan out. Once the answer is fan out, the mechanics are verified-fanout.');
  skill(us, 'plain-body-leak', 'Harmless description.', 'Open the ledger and write the row.');
  skill(us, 'fleet-status', 'Status of a fleet.', 'Reads the ledger comments.');
  skill(us, 'retro', 'Retrospective on request.', 'Turn a friction into a hook.');
  skill(us, 'unknown-user-skill-9', 'Anything the bench image ships.');
  fs.mkdirSync(path.join(us, 'not-a-skill'));
  const pl = skill(path.join(tmp, 'plug', 'skills'), 'block-kit', 'Build Block Kit layouts.');
  const plBad = skill(path.join(tmp, 'plug', 'skills'), 'sender', 'Post with orchestra send --type status.');
  const kept = await loopMemberSkillsOf(project, cfg, [{ dir: pl, name: 'slack:block-kit' }, { dir: plBad, name: 'slack:sender' }]);
  assert.deepEqual(kept.sort(), ['orchestra-status', 'retro', 'slack:block-kit', 'unknown-user-skill-9']);
});

test('#741 loop member skills: a project skill shadows a user one of the same name (the one the CLI reads is the one judged); an absent dir is fine', async (t) => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'loop-skills-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  skill(path.join(tmp, 'wt', '.claude', 'skills'), 'same', 'clean project copy');
  skill(path.join(tmp, 'cfg', 'skills'), 'same', 'the mechanics are verified-fanout');
  assert.deepEqual(await loopMemberSkillsOf(path.join(tmp, 'wt'), path.join(tmp, 'cfg'), []), ['same']);
  assert.deepEqual(await loopMemberSkillsOf(undefined, path.join(tmp, 'nowhere'), []), []);
});

test('#741 the pointer: verified-fanout, a ledger (a word, not "ledgerless"/"wall-ledger-x" inside another), a raw send — case-insensitive; not "fan out" alone', () => {
  for (const s of ['the mechanics are verified-fanout', 'Verified-Fanout v2', 'open the Ledger', 'use `orchestra send --to x`', 'ledger']) assert.match(s, FANOUT_POINTER, s);
  for (const s of ['fan out to parallel agents', 'orchestra spawn a child', 'a ledgerless run', 'orchestra sender']) assert.doesNotMatch(s, FANOUT_POINTER, s);
  assert.equal(pointsAtFanout({ name: 'x', description: '', body: 'clean' }), false);
  assert.equal(pointsAtFanout({ name: 'verified-fanout-v1', description: '', body: 'clean' }), true, 'the name counts too');
});

test('#741 wiring: agent-sdk hands the CLI `skills` = the filtered names for a loop member (local sessions only), nothing for any other session', () => {
  const src = fs.readFileSync(new URL('./agent-sdk.ts', import.meta.url), 'utf8');
  assert.match(src, /const loopSkills = remote \|\| !isLoopRun\(resolveWaveRunId\(ws\), \(id\) => store\.getWorkspace\(id\)\) \? null : await/);
  assert.match(src, /\.\.\.\(loopSkills \? \{ skills: loopSkills \} : \{\}\),/);
  assert.match(src, /return loopMemberSkillsOf\(ws\.worktreePath, cfg, await pluginSkillDirs\(cfg\)\)/);
});
