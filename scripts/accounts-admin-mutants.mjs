// #762 — mutation proof of the accounts/repos CLI rules: each mutant breaks ONE rule and the unit tests or the end-to-end rig (scripts/e2e-accounts-admin.mjs) must go RED.
// Stage 1 = unit tests (seconds); a survivor goes to stage 2 = the rig over a REBUILT cli.js (the rig drives the bundle, so a source mutant needs a rebuild — a stale binary would "survive").
// Mutant strings are verified live (exactly once); every file is restored byte-exact after each, and the CLI bundle is rebuilt clean at the end.
// Usage: node scripts/accounts-admin-mutants.mjs [--only 1,5]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = ['src/shared/accounts-admin.test.ts', 'src/cli/accounts-cmd.test.ts', 'src/main/account-env-file.test.ts'];
const A = 'src/shared/accounts-admin.ts';
const MUTANTS = [
  // --- secrets never an argument
  ['secret flags (--value, --api-key…) not refused', A, 'if (SECRET_FLAGS.includes(bare)) {', 'if (false) {'],
  ['secret-shaped tokens not recognised', A, 'return SECRET_SHAPE_RE.test(token.trim());', 'return false;'],
  ['the CLI sends a secret-bearing argv to the socket', 'src/cli/accounts-cmd.ts', "if (secret) return { ok: false, output, refusal: secret };", ''],
  ['the host route accepts a secret-shaped field', 'src/main/accounts-admin.ts', 'if (argvSecret) return reject(argvSecret);', ''],
  // --- never a value in store.json
  ['env set stores the argument instead of ${VAR}', A, '[name]: templateFor(fromEnv) }', '[name]: fromEnv }'],
  ['env set --from-env takes anything, not a variable name', A, "if (!isEnvName(fromEnv)) return adminRefusal('invalid-name'", "if (false) return adminRefusal('invalid-name'"],
  ['env show prints a literal env value', A, 'template: onlyVar ? tmpl.trim() : null,', 'template: tmpl.trim(),'],
  ['the store drops the env-file path', 'src/main/store.ts', '...(envFile ? { envFile } : {}),', ''],
  ['an Accounts-dialog save drops the CLI-set env file', 'src/renderer/components/AccountsSettings.tsx', '...(r.envFile ? { envFile: r.envFile } : {}),', ''],
  // --- the env file must be owner-only
  ['env file: group/other bits ignored', A, 'if ((st.mode & 0o077) !== 0)', 'if (false)'],
  ['env file: group bits only checked (0604 passes)', A, 'if ((st.mode & 0o077) !== 0)', 'if ((st.mode & 0o070) !== 0)'],
  ['env file: foreign owner accepted', A, 'if (myUid !== undefined && st.uid !== myUid)', 'if (false)'],
  ['env-file stores a path without reading/validating it', 'src/main/accounts-admin.ts', 'if (!read.ok) return reject(adminRefusal(read.reason, read.message));', ''],
  // --- the launch
  ['launch ignores the env file', 'src/main/account-env-file.ts', 'file ? { ...ambient, ...file.vars } : ambient', 'ambient'],
  ['launch: an unreadable env file falls back to the ambient env (not fail-closed)', 'src/main/account-env-file.ts', 'return accountAgentEnv(account && { ...account, env: undefined }, home, {}, apiKey, baseUrl);', 'return accountAgentEnv(account, home, ambient, apiKey, baseUrl);'],
  ['buildSdkEnv bypasses the env-file launch env', 'src/main/agent-sdk.ts', 'accountLaunchEnv(account, os.homedir(), process.env, apiKey, baseUrl', 'accountLaunchEnv(undefined, os.homedir(), process.env, apiKey, baseUrl'],
  // --- check
  ['check: an unresolved template is not reported', A, 'const missing = refs.filter((v) => !((fileVars?.[v] ?? ambient[v]) ?? \'\').length);', 'const missing: string[] = [];'],
  ['check: an unreadable env file is not fail-closed', A, 'const failClosed = !!i.envFileProblem;', 'const failClosed = false;'],
  ['check: no credential is reported ok', A, "if (credential === 'none') problems.push(", "if (false) problems.push("],
  // --- refusals / conflicts
  ['remove: allowed while a workspace uses the account', A, 'if (usage.pinnedWorkspaces > 0) {\n    return adminRefusal(\'in-use\', `account "${a.label}" is still', 'if (false) {\n    return adminRefusal(\'in-use\', `account "${a.label}" is still'],
  ['remove: allowed while a repo uses the account', A, 'if (usage.repos > 0) {\n    return adminRefusal(\'in-use\', `account "${a.label}" is the default', 'if (false) {\n    return adminRefusal(\'in-use\', `account "${a.label}" is the default'],
  ['remove: keystore entries kept', 'src/main/accounts-admin.ts', "await pruneAccountApiKeys(saved.map((a) => a.id)).catch(() => {});", ''],
  ['add: duplicate label accepted', A, "if (lc) return adminRefusal('duplicate-label', `account ${lc.id} already has the label \"${label}\"`);\n  const dc", "const dc"],
  ['set: several scratch defaults', A, 'return change.scratchDefault === true ? withoutScratch(a) : a;', 'return a;'],
  ['ref: an ambiguous label is guessed', A, "if (byLabel.length > 1) return adminRefusal('ambiguous-account'", "if (byLabel.length > 1 && false) return adminRefusal('ambiguous-account'"],
  ['exit code of an env-file mode refusal is wrong', A, "'env-file-mode': 3,", "'env-file-mode': 2,"],
  // --- live / UI
  ['login: asked with no app window attached', 'src/main/accounts-admin.ts', "if (!platform.hasAttachedUi()) return reject(adminRefusal('no-ui', 'no app window is attached — open Orchestra, then run this again'));", ''],
  ['the dialog no longer shares the CLI save path', 'src/main/api-handlers.ts', 'return commitAccounts(store.accounts, accounts);', 'return store.setAccounts(accounts);'],
];

