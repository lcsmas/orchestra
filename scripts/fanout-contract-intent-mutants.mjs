#!/usr/bin/env node
// #733 self-gate — IN-PLACE mutation sweep of "a contract the consumer meets in intent": `met-equivalent` only with checkable evidence (M01–M10), the CONTRACT point instead of a park (M11–M27), the parties an amendment reaches (M38–M44), the strict stored shape (M28–M37).
// Each mutant removes ONE rule in the real source and must turn src/shared/fanout-contract-intent.test.ts (the dummy-fleet run-3 replays + the unit arms) red. Byte-exact backup + `cmp` restore after every mutant; run it on a COMMITTED tree.
// CONTROL first: the test file GREEN, skipped 0. ONE rig at a time (each mutant is one node test process).
// Split (#820): `--part i/4` runs a contiguous slice (the control and the anchor check always run). Run: node scripts/fanout-contract-intent-mutants.mjs [--part i/4] [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-contract-intent-mutants)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parsePart, partProblem, sliceMutants } from './lib/mutant-part.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;

const REC = 'src/shared/fanout-record.ts', CON = 'src/shared/fanout-contracts.ts', CP = 'src/shared/fanout-contract-point.ts', LP = 'src/shared/fanout-loop-contract-point.ts', COR = 'src/shared/fanout-loop-corrections.ts',
  OP = 'src/shared/fanout-open-point.ts', ST = 'src/shared/fanout-state.ts', AUD = 'src/shared/fanout-audit.ts', BR = 'src/shared/fanout-review-brief.ts', HOST = 'src/shared/fanout-contract-plan-host.ts';
const TESTS = ['src/shared/fanout-contract-intent.test.ts'];
const F = 'if (false as boolean)';

