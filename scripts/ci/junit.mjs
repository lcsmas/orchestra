// #929 — JUnit XML for the CI's own reports: the fanout loop reads test results from a JUnit artifact of the head's run, never from console lines (src/shared/junit.ts reads what this writes).
// `renderJUnit(cases)` — one <testcase> per test: `file` = the test file (repo-relative), `classname` = the file, `name` = the test; `status` pass | fail | skip. Pure.
import fs from 'node:fs';
import path from 'node:path';

const esc = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderJUnit(cases, suiteName = 'ci') {
  const by = new Map();
  for (const c of cases) { const k = c.file ?? ''; if (!by.has(k)) by.set(k, []); by.get(k).push(c); }
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', `<testsuites name="${esc(suiteName)}" tests="${cases.length}" failures="${cases.filter((c) => c.status === 'fail').length}" skipped="${cases.filter((c) => c.status === 'skip').length}">`];
  for (const [file, cs] of by) {
    out.push(`  <testsuite name="${esc(file || suiteName)}"${file ? ` file="${esc(file)}"` : ''} tests="${cs.length}" failures="${cs.filter((c) => c.status === 'fail').length}" skipped="${cs.filter((c) => c.status === 'skip').length}">`);
    for (const c of cs) {
      const head = `    <testcase name="${esc(c.name)}" classname="${esc(file || suiteName)}"${file ? ` file="${esc(file)}"` : ''}${c.time !== undefined ? ` time="${(Number(c.time) / 1000).toFixed(3)}"` : ''}`;
      out.push(c.status === 'fail' ? `${head}><failure message="${esc(String(c.message ?? 'failed').split('\n')[0].slice(0, 300))}"/></testcase>` : c.status === 'skip' ? `${head}><skipped/></testcase>` : `${head}/>`);
    }
    out.push('  </testsuite>');
  }
  out.push('</testsuites>', '');
  return out.join('\n');
}

/** The script file a rig's command runs (`pnpm run test:x` → the last `scripts/…` path of package.json's `test:x` that exists), else the command itself — the rig's testcase `file`. */
export function rigScriptOf(root, command) {
  const m = /^pnpm run (\S+)/.exec(command ?? '');
  try {
    const script = m ? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts?.[m[1]] : command;
    const toks = String(script ?? '').split(/\s+/).filter((tok) => /^(?:\.\/)?scripts\/[\w./-]+$/.test(tok) && fs.existsSync(path.join(root, tok)));
    if (toks.length) return toks[toks.length - 1].replace(/^\.\//, ''); // the last one: `--import ./scripts/x.mjs` comes before the script itself
  } catch { /* fall through */ }
  return command ?? 'unknown-rig';
}
