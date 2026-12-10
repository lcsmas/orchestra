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

/** One tar of `root` taken NOW (#820: before an alone rig can edit the tree): the copies of the pooled rigs that overlap the alone ones are extracted from it, never from a tree being edited. Returns its path (the caller removes it). */
export function makeRigSnapshot(root, base = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(base, 'rigsnap-'));
  const tarPath = path.join(dir, 'tree.tar');
  execFileSync('tar', ['-C', root, '--exclude=node_modules', '-cf', tarPath, '.'], { stdio: 'pipe', maxBuffer: 1 << 26 });
  return tarPath;
}

/** Copy `root` (or the `snapshot` tar of it) to a fresh dir under `base` (default the OS tmpdir); returns its path. The caller removes it (`rmSync(dir, { recursive: true, force: true })`). */
export function makeRigCopy(root, base = os.tmpdir(), snapshot = null) {
  const dir = fs.mkdtempSync(path.join(base, 'rigcopy-'));
  if (snapshot) execFileSync('tar', ['-C', dir, '-xf', snapshot], { stdio: 'pipe', maxBuffer: 1 << 26 });
  else execFileSync('bash', ['-c', 'set -o pipefail; tar -C "$1" --exclude=node_modules -cf - . | tar -C "$2" -xf -', 'x', root, dir], { stdio: 'pipe', maxBuffer: 1 << 26 });
  for (const rel of nodeModulesDirs(root)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.symlinkSync(path.resolve(root, rel), path.join(dir, rel)); }
  return dir;
}
