#!/usr/bin/env node
// #728 — bench proof: count the assistant rows of a run's traces whose model is NOT the run's. Exit 0 = none (reported), 1 = some, 2 = usage / nothing read.
//   node --experimental-strip-types --no-warnings scripts/fanout-model-trace.mjs --model <id>[,<id>] <file.jsonl | dir>...   (a dir is walked for *.jsonl: the members' transcripts, their subagents/ too)
import fs from 'node:fs';
import path from 'node:path';
import { addTraces, traceModels } from '../src/shared/model-trace.ts';

const argv = process.argv.slice(2);
const mi = argv.indexOf('--model');
const allowed = mi >= 0 ? (argv[mi + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean) : [];
const inputs = argv.filter((a, i) => a !== '--model' && i !== mi + 1);
if (!allowed.length || !inputs.length) { console.error('usage: fanout-model-trace.mjs --model <id>[,<id>] <file.jsonl | dir>...'); process.exit(2); }

const files = [];
const walk = (p) => { const st = fs.statSync(p); if (st.isDirectory()) for (const n of fs.readdirSync(p).sort()) walk(path.join(p, n)); else if (p.endsWith('.jsonl')) files.push(p); };
for (const i of inputs) walk(i);

let total = traceModels('', allowed);
for (const f of files) {
  const t = traceModels(fs.readFileSync(f, 'utf8'), allowed);
  if (t.other) console.log(`OFF-MODEL ${f}: ${t.other} row(s) ${JSON.stringify(t.otherByModel)} (${t.subagentOther} in a subagent)`);
  total = addTraces(total, t);
}
console.log(`model-trace: ${files.length} file(s), ${total.rows} assistant rows, run model ${allowed.join('|')}; by model ${JSON.stringify(total.byModel)}${total.bad ? `; ${total.bad} unreadable line(s)` : ''}`);
console.log(`off-model rows: ${total.other}${total.other ? ` ${JSON.stringify(total.otherByModel)} (${total.subagentOther} in a subagent)` : ''}`);
if (!files.length || !total.rows) { console.error('nothing read: no assistant row found — the proof is UNVERIFIED'); process.exit(2); }
process.exit(total.other ? 1 : 0);
