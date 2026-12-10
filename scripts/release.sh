#!/usr/bin/env bash
#
# Release Orchestra: bump version, tag, push, and optionally build locally.
#
# Tags and releases the CURRENT branch (worktree-safe — does NOT require or
# checkout master). The v* tag drives CI; bring the code onto master separately,
# or pass --to-master to fold that in (see below).
#
# Usage (run from any branch / orchestra worktree):
#   pnpm run release                  # patch bump (default): 0.1.11 -> 0.1.12
#   pnpm run release minor            # minor bump:            0.1.11 -> 0.2.0
#   pnpm run release major            # major bump:            0.1.11 -> 1.0.0
#   pnpm run release 1.2.3            # explicit version
#   pnpm run release patch --dry-run   # print every step, change nothing
#   pnpm run release patch --ci-only   # skip local build, let GitHub Actions handle it
#   pnpm run release patch --to-master # also land the release on master (see below)
#   pnpm run release patch --install   # also install the local build to the launcher (see below)
#   pnpm run release patch --notes-file NOTES.md  # use NOTES.md as the release description (see below)
#   pnpm run release patch --skip-release-gate "why"  # bypass tsc + test gate, recorded in the notes
#
# --notes-file FILE: use FILE's contents as the GitHub release description (body)
# instead of gh's auto-generated commit list. The release title stays the tag.
# Without it, the release falls back to `gh release create --generate-notes`.
# Ignored under --ci-only (CI generates the release).
#
# --to-master: the script can't `git checkout master` (each orchestra workspace
# is a worktree pinned to its own branch, and master is checked out elsewhere),
# so instead it advances origin/master with non-checkout pushes:
#   1. Before tagging, fast-forward origin/master up to HEAD (requires the
#      current branch to be a clean fast-forward ahead of origin/master).
#   2. After the bump commit, fast-forward origin/master again to include it.
# The result: master, the released branch, and the v* tag all point at the same
# commit. Refuses (before changing anything) if master can't be fast-forwarded.
#
# --install: after the local build, atomically replace the AppImage that your
# launcher runs with the freshly built one — so the app you start is the version
# you just released, without a manual copy. The destination is resolved in order:
#   1. $ORCHESTRA_INSTALL_PATH if set
#   2. the Exec= target of ~/.local/share/applications/orchestra.desktop
# The copy is temp-file + rename (atomic on the same filesystem), so a running
# instance's mmap'd binary is never truncated mid-write. Relaunch to pick it up.
# Incompatible with --ci-only (there is no local build to install).
#
# By default, this script:
#   1. Bumps version, commits, tags
#   2. Builds AppImage locally (for current arch)
#   3. Pushes tag (triggers GitHub Actions for multi-arch builds)
#   4. Creates GitHub release with local build
#   5. GitHub Actions adds x64 and arm64 AppImages to the release
#
# With --ci-only:
#   1. Bumps version, commits, tags
#   2. Pushes tag (triggers GitHub Actions)
#   3. GitHub Actions creates release with x64 and arm64 AppImages
#
# RELEASE GATE (#207/#208): before any tag/push the tree must pass `npx tsc --noEmit`, the full
# suite, the session-budget suite and the Admission rigs (scripts/release-gate.sh), then `pnpm run build:bus-abi` for a local build. Escape hatch:
# --skip-release-gate "<reason>" (mandatory, appended to the release notes; not with --ci-only).
# #595 full rig run: the tag's tree needs a green ci.yml dispatch (or push + mutants.yml) run; none -> it dispatches one. #820: that dispatch runs every NON-mutant rig, NOT the mutant rigs (they gate the release's
# status AFTER it: red => pre-release + `ci-mutants` issue); a red non-mutant rig still refuses the release. REUSE (reuse-pr-ci): a green pull_request run whose MERGE-REF tree is byte-identical to the
# tag's tree (version line masked) also counts, with the mutant rigs absent from it: AFTER the release, mutants.yml is dispatched on the tag (release_tag input); if it ends red the GitHub release is marked
# pre-release (not Latest, no install picks it) and a `ci-mutants` issue names the release. Different tree or red PR run -> dispatch as before.
# #484: the gate is SKIPPED when scripts/release-gate.sh already PASSED on this exact tree (a receipt keyed by the git tree id, package.json's
# version line masked; any other change, another gate version or an unclean tree runs it). The vague's final gate runs `bash scripts/release-gate.sh`.
# #595 FULL RIG RUN: after the gate, the tree must also have a green `workflow_dispatch` run of ci.yml (every rig; pull-request runs are path-selected): `gh workflow run ci.yml --ref master`.
#
# Requirements: a clean working tree on a non-detached branch, up to date with
# its own remote, and an authenticated gh CLI.

