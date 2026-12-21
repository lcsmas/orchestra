// #905 — mutation proof of the old verb names' removal: each mutant puts ONE removed piece back (an old name runs, the refusal names no new form, an overRegistry spelling goes to the registry, a route leaves the table (its old name is no longer refused with a form), `bus status` prints a counter again,
// the counter evidence is gone, the gate stops walking scripts/ or the argv form of src/, a generated text calls an old name, the startup notice loses the grammar, the role guard stops seeing `workspace delete`) and the clause that owns it must go RED.
// Strings are verified live (exactly once); every file is restored byte-exact after each mutant, the CLI bundle rebuilt. Usage: node scripts/old-names-removed-mutants.mjs [--only 1,5] [--list]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T = 'src/cli/old-names-removed.test.ts';
const G = 'src/shared/verified-fanout-skill-guard.test.ts';
const I = 'src/cli/index.ts';
const D = 'src/shared/cli-dispatch.ts';
const R = 'src/shared/cli-verb-routes.ts';
const W = 'src/main/workspaces.ts';
const RG = 'src/shared/role-guard.ts';
const T2 = 'src/cli/generated-texts.test.ts'; // #965
const BW = 'src/shared/bus-wake.ts';
const BV = 'src/cli/bus-verbs.ts';
const GATE = 'scripts/check-no-old-verbs-in-generated.mjs';
const RN = 'src/shared/restart-notice.ts';
const EV = 'docs/evidence/905-old-name-counter.txt';
// [name, file, find, replace, test file, clause that must go red]
const MUTANTS = [
  ['an old name runs again (legacy route, no refusal)', D, "return { route: 'renamed', old: first, args: argv.slice(1) as string[] };", "return { route: 'legacy', argv: [...argv] };", T, '2.'],
  ['`workspace rename` goes to the registry again (its contract is lost)', D, "if (a && !a.star && t.routes[a.old].overRegistry) return { route: 'legacy', argv: [a.old, ...rest] };", "if (false) return { route: 'legacy', argv: [a.old, ...rest] };", 'src/shared/cli-dispatch.test.ts', '#905 real tables'],
  ['the refusal names no new form', R, "renamed: use ${newFormOf(old, args) ?? 'orchestra <noun> <verb>'}", 'renamed: use orchestra <noun> <verb>', T, '2.'],
  ['`bus status` prints the old-name counter again', I, '      // #134 — frozen (run row) vs live (store) flags, one row per mechanism.', "      process.stdout.write('old verb names: none called\\n');\n      // #134 — frozen (run row) vs live (store) flags, one row per mechanism.", T, '1.'],
  ['the counter evidence loses its read date', EV, '# read 2026-12-21 08:09 UTC', '# taken some day', T, '1.'],
  ['the gate stops walking scripts/ and docs/codebase-map/', GATE, "for (const abs of [...walkAny(path.join(root, 'scripts')), ...walkAny(path.join(root, 'docs/codebase-map')), ...walkAny(path.join(root, 'docs/guide')), ...walkAny(path.join(root, '.claude/skills')), ...DOC_FILES].sort()) {", 'for (const abs of []) {', T, '3.'],
  ['the gate stops reading README / CLAUDE.md / docs/guide / .claude/skills', GATE, ", ...walkAny(path.join(root, 'docs/guide')), ...walkAny(path.join(root, '.claude/skills')), ...DOC_FILES].sort()) {", "].sort()) {", T, '3.'],
  ['the gate reads no argv-array call of a script', GATE, '(?:\\\\b(?:cli|orch|cliAs|', '(?:\\\\b(?:zzz|orch|cliAs|', T, '3.'],
  ['the gate skips the argv form in src/', GATE, '  argvScanned++;', '  argvScanned++; continue;', T, '3.'],
  ['the startup notice no longer names the grammar', W, "echo '${GRAMMAR_NOTICE}'\n", '', T, '3.'],
  // #965 — the texts the host and the CLI generate at run time
  ['the wake order tells to run the old `orchestra check`', BW, 'orchestra bus check --run ${r}`);', 'orchestra check --run ${r}`);', T2, '965.3'], // old-name-ok: the removed name the mutant puts back
  ['the wake ack line tells to run the old `orchestra ack`', BW, 'orchestra bus ack <lot-id> (the id', 'orchestra ack <lot-id> (the id', T2, '965.3'], // old-name-ok: the removed name the mutant puts back
  ['the check footer tells to run the old `orchestra ack`', BV, 'Ack it when you have acted on it: orchestra bus ack', 'Ack it when you have acted on it: orchestra ack', T2, '965.1'], // old-name-ok: the removed name the mutant puts back
  ['the restart label names the old `orchestra restart`', RN, 'Redémarrage via `orchestra agent restart`', 'Redémarrage via `orchestra restart`', T2, '965.1'], // old-name-ok: the removed name the mutant puts back
  ['the gate skips every run-time string source', GATE, 'if (RUNTIME_EXEMPT.some((re) => re.test(rel))) continue;\n  runtimeScanned++;', 'if (true) continue;\n  runtimeScanned++;', T2, '965.2'],
  ['the gate reads no template literal', GATE, 'ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ', '', T2, '965.2'],
  ['the role guard does not see `orchestra workspace delete`', RG, '(workspace[[:space:]]+)?(delete|archive)', '(delete|archive)', G, 'guard'],
];

