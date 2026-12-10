// #595 — the ONE place the PR CI computes its rig selection from its environment (run-group.mjs `--plan` and rigs.mjs `summary`/`select` all call it, so every job of a run derives the same answer).
// Inputs (all from the run itself, none read live): the merge commit's diff against its first parent (`$CI_BASE`, default HEAD^1), `$CI_FULL_REASON` (set by the workflow for the `ci-full`
// label), and `$CI_PATH_SELECTION=1` (set by the workflow for pull_request events only). Anything else — a dispatch, a local run — selects every rig; #820: `$CI_SKIP_MUTANTS=1` (a dispatch without its `mutants` input) leaves the mutant rigs out.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { selectRigs } from '../../src/shared/ci-paths.ts';
import { isMutantRig, isOffPrRig } from '../../src/shared/ci-rigs.ts';
import { createWalker, repoTree } from '../../src/shared/ci-closure.ts';

export const pathSelectionOn = () => process.env.CI_PATH_SELECTION === '1';

/** @returns {import('../../src/shared/ci-paths.ts').Selection} */
export function currentSelection(root, file, o = {}) {
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 27 }).toString();
  const full = o.full || process.env.CI_FULL_REASON || (o.changedFile || o.base || pathSelectionOn() ? null : 'path selection is off here (no pull_request context): every rig');
  const base = o.base || process.env.CI_BASE || 'HEAD^1';
  let changed = null;
  try { changed = o.changedFile ? fs.readFileSync(o.changedFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean) : git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD').split('\0').filter(Boolean); } catch { changed = null; }
  let walker;
  const ctx = {
    before: (p) => { try { return git('show', `${base}:${p}`); } catch { return null; } },
    after: (p) => { try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return null; } },
    // a rig reaches a package.json script through its command AND the script files it runs (review F6): the closure walk of the head tree, built only when package.json changed
    scriptsReachedBy: (rig) => {
      walker ??= createWalker(repoTree(root), JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts ?? {});
      return walker.closure(rig.command).scripts;
    },
  };
  const sel = selectRigs(file, changed, full, ctx);
  // #623: on a pull_request a mutant rig never runs or blocks (mutants.yml: by hand + on the released tag, #820); only an explicit full run (`ci-full` label) keeps it.
  if (pathSelectionOn() && !process.env.CI_FULL_REASON && !o.full && !o.keepMutants) { // `keepMutants`: the anchor check (#665) wants the mutant rigs the paths select
    const why = 'mutant / nightly rig: runs by hand + on the released tag + nightly (mutants.yml), never on a pull_request (#623, #265)';
    const off = new Set(file.rigs.filter(isOffPrRig).map((r) => r.id)); // #265: mutant rigs AND the `nightly` ones
    const moved = sel.ran.filter((r) => off.has(r.id));
    if (moved.length) return { ...sel, mode: 'paths', ran: sel.ran.filter((r) => !off.has(r.id)), skipped: [...sel.skipped.filter((r) => !off.has(r.id)), ...moved.map((r) => ({ id: r.id, why }))] };
  }
  // #820: a dispatch without `mutants` runs every NON-mutant rig (nightly e2e rigs included); the mutant rigs run after the release (mutants.yml, release_tag) and nightly.
  if (process.env.CI_SKIP_MUTANTS === '1' && !o.full && !o.keepMutants) {
    const why = 'mutant rig: runs after the release (mutants.yml, release_tag) and nightly; re-dispatch with mutants=true (or ci-full on a PR) to run it here (#820)';
    const moved = sel.ran.filter((r) => isMutantRig(r.id));
    if (moved.length) return { ...sel, fullReason: `${sel.fullReason ?? 'every rig'}; #820: the mutant rigs are left out`, ran: sel.ran.filter((r) => !isMutantRig(r.id)), skipped: [...sel.skipped, ...moved.map((r) => ({ id: r.id, why }))] };
  }
  return sel;
}
