#!/usr/bin/env node
// #902 (spec #890, ADR 0016) grep gate: no generated hook script, bundled skill text or startup notice CALLS an old CLI verb name (CLI_ALIASES) —
// new sessions must never learn the old names, so the host counter can reach zero. Exit 1 lists every hit as file:line.
//   node --experimental-strip-types --no-warnings scripts/check-no-old-verbs-in-generated.mjs [--root <dir>]
// Comment-only lines of a .ts source are not text a session reads. The ONE exemption is the frozen v1 reference whose sha256 the skill test pins (ledger #471 D8).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootArg = process.argv.indexOf('--root');
const root = rootArg > 0 ? path.resolve(process.argv[rootArg + 1]) : path.resolve(here, '..');

/** The sources whose text reaches a session: hooks + skills + startup notices (workspaces.ts installs all three), the skill modules, their references, the loop's role texts. */
export const GENERATED_TEXT_SOURCES = [
  'src/main/workspaces.ts',
  'src/shared/bloc-html-instruction.ts',
  'src/shared/bus-switches.ts',
  'src/shared/browser-skill.ts',
  'src/shared/fanout-implementer-skill.ts',
  'src/shared/fanout-reviewer-skill.ts',
  'src/shared/fanout-run-skill.ts',
  'src/shared/loop-member-skills.ts',
  'src/shared/verified-fanout-skill.ts',
  'src/shared/verified-fanout-files.ts',
  'src/shared/fanout-loop-roles.ts',
  'src/shared/fanout-implementer-brief.ts',
  'src/shared/fanout-loop-live-fleet.ts',
  'src/shared/peer-messages.ts',
];
/** Frozen v1 text (sha256-pinned, ledger #471 D8): a line of verified-fanout-files.ts naming one of these paths is not scanned. */
const FROZEN_V1_LINES = ['path: "references/working-with-agents.md"'];

const { CLI_ALIASES, GRAMMAR_NOTICE } = await import(pathToFileURL(path.join(root, 'src/shared/cli-aliases.ts')).href);
const names = Object.keys(CLI_ALIASES).sort((a, b) => b.length - a.length);
const OLD_CALL = new RegExp(`(?<![\\w-])orchestra (${names.join('|')})(?![\\w-])`, 'g');

const refsDir = path.join(root, 'src/shared/verified-fanout-refs');
const files = [...GENERATED_TEXT_SOURCES, ...(fs.existsSync(refsDir) ? fs.readdirSync(refsDir).filter((n) => n.endsWith('.md')).sort().map((n) => `src/shared/verified-fanout-refs/${n}`) : [])];

const hits = [];
let scanned = 0;
for (const rel of files) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) { hits.push(`${rel}: listed in GENERATED_TEXT_SOURCES but missing`); continue; }
  scanned++;
  const isTs = rel.endsWith('.ts');
  fs.readFileSync(abs, 'utf8').split('\n').forEach((line, i) => {
    if (isTs && /^\s*(\/\/|\*|\/\*)/.test(line)) return;
    if (FROZEN_V1_LINES.some((f) => line.includes(f))) return;
    for (const m of line.matchAll(OLD_CALL)) hits.push(`${rel}:${i + 1}: \`orchestra ${m[1]}\` → ${CLI_ALIASES[m[1]].noun} ${CLI_ALIASES[m[1]].verb}`);
  });
}

// #965: the texts the host and the CLI generate AT RUN TIME (wake order, check output, refusals, usage lines, nudges) — every string literal of src/ (TypeScript AST: comments and regex literals are not text a session reads).
// Out: the alias table itself, tests, the `*.matrix.ts` role-guard data, the renderer smoke entry; a deliberate mention of an old name carries `old-name-ok` in a comment on the SAME line (or the line above).
const RUNTIME_EXEMPT = [/(^|\/)cli-aliases\.ts$/, /\.test\.tsx?$/, /\.matrix\.ts$/, /\/__smoke__\//];
const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, out); } else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
};
const { default: ts } = await import('typescript');
let runtimeScanned = 0;
for (const abs of walk(path.join(root, 'src')).sort()) {
  const rel = path.relative(root, abs).split(path.sep).join('/');
  if (RUNTIME_EXEMPT.some((re) => re.test(rel))) continue;
  runtimeScanned++;
  const text = fs.readFileSync(abs, 'utf8');
  const lines = text.split('\n');
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (n) => {
    const isText = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n);
    if (isText) {
      const start = n.getStart(sf);
      // a template literal's text is scanned PER LINE so the hit carries the real line
      const body = text.slice(start, n.getEnd());
      let line = sf.getLineAndCharacterOfPosition(start).line;
      for (const l of body.split('\n')) {
        const ok = /old-name-ok/.test(lines[line] ?? '') || /old-name-ok/.test(lines[line - 1] ?? '') || FROZEN_V1_LINES.some((f) => (lines[line] ?? '').includes(f));
        if (!ok) for (const m of l.matchAll(OLD_CALL)) hits.push(`${rel}:${line + 1}: \`orchestra ${m[1]}\` → ${CLI_ALIASES[m[1]].noun} ${CLI_ALIASES[m[1]].verb} (a run-time text)`);
        line++;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

// the startup notice: the ONE wording lives in cli-aliases.ts and the script every session runs prints it.
const ws = fs.readFileSync(path.join(root, 'src/main/workspaces.ts'), 'utf8');
if (!/echo '\$\{GRAMMAR_NOTICE\}'/.test(ws)) hits.push('src/main/workspaces.ts: the SessionStart notice script does not print GRAMMAR_NOTICE');
if (!/orchestra <noun> <verb>/.test(GRAMMAR_NOTICE) || !/orchestra --help/.test(GRAMMAR_NOTICE)) hits.push('src/shared/cli-aliases.ts: GRAMMAR_NOTICE no longer names `orchestra <noun> <verb>` and `orchestra --help`');

if (hits.length) {
  console.error(`check-no-old-verbs-in-generated: ${hits.length} problem(s)\n${hits.map((h) => `  ${h}`).join('\n')}`);
  process.exit(1);
}
console.log(`check-no-old-verbs-in-generated: ok — ${scanned} generated-text sources + ${runtimeScanned} run-time string sources, ${names.length} old verb names, none called`);
