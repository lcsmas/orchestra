---
name: ship
description: Ship the current branch's work — rebase onto master, commit, push, fast-forward master, release a patch, and install the build locally. Use when the user asks to ship, release, or publish — AND, unasked, as the last step of any finished, verified work in a top-level workspace (not one spawned by another agent or in a fleet; see CLAUDE.md "Auto-ship").
---

# Ship orchestra

Take the work on the current worktree branch all the way out: rebase it onto
master, land it on master, cut a patch release, and swap the local launcher to
the freshly built AppImage.

Shipping does not verify the work: verification belongs to PR CI (merge only
green PRs). `scripts/release.sh` only releases — it runs no tsc, suite, rig or
CI check, so ship only code that is already green. Its
header documents every flag (`--to-master`, `--install`, `--notes-file`,
`--dry-run`, `--ci-only`) — read it there.

## Steps

1. **Commit pending work.** The release refuses a dirty tree. Commit what
   `git status --short` lists, with the repo's `Co-Authored-By` trailer.
   Done when `git status --short` prints nothing.

2. **Rebase onto the latest master.** `--to-master` needs a clean fast-forward.

   ```bash
   git fetch origin && git rebase origin/master
   ```

   Done when `git merge-base --is-ancestor origin/master HEAD` exits 0. A
   conflict you can't resolve cleanly: stop and surface it to the user.

3. **Write the release notes** from the commits this release adds:

   ```bash
   git log origin/master..HEAD --pretty='%s%n%n%b' --reverse
   ```

   A few user-facing bullets grouped by theme, written to
   `"$TMPDIR/orchestra-release-notes.md"` (the worktree's tmp guard blocks a
   literal `/tmp/…` path). Done when every non-chore commit is
   represented; a branch of trivial commits earns one line.

4. **Release, land on master, install locally.**

   ```bash
   pnpm run release patch --to-master --install --notes-file "$TMPDIR/orchestra-release-notes.md"
   ```

   `patch` is the default; use `minor`/`major`/`X.Y.Z` when the user asks.
   The script verifies nothing (no `tsc`, suite or CI check — that is PR CI's
   job); it refuses only release-safety preflights (dirty tree, not a
   fast-forward to master, taken tag, mangled `package.json`) and leaves the repo
   untouched when it does — fix and re-run. After publishing it dispatches
   `mutants.yml` on the tag (red => the release becomes a pre-release + a
   `ci-mutants` issue). A "not an ancestor" refusal usually means a sibling
   moved master: redo step 2, then this step.

5. **Report back**: the new version/tag, and tell
   the user to **relaunch Orchestra** (the local AppImage is already swapped).
   CI adds the x64/arm64 AppImages to the GitHub release a few minutes later.
