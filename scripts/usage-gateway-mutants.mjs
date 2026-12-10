// #766 — mutation proof of the gateway usage rules: each mutant breaks ONE rule and the unit tests (src/shared/usage-gateway.test.ts + the wiring guards) must go RED.
// Mutant strings are verified live (exactly once); every file is restored byte-exact after each. Usage: node scripts/usage-gateway-mutants.mjs [--only 1,5] [--list]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = ['src/shared/usage-gateway.test.ts', 'src/shared/dario-pool.test.ts', 'src/main/usage-gateway-wiring.test.ts'];
const D = 'src/shared/dario-pool.ts';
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
  // --- part 2: the Dario pool bars (display-only)
  ['P2 the best seat is the HOTTEST serviceable one', D, 'heat(a) - heat(b) || a.alias', 'heat(b) - heat(a) || a.alias'],
  ['P2 every seat counts as serviceable', D, 'const ok = seats.filter((s) => s.serviceable);', 'const ok = seats;'],
  ['P2 the status-derived verdict ignores `unknown`', D, "(status === 'allowed' || status === 'unknown')", "(status === 'allowed')"],
  ['P2 an explicit `serviceable` is ignored', D, "status !== 'rejected' && (explicit ??", "status !== 'rejected' && (null ??"],
  ['P2 an explicit `serviceable` revives a seat at its limit', D, "const serviceable = status !== 'rejected' && (", 'const serviceable = ('],
  ["P2 the gateway's own best pick is ignored", D, 'ok.find((s) => s.alias === body.bestAccount) ??', ''],
  ['P2 seats at the limit are not counted', D, 'overLimit: seats.filter((s) => s.rejected).length,', 'overLimit: 0,'],
  ['P2 a no-5h seat reads as 0% five-hour', D, 'best.has5h && best.util5h !== null ? win(best.util5h) : null', 'win(best.util5h ?? 0)'],
  ['P2 « served by paid fallback » ignores the paid route', D, '(ok.length === 0 && paidReady) ||', 'false ||'],
  ['P2 « paid » shown while a seat serves (standby route)', D, '(ok.length === 0 && paidReady)', '(paidReady)'],
  ['P2 a billed call (x-dario-routing: paid) is not flagged', D, "|| (routing ?? '').trim().toLowerCase() === 'paid'", ''],
  ['P2 the paid state does not lead the text', D, "if (p.paid) return `served by paid fallback — billed · ${seats}${limit}`;", ''],
  ['P2 the pool is fetched for a direct (non-gateway) account too', 'src/main/account-usage.ts', 'reading.gateway ? await fetchDarioPool(', 'true ? await fetchDarioPool(reading.gateway!, '],
  ['P2 the pool read is never attached', 'src/main/account-usage.ts', 'return pool ? { ...status, pool } : status;', 'return status;'],
  ['P2 the strip ignores the pool', 'src/renderer/components/UsageBars.tsx', 'else if (perAccountStatus?.pool?.best) {', 'else if (false) {'],
  ['P2 the panel row drops the pool bars', 'src/renderer/components/UsageBars.tsx', "row.state.kind === 'gateway' && row.state.pool?.best", 'false'],
  ['P3 the panel row drops the per-seat / per-user breakdown', 'src/renderer/components/UsageBars.tsx', "row.state.pool?.seatList ? (", "false ? ("],
  ['P3 the seat list is not sorted coolest first', D, '.sort((a, b) => a.sevenDay - b.sevenDay ||', '.sort((a, b) => b.sevenDay - a.sevenDay ||'],
  ['P3 two addresses of one person are not merged', D, "const user = typeof raw.user === 'string' && raw.user ? raw.user : addr;", 'const user = addr;'],
  ['P3 the /analytics fallback is not fetched', 'src/main/account-usage.ts', 'users: readDarioUsers(await fetchDarioJson(', 'users: null && (await fetchDarioJson('],
  ['P4 the ledger per-person read is dropped', 'src/main/account-usage.ts', 'if (people) return {', 'if (false) return {'],
  ['P4 the ledger range is not bounded to the last days', D, 'if (day < from || !isObj(logins)) continue;', 'if (!isObj(logins)) continue;'],
  ['P4 the metered bucket is not counted', D, "for (const bucket of ['covered', 'metered']) {", "for (const bucket of ['covered']) {"],
  ['P4 an empty range reads as « nobody » instead of falling back', D, 'if (byUser.size === 0) return null;', ''],
  ['P5 the bar is not cut by family (each model alone)', D, 'sums.set(modelFamily(m.model), (sums.get(modelFamily(m.model)) ?? 0) + m.cost);', 'sums.set(modelFamily(m.model), m.cost);'],
  ['P5 zero-cost families get a segment', D, 'MODEL_FAMILIES.filter((f) => (sums.get(f) ?? 0) > 0)', 'MODEL_FAMILIES.filter((f) => sums.has(f))'],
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
