// #758 — a sequential mutant rig (one full test run per mutant, ~60 s on a runner) is split into `--part i/N` slices that the Mutants workflow runs on different runners.
// The rig declares its own `const PARTS = N`; `sliceMutants` is the one partition rule (contiguous, balanced within 1, every mutant in exactly one part); `PART_BUDGET` is the most mutants one part
// may hold (budget × ~60 s + the control run stays well under the rig's timeoutMin): a rig that outgrows it fails `--check-anchors` and its run, so the next split is made in a PR, not met as a timeout.
export const PART_BUDGET = 20;

/** `--part 2/4` → { part: 2, parts: 4 }; no flag → { part: 1, parts: 1 } (the whole list, `--only` debugging). Throws when it is malformed or N is not the rig's own PARTS: a typo must not
 *  silently run a different slice than the one the workflow thinks it ran. */
export function parsePart(argv, expectedParts) {
  const i = argv.indexOf('--part');
  if (i < 0) return { part: 1, parts: 1 };
  const m = /^(\d+)\/(\d+)$/.exec(argv[i + 1] ?? '');
  const part = m ? Number(m[1]) : NaN, parts = m ? Number(m[2]) : NaN;
  if (!m || part < 1 || part > parts) throw new Error(`--part wants i/N with 1 <= i <= N, got ${JSON.stringify(argv[i + 1])}`);
  if (parts !== expectedParts) throw new Error(`--part ${part}/${parts}: this rig is split in ${expectedParts} (its PARTS)`);
  return { part, parts };
}

/** The slice of `list` that part `part` of `parts` runs. Contiguous; sizes differ by at most 1; the parts partition the list. */
export function sliceMutants(list, part, parts) {
  return list.filter((_, idx) => Math.floor((idx * parts) / list.length) === part - 1);
}

/** null when the split is sound, else why not: no part empty (a part that runs no mutant is a red job) and none over PART_BUDGET. */
export function partProblem(total, parts, budget = PART_BUDGET) {
  if (parts > total) return `${parts} parts for ${total} mutants: some part would run none`;
  const biggest = Math.ceil(total / parts);
  return biggest > budget ? `${total} mutants over ${parts} parts = up to ${biggest} per part, budget ${budget}: raise PARTS (+ the package.json scripts and .github/ci-rigs.json entries) before the next timeout` : null;
}
