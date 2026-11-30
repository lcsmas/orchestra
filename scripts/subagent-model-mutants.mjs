#!/usr/bin/env node
// #728 self-gate — IN-PLACE mutation sweep of "a fanout member's subagents run on the run's model only". Each mutant removes ONE rule in the real source and must turn its NAMED test file(s) red. Byte-exact backup + `cmp` restore
// after every mutant; run it on a COMMITTED tree. CONTROL first: every named test file must be GREEN unmutated. CLI mutants rebuild dist-electron/cli.js (the cli test drives the BUILT bundle); rebuilt again after.
// Rules: the hook (M01–M07, M14), only a loop member gets it (M08–M13), the typed event + audit (M15–M18), the loop role texts (M19), the bench proof (M20–M21).
// Run: node scripts/subagent-model-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:subagent-model-mutants)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;

const SG = 'src/shared/subagent-model-guard.ts', WS = 'src/main/workspaces.ts', AUDIT = 'src/shared/fanout-audit.ts', CLIM = 'src/cli/fanout-member.ts', ROLES = 'src/shared/fanout-loop-roles.ts', TRACE = 'src/shared/model-trace.ts';
const T = { unit: 'src/shared/subagent-model.test.ts', cli: 'src/cli/subagent-model-cli.test.ts', star: 'src/shared/fanout-star.test.ts' };
const raw = String.raw;

/** One mutant = exact-once edits [file, find, replacement]. `tests` must go red; `cli` = rebuild the CLI bundle first. */
const MUTANTS = [
  { id: 'M01', name: 'hook: another model passes (the comparison with the member\'s model is gone)', cli: true, edits: [[SG, raw`[ "\$asked" = "\$allowed" ] && exit 0`, 'exit 0']], tests: [T.unit, T.cli] },
  { id: 'M02', name: 'hook: the refusal exits 1, not 2 (Claude Code lets the call through)', edits: [[SG, 'exit 2\n`;', 'exit 1\n`;']], tests: [T.unit] },
  { id: 'M03', name: 'hook: a call with NO model is refused too (the agent could never start a subagent)', edits: [[SG, raw`[ -n "\$asked" ] || exit 0`, ':']], tests: [T.unit] },
  { id: 'M04', name: 'hook: not inert without the sentinel (a workspace outside a loop run is judged)', edits: [[SG, raw`[ -f "\$d/subagent-model" ] || exit 0`, ':']], tests: [T.unit] },
  { id: 'M05', name: 'hook: `inherit` (the session model) is refused', edits: [[SG, raw`[ "\$asked" = "inherit" ] && exit 0`, ':']], tests: [T.unit] },
  { id: 'M06', name: 'hook: the refusal is not journaled (the verb is never called)', cli: true, edits: [[SG, 'if command -v orchestra >/dev/null 2>&1; then', 'if false; then']], tests: [T.unit, T.cli] },
  { id: 'M07', name: 'hook: judges every tool, not Agent/Task only', edits: [[SG, raw`printf '%s' "\$payload" | grep -q -E '"tool_name"[[:space:]]*:[[:space:]]*"(Agent|Task)"' || exit 0`, ':']], tests: [T.unit] },
  { id: 'M08', name: 'wiring: every workspace gets the hook (the loop-run test is gone)', edits: [[SG, 'return loopRun ? { hook: true,', 'return !loopRun || loopRun ? { hook: true,']], tests: [T.unit] },
  { id: 'M09', name: 'wiring: the hook is upserted for any workspace, not only a loop member', edits: [[WS, 'if (subModel.hook) upsertMatcherHookCommand(preToolList, SUBAGENT_MODEL_MATCHER, HOOK_SUBAGENT_MODEL_CMD);', 'upsertMatcherHookCommand(preToolList, SUBAGENT_MODEL_MATCHER, HOOK_SUBAGENT_MODEL_CMD);']], tests: [T.unit] },
  { id: 'M10', name: 'wiring: a workspace that left the loop keeps the hook (no eviction)', edits: [[WS, 'preToolList = removeHookCommand(preToolList, (cmd) => cmd === HOOK_SUBAGENT_MODEL_CMD);', '']], tests: [T.unit] },
  { id: 'M11', name: 'wiring: the guard script is not in the HOOKS_VERSION hash (an edit never reinstalls)', edits: [[WS, "      SUBAGENT_MODEL_GUARD_SCRIPT, // #728: the loop members' Agent-model guard — an edit forces the reinstall too\n", '']], tests: [T.unit] },
  { id: 'M12', name: 'wiring: the sentinel is never written (the guard stays inert in a loop member)', edits: [[WS, 'await writeSubagentModelSentinel(worktreePath, subModel.sentinel);', '']], tests: [T.unit] },
  { id: 'M13', name: 'second layer: no `availableModels` for a member whose model is known', edits: [[SG, '(model && model.trim() ? [model.trim()] : undefined)', 'undefined']], tests: [T.unit] },
  { id: 'M14', name: 'hook command: swallows the deny with `|| true` (#446)', edits: [[SG, '[ -f "$f" ] || exit 0; bash "$f"\';', '[ -f "$f" ] || exit 0; bash "$f" || true\';']], tests: [T.unit] },
  { id: 'M15', name: 'journal: the verb writes for a run the loop does not lead', cli: true, edits: [[CLIM, "if (!deps.isLoopRun?.(r.run)) return { code: 0, stdout: '', stderr: '' };", '']], tests: [T.unit] },
  { id: 'M16', name: 'journal: the CLI never dispatches `fanout subagent-model-refused`', cli: true, edits: [['src/cli/index.ts', "if (args[0] === 'subagent-model-refused') {", "if (false as boolean && args[0] === 'subagent-model-refused') {"]], tests: [T.cli] },
  { id: 'M17', name: 'audit: `fanout audit` does not count the event', edits: [[AUDIT, "case 'subagent-model-refused': s.subagentModels.refused++; inc(s.subagentModels.byModel, str(e.asked) || '?'); break;", "case 'subagent-model-refused': break;"]], tests: [T.unit] },
  { id: 'M18', name: 'audit: a run with 0 refusals says nothing (the zero is not reported)', edits: [[AUDIT, 'L.push(`  subagent model  ', 'if (s.subagentModels.refused) L.push(`  subagent model  ']], tests: [T.unit] },
  { id: 'M19', name: 'texts: the loop implementer role tells the pre-review subagent to pick a cheaper model', edits: [[ROLES, 'one in-process reviewer subagent (the Agent tool, not a spawn)', 'one in-process reviewer subagent (the Agent tool, not a spawn, with a cheaper model: haiku)']], tests: [T.star] },
  { id: 'M20', name: 'bench proof: the counter counts no off-model row', edits: [[TRACE, 'if (!allowed.includes(model)) {', 'if (false as boolean) {']], tests: [T.unit] },
  { id: 'M21', name: 'bench proof: the script exits 0 on an off-model row', edits: [['scripts/fanout-model-trace.mjs', 'process.exit(total.other ? 1 : 0);', 'process.exit(0);']], tests: [T.unit] },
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

const BACKUP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'subagentmodel728-mutants-'));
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