/** One mutant = exact-once edits [file, find, replacement]; TESTS must go red. */
const MUTANTS = [
  { id: 'M01', name: 'rule 1: the cited line of a met-equivalent need not exist on the head', edits: [[REC, 'if (evGap) recordRefuse(', `${F} recordRefuse(`]] },
  { id: 'M02', name: 'rule 1: a met-equivalent with no evidence line is accepted', edits: [[REC, "if (!ev) recordRefuse('contracts-equivalent-evidence'", `${F} recordRefuse('contracts-equivalent-evidence'`], [REC, 'const evGap = equivalentEvidenceGap(ev!, a.textOnHead);', 'const evGap = ev ? equivalentEvidenceGap(ev, a.textOnHead) : null;']] },
  { id: 'M03', name: 'rule 1: a met-equivalent that names no part of the sentence is accepted', edits: [[REC, "if (!nm) recordRefuse('contracts-equivalent-not-met'", `${F} recordRefuse('contracts-equivalent-not-met'`], [REC, 'const nmGap = notMetFragmentGap(x.c.must, nm!);', 'const nmGap = nm ? notMetFragmentGap(x.c.must, nm) : null;']] },
  { id: 'M04', name: 'rule 1: the part "not met" need not be quoted from the sentence', edits: [[CON, 'if (!m.includes(f)) return', 'if (false as boolean) return']] },
  { id: 'M05', name: 'rule 1: the part "not met" may be the whole sentence (a sentence of which nothing is met)', edits: [[CON, 'if (f === m) return', 'if (false as boolean) return']] },
  { id: 'M06', name: 'rule 1: one word is enough for the part not met', edits: [[CON, "if (f.split(' ').length < 2) return", 'if (false as boolean) return']] },
  { id: 'M07', name: 'rule 1: a contractNotMet may ride a plain `met`', edits: [[REC, "if (cAnswers[k] !== 'met-equivalent') recordRefuse('contracts-not-met-unused'", `${F} recordRefuse('contracts-not-met-unused'`]] },
  { id: 'M08', name: 'rule 1: `met-equivalent` is not a word of the record (read as unmet / refused)', edits: [[ST, "export const CONTRACT_ANSWERS = ['met', 'unmet', 'met-equivalent'] as const;", "export const CONTRACT_ANSWERS = ['met', 'unmet'] as const;"]] },
  { id: 'M09', name: 'rule 1: the audit does not count a met-equivalent', edits: [[AUD, "if (a.endsWith('=met-equivalent')) s.contracts.metEquivalent++; else if", 'if (false as boolean) s.contracts.metEquivalent++; else if']] },
  { id: 'M10', name: 'rule 1: the review brief does not say when to use it', edits: [[BR, "    '', MET_EQUIVALENT_GUIDE);", ');']] },
  { id: 'M11', name: 'rule 2: the same contract finding twice on the same tree PARKS the consumer (no contract point)', edits: [[COR, 'const held = heldContracts(cur, id, x.fix).find((c) => contractPointRefusal(cur, id, c) === null);', 'const held = undefined as undefined | ReturnType<typeof heldContracts>[number];']] },
  { id: 'M12', name: 'rule 2: a contract the plan step CONFIRMED gets a second point (never bounded)', edits: [[CP, "if (mine.some((p) => p.contract!.phase === 'confirmed')) return", `${F} return`]] },
  { id: 'M13', name: 'rule 2: the points per (consumer, contract) are unbounded', edits: [[CP, 'if (mine.length >= CONTRACT_POINTS_MAX) return', `${F} return`]] },
  { id: 'M14', name: 'rule 2: a contract point holds the OWNER too', edits: [[OP, 'export const holdsTicket = (p: OpenPoint, id: string): boolean => (p.contract ? p.from === id ||', 'export const holdsTicket = (p: OpenPoint, id: string): boolean => (p.contract ? p.from === id || p.about === id ||']] },
  { id: 'M15', name: 'rule 2: an open contract point does not hold its consumer (approval, gate, deliver)', edits: [[OP, 'export const holdsTicket = (p: OpenPoint, id: string): boolean => (p.contract ? p.from === id ||', 'export const holdsTicket = (p: OpenPoint, id: string): boolean => (p.contract ? false ||'], [OP, '  const mine = openPointsOpen(state).filter((p) => (p.from === id && !rel.has(p.id)) ||', '  const mine = openPointsOpen(state).filter((p) => (p.from === id && !rel.has(p.id) && !p.contract) ||']] },
  { id: 'M16', name: 'rule 2: an amendment does not move the contract to the next version', edits: [[CP, 'const version = contractVersion(c) + 1;', 'const version = contractVersion(c);']] },
  { id: 'M17', name: 'rule 2: an amendment forgets the text it replaced', edits: [[CP, "amendments: [...(c.amendments ?? []), { version, was: c.must, at: now, point: n, reason: ans.reason }] };", 'amendments: [...(c.amendments ?? [])].length ? c.amendments : undefined };']] },
  { id: 'M18', name: 'rule 2: an amendment leaves the held finding of the old sentence open', edits: [[CP, 'if (Object.keys(decide).length) s = applyTicketPatchCore(s, p.from, { decide }, now);', '']] },
  { id: 'M19', name: 'rule 2: the finding id of the amended sentence is the old one (a new finding clashes)', edits: [[CON, "(contractVersion(c) <= 1 ? `contract-${c.id}` : `contract-${c.id}.v${contractVersion(c)}`)", '`contract-${c.id}`']] },
  { id: 'M20', name: 'rule 2: the consumer is not told to push a new head after an amendment', edits: [[LP, 'if (!o) return send(1, 1);', 'if (!o) return;']] },
  { id: 'M21', name: 'rule 2: the point settles when the head moves, before its reviewer answered the new version', edits: [[LP, "if (holder ? (tt.reviews ?? []).some((r) => sameSha(r.head, head)) : answeredCurrent(tt, c)) return 'done';", "if (true as boolean) return 'done';"]] },
  { id: 'M22', name: 'rule 2: the reviewer is not briefed on the new head (same tree: nothing else reads it)', edits: [[LP, 'if (!briefed || (rv && !deps.fleet.live(rv))) {', 'if (false as boolean) {']] },
  { id: 'M23', name: 'rule 2: a confirmed contract does not order the consumer to change its code', edits: [[LP, 'await deps.fleet.wake(impl, renderContractConfirmedOrder(s, p));', '']] },
  { id: 'M24', name: 'rule 2: the plan step may be asked for ever (asks are not bounded)', edits: [[LP, 'if (ci.asks >= CONTRACT_POINT_MAX_ASKS) return escalate(', 'if (false as boolean) return escalate(']] },
  { id: 'M25', name: 'rule 2: no plan step wired = the ticket waits for ever, not parked', edits: [[LP, "if (!deps.contractPlanner) return escalate('no plan step is wired for a contract point in this run');", "if (!deps.contractPlanner) return;"]] },
  { id: 'M26', name: 'rule 2: the escalation settles the point but does not park the consumer', edits: [[LP, "const y = x.tickets[p.from]?.status === 'parked' ? x : parkTicket(x,", "const y = true ? x : parkTicket(x,"]] },
  { id: 'M27', name: 'rule 2: an "amendment" that changes nothing is accepted', edits: [[CP, "if (same) reasons.push(", 'if (false as boolean) reasons.push(']] },
  { id: 'M28', name: 'rule 2: the plan step\'s answer is not checked like the plan (a state trigger that names nothing to read is accepted)', edits: [[CP, 'for (const x of checkContracts(one,', 'for (const x of [] as ReturnType<typeof checkContracts>) void (one,']] },
  { id: 'M29', name: 'rule 2: a reviewer can mark a contract point addressed', edits: [[OP, "    if (p.contract) return openPointRefuse('addressed-unknown'", `    ${F} return openPointRefuse('addressed-unknown'`]] },
  { id: 'M30', name: 'rule 2 live: any session may submit the contract plan answer', edits: [[HOST, "if (!i.caller || !p.contract.agent?.id || i.caller !== p.contract.agent.id) throw", `${F} throw`]] },
  { id: 'M31', name: 'rule 2 live: an answer is not final (a second submit overwrites)', edits: [[CP, "if (p.contract.answer) throw new SeatRefusal('contract-point-answered'", `${F} throw new SeatRefusal('contract-point-answered'`], [HOST, "if (p.status !== 'open' || p.contract.answer) throw", "if (p.status !== 'open') throw"]] },
  { id: 'M32', name: 'rule 2 live: a second ask spawns a second agent (the live one is not adopted)', edits: [[HOST, 'if (a?.id && live(a.id)) { adopted =', 'if (false as boolean) { adopted =']] },
  { id: 'M33', name: 'rule 4: a contract with a version below 1 is read back', edits: [[ST, "(Number.isInteger(e.version) && (e.version as number) >= 1 ? (e.version as number) : (() => { throw new FanoutStateError(`${where}.version must be a number >= 1`); })())", '(e.version as number)']] },
  { id: 'M34', name: 'rule 4: an unknown key in a stored contract point is accepted', edits: [[ST, "refuseUnknown(v, new Set(['contract', 'version', 'findings', 'head', 'tree', 'phase', 'asks', 'at', 'answer', 'agent', 'reanswer', 'merged']), where);", '']] },
  { id: 'M35', name: 'rule 4: an unknown key in a stored amendment is accepted', edits: [[ST, "refuseUnknown(a, new Set(['version', 'was', 'at', 'point', 'reason']), `${where}.amendments[${k}]`);", '']] },
  { id: 'M36', name: 'rule 4: the point\'s state is not read back from disk', edits: [[ST, "...(contract ? { contract } : {}) };\n  });\n}", '};\n  });\n}']] },
  { id: 'M37', name: 'dummy replay: the journal says nothing of the consumer\'s answer to the new version (versions not recorded)', edits: [[REC, "...(Object.keys(cAnswers).length ? { contractVersions: Object.fromEntries(Object.keys(cAnswers).map((k) => [k, contractVersion(mine.find((x) => x.c.id === k)!.c)])) } : {}),", '']] },
  { id: 'M38', name: 'amendment parties: an unmerged owner / consumer that answered the old text is not asked to answer the new one', edits: [[CP, 'reanswer.push(id);', 'void id;']] },
  { id: 'M39', name: 'amendment parties: a MERGED party gets no point (silence)', edits: [[CP, 'for (const m of merged) {', 'for (const m of [] as string[]) {']] },
  { id: 'M40', name: 'amendment parties: a party that must re-answer is not held meanwhile', edits: [[OP, "|| (p.contract.phase === 'amended' && !!p.contract.reanswer?.includes(id))", '']] },
  { id: 'M41', name: 'amendment parties: the point settles without waiting for the parties that must re-answer', edits: [[LP, 'for (const id of ci.reanswer ?? []) results.push(await drive(id, false));', '']] },
  { id: 'M42', name: 'amendment parties: a party is done as soon as its head moved, before its reviewer answered the new version', edits: [[LP, "if (holder ? (tt.reviews ?? []).some((r) => sameSha(r.head, head)) : answeredCurrent(tt, c)) return 'done';", "if (holder ? (tt.reviews ?? []).some((r) => sameSha(r.head, head)) : true) return 'done';"]] },
  { id: 'M43', name: 'amendment parties: the journal does not list the tickets the amendment touched', edits: [[LP, '...(ans.decision === \'amend\' ? { touched: [p.from, ...reanswer, ...mergedParties], reanswer, merged: mergedParties } : {})', '']] },
  { id: 'M44', name: 'amendment parties: a party whose last answer is at the NEW version is asked again (version not compared)', edits: [[CP, 'lastAnswerVersion(t, c.id)! < contractVersion(c)) reanswer.push(id);', 'lastAnswerVersion(t, c.id)! <= 99) reanswer.push(id);']] },
];

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO, f))).digest('hex');
const count = (src, s) => src.split(s).length - 1;
function anchorsOk() {
  let bad = 0, total = 0;
  for (const m of MUTANTS) for (const [f, find] of m.edits) {
    total++;
    const n = count(fs.readFileSync(path.join(REPO, f), 'utf8'), find);
    if (n !== 1) { bad++; console.log(`ANCHOR-BAD ${m.id}: ${f} matches ${n}× (need exactly 1): ${JSON.stringify(find.slice(0, 80))}`); }
  }
  console.log(`ANCHORS: ${total - bad}/${total} resolve exactly once`);
  return bad === 0;
}
const PARTS = 4; // package.json: test:fanout-contract-intent-mutants (part 1/4), -2 … -4; .github/ci-rigs.json has one entry per part (src/shared/mutant-part.test.ts pins all four)
const budgetBad = partProblem(MUTANTS.length, PARTS);
if (args.includes('--check-anchors')) { if (budgetBad) console.log(`BAD part budget: ${budgetBad}`); process.exit(anchorsOk() && !budgetBad ? 0 : 1); }
if (!anchorsOk()) process.exit(2);
if (budgetBad && !only) { console.log(`BAD part budget: ${budgetBad}`); process.exit(2); }
const { part } = parsePart(args, PARTS);
const MINE = only ? MUTANTS : sliceMutants(MUTANTS, part, PARTS); // --only wins over --part
console.log(`PART ${only ? 'only' : `${part}/${PARTS}`}: ${MINE.length} of ${MUTANTS.length} mutants`);
const touched = [...new Set(MUTANTS.flatMap((m) => m.edits.map(([f]) => f)))];
if (spawnSync('git', ['-C', REPO, 'diff', '--quiet', '--', ...touched]).status !== 0) { console.error('ABORT: a file a mutant edits has uncommitted changes — commit first (the restore proof is `git diff` empty)'); process.exit(2); }

