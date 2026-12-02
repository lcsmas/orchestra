// #766 — mutation proof of the gateway usage rules: each mutant breaks ONE rule and the unit tests (src/shared/usage-gateway.test.ts + the wiring guards) must go RED.
// Mutant strings are verified live (exactly once); every file is restored byte-exact after each. Usage: node scripts/usage-gateway-mutants.mjs [--only 1,5] [--list]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = ['src/shared/usage-gateway.test.ts', 'src/main/usage-gateway-wiring.test.ts'];
const G = 'src/shared/usage-gateway.ts';
const MUTANTS = [
  // --- rule 1: an HTTP 2xx never gates
  ['R1 a served reading is gated on its unified headers', G, 'if (status.served) return {', 'if (false) return {'],
  ['R1 a 2xx is not recognised as served', G, 'const served = httpStatus >= 200 && httpStatus < 300;', 'const served = false;'],
  ['R1 a 429 counts as served', G, 'const served = httpStatus >= 200 && httpStatus < 300;', 'const served = httpStatus < 500;'],
  ['R1 the queue/resume/Pause reading bypasses gatingWindows', 'src/main/usage-reading.ts', 'data: gatingWindows(status) }', 'data: status.data }'],
  ['R1 the banner reads the raw account data', 'src/renderer/components/PromptQueueBanner.tsx', 'gatingWindows(accountUsage[accountId])', 'accountUsage[accountId]?.data ?? null'],
  // --- rule 2: a gateway shows no upstream bars
  ['R2 a served gateway call keeps the upstream bars', G, 'return { data: null, served: true, gateway, refusal: null };', 'return { data: parseUsageHeaders(get), served: true, gateway, refusal: null };'],
  ['R2 every base URL is treated as direct', G, 'return new URL(t).hostname.toLowerCase() !== DIRECT_HOST;', 'return false;'],
  ['R2 the probe drops the base URL', 'src/main/account-usage.ts', 'res.headers.get(name), baseUrl, fetchedAt)', 'res.headers.get(name), undefined, fetchedAt)'],
  ['R2 the badge ignores the gateway', 'src/renderer/components/AccountBadge.tsx', 'if (usage.gateway) {', 'if (false) {'],
  ['R2 the panel row ignores the gateway', 'src/renderer/components/UsageBars.tsx', '} else if (u.gateway) {', '} else if (false) {'],
  ['R2 the Resources card ignores the gateway', 'src/renderer/components/ResourcesView.tsx', 'gateway: u?.gateway ? gatewayText(u) : null,', 'gateway: null,'],
  // --- rule 3: only a real refusal gates
  ['R3 a gateway 429 no longer gates', G, 'if (status.refusal) {', 'if (false) {'],
  ['R3 a gateway 429 gates at 0%', G, 'utilization: 100, resetsAt: at ?', 'utilization: 0, resetsAt: at ?'],
  ['R3 a gateway 5xx counts as a refusal', G, 'if (httpStatus !== 429) return null;', ''],
  ['R3 a direct 429 stops carrying its windows', G, 'return data ? { data, served, gateway: null, refusal: null } : null;', 'return null;'],
];

if (process.argv.includes('--list')) { for (const [n, f] of MUTANTS) console.log(`${f}\t${n}`); process.exit(0); }
const only = process.argv.includes('--only') ? new Set(process.argv[process.argv.indexOf('--only') + 1].split(',').map(Number)) : null;
let survived = 0; let aborted = null;
const files = new Map(); const restoreAll = () => { for (const [f, b] of files) fs.writeFileSync(f, b); };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restoreAll(); process.exit(130); });
const unit = () => spawnSync(process.execPath, ['--test', '--experimental-strip-types', ...TESTS], { cwd: root, encoding: 'utf8' });
try {
  for (const [, f] of MUTANTS) { const p = path.join(root, f); if (!files.has(p)) files.set(p, fs.readFileSync(p)); }
  const base = unit();
  if (base.status !== 0) throw new Error('ABORT: the unmutated unit tests are not green');
  console.log(`baseline green (${/# pass (\d+)/.exec(base.stdout)?.[1]} pass)`);
  for (const [i, [name, f, find, repl]] of MUTANTS.entries()) {
    if (only && !only.has(i + 1)) continue;
    const p = path.join(root, f); const src = files.get(p).toString('utf8');
    const n = src.split(find).length - 1;
    if (n !== 1) throw new Error(`ABORT: mutant ${i + 1} "${name}": target occurs ${n}× in ${f} (want 1)`);
    fs.writeFileSync(p, src.replace(find, () => repl));
    const killed = unit().status !== 0;
    restoreAll();
    if (!killed) survived++;
    console.log(`  ${killed ? 'KILLED  ' : 'SURVIVED'} ${String(i + 1).padStart(2)} ${name}`);
  }
} catch (e) { aborted = e.message; } finally { restoreAll(); }
if (aborted) { console.log(aborted); process.exit(2); }
console.log(`\n${MUTANTS.length - survived}/${MUTANTS.length} killed; ${survived} survived`);
process.exit(survived === 0 ? 0 : 1);
