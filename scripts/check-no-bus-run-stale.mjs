#!/usr/bin/env node
// #460 grep gate — the ADR 0008 fallback is gone: no `bus-run-stale` marker, no `refuseIfStaleRun`, no env fallback in the CLI. Scans src/ + scripts/ (tests that assert the ABSENCE name the
// strings, so a file that opts in carries the line `// gate: asserts-absence` and is skipped). Exit 1 + the offending lines otherwise.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FORBIDDEN = [/bus-run-stale/, /refuseIfStaleRun/, /staleRunMarkerBody/, /staleRunRefusalMessage/, /staleMarkerBlocksSend/, /staleMarkerPaths/, /writeStaleRunMarkerFile/];
export function scan(root = ROOT) {
  const hits = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist-electron') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mjs|js)$/.test(e.name)) {
        const text = fs.readFileSync(p, 'utf8');
        if (/\.test\.(ts|mjs)$/.test(e.name) && text.includes('// gate: asserts-absence')) continue;
        text.split('\n').forEach((l, i) => { if (FORBIDDEN.some((re) => re.test(l))) hits.push(`${path.relative(root, p)}:${i + 1}: ${l.trim().slice(0, 140)}`); });
      }
    }
  };
  for (const sub of ['src', 'scripts']) if (fs.existsSync(path.join(root, sub))) walk(path.join(root, sub));
  return hits.filter((h) => !h.startsWith('scripts/check-no-bus-run-stale.mjs'));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const hits = scan();
  if (hits.length) { console.error(`the ADR 0008 fallback is back (#460):\n${hits.join('\n')}`); process.exit(1); }
  console.log('ok: no bus-run-stale / env-fallback guard left in src/ or scripts/');
}