set -euo pipefail

BUMP="patch"
DRY_RUN=0
CI_ONLY=0
TO_MASTER=0
INSTALL=0
NOTES_FILE=""
expect_notes_file=0
SKIP_GATE=0
SKIP_GATE_REASON=""
expect_skip_reason=0
for arg in "$@"; do
  if [ "$expect_notes_file" = 1 ]; then
    NOTES_FILE="$arg"; expect_notes_file=0; continue
  fi
  if [ "$expect_skip_reason" = 1 ]; then
    expect_skip_reason=0
    # A flag-looking token is a missing reason, not the reason: fall through to parse it.
    case "$arg" in --*) ;; *) SKIP_GATE_REASON="$arg"; continue ;; esac
  fi
  case "$arg" in
    patch|minor|major) BUMP="$arg" ;;
    --dry-run|-n) DRY_RUN=1 ;;
    --ci-only|--ci) CI_ONLY=1 ;;
    --to-master) TO_MASTER=1 ;;
    --install) INSTALL=1 ;;
    --notes-file) expect_notes_file=1 ;;
    --notes-file=*) NOTES_FILE="${arg#--notes-file=}" ;;
    --skip-release-gate) SKIP_GATE=1; expect_skip_reason=1 ;;
    --skip-release-gate=*) SKIP_GATE=1; SKIP_GATE_REASON="${arg#--skip-release-gate=}" ;;
    [0-9]*.[0-9]*.[0-9]*) BUMP="$arg" ;;
    *) echo "error: unknown argument '$arg'" >&2; exit 2 ;;
  esac
done
[ "$expect_notes_file" = 0 ] || { echo "error: --notes-file requires a path argument" >&2; exit 2; }