if (process.argv.includes('--list')) { for (const [n, f] of MUTANTS) console.log(`${f}\t${n}`); process.exit(0); }
const only = process.argv.includes('--only') ? new Set(process.argv[process.argv.indexOf('--only') + 1].split(',').map(Number)) : null;
const files = new Map();
const restoreAll = () => { for (const [f, b] of files) fs.writeFileSync(f, b); };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restoreAll(); process.exit(130); });
const build = () => spawnSync('pnpm', ['run', 'build:cli'], { cwd: root, encoding: 'utf8', timeout: 300_000 });
const unit = (test) => spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--no-warnings', test], { cwd: root, encoding: 'utf8', timeout: 300_000 });
let survived = 0;
try {
  for (const [, f] of MUTANTS) { const p = path.join(root, f); if (!files.has(p)) files.set(p, fs.readFileSync(p)); }
  if (build().status !== 0) throw new Error('ABORT: the CLI does not build');
  for (const test of new Set(MUTANTS.map((m) => m[4]))) {
    const base = unit(test);
    if (base.status !== 0) throw new Error(`ABORT: the unmutated ${test} is not green`);
    console.log(`baseline green ${test} (${/# pass (\d+)/.exec(base.stdout)?.[1]} pass)`);
  }
  for (const [i, [name, f, find, repl, test, clause]] of MUTANTS.entries()) {
    if (only && !only.has(i + 1)) continue;
    const p = path.join(root, f); const src = files.get(p).toString('utf8');
    const n = src.split(find).length - 1;
    if (n !== 1) throw new Error(`ABORT: mutant ${i + 1} "${name}": target occurs ${n}× in ${f} (want 1)`);
    fs.writeFileSync(p, src.replace(find, () => repl));
    if (f.startsWith('src/cli/') || f.startsWith('src/shared/') || f === I) build();
    const r = unit(test);
    fs.writeFileSync(p, files.get(p));
    // the clause that owns the claim must be the red one — not a crash of the harness
    const red = new RegExp(`^not ok \\d+ - ${clause === 'guard' ? 'the guard-script claims' : clause.replace('.', '\\.').replace('#', '\\\\?#')}`, 'm').test(r.stdout);
    if (!red) survived++;
    console.log(`${red ? 'KILLED  ' : 'SURVIVED'} ${String(i + 1).padStart(2)}  ${name}  [${clause}]`);
  }
} catch (e) {
  restoreAll();
  build();
  console.error(String(e instanceof Error ? e.message : e));
  process.exit(2);
}
restoreAll();
build();
console.log(survived ? `${survived} mutant(s) SURVIVED` : 'all mutants killed');
process.exit(survived ? 1 : 0);
