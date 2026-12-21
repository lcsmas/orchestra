#!/usr/bin/env node
// #902 / #905 (spec #890, ADR 0016) grep gate: nothing in the tree CALLS an old CLI verb name (the names `orchestra <noun> <verb>` replaced; they are unknown commands since #905) —
// no generated hook script, bundled skill text, startup notice or run-time string of src/, no script of scripts/, no page of docs/codebase-map or docs/guide, README.md, GLOSSARY.md, CLAUDE.md, .claude/skills. Exit 1 lists every hit as file:line.
//   node --experimental-strip-types --no-warnings scripts/check-no-old-verbs-in-generated.mjs [--root <dir>]
// Comment-only lines of a .ts source are not text a session reads. No exemption: the v1 reference was re-pinned by #905.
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
const FROZEN_V1_LINES = []; // #905: the v1 reference is re-pinned (its sha256 lives in the skill tests) — nothing is exempt any more

const { VERB_ROUTES, GRAMMAR_NOTICE } = await import(pathToFileURL(path.join(root, 'src/shared/cli-verb-routes.ts')).href);
const OLD = VERB_ROUTES;
const names = Object.keys(OLD).sort((a, b) => b.length - a.length);
const OLD_CALL = new RegExp(`(?<![\\w-])orchestra (${names.join('|')})(?![\\w-])`, 'g');
/** An argv ARRAY handed to the CLI (`cli(ctx, ws, ['send', …])`, `[CLI, 'check']`, `runCli(['ack'…])`): no `orchestra` word in front, so the text form misses it. */
const ARGV_CALL = new RegExp(`(?:\\b(?:cli|orch|cliAs|cliOut|runCli|runElectronCli|callCli|handCli|retried)\\w*\\s*\\(?[^\\n\\[;]{0,90}?\\[\\s*(?:[\\w.$]+,\\s*)?|\\[\\s*(?:CLI|cli|CLI_PATH|cliPath),\\s*|\\b(?:cli|orch|cliAs|cliOut|runCli)\\s*\\(\\s*)['"\`](${names.join('|')})['"\`]\\s*[,\\]]`, 'g');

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
    for (const m of line.matchAll(OLD_CALL)) hits.push(`${rel}:${i + 1}: \`orchestra ${m[1]}\` → ${OLD[m[1]].noun} ${OLD[m[1]].verb}`);
  });
}

// #965: the texts the host and the CLI generate AT RUN TIME (wake order, check output, refusals, usage lines, nudges) — every string literal of src/ (TypeScript AST: comments and regex literals are not text a session reads).
// Out: the route table itself, tests, the `*.matrix.ts` role-guard data, the renderer smoke entry; a deliberate mention of an old name carries `old-name-ok` in a comment on the SAME line (or the line above).
const RUNTIME_EXEMPT = [/(^|\/)cli-verb-routes\.ts$/, /\.test\.tsx?$/, /\.matrix\.ts$/, /\/__smoke__\//];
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
        if (!ok) for (const m of l.matchAll(OLD_CALL)) hits.push(`${rel}:${line + 1}: \`orchestra ${m[1]}\` → ${OLD[m[1]].noun} ${OLD[m[1]].verb} (a run-time text)`);
        line++;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

// #905: the scripts the repo ships and the codebase map. Text form (`orchestra send …`) AND argv-array form (`cli(ctx, ws, ['send', …])`); a deliberate mention carries `old-name-ok` on the SAME line or the line above.
// Out: this gate, `scripts/fixtures/` + every .json / .txt (VERBATIM captures of real transcripts and rig baselines — data, not calls).
const walkAny = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'fixtures') walkAny(p, out); } else if (/\.(mjs|js|cjs|sh|ts|py|md)$/.test(e.name)) out.push(p);
  }
  return out;
};
let treeScanned = 0;
const DOC_FILES = ['README.md', 'GLOSSARY.md', 'CLAUDE.md'].map((f) => path.join(root, f)).filter((f) => fs.existsSync(f)); // the user-facing docs that TEACH a command
for (const abs of [...walkAny(path.join(root, 'scripts')), ...walkAny(path.join(root, 'docs/codebase-map')), ...walkAny(path.join(root, 'docs/guide')), ...walkAny(path.join(root, '.claude/skills')), ...DOC_FILES].sort()) {
  const rel = path.relative(root, abs).split(path.sep).join('/');
  if (rel === 'scripts/check-no-old-verbs-in-generated.mjs') continue;
  treeScanned++;
  const lines = fs.readFileSync(abs, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (/old-name-ok/.test(line) || /old-name-ok/.test(lines[i - 1] ?? '')) return;
    for (const m of line.matchAll(OLD_CALL)) hits.push(`${rel}:${i + 1}: \`orchestra ${m[1]}\` → ${OLD[m[1]].noun} ${OLD[m[1]].verb} (a script / the codebase map)`);
    for (const m of line.matchAll(ARGV_CALL)) hits.push(`${rel}:${i + 1}: argv \`['${m[1]}', …]\` → ${OLD[m[1]].noun} ${OLD[m[1]].verb} (a script / the codebase map)`);
  });
}
// the same argv-array form in the product's own sources (a loop that runs the CLI: `deps.cli(['bus', 'ack', …])`)
let argvScanned = 0;
for (const abs of walk(path.join(root, 'src')).sort()) {
  const rel = path.relative(root, abs).split(path.sep).join('/');
  if (RUNTIME_EXEMPT.some((re) => re.test(rel))) continue;
  argvScanned++;
  const lines = fs.readFileSync(abs, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line) || /old-name-ok/.test(line) || /old-name-ok/.test(lines[i - 1] ?? '')) return;
    for (const m of line.matchAll(ARGV_CALL)) hits.push(`${rel}:${i + 1}: argv \`['${m[1]}', …]\` → ${OLD[m[1]].noun} ${OLD[m[1]].verb} (a CLI call)`);
  });
}

// the startup notice: the ONE wording lives in cli-verb-routes.ts and the script every session runs prints it.
const ws = fs.readFileSync(path.join(root, 'src/main/workspaces.ts'), 'utf8');
if (!/echo '\$\{GRAMMAR_NOTICE\}'/.test(ws)) hits.push('src/main/workspaces.ts: the SessionStart notice script does not print GRAMMAR_NOTICE');
if (!/orchestra <noun> <verb>/.test(GRAMMAR_NOTICE) || !/orchestra --help/.test(GRAMMAR_NOTICE)) hits.push('src/shared/cli-verb-routes.ts: GRAMMAR_NOTICE no longer names `orchestra <noun> <verb>` and `orchestra --help`');

if (hits.length) {
  console.error(`check-no-old-verbs-in-generated: ${hits.length} problem(s)\n${hits.map((h) => `  ${h}`).join('\n')}`);
  process.exit(1);
}
console.log(`check-no-old-verbs-in-generated: ok — ${scanned} generated-text sources + ${runtimeScanned} run-time string sources + ${argvScanned} src argv sources + ${treeScanned} scripts / docs / skills files, ${names.length} old verb names, none called`);
