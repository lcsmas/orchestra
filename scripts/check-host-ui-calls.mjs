#!/usr/bin/env node
// #458 gate: every call in src/main that touches the OS display — `platform.*` UI members and `dialog.*` / `shell.*` — is CLASSIFIED.
//   broadcast  platform.broadcast / broadcastPtyData / canBroadcast / isFocused — a push to attached clients (a no-op with none)
//   notify     platform.notify — a toast; queued for the client by #842
//   open       platform.openExternal / openPath / showItemInFolder / openAccountLoginUrl — host code goes ONLY through `openOnClient`
//              (src/main/host-clients.ts): run locally in the app, pushed to the client or refused with « open Orchestra » on the daemon
//   frontend   dialog.* / shell.* / clipboard.* in a file that belongs to the desktop FRONTEND (the window's own surfaces) — never host code
// A call in a file not listed for its class is DIRTY: add it to the table in the same change (so every exception is reviewable).
//   node scripts/check-host-ui-calls.mjs [--root <repo>] [--list]   → CLEAN (RC 0) | DIRTY (RC 1)
//   node scripts/check-host-ui-calls.mjs --self-test                → positive + negative control
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BROADCAST = /\bplatform\.(broadcast|broadcastPtyData|canBroadcast|isFocused)\b/;
const NOTIFY = /\bplatform\.notify\b/;
const OPEN = /\bplatform\.(openExternal|openPath|showItemInFolder|openAccountLoginUrl|closeAccountLogin)\b/;
const FRONTEND_UI = /(^|[^\w.])(dialog|shell|clipboard)\.(showOpenDialog|showSaveDialog|showMessageBox|showErrorBox|openExternal|openPath|showItemInFolder|writeText|readText)\b/;

/** open-class calls may appear ONLY here: the one funnel + the platform seam itself + index.ts (#457's attached-app role: the `host:open` consumer and the client terminals run on the CLIENT's own display). */
export const OPEN_ALLOWED = ['src/main/index.ts', 'src/main/host-clients.ts', 'src/main/platform/index.ts', 'src/main/platform/electron.ts', 'src/main/api-handlers.ts'];
/** closeAccountLogin is a client-window close (no-op on the daemon): api-handlers is its only host caller. */
/** dialog.* / shell.* / clipboard.*: window-owned surfaces of the desktop frontend. */
export const FRONTEND_ALLOWED = ['src/main/index.ts', 'src/main/browser-panel.ts', 'src/main/login-browser.ts', 'src/main/platform/electron.ts'];

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}
function codeOf(line) {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return '';
  return line.replace(/(^|\s)\/\/.*$/, '$1');
}

export function scan(root) {
  const hits = [];
  for (const file of walk(path.join(root, 'src', 'main'))) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const code = codeOf(line);
      if (!code) return;
      const at = { file: rel, line: i + 1, text: line.trim() };
      if (BROADCAST.test(code)) hits.push({ ...at, cls: 'broadcast', ok: true });
      if (NOTIFY.test(code)) hits.push({ ...at, cls: 'notify', ok: true });
      if (OPEN.test(code)) {
        const m = OPEN.exec(code)[1];
        const allowed = m === 'closeAccountLogin' ? OPEN_ALLOWED.includes(rel) : OPEN_ALLOWED.filter((f) => f !== 'src/main/api-handlers.ts').includes(rel);
        hits.push({ ...at, cls: 'open', ok: allowed });
      }
      if (FRONTEND_UI.test(code)) hits.push({ ...at, cls: 'frontend', ok: FRONTEND_ALLOWED.includes(rel) });
    });
  }
  return hits;
}

function report(root, list) {
  const hits = scan(root);
  const bad = hits.filter((h) => !h.ok);
  if (list) for (const h of hits) console.log(`${h.ok ? 'ok ' : 'BAD'} ${h.cls.padEnd(9)} ${h.file}:${h.line}  ${h.text}`);
  for (const h of bad) console.error(`DIRTY ${h.cls}: ${h.file}:${h.line}  ${h.text}\n  → route it through openOnClient (src/main/host-clients.ts) or list the file in scripts/check-host-ui-calls.mjs`);
  console.log(`${bad.length ? 'DIRTY' : 'CLEAN'} — ${hits.length} classified UI call(s), ${bad.length} unclassified`);
  return bad.length ? 1 : 0;
}

function selfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-ui-gate-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src', 'main'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/main/host-clients.ts'), 'platform.openExternal(url);\nplatform.broadcast("x");\n');
    fs.writeFileSync(path.join(tmp, 'src/main/index.ts'), 'await dialog.showOpenDialog(win, {});\n');
    const clean = scan(tmp);
    if (clean.some((h) => !h.ok) || clean.length !== 3) { console.error('self-test: positive control failed', clean); return 1; }
    fs.writeFileSync(path.join(tmp, 'src/main/self-tune.ts'), 'await platform.openPath(p);\n');
    fs.writeFileSync(path.join(tmp, 'src/main/host.ts'), 'await dialog.showMessageBox({});\n');
    const bad = scan(tmp).filter((h) => !h.ok).map((h) => h.file).sort();
    if (bad.join() !== 'src/main/host.ts,src/main/self-tune.ts') { console.error('self-test: negative control failed', bad); return 1; }
    console.log('self-test OK — a direct platform.open* / dialog.* in host code is DIRTY, the funnel and the frontend files are CLEAN');
    return 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  if (a.includes('--self-test')) process.exit(selfTest());
  const i = a.indexOf('--root');
  const root = i >= 0 ? path.resolve(a[i + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  process.exit(report(root, a.includes('--list')));
}
