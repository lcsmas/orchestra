#!/usr/bin/env node
// #459 gate: only the lock holder's boot migrates the bus. Lists the non-test callers of `openBus` / `migrate` (and of `initBus`,
// the boot that calls `openBus`) in src/ — anything outside ALLOWED is DIRTY. The CLI opens through `openBusNoMigrate`.
//   node scripts/check-bus-single-migrator.mjs [--root <repo>] [--list]  → CLEAN (RC 0) | DIRTY (RC 1)
//   node scripts/check-bus-single-migrator.mjs --self-test               → positive + negative control
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** file → the symbols it may mention in code. bus.ts defines both + `initBus` (the boot) calls openBus; host-services.ts is the lock holder's boot calling `initBus`. */
export const ALLOWED = {
  'src/main/bus.ts': ['openBus', 'migrate', 'initBus'],
  'src/main/host-services.ts': ['initBus'], // #455 — the ONE host-services list, run by the role decideHostRole returns as host
};
const PATTERNS = [
  ['openBus', /\bopenBus\b/],
  ['migrate', /\bmigrate\s*\(/],
  ['initBus', /\binitBus\b/],
];

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'renderer') out.push(...walk(p)); // the renderer has no bus; its `migrate` is the account-migrate button
    }
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Code part of a line: a full-line comment is skipped, a trailing `// …` is cut. */
function codeOf(line) {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return '';
  return line.replace(/(^|\s)\/\/.*$/, '$1');
}

export function scan(root) {
  const hits = [];
  for (const file of walk(path.join(root, 'src'))) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const code = codeOf(line);
      if (!code) return;
      for (const [symbol, re] of PATTERNS) {
        if (re.test(code)) hits.push({ file: rel, line: i + 1, symbol, text: line.trim() });
      }
    });
  }
  return hits;
}

export function verdict(root) {
  const hits = scan(root);
  const outside = hits.filter((h) => !(ALLOWED[h.file] ?? []).includes(h.symbol));
  const problems = [];
  if (outside.length) problems.push(`${outside.length} non-test caller(s) of openBus/migrate/initBus outside the lock holder's boot: ${outside.map((h) => `${h.file}:${h.line}`).join(', ')}`);
  // positive control: the scan must see the boot's own calls, else the patterns are blind
  if (!hits.some((h) => h.file === 'src/main/bus.ts' && h.symbol === 'openBus')) problems.push('positive control: no `openBus` found in src/main/bus.ts');
  if (!hits.some((h) => h.file === 'src/main/host-services.ts' && h.symbol === 'initBus')) problems.push('positive control: no `initBus` boot call found in src/main/host-services.ts');
  return { hits, outside, problems, clean: problems.length === 0 };
}

export function selfTest(root) {
  const real = verdict(root);
  if (!real.clean) return { ok: false, why: `real tree is not CLEAN: ${real.problems.join('; ')}` };
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'bus-migrator-gate-'));
  try {
    fs.cpSync(path.join(root, 'src'), path.join(tmp, 'src'), { recursive: true });
    for (const probe of ['const db = bus.openBus(file);', 'migrate(db);', 'initBus();']) {
      fs.writeFileSync(path.join(tmp, 'src/cli/injected.ts'), `\n${probe}\n`);
      const bad = verdict(tmp);
      if (bad.clean || !bad.outside.some((h) => h.file === 'src/cli/injected.ts')) return { ok: false, why: `negative control: an injected \`${probe}\` was NOT flagged` };
    }
    return { ok: true, why: `real tree CLEAN (${real.hits.length} lock-holder references); injected openBus / migrate / initBus caller → DIRTY` };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const ri = args.indexOf('--root');
  const root = path.resolve(ri >= 0 ? args[ri + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  if (args.includes('--self-test')) {
    const r = selfTest(root);
    console.log(r.ok ? `SELF-TEST OK — ${r.why}` : `SELF-TEST FAILED — ${r.why}`);
    process.exit(r.ok ? 0 : 1);
  }
  const v = verdict(root);
  if (args.includes('--list') || !v.clean) for (const h of v.hits) console.log(`${h.file}:${h.line}: [${h.symbol}] ${h.text}`);
  console.log(v.clean ? `CLEAN — ${v.hits.length} references, all in the lock holder's boot` : `DIRTY — ${v.problems.join('; ')}`);
  process.exit(v.clean ? 0 : 1);
}