if [ "$SKIP_GATE" = 1 ]; then
  if [ -z "$(printf '%s' "$SKIP_GATE_REASON" | tr -d '[:space:]')" ]; then
    echo "error: --skip-release-gate: a non-empty reason is required (it is recorded in the release notes)" >&2
    exit 2
  fi
  _r="${SKIP_GATE_REASON#"${SKIP_GATE_REASON%%[![:space:]]*}"}"; _r="${_r%"${_r##*[![:space:]]}"}"
  if [[ "$_r" =~ ^(patch|minor|major|[0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
    echo "error: --skip-release-gate '$_r' is a version bump, not a reason (give the reason first: --skip-release-gate \"why\" $_r)" >&2
    exit 2
  fi
  if [ "$CI_ONLY" = 1 ]; then
    echo "error: --skip-release-gate can't be combined with --ci-only (CI writes the release notes, so the bypass could not be recorded there)" >&2
    exit 2
  fi
fi

if [ "$INSTALL" = 1 ] && [ "$CI_ONLY" = 1 ]; then
  echo "error: --install needs the local build, so it can't be combined with --ci-only" >&2
  exit 2
fi

if [ -n "$NOTES_FILE" ]; then
  [ -f "$NOTES_FILE" ] || { echo "error: --notes-file: file not found: $NOTES_FILE" >&2; exit 2; }
  if [ "$CI_ONLY" = 1 ]; then
    echo "error: --notes-file can't be combined with --ci-only (CI generates the release notes)" >&2
    exit 2
  fi
fi

cd "$(git rev-parse --show-toplevel)"

# The tag-vs-master race guards live in a sourceable library so a fixture rig can
# exercise them without driving a real release (issue #78, T78.1/T78.2).
# shellcheck source=scripts/release-preflight.sh
. "$(git rev-parse --show-toplevel)/scripts/release-preflight.sh"
# The #207 release gate (typecheck + full suite + native-ABI prep) lives in a library too.
# shellcheck source=scripts/release-gate.sh
. "$(git rev-parse --show-toplevel)/scripts/release-gate.sh"

say()  { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
# In dry-run, mutating steps are printed instead of run.
run()  { if [ "$DRY_RUN" = 1 ]; then printf '  [dry-run] %s\n' "$*"; else eval "$*"; fi; }

# ------------------------------------------------- package.json integrity ---
# Twice now (v0.5.250, v0.5.253 — issue #40) a ship worktree's package.json was
# found post-release stripped down to ~50 lines: the whole `scripts` block gone,
# `devDependencies` gone, `build` gone, but `version` intact. That content is
# byte-for-byte what electron-builder's `cleanupPackageJson(isMain: true)`
# produces for the app bundle (app-builder-lib/out/fileTransformer.js) — it
# deletes exactly {scripts, devDependencies, build, keywords, …} and reserializes
# with `JSON.stringify(data, null, 2)`. Reproducing that transform over the tag's
# package.json regenerates the reported diff hunk-for-hunk (`@@ -23,33 +23,6 @@`,
# `@@ -74,37 +47,5 @@`) and the reported `wc -l` of 50 vs 109.
#
# THE WRITER IS `npx asar extract-file`, AND IT IS NOT THIS SCRIPT. Its second
# argument is a SELECTOR inside the archive, never a destination: output always
# lands in the CURRENT DIRECTORY. So an artifact-identity check like
#     cd <repo> && npx asar extract-file <app.asar> package.json
# silently REPLACES that repo's package.json with the packaged, stripped copy —
# deterministic, exit code 0, no warning. Both #40 sightings were post-release
# worktree-only because a post-release verify step does exactly this. Confirmed
# on a control fixture: `name` flipped from the fixture's own value to the
# archive's, i.e. the file was REPLACED, not edited.
#
# Note the JS API is safe and differently shaped: `extractFile()` RETURNS a
# buffer and touches nothing (that is what scripts/after-pack-check.cjs uses).
# Only the CLI writes to cwd.
#
# Do not re-derive the dead hypothesis: electron-builder's own pipeline does NOT
# do this. Its transform result is held in memory and packed into app.asar, and
# every copy destination resolves under `release/` — true, verified, and a dead
# end. Full evidence on issue #40.
#
# This stays a GUARD rather than a fix because release.sh is not the writer and
# has no extract-file on any path: a stripped package.json breaks every later
# `pnpm run …` in the worktree, and if it ever landed BEFORE the build it would
# ship broken metadata; nothing in the flow noticed either time.
#
# Cheap, total check: the file must parse, and carry the keys a stripped one
# lacks. Called after the bump (so a pre-build mangling aborts before we ship)
# and again at the very end (the post-release window where both sightings fell).
check_package_json() {
  local when="$1"
  [ "$DRY_RUN" != "1" ] || { printf '  [dry-run] check package.json integrity (%s)\n' "$when"; return 0; }

  # The verdict rides on node's EXIT CODE, never on whether it printed anything.
  # An earlier version decided on captured stdout alone; any death before the
  # first console.log (OOM-kill — plausible with ~30 agents on this box — an
  # unwritable redirect target, a bad NODE_OPTIONS) then produced no output and
  # was read as success, printing "package.json intact" over a stripped file.
  # A guard whose instrument can die into a PASS is worse than no guard.
  # No temp file: command substitution keeps it in-process, so there is nothing
  # for a sibling to pre-create and nothing to leak on an early return.
  local bad rc
  bad="$(node -e '
    const fs = require("node:fs");
    let raw, pkg;
    try { raw = fs.readFileSync("package.json", "utf8"); }
    catch (e) { console.log("unreadable: " + e.message); process.exit(1); }
    try { pkg = JSON.parse(raw); }
    catch (e) { console.log("does not parse as JSON: " + e.message); process.exit(1); }
    // The keys electron-builder strips for the bundle. Their absence is the
    // signature of a stripped file landing on the source tree.
    // NOTE: the ">= 5 scripts" floor and the "build" key are assumptions about
    // THIS repo shape. Pruning devDependencies, moving build config out to
    // electron-builder.yml, or legitimately dropping below 5 scripts would each
    // trip this — intentionally, so the layout change gets a deliberate edit here.
    const missing = ["scripts", "devDependencies", "build"].filter(k => pkg[k] == null);
    if (missing.length) { console.log("missing top-level key(s): " + missing.join(", ")); process.exit(1); }
    if (typeof pkg.scripts.release !== "string") { console.log("scripts.release is absent"); process.exit(1); }
    const n = Object.keys(pkg.scripts).length;
    if (n < 5) { console.log("scripts block has only " + n + " entr(y|ies)"); process.exit(1); }
  ' 2>&1)"; rc=$?

  # rc != 0 fails the check whether or not anything was captured. A nonzero exit
  # with empty output means the checker itself died — report that as a failure of
  # the CHECK, not of package.json, so nobody reads it as a corrupt tree.
  if [ "$rc" != 0 ]; then
    if [ -z "$bad" ]; then
      echo "error: package.json integrity check could not run ($when): the checker exited $rc without output." >&2
      echo "       Treat package.json as UNVERIFIED — inspect it by hand before trusting this release." >&2
    else
      echo "error: package.json integrity check failed ($when): $bad" >&2
      echo "       This is issue #40. The working-tree file has been mangled — the" >&2
      echo "       shipped tag is almost certainly fine. Inspect, then restore with:" >&2
      echo "           git checkout HEAD -- package.json" >&2
      echo "       and report the observed diff on https://github.com/lcsmas/orchestra/issues/40" >&2
    fi
    return 1
  fi
  echo "  ok: package.json intact ($when)"
}

# Any `set -e` abort between the bump and the end-of-run check would skip the
# check entirely. The sharpest case is the build-failure path: `pnpm run build`
# IS electron-builder, the only named producer of the corrupt content, and that
# path tells the operator to `git reset --hard HEAD~1` — which would discard the
# mangled package.json and destroy the evidence #40 exists to collect. So check
# on the way out too, however we leave.
_pkg_check_on_exit() {
  local ec=$?
  trap - EXIT                      # never re-enter, whatever the handler does
  [ "${_PKG_CHECKED_AT_END:-0}" = 1 ] || check_package_json "on exit" || true
  exit "$ec"                       # preserve the original exit code
}
# Armed after the bump, not here: before the bump there is nothing to protect,
# and a preflight refusal (dirty tree, no gh auth) would otherwise print a
# spurious "package.json intact" on its way out.

# ---------------------------------------------------------------- preflight ---
say "Preflight"
gh auth status >/dev/null 2>&1 || { echo "error: gh CLI not authenticated — run 'gh auth login'" >&2; exit 1; }

# Release the CURRENT branch — not necessarily master. Orchestra runs each
# workspace as a git worktree pinned to its own branch, and checking out master
# inside a worktree would corrupt that workspace's branch tracking. The release
# is driven by the v* tag (CI builds from the tag, branch-agnostic), so we tag
# wherever HEAD is. Get the released code onto master afterward with a separate
# fast-forward push (no worktree checkout) if needed.
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
[ "$BRANCH" != "HEAD" ] || { echo "error: detached HEAD — checkout a branch first" >&2; exit 1; }

git update-index -q --refresh 2>/dev/null || true   # an mtime-only touch is not dirt
git diff-index --quiet HEAD -- || { echo "error: working tree is dirty — commit or stash first" >&2; exit 1; }

# Don't tag a branch that's behind its own remote — you'd ship stale code.
if git fetch origin "$BRANCH" --quiet 2>/dev/null; then
  BEHIND="$(git rev-list --count "HEAD..origin/$BRANCH")"
  [ "$BEHIND" = "0" ] || { echo "error: local $BRANCH is $BEHIND commit(s) behind origin/$BRANCH — pull first" >&2; exit 1; }
else
  echo "  warn: could not fetch origin/$BRANCH (new branch or offline?) — skipping behind-check"
fi
echo "  ok: on '$BRANCH', clean, gh authed"

# --to-master safety: verify origin/master can be fast-forwarded to HEAD before
# we change anything, so a non-FF situation fails the whole release up front
# rather than after we've already tagged and built.
if [ "$TO_MASTER" = 1 ]; then
  git fetch origin master --quiet 2>/dev/null || {
    echo "error: --to-master: could not fetch origin/master" >&2; exit 1; }
  if [ "$BRANCH" = "master" ]; then
    echo "error: --to-master is meaningless on the master branch itself" >&2; exit 1
  fi
  git merge-base --is-ancestor origin/master HEAD || {
    echo "error: --to-master: origin/master is not an ancestor of HEAD —" >&2
    echo "       master can't be fast-forwarded. Rebase '$BRANCH' onto origin/master first." >&2
    exit 1; }
  echo "  ok: origin/master fast-forwards to HEAD (--to-master)"
fi

# --install: resolve (and sanity-check) the destination up front, so a missing
# launcher target fails before we tag/build rather than after.
INSTALL_PATH=""
if [ "$INSTALL" = 1 ]; then
  if [ -n "${ORCHESTRA_INSTALL_PATH:-}" ]; then
    INSTALL_PATH="$ORCHESTRA_INSTALL_PATH"
  else
    DESKTOP="$HOME/.local/share/applications/orchestra.desktop"
    if [ -f "$DESKTOP" ]; then
      # Take the AppImage from the Exec= line: the first absolute-path token.
      # The launcher may wrap it (e.g. `env ORCHESTRA_OZONE=x11 /path %U`), so
      # picking `$1` would grab `env`/a `VAR=val` assignment — skip to the first
      # token starting with `/` and drop any trailing %-field args.
      INSTALL_PATH="$(grep -m1 '^Exec=' "$DESKTOP" | sed 's/^Exec=//' | tr ' ' '\n' | grep -m1 '^/')"
    fi
  fi
  [ -n "$INSTALL_PATH" ] || {
    echo "error: --install: could not resolve a destination. Set ORCHESTRA_INSTALL_PATH" >&2
    echo "       or add an Exec= path to ~/.local/share/applications/orchestra.desktop." >&2
    exit 1; }
  INSTALL_DIR="$(dirname "$INSTALL_PATH")"
  [ -d "$INSTALL_DIR" ] || {
    echo "error: --install: destination dir does not exist: $INSTALL_DIR" >&2; exit 1; }
  echo "  ok: --install target is $INSTALL_PATH"
fi

# ------------------------------------------------------------ next version ---
CURRENT="$(node -p "require('./package.json').version")"
case "$BUMP" in
  patch|minor|major)
    IFS=. read -r MAJOR MINOR PATCH <<<"$CURRENT"
    case "$BUMP" in
      patch) PATCH=$((PATCH + 1)) ;;
      minor) MINOR=$((MINOR + 1)); PATCH=0 ;;
      major) MAJOR=$((MAJOR + 1)); MINOR=0; PATCH=0 ;;
    esac
    NEW="$MAJOR.$MINOR.$PATCH" ;;
  *) NEW="$BUMP" ;;
esac
TAG="v$NEW"

if git rev-parse "$TAG" >/dev/null 2>&1; then
  echo "error: tag $TAG already exists" >&2; exit 1
fi

# ---------------------------------------- tag-vs-master preflight (issue #78) ---
# The local `git rev-parse "$TAG"` above only sees the LOCAL tag namespace. Three
# consecutive ships (v0.5.257/260/261) died to the "3rd race shape": a stale
# package.json `version` plus an ORIGIN tag that does NOT contain the work about to
# be released.
#
# The discriminator compares the newest origin tag against HEAD — the ref that
# `pnpm version` (below) actually tags — NOT origin/master. This is deliberate
# (review F1): the canonical `ship --to-master` flow advances origin/master to
# HEAD only LATER (see "Advance origin/master → HEAD" below, and the post-bump
# push), so at THIS point origin/master is still the previous release and equals
# the newest tag — comparing against it would FALSE-REFUSE every real --to-master
# release (ahead=0). HEAD is what gets tagged, so `<newest-tag>..HEAD` is the true
# "what would this tag add" question.
#
# rp_two_way_discriminator refuses (nonzero) when HEAD adds nothing beyond the
# newest tag (duplicate), and CAUTIONS on a diverged tag (the tag carries commits
# HEAD lacks — review F2). rp_next_version_free asserts the chosen NEW is free on
# BOTH origin tags and gh releases (the v0.5.253 race took the number between the
# two reads). Runs BEFORE the bump so a refusal costs nothing; --dry-run still
# runs it (read-only).
#
# FAILS CLOSED on fetch failure (review F3): a release that cannot reach origin
# cannot push a tag anyway, and skipping the guard is exactly how the 3rd race
# shape shipped. --ci-only does not exempt it (CI builds from the pushed tag, so
# the same duplicate risk applies).
say "Tag-vs-master preflight (issue #78)"
if [ "$DRY_RUN" = 1 ]; then
  # A dry run may be offline / on a throwaway branch with no origin; a fetch
  # failure there must not abort the walkthrough. Try to fetch, but continue.
  git fetch origin master --tags --quiet 2>/dev/null || \
    echo "  [dry-run] note: could not fetch origin (offline?) — comparing against local refs"
else
  git fetch origin master --tags --quiet 2>/dev/null || {
    echo "error: #78 preflight: could not fetch origin tags/master — refusing (fail closed)." >&2
    echo "       A release that can't reach origin can't push a tag, and skipping the" >&2
    echo "       tag-vs-master guard is how the 3rd race shape shipped. Fix connectivity." >&2
    exit 1
  }
fi
RP_NEWEST_TAG="$(rp_newest_origin_tag)"
rp_two_way_discriminator "$RP_NEWEST_TAG" "HEAD" || {
  echo "       This is the 3rd race shape (#78): the newest origin tag already" >&2
  echo "       contains the commits about to be tagged, so a new tag would" >&2
  echo "       duplicate a release. If there is genuinely unreleased work, fetch/" >&2
  echo "       rebase so HEAD carries it and retry." >&2
  exit 1
}
rp_next_version_free "$TAG" || {
  echo "       The chosen next version is already taken on origin — another ship" >&2
  echo "       may have claimed it mid-flight (the v0.5.253 race). Re-run to take" >&2
  echo "       the next free number." >&2
  exit 1
}

say "Releasing $CURRENT → $NEW  (tag $TAG)"

# ------------------------------------------------------ release gate (#207) ---
# After every cheap refusal, BEFORE the first mutation; order tsc -> test -> build:bus-abi -> bump -> build.
say "Release gate (#207/#208/#287): typecheck + full suite + session-budget suite + Admission rigs on this tree"
if [ "$DRY_RUN" = 1 ]; then
  if [ "$SKIP_GATE" != 1 ] && _rg_why="$(rg_receipt_check)"; then printf '  [dry-run] release gate: would be SKIPPED — %s\n' "$_rg_why"; fi
  printf '  [dry-run] release gate: npx tsc --noEmit -> pnpm run test (0 fail, 0 skipped) -> pnpm run test:session-budget -> pnpm run test:admission-hold -> pnpm run test:admission-wake%s\n' \
    "$([ "$SKIP_GATE" = 1 ] && printf ' — BYPASSED (--skip-release-gate: %s)' "$SKIP_GATE_REASON")"
elif [ "$SKIP_GATE" = 1 ]; then
  printf 'release-gate: BYPASSED (--skip-release-gate) — tsc, the full suite, the session-budget suite and the Admission rigs were NOT run. Reason: %s\n' "$SKIP_GATE_REASON" >&2
  echo "  (this is recorded in the release notes)" >&2
else
  # #484: a PASS receipt for this tree (modulo package.json's version line) means the gate already ran on exactly this code.
  if _rg_why="$(rg_receipt_check)"; then
    echo "release-gate: SKIPPED — $_rg_why"
  else
    echo "  receipt: $_rg_why — running the gate"
    rg_run_gate || exit 1
  fi
fi
# #595: a pull request runs only the rigs its files select; the TAG's tree needs one green run of every rig (a ci.yml dispatch, or push + mutants.yml, on a commit with the same tree; none -> it dispatches one).
say "Full rig run (#595/#820): a green workflow_dispatch run of ci.yml (every non-mutant rig; the mutant rigs run after the release) on this tree"
if [ "$DRY_RUN" = 1 ]; then
  printf '  [dry-run] full rig run: gh run list --workflow ci.yml --status success -> a dispatch (or push + mutants.yml) run on a commit with this tree (package.json version line masked); none -> dispatch one%s\n' \
    "$([ "$SKIP_GATE" = 1 ] && printf ' — BYPASSED (--skip-release-gate: %s)' "$SKIP_GATE_REASON")"
elif [ "$SKIP_GATE" = 1 ]; then
  printf 'full-ci: NOT REQUIRED (--skip-release-gate) — the full rig run (ci.yml workflow_dispatch) was NOT required. Reason: %s\n' "$SKIP_GATE_REASON" >&2
else
  _rg_ci="$(rg_full_ci_check)" || exit 1
  echo "  $_rg_ci"
  case "$_rg_ci" in *"mutant rigs NOT in this run"*) MUTANTS_AFTER=1;; esac
