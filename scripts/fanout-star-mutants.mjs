#!/usr/bin/env node
// #724 self-gate — IN-PLACE mutation sweep of "the star topology of a fanout run". Each mutant removes ONE rule in the real source and must turn its NAMED test file(s) red. Byte-exact backup + `cmp` restore after
// every mutant; run it on a COMMITTED tree. CONTROL first: every named test file must be GREEN unmutated. CLI mutants rebuild dist-electron/cli.js (the cli tests drive the BUILT bundle); rebuilt again after.
// The four rules of the ticket: (1) a raw send of a member is refused (M01–M03, M07, M08), (2) the inbox filter (M04), (3) the nominate order (M05, M10), (4) the state line (M06). M09 = the briefs say `orchestra fanout …` only, M12–M13 = a loop member reads loop texts, M14 = the wake, M15–M16 = what a loop run is, M17 = its skills.
// Run: node scripts/fanout-star-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-star-mutants)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;

const VERBS = 'src/cli/bus-verbs.ts', CLIX = 'src/cli/index.ts', MEMBER = 'src/shared/fanout-member.ts', LOOP = 'src/shared/fanout-loop.ts', IMPL = 'src/shared/fanout-implementer-brief.ts';
const SKILLS = 'src/shared/loop-member-skills.ts';
const T = { skills: 'src/main/loop-member-skills-scan.test.ts', bus: 'src/cli/fanout-star-bus.test.ts', cli: 'src/cli/fanout-star-cli.test.ts', star: 'src/shared/fanout-star.test.ts' };

