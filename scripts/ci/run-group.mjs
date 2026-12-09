#!/usr/bin/env node
// #568 (D5) — run ONE group of rigs on this runner (in sequence; #820: the `parallel` ones `rigConcurrency` at a time): `node --experimental-strip-types scripts/ci/run-group.mjs <n> [--ids=a,b]` (#595: only those selected by path).
// Each rig goes through run-job.mjs (retry on a dead compositor, per-rig timeout, counts, no-silent-green judge); a failing rig does NOT stop the group.
// The job summary gets ONE per-rig table (pass/fail, counts, duration); the step fails at the end if any rig was red. The per-rig result files land in CI_RESULT_DIR.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assignGroups, mutantParts, readRigFile } from '../../src/shared/ci-rigs.ts';
import { currentSelection, pathSelectionOn } from './selection.mjs';
import { makeRigCopy } from './rig-copy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const file = readRigFile(root);
// #623: `run-group.mjs mutants --part=i/N` runs part i of the N mutant parts (mutants.yml: push to master + nightly) — every mutant rig, no path selection.
const partArg = process.argv.find((a) => a.startsWith('--part='));
const MUT = process.argv[2] === 'mutants';
const [partI, partN] = partArg ? partArg.slice(7).split('/').map(Number) : [0, 0];
const n = MUT ? partI : Number(process.argv[2]);
const inGroup = MUT ? mutantParts(file, partN)[partI - 1] : assignGroups(file)[n - 1];
// #595: under `CI_PATH_SELECTION=1` (a pull_request run) only the rigs the changed files select run; `--plan` just prints the verdict and sets the step output `run` so the job can skip its
// install + bundles when nothing of this group is selected. `--ids=a,b` runs a subset of the group (an id outside it is an error, never a silent drop).
const idsArg = process.argv.find((a) => a.startsWith('--ids='));
const wanted = idsArg ? idsArg.slice(6).split(',').filter(Boolean) : null;
if (wanted && inGroup) { const stray = wanted.filter((id) => !inGroup.includes(id)); if (stray.length) { console.error(`::error::--ids names ${stray.join(', ')}, which is not in group ${n}`); process.exit(2); } }
const sel = !MUT && (pathSelectionOn() || process.env.CI_FULL_REASON) ? currentSelection(root, file) : null;
const chosen = sel ? new Set(sel.ran.map((r) => r.id)) : null;
const ids = inGroup && (wanted || chosen) ? inGroup.filter((id) => (!wanted || wanted.includes(id)) && (!chosen || chosen.has(id))) : inGroup;
const out = (k, v) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); };
if (sel && inGroup && inGroup.length > 0 && (ids ?? []).length === 0) {
  const msg = `group ${n}: no rig selected by path (${sel.mode === 'paths' ? `${sel.skipped.length} rigs skipped by path across the run` : sel.fullReason}) — nothing to run, the job is green`;
  console.log(msg); out('run', 'false');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Rig group ${n}: ⏭ ${msg}\n`);
  process.exit(0);
}
out('run', 'true');
if (process.argv.includes('--plan')) { console.log(`group ${n}: ${ids?.length ?? 0} rig(s) selected${sel ? ` (${sel.mode === 'all' ? sel.fullReason : 'by path'})` : ''}`); process.exit(0); }
if (!Number.isInteger(n) || !ids || ids.length === 0) { console.error(`::error::group ${process.argv[2]} is empty or does not exist — a job that runs no rig is red`); process.exit(2); }
const resultDir = process.env.CI_RESULT_DIR || path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'ci-result');
fs.mkdirSync(resultDir, { recursive: true });
const slug = (id) => `rig_${id.replace(/[^\w.-]+/g, '_')}`;
const rows = [];
const t0 = Date.now();
// #820: rigs flagged `parallel` (scratch-copy rigs: own mkdtemp, nothing written in the repo) run `rigConcurrency` at a time; every other rig runs ALONE, before them, as before.
// A rig's output is buffered and printed whole under its own ::group:: (no interleaving); each rig still goes through run-job.mjs (same retry / timeout / judge).
const byId = new Map(file.rigs.map((r) => [r.id, r]));
const C = Math.max(1, Math.min(8, Number(process.env.CI_RIG_CONCURRENCY) || file.rigConcurrency || 1));
const NC = Math.max(1, Math.min(C, Number(process.env.CI_NETNS_CONCURRENCY) || file.netnsConcurrency || C));
const par = (id) => C > 1 && byId.get(id)?.parallel === true;
const alone = ids.filter((id) => !par(id)); const pooled = ids.filter((id) => par(id) && !byId.get(id).netns); const desktop = ids.filter((id) => par(id) && byId.get(id).netns);
let started = 0;
const runOne = (id) => new Promise((resolve) => {
  const k = ++started; const chunks = [];
  // a pooled rig runs in its OWN copy of the checkout (rig-copy.mjs): it may edit + restore sources or `build:cli` without touching what a sibling reads
  let copy = null;
  if (par(id)) { try { copy = makeRigCopy(root); } catch (e) { chunks.push(Buffer.from(`::warning::${id}: no private copy (${e.message}), running in the shared tree\n`)); } }
  const at = copy ?? root;
  const jobArgs = ['--experimental-strip-types', '--no-warnings', path.join(at, 'scripts/ci/run-job.mjs'), 'rig', id];
  const env = { ...process.env, CI_GROUP: '1', CI_DISCOVERY: '1' };
  let cmd = process.execPath, argv = jobArgs;
  // `netns`: the rig (Electron / sway / fixed ports) gets a NETWORK NAMESPACE with its own loopback (nothing it listens on is seen by a sibling) and a private XDG_RUNTIME_DIR (its compositor / bus sockets);
  // still the runner user: `unshare --net` as root, `lo` up, then setpriv back to uid/gid (Electron refuses to run as root without --no-sandbox).
  if (copy && byId.get(id)?.netns === true) {
    const xdg = path.join(copy, '.xdg'); fs.mkdirSync(xdg, { mode: 0o700 }); env.XDG_RUNTIME_DIR = xdg;
    // sudoers refuses `-E` on the runner: the environment is handed over as `env K=V…` (valid names only), and `setpriv` is given the uid / gid as $0 / $1, `shift` leaves the command in "$@".
    const kv = Object.entries(env).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).map(([k, v]) => `${k}=${v}`);
    cmd = 'sudo'; argv = ['env', '-i', ...kv, 'unshare', '--net', '--', 'sh', '-c', 'ip link set lo up && U=$0 && G=$1 && shift && exec setpriv --reuid "$U" --regid "$G" --init-groups -- "$@"', String(process.getuid()), String(process.getgid()), process.execPath, ...jobArgs];
  }
  const child = spawn(cmd, argv, { cwd: at, stdio: ['ignore', 'pipe', 'pipe'], env });
  child.stdout.on('data', (b) => chunks.push(b)); child.stderr.on('data', (b) => chunks.push(b));
  child.on('close', (status) => {
    if (copy) fs.rmSync(copy, { recursive: true, force: true });
    process.stdout.write(`::group::[${k}/${ids.length}] ${id}\n${Buffer.concat(chunks).toString('utf8')}\n::endgroup::\n`);
    const f = path.join(resultDir, `${slug(id)}.json`);
    let res = null;
    try { res = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* the runner died before writing: red below */ }
    rows.push({ id, ok: !!res?.ok && status === 0, res });
    if (res) console.log(`[group ${n}] ${res.ok ? 'ok ' : 'RED'} ${id} — ${res.why} (run=${res.counts.run} pass=${res.counts.pass} fail=${res.counts.fail} skipped=${res.counts.skipped}, ${res.wallSec}s)`);
    else console.log(`[group ${n}] RED ${id} — no result file (the rig runner itself failed)`);
    resolve();
  });
});
// CPU of the whole group (/proc/stat, every 15 s): the figure that says whether `rigConcurrency` fits the runner.
const cpu = []; let prev = null;
const sample = () => { try { const v = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number); const idle = v[3] + v[4], tot = v.reduce((a, b) => a + b, 0); if (prev) cpu.push(100 * (1 - (idle - prev.idle) / Math.max(1, tot - prev.tot))); prev = { idle, tot }; } catch { /* not Linux */ } };
sample(); const sampler = setInterval(sample, 15_000);
for (const id of alone) await runOne(id);
const drain = async (list, width) => { const queue = [...list]; await Promise.all(Array.from({ length: Math.min(width, queue.length) }, async () => { while (queue.length) await runOne(queue.shift()); })); };
await drain(pooled, C);
await drain(desktop, NC); // Electron / compositor rigs: fewer at once (NC), after the light pool
clearInterval(sampler);
const cpuLine = cpu.length ? `cpu ${Math.round(cpu.reduce((a, b) => a + b, 0) / cpu.length)}% mean, ${Math.round([...cpu].sort((a, b) => a - b)[Math.floor(cpu.length * 0.9)])}% p90 over ${cpu.length} samples; ${alone.length} rig(s) alone + ${pooled.length} pooled at ${C} + ${desktop.length} desktop at ${NC}` : '';
if (cpuLine) console.log(`[group ${n}] ${cpuLine}`);
const bad = rows.filter((r) => !r.ok);
// #758: a rig killed at its cap with every finished arm green and no mutant surviving reads ⏱ TIMEOUT, not ❌ red (the step is still red: arms did not run).
const isTimeout = (r) => !r.ok && r.res?.timedOut === true && r.res?.timeoutClean === true;
const timeouts = bad.filter(isTimeout);
const md = [`### ${MUT ? `Mutant part ${n}/${partN}` : `Rig group ${n}`}: ${bad.length ? `${bad.length - timeouts.length ? `❌ ${bad.length - timeouts.length} of ${rows.length} red` : ''}${bad.length - timeouts.length && timeouts.length ? ', ' : ''}${timeouts.length ? `⏱ ${timeouts.length} TIMED OUT (no failure, no surviving mutant)` : ''}` : `✅ ${rows.length} rigs green`} (${Math.round((Date.now() - t0) / 60000)} min)`, '', '| | rig | run | passed | failed | skipped | wall |', '|---|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.ok ? '✅' : isTimeout(r) ? '⏱' : '❌'} | \`${r.id}\` | ${r.res?.counts.run ?? '—'} | ${r.res?.counts.pass ?? '—'} | ${r.res?.counts.fail ?? '—'} | ${r.res?.counts.skipped ?? '—'} | ${r.res ? `${r.res.wallSec}s${r.res.attempts > 1 ? ` (${r.res.attempts} attempts)` : ''}${r.res.armRetries > 0 ? ` (${r.res.armRetries} arm re-runs)` : ''}` : '—'} |${r.ok ? '' : ` ${r.res?.why ?? 'no result'}`}`), ''].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
console.log(md);
if (cpuLine && process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${cpuLine}\n`);
process.exitCode = bad.length ? 1 : 0;
