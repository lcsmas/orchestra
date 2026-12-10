// #462 (B7) — the in-app host leaves the app role. Pure and electron-free (runs under `node --test` and from scripts/):
//  - which boot calls are HOST (move to the daemon) and which stay in the app (client),
//  - `removeHostCalls`: the codemod that takes the host calls out of the app entry,
//  - `twoWavesRecorded`: « two waves after #461 are recorded in its ledger » as a checkable fact (the launch gate).
// Anchors/rationale: docs/codebase-map/hostd.md § B7.

/** Boot calls of `src/main/index.ts` that STAY in the app (window, panels, voice, bloc nav, logging, the browser CLI bridge). */
export const CLIENT_BOOT_CALLS: readonly string[] = [
  'initPlatform', 'initBrowserPanels', 'initBrowserProfiles', 'initVoice', 'initLogger', 'initBrowserCliHost', 'registerBlocNavigationIpc',
];

/** Non-`start*` boot calls that are HOST (every `start*` not in CLIENT_BOOT_CALLS is host by default — a new one cannot slip into the window path). */
export const HOST_BOOT_CALLS: readonly string[] = [
  'initBus', 'registerBusPaneIpc', 'registerStaleRunSource', 'registerPauseUiIpc', 'registerMemoryBannerIpc', 'registerVagueMarksIpc',
  'registerAppUpdateIpc', 'registerClaudeCodeUpdateIpc', 'registerWatchersIpc', 'pushWatchersToRenderer',
];

export type BootClass = 'host' | 'client' | 'unknown';

export function classifyBootCall(name: string): BootClass {
  if (CLIENT_BOOT_CALLS.includes(name)) return 'client';
  if (HOST_BOOT_CALLS.includes(name) || /^start[A-Z]/.test(name)) return 'host';
  return 'unknown';
}

