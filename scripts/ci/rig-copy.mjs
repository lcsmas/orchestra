// #820 — a private copy of the checkout for a `parallel` rig: its scratch copies, in-place edits (+ restore) and `build:cli` land here, never in the tree a sibling rig is reading.
// Every `node_modules` (root + workspace packages) is a symlink to the original (pnpm's links are relative: a copied one would dangle); everything else, `.git` and the built bundles included, is copied.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const nodeModulesDirs = (root) => {
  const rels = ['node_modules'];
  const pk = path.join(root, 'packages');
  if (fs.existsSync(pk)) for (const e of fs.readdirSync(pk, { withFileTypes: true })) if (e.isDirectory()) rels.push(path.join('packages', e.name, 'node_modules'));
  return rels.filter((r) => fs.existsSync(path.join(root, r)));
};

/** Copy `root` to a fresh dir under `base` (default the OS tmpdir); returns its path. The caller removes it (`rmSync(dir, { recursive: true, force: true })`). */
export function makeRigCopy(root, base = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(base, 'rigcopy-'));
  execFileSync('bash', ['-c', 'set -o pipefail; tar -C "$1" --exclude=node_modules -cf - . | tar -C "$2" -xf -', 'x', root, dir], { stdio: 'pipe', maxBuffer: 1 << 26 });
  for (const rel of nodeModulesDirs(root)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.symlinkSync(path.resolve(root, rel), path.join(dir, rel)); }
  return dir;
}