/** One mutant = exact-once edits [file, find, replacement]. `tests` must go red; `cli` = rebuild the CLI bundle first. */
const MUTANTS = [
  { id: 'M01', name: 'send refused: the pure rule lets every send through (a member writes to a peer / broadcasts)', cli: true, edits: [[MEMBER, 'if (!coordinator || i.recipient === coordinator) return null;', 'return null;']], tests: [T.bus, T.cli] },
  { id: 'M02', name: 'send refused: verbSend never asks the hook (the CLI wires it, the verb ignores it)', cli: true, edits: [[VERBS, "const star = ctx.memberSendRefusal?.({ kind: a.kind!, to: a.to ?? null });", 'const star = null as string | null;']], tests: [T.bus, T.cli] },
  { id: 'M03', name: 'send refused: the CLI never wires the member-send hook', cli: true, edits: [[CLIX, 'const why = memberSendRefusal({ sender: id.handle, kind: a.kind, recipient: a.to, lookup });', 'const why = null as string | null;']], tests: [T.cli] },
  { id: 'M04', name: 'inbox filter: a member reads every message of its lot (another member\'s too)', cli: true, edits: [[VERBS, 'const messages = lot.messages.filter((m: BusMessage) => admits(m));', 'const messages = lot.messages;']], tests: [T.bus, T.cli] },
  { id: 'M05', name: 'order: the loop never orders an idle implementer to nominate', edits: [[LOOP, 'nominations: async (c) => { await stepNominations(c); await stepNominateOrders(c); await stepEmptyHeads(c); },', 'nominations: async (c) => { await stepNominations(c); await stepEmptyHeads(c); },']], tests: [T.star] },
  { id: 'M06', name: 'state line: a ticket waiting for an unreviewed upstream reads `turn: the implementer`', edits: [[LOOP, 'unreviewed.length ? `waits for CONNECT from ${unreviewed.join(\', \')} (not reviewed yet)` :', 'unreviewed.length ? `the implementer ${t.implementer}` :']], tests: [T.star] },
  { id: 'M07', name: 'journal: a refused send is not journaled', cli: true, edits: [[CLIX, 'if (why) journalMemberRefusal(', 'if (false as boolean) journalMemberRefusal(']], tests: [T.cli] },
  { id: 'M08', name: 'exit: the refusal exits 1 like any failure, not 2', cli: true, edits: [[CLIX, 'process.stderr.write(`${message}\\n`); exitWith(2); },', 'process.stderr.write(`${message}\\n`); exitWith(1); },']], tests: [T.cli] },
  { id: 'M09', name: 'briefs: the implementer brief tells it to send a raw bus message again', edits: [[IMPL, "then run `orchestra fanout status <your ticket> connected \"<new head sha>\"`.'", "then send a status with `orchestra send --type status`.'"]], tests: [T.star] },
  { id: 'M10', name: 'order: bounded — the order is re-sent although the loop already holds the head / the nomination', edits: [[LOOP, 'if (t.head && loopSameSha(t.head, head)) return; // the loop already holds this head\n    if (s.loop.nominated?.[id] && loopSameSha(s.loop.nominated[id].head, head)) return;', '']], tests: [T.star] },
  { id: 'M11', name: 'nomination record: the loop ignores `fanout nominate` unless a status mail also arrived', edits: [[LOOP, '|| (nom && (!t.head || !loopSameSha(nom.head, t.head))))', ')']], tests: [T.star] },
  { id: 'M12', name: 'loop roles: the reviewer\'s brief of a loop run is rendered with the coordinator / verified-fanout wording', edits: [['src/shared/fanout-review.ts', '...((o.loop ?? !!state.loopPlan) ? { loop: true } : {}),', '']], tests: [T.star] },
  { id: 'M13', name: 'loop roles: a loop run installs the verified-fanout reviewer role (ledger, coordinator, raw send)', edits: [['src/shared/fanout-role-files.ts', 'render: (sw, loop) => (loop ? renderLoopReviewerRole(sw) : renderFanoutReviewerSkill(sw)) }', 'render: (sw) => renderFanoutReviewerSkill(sw) }']], tests: [T.star] },
  { id: 'M14', name: 'wake: the host wakes a fanout member for a message its inbox filters out', edits: [['src/main/bus-wake.ts', 'AND (? IS NULL OR m.sender = ?)  -- #724: a fanout member is woken by its loop only', 'AND (? IS NULL OR m.sender = ? OR 1 = 1)']], tests: ['src/main/fanout-star-wake.test.ts'] },
  { id: 'M15', name: 'loop run: every run is judged a loop run (not the coordinator\'s no-agent mark)', edits: [[MEMBER, 'lookup(run)?.noAgent === true;', 'true;']], tests: [T.star] },
  { id: 'M16', name: 'nominate-not-loop: `fanout nominate` is accepted outside a loop run', edits: [['src/cli/fanout-member.ts', 'if (!deps.isLoopRun?.(r.run)) throw', 'if (false as boolean) throw']], tests: [T.bus, T.cli] },
  { id: 'M17', name: 'skills: a loop member keeps the installed skills that point at verified-fanout / a ledger / a raw send', edits: [['src/main/workspaces.ts', 'const teachesSend = (body: string): boolean => FANOUT_POINTER.test(body);', 'const teachesSend = (body: string): boolean => false as boolean && FANOUT_POINTER.test(body);']], tests: [T.star] },
  { id: 'M18', name: 'skills (#741): the pointer forgets verified-fanout (delegate-or-do: "the mechanics are verified-fanout" stays listed)', edits: [[SKILLS, 'export const FANOUT_POINTER = /verified-fanout|\\bledger\\b|\\borchestra send\\b/i;', 'export const FANOUT_POINTER = /\\bledger\\b|\\borchestra send\\b/i;']], tests: [T.skills, T.star] },
  { id: 'M19', name: 'skills (#741): the filter keeps every skill (judged by nothing)', edits: [[SKILLS, 'all.filter((s) => !pointsAtFanout(s)).map', 'all.filter(() => true).map']], tests: [T.skills] },
  { id: 'M20', name: 'skills (#741): the content judged is the name only (a description or a body that points at verified-fanout stays)', edits: [[SKILLS, 'FANOUT_POINTER.test(`${s.name}\\n${s.description}\\n${s.body}`)', 'FANOUT_POINTER.test(s.name)']], tests: [T.skills] },
  { id: 'M21', name: 'skills (#741): the session never receives the allowlist (the member sees user skills as before)', edits: [['src/main/agent-sdk.ts', '...(loopSkills ? { skills: loopSkills } : {}),', '']], tests: [T.skills] },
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
if (args.includes('--check-anchors')) process.exit(anchorsOk() ? 0 : 1);
if (!anchorsOk()) process.exit(2);
const touched = [...new Set(MUTANTS.flatMap((m) => m.edits.map(([f]) => f)))];
if (spawnSync('git', ['-C', REPO, 'diff', '--quiet', '--', ...touched]).status !== 0) { console.error('ABORT: a file a mutant edits has uncommitted changes — commit first (the restore proof is `git diff` empty)'); process.exit(2); }

const BACKUP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fanoutstar724-mutants-'));
const unit = (files) => spawnSync(process.execPath, ['--test', '--experimental-strip-types', ...files], { cwd: REPO, encoding: 'utf8', timeout: 600000 });
const failedNames = (out) => [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]);
const buildCli = () => execFileSync('pnpm', ['run', 'build:cli'], { cwd: REPO, stdio: 'ignore', timeout: 300000 });