fi
if [ "$CI_ONLY" = 0 ]; then
  if [ "$DRY_RUN" = 1 ]; then printf '  [dry-run] pnpm run build:bus-abi\n'; else rg_prepare_native || exit 1; fi
fi

# ------------------------------------------------- advance master (pre-bump) ---
# Fast-forward origin/master up to HEAD without checking it out (safe inside a
# worktree). FF-safety was already verified in preflight. The post-bump push
# below carries the version-bump commit onto master too.
if [ "$TO_MASTER" = 1 ]; then
  say "Advance origin/master → HEAD (--to-master)"
  run "git push origin HEAD:master"
fi

# ------------------------------------------------------- bump + commit + tag ---
say "Bump version, commit, tag"
BUMP_MSG='chore: bump version to %s'
# A bypass is stamped on the bump commit AND the tag (npm reuses --message), not only the release notes.
[ "$SKIP_GATE" != 1 ] || BUMP_MSG="$BUMP_MSG [release gate bypassed: $(printf '%s' "$SKIP_GATE_REASON" | tr -s '[:space:]' ' ' | tr -d '%')]"
run "pnpm version '$NEW' --message $(printf '%q' "$BUMP_MSG")"

# The bump rewrites package.json — verify it survived before we build and ship
# from it (issue #40). Aborting here costs a `git reset`; shipping stripped
# metadata costs a release.
check_package_json "after version bump" || {
  echo "       Undo the local bump with: git tag -d $TAG && git reset --hard HEAD~1" >&2
  exit 1
}

