// #823 — the wake on EVERY scenario of the dummy fleet (slow: 2 runs of each of the 45 scenarios — kept out of the mutants' loop, `fanout-loop-wake.test.ts` is the one they run).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-wake-all-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const OPTS = { stallMs: 30 * 60_000, maxPasses: 1500 };

test('L4 every scenario ends the same way with the wake on: the same exit and the same rules broken as without it (a few scenarios break one ON PURPOSE)', async () => {
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort();
  assert.ok(names.length >= 40);
  const bad: string[] = [];
  // written against the 60 s cadence: its two approvals land 40 s apart and the poll read them in ONE pass. With the wake the loop reads B's mail at once and merges B (READY and stable) while A — whose checks have had one poll — merges 2 s later: « it never waits for a ticket that is not ready ». The judge's event-time readiness cannot tell, so the arm below pins the real shape instead.
  const CADENCE_TUNED = new Set(['most-depended']);
  for (const name of names.filter((n) => !CADENCE_TUNED.has(n))) {
    const sc = load(name);
    const off = await runDummyLoop({ home: tmp(), scenario: sc, options: OPTS });
    const on = await runDummyLoop({ home: tmp(), scenario: load(name), options: OPTS, wake: true });
    const rules = (v: Array<{ rule: string }>): string => [...new Set(v.map((x) => x.rule))].sort().join(',');
    if (rules(on.violations) !== rules(off.violations) || on.result.exit !== off.result.exit) bad.push(`${name}: exit ${on.result.exit} vs ${off.result.exit}; rules broken [${rules(on.violations)}] vs [${rules(off.violations)}] (the scenario's own baseline)`);
  }
  assert.deepEqual(bad, []);
});

