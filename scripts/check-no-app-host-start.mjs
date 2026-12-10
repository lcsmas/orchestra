#!/usr/bin/env node
// #462 (B7) gate: the APP ROLE (src/main/index.ts + src/main/app-role/**) makes no host `start*` call — the fleet host runs in the daemon.
// A host call (src/shared/in-app-host-removal.ts: every `start*` not in CLIENT_BOOT_CALLS + HOST_BOOT_CALLS) left in those files is DIRTY, unless its
// line carries `hostd-role-only` (the daemon's own boot, once it shares the entry file). An unclassified start/register/init/push call is DIRTY too.
//   node scripts/check-no-app-host-start.mjs [--root <repo>] [--list]   → CLEAN (RC 0) | DIRTY (RC 1)
//   node scripts/check-no-app-host-start.mjs --self-test                → positive + negative control
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootCallsIn, removeHostCalls } from '../src/shared/in-app-host-removal.ts';

export const MARKER = 'hostd-role-only';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function appRoleFiles(root) {
  const out = [];
  const entry = path.join(root, 'src/main/index.ts');
  if (fs.existsSync(entry)) out.push(entry);
  const dir = path.join(root, 'src/main/app-role');
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.tsx?$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p); } };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

export function scan(root) {
  const found = [];
  for (const f of appRoleFiles(root)) {
    const src = fs.readFileSync(f, 'utf8');
    const lines = src.split('\n');
    for (const c of bootCallsIn(src)) {
      if (c.cls === 'client') continue;
      if (lines[c.line - 1].includes(MARKER)) continue;
      found.push({ file: path.relative(root, f), line: c.line, name: c.name, cls: c.cls });
    }
  }
  return found;
}

function selfTest() {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'b7-gate-'));
  const mk = (body) => { fs.mkdirSync(path.join(tmp, 'src/main'), { recursive: true }); fs.writeFileSync(path.join(tmp, 'src/main/index.ts'), body); };
  mk('initPlatform(x);\nawait startBusWake();\n');
  const neg = scan(tmp);
  mk(removeHostCalls('initPlatform(x);\nawait startBusWake();\n').source);
  const pos = scan(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
  if (neg.length !== 1 || pos.length !== 0) { console.error(`self-test FAILED: dirty control found ${neg.length} (want 1), clean control found ${pos.length} (want 0)`); process.exit(2); }
  console.log('self-test ok: the gate flags a host start* and passes the codemod output');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  if (a.includes('--self-test')) selfTest();
  else {
    const ri = a.indexOf('--root');
    const root = ri >= 0 ? path.resolve(a[ri + 1]) : REPO;
    const found = scan(root);
    if (a.includes('--list') || found.length) for (const f of found) console.log(`${f.file}:${f.line} ${f.name} (${f.cls})`);
    console.log(found.length ? `DIRTY (${found.length} host call(s) reachable from the app role)` : 'CLEAN');
    process.exit(found.length ? 1 : 0);
  }
}
