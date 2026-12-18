// #902 — mutation proof of the old-verb aliases: each mutant breaks ONE claim (the host counter moves, the CLI announces the old name, the hint prints, the grammar spelling is not an
// alias call, --help hides the old names, no generated text calls one, the startup notice names the grammar, the role guard still sees `workspace delete`) and the clause that owns it must go RED.
// Strings are verified live (exactly once); every file is restored byte-exact after each mutant, the CLI bundle rebuilt. Usage: node scripts/cli-aliases-mutants.mjs [--only 1,5] [--list]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T = 'src/cli/cli-aliases.test.ts';
const G = 'src/shared/verified-fanout-skill-guard.test.ts';
const H = 'src/main/cli-alias-host.ts';
const I = 'src/cli/index.ts';
const D = 'src/shared/cli-dispatch.ts';
const HELP = 'src/cli/help.ts';
const W = 'src/main/workspaces.ts';
const RG = 'src/shared/role-guard.ts';
const T2 = 'src/cli/generated-texts.test.ts'; // #965
const BW = 'src/shared/bus-wake.ts';
const BV = 'src/cli/bus-verbs.ts';
const GATE = 'scripts/check-no-old-verbs-in-generated.mjs';
const RN = 'src/shared/restart-notice.ts';
// [name, file, find, replace, test file, clause that must go red]
const MUTANTS = [
  ['the alias counter is not incremented (criterion 4)', H, 't[oldName] = { count: (t[oldName]?.count ?? 0) + 1, lastAt: now };', 't[oldName] = { count: (t[oldName]?.count ?? 0) + 0, lastAt: now };', T, '1.'],
  ['the CLI never announces an old name to the host', I, 'aliasHint(oldName, args)}\\n`);\n    await announceOldName(oldName);\n', 'aliasHint(oldName, args)}\\n`);\n', T, '1.'],
  ['the stderr hint is not printed', I, '    process.stderr.write(`${aliasHint(oldName, args)}\\n`);\n', '', T, '1.'],
  ['the grammar spelling counts as an alias call', D, "return { route: 'legacy', argv: a.star ? [a.old, second, ...rest] : [a.old, ...rest] };", "return { route: 'legacy', argv: a.star ? [a.old, second, ...rest] : [a.old, ...rest], oldName: a.old };", T, '1.'],
  ['--help lists the old verb names', HELP, '(c) => `  ${displayName(c.name).padEnd(width)}${c.summary}`,\n    );\n    return `${g}', '(c) => `  ${c.name.padEnd(width)}${c.summary}`,\n    );\n    return `${g}', T, '2.'],
  ['a hook script calls an old name', W, 'orchestra bus send --type status --to <peer-id> <your message...>', 'orchestra send --type status --to <peer-id> <your message...>', T, '3.'],
  ['the startup notice no longer names the grammar', W, "echo '${GRAMMAR_NOTICE}'\n", '', T, '3.'],
  // #965 — the texts the host and the CLI generate at run time
  ['the hint no longer says when the old name stops working', 'src/shared/cli-aliases.ts', ' — the old name stops working on ${ALIAS_REMOVAL_DATE}`;', '`;', T, '1.'],
  ['the wake order tells to run the old `orchestra check`', BW, 'orchestra bus check --run ${r}`);', 'orchestra check --run ${r}`);', T2, '965.3'],
  ['the wake ack line tells to run the old `orchestra ack`', BW, 'orchestra bus ack <lot-id> (the id', 'orchestra ack <lot-id> (the id', T2, '965.3'],
  ['the check footer tells to run the old `orchestra ack`', BV, 'Ack it when you have acted on it: orchestra bus ack', 'Ack it when you have acted on it: orchestra ack', T2, '965.1'],
  ['the restart label names the old `orchestra restart`', RN, 'Redémarrage via `orchestra agent restart`', 'Redémarrage via `orchestra restart`', T2, '965.1'],
  ['the gate skips every run-time string source', GATE, 'if (RUNTIME_EXEMPT.some((re) => re.test(rel))) continue;', 'if (true) continue;', T2, '965.2'],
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
    if (f.startsWith('src/cli/') || f === D || f === HELP) build();
    const r = unit(test);
    fs.writeFileSync(p, files.get(p));
    // the clause that owns the claim must be the red one — not a crash of the harness
    const red = new RegExp(`^not ok \\d+ - ${clause === 'guard' ? 'the guard-script claims' : clause.replace('.', '\\.')}`, 'm').test(r.stdout);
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
