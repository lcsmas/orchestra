#!/usr/bin/env node
// The glossary and the code agree (ADR 0020). Source: src/shared/glossary.ts. Exit 1 when:
//   1. GLOSSARY.md is not what the source renders;
//   2. a term's `code` anchor names a file or a declaration that is gone;
//   3. an identifier or a file name of src/ (tests out) contains a `banned` word and is not in scripts/glossary-debt.json,
//      or an entry of that list no longer exists in src/ (the list only shrinks).
//   4. a text of src/ (string, template, JSX) shows an `offScreen` word: the app says the term's `french`.
//   node scripts/check-glossary.mjs            check
//   node scripts/check-glossary.mjs --write    rewrite GLOSSARY.md and drop paid debt (never adds debt)
//   node scripts/check-glossary.mjs --root <dir>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const HEADER = `<!-- GENERATED from src/shared/glossary.ts by \`node scripts/check-glossary.mjs --write\`. Do not edit. -->
# Orchestra — glossary

One word per concept, the same in the code, the CLI and the docs (ADR 0020). The French line is
what the human says, and the word the app shows when it speaks French; never an identifier. This file is a glossary, never a spec.

## Language
`;

const wrap = (text, width = 90) => {
  const out = [];
  let line = '';
  for (const w of text.split(' ')) {
    if (line && line.length + 1 + w.length > width) { out.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  return [...out, line].join('\n');
};

export function render(terms) {
  let out = HEADER;
  let section = '';
  for (const t of terms) {
    if (t.section !== section) { section = t.section; out += `\n### ${section}\n`; }
    out += `\n**${t.name}**:\n${wrap(t.definition)}\n`;
    if (t.avoid) out += `${wrap(`_Avoid_: ${t.avoid}`)}\n`;
    if (t.french) out += `_French_: ${t.french}\n`;
    if (t.code) out += `_Code_: \`${t.code}\`\n`;
  }
  return out;
}

/** `beginResumeCore` / `slack-fil-lie` / `MAX_LOT` → its lower-case words. */
export const wordsOf = (name) => name.normalize('NFD').replace(/\p{M}/gu, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export function bannedIn(name, terms) {
  const hay = ` ${wordsOf(name).join(' ')} `;
  for (const t of terms) for (const b of t.banned ?? []) if (hay.includes(` ${b} `)) return { word: b, term: t.name };
  return null;
}

/** The wrong French words of a text, as [word, term]. */
export function offScreenIn(text, terms) {
  const hits = [];
  for (const t of terms) for (const w of t.offScreen ?? []) if (new RegExp(`(?<![\\p{L}])${w}(?![\\p{L}])`, 'iu').test(text)) hits.push([w, t]);
  return hits;
}
const isText = (n) => ts.isStringLiteralLike(n) || ts.isJsxText(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n);

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const parse = (file, text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** True when `file` declares `name` at its top level. */
function declares(file, name) {
  return parse(file, fs.readFileSync(file, 'utf8')).statements.some((s) => s.name?.text === name || s.declarationList?.declarations.some((d) => d.name.text === name));
}

export function check(root, terms, debt) {
  const problems = [];
  const names = new Map();
  for (const t of terms) { if (names.has(t.name)) problems.push(`src/shared/glossary.ts: « ${t.name} » is defined twice`); names.set(t.name, t); }
  for (const t of terms) {
    if (!t.code) continue;
    const [file, symbol] = t.code.split('#');
    const abs = path.join(root, file);
    if (!symbol || !fs.existsSync(abs) || !declares(abs, symbol)) problems.push(`src/shared/glossary.ts: « ${t.name} » points at ${t.code}, which does not exist — point it at the declaration that carries the term now`);
  }
  const found = new Map(); // banned name → first place
  const seen = (name, where) => { if (!found.has(name) && bannedIn(name, terms)) found.set(name, where); };
  for (const abs of walk(path.join(root, 'src')).sort()) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (!/\.tsx?$/.test(rel) || /\.test\.tsx?$/.test(rel) || rel === 'src/shared/glossary.ts') continue;
    seen(path.basename(rel), rel);
    const sf = parse(rel, fs.readFileSync(abs, 'utf8'));
    const lineOf = (n) => `${rel}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
    const visit = (n) => {
      if (ts.isIdentifier(n)) seen(n.text, lineOf(n));
      else if (isText(n)) for (const [w, t] of offScreenIn(n.text.replace(/\s+/g, ' ').replace(/’/g, "'"), terms)) problems.push(`${lineOf(n)}: a text says « ${w} » — the app says « ${t.french ?? t.name} »`);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const known = new Set(debt);
  for (const [name, where] of found) if (!known.has(name)) { const b = bannedIn(name, terms); problems.push(`${where}: \`${name}\` uses « ${b.word} » — the glossary's word is « ${b.term} »`); }
  const paid = debt.filter((n) => !found.has(n));
  if (paid.length) problems.push(`scripts/glossary-debt.json: ${paid.length} name(s) no longer in src/ (${paid.slice(0, 5).join(', ')}) — run node scripts/check-glossary.mjs --write`);
  return { problems, found, paid };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = process.argv.indexOf('--root');
  const root = at > 0 ? path.resolve(process.argv[at + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const md = path.join(root, 'GLOSSARY.md');
  const debtFile = path.join(root, 'scripts/glossary-debt.json');
  // transpiled here, not imported: a plain `node` with no type stripping must run this
  const js = ts.transpileModule(fs.readFileSync(path.join(root, 'src/shared/glossary.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const { GLOSSARY } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  let debt = JSON.parse(fs.readFileSync(debtFile, 'utf8'));
  if (process.argv.includes('--write')) {
    fs.writeFileSync(md, render(GLOSSARY));
    const { paid } = check(root, GLOSSARY, debt);
    debt = debt.filter((n) => !paid.includes(n));
    fs.writeFileSync(debtFile, `${JSON.stringify(debt, null, 1)}\n`);
  }
  const { problems } = check(root, GLOSSARY, debt);
  if (!fs.existsSync(md) || fs.readFileSync(md, 'utf8') !== render(GLOSSARY)) problems.push('GLOSSARY.md: not what src/shared/glossary.ts renders — edit the source, then node scripts/check-glossary.mjs --write');
  if (problems.length) { console.error(`check-glossary: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join('\n')}`); process.exit(1); }
  console.log(`check-glossary: ok — ${GLOSSARY.length} terms, ${GLOSSARY.filter((t) => t.code).length} anchored in the code, ${debt.length} old names left to rename`);
}
