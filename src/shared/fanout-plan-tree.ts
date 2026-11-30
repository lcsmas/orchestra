// #723 — the SNAPSHOT of the base tree the plan's meaning pass reads: `git ls-tree -r --name-only <base sha>` (the files) and, for a line an emitter cites, `git show <base sha>:<path>` (its line count).
// Pinned to a SHA, so a refusal can be reproduced from the sha the `plan-accepted` event records. Any codebase: nothing here knows a directory or an extension.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { planTreeOf, type PlanTree } from './fanout-plan.ts';
import { FanoutStateError } from './fanout-state.ts';

/** One repository the plan agent read: where its checkout is and the commit the plan is checked against. */
export interface PlanBase { repo: string; path: string; sha: string }
const runGit = (cwd: string, args: string[], max = 256 << 20): Buffer => execFileSync('git', ['-C', cwd, ...args], { maxBuffer: max, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });

/** The commit a checkout is at (null = not a git checkout). */
export function headShaOf(dir: string): string | null {
  try { const s = runGit(dir, ['rev-parse', '--verify', 'HEAD^{commit}'], 1 << 16).toString('utf8').trim(); return /^[0-9a-f]{40}$/.test(s) ? s : null; } catch { return null; }
}
/** #741 — the full commit `rev` names in the checkout `dir` (a branch, a short sha…); a FanoutStateError says what could not be read. */
export function resolveBase(dir: string, rev: string): PlanBase {
  if (!rev || rev.startsWith('-')) throw new FanoutStateError(`--base must be a commit (got ${JSON.stringify(rev.slice(0, 40))})`);
  let sha: string;
  try { sha = runGit(dir, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`], 1 << 16).toString('utf8').trim(); } catch (e) { throw new FanoutStateError(`--base ${rev}: not a commit of ${dir} (${e instanceof Error ? e.message.split('\n')[0] : String(e)}) — pass --dir <a checkout of the target repository>`); }
  return { repo: path.basename(dir), path: dir, sha };
}
/** Line count of a file's text: its newline-terminated lines, +1 when the last line has no newline (an empty file has 0). */
export function countLines(buf: Buffer): number {
  let n = 0;
  for (const b of buf) if (b === 10) n++;
  return buf.length > 0 && buf[buf.length - 1] !== 10 ? n + 1 : n;
}
/** The union of the bases' trees. A base that cannot be read is an ERROR, never an empty tree: a check that quietly sees no file would refuse every path (or accept every one). */
export function snapshotTree(bases: PlanBase[]): PlanTree {
  const files: string[] = [];
  const owner = new Map<string, PlanBase>();
  for (const b of bases) {
    let out: Buffer;
    try { out = runGit(b.path, ['ls-tree', '-r', '--name-only', '-z', b.sha]); } catch (e) { throw new FanoutStateError(`could not read the base tree of ${b.repo} at ${b.sha.slice(0, 12)} (${b.path}): ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`); }
    for (const f of out.toString('utf8').split('\0')) if (f && !owner.has(f)) { owner.set(f, b); files.push(f); }
  }
  const cache = new Map<string, number | null>();
  const lineCount = (p: string): number | null => {
    if (cache.has(p)) return cache.get(p)!;
    const b = owner.get(p);
    let n: number | null = null;
    if (b) { try { n = countLines(runGit(b.path, ['show', `${b.sha}:${p}`])); } catch { n = null; } }
    cache.set(p, n);
    return n;
  };
  return planTreeOf(files, lineCount);
}