if (process.argv.includes('--list')) { for (const [n, f] of MUTANTS) console.log(`${f}\t${n}`); process.exit(0); }
const only = process.argv.includes('--only') ? new Set(process.argv[process.argv.indexOf('--only') + 1].split(',').map(Number)) : null;
let survived = 0; let aborted = null;
const files = new Map(); const restoreAll = () => { for (const [f, b] of files) fs.writeFileSync(f, b); };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restoreAll(); process.exit(130); });
const unit = () => spawnSync(process.execPath, ['--test', '--experimental-strip-types', ...TESTS], { cwd: root, encoding: 'utf8' });
const build = () => spawnSync('pnpm', ['run', 'build:cli'], { cwd: root, encoding: 'utf8' });
const rig = () => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', 'scripts/e2e-accounts-admin.mjs'], { cwd: root, encoding: 'utf8', timeout: 240_000 });
try {
  for (const [, f] of MUTANTS) { const p = path.join(root, f); if (!files.has(p)) files.set(p, fs.readFileSync(p)); }
  const b0 = build(); if (b0.status !== 0) throw new Error('ABORT: build:cli failed on the unmutated tree');
  const base = unit();
  if (base.status !== 0) throw new Error('ABORT: the unmutated unit tests are not green');
  const baseRig = rig();
  if (baseRig.status !== 0) throw new Error(`ABORT: the unmutated rig is not green: ${baseRig.stdout.slice(-300)}`);
  console.log(`baseline green (${/# pass (\d+)/.exec(base.stdout)?.[1]} unit pass, rig ok)`);
  for (const [i, [name, f, find, repl]] of MUTANTS.entries()) {
    if (only && !only.has(i + 1)) continue;
    const p = path.join(root, f); const src = files.get(p).toString('utf8');
    const n = src.split(find).length - 1;
    if (n !== 1) throw new Error(`ABORT: mutant ${i + 1} "${name}": target occurs ${n}× in ${f} (want 1)`);
    fs.writeFileSync(p, src.replace(find, () => repl));
    let by = 'unit';
    let killed = unit().status !== 0;
    if (!killed) {
      by = 'rig';
      if (build().status !== 0) killed = true; // a mutant that does not even bundle is not a survivor of the rig, but say so
      else killed = rig().status !== 0;
      if (killed) by = 'rig';
    }
    restoreAll();
    if (!killed) survived++;
    console.log(`  ${killed ? 'KILLED  ' : 'SURVIVED'} ${String(i + 1).padStart(2)} ${name}${killed ? ` (${by})` : ''}`);
  }
} catch (e) { aborted = e.message; } finally { restoreAll(); const b = build(); if (b.status !== 0) console.log('WARNING: final clean rebuild of cli.js failed'); }
if (aborted) { console.log(aborted); process.exit(2); }
console.log(`\n${MUTANTS.length - survived}/${MUTANTS.length} killed; ${survived} survived`);
process.exit(survived === 0 ? 0 : 1);
