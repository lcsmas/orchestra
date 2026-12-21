// #903 (CLI 9/10, spec #890) — the composed CLI rig (scripts/e2e-cli-grammar.mjs, #904) under BOTH host roles + every must-FAIL mutant.
// Usage: node scripts/e2e-cli-surface-roles.mjs [--roles app,hostd] [--mutants self-approval,argv-secret,journal,old-name-message|none]
// Verdict: every role PASSes clean (its `HOST-ROLE rig=cli-grammar … verdict=PASS` line AND exit 0 — a VOID is no PASS) and every mutant, under every role, makes the rig FAIL with ITS clause red.
// Exit 0 only then; 1 = a role red / a mutant survived; 2 = usage; 3 = VOID (a role could not start). Needs `pnpm run build:cli` first (the rig drives dist-electron/cli.js).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRoleLine, parseHostRole } from './lib/host-role.mjs';
import { MUTANTS, applyMutant, copyTree, buildTreeCli } from './cli-surface/mutants.mjs';

export const RIG = 'cli-grammar';
const REPO = process.env.CLI_SURFACE_ROOT ? path.resolve(process.env.CLI_SURFACE_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i < 0 ? d : process.argv[i + 1]; };

/** One rig run under `role` over `tree` (default: the repo): { code, role line, red clauses }. */
export function runRig(role, { root = REPO, tree, cli } = {}) {
  const env = { ...process.env, HOST_ROLE: role };
  if (tree) env.CLI_GRAMMAR_TREE = tree; else delete env.CLI_GRAMMAR_TREE;
  if (cli) env.CLI_GRAMMAR_CLI = cli; else delete env.CLI_GRAMMAR_CLI;
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', 'scripts/e2e-cli-grammar.mjs'], { cwd: root, env, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 << 20 });
  const lines = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n');
  return {
    code: r.status ?? 1,
    roleLine: lines.map(parseRoleLine).find((l) => l && l.rig === RIG && l.role === role) ?? null,
    red: lines.map((l) => /^CLAUSE (\S+) FAIL/.exec(l)?.[1]).filter(Boolean),
  };
}
const isVoid = (r) => r.code === 3 || r.roleLine?.verdict === 'VOID';
/** Judge a clean run: PASS line AND exit 0. */
export const cleanVerdict = (r) => (isVoid(r) ? 'VOID' : r.code === 0 && r.roleLine?.verdict === 'PASS' && r.red.length === 0 ? 'PASS' : 'FAIL');
/** Judge a mutant run: KILLED only when the rig RAN to its own FAIL verdict (its role line says FAIL: a crash prints none) AND names the mutant's own clause red — others may follow (the journal clause also reddens every clause that reads a journal delta). */
export const mutantVerdict = (m, r) => (isVoid(r) ? 'VOID' : r.code !== 0 && r.roleLine?.verdict === 'FAIL' && r.red.includes(m.clause) ? 'KILLED' : 'SURVIVED');

function main() {
  let roles; let picked;
  try {
    roles = arg('--roles', 'app,hostd').split(',').map((r) => parseHostRole(r));
    const mArg = arg('--mutants', MUTANTS.map((m) => m.id).join(','));
    picked = mArg === 'none' ? [] : mArg.split(',').map((id) => MUTANTS.find((m) => m.id === id) ?? (() => { throw new Error(`unknown mutant ${id}`); })());
  } catch (e) { console.error(`usage: ${e.message}`); process.exit(2); }
  let bad = 0; let voided = 0;
  for (const role of roles) {
    const v = cleanVerdict(runRig(role, { root: REPO }));
    console.log(`[clean] role=${role} ${v}`);
    if (v === 'VOID') voided++; else if (v !== 'PASS') bad++;
  }
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'cli-surface-'));
  try {
    for (const m of picked) for (const role of roles) {
      let v;
      try {
        const tree = copyTree(REPO, fs.mkdtempSync(path.join(tmp, 'm-')));
        applyMutant(tree, m);
        const cli = m.cli ? buildTreeCli(tree) : undefined;
        v = mutantVerdict(m, runRig(role, { root: REPO, tree, cli }));
      } catch (e) { console.error(`[mutant ${m.id}] ${e.message}`); v = 'REFUSED'; }
      console.log(`[mutant ${m.id}] role=${role} ${v}`);
      if (v === 'VOID') voided++; else if (v !== 'KILLED') bad++;
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log(bad ? `cli-surface-roles: RED (${bad})` : voided ? `cli-surface-roles: VOID (${voided})` : 'cli-surface-roles: CLEAN');
  process.exit(bad ? 1 : voided ? 3 : 0);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main();
