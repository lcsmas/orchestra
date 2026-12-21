// #903 — the must-FAIL mutants of the closed CLI surface (spec #890). Each NEUTERS one exported function by NAME (TypeScript AST, no anchor text to go stale) in a COPY of the source tree
// (the driver never touches the working tree); the clause it guards in scripts/e2e-cli-grammar.mjs must turn red, alone. Names: refuseSelfApproval (#897), refuseArgvSecret (#899), renamedVerbMessage (#905), appendCallJournal (#904).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

/** `clause` = the rig clause that must read red; `cli` = the guard runs in the CLI bundle, so the driver builds one from the mutant tree (CLI_GRAMMAR_CLI); `body` = what the function becomes (the guard removed). */
export const MUTANTS = [
  { id: 'self-approval', clause: 'self_approval', file: 'src/main/cli-self-approval.ts', fn: 'refuseSelfApproval', body: 'return null;' },
  { id: 'argv-secret', clause: 'argv_secret', file: 'src/shared/cli-secret-args.ts', fn: 'refuseArgvSecret', body: 'return null;', cli: true }, // the refusal lives in the CLI front (settings-cmd.ts): the CLI bundle is rebuilt from the mutant tree
  { id: 'journal', clause: 'journal', file: 'src/main/call-journal.ts', fn: 'appendCallJournal', body: 'return;' },
  { id: 'old-name-message', clause: 'old_name_refused', file: 'src/shared/cli-verb-routes.ts', fn: 'renamedVerbMessage', body: "return 'unknown command';", cli: true }, // the refusal text lives in the CLI bundle: it names no new form
];

/** `text` with the body of top-level function `fn` replaced by `body`. Throws unless exactly one such declaration (a stale name is REFUSED, never a silent no-op). */
export function neuter(text, fn, body, file = 'x.ts') {
  const ts = createRequire(import.meta.url)('typescript');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits = [];
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === fn && st.body) hits.push(st.body);
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === fn && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) && ts.isBlock(d.initializer.body)) hits.push(d.initializer.body);
    }
  }
  if (hits.length !== 1) throw new Error(`${file}: REFUSED as stale — ${hits.length} block-bodied declaration(s) of ${fn} (need exactly 1)`);
  return `${text.slice(0, hits[0].getStart(sf))}{ ${body} }${text.slice(hits[0].getEnd())}`;
}

/** A scratch copy of `root`'s source tree (src + package.json + tsconfig, node_modules linked) — the mutant is written into the copy only. Returns its path. */
export function copyTree(root, into) {
  const tree = path.join(into, 'tree');
  fs.mkdirSync(tree, { recursive: true });
  fs.cpSync(path.join(root, 'src'), path.join(tree, 'src'), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json', 'vite.cli.config.ts']) if (fs.existsSync(path.join(root, f))) fs.copyFileSync(path.join(root, f), path.join(tree, f));
  if (fs.existsSync(path.join(root, 'node_modules'))) fs.symlinkSync(path.join(root, 'node_modules'), path.join(tree, 'node_modules'));
  return tree;
}
/** Write mutant `m` into `tree` (a copy). */
export function applyMutant(tree, m) {
  const file = path.join(tree, m.file);
  if (!fs.existsSync(file)) throw new Error(`${m.file}: REFUSED as stale — the file is absent from the tree (its ticket is not connected)`);
  fs.writeFileSync(file, neuter(fs.readFileSync(file, 'utf8'), m.fn, m.body, m.file));
}
/** Build the CLI bundle of the mutant `tree` (vite.cli.config.ts, outDir dist-electron of the tree); returns its path. Throws when the build fails (a VOID, never a verdict). */
export function buildTreeCli(tree) {
  const r = spawnSync(path.join(tree, 'node_modules', '.bin', 'vite'), ['build', '--config', 'vite.cli.config.ts'], { cwd: tree, encoding: 'utf8' });
  const out = path.join(tree, 'dist-electron', 'cli.js');
  if (r.status !== 0 || !fs.existsSync(out)) throw new Error(`the mutant CLI build failed: ${(r.stderr || r.stdout || '').slice(-300)}`);
  return out;
}
