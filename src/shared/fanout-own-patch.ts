// #930 — the ticket's OWN patch before / after its head moved: `git diff -U0 merge-base(target, head)..head` of each head (the live port, fanout-loop-live-git.ts), compared HERE. Same changed lines = same patch (what `git patch-id --stable` says:
// line numbers, blob ids and hunk context are not part of it); different = an interdiff naming the lines that moved. Pure — the loop never leaves this reading to an agent.
import { createHash } from 'node:crypto';

/** The interdiff handed to a reviewer is cut here (the brief must stay a delta, never the whole patch again). */
export const INTERDIFF_MAX = 12_000;

interface FilePatch { file: string; head: string[]; body: string[] }
/** A `git diff -U0` split per file: the header lines that say what happened to the file (mode, rename, binary payload) and the changed lines (`+…` / `-…`); blob ids, hunk positions and rename similarity are dropped. */
function parse(diff: string): FilePatch[] {
  const out: FilePatch[] = [];
  let cur: FilePatch | null = null;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) { const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line); cur = { file: m ? m[2] : line.slice(11), head: [], body: [] }; out.push(cur); inHunk = false; continue; }
    if (!cur || !line) continue;
    if (line.startsWith('@@ ')) { inHunk = true; continue; }
    if (inHunk) { cur.body.push(line); continue; }
    if (/^(?:index |similarity index |dissimilarity index |--- |\+\+\+ )/.test(line)) continue; // the file's own name lines: `diff --git` already names it
    cur.head.push(line); // new file mode / deleted file mode / rename from|to / GIT binary patch + its payload
  }
  return out;
}

/** The stable id of a patch: sha1 over what changed (file, header facts, changed lines) — never over positions, blob ids or context. */
export function patchId(diff: string): string {
  const h = createHash('sha1');
  for (const f of parse(diff)) { h.update(`file ${f.file}\n`); for (const l of f.head) h.update(`h ${l}\n`); for (const l of f.body) h.update(`${l}\n`); }
  return h.digest('hex');
}

const tally = (lines: string[]): Map<string, number> => { const m = new Map<string, number>(); for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1); return m; };
/** `before` lines not matched by an `after` line (multiset difference), in order. */
const missing = (before: string[], after: string[]): string[] => { const left = tally(after); return before.filter((l) => { const n = left.get(l) ?? 0; if (n > 0) { left.set(l, n - 1); return false; } return true; }); };

/** What changed between two own patches: per file, `< ` the lines the OLD patch had and the new one lacks, `> ` the lines only the NEW one has. Empty = the same lines. Cut at `INTERDIFF_MAX`. */
export function interdiffOf(before: string, after: string): string {
  const a = new Map(parse(before).map((f) => [f.file, f] as const));
  const b = new Map(parse(after).map((f) => [f.file, f] as const));
  const out: string[] = [];
  for (const file of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(file), y = b.get(file);
    const xl = [...(x?.head ?? []).map((l) => `~${l}`), ...(x?.body ?? [])], yl = [...(y?.head ?? []).map((l) => `~${l}`), ...(y?.body ?? [])];
    const gone = missing(xl, yl), added = missing(yl, xl);
    if (!gone.length && !added.length) continue;
    out.push(`=== ${file}${!x ? ' (not in the approved patch)' : !y ? ' (no longer in the patch)' : ''}`, ...gone.map((l) => `< ${l}`), ...added.map((l) => `> ${l}`));
  }
  const kept: string[] = [];
  let size = 0;
  for (const l of out) { if (size + l.length + 1 > INTERDIFF_MAX) break; kept.push(l); size += l.length + 1; }
  if (kept.length === out.length) return out.join('\n');
  return `${kept.join('\n')}\n… (cut at ${INTERDIFF_MAX} characters; ${out.length - kept.length} more changed line(s))`;
}

/** The two own patches compared: `same` = the loop carries the approval, otherwise `interdiff` is what a reviewer reads. A patch that differs only by the ORDER of its hunks has an empty interdiff and says so. */
export function comparePatches(before: string, after: string): { same: boolean; interdiff: string } {
  if (patchId(before) === patchId(after)) return { same: true, interdiff: '' };
  const d = interdiffOf(before, after);
  return { same: false, interdiff: d || '(no changed line differs: the same lines sit in another order — read the ticket\'s own patch where its hunks moved)' };
}