const BACKUP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'contractintent733-mutants-'));
const unit = (files) => spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--experimental-strip-types', ...files], { cwd: REPO, encoding: 'utf8', timeout: 600000 });
const failedNames = (out) => [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]);
{
  const u = unit(TESTS); const red = failedNames(u.stdout);
  const skipped = /^# skipped (\d+)/m.exec(u.stdout)?.[1];
  console.log(`CONTROL unmutated (${TESTS.length} file): ${u.status === 0 && red.length === 0 && skipped === '0' ? 'GREEN, skipped 0 (instrument can pass)' : `RED ${JSON.stringify(red)} skipped=${skipped} — INSTRUMENT BROKEN`}`);
  if (u.status !== 0 || skipped !== '0') process.exit(4);
}

const results = [];
for (const m of MINE) {
  if (only && !only.has(m.id)) continue;
  const files = [...new Set(m.edits.map(([f]) => f))];
  const before = Object.fromEntries(files.map((f) => [f, sha(f)]));
  files.forEach((f, i) => fs.copyFileSync(path.join(REPO, f), path.join(BACKUP, `${m.id}-${i}.bak`)));
  let killedBy = [];
  let restored = false;
  try {
    for (const [f, find, to] of m.edits) {
      const p = path.join(REPO, f);
      const src = fs.readFileSync(p, 'utf8');
      if (count(src, find) !== 1) throw new Error(`PATTERN-GONE ${m.id} ${f}`);
      fs.writeFileSync(p, src.replace(find, () => to));
    }
    const u = unit(TESTS);
    const red = failedNames(u.stdout);
    if (u.status !== 0 || red.length) killedBy.push(`unit: ${red.length ? red.slice(0, 2).join(' | ') : `rc=${u.status}`}`);
  } finally {
    files.forEach((f, i) => fs.copyFileSync(path.join(BACKUP, `${m.id}-${i}.bak`), path.join(REPO, f)));
    restored = files.every((f, i) => sha(f) === before[f] && spawnSync('cmp', ['-s', path.join(BACKUP, `${m.id}-${i}.bak`), path.join(REPO, f)]).status === 0);
  }
  results.push({ id: m.id, name: m.name, killed: killedBy.length > 0, killedBy, restored });
  console.log(`${killedBy.length ? 'KILLED ' : 'SURVIVED'} ${m.id} ${m.name}${killedBy.length ? `\n         ← ${killedBy.join('\n         ← ')}` : ''}${restored ? '' : '\n         !! RESTORE FAILED'}`);
}
const survivors = results.filter((r) => !r.killed);
const unrestored = results.filter((r) => !r.restored);
const diff = spawnSync('git', ['-C', REPO, 'diff', '--stat', '--', ...touched], { encoding: 'utf8' }).stdout.trim();
console.log(`\nMUTANTS: ${results.length - survivors.length}/${results.length} killed; survivors: ${survivors.map((s) => s.id).join(', ') || 'none'}; restore: ${unrestored.length ? 'FAILED ' + unrestored.map((s) => s.id).join(',') : 'all byte-exact'}${diff ? `\nGIT DIFF NOT EMPTY:\n${diff}` : ''}`);
process.exit(survivors.length === 0 && unrestored.length === 0 && !diff ? 0 : 1);
