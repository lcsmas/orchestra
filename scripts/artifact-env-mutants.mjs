// #700 — mutation proof of the Artifact env rules: each mutant changes ONE rule of applyArtifactEnv / the wiring and the unit tests must go RED.
// Mutant strings are verified live (exactly once); the file is restored byte-exact after each. Usage: node scripts/artifact-env-mutants.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = ['src/shared/artifact-env.test.ts', 'src/main/artifact-env-wiring.test.ts'];
const MUTANTS = [
  ['default: never set', 'src/shared/accounts.ts', "  env[ARTIFACT_ENV] = '1';\n}", "  void 0;\n}"],
  ['per-account off ignored', 'src/shared/accounts.ts', 'if (account?.artifact === false) return;', 'if (false) return;'],
  ['explicit value overridden', 'src/shared/accounts.ts', "if ((env[ARTIFACT_ENV] ?? '').trim() !== '') return;", 'if (false) return;'],
  ['blank value counts as set', 'src/shared/accounts.ts', "(env[ARTIFACT_ENV] ?? '').trim() !== ''", "(env[ARTIFACT_ENV] ?? '') !== ''"],
  ['the launch never applies it', 'src/main/agent-sdk.ts', '  applyArtifactEnv(env, workspaceAccount(ws)); // #700: after the account env, so an explicit value (ambient or account) wins\n', ''],
  ['unchecked box saves nothing', 'src/shared/accounts.ts', "(checked ? {} : { artifact: false })", "({})"],
  ['the checkbox ignores a stored false', 'src/shared/accounts.ts', "a.artifact !== false;", "true;"],
  ['store drops the per-account setting', 'src/main/store.ts', '...(artifact === false ? { artifact } : {}),', ''],
];

let survived = 0; let aborted = null;
const files = new Map(); const restoreAll = () => { for (const [f, b] of files) fs.writeFileSync(f, b); };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restoreAll(); process.exit(130); });
const run = () => spawnSync(process.execPath, ['--test', '--experimental-strip-types', ...TESTS], { cwd: root, encoding: 'utf8' });
try {
  for (const [, f] of MUTANTS) { const p = path.join(root, f); if (!files.has(p)) files.set(p, fs.readFileSync(p)); }
  const base = run();
  if (base.status !== 0) throw new Error('ABORT: the unmutated tests are not green');
  console.log(`baseline green (${/# pass (\d+)/.exec(base.stdout)?.[1]} pass)`);
  for (const [name, f, find, repl] of MUTANTS) {
    const p = path.join(root, f); const src = files.get(p).toString('utf8');
    const n = src.split(find).length - 1;
    if (n !== 1) throw new Error(`ABORT: mutant "${name}": target occurs ${n}× (want 1)`);
    fs.writeFileSync(p, src.replace(find, () => repl));
    const r = run(); restoreAll();
    const killed = r.status !== 0; if (!killed) survived++;
    console.log(`  ${killed ? 'KILLED  ' : 'SURVIVED'} ${name}`);
  }
} catch (e) { aborted = e.message; } finally { restoreAll(); }
if (aborted) { console.log(aborted); process.exit(2); }
console.log(`\n${MUTANTS.length - survived}/${MUTANTS.length} killed; ${survived} survived`);
process.exit(survived === 0 ? 0 : 1);