{
  buildCli();
  const files = [...new Set(MUTANTS.flatMap((m) => m.tests))];
  const u = unit(files); const red = failedNames(u.stdout);
  const skipped = /^# skipped (\d+)/m.exec(u.stdout)?.[1];
  console.log(`CONTROL unmutated unit files (${files.length}): ${u.status === 0 && red.length === 0 && skipped === '0' ? 'GREEN, skipped 0 (instrument can pass)' : `RED ${JSON.stringify(red)} skipped=${skipped} — INSTRUMENT BROKEN`}`);
  if (u.status !== 0 || skipped !== '0') process.exit(4);
}

const results = [];
let cliDirty = false;
for (const m of MUTANTS) {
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
    if (m.cli) { buildCli(); cliDirty = true; }
    const u = unit(m.tests);
    const red = failedNames(u.stdout);
    if (u.status !== 0 || red.length) killedBy.push(`unit: ${red.length ? red.slice(0, 2).join(' | ') : `rc=${u.status}`}`);
  } finally {
    files.forEach((f, i) => fs.copyFileSync(path.join(BACKUP, `${m.id}-${i}.bak`), path.join(REPO, f)));
    restored = files.every((f, i) => sha(f) === before[f] && spawnSync('cmp', ['-s', path.join(BACKUP, `${m.id}-${i}.bak`), path.join(REPO, f)]).status === 0);
  }
  results.push({ id: m.id, name: m.name, killed: killedBy.length > 0, killedBy, restored });
  console.log(`${killedBy.length ? 'KILLED ' : 'SURVIVED'} ${m.id} ${m.name}${killedBy.length ? `\n         ← ${killedBy.join('\n         ← ')}` : ''}${restored ? '' : '\n         !! RESTORE FAILED'}`);
}
if (cliDirty) buildCli();
const survivors = results.filter((r) => !r.killed);
const unrestored = results.filter((r) => !r.restored);
const diff = spawnSync('git', ['-C', REPO, 'diff', '--stat', '--', ...touched], { encoding: 'utf8' }).stdout.trim();
console.log(`\nMUTANTS: ${results.length - survivors.length}/${results.length} killed; survivors: ${survivors.map((s) => s.id).join(', ') || 'none'}; restore: ${unrestored.length ? 'FAILED ' + unrestored.map((s) => s.id).join(',') : 'all byte-exact'}; git diff on touched files: ${diff || 'empty'}`);
process.exit(survivors.length === 0 && unrestored.length === 0 && !diff ? 0 : 1);
