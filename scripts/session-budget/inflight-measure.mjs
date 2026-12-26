// #1212 — MEASURE the in-flight cases #1211 left open, with the real `claude` CLI against the fake API (zero tokens). Prints the facts; judges nothing.
//   node scripts/session-budget/inflight-measure.mjs [case …]
import path from 'node:path';
import { runInflightMeasureArm } from './harness.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const ALL = ['image', 'permission', 'question', 'interrupt-keep', 'interrupt-takeback', 'interrupt-then-takeback', 'restart-kill', 'restart-close', 'restart-interrupt-close'];
const arms = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
let bad = 0;
for (const arm of arms) {
  const res = await runInflightMeasureArm({ repo, arm, timeoutMs: 120_000 });
  const r = res.inflight;
  if (res.void || res.error || !r || r.error) { bad++; console.log(`${arm}: BROKEN ${res.error ?? r?.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`); }
  console.log(`=== ${arm}`);
  if (r) console.log(JSON.stringify(r, null, 1));
}
process.exit(bad ? 1 : 0);