# From here on, every exit path — including a `set -e` abort inside the build —
# passes through the integrity check on its way out (see F3 rationale above).
trap _pkg_check_on_exit EXIT

# ------------------------------------------------------------ build AppImage ---
if [ "$CI_ONLY" = 0 ]; then
  say "Build AppImage (local)"
  APPIMAGE="release/Orchestra.AppImage"
  if ! run "pnpm run build"; then
    echo "error: build failed. Undo the local bump with:" >&2
    echo "    git tag -d $TAG && git reset --hard HEAD~1" >&2
    exit 1
  fi
  if [ "$DRY_RUN" != "1" ] && [ ! -f "$APPIMAGE" ]; then
    echo "error: build did not produce $APPIMAGE" >&2
    echo "  undo the bump with: git tag -d $TAG && git reset --hard HEAD~1" >&2
    exit 1
  fi

  # --install: atomically swap the launcher's AppImage with the fresh build.
  # cp to a temp file in the destination dir (same filesystem → rename is
  # atomic), then mv over the target, so a running instance is never left
  # reading a half-written binary.
  if [ "$INSTALL" = 1 ]; then
    say "Install local build → $INSTALL_PATH"
    run "cp '$APPIMAGE' '$INSTALL_PATH.tmp'"
    run "chmod +x '$INSTALL_PATH.tmp'"
    # The running Orchestra watches its AppImage and says « Nouvelle version installée (vX) — Relancer ». The version rides a
    # sidecar `<version> <inode> <size>` of the file it describes: written BEFORE the swap from the tmp file (a rename keeps the
    # inode), so the app never pairs a new binary with an old number (src/shared/app-update.ts parseVersionSidecar).
    run "printf '%s %s %s\\n' '$NEW' \"\$(stat -c %i '$INSTALL_PATH.tmp')\" \"\$(stat -c %s '$INSTALL_PATH.tmp')\" > '$INSTALL_PATH.version.tmp' && mv -f '$INSTALL_PATH.version.tmp' '$INSTALL_PATH.version'"
    run "mv -f '$INSTALL_PATH.tmp' '$INSTALL_PATH'"
    # Launchers (rofi, GNOME, …) resolve the desktop entry's `Icon=orchestra`
    # through the XDG icon theme, not the AppImage's embedded icon — install it
    # into the user's hicolor theme so the entry actually shows the logo.
    ICON_DIR="$HOME/.local/share/icons/hicolor"
    run "mkdir -p '$ICON_DIR/512x512/apps' '$ICON_DIR/scalable/apps'"
    run "cp build/icon.png '$ICON_DIR/512x512/apps/orchestra.png'"
    run "cp build/icon.svg '$ICON_DIR/scalable/apps/orchestra.svg'"
    [ "$DRY_RUN" = "1" ] || echo "  installed — relaunch Orchestra to pick up $NEW"
  fi