/** A `/` opens a regex literal when the previous significant char cannot end an operand. */
function regexMayStart(src: string, i: number): boolean {
  let k = i - 1;
  while (k >= 0 && /[ \t]/.test(src[k])) k--;
  if (k < 0 || src[k] === '\n') return true;
  if (/[(,=:\[!&|?{};+\-*%<>~^]/.test(src[k])) return true;
  const w = /([A-Za-z]+)$/.exec(src.slice(Math.max(0, k - 10), k + 1))?.[1];
  return w === 'return' || w === 'typeof' || w === 'case';
}

/** Source with comments and string/template contents blanked (offsets and newlines kept) so a name in prose is never a call. */
export function maskSource(src: string): string {
  const out = src.split('');
  let i = 0;
  const blank = (a: number, b: number) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? src.length : e; blank(i, end); i = end; }
    else if (c === '/' && n === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? src.length : e + 2; blank(i, end); i = end; }
    else if (c === '/' && regexMayStart(src, i)) {
      let j = i + 1, cls = false;
      while (j < src.length && src[j] !== '\n' && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
      blank(i + 1, j); i = j + 1;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      blank(i + 1, j); i = j + 1;
    } else i++;
  }
  return out.join('');
}

export interface BootCall { name: string; line: number; offset: number; cls: BootClass }

const CALL_RE = /(?<![.\w$])(?<!function\s+)((?:start|register|init|push)[A-Z]\w*)\s*\(/g;

/** Every start / register / init / push call of a source (definitions and prose excluded), classified. */
export function bootCallsIn(src: string): BootCall[] {
  const masked = maskSource(src);
  const out: BootCall[] = [];
  for (const m of masked.matchAll(CALL_RE)) {
    const offset = m.index!;
    out.push({ name: m[1], offset, line: masked.slice(0, offset).split('\n').length, cls: classifyBootCall(m[1]) });
  }
  return out;
}

export const hostCallsIn = (src: string): BootCall[] => bootCallsIn(src).filter((c) => c.cls === 'host');

function matchClose(m: string, open: number): number {
  let d = 0;
  for (let i = open; i < m.length; i++) {
    if ('([{'.includes(m[i])) d++;
    else if (')]}'.includes(m[i]) && --d === 0) return i;
  }
  return -1;
}

/** [start, end) of the statement holding the call at `offset`: back to the previous `; { }` at paren depth 0, forward through the call's `.chain()` and its `;`. */
function statementSpan(m: string, offset: number): [number, number] {
  let s = offset, d = 0;
  for (let i = offset - 1; i >= 0; i--) {
    const c = m[i];
    if (c === ')' || c === ']') d++;
    else if (c === '(' || c === '[') { if (d === 0) break; d--; }
    else if (d === 0 && (c === ';' || c === '{' || c === '}')) break;
    s = i;
  }
  while (s < offset && /\s/.test(m[s])) s++; // comments above the call are blanked in `m`: keep them
  let e = matchClose(m, m.indexOf('(', offset)) + 1;
  for (;;) {
    const rest = m.slice(e);
    const mm = /^\s*\??\.\s*\w+\s*\(/.exec(rest);
    if (!mm) break;
    e += matchClose(rest, mm[0].length - 1) + 1;
  }
  const semi = /^\s*;/.exec(m.slice(e));
  if (semi) e += semi[0].length;
  return [s, e];
}

export interface RemovalResult { source: string; removed: { name: string; line: number; binding?: string }[] }

/** Take every host boot call (statement + its guard / `.catch` chain) out of `src`, then drop the imports left unused. */
export function removeHostCalls(src: string): RemovalResult {
  const masked = maskSource(src);
  const calls = hostCallsIn(src);
  const spans: [number, number, string, number, string | undefined][] = [];
  for (const c of calls) {
    const [s, e] = statementSpan(masked, c.offset);
    // a call inside a span already removed (`start*` nested in a removed `if`) is covered by the outer span
    if (spans.some(([a, b]) => s >= a && e <= b)) continue;
    // `const v = startX()` — a later line may read `v`: keep the binding as an inert placeholder, named in the report
    const binding = /^\s*(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?$/.exec(masked.slice(s, c.offset))?.[1];
    spans.push([s, e, c.name, c.line, binding]);
  }
  spans.sort((a, b) => b[0] - a[0]);
  let out = src;
  for (const [s, e, name, , binding] of spans) {
    const note = `/* #462: ${name}() — the daemon hosts it */`;
    out = out.slice(0, s) + (binding ? `const ${binding} = undefined as never; ${note}` : note) + out.slice(e);
  }
  const names = new Set(spans.map((x) => x[2]));
  return { source: dropUnusedImports(out, names), removed: spans.map(([, , name, line, binding]) => ({ name, line, binding })).sort((a, b) => a.line - b.line) };
}

/** Remove from `import { … } from '…'` the specifiers in `candidates` that no code of the file still uses. */
function dropUnusedImports(src: string, candidates: Set<string>): string {
  return src.replace(/import\s*\{([^}]*)\}\s*from\s*(['"][^'"]+['"])\s*;?[ \t]*\n/g, (whole, list: string, from: string, off: number) => {
    const body = maskSource(src.slice(0, off)) + ' '.repeat(whole.length) + maskSource(src.slice(off + whole.length));
    const keep = list.split(',').map((x) => x.trim()).filter(Boolean).filter((spec) => {
      const local = spec.split(/\s+as\s+/).pop()!.trim();
      if (!candidates.has(local) && !candidates.has(spec)) return true;
      return new RegExp(`(?<![.\\w$])${local}(?![\\w$])`).test(body);
    });
    if (keep.length === 0) return '';
    return `import { ${keep.join(', ')} } from ${from};\n`;
  });
}

/** What the app role does instead of hosting: boot as a client BEFORE the window, show the one prompt line AFTER it (a notification needs the window). */
export const CLIENT_BOOT_IMPORT = "import { bootAppAsClient } from './app-client-boot';\nimport { createAppClientPorts } from './app-client-ports';\n";
export const CLIENT_BOOT_CALL = 'const hostBoot = await bootAppAsClient(createAppClientPorts());';
const CLIENT_BOOT_PROMPT = "if (hostBoot.kind === 'prompt') { log.warn(hostBoot.line); platform.notify({ wsId: '', kind: 'needsInput', title: 'Orchestra', body: hostBoot.line }); }";

/** Put the client boot in front of `await createMainWindow();` (once), the prompt after it, and the imports after the last import. */
export function insertClientBoot(src: string): string {
  if (src.includes(CLIENT_BOOT_CALL)) return src;
  const anchor = /^([ \t]*)await createMainWindow\(\);/m;
  if (!anchor.test(src)) throw new Error('insertClientBoot: `await createMainWindow();` not found — the app entry moved');
  let out = src.replace(anchor, (_m, ind: string) => `${ind}${CLIENT_BOOT_CALL}\n${ind}await createMainWindow();\n${ind}${CLIENT_BOOT_PROMPT}`);
  const lastImport = [...out.matchAll(/^import [^;]*;[ \t]*$/gm)].pop();
  if (!lastImport) throw new Error('insertClientBoot: no import block');
  const at = lastImport.index! + lastImport[0].length + 1;
  return out.slice(0, at) + CLIENT_BOOT_IMPORT + out.slice(at);
}

export interface WavesVerdict { ok: boolean; runs: string[]; reason: string }

/**
 * « Two waves after #461 are recorded in its ledger »: a ledger line `Daemon wave: run <uuid> · wall <…> · réveils <n>` per wave
 * (run id + wall time + réveils + bus-status before/after are #461's own acceptance fields). Two DISTINCT run ids are two waves.
 */
export function twoWavesRecorded(ledger: string): WavesVerdict {
  const runs: string[] = [];
  for (const line of ledger.split('\n')) {
    const m = /^\W*daemon wave\b[^\n]*?\brun[ =:]+([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/i.exec(line);
    if (m && !runs.includes(m[1].toLowerCase())) runs.push(m[1].toLowerCase());
  }
  return runs.length >= 2
    ? { ok: true, runs, reason: `${runs.length} daemon waves recorded` }
    : { ok: false, runs, reason: `${runs.length} daemon wave(s) recorded in the #461 ledger — need 2 distinct run ids (\`Daemon wave: run <uuid> …\`)` };
}
