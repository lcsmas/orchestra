#!/usr/bin/env node
// #723 — REPLAY of real plans: the plans the past runs of the Boucle had ACCEPTED (state.json of each archived run: `plan`, `loopPlan`, the tickets, the interfaces, the contracts) are read through the state
// migration (version 1 → 2), turned back into a plan, and checked by the two passes against the file tree of THEIR base commit; the plan the run-2 refusal ended on is converted line by line first.
// READ-ONLY and light: no Docker, no network beyond what `git` fetches by itself from the partial clone; it writes only under $TMPDIR. A plan of a run that SUCCEEDED refused here is either a real defect of that plan
// (cite its line) or a false positive of a rule (fix the rule): the table says which codes.
//   node --experimental-strip-types scripts/replay-real-plans.mjs --bare <partial clone of the repo, bare> --base <sha> [--vps <vps-runs dir>] [--json]
//   the bare clone: git init --bare X && git -C X remote add origin <url> && git -C X fetch --filter=blob:none origin <the bench branches> (blobs are read lazily, for the emitter lines only)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseState } from '../src/shared/fanout-state.ts';
import { validatePlan } from '../src/shared/fanout-plan.ts';
import { snapshotTree } from '../src/shared/fanout-plan-tree.ts';
import { legacyEmitter, legacyEntries, legacyRead } from '../src/shared/fanout-state-migrate.ts';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const bare = arg('--bare'), base = arg('--base');
const vps = arg('--vps', '/home/lmas/dev/ground-zero-prep/vps-runs');
if (!bare || !base) { console.error('usage: replay-real-plans.mjs --bare <bare clone> --base <sha> [--vps <dir>] [--json]'); process.exit(1); }
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'replay-plans-'));

const RUNS = [ // [label, vps dir, archive]
  ['essai-boucle-hote2-7', 'essai-boucle-hote2-7', 'orchestra-home-essai-boucle-hote2-7.tar.gz'],
  ['essai-boucle-hote2-8', 'essai-boucle-hote2-8', 'orchestra-home-essai-boucle-hote2-8.tar.gz'],
  ['essai-boucle-hote2-9a', 'essai-boucle-hote2-9a', 'orchestra-home-essai-boucle-hote2-9a.tar.gz'],
  ['essai-boucle-hote2-9b', 'essai-boucle-hote2-9b', 'orchestra-home-essai-boucle-hote2-9b.tar.gz'],
  ['essai-boucle-hote2-10 (= nmc-3507-run-1 home)', 'essai-boucle-hote2-10', 'orchestra-home-nmc-3507-run-1.tar.gz'],
  ['nmc-3507-run-1 (v402-1)', 'nmc-3507-run-1', 'orchestra-home-nmc-3507-v402-1.tar.gz'],
];

/** The plan a version-1/2 state holds, as the plan agent wrote it (the state does not keep titles: the id stands in). */
function planOfState(file) {
  const st = parseState(JSON.parse(fs.readFileSync(file, 'utf8'))); // the migration runs here
  const ids = st.plan.tickets;
  return { run: st.run, loopPlan: !!st.loopPlan, plan: {
    version: 1,
    tickets: ids.map((id) => ({ id, title: id, spec: st.tickets[id].spec ?? id, specText: st.tickets[id].specText ?? `${id} (text not kept)`, dependsOn: st.tickets[id].dependsOn })),
    interfaces: Object.fromEntries(ids.filter((id) => st.tickets[id].iface).map((id) => [id, st.tickets[id].iface.entries])),
    ...(st.contracts?.length ? { contracts: st.contracts } : {}),
    ...(st.noSharedBehaviour?.length ? { noSharedBehaviour: st.noSharedBehaviour } : {}),
  } };
}
/** The refused plan of run 2: its interface lines are prose; `where: new resolver <path>` is the one line that ended the run (a word between `new` and the path), so it is rewritten to `new <path>` here — the conversion is the point of the replay, not a rule of the product. */
function planOfRefused(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const interfaces = Object.fromEntries(Object.entries(raw.interfaces).map(([k, text]) => [k, legacyEntries(text.replace(/where: new [a-z]+ (\S+)/g, 'where: new $1')).entries]));
  const contracts = (raw.contracts ?? []).map((c) => ({ ...c, trigger: { ...c.trigger, ...(typeof c.trigger.read === 'string' ? { read: legacyRead(c.trigger.read) ?? undefined } : {}), ...(c.trigger.emitters ? { emitters: c.trigger.emitters.map(legacyEmitter).filter(Boolean) } : {}) } }));
  return { run: 'nmc-3507-v402-2 (REFUSED plan)', loopPlan: false, plan: { ...raw, interfaces, contracts } };
}

const subjects = [];
for (const [label, dir, archive] of RUNS) {
  const out = path.join(tmp, dir);
  fs.mkdirSync(out, { recursive: true });
  execFileSync('tar', ['-xzf', path.join(vps, dir, archive), '-C', out, '--wildcards', '*fanout/*/state.json']);
  const f = execFileSync('find', [out, '-name', 'state.json'], { encoding: 'utf8' }).trim().split('\n')[0];
  subjects.push({ label, ...planOfState(f) });
}
subjects.push({ label: 'nmc-3507-v402-2', ...planOfRefused(path.join(vps, 'nmc-3507-run-2-start-refus', 'plan-as-submitted-2nd.json')) });

const tree = snapshotTree([{ repo: 'mobile-club/workspace', path: bare, sha: base }]);
const rows = [];
for (const s of subjects) {
  const ids = s.plan.tickets.map((t) => t.id);
  const r = validatePlan(s.plan, { tickets: ids, tree });
  const entries = Object.values(s.plan.interfaces).flat().length;
  rows.push({ run: s.label, tickets: ids.length, entries, contracts: s.plan.contracts?.length ?? 0, accepted: r.ok, codes: [...new Set(r.reasons.map((x) => x.code))], reasons: r.reasons.map((x) => `[${x.code}] ${x.detail}`) });
}
if (process.argv.includes('--json')) console.log(JSON.stringify(rows, null, 1));
else {
  console.log(`base ${base.slice(0, 12)} — tree of mobile-club/workspace at that commit\n`);
  console.log('| run | tickets | entries | contracts | verdict | codes |\n|---|---|---|---|---|---|');
  for (const r of rows) console.log(`| ${r.run} | ${r.tickets} | ${r.entries} | ${r.contracts} | ${r.accepted ? 'accepted' : 'REFUSED'} | ${r.codes.join(', ') || '—'} |`);
  for (const r of rows.filter((x) => !x.accepted)) { console.log(`\n${r.run}:`); for (const l of r.reasons) console.log(`  ${l.slice(0, 400)}`); }
}
fs.rmSync(tmp, { recursive: true, force: true });