else
  say "Skipping local build (--ci-only mode)"
fi

# ------------------------------------------------------ push commit + tag ---
say "Push $BRANCH + $TAG"
run "git push --follow-tags origin '$BRANCH'"

# ----------------------------------------------- advance master (post-bump) ---
# Carry the version-bump commit onto master so master, the released branch, and
# the v* tag all point at the same commit. Still a fast-forward (HEAD is now the
# bump commit, one ahead of where we left master pre-bump).
if [ "$TO_MASTER" = 1 ]; then
  say "Advance origin/master → $TAG bump commit (--to-master)"
  run "git push origin HEAD:master"
fi

# ----------------------------------------------------- publish GitHub release ---
if [ "$CI_ONLY" = 0 ]; then
  say "Publish GitHub release $TAG (local build)"
  APPIMAGE="release/Orchestra.AppImage"
  ASSETS="$APPIMAGE"
  # electron-builder also emits the auto-update manifest; ship it if present.
  [ -f release/latest-linux.yml ] && ASSETS="$ASSETS release/latest-linux.yml"
  # Use a hand-written description if given, else fall back to gh's commit list.
  # #207: a gate bypass is appended to a COPY of the notes (gh prepends a supplied body to generated ones).
  if [ "$SKIP_GATE" = 1 ] && [ "$DRY_RUN" != 1 ]; then
    GATE_NOTES="$(mktemp "${TMPDIR:-/tmp}/release-notes.XXXXXX")"
    { [ -z "$NOTES_FILE" ] || cat "$NOTES_FILE"; rg_bypass_record "$SKIP_GATE_REASON"; } > "$GATE_NOTES"
    if [ -n "$NOTES_FILE" ]; then NOTES_OPT="--notes-file '$GATE_NOTES'"
    else NOTES_OPT="--generate-notes --notes-file '$GATE_NOTES'"; fi
  elif [ -n "$NOTES_FILE" ]; then
    NOTES_OPT="--notes-file '$NOTES_FILE'"
  else
    NOTES_OPT="--generate-notes"
  fi
  run "gh release create '$TAG' --title '$TAG' $NOTES_OPT $ASSETS"
  say "Released $TAG ✅"
  echo "  GitHub Actions will add x64 and arm64 AppImages shortly."
else
  say "Tag pushed — GitHub Actions will build and publish release"
  echo "  Monitor: https://github.com/lcsmas/orchestra/actions"
fi

# A gate whose run had no mutant rigs (a ci.yml dispatch since #820, or a reused pull_request run): run them on the released tag; red => pre-release + ci-mutants issue (mutants.yml, release_tag).
if [ "${MUTANTS_AFTER:-0}" = 1 ]; then
  say "Mutant rigs on $TAG (mutants.yml release_tag)"
  run "gh workflow run mutants.yml --ref '$TAG' -f release_tag='$TAG'"
fi

# ------------------------------------------------ package.json integrity (end) ---
# Both #40 sightings were noticed only AFTER release.sh had exited, so this is
# the window that actually caught them. The release itself is already published
# at this point — this does not unship anything, it tells you the worktree needs
# restoring instead of leaving you to discover it when the next `pnpm run` fails.
say "Verify package.json integrity"
_PKG_CHECKED_AT_END=1          # the EXIT trap must not re-run this check
if ! check_package_json "end of release"; then
  echo "       The release itself completed; only the working tree is affected." >&2
  exit 1
fi

if [ "$DRY_RUN" = "1" ]; then echo "(dry run — nothing was changed)"; fi
