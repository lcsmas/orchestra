#!/usr/bin/env node
// #976 gate: a workspace sans agent running a Boucle is named `boucle-<object>`, never `ops-<object>` (an OPS is an agent). No shipped text
// (src, scripts, docs/codebase-map, CLAUDE.md) may advise `ops-` for a `--no-agent` spawn. A line with `#976` is a refusal arm and is exempt.
//   node scripts/check-boucle-naming.mjs [--root <repo>]   → CLEAN (RC 0) | DIRTY (RC 1)
//   node scripts/check-boucle-naming.mjs --self-test       → positive + negative control
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKIP_DIR = new Set(['node_modules', '.git', 'evidence', 'research', 'dist', 'dist-electron', 'out']);
const SELF = new Set(['scripts/check-boucle-naming.mjs', 'src/shared/fanout-loop-naming-gate.test.ts']);
const TEXT = /\.(ts|tsx|mjs|js|sh|md|json)$/;
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (SKIP_DIR.has(e.name) ? [] : walk(path.join(d, e.name))) : TEXT.test(e.name) ? [path.join(d, e.name)] : [])) : []);

// `--name ops-…` (shell / skill text) or `'--name', 'ops-…'` / `` `ops-${…}` `` (argv array), on a `--no-agent` line (or, when that line has no `--name`, the 2 after it).
const OPS_NAME = /--name["'`,\s=]+["'`]?ops-/;
const OPS_OBJECT = /ops-<object>/;

export function scan(rel, text) {
  const bad = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line.includes('#976')) return;
    if (OPS_OBJECT.test(line) && !/never|refus/i.test(line)) bad.push(`${rel}:${i + 1}: advises ops-<object>`);
    if (line.includes('--no-agent') && OPS_NAME.test(line.includes('--name') ? line : lines.slice(i, i + 3).join('\n'))) bad.push(`${rel}:${i + 1}: a --no-agent spawn named ops-`);
  });
  return bad;
}

export function check(root) {
  const files = [path.join(root, 'CLAUDE.md'), ...['src', 'scripts', 'docs/codebase-map'].flatMap((d) => walk(path.join(root, d)))].filter((f) => fs.existsSync(f));
  return files.flatMap((f) => {
    const rel = path.relative(root, f).split(path.sep).join('/');
    return SELF.has(rel) ? [] : scan(rel, fs.readFileSync(f, 'utf8'));
  });
}

export function selfTest() {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'boucle-naming-gate-'));
  const put = (rel, body) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.writeFileSync(path.join(tmp, rel), body); };
  put('src/a.ts', 'const ok = "orchestra workspace spawn --no-agent --name boucle-<object> --run-command x";\n');
  put('docs/codebase-map/a.md', 'a --no-agent spawn is boucle-<object>, never ops-<object> (refused)\n');
  put('scripts/a.mjs', "orch(['workspace', 'spawn', '--no-agent', '--name', 'ops-x']); // #976 refusal arm\n");
  const clean = check(tmp);
  put('src/b.ts', 'orchestra workspace spawn --no-agent --name ops-<object> --run-command x\n');
  const shell = check(tmp);
  put('src/b.ts', 'x\n');
  put('scripts/c.mjs', "orch(['workspace', 'spawn', '--detached', '--no-agent', '--name', `ops-${tag}`, '--run-command', cmd]);\n");
  const argv = check(tmp);
  put('scripts/c.mjs', 'x\n');
  put('docs/codebase-map/b.md', '```sh\norchestra workspace spawn --no-agent \\\n  --name ops-slack-812 --run-command x\n```\n');
  const multi = check(tmp);
  put('docs/codebase-map/b.md', 'name it ops-<object>\n');
  const advice = check(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
  const ok = clean.length === 0 && shell.length > 0 && argv.length > 0 && multi.length > 0 && advice.length > 0;
  return { ok, clean: clean.length, shell: shell.length, argv: argv.length, multi: multi.length, advice: advice.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--self-test')) {
    const r = selfTest();
    console.log(`self-test ${r.ok ? 'OK' : 'FAIL'}: clean=${r.clean} shell=${r.shell} argv=${r.argv} multi=${r.multi} advice=${r.advice}`);
    process.exit(r.ok ? 0 : 1);
  }
  const ri = process.argv.indexOf('--root');
  const root = ri > -1 ? path.resolve(process.argv[ri + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bad = check(root);
  console.log(bad.length ? `DIRTY\n${bad.join('\n')}` : 'CLEAN');
  process.exit(bad.length ? 1 : 0);
}
