import { GRAMMAR_NOTICE } from '../shared/cli-verb-routes.ts';
import { brokeFlag } from '../shared/feature-report.ts';
import path from 'node:path';
import { erroredInfoOf } from './turn-error-retry';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rm, appendFile, readdir, rename, cp, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { platform, orchestraHome } from './platform';
import { store } from './store';
import { hasSessionKey, forgetSessionKey, sessionKeys } from './session-identity-host.ts';
import { decideSpawnProfile } from '../shared/spawn-profile.ts';
import { effectiveProfileId } from '../shared/browser-profile.ts';
import { allowKeeperLaunch, forbidKeeperLaunch, keeperSocketPath, killKeeper, killKeeperIf, killKeeperTree, readTrackedKeeperPid, snapshotKeeperTree } from './keeper-client';
import { dockerApiForMember } from './docker-api';
import { cleanupDockerApi, removeWorkspaceContainers } from './docker-cleanup';
import { cleanupReportIsNoteworthy, formatCleanupReport, type DockerCleanupReport } from '../shared/docker-cleanup';
import { stopMemberScopeIfAny } from './scope-stop-host';
import { removeAgentTmpDir } from './agent-tmpdir';
import {
  sdkDeliver,
  sdkDeliverConfirmed,
  sdkStartAndDeliver,
  sdkStartAndDeliverResult,
  sdkAwaitFirstTurn,
  type SdkStartResult,
  sdkStopIfLive,
  sdkSessionLive,
} from './sdk-delivery';
import { ensureWorkspaceGitIdentity } from './git-identity';
import {
  createWorktree,
  detectDefaultBranch,
  detectRemoteUrl,
  getCurrentBranch,
  isGitRepo,
  listBranches,
  getBranchDiffShortstat,
  listUnmergedCommits,
  listWorktreePaths,
  removeWorktree,
  renameWorktreeBranch,
  switchWorktreeBranch,
} from './git';
import { clearScrollback } from './pty';
import { expandConfigDir, planAccountMigration, scratchDefaultAccountId } from '../shared/accounts';
import { loginFailureHint, resolveChildAccount } from '../shared/spawn-account';
import { sanitizeStatusText } from '../shared/status-text.ts';
import { owesOpeningTask } from '../shared/opening-task.ts';
import { HOME_ROOT_GUARD_MATCHER, HOME_ROOT_GUARD_SCRIPT } from '../shared/home-root-guard.ts';
import { HOOK_ROLE_GUARD_CMD, ROLE_GUARD_MATCHER, ROLE_GUARD_SCRIPT } from '../shared/role-guard.ts';
import { writeRoleSentinel } from './role-sentinel';
import { HOOK_SUBAGENT_MODEL_CMD, SUBAGENT_MODEL_GUARD_SCRIPT, SUBAGENT_MODEL_MATCHER, subagentModelWiring } from '../shared/subagent-model-guard.ts';
import { writeSubagentModelSentinel } from './subagent-model-sentinel';
import { TMP_GUARD_MATCHER, TMP_GUARD_SCRIPT } from '../shared/tmp-guard.ts';
import { BROWSER_SKILL, BROWSER_SKILL_NAME } from '../shared/browser-skill.ts';
import { VERIFIED_FANOUT_SKILL, VERIFIED_FANOUT_SKILL_TEMPLATE } from '../shared/verified-fanout-skill.ts';
import { DEFAULT_SWITCHES, switchesForRun, switchesStamp } from '../shared/fanout-state.ts';
import { handSpawnRefusalFor } from '../shared/fanout-start.ts';
import { readLoopState } from '../shared/fanout-loop-side.ts';
import { VERIFIED_FANOUT_FILES, VERIFIED_FANOUT_V2_REFERENCES } from '../shared/verified-fanout-files.ts';
import { installVerifiedFanoutSkill, removeVerifiedFanoutSkill } from './verified-fanout-install.ts';
import { installFanoutRoleFiles } from './verified-fanout-install.ts';
import { isLoopRun } from '../shared/fanout-member.ts';
import { FANOUT_POINTER } from '../shared/loop-member-skills.ts';
import { FANOUT_RUN_SKILL, FANOUT_RUN_SKILL_NAME } from '../shared/fanout-run-skill.ts';
import { FANOUT_REVIEWER_SKILL_TEMPLATE } from '../shared/fanout-reviewer-skill.ts';
import { FANOUT_IMPLEMENTER_SKILL_TEMPLATE } from '../shared/fanout-implementer-skill.ts';
import { FANOUT_LOOP_IMPLEMENTER_TEMPLATE, FANOUT_LOOP_REVIEWER_TEMPLATE } from '../shared/fanout-loop-roles.ts';
import { blocHtmlInstructionScript } from '../shared/bloc-html-instruction.ts';
import { slackLinkedThreadInstructionScript } from '../shared/slack-linked-thread-instruction.ts';
import { slackListeningRulesScript } from '../shared/slack-listening-rules.ts';
import { closeSlackListeningsOf } from './slack-listening.ts';
import { settleWorkspaceWaits } from './human-waits.ts';
import { DEFAULT_BUS_SWITCHES, busSwitchNotice, busSwitchNoticeDecision, mechanismFromWire, serializeSwitches } from '../shared/bus-switches.ts';
import { anyChildLive } from '../shared/refreeze-liveness.ts';
import {
  getBus,
  send as sendBus,
  bumpCoordinatorGeneration,
  expireOrphanedAsks,
} from './bus.ts';
import {
  runFlags,
  startRun,
  getRun,
  busSwitch,
  refreezeRun,
  refreezeMissionRun,
  refreezeOneSwitch,
  type RefreezeOneSwitchOutcome,
  type RefreezeMissionOutcome,
} from './bus-runs.ts';
import { decideMessageChannel } from '../shared/message-channel-gate.ts';
import { sandboxPausedMessage } from '../shared/sandbox-pause.ts';
import { dispatchNoAgentStart, stopNoAgentCommand } from './noagent.ts';
import { runCommandRefusal } from '../shared/noagent.ts';
import { pauseRefusal } from './pause-gate.ts';
import { activePauseFor } from './bus-pause.ts';
import { admissionGate, dropHeldStart, dropWakeSite, heldStartFor, type HeldStartKind } from './admission.ts';
import { isSleeping, wakeHeldForMemory } from './admission-wake';
import { decideAdmissionReport, heldPhrase } from '../shared/admission.ts';
import type { PauseOrigin } from '../shared/bus-pause.ts';
import {
  ACCOUNT_DEFAULT_MODEL,
  isValidModelArg,
  modelForNewWorkspace,
  type ModelDefaultKind,
} from '../shared/model-defaults.ts';
import { effortForNewWorkspace, parseEffortArg } from '../shared/effort-defaults.ts';
import { getLiveSwitches } from './bus-settings.ts';
import {
  computeAnchorInfo,
  maybeStartRunAtAnchor,
  startRunsForParentless,
  startRunsForOwners,
  ownerToMark,
  runAnchorProbe,
  shouldBumpCoordinatorGeneration,
  type AnchorInfo,
} from './bus-run-anchor.ts';
import { closeRunsCoordinatedBy, reopenRunsCoordinatedBy, reopenRunsById, reconcileRunClosureFromStore } from './bus-run-close.ts';
import { decideAttachTarget } from '../shared/attach-target.ts';
import { forwardMailToOthers, moveRefusalFor, relatedRunsOf, rederiveRunOnBus, runClosedAt } from './bus-reparent-run.ts';
import {
  decideReparentAction,
  type ReparentCandidate,
} from '../shared/reparent-run.ts';
import type { BusStaleRunView } from '../shared/bus-view.ts';
import { recordPhaseChange } from './bus-liveness.ts';
import { phaseChanged } from '../shared/bus-liveness.ts';
import {
  resolveDirectChildTargets,
  normalizeExplicitTargets,
  deliverToTargets,
} from '../shared/broadcast-targets.ts';
import { workspaceDisplayName } from '../shared/workspace-name.ts';
import { createKeyedLock } from '../shared/keyed-lock.ts';
import { freeBranchSlot, type BranchSlotOptions } from '../shared/branch-slots.ts';
import {
  MAX_AUTO_RENAMES,
  NAME_CONVENTION,
  checkSpawnName,
  decideRename,
  initialNaming,
  namerName,
  pinAdvancesGate,
  pinFields,
  sanitizeBranchName,
  type RenamePin,
} from '../shared/naming-policy.ts';
import { resolveSpawnRoleDefaults } from '../shared/fleet-roles.ts';
import { loadRoleConfig } from './fleet-roles-config.ts';
import { formerBranchPatch } from '../shared/former-branch.ts';
import { SPACE_NAME_MAX, TICKET_ID_SHAPE, checkSpaceName } from '../shared/space-name.ts';
import { syncAccountInheritance } from './account-inherit';
import { sameDir } from './same-dir.ts';
import { moveProjectTranscripts, type MoveReport } from './transcript-move.ts';
import { refreshAccountsNow } from './account-usage';
import { pauseAutoOnMigrate } from './pause-auto-host';
import { buildScriptEnv, runOneShot, setupLogPath, archiveLogPath } from './scripts';
import { log } from './logger';
import { ensureOwedDispatch, recordSpawnDispatch, startAfterDispatch } from './spawn-dispatch.ts';
import { formatPeerMessage, type PeerOrigin } from '../shared/peer-messages.ts';
import { INBOX_DELIMITER, sanitizeInboxBody } from '../shared/inbox-blocks.ts';
import { appendInboxBlock } from './inbox-write.ts';
import { reportedDeliveryFor, requiresInboxFallback } from '../shared/delivery-status.ts';
import { forgetWorkspaceProbes } from './activity';
import { clearHibernated } from './hibernation.ts';
import { forgetHibernationActivity } from './hibernation-activity.ts';
import { destroyPanel as destroyBrowserPanel } from './browser-panel';
import type { Account, AgentImage, CreateWorkspaceInput, RepoEntry, Workspace, WorkspaceStatus } from '../shared/types';
import { isScratchLike } from '../shared/types';
import { coordinates, coordinatorOf, coordinatorRoleOf, coordinatorSentinelWanted, isCoordinatorKind, isTopLevel, memberRunOf, roleOf, runIdOf, type RolePosition, COORDINATOR_HOOK_GATE, COORDINATOR_SENTINEL_FILE } from '../shared/run-position';
import { isAgentSpawned } from '../shared/worker-release.ts';
import { parseBtrfsDuSizes, parseDuSizes, type WorktreeSizes } from '../shared/worktree-sizes';

const ORCHESTRA_ROOT = path.join(os.homedir(), '.orchestra', 'worktrees');
// Scratch sessions live OUTSIDE the worktrees root so the orphan-pruner (which
// reconciles ORCHESTRA_ROOT against git's worktree registry) and the `du` size
// pass never touch them — neither is git-backed.
const SCRATCH_ROOT = path.join(os.homedir(), '.orchestra', 'scratch');

const execFileP = promisify(execFile);

/** The {@link Account} a workspace is pinned to, or undefined (no pin / dangling). */
export function workspaceAccount(ws: Workspace): Account | undefined {
  if (!ws.accountId) return undefined;
  return store.accounts.find((a) => a.id === ws.accountId);
}

/** The expanded `CLAUDE_CONFIG_DIR` for the account a workspace logs in as, or
 * '' when there is none (→ Orchestra's default login). Driven SOLELY by the
 * workspace's PINNED `accountId` (snapshotted at creation), never the repo's
 * current account: Claude Code keeps a workspace's conversation inside the dir
 * it was born in, so reassigning the repo's account must not redirect an
 * existing workspace to a different dir (that yields "No conversation found to
 * continue"). A workspace created before pinning has no `accountId`, so it
 * correctly resolves to '' → the default `~/.claude`, which is exactly where
 * its conversation already lives. Pure path expansion — no secret involved.
 * Exported for the sandbox import (it packs this dir's login/config into the
 * payload so the container agent runs as the same account). */
export function workspaceAccountConfigDir(ws: Workspace, _repo: RepoEntry | undefined): string {
  const account = workspaceAccount(ws);
  if (!account) return '';
  return expandConfigDir(account.configDir, os.homedir(), process.env);
}

/** Claude Code stores each conversation under
 * `<configDir>/projects/<mangled-cwd>/<sessionId>.jsonl`, where the cwd is
 * mangled by replacing every non-alphanumeric character with '-'. Exported for
 * the structured view's history backfill (agent-sdk.ts sdkHistory). */
export function mangleProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * On-disk size of every workspace's worktree, keyed by workspace id (bytes).
 * Two scanners, probed at runtime:
 *
 *  - btrfs (the typical Linux setup): one `btrfs filesystem du -s --raw` pass
 *    over every worktree under ORCHESTRA_ROOT, reporting EXCLUSIVE bytes —
 *    what deleting the worktree would actually reclaim. pnpm reflink-clones
 *    packages from its store on btrfs, so worktrees share nearly all of
 *    `node_modules` at the extent level: a worktree that *looks* like 580 MB
 *    is typically ~2 MB exclusive. Apparent size wildly overstates usage and
 *    scared users; exclusive is the honest number.
 *  - fallback (non-btrfs fs, missing btrfs-progs, macOS): a single
 *    `du -k --max-depth=1` pass over the root — apparent size, as before.
 *
 * Off the hot stats poll by design, and TTL-cached on top: `du` gets a warm
 * page-cache discount but the btrfs pass walks extent info via ioctls and
 * costs ~7s EVERY time, so exclusive results are served from cache for
 * SIZES_TTL_MS. The cache keys on the worktree-path set, so workspace
 * add/remove invalidates it immediately.
 */
const SIZES_TTL_MS = 120_000;

// In-flight scan, if any. A pass takes seconds; without this guard a burst of
// size refreshes (e.g. many workspaces added/removed in quick succession)
// could stack several overlapping full-tree scans, each thrashing the disk
// and starving everything else. Concurrent callers share one scan.
let sizesInFlight: Promise<WorktreeSizes> | null = null;
// null = not probed yet; false = the btrfs scanner is unusable this session
// (non-btrfs filesystem or no btrfs binary) — don't re-pay a failed probe on
// every poll.
let btrfsUsable: boolean | null = null;
let sizesCache: { at: number; key: string; result: WorktreeSizes } | null = null;

export function getWorktreeSizes(): Promise<WorktreeSizes> {
  const key = store.workspaces.map((w) => w.worktreePath).sort().join('\n');
  // Only exclusive (btrfs) results are worth caching — the `du` fallback rides
  // the page cache and keeps its original recompute-every-call behavior.
  if (
    sizesCache &&
    sizesCache.result.exclusive &&
    sizesCache.key === key &&
    Date.now() - sizesCache.at < SIZES_TTL_MS
  ) {
    return Promise.resolve(sizesCache.result);
  }
  if (sizesInFlight) return sizesInFlight;
  sizesInFlight = computeWorktreeSizes()
    .then((result) => {
      sizesCache = { at: Date.now(), key, result };
      return result;
    })
    .finally(() => {
      sizesInFlight = null;
    });
  return sizesInFlight;
}

async function computeWorktreeSizes(): Promise<WorktreeSizes> {
  if (btrfsUsable !== false) {
    // Scan every child of the worktrees root — same coverage as the du pass
    // (orphaned/untracked worktrees included, scratch dirs excluded since they
    // live outside ORCHESTRA_ROOT). Exclusive bytes are backref-global, so a
    // narrower set would report the same numbers; matching du's coverage just
    // keeps the two scanners interchangeable.
    let targets: string[] = [];
    try {
      targets = (await readdir(ORCHESTRA_ROOT, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => path.join(ORCHESTRA_ROOT, e.name));
    } catch {
      /* root missing (fresh install) — fall through to du, which no-ops too */
    }
    if (targets.length > 0) {
      let out = '';
      try {
        ({ stdout: out } = await execFileP('btrfs', ['filesystem', 'du', '-s', '--raw', ...targets]));
      } catch (e) {
        // Non-zero exit still prints the surviving entries (a path can vanish
        // mid-scan) — salvage stdout; on ENOENT/non-btrfs it stays empty.
        out = (e as { stdout?: string }).stdout ?? '';
      }
      const byPath = parseBtrfsDuSizes(out);
      if (byPath.size > 0) {
        btrfsUsable = true;
        return { sizes: mapToWorkspaceIds(byPath), exclusive: true };
      }
      btrfsUsable = false;
    }
  }
  let out = '';
  try {
    // `-s` conflicts with `--max-depth`, so list children with `-k` (KiB).
    ({ stdout: out } = await execFileP('du', ['-k', '--max-depth=1', ORCHESTRA_ROOT]));
  } catch (e) {
    // `du` exits non-zero if an entry vanishes mid-scan but still prints the
    // rest on stdout — salvage whatever it managed to emit.
    out = (e as { stdout?: string }).stdout ?? '';
  }
  return { sizes: mapToWorkspaceIds(parseDuSizes(out)), exclusive: false };
}

function mapToWorkspaceIds(byPath: Map<string, number>): Record<string, number> {
  const sizes: Record<string, number> = {};
  for (const ws of store.workspaces) {
    const bytes = byPath.get(ws.worktreePath);
    if (bytes != null) sizes[ws.id] = bytes;
  }
  return sizes;
}

const ADJECTIVES = [
  'brave', 'calm', 'clever', 'cosmic', 'crimson', 'curious', 'daring', 'electric',
  'fuzzy', 'gentle', 'golden', 'happy', 'humble', 'jolly', 'lucky', 'lunar',
  'merry', 'nimble', 'noble', 'quiet', 'radiant', 'rapid', 'silent', 'silver',
  'solar', 'spicy', 'stellar', 'sunny', 'swift', 'tidy', 'vivid', 'witty',
];
const NOUNS = [
  'otter', 'falcon', 'badger', 'heron', 'fox', 'panda', 'koala', 'lynx',
  'raven', 'sparrow', 'orca', 'beetle', 'moth', 'cedar', 'maple', 'willow',
  'pine', 'aspen', 'ember', 'comet', 'nebula', 'quasar', 'river', 'canyon',
  'harbor', 'meadow', 'forest', 'valley', 'breeze', 'spark', 'horizon', 'summit',
];

function randomBranchName(): string {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  return `${adj}-${noun}`;
}

export async function ensureRoot() {
  if (!existsSync(ORCHESTRA_ROOT)) await mkdir(ORCHESTRA_ROOT, { recursive: true });
}

/** Per-repo serialisation of the branch NAME pick (see createWorkspace) — short: one `git branch` listing + a reservation, never a checkout. */
const branchAllocation = createKeyedLock();
/** Names picked by creations whose `git worktree add` has not finished, per repo: the next pick sees them as taken. */
const reservedBranches = new Map<string, Set<string>>();

export async function createWorkspace(
  input: CreateWorkspaceInput,
  /** Which default model the workspace takes when `input.model` is absent:
   *  'spawned' only for `orchestra spawn` by an agent (see dispatchSpawnRequest). */
  defaultKind: ModelDefaultKind = 'workspace',
  /** #382: `namedBy` = the id of the agent that NAMED this workspace at `orchestra spawn --name` (→ `namedByParent`). Absent → today's record.
   *  `exactName` = the agent route: when the requested name and all its suffixes are taken, REFUSE instead of falling back to a random branch. */
  naming?: { spaceName?: string; ticket?: string; namedBy?: string; exactName?: boolean; /** #587 PR B: a respawn on the ticket's branch — the requested name IS the existing branch (no suffix pick). Set only by `fanout start`. */ reuseBranch?: boolean; /** #612: a no-agent workspace — `orchestra workspace spawn --no-agent --run-command`. Main-side only (never a renderer field). */ noAgent?: { runCommand: string }; /** #850: a Slack demande's workspace (a fil lié) — carries the `orchestra slack reply` session notice from its first start. */ slackFilLie?: boolean },
): Promise<Workspace> {
  await ensureRoot();
  // REJECT a falsy repoPath before anything touches git. This is the durable
  // guard for a whole failure class, not defensive noise — `simpleGit('')` does
  // NOT throw on an empty baseDir, it silently falls back to `process.cwd()`.
  // Measured both arms: OUTSIDE a git repo it fails with "fatal: not a git
  // repository"; INSIDE one it resolves to the cwd's toplevel and returned a
  // real worktree path. So an empty `repoPath` reaching `createWorktree`
  // (`:372` → `git.ts:144`) would create a REAL branch and worktree inside
  // whatever repo the Electron process happened to be launched from — silent
  // writes to an unrelated repo, which is far worse than a visible failure.
  // `path.basename('')` is also `''` (measured), so the worktree would be named
  // `--<id8>`, giving no clue where it came from.
  //
  // Found via #38: a malformed store record produced a repo-less sidebar
  // section whose "+" button called through here with `repoPath: ''`. Guarding
  // at the UI would fix that one caller; guarding HERE fixes every caller,
  // including IPC (`api-handlers.ts:618`) and any future one.
  if (!input.repoPath) {
    throw new Error(
      'createWorkspace: repoPath is required — refusing to create a worktree with an empty repo path ' +
        '(git would silently resolve it against the current working directory)',
    );
  }
  const id = randomUUID();
  const repoName = path.basename(input.repoPath);
  const repo = store.repos.find((r) => r.path === input.repoPath);
  // #480: the ONE decision of a child's account (explicit > caller's > repo's > default) — before any worktree exists, so a refusal creates nothing.
  const childAccount = resolveChildAccount({
    explicit: input.account,
    callerAccountId: input.accountFrom ? store.getWorkspace(input.accountFrom)?.accountId : undefined,
    repoAccountId: repo?.accountId,
    accounts: store.accounts,
  });
  if (!childAccount.ok) throw new Error(childAccount.error);
  const baseBranch = input.baseBranch || repo?.defaultBranch || 'main';
  // An explicit branch name is sanitized and deduped the same way a rename is,
  // so a caller-supplied name (today: a ticket's key-first branch) can never
  // fail creation on a collision — it suffixes, matching `freeBranchName`'s
  // contract everywhere else. Falling back to the random name keeps every
  // existing caller byte-identical.
  const requested = input.branch ? sanitizeBranchName(input.branch) : '';
  const agent = input.agent ?? 'claude';
  // #382: "pick a free name" is serialised per repo AND the pick is RESERVED until the branch exists, so parallel spawns of one name (a `review-<x>`
  // fan-out) get distinct names instead of dying on git's "already exists" — while the slow part, `git worktree add`, stays parallel (a lock around
  // the checkout would serialise a fan-out and let one hung checkout block every spawn in the repo). Keyed on the REAL path: a repo registered under
  // two spellings (symlink) is still one repo.
  const repoKey = await realpath(input.repoPath).catch(() => input.repoPath);
  let reserved = reservedBranches.get(repoKey);
  if (!reserved) reservedBranches.set(repoKey, (reserved = new Set()));
  const taken = reserved;
  const branch = await branchAllocation.run(repoKey, async () => {
    // No `current` branch to exempt — nothing exists yet — so pass ''.
    // `new Set(taken)` is a SNAPSHOT taken BEFORE the listing's await: any in-flight name is in the snapshot or already in the listing. Passing the live
    // set instead lets a creation that finishes DURING the listing delete its reservation before this pick reads it, while the listing predates its branch.
    const free = requested && naming?.reuseBranch ? requested : requested ? await freeBranchName(input.repoPath, requested, '', { reserved: new Set(taken), avoidFolders: naming?.exactName === true }) : '';
    if (requested && !free && naming?.exactName) {
      // Every other caller keeps the random fallback (pinned-Linear, accès mobile); an AGENT's name is its human label — never silently swapped.
      throw new Error(`refusing to spawn: the name "${requested}" and all its suffixes (-2 … -99) are taken — pick another name. Nothing was created.`);
    }
    // The random fallback goes through the SAME picker: a bare random 'adjective-noun' (32×32 names) collided with an existing branch → `fatal: 'x' is already used by worktree` (#780: red in CI twice).
    const chosen = free || (await freeBranchName(input.repoPath, randomBranchName(), '', { reserved: new Set(taken) })) || randomBranchName();
    taken.add(chosen); // visible to the next pick BEFORE the lock is released
    return chosen;
  });
  const safeBranch = branch.replace(/[^a-zA-Z0-9._-]/g, '-');
  const worktreePath = path.join(ORCHESTRA_ROOT, `${repoName}-${safeBranch}-${id.slice(0, 8)}`);

  log.info(`creating workspace ${branch} (repo=${repoName} base=${baseBranch})`);
  try {
    await createWorktree(input.repoPath, branch, baseBranch, worktreePath, naming?.reuseBranch ? { reuse: true } : undefined);
  } finally {
    taken.delete(branch); // created ⇒ git now holds the name; failed ⇒ the name is free again
  }
  await installOrchestraHooks(worktreePath);

  // Allocate a port up-front so it survives setup-script failure (the worktree
  // stays around on failure; we want the same port across retries).
  const port = store.allocatePort();
  const setupScript = store.getRepoScripts(input.repoPath).setup;
  const newEffort = input.effort ?? effortForNewWorkspace(store.getEffortDefaults(), defaultKind);

  const ws: Workspace = {
    id,
    name: `${repoName} · ${branch}`,
    repoPath: input.repoPath,
    worktreePath,
    branch,
    baseBranch,
    createdAt: Date.now(),
    status: 'idle',
    agent,
    lastTask: input.task,
    ...initialNaming({ namedBy: naming?.namedBy, ...(naming?.exactName ? { spawnName: branch } : {}) }), // #489: the agent route (exactName) freezes the name's role
    ...(naming?.spaceName ? { spaceName: naming.spaceName } : {}),
    ...(naming?.ticket ? { ticket: naming.ticket } : {}),
    // Pin the repo's currently-assigned account at creation. The agent's
    // conversation will live in that account's CLAUDE_CONFIG_DIR, so the
    // workspace must keep using it even if the repo's account changes later.
    ...(childAccount.accountId ? { accountId: childAccount.accountId } : {}),
    // Record the spawning orchestrator only when it still exists — a stale id
    // would render a child orphaned under a phantom parent in the sidebar.
    ...(input.parentId && store.getWorkspace(input.parentId)
      ? { parentId: input.parentId }
      : {}),
    port,
    setupStatus: setupScript ? 'pending' : 'ok',
    // Persist where the agent runs. Absent input → local (field left unset, the
    // default everywhere). Only a sandbox host is recorded explicitly.
    ...(input.host && input.host.kind !== 'local' ? { host: input.host } : {}),
    // Model pin: the explicit pick, else the default of its kind, FROZEN here so
    // a later settings change never moves an existing workspace.
    model: modelForNewWorkspace(input.model, store.getModelDefaults(), defaultKind),
    // Same for the reasoning effort; "model default" leaves `sdkEffort` unset.
    ...(newEffort ? { sdkEffort: newEffort } : {}),
    ...(naming?.noAgent ? { noAgent: true, runCommand: naming.noAgent.runCommand } : {}), // #612
    ...(naming?.slackFilLie ? { slackFilLie: true } : {}), // #850
  };
  await store.upsertWorkspace(ws);
  platform.broadcast('workspace:update', ws);
  // Push the workspace→account map right away — otherwise the new workspace's
  // account badge and usage bars read "default" until the next 30s poll tick,
  // even though the pin above is already in place.
  void refreshAccountsNow().catch(() => {});

  // Fire setup script asynchronously — don't block the create call. Renderer
  // sees `setupStatus: 'pending'` immediately and watches workspace:update for
  // the running → ok/failed transition.
  if (setupScript) {
    void runSetupScript(id).catch((e) => {
      /* runSetupScript already persists `failed`; just leave a trace. */
      log.warn(`setup script failed for ${branch}`, e);
    });
  }

  // #134 — start the bus run at this workspace's anchor + write the frozen switch
  // notice, at CREATION (the common chokepoint for EVERY spawn path, incl. the
  // default structured `sdkStartAndDeliver`). A
  // plain member under an orchestrator lazily creates the OPS run row here; a
  // plain standalone workspace no-ops. Best-effort, never blocks creation (D1).
  //
  // SKIPPED WHOLESALE for a sandbox workspace (review-F2 R3, LEAD D3): the bus is
  // the HOST's, and a remote member's run + notice belong to its container's bus,
  // not the host's — starting a host-side row here would leave an orphan run no
  // host member reads. Passing `remote` to the helper only suppressed the NOTICE,
  // not the run-start.
  const remote = input.host?.kind === 'sandbox';
  // #434: the FIRST spawn of an agent makes its parent the owner of a run — BEFORE the child's anchor resolves (the child is a member of it).
  if (!remote) await ensureParentOwnsRun(ws);
  if (!remote) await startBusRunAndWriteNotice(ws, remote);

  // No agent is started here: the SDK session starts lazily (first send / wake / spawn),
  // and the `lastTask` stored on the workspace is its opening turn.
  return ws;
}

/**
 * Create a scratch session: a throwaway, non-git working directory under
 * `~/.orchestra/scratch` with Claude Code's hooks installed, ready to spawn an
 * agent in. There is no repo, branch, worktree, diff, merge, or PR — just a
 * plain directory the agent works in. Used when the user wants to start coding
 * something without first wiring up a git repo.
 *
 * Reuses the same infrastructure as a normal workspace from the session-start
 * point on (the SDK session doesn't care whether the cwd is a git worktree).
 * `repoPath`/`baseBranch` are deliberately empty. `branchManuallySet` starts
 * false so the agent gets the auto-rename nudge and relabels the session to
 * reflect the work — same as a git workspace, except the "rename" is a pure
 * display relabel (see `renameWorkspaceBranch`'s scratch branch) since there's
 * no git branch behind it.
 */
/** Standing brief for an orchestrator session, injected on first launch as a
 * `--append-system-prompt` (silently — never a typed user turn, so the prompt
 * box stays clean). It frames the agent's job as delegation — every workspace
 * it spawns over the `/spawn` socket records this session as its `parentId`, so
 * the children nest under it in the sidebar. Kept short on purpose: the
 * spawn/peers/message command reference is already injected by the
 * session-start hooks. */
const ORCHESTRATOR_BRIEF_HEAD =
  "You are an orchestrator. Your job is to coordinate work across other agents rather than edit code yourself. " +
  "Break the user's goal into independent pieces and delegate each to a fresh worktree+agent with `orchestra workspace spawn` (see the orchestra-spawn skill). " +
  `Every spawn MUST carry \`--name\`: the child is named \`${NAME_CONVENTION}\` — you name it (the child is not asked to rename itself), no wave codes in the name. `;

/** The repo paragraph, which differs by sub-state: a repo-less coordinator must
 * name a repo on every spawn, while one that has adopted a repo inherits it and
 * can read its own checkout (docs, scripts, project skills). */
function orchestratorRepoParagraph(
  ws: Pick<Workspace, 'repoPath' | 'branch' | 'baseBranch'>,
): string {
  if (!ws.repoPath) {
    return 'You have no repo of your own, so every `orchestra workspace spawn` MUST pass an explicit `--repo <path>` naming a repo orchestra already knows about (and optionally `--base <branch>`). ';
  }
  const repoName = path.basename(ws.repoPath);
  return (
    `You own a checkout of the ${repoName} repo, on branch ${ws.branch}${ws.baseBranch ? ` (cut from ${ws.baseBranch})` : ''} — it is your working directory. ` +
    'READ it freely — its docs, notes, scripts and its git-tracked .claude/skills project skills are yours to use for planning and for briefing children, and they update with `git pull`. ' +
    'A bare `orchestra workspace spawn` INHERITS this repo, so you pass `--repo <path>` only when a child works in a DIFFERENT repo. ' +
    'Your checkout is for coordinating — reading, planning, and integration work that belongs to THIS branch. Delegate implementation to children rather than doing it here. '
  );
}

export function orchestratorBrief(
  ws: Pick<Workspace, 'repoPath' | 'branch' | 'baseBranch'>,
): string {
  return (
  ORCHESTRATOR_BRIEF_HEAD +
  orchestratorRepoParagraph(ws) +
  'Because THIS session is an orchestrator, spawn children WITHOUT `--detached` so they nest under you in the sidebar — `--detached` is only for spawning from a plain (non-orchestrator) scratch session and would pop the child out top-level. If a child was spawned detached by mistake, repair it with `orchestra workspace attach <child-id> ' +
  "<this-session's-id>`. " +
  'Track the agents you spawn with `orchestra workspace peers` (status + the one-line status note each child sets), and follow up with `orchestra bus send --type status --to <id> <text>` (the bus is the only channel between agents: `orchestra bus message` is refused and points at `orchestra bus send`; only `orchestra bus message --emergency <id> <text>` survives, to push text into a reader that no longer reads its mail). ' +
  'Child reporting is PULL-BASED: nothing auto-notifies you when a child makes progress or finishes — the harness Task/Agent auto-re-invoke applies only to harness subagents, never to `orchestra workspace spawn` peers, and the idle/waiting status in `orchestra workspace peers` is a between-tool-calls snapshot rather than a progress signal. So in EACH spawn prompt, instruct the child to report to you (`orchestra bus send --type status --to <your-id>`) on completion AND when it hits a blocking question; between those, poll it yourself with `orchestra workspace peers`. ' +
  'To stop or pause a wave or a fleet: `orchestra run pause` (soft) or `orchestra run pause --hard` — never a message asking it to stop. ' +
  "Follow-up work in an area a child agent already owns goes back to THAT child (`orchestra bus send`) — route it to the owner however small it looks. " +
  'For a milestone-sized piece that itself needs several agents, you may create a SUB-orchestrator: spawn it with a brief that tells it to delegate — the first agent it spawns makes it one (a role follows position in the tree, nothing to switch on), its branch becomes that milestone\'s integration branch and the agents IT spawns nest beneath it. Keep the tree shallow: at most one sub-orchestrator level. ' +
  spawnedModelBriefLine(store.getModelDefaults().spawned) +
  ' Do NOT downgrade implementation workers to save tokens — that trade is the user\'s call to make, not yours. Maintain a swarm FIELD GUIDE (see the orchestra-spawn skill) — a line-budgeted notes file injected into every child at session start — so conventions and pitfalls reach all siblings without per-child messages. ' +
  'Close the loop before reporting anything as done: a child\'s "done"/"merged" report is a claim, not a state — agents keep committing after they report. Every child must end in one of two EXPLICIT states: LANDED — run `orchestra workspace verify-landed <child-id> --into <branch-it-merged-into>` and require 0 unmerged commits — or INTENTIONALLY UNMERGED, for work whose brief said not to merge (a spike, an experiment, evidence-gathering); state that disposition when you close it. The only forbidden outcome is the silent third state: a child believed merged that isn\'t. ' +
  'Once you accept a child\'s `worker_done`, give it its Congé — `orchestra workspace release <child-id>`: the host archives it between turns, and a later `dispatch` brings it back. ' +
  'Start by asking the user what they want orchestrated and which repo(s) the work belongs in.'
  );
}

/** Create a non-git session under `~/.orchestra/scratch`. `kind` selects the
 * flavour: `'scratch'` is a blank throwaway; `'orchestrator'` is the same shell
 * but its agent is seeded with {@link ORCHESTRATOR_BRIEF} so it delegates. */
async function createScratchLikeWorkspace(
  kind: 'scratch' | 'orchestrator', // run-position: non-run — creation flavour type
): Promise<Workspace> {
  if (!existsSync(SCRATCH_ROOT)) await mkdir(SCRATCH_ROOT, { recursive: true });
  const id = randomUUID();
  const label = randomBranchName();
  const prefix = kind === 'orchestrator' ? 'orchestrator' : 'scratch'; // run-position: non-run — creation flavour of the repo-less session
  const worktreePath = path.join(SCRATCH_ROOT, `${prefix}-${label}-${id.slice(0, 8)}`);

  log.info(`creating ${kind} session ${label} (${id})`);
  await mkdir(worktreePath, { recursive: true });
  await installOrchestraHooks(worktreePath);
  // Sentinel for the orchestrator-instruction hook, so the standing delegation
  // reminder fires from the very first prompt (the env var lands at pty start).
  if (kind === 'orchestrator') await markOrchestratorWorktree(worktreePath); // run-position: non-run — creation flavour (sentinel write)

  const port = store.allocatePort();
  const ws: Workspace = {
    id,
    name: `${prefix} · ${label}`,
    kind,
    repoPath: '',
    worktreePath,
    branch: label,
    baseBranch: '',
    createdAt: Date.now(),
    status: 'idle',
    agent: 'claude',
    // An orchestrator's brief is injected silently as an appended system prompt
    // by the SDK session start (agent-sdk.ts) — NOT as a typed `lastTask` turn — so the session opens
    // with a clean prompt instead of a wall of pasted instructions.
    // Leave unlocked so ORCHESTRA_BRANCH_AUTO=1 and the rename nudge fires: the
    // agent relabels the session early, then refines the name once the work
    // scope is clear; after those two progressive auto-renames the nudge retires
    // (tracked via autoRenameCount + the .branch-renamed sentinel).
    ...initialNaming(),
    // No repo to take an account from — pin the account flagged as the scratch
    // default (if any) at creation, same lifetime rule as a repo workspace's
    // pin: the conversation lives in that account's CLAUDE_CONFIG_DIR, so the
    // session keeps it even if the flag moves later.
    ...(scratchDefaultAccountId(store.accounts)
      ? { accountId: scratchDefaultAccountId(store.accounts)! }
      : {}),
    port,
    // No repo → no setup script can be configured, so it is never "pending".
    setupStatus: 'ok',
  };
  await store.upsertWorkspace(ws);
  platform.broadcast('workspace:update', ws);
  // Same prompt map push as createWorkspace: without it the session's account
  // badge sits on stale data until the next poll tick.
  void refreshAccountsNow().catch(() => {});
  // #134 — a scratch ORCHESTRATOR is its own wave anchor, so start its run + write
  // the notice at creation.
  // A plain scratch (kind 'scratch') no-ops in maybeStartRunAtAnchor (not an
  // orchestrator). Best-effort (D1).
  await startBusRunAndWriteNotice(ws);
  return ws;
}

export function createScratchWorkspace(): Promise<Workspace> {
  return createScratchLikeWorkspace('scratch');
}

export function createOrchestratorWorkspace(): Promise<Workspace> {
  return createScratchLikeWorkspace('orchestrator'); // run-position: non-run — creation flavour
}

/** #437 — a run closes with its coordinator: archive / delete / orphan-prune close the runs `ids` coordinate; unarchive (and a
 *  session start of a live workspace) reopens them. Best-effort (D1): no bus or a throwing write is a log line, never a failure of
 *  the archive/delete — the app-start `reconcileRunClosureAtStart` repairs a dropped write. */
function closeRunsOf(ids: readonly string[]): string[] {
  const db = getBus();
  if (!db) return [];
  try {
    const closed = closeRunsCoordinatedBy(db, ids);
    if (closed.length) log.info(`bus: closed run(s) ${closed.join(', ')} (coordinator archived or deleted)`);
    return closed;
  } catch (e) {
    log.warn(`bus: failed to close the run(s) of ${ids.join(', ')}`, e);
    return [];
  }
}

/** #437: a failed delete's rollback — reopen only the run ids THIS call closed (an archived coordinator's run stays closed). */
function reopenRunIds(runIds: readonly string[]): void {
  const db = getBus();
  if (!db || runIds.length === 0) return;
  try {
    reopenRunsById(db, runIds);
  } catch (e) {
    log.warn(`bus: failed to reopen run(s) ${runIds.join(', ')}`, e);
  }
}

function reopenRunsOf(ids: readonly string[]): void {
  const db = getBus();
  if (!db) return;
  try {
    const reopened = reopenRunsCoordinatedBy(db, ids);
    if (reopened.length) log.info(`bus: reopened run(s) ${reopened.join(', ')} (coordinator unarchived)`);
  } catch (e) {
    log.warn(`bus: failed to reopen the run(s) of ${ids.join(', ')}`, e);
  }
}

/** #437 — app start: a run is closed iff its coordinator is archived or gone from the store (closes the runs of every already
 *  archived / deleted coordinator, reopens a closed run of a live one). Gated like the #433 sweep by the caller (`loadedFromDisk`). */
export function reconcileRunClosureAtStart(): { closed: string[]; reopened: string[] } {
  const db = getBus();
  if (!db) return { closed: [], reopened: [] };
  const r = reconcileRunClosureFromStore(db, (id) => store.getWorkspace(id), store.workspaces.length, (run) => { try { return readLoopState(orchestraHome(), run)?.loop.ended != null; } catch { return false; } }); // #788: a run the loop ended stays closed
  if (r.skipped) log.warn('bus: run closure reconcile skipped — the store holds 0 workspaces but the bus has open runs');
  if (r.closed.length || r.reopened.length) log.info(`bus: run closure reconciled — closed ${r.closed.length}, reopened ${r.reopened.length}`);
  return r;
}

/** #437 — a session START of a live workspace reopens a run of its own that an earlier archive closed (the unarchive reopen is
 *  best-effort), so a live coordinator never sits on a closed run. Best-effort, never throws. */
export function ensureRunOpen(ws: Workspace): void {
  if (!(store.getWorkspace(ws.id) ?? ws).archived) reopenRunsOf([ws.id]); // the STORE's word, not a stale object's: a concurrent archive must not be undone
}

/** Collect `id` plus every workspace transitively parented under it (children,
 *  grandchildren, …) so an orchestrator archives/unarchives as a whole tree. The
 *  root is always first; descendants follow in breadth-first order. Guards
 *  against a `parentId` cycle so a corrupt store can't spin here. */
function collectWorkspaceTree(id: string): Workspace[] {
  const root = store.getWorkspace(id);
  if (!root) return [];
  const collected: Workspace[] = [root];
  const seen = new Set<string>([id]);
  for (let i = 0; i < collected.length; i++) {
    const parent = collected[i];
    for (const w of store.workspaces) {
      if (w.parentId === parent.id && !seen.has(w.id)) {
        seen.add(w.id);
        collected.push(w);
      }
    }
  }
  return collected;
}

/** #350 — the Congé fields an archive writes. A pending Congé is carried out by a Congé's archive (`given` = the worker it names), cancelled
 *  by any other; a spawned descendant archived along with `given` is released by the same Congé, so a `dispatch` still reaches it. */
function workerReleaseAtArchive(ws: Workspace, given: Workspace | undefined, busSeq: () => number): Partial<Pick<Workspace, 'conge' | 'congeBusSeq'>> {
  const own = ws.conge;
  if (given?.conge && ws.id !== given.id && isAgentSpawned(ws)) {
    // released along: marked at the bus sequence of THIS archive — a dispatch sent before it brings nothing back
    return { conge: { ...(own?.outcome === 'pending' ? own : given.conge), outcome: 'archived' }, congeBusSeq: busSeq() };
  }
  if (!own) return {};
  return { conge: own.outcome === 'pending' ? { ...own, outcome: given ? 'archived' : 'cancelled' } : own, congeBusSeq: ws.congeBusSeq };
}

/** Archive a workspace — and, when it is an orchestrator, its whole subtree.
 *  A child archived on its own stays archived independently; unarchiving the
 *  parent later brings back every descendant that was live at archive time
 *  along with any that were archived while nested (see {@link unarchiveWorkspace}). */
export async function archiveWorkspace(id: string, opts: { byWorkerRelease?: { busSeq: () => number } } = {}): Promise<void> {
  const tree = collectWorkspaceTree(id);
  if (tree.length === 0) return;
  // #350: the Congé being carried out — every spawned worker archived along with it is released by it too.
  const given = opts.byWorkerRelease ? store.getWorkspace(id) : undefined;
  for (const ws of tree) {
    if (ws.archived) continue;
    forgetWorkspaceProbes(ws.id);
    log.info(`archiving workspace ${ws.branch} (${ws.id})`);
    // Soft archive: stop the agent session (below) but keep the
    // workspace record (flagged archived) and the worktree. The sidebar hides
    // archived workspaces from the main list and surfaces them under a
    // dedicated Archived section where they can be restored or hard-deleted.
    closeSlackListeningsOf(ws.id); // #1075: an archived workspace listens to nothing — BEFORE the stop, so no message wakes a session being torn down
    await stopNoAgentCommand(ws.id); // #612: its detached command is its only process — an archive stops it
    // Tear down the embedded browser panel as well. Its content is a native
    // WebContentsView composited ABOVE the renderer, so it is invisible to both
    // React and CSS: an archived workspace that still has one attached paints an
    // opaque rectangle over the app (a fresh view with no page loaded paints
    // BLACK). The renderer's BrowserPanel hides the view on unmount, but an
    // AGENT can open a panel (an `orchestra browser` call reaches ensureEndpoint
    // → ensurePanel) with no renderer component ever mounted, and in that case
    // nothing on the renderer side ever tears it down.
    destroyBrowserPanel(ws.id);
    // #327: an archive of a member WITH a kernel scope also stops its session + keeper (a descendant's too — the caller only stops the root's) and then everything it left in the scope.
    // A member without a scope: exactly as before (nothing is stopped here).
    const keeperBefore = readTrackedKeeperPid(ws.id);
    await stopMemberScopeIfAny(ws.id, 'workspace-archived', async () => {
      await sdkStopIfLive(ws.id).catch((e) => log.warn(`archive: session stop failed for ${ws.id}`, e));
      await killKeeperIf(ws.id, keeperBefore, 'workspace-archived').catch((e) => log.warn(`archive: keeper kill failed for ${ws.id}`, e));
    });
    const fresh = store.getWorkspace(ws.id); // read after the awaits above: a Congé given meanwhile is not lost
    const updated: Workspace = {
      ...ws,
      archived: true,
      archivedAt: Date.now(),
      status: 'stopped',
      ...workerReleaseAtArchive(fresh ?? ws, given, opts.byWorkerRelease?.busSeq ?? (() => 0)),
    };
    await store.upsertWorkspace(updated);
    closeRunsOf([ws.id]); // #437: the run this agent coordinates closes with it (every archived descendant's too — the loop covers the subtree)
    await settleWorkspaceWaits(ws.id, 'archived'); // #1135
    platform.broadcast('workspace:update', updated);
  }
}

/** Unarchive a workspace — and, when it is an orchestrator, its whole subtree,
 *  so restoring a coordinator brings its children back with it. */
export async function unarchiveWorkspace(id: string, opts: { alone?: boolean } = {}): Promise<void> {
  // #350 `alone`: a `dispatch` to a released worker brings back that worker, never its subtree.
  const tree = collectWorkspaceTree(id).filter((w) => !opts.alone || w.id === id);
  if (tree.length === 0) return;
  if (tree.some((w) => removingWorktrees.has(w.id))) throw new Error('cannot unarchive: the workspace is being deleted (its worktree is being removed)');
  for (const w of tree) unarchivePending.add(w.id); // #352: a guarded delete aborts, also for a descendant this loop has not reached yet
  try {
    for (const ws of tree) {
      if (!ws.archived) continue;
      const updated: Workspace = {
        ...ws,
        archived: false,
        archivedAt: undefined,
        status: 'idle',
        // #350: a restored worker's Congé is over, whoever restored it.
        ...(ws.conge && ws.conge.outcome !== 'cancelled' ? { conge: { ...ws.conge, outcome: 'cancelled' as const } } : {}),
      };
      await store.upsertWorkspace(updated);
      reopenRunsOf([ws.id]); // #437: unarchive REOPENS the same run (its id is the coordinator's workspace id); history, unread mail and switches kept
      await ensureWorkspaceGitIdentity(updated); // #513: a worktree archived before the pin (or edited meanwhile) gets it on restore; never throws
      platform.broadcast('workspace:update', updated);
    }
  } finally {
    for (const w of tree) unarchivePending.delete(w.id);
  }
}

/** #201: a delete stops the SDK session AND its keeper/CLI (awaited; killKeeper is a no-op when none
 *  exists, so hibernated/never-started rows pass). Best-effort — a failed stop never blocks a delete. */
async function stopStructuredSession(id: string): Promise<void> {
  forbidKeeperLaunch(id); // sync, before any await: a racing wake must not launch a keeper for a dying workspace
  const tree = snapshotKeeperTree(id); // BEFORE the stop: a delete (unlike a restart) also takes down the agent's background jobs
  await sdkStopIfLive(id).catch((e) => log.warn(`delete: session stop failed for ${id}`, e));
  await killKeeper(id, 'workspace-deleted').catch((e) => log.warn(`delete: killKeeper failed for ${id}`, e));
  await killKeeperTree(id, tree, 'workspace-deleted').catch((e) => log.warn(`delete: descendant sweep failed for ${id}`, e));
  await stopMemberScopeIfAny(id, 'workspace-deleted'); // #327: only a member WITH a kernel scope: its Reliquats killed by identity, then ITS units stopped (never another member's)
}

/** #378: before an operation MOVES an agent's files (adopt-repo, sandbox import/eject) stop its SDK session and WAIT until
 *  the keeper, the CLI and the agent's background jobs are gone — the agent PTY these moves used to stop no longer exists
 *  (ADR 0007), so without this a mid-turn agent kept writing during the move. Unlike a delete it forbids no launch (the next
 *  send restarts the session lazily) and it FAILS CLOSED: a session or keeper still alive afterwards throws, so the move never starts. */
export async function stopAgentSessionForMove(id: string, reason: string): Promise<void> {
  const tree = snapshotKeeperTree(id); // BEFORE the stop: an interrupted CLI orphans its background jobs
  await sdkStopIfLive(id);
  await killKeeper(id, reason); // a session that answered the interrupt closes gracefully on the keeper's own clock; this awaits the death
  await killKeeperTree(id, tree, reason);
  if (sdkSessionLive(id) || readTrackedKeeperPid(id) !== null) {
    throw new Error(`could not stop the agent session of ${id} — nothing was moved`);
  }
}

/** What a delete is asked beyond the default (#696). */
export interface DeleteOptions {
  /** Also remove the NAMED volumes the member's containers mounted (default: listed, kept). */
  removeNamedVolumes?: boolean;
  /** Receives what was removed Docker-side. */
  onDockerReport?: (r: DockerCleanupReport) => void;
  /** #352: a delete nobody asked for by name may be withdrawn. Asked when the agent's processes are `stopped` and again right before
   *  `removing` the directory; a sentence aborts (DeleteAbortedError, the workspace stays). An unarchive in that window aborts too. */
  guard?: (phase: 'stopped' | 'removing') => Promise<string | null>;
}

export class DeleteAbortedError extends Error {}

const unarchivePending = new Set<string>();
/** Guarded deletes past their last check: an unarchive is refused from here (it could not be honoured). */
const removingWorktrees = new Set<string>();

async function passDeleteGuard(id: string, opts: DeleteOptions, phase: 'stopped' | 'removing'): Promise<void> {
  if (!opts.guard) return;
  const why = (await opts.guard(phase)) ?? (unarchivePending.has(id) ? 'unarchived during the delete' : null);
  if (why) throw new DeleteAbortedError(why);
  if (phase === 'removing') removingWorktrees.add(id);
}

/** Tear down everything a delete owns EXCEPT the store record and the renderer
 *  broadcast: stop PTYs, run the archive script, remove the worktree/dir, drop
 *  scrollback + inbox. Split out so bulk delete can reap N worktrees and then
 *  do a SINGLE store write + a SINGLE broadcast, instead of paying a full
 *  serialized store.json rewrite and a renderer re-render per workspace. */
async function teardownWorkspace(ws: Workspace, opts: DeleteOptions = {}): Promise<void> {
  const id = ws.id;
  const dockerApi = dockerApiForMember(keeperSocketPath(id), cleanupDockerApi()); // resolved BEFORE the keeper dies: its relay's upstream sidecar goes with it
  dropHeldStart(id); // #286: a deleted workspace (single AND bulk delete) must not linger in `held starts:` nor keep the held line "non-empty"
  forgetWorkspaceProbes(id);
  forgetHibernationActivity(id);
  log.info(`deleting workspace ${ws.branch} (${id}) worktree=${ws.worktreePath}`);
  await stopStructuredSession(id);
  await passDeleteGuard(id, opts, 'stopped'); // #352: before anything of the workspace is destroyed
  // #696: the member's containers (stamped `orchestra.ws=<id>` by its relay) go with it, anonymous volumes included — after the stop so nothing new is created meanwhile, before the early returns so every kind is covered
  const docker = await removeWorkspaceContainers(dockerApi, id, { removeNamedVolumes: opts.removeNamedVolumes });
  if (cleanupReportIsNoteworthy(docker)) log.info(`delete ${id}: docker — ${formatCleanupReport(docker).join(' | ')}`);
  opts.onDockerReport?.(docker);
  // Hard delete: the agent session is stopped above; now the user's archive script (best-effort),
  // the git worktree and the leftover `logs/<id>.log` (the pre-#233 agent-PTY log — nothing writes it now). The archive script
  // runs BEFORE worktree removal so it can still see the files / cwd.
  await stopNoAgentCommand(id, 'deleted'); // #612: a no-agent workspace's detached command (no-op for any other)
  removeAgentTmpDir(id);
  destroyBrowserPanel(id); // #396: every delete path (socket `orchestra workspace delete`, bulk, repo removal) — its tabs and popup windows must not outlive it

  // Scratch sessions are a plain directory with no git worktree and no repo
  // (hence no archive script). Tear the directory down directly — confined to
  // SCRATCH_ROOT so a corrupt path can't `rm` outside our own dir. The
  // git-worktree path below would no-op anyway (removeWorktree on a
  // non-worktree throws and is swallowed), but this also skips the dead archive-
  // script lookup and makes the intent explicit. Orchestrators are scratch
  // sessions under the hood, so they tear down the same way.
  if (isScratchLike(ws)) {
    await passDeleteGuard(id, opts, 'removing');
    clearScrollback(id);
    await clearInbox(id);
    if (ws.worktreePath.startsWith(SCRATCH_ROOT + path.sep) && existsSync(ws.worktreePath)) {
      try {
        await rm(ws.worktreePath, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
    return;
  }

  // Sandbox-hosted: the checkout lives in the container (the local worktree
  // was retired at import time). There is nothing local to archive-script or
  // remove; the container keeps its copy — deleting the record only detaches
  // this Orchestra from it.
  if (ws.host?.kind === 'sandbox') {
    clearScrollback(id);
    await clearInbox(id);
    return;
  }

  const archiveScript = store.getRepoScripts(ws.repoPath).archive;
  if (archiveScript && existsSync(ws.worktreePath)) {
    try {
      await runOneShot({
        script: archiveScript,
        cwd: ws.worktreePath,
        env: buildScriptEnv(ws),
        logFile: archiveLogPath(id),
      });
    } catch {
      /* best-effort — never block deletion */
    }
  }

  await passDeleteGuard(id, opts, 'removing');
  clearScrollback(id);
  await clearInbox(id);
  try {
    await removeWorktree(ws.repoPath, ws.worktreePath);
  } catch {
    /* best-effort */
  }
}

/** #187: a deleted workspace can never answer, so its open asks/gates are
 *  eternal pending that re-wake the recipient forever. Expire them on delete.
 *  Tolerates `getBus() === null` (D1) — the boot backfill catches any it missed. */
function expireBusAsksForDeleted(id: string): void {
  const db = getBus();
  if (!db) return;
  try {
    expireOrphanedAsks(db, id);
  } catch (e) {
    log.warn(`bus: failed to expire orphaned asks for deleted workspace ${id}`, e);
  }
}

/** #286 Admission: tell a member's COORDINATOR (bus `escalation`, the same channel and `liveness` switch the boot-wedge escalation uses) that a
 *  start it was told was "accepted, held" did not start when released. No coordinator / no bus / switch OFF → a log line only (counted, not fired). */
export function reportAdmissionFailure(wsId: string, text: string): void {
  const ws = store.getWorkspace(wsId);
  const parent = ws ? coordinatorOf(ws, (id) => store.getWorkspace(id)) : undefined;
  const db = getBus();
  const runId = ws ? resolveWaveRunId(ws) : '';
  let on = false;
  if (db && ws && parent && !parent.archived) {
    try {
      on = busSwitch(db, runId, 'liveness');
    } catch (e) {
      log.warn(`admission: liveness switch read failed for ${wsId} — treating as OFF`, e);
    }
  }
  const d = decideAdmissionReport({ hasMember: !!ws, coordinatorLive: !!parent && !parent.archived, hasBus: !!db, switchOn: on });
  if (d.action === 'skip') {
    if (d.why === 'no-coordinator') log.warn(`admission: ${text} (no live coordinator to tell)`);
    else if (d.why === 'no-bus') log.warn(`admission: ${text} (no bus — coordinator ${parent?.id} not told)`);
    else log.info(`admission: would have told ${parent?.id} (liveness switch OFF — counted, not fired): ${text}`);
    return;
  }
  sendBus(db as NonNullable<typeof db>, { runId, sender: wsId, recipient: (parent as Workspace).id, kind: 'escalation', body: text });
  log.info(`admission: told coordinator ${(parent as Workspace).id} that ${wsId}'s released start did not start`);
}

export async function deleteWorkspace(id: string, opts: DeleteOptions = {}): Promise<void> {
  const ws = store.getWorkspace(id);
  if (!ws) return;
  const closedRuns = closeRunsOf([id]); // #437: first — mail to a coordinator being deleted is refused for the whole (slow) teardown
  try {
    await teardownWorkspace(ws, opts);
  } catch (e) {
    reopenRunIds(closedRuns); // #437: the delete failed — the workspace stays, so do the runs THIS call closed
    removingWorktrees.delete(id);
    if (e instanceof DeleteAbortedError) allowKeeperLaunch(id); // #352: it stays usable
    throw e;
  }
  await store.removeWorkspace(id);
  removingWorktrees.delete(id);
  await settleWorkspaceWaits(id, 'deleted'); // #1135
  closeSlackListeningsOf(id); // #1075
  expireBusAsksForDeleted(id);
  forgetSessionKey(id); // #379: a deleted workspace has no session to vouch for
  platform.broadcast('workspace:removed', id);
}

/** Bulk hard-delete. Reaps every worktree/dir up front (archive scripts and
 *  `git worktree remove` run per workspace, sequentially so disk I/O stays
 *  gentle), then collapses the bookkeeping into ONE store write and ONE
 *  renderer broadcast. Deleting N one-by-one otherwise cost N full serialized
 *  store.json rewrites and 2N renderer re-renders — the source of the app-wide
 *  jam when clearing dozens of archived workspaces at once. `onProgress` fires
 *  after each teardown so the UI can advance its bar. */
export async function deleteWorkspaces(
  ids: string[],
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const targets = ids.map((id) => store.getWorkspace(id)).filter((w): w is Workspace => !!w);
  const removed: string[] = [];
  let done = 0;
  // Tombstone EVERY id before the first (slow) teardown: a wake on B must not start a keeper while A tears down.
  for (const ws of targets) forbidKeeperLaunch(ws.id);
  const closedByCall = new Map<string, string[]>(); // coordinator id → the runs THIS call closed
  for (const w of targets) closedByCall.set(w.id, closeRunsOf([w.id])); // #437: every run these coordinate closes before the first (slow) teardown
  try {
    for (const ws of targets) {
      await teardownWorkspace(ws);
      removed.push(ws.id);
      onProgress?.(++done, targets.length);
    }
  } catch (e) {
    reopenRunIds(targets.filter((w) => !removed.includes(w.id)).flatMap((w) => closedByCall.get(w.id) ?? [])); // #437: the ones not torn down keep the runs THIS call closed
    throw e;
  }
  if (removed.length === 0) return;
  await store.removeWorkspaces(removed);
  for (const id of removed) {
    await settleWorkspaceWaits(id, 'deleted'); // #1135
    closeSlackListeningsOf(id); // #1075
    expireBusAsksForDeleted(id);
    forgetSessionKey(id); // #379
  }
  platform.broadcast('workspaces:removed', removed);
}

/** Reconcile the store against git's worktree registry and drop any workspace
 *  whose worktree was deleted out-of-band — `git worktree remove`, a manual
 *  `rm`, or a post-merge cleanup. Each orchestra workspace owns exactly one
 *  git worktree; once git no longer tracks that path the workspace is dead:
 *  its terminal, diff, and merge views all operate on a directory that is no
 *  longer a working tree, so the row just lingers showing a ~12 KB husk (the
 *  injected `.claude`/`.orchestra` dirs survive `git worktree remove`) with no
 *  working actions. We remove those records on startup so they stop showing.
 *
 *  False-positive guards:
 *   - Skip a repo entirely if its `repoPath` is missing or its worktree list
 *     can't be read. A temporarily-unmounted drive must never nuke records.
 *   - Husk cleanup is confined to paths under ORCHESTRA_ROOT, so even a
 *     corrupt `worktreePath` can't trigger an `rm` outside our own dir. */
export async function pruneOrphanedWorkspaces(): Promise<void> {
  // Read each repo's worktree list once, not per workspace.
  const byRepo = new Map<string, Workspace[]>();
  for (const ws of store.workspaces) {
    // Scratch sessions and orchestrators own no git worktree — their directory
    // lives under SCRATCH_ROOT and `git worktree list` will never mention it,
    // so pruning by worktree-tracking would delete every one of them. They were
    // previously excluded only ACCIDENTALLY, by bucketing under the `''` key
    // that `existsSync('')` then skipped; that made an empty `repoPath` the
    // sole thing protecting the record. Skip them on their KIND instead, which
    // is the question actually being asked and holds regardless of what any
    // display-only repo field says.
    if (isScratchLike(ws)) continue;
    const list = byRepo.get(ws.repoPath) ?? [];
    list.push(ws);
    byRepo.set(ws.repoPath, list);
  }

  // Read every repo's worktree list concurrently — one `git worktree list`
  // subprocess per repo, all in flight at once rather than serialized on the
  // boot path (this runs before first paint). A repo that's gone/unmounted or
  // unreadable resolves to null and is skipped wholesale (never nuke records
  // we can't verify).
  const trackedByRepo = new Map<string, Set<string>>();
  await Promise.all(
    [...byRepo.keys()].map(async (repoPath) => {
      if (!existsSync(repoPath)) return; // repo gone/unmounted — can't verify
      try {
        trackedByRepo.set(repoPath, new Set(await listWorktreePaths(repoPath)));
      } catch {
        /* unreadable — skip the whole repo to be safe */
      }
    }),
  );

  const pendingStops: Promise<void>[] = [];
  for (const [repoPath, list] of byRepo) {
    const tracked = trackedByRepo.get(repoPath);
    if (!tracked) continue; // repo gone/unmounted/unreadable — skip safely

    for (const ws of list) {
      // Sandbox-hosted workspaces own no local worktree (it was retired by the
      // import) — the checkout lives in the container, so the local registry
      // never tracks it. Never prune these.
      if (ws.host?.kind === 'sandbox') continue;
      if (tracked.has(ws.worktreePath)) continue; // still a live worktree

      // Orphaned: git no longer tracks this worktree. Tear the record down. The session stop runs in the
      // BACKGROUND (a kill can take seconds and this runs before first paint); launches are refused at once.
      pendingStops.push(stopStructuredSession(ws.id).then(() => removeAgentTmpDir(ws.id)));
      clearScrollback(ws.id);

      // Remove the leftover husk (gitignored .claude/.orchestra survive a
      // `git worktree remove`). Hard-confined to ORCHESTRA_ROOT.
      if (
        ws.worktreePath.startsWith(ORCHESTRA_ROOT + path.sep) &&
        existsSync(ws.worktreePath)
      ) {
        try {
          await rm(ws.worktreePath, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      }

      await stopNoAgentCommand(ws.id, 'deleted'); // #612: its detached command would otherwise keep running in a deleted cwd
      closeRunsOf([ws.id]); // #437: an out-of-band removal (worktree gone) is a delete too
      await store.removeWorkspace(ws.id);
      await settleWorkspaceWaits(ws.id, 'deleted'); // #1135
      closeSlackListeningsOf(ws.id); // #1075
      expireBusAsksForDeleted(ws.id);
      forgetSessionKey(ws.id); // #379
      platform.broadcast('workspace:removed', ws.id);
    }
  }
  void Promise.allSettled(pendingStops); // never rejects (stopStructuredSession swallows); deliberately not awaited
}

/** Run (or re-run) the repo's setup script for a workspace. Persists
 * `setupStatus` transitions through `running` → `ok`|`failed` so the UI can
 * show progress. Safe to call when no setup script is configured (no-op). */
export async function runSetupScript(id: string): Promise<void> {
  const ws = store.getWorkspace(id);
  if (!ws) return;
  const script = store.getRepoScripts(ws.repoPath).setup;
  if (!script) {
    if (ws.setupStatus !== 'ok') {
      const updated: Workspace = { ...ws, setupStatus: 'ok', setupError: undefined };
      await store.upsertWorkspace(updated);
      platform.broadcast('workspace:update', updated);
    }
    return;
  }
  if (!existsSync(ws.worktreePath)) return;

  const running: Workspace = { ...ws, setupStatus: 'running', setupError: undefined };
  await store.upsertWorkspace(running);
  platform.broadcast('workspace:update', running);

  const result = await runOneShot({
    script,
    cwd: ws.worktreePath,
    env: buildScriptEnv(ws),
    logFile: setupLogPath(id),
  });

  // Re-read in case other state mutated mid-run (rare — setup runs early in a
  // workspace's life — but `branchManuallySet` etc. could land in between).
  const fresh = store.getWorkspace(id);
  if (!fresh) return;
  const done: Workspace = {
    ...fresh,
    setupStatus: result.exitCode === 0 ? 'ok' : 'failed',
    setupError:
      result.exitCode === 0
        ? undefined
        : result.lastStderrLine || `exit ${result.exitCode}`,
  };
  await store.upsertWorkspace(done);
  platform.broadcast('workspace:update', done);
}

// ---------- Branch rename ----------

/** Rename the branch on a workspace. The worktree dir stays put and the
 * agent keeps running — `git branch -m` is purely a ref rename, so HEAD,
 * CWD, and open files are unaffected. The agent's TUI banner may show a
 * stale branch name until it next repaints, but that's cosmetic.
 *
 * `manual` marks a *human*-driven rename (typing in the sidebar UI, an
 * out-of-band branch change): it sets `branchManuallySet` and hard-stops the
 * nudge. An agent renaming itself via the socket passes `manual:false` and
 * instead bumps `autoRenameCount` in `dispatchRenameRequest`, so it can keep
 * progressively refining its own name up to {@link MAX_AUTO_RENAMES}.
 *
 * #384: an ACTUAL name change of a parent-named workspace (before: `namedByParent`; after: `opts.namedByParent`)
 * records the replaced DISPLAYED name (`ws.branch`) in `formerBranch` ("ex-…"); see `formerBranchPatch`. */
export async function renameWorkspaceBranch(
  id: string,
  rawNewBranch: string,
  opts: RenamePin,
): Promise<Workspace> {
  const ws = store.getWorkspace(id);
  if (!ws) throw new Error('workspace not found');
  const newBranch = sanitizeBranchName(rawNewBranch);
  if (!newBranch) throw new Error('invalid branch name');
  // Fields that change how the rename nudge behaves next time — what `opts` (the
  // naming-policy decision's pin) writes: a human pin or an agent counter bump.
  const gateFields = pinFields(ws, opts);
  // A scratch session has no git branch — its "branch" is just a display label.
  // Relabel it in place (no `git branch -m`, no name collisions to dodge).
  // Orchestrators relabel the same way.
  if (isScratchLike(ws)) {
    if (newBranch === ws.branch) {
      // No name change, but a manual/auto action may still need to advance the
      // gate (e.g. a UI relabel to the same name, or an idempotent auto-rename).
      if (pinAdvancesGate(ws, opts)) {
        const updated = { ...ws, ...gateFields };
        await store.upsertWorkspace(updated);
        platform.broadcast('workspace:update', updated);
        return updated;
      }
      return ws;
    }
    const updated: Workspace = {
      ...ws,
      branch: newBranch,
      name: workspaceDisplayName(ws, newBranch),
      ...gateFields,
      ...formerBranchPatch(ws, ws.branch, newBranch, opts.namedByParent),
    };
    await store.upsertWorkspace(updated);
    await refreshRoleSentinel(updated); // #468: a parent rename re-writes the role
    platform.broadcast('workspace:update', updated);
    return updated;
  }
  // The stored branch can drift from the worktree's real HEAD — renamed out of
  // band, or a background-spawned workspace the stats-poll reconciler hasn't
  // visited yet. `git branch -m <old> <new>` fails outright when <old> no
  // longer exists, so rename FROM the live branch and fall back to the stored
  // name only when HEAD is detached/unreadable.
  const liveBranch = (await getCurrentBranch(ws.worktreePath)) || ws.branch;
  if (newBranch === liveBranch) {
    if (pinAdvancesGate(ws, opts)) {
      const updated = { ...ws, branch: liveBranch, ...gateFields, ...formerBranchPatch(ws, ws.branch, liveBranch, opts.namedByParent) };
      await store.upsertWorkspace(updated);
      await refreshRoleSentinel(updated); // #468: a parent rename re-writes the role
      platform.broadcast('workspace:update', updated);
      return updated;
    }
    return ws;
  }
  await renameWorktreeBranch(ws.worktreePath, liveBranch, newBranch);

  const updated: Workspace = {
    ...ws,
    branch: newBranch,
    name: workspaceDisplayName(ws, newBranch),
    ...gateFields,
    // #384: keep the name this rename replaces ("ex-…" in peers / sidebar) — the DISPLAYED one (`ws.branch`, what ledgers and bus
    // messages quote), not a drifted live branch nobody ever saw; a request equal to the displayed name is no name change at all.
    ...formerBranchPatch(ws, ws.branch, newBranch, opts.namedByParent),
  };
  await store.upsertWorkspace(updated);
  await refreshRoleSentinel(updated); // #468: a parent rename re-writes the role
  platform.broadcast('workspace:update', updated);
  return updated;
}

/** Write the nom d'espace (the sidebar's edit, `orchestra workspace name`, the first rename). The branch is not touched. */
export async function setSpaceName(id: string, raw: string, /** null / absent = its ticket stays; 'none' = it has none */ ticket?: string | null): Promise<Workspace> {
  const checked = checkSpaceName(raw);
  if (!checked.ok) throw new Error(checked.error);
  if (ticket && !TICKET_ID_SHAPE.test(ticket)) throw new Error(`"${ticket}" is not a ticket id (e.g. NMC-8131 or 1045)`);
  const ws = store.getWorkspace(id);
  if (!ws) throw new Error('workspace not found');
  const next = ticket === 'none' ? undefined : ticket || ws.ticket;
  if (ws.spaceName === checked.name && ws.ticket === next) return ws;
  const updated: Workspace = { ...ws, spaceName: checked.name, ticket: next };
  await store.upsertWorkspace(updated);
  platform.broadcast('workspace:update', updated);
  return updated;
}

export interface RenameResult {
  ok: boolean;
  branch?: string;
  spaceName?: string;
  error?: string;
}

/** Handle a rename request from an agent via the hooks-server socket (or the sandbox rpc); `from` = the caller's
 * ORCHESTRA_WS_ID. The naming policy decides (#383, human > parent > child): a spawned agent named by its parent
 * cannot rename itself, the parent can, a human pin binds everyone; an unnamed workspace keeps today's rule.
 *
 * Never pins `branchManuallySet` (that is the human's); an allowed rename either advances `autoRenameCount` while the
 * progressive-rename nudge is active (early provisional name → refined name), or pins `namedByParent` (a parent's
 * rename), or — nudge retired — lands on demand. Returns a structured result so the agent's socket call can tell
 * success from failure; a refusal is `{ok:false, error}` with nothing written. */
export async function dispatchRenameRequest(
  id: string,
  rawNewBranch: string,
  from?: string,
  /** `--space-name`: written only while the workspace has none (the name never moves by itself; `workspace name` is the human's word). */
  rawSpaceName?: string,
): Promise<RenameResult> {
  const ws = store.getWorkspace(id);
  if (!ws || ws.archived) return { ok: false, error: 'unknown workspace' };
  // #383 — WHO may rename WHAT (human > parent > child) is decided ONLY by the naming policy. `from` = the caller's
  // ORCHESTRA_WS_ID, self-asserted like every socket route (absent = unknown caller, e.g. an old CLI). A refusal
  // returns before any git/store write; the message names the namer (`parentId ?? namedByParent`) so the child knows
  // whom to ask. An allowed rename counts against the progressive-rename budget only while the nudge is active.
  const parentName = namerName(ws, (pid) => store.getWorkspace(pid)?.branch);
  const decision = decideRename(ws, { kind: 'agent', id: from }, { parentName });
  if (!decision.allow) return { ok: false, error: decision.error };
  const { pin } = decision;
  const spaceName = rawSpaceName === undefined || ws.spaceName ? null : checkSpaceName(rawSpaceName);
  if (spaceName && !spaceName.ok) return { ok: false, error: spaceName.error };
  try {
    let updated: Workspace;
    // A scratch session has no branch namespace to dedupe against, so skip the
    // freeBranchName collision pass and relabel straight through.
    if (isScratchLike(ws)) {
      const target = sanitizeBranchName(rawNewBranch);
      if (!target) return { ok: false, error: 'invalid branch name' };
      updated = await renameWorkspaceBranch(id, target, pin);
    } else {
      // Suffix against the live branch (not the possibly-stale stored name) so a
      // name that collides with an existing branch still lands, and so a request
      // matching the worktree's real current branch is treated as a no-op rather
      // than getting needlessly suffixed.
      const live = (await getCurrentBranch(ws.worktreePath)) || ws.branch;
      const target = await freeBranchName(ws.repoPath, sanitizeBranchName(rawNewBranch), live);
      if (!target) return { ok: false, error: 'invalid branch name' };
      updated = await renameWorkspaceBranch(id, target, pin);
    }
    if (spaceName?.ok) updated = await setSpaceName(id, spaceName.name);
    // Record the new auto-rename count in a worktree sentinel so the in-session
    // nudge picks up the fresh stage immediately — before the next pty restart
    // refreshes ORCHESTRA_AUTO_RENAME_COUNT in the env. The hook reads this to
    // pick stage-appropriate wording and to self-disable once the budget is
    // spent. Only meaningful for counted (auto) renames.
    if (pin.bumpAutoCount) await writeRenameProgress(ws.worktreePath, updated.autoRenameCount ?? 0);
    // A parent-named child is never nudged again: spend the sentinel budget so a LIVE session's hook (its env still
    // says ORCHESTRA_BRANCH_AUTO=1 until restart) retires on the next prompt instead of asking the child to rename.
    else if (pin.namedByParent) await writeRenameProgress(ws.worktreePath, MAX_AUTO_RENAMES);
    else if (spaceName) await writeRenameProgress(ws.worktreePath, MAX_AUTO_RENAMES); // a branch pinned mid-session: the live hook must still retire
    return { ok: true, branch: updated.branch, ...(updated.spaceName ? { spaceName: updated.spaceName } : {}) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'rename failed', ...brokeFlag(e) };
  }
}

export interface SetBaseResult {
  ok: boolean;
  baseBranch?: string;
  error?: string;
}

/** Retarget a workspace's recorded `baseBranch`.
 *
 * `baseBranch` is captured once at spawn (the branch the worktree was created
 * from) and never updated, so a workspace spawned off an exploratory branch
 * keeps pointing at it long after that branch is subsumed by master. This
 * matters beyond the toolbar label: `baseBranch` is the ref the
 * diff stats and the "merge into X" instruction all compute against
 * (`api-handlers.ts` getDiffStats, activity.ts getRefShas), so a stale
 * base silently shows the wrong changeset and merge target.
 *
 * This only edits stored state — it does NOT rebase the worktree. Callers who
 * want the git base moved too must rebase separately; this fixes what Orchestra
 * DISPLAYS and DIFFS against, which is the common case (the branch already
 * descends from the new base). */
export async function dispatchSetBaseRequest(
  id: string,
  baseBranch: string,
): Promise<SetBaseResult> {
  const ws = store.getWorkspace(id);
  if (!ws || ws.archived) return { ok: false, error: 'unknown workspace' };
  const target = baseBranch.trim();
  if (!target) return { ok: false, error: 'empty base branch' };
  if (ws.baseBranch === target) return { ok: true, baseBranch: target };
  const updated: Workspace = { ...ws, baseBranch: target };
  await store.upsertWorkspace(updated);
  platform.broadcast('workspace:update', updated);
  return { ok: true, baseBranch: target };
}

/** Record how many times the agent has auto-renamed, in a worktree sentinel the
 * rename-instruction hook reads. Fresher than the per-pty env var, so the nudge
 * advances to the next stage (or self-disables) the instant a rename lands —
 * without waiting for a pty restart. The file body is the current count; the
 * hook self-disables once it reaches MAX_AUTO_RENAMES. Works for scratch (no git
 * branch to diff) and git worktrees alike. Best-effort: a write failure just
 * means the nudge falls back to the (slightly stale) env count. */
async function writeRenameProgress(worktreePath: string, count: number): Promise<void> {
  try {
    await writeFile(path.join(worktreePath, '.orchestra', '.branch-renamed'), String(count));
  } catch {
    /* best-effort */
  }
}

/** Mark a worktree as belonging to an orchestrator, in a sentinel the
 * orchestrator-instruction hook reads. Same fresher-than-env pattern as
 * `.branch-renamed`: written at creation AND at an agent's first spawn (it becomes
 * an owner mid-session), so the standing delegation reminder starts firing on
 * the very next prompt — before any pty restart refreshes ORCHESTRA_KIND in
 * the env. Best-effort: on write failure the hook falls back to the env var,
 * which catches up on the next pty start. */
async function markOrchestratorWorktree(worktreePath: string, dualRole = false): Promise<void> {
  try {
    await mkdir(path.join(worktreePath, '.orchestra'), { recursive: true });
    // Content distinguishes the two coordinator shapes for the reminder hook:
    // `dual` = a git worktree that orchestrates AND does its own work (so the
    // reminder must not tell it to stop editing code), anything else = a
    // repo-less coordinator. Historic sentinels contain `1`, which reads as
    // not-dual.
    await writeFile(
      path.join(worktreePath, '.orchestra', COORDINATOR_SENTINEL_FILE),
      dualRole ? 'dual' : '1',
    );
  } catch {
    /* best-effort */
  }
}

/** #440-fu — remove the standing-role sentinel where an agent LOST its ownership (attach of a childless link-only owner), so the SessionStart
 *  reminder stops calling it an orchestrator. Best-effort, like {@link markOrchestratorWorktree}. */
async function unmarkOrchestratorWorktree(worktreePath: string): Promise<void> {
  try {
    await rm(path.join(worktreePath, '.orchestra', COORDINATOR_SENTINEL_FILE), { force: true });
  } catch {
    /* best-effort */
  }
}

/** How long spawn / Restart wait for the child's first-turn outcome (#227 D6/D7); the env override is for tests. */
const INIT_WAIT_MS = 20_000;
function initWaitMs(): number {
  const n = Number(process.env.ORCHESTRA_SPAWN_INIT_WAIT_MS);
  return Number.isFinite(n) && n > 0 ? n : INIT_WAIT_MS;
}

/** In-flight starts by workspace — two Restarts (or a Restart racing spawn) must not queue the brief twice. */
const openingTaskStarts = new Map<string, Promise<SdkStartResult>>();

/** Start the workspace's SDK session with `lastTask` as its opening turn. NO PTY fallback (#227): on failure the child
 *  stays stopped with the task retained (`owesOpeningTask`) and the reason is an error row in its Agent view; Restart retries. */
export function startWorkspaceAgentHeadless(id: string, origin?: PauseOrigin, admitted = false, images?: AgentImage[]): Promise<SdkStartResult> {
  const inFlight = openingTaskStarts.get(id);
  if (inFlight) return inFlight;
  const p = startWorkspaceAgentOnce(id, origin, admitted, images).finally(() => openingTaskStarts.delete(id));
  openingTaskStarts.set(id, p);
  return p;
}

/** `images`: files the human attached to the opening task (accès mobile launch) — they ride THIS first delivery only; the retained
 *  brief (`lastTask`, re-sent by Restart) is its text. */
async function startWorkspaceAgentOnce(id: string, origin?: PauseOrigin, admitted = false, images?: AgentImage[]): Promise<SdkStartResult> {
  const ws = store.getWorkspace(id);
  if (!ws || ws.archived) return { ok: false, error: 'unknown workspace' };
  // #226: sandbox agents are paused — refuse before any start (a sandbox ws is never spawned today; no PTY fallback could mask it, #227).
  const paused = sandboxPausedMessage(ws);
  if (paused) return { ok: false, error: paused };
  // Nothing owed = nothing to deliver — a repeated Restart delivers the brief once (#227).
  if (!ws.lastTask || !owesOpeningTask(ws)) return { ok: true };
  // #435: a child with a parent never starts without its dispatch (a spawn killed before the write, a failed teardown, an older kept child): written first, or the start is refused.
  const owedDispatch = ensureOwedDispatch({ getBus, lookup: (x) => store.getWorkspace(x) }, ws, ws.lastTask);
  if (owedDispatch.kind === 'failed') return { ok: false, error: `refusing to start: could not record the task as its parent's dispatch (${owedDispatch.error})` };
  // #286 Admission: under low memory an AUTOMATIC start of a fleet member is HELD, not failed — the workspace is KEPT, stopped, its brief still
  // owed; nothing starts, the reply is ok + `held`. The release (`admitted`, so it never re-holds) runs this same start once memory is back.
  // A human retry (toolbar Restart) and a top-level / detached workspace never hold. Ledger #295 FI-2.
  if (!admitted) {
    const gate = admissionGate({
      wsId: id,
      ws,
      origin: origin ?? 'auto',
      kind: 'spawn',
      coordinator: coordinates(ws),
      run: () => startWorkspaceAgentHeadless(id, 'auto', true),
      retryLater: () => pauseRefusal(store.getWorkspace(id), 'auto') !== null,   // refused because a fleet Pause is in force: keep the slot
      report: (text) => reportAdmissionFailure(id, text),
      stillOwed: () => {
        const w = store.getWorkspace(id);
        return !!w && !w.archived && owesOpeningTask(w) && !sdkSessionLive(id);
      },
    });
    if (gate.held) return { ok: true, held: { since: gate.since }, note: heldPhrase('spawn', gate.since) };
  }
  // #252: a HUMAN retry (toolbar Restart) carries its origin to the sdkSend gate; spawn / `orchestra restart` stay AUTO.
  const started = await sdkStartAndDeliverResult(id, ws.lastTask, { openingBrief: true, ...(origin ? { origin } : {}), ...(images?.length ? { images } : {}) });
  if (!started.ok) return started;
  // #227 D7: wait (bounded) for the FIRST TURN's outcome — init alone proves nothing (a bad --model / no auth inits, then errors and exits).
  const turn = await sdkAwaitFirstTurn(id, initWaitMs());
  if (turn.state === 'failed') {
    // An errored first turn can leave the CLI alive (only a dead one is gone already): the kept child must be STOPPED, not half-running.
    await sdkStopIfLive(id).catch(() => {});
    const model = `(model: ${ws.model ?? 'default'})`;
    const loginFix = loginFailureHint({ reason: turn.reason, workspaceId: id, accountId: ws.accountId, accounts: store.accounts }); // #480: ONE line naming the fix
    return {
      ok: false,
      error:
        (turn.cause === 'turn-error'
          ? `the agent's first turn failed: ${turn.reason} ${model}`
          : `the agent exited before its first turn produced output: ${turn.reason} ${model}`) + loginFix,
    };
  }
  if (turn.state === 'timeout') {
    // Still silent at the bound (a slow first turn is not a failure): ok, brief NOT yet delivered — the consume loop decides that.
    return { ok: true, note: `first turn not confirmed within ${Math.round(initWaitMs() / 1000)} s — started, not confirmed` };
  }
  // ok = delivered (agent-sdk flipped hasInput at the first non-error output). 'unknown' = a seam that cannot say (fake / no SDK): flip here.
  const fresh = store.getWorkspace(id);
  if (turn.state === 'unknown' && fresh && !fresh.hasInput) {
    const updated: Workspace = { ...fresh, hasInput: true };
    await store.upsertWorkspace(updated);
    platform.broadcast('workspace:update', updated);
  }
  return { ok: true };
}

export interface SpawnResult {
  ok: boolean;
  id?: string;
  branch?: string;
  error?: string;
  /** Ok with a caveat (#227 D6/D7): the child's first turn was not confirmed within the wait bound. */
  note?: string;
  /** #286: the spawn was ACCEPTED but its start is HELD for low memory (the workspace exists, its brief is owed, no session process runs). */
  held?: { since: number };
  /** #375: with `ok:false` + `id` (the child was KEPT, stopped): the start failure's own message, without the CLI `restart` advice in `error`. */
  startError?: string;
  /** #401/#1160: present only when the caller passed `--profile`: `applied` = it names the profil principal, which every child carries;
   *  otherwise `message` says why. */
  profile?: { applied: boolean; message: string };
  /** #435: present when the spawn task was recorded as the spawner's dispatch to the child (run + bus sequence). Absent: no spawner / `--detached` / sandbox. */
  dispatch?: { runId: string; seq: number };
}

/** The brief's model sentence, from the user's spawned-agent default model
 *  (a settings value, so never hardcode a model name in the brief). */
function spawnedModelBriefLine(spawned: string): string {
  const what =
    spawned === ACCOUNT_DEFAULT_MODEL ? "the account's default model" : `\`${spawned}\``;
  return (
    `Children are spawned on ${what} — the user's spawned-agent default, applied when you pass no "model" param (a "scribe-" name takes its role's Haiku instead), so simply omit it. ` +
    'To override, pass a full wire id (short versioned aliases like `opus-4-8` are rejected).'
  );
}

/** Handle a spawn request from an agent via the hooks-server socket: create a
 * brand-new worktree+workspace and hand its agent an opening instruction, then
 * start it headless so it works autonomously. `from` is the caller's
 * workspace id (its ORCHESTRA_WS_ID) — when no explicit `repoPath` is given we
 * inherit the caller's repo. An explicit `repoPath` must be a repo orchestra
 * already knows about; an unknown path is refused. Returns a structured result
 * so the spawning agent learns the new workspace id/branch (or why it failed)
 * instead of an opaque `{}`. */
export async function dispatchSpawnRequest(
  input: {
    from?: string;
    repoPath?: string;
    baseBranch?: string;
    task: string;
    agent?: 'claude';
    detached?: boolean;
    model?: string;
    /** Explicit reasoning effort (`orchestra spawn --effort`); absent → the default of `defaultKind`. */
    effort?: string;
    /** Which default model applies with no `model`: 'spawned' when an AGENT
     *  spawns (`orchestra spawn`), 'workspace' when a human's click reuses this
     *  path (spawn from a pinned Linear ticket). See GLOSSARY.md "Spawned agent". */
    defaultKind: ModelDefaultKind;
    /** Explicit branch name for the new worktree (see
     * {@link CreateWorkspaceInput.branch}). Omitted → the usual random name.
     * Used when spawning from a pinned Linear ticket, whose branch must lead
     * with the issue key for the badge pipeline to recognise it. */
    branch?: string;
    /** #382: the id of the agent that NAMED the child (`/spawn --name`) → `namedByParent`: no rename nudge, parent-owned name.
     *  Set ONLY by {@link dispatchAgentSpawnRequest}; the human paths (pinned Linear, accès mobile) never pass it (#380 D4). */
    namedBy?: string;
    /** #382: the agent route's name is EXACT — refuse (nothing created) instead of a random branch when it and its suffixes are all taken.
     *  Set ONLY by {@link dispatchAgentSpawnRequest}; the human paths keep the random fallback byte-identical. */
    exactName?: boolean;
    /** The child's nom d'espace and ticket (`--space-name` / `--ticket`), checked by {@link dispatchAgentSpawnRequest}. */
    spaceName?: string;
    ticket?: string;
    /** #375: 'human' for a launch typed by the human on the phone (the accès mobile) — the agent's start is a human act, as a composer send
     *  (a pause bypass by decision, listed in pause-gates-wiring). Absent → today's behaviour (AUTO). */
    origin?: PauseOrigin;
    /** Images / PDFs the human attached to the task on the phone: they ride the agent's FIRST message (not kept for a Restart). */
    images?: AgentImage[];
    /** #401/#1160: `orchestra spawn --profile` (a profile id or name). Changes nothing on the child: it only gets an answer. */
    profile?: string;
    /** #480: `orchestra spawn --account` (id / label / `default`). Absent → the child takes the CALLER's (`from`) account — see `resolveChildAccount`. */
    account?: string;
    /** #587 PR B: respawn ON the existing branch `branch` (see createWorkspace). Set only by `fanout start` (in-process: hooks-server /spawn never passes it). */
    reuseBranch?: boolean;
    /** #612: `orchestra spawn --no-agent --run-command <cmd>` — the child is a no-agent workspace: no task, no dispatch, no agent session; the host starts `runCommand` detached. Only the agent route (hooks `/spawn`) passes it. */
    noAgent?: { runCommand: string };
    /** #850: set ONLY by the Slack bot's spawn (`slack-host.ts`): the workspace is a fil lié, its sessions carry the `orchestra slack reply` notice. */
    slackFilLie?: boolean;
  },
): Promise<SpawnResult> {
  const task = input.task.trim();
  if (input.noAgent) {
    const bad = runCommandRefusal(input.noAgent.runCommand); // a RUNNING app has a display (Electron cannot run without one): only the CLI preflight names a missing display, when the app does not answer
    if (bad) return { ok: false, error: bad };
  } else if (!task) return { ok: false, error: 'empty task' };
  // #252 fleet PAUSE (ledger #261 row 20/21): a caller inside a paused run (or under a paused ancestor run) cannot spawn —
  // refused BEFORE the worktree is created. The caller's run is resolved NOW; a human click has no `from` and is never gated.
  const spawnPaused = pauseRefusal(input.from ? store.getWorkspace(input.from) : undefined, 'auto');
  if (spawnPaused) return { ok: false, error: spawnPaused };
  // Explicit --model: charset guard only (a typo'd model errors loudly at the
  // agent's own launch). Absent → createWorkspace pins the default of `defaultKind`.
  const model = input.model?.trim() || undefined;
  if (model && !isValidModelArg(model)) {
    return { ok: false, error: `invalid model: ${model.slice(0, 80)}` };
  }
  const effort = input.effort?.trim() ? parseEffortArg(input.effort) : undefined;
  if (effort === null) return { ok: false, error: `invalid effort: ${String(input.effort).slice(0, 40)}` };
  let repoPath = input.repoPath?.trim() || undefined;
  if (repoPath) {
    // Only repos the user has already added — never let an agent point a new
    // worktree at an arbitrary filesystem path.
    if (!store.repos.some((r) => r.path === repoPath)) return { ok: false, error: 'unknown repoPath' };
  } else if (input.from) {
    // Inherit the caller's repo. A scratch session and a repo-LESS orchestrator
    // own none (repoPath is ''), so they must name the target repo explicitly;
    // an orchestrator that has ADOPTED one inherits it exactly like a plain
    // worktree does, which is correct — it genuinely owns that checkout.
    //
    // DELIBERATELY reads `repoPath` and NOT `repoAssociation`: an association is
    // a sidebar-grouping preference, not ownership. Inheriting THAT would
    // silently land a bare `orchestra spawn` in whichever repo the coordinator
    // happens to be FILED UNDER, turning a display choice into a decision about
    // where code gets written — and invisibly, since the caller passed no
    // `--repo`. That omission is deliberate; do not "fix" it. Real ownership is
    // a different fact and is inherited on purpose.
    repoPath = store.getWorkspace(input.from)?.repoPath || undefined;
  }
  if (!repoPath)
    return {
      ok: false,
      error:
        'no repo: pass an explicit repoPath (this session owns no checkout to inherit — a repo ASSOCIATION only groups it in the sidebar and is deliberately not inherited; `orchestra workspace adopt-repo` gives a coordinator a real checkout)',
    };
  const profileDecision = decideSpawnProfile({ requested: input.profile, profiles: store.getBrowserProfiles() });
  const profileReport = (): Pick<SpawnResult, 'profile'> =>
    profileDecision.kind === 'none' ? {} : { profile: { applied: profileDecision.kind === 'honoured', message: profileDecision.message } };
  let created: { id: string; branch: string } | undefined;
  let recorded: Pick<SpawnResult, 'dispatch'> = {}; // #435: the dispatch written for this spawn, reported on every outcome that created the child
  // #227: a failed start KEEPS the child (stopped, task retained) — carry id+branch so the caller can restart it; `startError` is the bare cause.
  const keptFailure = (id: string, branch: string, cause: string): SpawnResult => ({
    ok: false,
    id,
    branch,
    startError: cause,
    error:
      `the agent failed to start: ${cause}. Workspace ${branch} (${id}) was kept, stopped, ` +
      `with its task retained — fix the cause, then restart it (\`orchestra agent restart ${id}\`).`,
    ...recorded, // #435: the dispatch stays on the bus (a restart re-delivers the task, never a second dispatch)
    ...profileReport(), // #401: a kept child still says what became of its profile
  });
  try {
    // `detached` skips only the parent nesting — `from` above still drives
    // repo inheritance, so a detached spawn need not name --repo explicitly.
    const ws = await createWorkspace({
      repoPath,
      baseBranch: input.baseBranch,
      ...(input.noAgent ? {} : { task }), // #612: a no-agent workspace has no brief (lastTask stays unset)
      agent: input.agent,
      parentId: input.detached ? undefined : input.from,
      model,
      ...(effort ? { effort } : {}),
      branch: input.branch,
      ...(input.account ? { account: input.account } : {}),
      ...(input.from ? { accountFrom: input.from } : {}), // #480: also for --detached (it skips only the parent nesting)
    }, input.defaultKind, { namedBy: input.namedBy, exactName: input.exactName, ...(input.spaceName ? { spaceName: input.spaceName } : {}), ...(input.ticket ? { ticket: input.ticket } : {}), ...(input.noAgent ? { noAgent: { runCommand: input.noAgent.runCommand.trim() } } : {}), ...(input.reuseBranch ? { reuseBranch: true } : {}), ...(input.slackFilLie ? { slackFilLie: true } : {}) });
    created = { id: ws.id, branch: ws.branch };
    if (input.noAgent) {
      // #612: no agent, so no dispatch and no start funnel — the HOST starts the command (detached, vouched). A start that fails removes the workspace again: a refusal creates nothing.
      const run = await dispatchNoAgentStart({ id: ws.id });
      if (!run.ok) {
        await deleteWorkspace(ws.id).catch((e) => log.warn(`no-agent spawn: teardown of ${ws.id} failed`, e));
        return { ok: false, error: run.error };
      }
      return { ok: true, id: ws.id, branch: ws.branch, note: `no agent session by design — its command is running detached (pid ${run.pid}, log ${run.log})` };
    }
    // #435: the task IS the spawner's dispatch to the child — written BEFORE the agent starts; a failed write starts nothing and removes the workspace.
    const after = await startAfterDispatch({
      record: () => {
        const outcome = recordSpawnDispatch({ getBus, lookup: (id) => store.getWorkspace(id) }, { spawner: input.from, detached: input.detached, remote: !!input.from && store.getWorkspace(input.from)?.host?.kind === 'sandbox', child: ws, task, preAck: true });
        if (outcome.kind === 'recorded') recorded = { dispatch: { runId: outcome.runId, seq: outcome.seq } }; // set BEFORE the start so a start that throws still reports it
        return outcome;
      },
      start: () => startWorkspaceAgentHeadless(ws.id, input.origin, false, input.images),
      teardown: () => deleteWorkspace(ws.id),
    });
    if (!after.ran) return { ok: false, error: `refusing to spawn: ${after.error}`, ...(after.kept ? { id: ws.id, branch: ws.branch } : {}) };
    const started = after.result;
    if (!started.ok) return keptFailure(ws.id, ws.branch, started.error);
    return { ok: true, id: ws.id, branch: ws.branch, ...(started.note ? { note: started.note } : {}), ...(started.held ? { held: started.held } : {}), ...recorded, ...profileReport() };
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'spawn failed';
    // A throw AFTER the workspace was persisted (the start threw instead of answering ok:false) leaves the same KEPT child: say so (#375 pre-review).
    return { ...(created ? keptFailure(created.id, created.branch, msg) : { ok: false as const, error: msg }), ...brokeFlag(e) };
  }
}

/** The AGENT spawn route — `/spawn` in hooks-server.ts and the sandbox wire's `spawn` rpc (#382). The name is REQUIRED here
 *  and only here: keyed on the route, never on `defaultKind` (the pinned-Linear `--spawn` and the accès mobile reuse
 *  {@link dispatchSpawnRequest} and stay byte-identical even when `from` is set — #380 D4). The check is the CLI's own
 *  ({@link checkSpawnName}); an old CLI/skill that sends no `name` is refused here and NOTHING is created. The checked name
 *  becomes the child's branch (collisions suffix as for any explicit branch) and `from` becomes its namer — also for
 *  `--detached` (no `parentId`). A `/spawn` with no `from` is a human at a terminal: a human-created workspace, not pinned. */
export async function dispatchAgentSpawnRequest(
  input: Omit<Parameters<typeof dispatchSpawnRequest>[0], 'defaultKind' | 'branch' | 'namedBy' | 'exactName' | 'origin'> & { name?: string | null },
  /** #587 PR B: set ONLY by `fanout start` (in-process, never from the socket body): its implementers are the one `impl-` spawn a seatRecords run allows. */
  opts: { viaFanoutStart?: boolean } = {},
): Promise<SpawnResult> {
  const checked = checkSpawnName(input.name, { noAgent: !!input.noAgent }); // #976: a --no-agent spawn is boucle-<objet>, an agent spawn refuses boucle-
  if (!checked.ok) return { ok: false, error: `refusing to spawn: ${checked.error}. Nothing was created.` };
  if (input.spaceName !== undefined) {
    const named = checkSpaceName(input.spaceName);
    if (!named.ok) return { ok: false, error: `refusing to spawn: ${named.error}. Nothing was created.` };
    input = { ...input, spaceName: named.name };
  }
  if (input.ticket !== undefined && !TICKET_ID_SHAPE.test(input.ticket)) return { ok: false, error: `refusing to spawn: --ticket "${input.ticket}" is not a ticket id (e.g. NMC-8131 or 1045). Nothing was created.` };
  const fromWs = input.from ? store.getWorkspace(input.from) : undefined;
  const handSpawn = handSpawnRefusalFor(orchestraHome(), fromWs ? resolveWaveRunId(fromWs) : input.from, checked.name, opts.viaFanoutStart === true); // #587 PR B: under seatRecords=on an `impl-` spawn by the run's coordinator goes through `fanout start`
  if (handSpawn) return { ok: false, error: handSpawn };
  const { name: _name, ...rest } = input;
  // #465: no --model/--effort → the role's pin (name prefix + optional <ORCHESTRA_HOME>/fleet-roles.json); an explicit flag wins; a bad override file refuses the spawn.
  let roleDefaults: { model?: string; effort?: string };
  try {
    roleDefaults = resolveSpawnRoleDefaults(checked.name, { model: rest.model, effort: rest.effort }, loadRoleConfig());
  } catch (e) {
    return { ok: false, error: `refusing to spawn: ${e instanceof Error ? e.message : String(e)}. Nothing was created.`, ...brokeFlag(e) };
  }
  return dispatchSpawnRequest({ ...rest, ...roleDefaults, defaultKind: 'spawned', branch: checked.name, namedBy: input.from, exactName: true });
}

// ---------- Add repo ----------
//
// Adding a repo can come from two places: the renderer (IPC `repos:add`) or an
// agent/CLI over the unix socket (`/addRepo`). Both funnel through
// `addRepoByPath` so the validation, persistence, and — crucially — the
// `repos:update` broadcast happen identically. Repos historically had no live
// push event (the renderer only re-fetched right after it added one itself), so
// a socket-side add would not have shown up until restart; the broadcast closes
// that gap for every code path.

export interface AddRepoResult {
  ok: boolean;
  repo?: RepoEntry;
  error?: string;
}

/** Validate, persist, and register a git repo by absolute path, then broadcast
 * the refreshed repo list to the renderer so the UI updates immediately.
 * Idempotent: re-adding an existing path returns the existing entry. */
export async function addRepoByPath(absPath: string): Promise<RepoEntry> {
  if (!(await isGitRepo(absPath))) throw new Error(`${absPath} is not a git repo`);
  const defaultBranch = await detectDefaultBranch(absPath);
  const remoteUrl = await detectRemoteUrl(absPath).catch(() => undefined);
  const repo = await store.addRepo({
    path: absPath,
    name: path.basename(absPath),
    defaultBranch,
    remoteUrl,
  });
  // Push the full list so the renderer can replace its state wholesale — same
  // shape as `repos:list`, so no merge logic is needed on the other side.
  platform.broadcast('repos:update', store.repos);
  return repo;
}

/** Un-register a repo by absolute path and broadcast the refreshed list. Refuses
 * if any workspace (active or archived) still belongs to the repo — those must be
 * deleted first so we never leave orphan worktrees pointing at a forgotten repo.
 * Idempotent: removing an unknown path is a no-op that still re-broadcasts. */
export async function removeRepoByPath(absPath: string): Promise<void> {
  const attached = store.workspaces.filter((w) => w.repoPath === absPath);
  if (attached.length > 0) {
    throw new Error(
      `repo still has ${attached.length} workspace${attached.length === 1 ? '' : 's'} — delete them first`,
    );
  }
  await store.removeRepo(absPath);
  platform.broadcast('repos:update', store.repos);
}

/** Socket entry point for `/addRepo`. Mirrors `dispatchSpawnRequest`: never
 * throws, always answers with an `{ ok }` envelope the caller can branch on. */
export async function dispatchAddRepoRequest(input: { path?: string }): Promise<AddRepoResult> {
  const raw = input.path?.trim();
  if (!raw) return { ok: false, error: 'missing path' };
  if (!path.isAbsolute(raw)) return { ok: false, error: 'path must be absolute' };
  try {
    const repo = await addRepoByPath(raw);
    return { ok: true, repo };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'add repo failed', ...brokeFlag(e) };
  }
}

// ---------- Delete workspace ----------

export interface DeleteWorkspaceResult {
  ok: boolean;
  id?: string;
  branch?: string;
  error?: string;
  /** #696: what the delete removed from Docker (containers, anonymous volumes; named volumes kept or removed). */
  docker?: DockerCleanupReport;
}

/** Socket entry point for `/deleteWorkspace`. Hard-deletes a workspace the same
 * way the renderer's `workspaces:delete` IPC does — stop the agent, run the
 * archive script, remove the git worktree, drop the store record, and emit
 * `workspace:removed` so the UI updates live. Never throws; answers `{ ok }`.
 * Unknown ids fail loudly here (rather than silently no-op like
 * `deleteWorkspace`) so a CLI caller gets feedback on a bad id. */
export async function dispatchDeleteWorkspaceRequest(input: {
  id?: string;
  /** #696: also remove the named volumes the member's containers mounted. */
  removeVolumes?: boolean;
}): Promise<DeleteWorkspaceResult> {
  const id = input.id?.trim();
  if (!id) return { ok: false, error: 'missing id' };
  const ws = store.getWorkspace(id);
  if (!ws) return { ok: false, error: `unknown workspace: ${id}` };
  try {
    const branch = ws.branch;
    let docker: DockerCleanupReport | undefined;
    await deleteWorkspace(id, { removeNamedVolumes: input.removeVolumes === true, onDockerReport: (r) => (docker = r) });
    return { ok: true, id, branch, ...(docker ? { docker } : {}) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'delete failed', ...brokeFlag(e) };
  }
}

// ---------- Re-parent run reconcile (#142) ----------

/**
 * Snapshot the CURRENT bus-run anchor of a workspace and every descendant whose
 * run it governs, taken BEFORE a re-parent mutates the store. The caller mutates
 * the tree, then hands this snapshot to {@link reconcileRunAfterReparent}, which
 * re-derives each anchor against the NEW store and acts only where it changed.
 *
 * Scope is the subtree rooted at `rootId` (a re-parented workspace and its
 * nested members): a member's run is its nearest orchestrator, so moving `root`
 * moves every member below it that has no closer orchestrator — exactly the set
 * `collectWorkspaceTree` walks by `parentId`. Coordinators inside the subtree are
 * their OWN anchor and unaffected, but they are cheap to include: their old and
 * new anchors are equal, so the decision is a no-op for them.
 */
function snapshotRunAnchors(rootId: string, ...extraIds: string[]): Map<string, string> {
  const snap = new Map<string, string>();
  const related = new Map<string, string[]>();
  const db = getBus();
  // `extraIds`: workspaces OUTSIDE the moved subtree whose own run flips with the move (#439: an attach target that becomes an owner).
  const tree = collectWorkspaceTree(rootId);
  const nodes = [...tree, ...extraIds.map((x) => store.getWorkspace(x)).filter((x): x is Workspace => !!x)];
  movedSubtreeSnapshots.set(snap, tree.map((x) => x.id));
  for (const ws of nodes) {
    const anchor = resolveWaveRunId(ws);
    snap.set(ws.id, anchor);
    // #439: the runs each agent could see mail in BEFORE the move (own ∪ ancestors ∪ descendants) — what its unread mail follows out of.
    try {
      if (db) related.set(ws.id, relatedRunsOf(db, anchor));
    } catch (e) {
      log.warn(`reparent-run: could not snapshot the related runs of ${ws.id}`, e);
    }
  }
  relatedRunSnapshots.set(snap, related);
  return snap;
}

/** #439 — the pre-move related-run set per agent, keyed by the snapshot Map that `reconcileRunAfterReparent` receives (its signature is shared by adopt/attach/detach). */
const relatedRunSnapshots = new WeakMap<Map<string, string>, Map<string, string[]>>();
/** #439 — the MOVED subtree ids of a snapshot (the attach target is in the snapshot too, but it is not moved). */
const movedSubtreeSnapshots = new WeakMap<Map<string, string>, string[]>();

/**
 * #439 — attach / detach (and adopt) RE-DERIVE the moved agent's run on the bus, whether or not its anchor id changed (#433 M1: the
 * noop branch used to skip this, so a live agent that left its parent could not send until its next start):
 *   1. the run row it now belongs to exists (an owner / top-level agent: its own mission or vague; a member: its new parent's run),
 *   2. the run it OWNS is re-pointed at the run it is now a member of (`parent_run_id` + kind; #434 m1) — never at a closed run,
 *   3. its UNREAD mail in runs it can no longer see follows it into the run it checks now, exactly once.
 * Best-effort (D1): a bus failure is a log line, never a failure of the admin op.
 */
async function rederiveBusRunAfterReparent(ws: Workspace, relatedBefore: readonly string[] | undefined, oldHome: string | undefined): Promise<void> {
  const db = getBus();
  if (!db) return;
  try {
    const rep = rederiveRunOnBus(busRunAnchorDeps, db, ws, (id) => store.getWorkspace(id), relatedBefore, oldHome);
    if (rep.startedRow && ws.host?.kind !== 'sandbox' && existsSync(ws.worktreePath)) await writeBusSwitchState(ws.worktreePath, rep.home);
    if (rep.repoint && rep.repoint !== 'unchanged') log.info(`reparent-run: run ${ws.id} ${rep.repoint}`);
    if (rep.mail?.forwarded) log.info(`reparent-run: ${rep.mail.forwarded} unread message(s) of ${ws.id} followed it from ${rep.mail.fromRuns.join(', ')} into run ${rep.home}`);
    if (rep.mail?.refusedClosed) log.warn(`reparent-run: run ${rep.home} is closed — unread mail of ${ws.id} stays where it is`);
  } catch (e) {
    log.warn(`reparent-run: bus re-derivation failed for ${ws.id}`, e);
  }
}

/** #142/#171 — mark a workspace 'stale run' (the pane flag; #460: no marker file any more — a keyed session is answered by the host per call, ADR 0008).
 *  Shared by the reconcile's explicit `--no-restart` branch AND the #171 fallback when a restart is refused/deferred, for a session the host cannot answer. */
async function markWorkspaceStaleRun(ws: Workspace, _newRunId: string): Promise<void> {
  const updated: Workspace = { ...ws, busRunStale: true };
  await store.upsertWorkspace(updated);
  platform.broadcast('workspace:update', updated);
}

/**
 * #142 — after a re-parent (attach/detach/adopt) moved the tree, re-derive
 * each affected workspace's bus run id and reconcile the RUNNING session:
 *   - anchor unchanged → nothing (the run is the same);
 *   - anchor changed, no live session → rewrite the `.orchestra/bus-switches`
 *     notice for the new run (the next launch re-reads `$ORCHESTRA_RUN_ID`);
 *   - anchor changed, live session, restart allowed → rewrite the notice AND
 *     restart conversation-preserving so the env is re-read (`orchestra restart`,
 *     issue #111);
 *   - anchor changed, live session, `--no-restart` → rewrite the notice, mark the
 *     workspace 'stale run' (pane flag) until it restarts.
 *
 * `oldAnchors` is the pre-mutation snapshot from {@link snapshotRunAnchors}; the
 * NEW anchor is resolved live against the just-mutated store. Best-effort per
 * workspace (D1: no bus concern breaks an admin op) — a failure on one candidate
 * logs and the rest proceed. Returns the ids that were restarted and the ids
 * marked stale, for the caller's result envelope.
 */
async function reconcileRunAfterReparent(
  oldAnchors: Map<string, string>,
  opts: { noRestart: boolean },
): Promise<{ restarted: string[]; markedStale: string[]; hostResolved: string[] }> {
  const restarted: string[] = [];
  const markedStale: string[] = [];
  const hostResolved: string[] = [];
  for (const [wsId, oldAnchorId] of oldAnchors) {
    const ws = store.getWorkspace(wsId);
    // The workspace vanished mid-op (deleted concurrently) — nothing to reconcile.
    if (!ws) continue;
    // A sandbox-hosted workspace keeps its hooks/notice in the container; the
    // local worktree write + local restart do not apply. Its own relaunch there
    // re-derives the run.
    if (ws.host?.kind === 'sandbox') continue;
    try {
      await rederiveBusRunAfterReparent(ws, relatedRunSnapshots.get(oldAnchors)?.get(wsId), oldAnchorId); // #439: BEFORE the noop decision — a live agent that stayed on the same run id still needs its row / pointer / mail
      const newAnchorId = resolveWaveRunId(ws);
      const sdkLive = sdkSessionLive(ws.id);
      const hostKey = hasSessionKey(ws.id);
      // #379: a keeper-DETACHED CLI (app restarted, session not yet reattached) is alive with a registered key too — the host answers it, so it
      // gets the same treatment as a live one (marker file for the fallback, no restart: a restart of a detached session would be a wake).
      const detachedKeyed = !sdkLive && hostKey && readTrackedKeeperPid(ws.id) !== null;
      const candidate: ReparentCandidate = {
        oldAnchorId,
        newAnchorId,
        live: sdkLive || detachedKeyed,
        // #379: a live session carrying a registered key is answered by the HOST on its next CLI call (ADR 0008).
        hostAnswers: hostKey,
      };
      const action = decideReparentAction(candidate, opts.noRestart);
      if (action.kind === 'noop') continue;

      // Every non-noop rewrites the notice for the NEW run FIRST — this is the
      // self-heal a plain relaunch already gives, made to happen now so a cold
      // workspace (notice-only) is correct without a restart, and so a stale
      // workspace's notice already names the run it will adopt on restart.
      // Lazily create the NEW anchor's run row if it does not exist yet (the
      // member moved under an OPS whose row was never started) — same idempotent
      // best-effort call every launch makes — BEFORE the notice, which reads the row (#433).
      const reparentAnchor = resolveAnchorInfo(ws);
      maybeStartRunAtAnchor(busRunAnchorDeps, reparentAnchor);
      await writeBusSwitchState(ws.worktreePath, newAnchorId);

      if (action.kind === 'notice-only') continue;

      if (action.kind === 'host-resolved') {
        // ADR 0008: no restart, no 'stale' pane state — the session's next bus call asks the host and gets the new run.
        hostResolved.push(ws.id);
        continue;
      }

      if (action.kind === 'mark-stale') {
        await markWorkspaceStaleRun(ws, newAnchorId);
        markedStale.push(ws.id);
        continue;
      }

      // action.kind === 'restart' — conversation-preserving relaunch re-reads
      // ORCHESTRA_RUN_ID (env is rebuilt from resolveWaveRunId at every launch).
      // Dynamic import breaks the workspaces.ts ↔ restart-workspace.ts import cycle.
      const { dispatchRestartRequest } = await import('./restart-workspace.ts');
      const res = await dispatchRestartRequest({ id: ws.id, fresh: false, trigger: 'reparent' });
      if (res.ok && res.held) {
        // #286: the restart was ACCEPTED but is HELD for low memory — the live session is still on the OLD run. Mark it stale now (the pane says
        // 'stale', sends into the wrong run are refused); the released restart's own tail clears the marker when it succeeds.
        await markWorkspaceStaleRun(ws, newAnchorId);
        markedStale.push(ws.id);
      } else if (res.ok) {
        // A prior --no-restart may have left this workspace stale; the restart
        // clears it. Idempotent when it was never stale.
        await clearBusRunStale(ws.id);
        restarted.push(ws.id);
      } else {
        // #171 — the restart was REFUSED (a working structured session's
        // mid-turn guard throws → dispatchRestartRequest returns {ok:false}) or
        // otherwise failed. Never a mid-turn kill: instead of silently leaving
        // the live session on the OLD run (the #171 stale-run symptom — a stale
        // run with no operator signal), DOWNGRADE to mark-stale so the pane says
        // 'stale', the CLI refuses sends into the wrong run, and the marker names
        // the run it will adopt at the next `orchestra restart` (idle). This is
        // the "refused-or-deferred explicitly" arm-2 contract, and it is a strict
        // improvement for attach too (they previously only warned).
        log.warn(
          `reparent-run: restart refused/failed for ${ws.id} (${res.error ?? 'unknown'}) — ` +
            `marking stale so the new run activates on the next idle restart`,
        );
        await markWorkspaceStaleRun(ws, newAnchorId);
        markedStale.push(ws.id);
      }
    } catch (e) {
      log.warn(`reparent-run: reconcile failed for ${wsId}`, e);
    }
  }
  forwardMailToOthersAfterReparent(oldAnchors); // #439 (review M1): the recipients LEFT BEHIND get what the moved subtree had filed for them
  return { restarted, markedStale, hostResolved };
}

/**
 * #439 (OPS ruling R2) — null when the move is allowed, else the refusal text: the mover or a subtree member holds an OPEN gate / UNANSWERED ask
 * whose counterparty would lie outside its related runs after the move (the exchange could never complete; the waiting side would be excluded from
 * liveness forever). The post-move tree is simulated from the store (no write). A dispatch never refuses (every spawned child has one).
 */
function stalledExchangeRefusal(id: string, newParentId: string | null): string | null {
  try {
    const db = getBus();
    return db ? moveRefusalFor(db, store.workspaces, id, newParentId) : null;
  } catch (e) {
    log.warn(`reparent-run: could not check the open exchanges of ${id}`, e);
    return null;
  }
}

/** #439 (review M1) — after every moved agent is re-derived: unread mail TO agents left outside the subtree, filed in the subtree's runs, follows them once. */
function forwardMailToOthersAfterReparent(oldAnchors: Map<string, string>): void {
  const db = getBus();
  const moved = movedSubtreeSnapshots.get(oldAnchors);
  if (!db || !moved) return;
  try {
    const skip = new Set(oldAnchors.keys()); // every snapshotted agent (the target too) was handled as a mover of its own mail
    const homeOf = (rid: string): string | undefined => { const w = store.getWorkspace(rid); return w ? resolveWaveRunId(w) : undefined; };
    for (const { reader, res } of forwardMailToOthers(db, moved, homeOf, skip)) {
      if (res.forwarded > 0) log.info(`reparent-run: ${res.forwarded} unread message(s) for ${reader} followed it from ${res.fromRuns.join(', ')}`);
      if (res.refusedClosed) log.warn(`reparent-run: the run of ${reader} is closed — its unread mail from the moved subtree stays where it is`);
    }
  } catch (e) {
    log.warn('reparent-run: forwarding mail to the agents left behind failed', e);
  }
}

/** #142 — the workspaces currently in the 'stale run' state (re-parented with
 *  `--no-restart`, live session still on the old run). Sourced from the store
 *  flag, with the NEW run each will adopt on restart (`resolveWaveRunId` against
 *  the current tree). Read by the bus pane via the registered seam (index.ts).
 *  Store-only, so it is correct even when the bus is down (D1). */
export function listStaleRunWorkspaces(): BusStaleRunView[] {
  return store.workspaces
    .filter((w) => w.busRunStale)
    .map((w) => ({ wsId: w.id, branch: w.branch, newRunId: resolveWaveRunId(w) }));
}

/** Clear the 'stale run' state — drop the record flag.
 *  Called by a conversation-preserving restart (which re-derives the run) and
 *  usable from the restart path so a manual `orchestra restart` also un-stales.
 *  Best-effort and idempotent (a workspace that was never stale is untouched). */
export async function clearBusRunStale(id: string): Promise<void> {
  const ws = store.getWorkspace(id);
  if (!ws) return;
  if (ws.busRunStale) {
    const updated: Workspace = { ...ws, busRunStale: undefined };
    await store.upsertWorkspace(updated);
    platform.broadcast('workspace:update', updated);
  }
}

// ---------- Re-parent (attach / detach) ----------

export interface AttachResult {
  ok: boolean;
  id?: string;
  /** The new parent after the call: a workspace id on attach, `null` on detach. */
  parentId?: string | null;
  branch?: string;
  /** #142 — ids whose live session was restarted to pick up the new run. */
  restarted?: string[];
  /** #142 — ids marked 'stale run' because `--no-restart` suppressed the restart. */
  markedStale?: string[];
  /** #379 — ids the HOST answers per CLI call (ADR 0008): new run in effect at their next call; no restart, not stale. */
  hostResolved?: string[];
  error?: string;
}

/** Socket entry point for `/attach`. Re-parents an EXISTING workspace so it nests
 * under an orchestrator in the sidebar, or detaches it back to its own repo
 * section. This is the after-the-fact counterpart to `/spawn`, which sets
 * `parentId` only at creation: an `id` WITH a `parentId` attaches; an `id` with
 * no/empty `parentId` detaches.
 *
 * Attach guards (#439): the child must exist; the parent must exist (ANY agent is
 * a valid parent — `decideAttachTarget`); and the edge must not create a cycle.
 *
 * The cycle check walks the full parent chain. It used to be a bare
 * `parent === id` self-check, justified by "orchestrators are always tree
 * roots" — true when the only orchestrators were repo-less scratch sessions,
 * which nothing ever attaches under. An OPS worktree breaks that premise: one
 * CAN have a `parentId` (an integration branch nested under a higher
 * coordinator), so A→B→A is now reachable and a self-check alone would let it
 * through, hanging every consumer that walks the tree. Idempotent. Never
 * throws; answers `{ ok }`. */
export async function dispatchAttachRequest(input: {
  id?: string;
  parentId?: string | null;
  /** #142 — suppress the conversation-preserving restart; mark 'stale run'
   *  instead (bus sends refused until the session restarts). */
  noRestart?: boolean;
}): Promise<AttachResult> {
  const id = input.id?.trim();
  if (!id) return { ok: false, error: 'missing id' };
  const ws = store.getWorkspace(id);
  if (!ws) return { ok: false, error: `unknown workspace: ${id}` };
  const noRestart = input.noRestart === true;

  const rawParent = typeof input.parentId === 'string' ? input.parentId.trim() : '';

  // Detach: no parent given → clear `parentId`. A dangling parent (deleted
  // orchestrator) still clears here; only an already-rootless workspace is a
  // pure no-op success.
  if (!rawParent) {
    if (ws.parentId === undefined) return { ok: true, id, parentId: null, branch: ws.branch };
    const stalled = stalledExchangeRefusal(id, null);
    if (stalled) return { ok: false, error: stalled };
    // #142 — snapshot the OLD run anchors of this subtree BEFORE the tree moves.
    const oldAnchors = snapshotRunAnchors(id);
    const updated: Workspace = { ...ws, parentId: undefined };
    await store.upsertWorkspace(updated);
    platform.broadcast('workspace:update', updated);
    if (ws.host?.kind !== 'sandbox') await refreshRoleSentinel(updated); // before the restart: the guard follows the new position
    log.info(`detached ${ws.branch} (${id}) from its parent`);
    const { restarted, markedStale, hostResolved } = await reconcileRunAfterReparent(oldAnchors, { noRestart });
    return { ok: true, id, parentId: null, branch: ws.branch, restarted, markedStale, hostResolved };
  }

  // #439: ANY workspace is a valid target (ADR 0012) — only structure refuses: self, unknown / archived target, a CLOSED run, a parent cycle.
  const verdict = decideAttachTarget({
    id,
    parentId: rawParent,
    lookup: (wid) => store.getWorkspace(wid),
    targetRunClosed: (() => {
      try {
        const db = getBus();
        return !!db && runClosedAt(db, rawParent) != null;
      } catch {
        return false;
      }
    })(),
  });
  if (!verdict.ok) return { ok: false, error: verdict.error };
  const parent = store.getWorkspace(rawParent)!;
  // Idempotent re-attach to the same parent.
  if (ws.parentId === rawParent) return { ok: true, id, parentId: rawParent, branch: ws.branch };
  const stalled = stalledExchangeRefusal(id, rawParent);
  if (stalled) return { ok: false, error: stalled };

  // #142 — snapshot the OLD run anchors of this subtree BEFORE the tree moves.
  const oldAnchors = snapshotRunAnchors(id, rawParent); // the TARGET too: becoming an owner flips ITS own run (#439)
  // #434: an ownership that rested on having NO parent (a top-level / dangling-link mission) ends when the workspace is attached under one — it is a MEMBER of the new parent's run
  // again. An owner by kind or by having children keeps it.
  const ownedByLinkOnly = ws.ownsRun === true && !isCoordinatorKind(ws) && !store.workspaces.some((w) => w.parentId === id); // run-position: non-run — the ownership WRITE on attach
  const updated: Workspace = { ...ws, parentId: rawParent, ...(ownedByLinkOnly ? { ownsRun: undefined } : {}) };
  await store.upsertWorkspace(updated);
  platform.broadcast('workspace:update', updated);
  if (ownedByLinkOnly && !coordinatorSentinelWanted(updated, false) && ws.host?.kind !== 'sandbox') await unmarkOrchestratorWorktree(ws.worktreePath); // #440-fu: ownership lost → the hook gate's cache goes with it
  if (ws.host?.kind !== 'sandbox') await refreshRoleSentinel(updated); // before the restart: a member is guarded again
  log.info(`attached ${ws.branch} (${id}) under ${parent.branch} (${rawParent})`);
  await ensureWorkspaceGitIdentity(updated); // #513: idempotent — a member attached after the fact carries the owner's identity too; never throws
  await ensureParentOwnsRun(updated); // #434: the new parent owns a run now (ownsRun + sentinel), not only at the child's next session start
  const { restarted, markedStale, hostResolved } = await reconcileRunAfterReparent(oldAnchors, { noRestart });
  return { ok: true, id, parentId: rawParent, branch: ws.branch, restarted, markedStale, hostResolved };
}

// ---------- Associate an orchestrator with a repo (sidebar grouping only) ----------

export interface SetRepoAssociationResult {
  ok: boolean;
  id?: string;
  branch?: string;
  /** The association after the call: a repo path, or `null` once cleared. */
  repoAssociation?: string | null;
  error?: string;
}

export interface AdoptRepoResult {
  ok: boolean;
  id?: string;
  branch?: string;
  repoPath?: string;
  worktreePath?: string;
  /** The now-unused scratch directory, left on disk for the user to inspect. */
  previousDir?: string;
  /** #142 — ids whose live session was restarted to pick up the new run. */
  restarted?: string[];
  /** #142 — ids marked 'stale run' because `--no-restart` suppressed the restart. */
  markedStale?: string[];
  /** #379 — ids the HOST answers per CLI call (ADR 0008): new run in effect at their next call; no restart, not stale. */
  hostResolved?: string[];
  error?: string;
}

/** Socket entry point for `/adoptRepo`. Gives a REPO-LESS orchestrator a real
 * git checkout, so its agent can read the repo's files — docs, notes, scripts,
 * and its git-tracked `.claude/skills` project skills (which are discovered from
 * the agent's cwd and nowhere else, so nothing short of a checkout reaches
 * them). The workspace keeps `kind: 'orchestrator'` and its whole coordinator
 * identity; what changes is that it stops being scratch-like, so every
 * git/diff/merge/rename/delete path now treats it as the worktree it owns.
 *
 * ORDERING IS THE SAFETY ARGUMENT and the steps are not interchangeable: the
 * worktree is created on disk BEFORE `repoPath` is written to the store. A
 * record carrying a non-empty `repoPath` whose `worktreePath` git does not track
 * is exactly what `pruneOrphanedWorkspaces` hard-deletes on the next launch, so
 * that combination must never be observable — not even briefly. Everything
 * before the single store write is therefore reversible by doing nothing, and a
 * failure leaves the coordinator exactly as it was.
 *
 * The new checkout lives under ORCHESTRA_ROOT, not SCRATCH_ROOT: `teardown`
 * confines its `rm -rf` to the scratch root, `pruneOrphanedWorkspaces` and the
 * size accounting only scan the worktree root, and a real checkout in the
 * directory whose only teardown rule is "recursive delete" is one predicate
 * regression away from losing uncommitted work.
 *
 * The agent's transcript directory is keyed by the mangled worktree path, so the
 * conversation would be orphaned by the move — it is carried across explicitly,
 * along with `.claude/` and `.orchestra/`, so an adopting session keeps its
 * history. The agent's SDK session is stopped first (#378).
 * Idempotent. Never throws; answers `{ ok }`. */
export async function dispatchAdoptRepoRequest(input: {
  id?: string;
  repoPath?: string;
  baseBranch?: string;
  /** #142 — suppress the conversation-preserving restart; mark 'stale run'
   *  instead. (Adopt keeps the orchestrator's OWN run id, so this only matters
   *  if the moved worktree's notice must be re-derived — see the reconcile.) */
  noRestart?: boolean;
}): Promise<AdoptRepoResult> {
  const id = input.id?.trim();
  if (!id) return { ok: false, error: 'missing id' };
  const ws = store.getWorkspace(id);
  if (!ws) return { ok: false, error: `unknown workspace: ${id}` };
  const noRestart = input.noRestart === true;
  if (ws.kind !== 'orchestrator') { // run-position: non-run — repo adoption is a property of the repo-less kind
    return {
      ok: false,
      error:
        'only an orchestrator session can adopt a repo (a git worktree already owns one; a scratch session has no coordinator role to keep)',
    };
  }
  const repoPath = input.repoPath?.trim();
  if (!repoPath) return { ok: false, error: 'missing repoPath' };

  // Idempotent: already adopted this repo and the checkout is still there.
  if (ws.repoPath === repoPath && existsSync(ws.worktreePath)) {
    return {
      ok: true,
      id,
      branch: ws.branch,
      repoPath: ws.repoPath,
      worktreePath: ws.worktreePath,
    };
  }
  if (ws.repoPath) {
    return {
      ok: false,
      error: `already owns a checkout of ${ws.repoPath} — adopting a second repo is not supported`,
    };
  }
  // Must name a repo Orchestra knows, mirroring /spawn's trust check.
  const repo = store.repos.find((r) => r.path === repoPath);
  if (!repo) {
    return { ok: false, error: `unknown repo: ${repoPath} (register it with /addRepo first)` };
  }

  try {
    const baseBranch = input.baseBranch?.trim() || repo.defaultBranch || 'main';
    // The current `branch` is a display LABEL with no git object behind it, so a
    // real branch has to be minted. Keep the label as its name where free, so
    // the sidebar row stays recognisable across the migration.
    const branch = await freeBranchName(repoPath, sanitizeBranchName(ws.branch), '');
    const repoName = path.basename(repoPath);
    const newWorktreePath = path.join(
      ORCHESTRA_ROOT,
      `orchestrator-${repoName}-${sanitizeBranchName(branch)}-${id.slice(0, 8)}`,
    );

    // The agent's cwd is about to change — stop its SDK session (awaited, fail closed: nothing moves under a live
    // agent; a self-adopt cuts the caller's own CLI, the move completes).
    await stopAgentSessionForMove(id, 'adopt-repo');

    await createWorktree(repoPath, branch, baseBranch, newWorktreePath);

    // Carry the session across. The transcript dir is keyed by the MANGLED
    // worktree path (see agent-sdk `transcriptDir`), so without this the
    // conversation history is orphaned by the move.
    const oldDir = ws.worktreePath;
    for (const sub of ['.claude', '.orchestra']) {
      const from = path.join(oldDir, sub);
      if (existsSync(from)) {
        await cp(from, path.join(newWorktreePath, sub), { recursive: true, force: true });
      }
    }
    await carryTranscriptDir(ws, oldDir, newWorktreePath);

    await installOrchestraHooks(newWorktreePath);
    // `dual` sentinel: it coordinates AND owns a branch, which is exactly what
    // the dual-role SessionStart reminder already describes.
    await markOrchestratorWorktree(newWorktreePath, coordinatorRoleOf({ repoPath }) === 'dual');

    // Single store write, worktree already on disk (see the ordering note).
    const updated: Workspace = {
      ...ws,
      repoPath,
      baseBranch,
      branch,
      worktreePath: newWorktreePath,
      name: workspaceDisplayName({ ...ws, repoPath }, branch),
      // A display-only association is now superseded by real ownership.
      repoAssociation: undefined,
    };
    // #142 — snapshot BEFORE the store write so the anchor is resolved against
    // the pre-adopt record. Adopt keeps the orchestrator's OWN run id (it stays
    // its own anchor), so this is normally a no-op for the run — but the worktree
    // PATH moved, so the notice must exist FRESH at the new path (the copied
    // `.orchestra` carries the old one, which names the same run; we rewrite it
    // unconditionally so a run row that now exists is reflected).
    const oldAnchors = snapshotRunAnchors(id);
    await store.upsertWorkspace(updated);
    platform.broadcast('workspace:update', updated);
    log.info(
      `orchestrator ${id} adopted ${repoPath} on branch ${branch} at ${newWorktreePath} (was ${oldDir})`,
    );
    // The worktree moved: write the frozen notice at the NEW path regardless of
    // whether the anchor changed, and start the anchor's run row if missing.
    const adoptAnchor = resolveAnchorInfo(updated);
    maybeStartRunAtAnchor(busRunAnchorDeps, adoptAnchor); // row first: the notice reads it (#433)
    await writeBusSwitchState(newWorktreePath, adoptAnchor.anchorId);
    const { restarted, markedStale, hostResolved } = await reconcileRunAfterReparent(oldAnchors, { noRestart });
    return {
      ok: true,
      id,
      branch,
      repoPath,
      worktreePath: newWorktreePath,
      previousDir: oldDir,
      restarted,
      markedStale,
      hostResolved,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'adopt failed', ...brokeFlag(e) };
  }
}

/** Copy the workspace's Claude Code transcript directory to the one its NEW
 * worktree path will resolve to, so `--continue` and the SDK history backfill
 * both still find the conversation after an adopt moves the directory. Both
 * drivers key that directory on `mangleProjectDir(worktreePath)` under the
 * workspace's pinned account config dir. Best-effort: a missing transcript just
 * means the session had no history yet, which is not a failure. */
async function carryTranscriptDir(
  ws: Workspace,
  oldWorktreePath: string,
  newWorktreePath: string,
): Promise<void> {
  try {
    const base = workspaceAccountConfigDir(ws, undefined) || path.join(os.homedir(), '.claude');
    const from = path.join(base, 'projects', mangleProjectDir(oldWorktreePath));
    const to = path.join(base, 'projects', mangleProjectDir(newWorktreePath));
    if (!existsSync(from) || existsSync(to)) return;
    await cp(from, to, { recursive: true, force: true });
  } catch (e) {
    log.warn(`adopt: could not carry transcript dir for ${ws.id}`, e);
  }
}

/** Socket entry point for `/setRepoAssociation`. Files a repo-less orchestrator
 * under a repo's sidebar section (carrying the subtree it parents with it)
 * instead of the pinned "Orchestrators" section. Passing no path clears it.
 * Idempotent. Never throws; answers `{ ok }`.
 *
 * DISPLAY ONLY — this is the whole contract. It writes `repoAssociation`, never
 * `repoPath`, so the orchestrator gains no checkout, branch, diff, merge or PR,
 * and `/spawn` still refuses to inherit a repo from it. Filling in `repoPath`
 * instead would look equivalent and is not: several git paths treat a non-empty
 * `repoPath` as "this owns a worktree" while guarding only on
 * `kind === 'scratch'` (which does not exclude `'orchestrator'`), and
 * `pruneOrphanedWorkspaces` would then bucket the coordinator under a real repo,
 * fail to find its scratch dir in `git worktree list`, and DELETE the record on
 * the next launch. See `Workspace.repoAssociation` in shared/types.ts.
 *
 * Restricted to the `'orchestrator'` KIND on purpose. A git worktree
 * already groups by its own `repoPath`, so an association there would be
 * a second, competing grouping key; a plain scratch session parents no subtree,
 * so filing it under a repo would drop a lone non-git row into a section of git
 * branches. Both are refused rather than silently ignored, so a caller learns
 * the verb did nothing. */
export async function dispatchSetRepoAssociationRequest(input: {
  id?: string;
  repoPath?: string | null;
}): Promise<SetRepoAssociationResult> {
  const id = input.id?.trim();
  if (!id) return { ok: false, error: 'missing id' };
  const ws = store.getWorkspace(id);
  if (!ws) return { ok: false, error: `unknown workspace: ${id}` };

  const raw = typeof input.repoPath === 'string' ? input.repoPath.trim() : '';

  // Clear: no path given → drop the association, so the orchestrator floats
  // back to the pinned Orchestrators section.
  if (!raw) {
    if (ws.repoAssociation === undefined) {
      return { ok: true, id, branch: ws.branch, repoAssociation: null };
    }
    // Assign `undefined` EXPLICITLY rather than deleting the key: the
    // renderer's `workspace:update` reducer is a merge (`{...old, ...incoming}`),
    // so an omitted key means "no opinion" and would leave the cleared section
    // rendering forever.
    const updated: Workspace = { ...ws, repoAssociation: undefined };
    await store.upsertWorkspace(updated);
    platform.broadcast('workspace:update', updated);
    log.info(`cleared repo association on ${ws.branch} (${id})`);
    return { ok: true, id, branch: ws.branch, repoAssociation: null };
  }

  if (ws.kind !== 'orchestrator') { // run-position: non-run — repo association (display) is a property of the repo-less kind
    return {
      ok: false,
      error:
        'only an orchestrator session can be associated with a repo (a git worktree already groups under its own repo)',
    };
  }
  // Same reason, now reachable within the kind: an orchestrator that has ADOPTED
  // a repo already groups under it, and a second key could only disagree.
  if (ws.repoPath) {
    return {
      ok: false,
      error: `this orchestrator already owns a checkout of ${ws.repoPath} and groups under it`,
    };
  }
  // Must name a repo Orchestra actually knows, mirroring /spawn's trust check —
  // otherwise the sidebar would grow a phantom section for a path with no repo
  // entry behind it.
  const repo = store.repos.find((r) => r.path === raw);
  if (!repo) return { ok: false, error: `unknown repoPath: ${raw}` };

  // Idempotent re-association to the same repo.
  if (ws.repoAssociation === raw) {
    return { ok: true, id, branch: ws.branch, repoAssociation: raw };
  }

  try {
    const updated: Workspace = { ...ws, repoAssociation: raw };
    await store.upsertWorkspace(updated);
    platform.broadcast('workspace:update', updated);
    log.info(`associated orchestrator ${ws.branch} (${id}) with repo ${raw}`);
    return { ok: true, id, branch: ws.branch, repoAssociation: raw };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'set repo association failed', ...brokeFlag(e) };
  }
}

// ---------- Verify a delegated branch landed (coordinator close-out) ----------

export interface VerifyLandedResult {
  ok: boolean;
  id?: string;
  /** The branch whose commits were checked (the child workspace's branch). */
  branch?: string;
  /** The ref the branch was checked against, in the child's repo. */
  target?: string;
  /** Commits on `branch` that are NOT on `target`. 0 = fully landed. */
  unmerged?: number;
  /** One `<short-sha> <subject>` line per unmerged commit, newest first. */
  commits?: string[];
  error?: string;
}

/** Socket entry point for `/verifyLanded` — the mechanical close-out check for
 * coordinators. A child's "done"/"merged" report is a claim, not a state:
 * agents keep committing after they report (review feedback lands late), so a
 * coordinator that trusts the report — or ancestry-checks a SHA the child
 * named earlier — silently strands the late commits. This answers the only
 * question that matters at close: is EVERY commit on the child's branch tip
 * reachable from the target?
 *
 * Target resolution: an explicit `into` ref name (what a repo-less coordinator
 * passes — it has no branch of its own to check against) wins; otherwise the
 * calling workspace's own branch (`from`), the OPS-worktree /
 * integration-branch case, which must live in the same repo as the child.
 * Read-only — never mutates git state. Never throws; answers `{ ok }`. */
export async function dispatchVerifyLandedRequest(input: {
  id?: string;
  from?: string;
  into?: string;
}): Promise<VerifyLandedResult> {
  const id = input.id?.trim();
  if (!id) return { ok: false, error: 'missing id' };
  const ws = store.getWorkspace(id);
  if (!ws) return { ok: false, error: `unknown workspace: ${id}` };
  if (isScratchLike(ws) || !ws.repoPath) {
    return { ok: false, error: `workspace ${ws.branch} (${id}) has no git branch to verify` };
  }
  let target = input.into?.trim() ?? '';
  if (!target) {
    const from = input.from?.trim();
    const caller = from ? store.getWorkspace(from) : undefined;
    if (!caller || isScratchLike(caller) || !caller.repoPath) {
      return {
        ok: false,
        error:
          'no target branch: the calling workspace has no git branch of its own — pass one explicitly with --into <branch>',
      };
    }
    if (caller.repoPath !== ws.repoPath) {
      return {
        ok: false,
        error:
          'caller and child live in different repos — pass the target explicitly with --into <branch>',
      };
    }
    target = caller.branch;
  }
  try {
    const commits = await listUnmergedCommits(ws.repoPath, target, ws.branch);
    return { ok: true, id, branch: ws.branch, target, unmerged: commits.length, commits };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'verify failed', ...brokeFlag(e) };
  }
}

// ---------- Whoami (a workspace's own record) ----------

export interface WhoamiResult {
  ok: boolean;
  id?: string;
  name?: string;
  branch?: string;
  /** Effective kind — records predating the field are worktrees. */
  kind?: 'worktree' | 'scratch' | 'orchestrator'; // run-position: non-run — result type
  /** #440 — the ROLE by POSITION (`roleOf`): LEAD = no parent, OPS = a parent and owns a run, worker = a parent and owns none. */
  role?: RolePosition;
  /** #440 — the run this workspace's bus address belongs to: the run it OWNS (LEAD / OPS), else its direct parent's (worker). */
  runId?: string;
  /** #440 — the run it is a MEMBER of (its direct parent's run) when that differs from `runId` — an OPS under its LEAD; absent for a LEAD and a worker. */
  memberOfRunId?: string;
  /** Parent id, or null when top-level. Agents have no other in-band way to
   * learn this: /peers excludes the caller and omits parentId — so this is what
   * makes tree-shape rules ("if you have a parent, you are the sub-orchestrator
   * level") checkable by the agent they address. */
  parentId?: string | null;
  repoPath?: string;
  baseBranch?: string;
  /** #401: the profil navigateur this workspace carries (the profil principal); null = navigation éphémère.
   *  Present ONLY for the vouched live session of that workspace (session key); absent = the host could not vouch, which is NOT "ephemeral". */
  browserProfile?: { id: string; name: string } | null;
  error?: string;
}

/** Socket entry point for `/whoami`: a workspace's view of its OWN record.
 * Read-only, synchronous store lookup. Never throws; answers `{ ok }`. */
export function dispatchWhoamiRequest(input: { id?: string; key?: string }): WhoamiResult {
  const id = input.id?.trim();
  if (!id) return { ok: false, error: 'missing id' };
  const ws = store.getWorkspace(id);
  if (!ws) return { ok: false, error: `unknown workspace: ${id}` };
  // #401: the held profile is shown ONLY to the vouched live session of `id` (its session key) — `/whoami {id}` is otherwise any-id, and a profile
  // name is the human's sign-in label. No key / superseded / unregistered ⇒ the field is OMITTED (never `null`: that would claim "ephemeral").
  const vouched = !!input.key && sessionKeys().verify(id, input.key) === 'ok';
  const profiles = vouched ? store.getBrowserProfiles() : [];
  const heldId = effectiveProfileId(ws.browserProfileId, profiles);
  const lookup = (x: string) => store.getWorkspace(x);
  const held = heldId === undefined ? undefined : profiles.find((p) => p.id === heldId);
  return {
    ok: true,
    id: ws.id,
    name: ws.name,
    branch: ws.branch,
    kind: ws.kind ?? 'worktree',
    role: roleOf(ws, lookup),
    runId: runIdOf(ws, lookup),
    ...(coordinates(ws) && memberRunOf(ws, lookup) ? { memberOfRunId: memberRunOf(ws, lookup)! } : {}),
    parentId: ws.parentId ?? null,
    repoPath: ws.repoPath,
    baseBranch: ws.baseBranch,
    ...(vouched ? { browserProfile: held ? { id: held.id, name: held.name } : null } : {}),
  };
}

// ---------- Migrate a workspace to a different account ----------

export interface MigrateAccountResult {
  ok: boolean;
  id?: string;
  branch?: string;
  /** The account id the workspace is now pinned to, or null for default login. */
  accountId?: string | null;
  error?: string;
  /** #240: transcripts kept/left in the old config dir (a same-named destination file, a changed source…). Absent = clean. */
  warnings?: string[];
}

/** Move a workspace's Claude Code conversation transcripts from one account's
 * config dir to another's, so `claude --continue` still resolves the session
 * after the pin changes. Claude keys the session off the worktree cwd
 * (`projects/<mangled-cwd>/*.jsonl`), which never changes, so relocating those
 * files under `dstConfigDir` is what preserves continuity. #240: the two dirs are
 * compared by IDENTITY (`sameDir`: symlink, trailing slash, bind mount…), never by
 * string, and nothing is removed that was not first moved/verified elsewhere
 * (`transcript-move.ts`). A genuine fs error propagates so a half-move surfaces
 * instead of silently losing history; a missing source project dir is fine. */
async function moveWorkspaceTranscripts(
  worktreePath: string,
  srcConfigDir: string,
  dstConfigDir: string,
): Promise<MoveReport> {
  if (sameDir(srcConfigDir, dstConfigDir)) return { warnings: [] };
  const mangled = mangleProjectDir(worktreePath);
  return moveProjectTranscripts(path.join(srcConfigDir, 'projects', mangled), path.join(dstConfigDir, 'projects', mangled));
}

/** #240: workspaces with a migration in flight — a 2nd one is refused (two movers of one transcript dir race each other). */
const migrationsInFlight = new Set<string>();

/** Socket/IPC entry point for migrating a workspace to a different account (or
 * back to the default login with a null/empty `accountId`). Per the pinning
 * model, this must relocate the conversation, not just re-label: stop the agent
 * session if it's live, move its transcripts into the target account's config dir,
 * re-pin `accountId` and sync the target account's inherited config. The next
 * start of the Agent view session resumes `ws.sdkSessionId` from the relocated
 * transcript under the new account (#232: no main-side auto-resume).
 *
 * Works for git workspaces AND scratch/orchestrator sessions (their pin drives
 * CLAUDE_CONFIG_DIR the same way; a never-run session simply has no transcript
 * to move). Refuses only an archived workspace. A no-op success when already on
 * the target account. Never throws; answers `{ ok }`. */
export async function dispatchMigrateAccountRequest(input: {
  id?: string;
  accountId?: string | null;
}): Promise<MigrateAccountResult> {
  const id = input.id?.trim();
  if (!id) return { ok: false, error: 'missing id' };
  const ws = store.getWorkspace(id);
  if (!ws) return { ok: false, error: `unknown workspace: ${id}` };
  if (ws.archived) return { ok: false, error: 'cannot migrate an archived workspace' };
  // Scratch/orchestrator sessions are migratable too: they have no repo to
  // snapshot an account from at creation, but the pin (`ws.accountId`) drives
  // their CLAUDE_CONFIG_DIR just like a git workspace, and their conversation
  // lives at `<configDir>/projects/<mangled-scratch-path>/*.jsonl` — so the same
  // stop → move-transcript → re-pin → resume flow applies unchanged.

  // Resolve the target account and decide whether a move is even needed. A
  // null/empty accountId clears the pin → default login. Shared pure logic so
  // the decision is unit-tested (accounts.test.ts) rather than living inline.
  const knownAccountIds = new Set(store.accounts.map((a) => a.id));
  const plan = planAccountMigration(ws.accountId, input.accountId, knownAccountIds);
  if (plan.kind === 'error') return { ok: false, error: plan.error };
  const targetAccountId = plan.targetAccountId;
  if (plan.kind === 'noop') {
    // Already on the target (both a real id or both default login) — no-op.
    return { ok: true, id, branch: ws.branch, accountId: targetAccountId ?? null };
  }
  const currentAccountId = ws.accountId ?? undefined;

  // Resolve source and destination config dirs. A workspace on the default
  // login (no pin) reads/writes its session under `~/.claude`; the same holds
  // for the destination when clearing the pin.
  const defaultDir = path.join(os.homedir(), '.claude');
  const srcConfigDir = workspaceAccountConfigDir(ws, undefined) || defaultDir;
  const targetAccount = targetAccountId
    ? store.accounts.find((a) => a.id === targetAccountId)
    : undefined;
  const dstConfigDir = targetAccount
    ? expandConfigDir(targetAccount.configDir, os.homedir(), process.env) || defaultDir
    : defaultDir;

  // #240: ONE migration per workspace — set synchronously (no await since the validation above), released in the `finally`.
  if (migrationsInFlight.has(id)) return { ok: false, error: 'a migration of this workspace is already in progress' };
  migrationsInFlight.add(id);
  try {
    // A structured (SDK) session captured the OLD account's CLAUDE_CONFIG_DIR at
    // start (buildSdkEnv), so it would keep running on the stale account and may
    // point at a transcript that moveWorkspaceTranscripts is about to move out
    // from under it. Stop it before the move; the next time the user opens the
    // structured view it starts fresh under the new account (resuming
    // ws.sdkSessionId from the now-relocated transcript). Structured sessions are
    // reopened by the renderer on demand, so there is no main-side auto-resume.
    const hadSdkSession = sdkSessionLive(id);
    if (hadSdkSession) {
      const keeperBefore = readTrackedKeeperPid(id);
      await sdkStopIfLive(id);
      // #327: an account migration of a member WITH a kernel scope kills the old keeper and stops what the old-account session left in its scope (the next start opens a NEW scope generation).
      await stopMemberScopeIfAny(id, 'account-migration', () => killKeeperIf(id, keeperBefore, 'account-migration'));
    }
    // Move the conversation before re-pinning so a failure leaves the workspace
    // on its original account (with its history intact) rather than pinned to an
    // account whose config dir has no transcript.
    const moveReport = await moveWorkspaceTranscripts(ws.worktreePath, srcConfigDir, dstConfigDir);
    for (const w of moveReport.warnings) log.warn(`migrate ${id}: ${w}`);

    const updated: Workspace = { ...ws };
    if (targetAccountId) updated.accountId = targetAccountId;
    else delete updated.accountId;
    await store.upsertWorkspace(updated);
    platform.broadcast('workspace:update', updated);
    // Re-broadcast the workspace→account map here rather than only in the IPC
    // handler: the socket route (`orchestra migrate-account`) reaches this
    // function too, and without the push its badge lags until the next poll.
    void refreshAccountsNow().catch(() => {});

    // Materialize the target account's inherited global config into its login
    // dir so the workspace is ready for its next launch.
    if (targetAccount) {
      await syncAccountInheritance(targetAccount, { caller: 'migrate' }).catch((err) =>
        log.warn(`account-inherit: migrate-time sync failed for ${id}`, err),
      );
    }

    log.info(
      `migrated ${ws.branch} (${id}) from account ${currentAccountId ?? 'default'} to ${targetAccountId ?? 'default'}`,
    );
    // #256: a trigger member of an auto-paused run changed account — force a fresh reading of its new account and re-evaluate the run NOW.
    void pauseAutoOnMigrate(id);

    return { ok: true, id, branch: ws.branch, accountId: targetAccountId ?? null, ...(moveReport.warnings.length ? { warnings: moveReport.warnings } : {}) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'migrate failed', ...brokeFlag(e) };
  } finally {
    migrationsInFlight.delete(id);
  }
}

export interface AccountsListResult {
  ok: boolean;
  accounts?: Array<{ id: string; label: string; configDir: string }>;
  error?: string;
}

/** Socket entry point for `/accounts`: a read-only list of the configured
 * accounts (id + label + config-dir template — never a token) so a CLI or LLM
 * caller can discover the account id to pass to `/migrateAccount`. */
export function dispatchAccountsListRequest(): AccountsListResult {
  const accounts = store.accounts.map((a) => ({
    id: a.id,
    label: a.label,
    configDir: a.configDir,
  }));
  return { ok: true, accounts };
}

// ---------- Inter-agent communication ----------
//
// Agents already reach the main process over the same unix socket they use for
// /spawn and /rename. These routes let a running agent (a) discover the other
// live agents and (b) hand a peer a prompt. Delivery of a message is "live" when
// the target has a live SDK session (the text becomes its next turn), "started"
// when a stopped target is woken with it, and falls back to a durable
// per-workspace inbox file otherwise, which the peer drains into context on its
// next SessionStart.

const INBOX_ROOT = path.join(os.homedir(), '.orchestra', 'inbox');

function inboxPathFor(id: string): string {
  return path.join(INBOX_ROOT, `${id}.txt`);
}

export interface StatusResult {
  ok: boolean;
  /** The note as stored after sanitization (absent when cleared). */
  statusText?: string;
  error?: string;
}

/** Set (or clear) a workspace's one-line status note — the `/status` socket
 * route behind `orchestra status`. Sanitization collapses the payload to a
 * single capped line (shared/status-text.ts); an effectively-empty payload
 * CLEARS the note (both fields go absent — the sidebar renders nothing rather
 * than an empty line). Broadcasts the updated record at the mutation site so
 * the sidebar row repaints immediately instead of waiting on a poll. */
export async function dispatchStatusRequest(input: {
  id?: string;
  text?: string;
}): Promise<StatusResult> {
  if (!input.id) return { ok: false, error: 'missing id' };
  const ws = store.getWorkspace(input.id);
  if (!ws || ws.archived) return { ok: false, error: 'unknown workspace' };
  const text = sanitizeStatusText(input.text ?? '');
  const updated: Workspace = {
    ...ws,
    statusText: text || undefined,
    statusTextAt: text ? Date.now() : undefined,
  };
  await store.upsertWorkspace(updated);
  platform.broadcast('workspace:update', updated);
  // PHASE (#120): the store broadcast above stays authoritative; this ALSO
  // records a `status` bus row on a GENUINE change so a coordinator can read a
  // member's phase transitions in total order. The change guard is the positive
  // control the counter reads zero on: an unchanged re-set (same normalized text)
  // writes nothing (acceptance 3). No timer — phase is event-driven off the note
  // write. `recordPhaseChange` is switch-gated (COUNTED, not fired while OFF) and
  // tolerates a null bus (D1), so it can never break `orchestra status`.
  if (phaseChanged(ws.statusText ?? '', text)) {
    recordPhaseChange(resolveWaveRunId(ws), ws.id, text);
  }
  return { ok: true, ...(text ? { statusText: text } : {}) };
}

export interface PeerInfo {
  id: string;
  branch: string;
  /** The nom d'espace the human reads. Absent = he reads the branch. */
  spaceName?: string;
  repo: string;
  status: WorkspaceStatus;
  lastTask?: string;
  /** The peer's agent-authored one-line status note (`orchestra status`) —
   * lets a coordinator scan swarm progress from `peers` alone. Absent when the peer never set one (or cleared it). */
  statusText?: string;
  /** The name before the latest rename (#384) — the CLI prints it as `ex-<previous>`. Absent = never renamed. */
  formerBranch?: string;
  /** #286 Admission: this member's automatic start is HELD for low memory (since-when) — a stall to NOT mistake for a hang. */
  heldForMemory?: { kind: HeldStartKind; since: number };
  /** #789: ERRORED — the last retry of an API-error turn failed; the member makes no turn until told something. Not `idle`. */
  errored?: { since: number; message: string };
  /** Committed diff vs the workspace's base (three-dot shortstat). Present
   * only when the caller asked for `stats`; `null` = couldn't be computed
   * (missing ref / non-git workspace), which is distinct from an all-zero
   * stat (an agent that committed nothing). */
  diff?: { files: number; insertions: number; deletions: number } | null;
}

export interface PeersResult {
  ok: boolean;
  peers?: PeerInfo[];
  error?: string;
}

/** List the other live workspaces so an agent can discover who to talk to.
 * Excludes the caller (`from`) and any archived workspace.
 *
 * `stats: true` additionally computes each git peer's committed diff size vs
 * its base — one `git diff --shortstat` subprocess per peer, so it is opt-in:
 * the comms-resurface hook calls `/peers` on EVERY prompt of EVERY agent, and
 * putting N git spawns on that path would melt the main process (the classic
 * per-workspace × per-poll trap). Coordinators ask for stats explicitly
 * (`orchestra peers --stats`) when sizing up a swarm: a child whose diff
 * dwarfs its siblings' is a coordination smell (duplication), not extra
 * productivity. */
export async function dispatchPeersRequest(input: {
  from?: string;
  stats?: boolean;
}): Promise<PeersResult> {
  const live = store.workspaces.filter((w) => !w.archived && w.id !== input.from);
  const peers: PeerInfo[] = live.map((w) => ({
    id: w.id,
    branch: w.branch,
    repo: path.basename(w.repoPath),
    status: w.status,
    lastTask: w.lastTask ? w.lastTask.slice(0, 200) : undefined,
    statusText: w.statusText,
    ...(w.spaceName ? { spaceName: w.spaceName } : {}),
    ...(w.formerBranch ? { formerBranch: w.formerBranch } : {}),
    ...(erroredInfoOf(w.id) ? { errored: erroredInfoOf(w.id) as { since: number; message: string } } : {}),
    ...(heldStartFor(w.id) ? { heldForMemory: heldStartFor(w.id) as { kind: HeldStartKind; since: number } } : {}),
  }));
  if (input.stats) {
    await Promise.all(
      live.map(async (w, i) => {
        peers[i].diff =
          isScratchLike(w) || !w.repoPath
            ? null
            : await getBranchDiffShortstat(w.repoPath, w.baseBranch, w.branch);
      }),
    );
  }
  return { ok: true, peers };
}

export interface RunRefreezeResult {
  ok: boolean;
  /** The typed outcome from `refreezeMissionRun`, or `refreezeOneSwitch` with `only` (only when `ok`). */
  outcome?: RefreezeMissionOutcome | RefreezeOneSwitchOutcome;
  /** The run id that was targeted (echoed so the CLI prints what it acted on). */
  runId?: string;
  /** The serialized flags now frozen on the mission row (only on `refrozen`). */
  frozenFlags?: string | null;
  error?: string;
}

/**
 * ADMIN RE-FREEZE of a FLAT mission's switch flags (#156): `orchestra run refreeze`.
 *
 * The store side of the verb — it lives HERE, not in the store-less CLI, because
 * the live-child gate needs ground truth the bus cannot see: whether any of the
 * mission's plain children has a live SDK session (`sdkSessionLive`). The mission run id IS its coordinator workspace id (see
 * bus-run-anchor.ts: a top-level orchestrator's run id === its own ws id), so the
 * mission's children are exactly the workspaces transitively parented under it.
 *
 * The pure `refreezeMissionRun` owns the mission/live-child/no-late-insert gate;
 * this function only supplies the bus, the live switches, and the `hasLiveChild`
 * observable, then serializes the outcome for the socket. A null bus (D1) refuses
 * cleanly — there is no run row to refreeze without a bus.
 */
export function dispatchRunRefreezeRequest(input: { runId?: string; only?: string }): RunRefreezeResult {
  const runId = input.runId?.trim();
  if (!runId) return { ok: false, error: 'missing runId' };
  const db = getBus();
  if (!db) {
    return { ok: false, error: 'bus is unavailable — cannot refreeze (no run row without a bus)' };
  }
  // The mission's children = every workspace transitively parented under its
  // coordinator (the run id), minus the coordinator itself. "Live" = a live SDK session (the only
  // agent surface since #233). The predicate lives in the platform-free `anyChildLive`
  // (src/shared/refreeze-liveness.ts) so a test can drive it; here we only wire the real probe.
  const tree = collectWorkspaceTree(runId);
  if (input.only !== undefined) {
    // One switch on a PAUSED run (mission or vague): the coordinator counts too — nobody may be mid-turn.
    const key = mechanismFromWire(input.only.trim());
    if (!key) return { ok: false, error: `unknown switch '${input.only}'` };
    const outcome = refreezeOneSwitch(db, runId, key, getLiveSwitches(), {
      paused: activePauseFor(db, runId) !== null,
      hasLiveChild: anyChildLive(tree.map((w) => w.id), sdkSessionLive),
    });
    const frozen = outcome === 'refrozen-one' ? getRun(db, runId)?.flags : undefined;
    return { ok: true, outcome, runId, ...(frozen !== undefined ? { frozenFlags: serializeSwitches(frozen) } : {}) };
  }
  const children = tree.slice(1); // drop the coordinator root
  const hasLiveChild = anyChildLive(children.map((w) => w.id), sdkSessionLive);
  const outcome = refreezeMissionRun(db, runId, getLiveSwitches(), { hasLiveChild });
  const frozen = outcome === 'refrozen' ? getRun(db, runId)?.flags : undefined;
  return {
    ok: true,
    outcome,
    runId,
    ...(frozen !== undefined ? { frozenFlags: serializeSwitches(frozen) } : {}),
  };
}

/** Every non-archived workspace as `{id, name}`, for the CLI's `send --to`
 *  canonicalizer (#144). Deliberately NOT `/peers` (which excludes the caller and
 *  carries git/status fields): resolution needs the FULL set — a member may send
 *  to its OPS, an OPS to the LEAD — and only id+name, so this is the minimal,
 *  caller-agnostic surface. Archived workspaces are excluded: their ids are dead
 *  and resolving a handle to one would land mail nobody reads. */
export function dispatchResolveHandleRequest(): {
  ok: boolean;
  workspaces: Array<{ id: string; name: string; runId: string; released?: true }>;
} {
  return {
    ok: true,
    workspaces: store.workspaces
      // #350: a released worker is archived but still takes a `dispatch` (marked, so the CLI offers it to no other kind).
      .filter((w) => !w.archived || w.conge?.outcome === 'archived')
      // #221: `runId` lets the store-less CLI prove a `send --to` recipient reachable.
      .map((w) => ({ id: w.id, name: w.name, runId: resolveWaveRunId(w), ...(w.archived ? { released: true } : {}) })),
  };
}

export interface MessageResult {
  ok: boolean;
  // 'live' — target had a live SDK session; the message became its next turn.
  // 'started' — target was stopped, we woke it and handed it the message.
  // 'inbox' — fallback when waking failed; drained on the target's next session.
  delivery?: 'live' | 'started' | 'inbox';
  branch?: string;
  error?: string;
}

const MESSAGE_MAX_CHARS = 8000;

/** Wake a stopped agent and hand it `prompt` as a live turn. Wakes it as a
 * STRUCTURED (SDK) session — resuming the prior conversation (`ws.sdkSessionId`,
 * or a terminal-only workspace's newest on-disk transcript, the same session
 * `--continue` picks) so the woken agent keeps its context; a workspace that
 * never ran starts fresh with the prompt as its opening turn. There is NO
 * other launch path (#227). Returns false when the agent can't be woken
 * (missing / archived / refused / the SDK session failed to start) so the
 * caller falls back (inbox, re-queue, error). Exported for the prompt-queue flusher, which delivers
 * usage-limit-parked prompts through the exact same live-or-wake path as peer
 * messages. */
export async function wakeAgentWithPrompt(
  id: string,
  prompt: string,
  /** #252 fleet PAUSE: 'human' (Send now, Fix checks, Send review) is allowed while the run is paused; AUTO callers (message,
   *  usage-limit auto-resume, timer flush) are refused here and at the sdkSend gate. */
  opts?: { origin?: PauseOrigin },
): Promise<boolean> {
  const ws = store.getWorkspace(id);
  if (!ws || ws.archived) return false;
  // #226: sandbox agents are paused — refuse here too (sdkStartAndDeliver swallows the funnel's refusal; there is no PTY fallback to mask it, #227).
  const paused = sandboxPausedMessage(ws);
  if (paused) {
    log.warn(`wake refused for ${id}: ${paused}`);
    return false;
  }
  const origin: PauseOrigin = opts?.origin ?? 'auto';
  const pausedRun = pauseRefusal(ws, origin);
  if (pausedRun) {
    log.warn(`wake refused for ${id}: ${pausedRun}`);
    return false;
  }
  // A wake is a restore: drop the hibernated chip up front. Idempotent when not hibernated.
  clearHibernated(id);
  // A live structured (SDK) session is the active agent: deliver the prompt as its
  // next turn. Returns true (delivered) so callers treat it exactly like a successful wake.
  if (await sdkDeliver(id, prompt, undefined, opts?.origin)) return true;
  // No live session — STRUCTURED-FIRST wake: start an SDK session (resuming the
  // prior conversation) and hand it the prompt as its opening turn, so the woken
  // agent runs in the Agent view.
  if (await sdkStartAndDeliver(id, prompt, opts?.origin)) {
    // An OWED brief rides first and flips hasInput itself once the CLI's first non-error output lands (agent-sdk `consume`, #227 D7).
    if (!ws.hasInput && !owesOpeningTask(ws)) {
      const updated: Workspace = { ...ws, hasInput: true };
      void store.upsertWorkspace(updated).then(() => {
        platform.broadcast('workspace:update', updated);
      });
    }
    return true;
  }
  // #227: no PTY fallback — false lets the callers fall back (inbox / re-queue / re-mark / error row already in the view).
  return false;
}

/** #287: the bring-up prompt of a HELD peer-message wake — content-free; the parked message reaches the agent through its inbox hook (SessionStart / UserPromptSubmit
 *  drain the inbox file) exactly as every other inbox-parked message does. Nothing re-releases the block: a 2nd delivery would duplicate what the hook already drained. */
const HELD_MESSAGE_WAKE_PROMPT = 'Orchestra: memory is back — you were woken to read the messages parked for you (they are printed above).';
async function wakeHeldMessageTarget(id: string): Promise<void> {
  if (!isSleeping(id)) return; // an earlier site's release (e.g. the bus order) already brought the member up: a content-free bring-up turn would be an extra turn
  await wakeAgentWithPrompt(id, HELD_MESSAGE_WAKE_PROMPT);
}

/** Deliver a prompt from one agent to another. If the target has a live SDK
 * session the message becomes its next turn (live). If the target is stopped we
 * WAKE it — start its agent (resuming prior context) and hand it the message as
 * a live turn — so a delegated peer acts on the message right away. Only if
 * waking fails do we fall back to the durable inbox file, which the target
 * drains into context on its next SessionStart. */
export async function dispatchMessageRequest(
  input: {
    from?: string;
    to: string;
    text: string;
    /** #169 — the surviving out-of-band escape. When set, the fleet-coordination
     *  refusal below is bypassed (the liveness poke path, #172 life-support). */
    emergency?: boolean;
  },
): Promise<MessageResult> {
  // #441 — the OLD channel is CLOSED: a send without `--emergency` is refused for EVERY target (a parent, a child, a
  // sibling, an unrelated agent) with the equivalent `orchestra send`. Checked BEFORE the delivery body: a refused send
  // delivers nothing. The DECISION is the pure `decideMessageChannel` (src/shared), unit-tested without this module's
  // Electron/store chain. The echoed command carries the FULL text (trimmed, never capped): a silently shortened command
  // would not be the equivalent one (the delivery body below caps for the session, not for the refusal).
  const gate = decideMessageChannel({
    emergency: input.emergency === true,
    to: input.to,
    text: input.text.trim(),
  });
  if (!gate.allow) {
    return { ok: false, error: gate.error };
  }
  // #441-fu: `--emergency` stays the PRE-#441 poke — text into the reader's session and NOTHING on the bus. The #116 shadow mirror
  // that used to file a `dispatch` row in the recipient's run here is retired: with the old channel closed there is no shadow to
  // compare, and a stranger's emergency must not become a dispatch in the target's run (#436: only a coordinator dispatches).
  return dispatchMessageRequestUnmirrored(input);
}

async function dispatchMessageRequestUnmirrored(
  input: {
    from?: string;
    to: string;
    text: string;
  },
): Promise<MessageResult> {
  const text = input.text.trim().slice(0, MESSAGE_MAX_CHARS);
  if (!text) return { ok: false, error: 'empty text' };
  const target = store.getWorkspace(input.to);
  if (!target || target.archived) return { ok: false, error: 'unknown target workspace' };
  if (input.to === input.from) return { ok: false, error: 'cannot message yourself' };

  const fromWs = input.from ? store.getWorkspace(input.from) : undefined;
  const fromBranch = fromWs?.branch ?? 'external';
  const fromId = input.from ?? 'external';
  // Keep only \n inside the body (CR-strip) — the message becomes a user turn verbatim.
  const body = formatPeerMessage(fromBranch, fromId, text).replace(/\r/g, '');

  // A live structured (SDK) session takes the message as its next turn ("live"); checked first so
  // a live session always wins over a wake. (sdkDeliver reports false when no session is live.)
  // Tag the delivery STRUCTURALLY (issue #56). We already know exactly who sent
  // it, so the structured view never has to guess from the text: the tag rides
  // onto the user-message event and renders as a compact collapsible row instead
  // of a full user bubble. Only this dispatcher sets it — a composer prompt
  // travelling the same `sdkSend` path stays untagged and unaffected.
  const peerOrigin: PeerOrigin = { kind: 'peer', from: fromId, name: fromBranch };
  // 'live' MUST MEAN THE MESSAGE BECAME THE TARGET'S TURN (issue #57 fault b).
  // This used to report 'live' the moment the turn was pushed onto the session
  // queue — but a queued turn can be discarded without running: the
  // session ends with turns queued (consume's finally), the prompt is
  // cancelled from the tray, or the session is stopped. The sender had already
  // been told 'Delivered (live).' and was never corrected. That is the silent
  // half of #57, and it is the dangerous half: a duplicated order is idempotent
  // against a ledger, a dropped one is invisible.
  //
  // So we now WAIT for the turn to actually start, and every non-'started'
  // outcome falls through to the durable inbox rather than claiming delivery.
  // Reporting the weaker TRUE status beats reporting the stronger false one.
  // #252 fleet PAUSE (ledger #261 row 18, incl. broadcast / --emergency): a message to a member of a paused run is NOT delivered
  // (no live turn, no wake) — parked in the durable inbox, which a HUMAN prompt or the lift drains. Checked at THIS moment.
  const pausedRun = pauseRefusal(target, 'auto');
  if (pausedRun) {
    log.info(`message to ${input.to}: ${pausedRun} — parked in inbox, not delivered`);
    if (await queueInbox(input.to, body)) return { ok: true, delivery: 'inbox', branch: target.branch };
    return { ok: false, error: 'inbox write failed' };
  }
  const confirmed = await sdkDeliverConfirmed(input.to, body, peerOrigin);
  const reported = reportedDeliveryFor(confirmed);
  if (reported === 'live') {
    return { ok: true, delivery: 'live', branch: target.branch };
  }
  if (requiresInboxFallback(confirmed)) {
    // The structured session took it and then discarded it (or is still sitting
    // on it). Park the message durably so it is not lost, and tell the sender
    // the TRUTH about where it ended up — never 'live'.
    if (await queueInbox(input.to, body)) {
      log.info(
        `message to ${input.to}: live delivery ${confirmed} — parked in inbox instead of reporting 'live'`,
      );
      return { ok: true, delivery: 'inbox', branch: target.branch };
    }
    return {
      ok: false,
      error:
        confirmed === 'dropped'
          ? 'the target discarded the message before running it, and the inbox fallback failed'
          : 'the target never started the message, and the inbox fallback failed',
    };
  }

  // #287 Admission: a stopped FLEET member's wake would START a process — under low memory it WAITS. The message is parked durably in the inbox (the existing
  // fallback, reported honestly as 'inbox') and the queue wakes the member when its turn comes; its inbox hook drains the block on that very prompt.
  if (await wakeHeldForMemory(target, () => wakeHeldMessageTarget(input.to), { site: 'message', reenters: false })) {
    if (await queueInbox(input.to, body)) return { ok: true, delivery: 'inbox', branch: target.branch };
    dropWakeSite(input.to, 'message'); // nothing parked → nothing to wake it for (this site only: a held spawn / restart of the member stays queued)
    return { ok: false, error: 'inbox write failed' };
  }
  // Target stopped — wake it and deliver the message as its next turn.
  try {
    if (await wakeAgentWithPrompt(input.to, body)) {
      // Insurance: if the woken agent exits almost immediately (e.g. a resume
      // that finds no session and bails), the live inject was lost. Park it so
      // the next successful start still delivers it. A healthy woken agent keeps
      // its SDK session live, so this is a no-op in the normal case (and never
      // double-delivers an already-queued turn via the inbox — same guard as
      // the prompt-queue flusher's re-queue insurance).
      const to = input.to;
      setTimeout(() => {
        if (!sdkSessionLive(to)) void queueInbox(to, body);
      }, 5000);
      return { ok: true, delivery: 'started', branch: target.branch };
    }
  } catch (e) {
    log.warn(`wake-on-message failed for ${input.to}`, e);
  }

  // Couldn't even start the agent — park the message. The inbox hook prints +
  // clears this file the next time the target agent starts a session.
  if (await queueInbox(input.to, body)) {
    return { ok: true, delivery: 'inbox', branch: target.branch };
  }
  return { ok: false, error: 'inbox write failed' };
}

/** One target's outcome inside a broadcast. Mirrors {@link MessageResult} but
 * always carries the `id` it belongs to: a broadcast report that cannot say
 * WHICH target got which status is indistinguishable from one status copied N
 * times, which is the exact failure the report shape exists to prevent. */
export interface BroadcastTargetResult {
  id: string;
  ok: boolean;
  branch?: string;
  delivery?: 'live' | 'started' | 'inbox';
  error?: string;
}

export interface BroadcastResult {
  /** TRUE only when EVERY target succeeded. A partial failure is `false` — the
   * CLI turns this into a non-zero exit, so a 3-of-7 failure can never hide
   * behind a success code. */
  ok: boolean;
  results?: BroadcastTargetResult[];
  /** Set only when the broadcast could not be attempted AT ALL (no caller id,
   * no targets, bad input) — i.e. `results` is absent and there is nothing
   * per-target to report. */
  error?: string;
}


/** Deliver ONE prompt to MANY targets, reporting each target independently.
 *
 * Field evidence (issue #86): a wave-6 emergency E2E halt took 7 sequential
 * `orchestra message <id>` calls — slow exactly when speed matters, and with no
 * aggregate view of who actually received it.
 *
 * Semantics, all deliberate:
 *  - **Every target is attempted.** No abort-on-first-failure: the whole point
 *    of a broadcast halt is that it reaches everyone, so one unknown id must not
 *    strand the other six.
 *  - **Per-target outcome**, each through the SAME `dispatchMessageRequest` used
 *    by the single-target form, so `live`/`started`/`inbox` keep their exact
 *    existing meanings rather than growing a second, subtly-different ladder.
 *  - **`ok` is the AND of every target**, so a partial failure is a failure. The
 *    caller reports it as a non-zero exit; an all-or-nothing 0 would hide the
 *    three targets that never got the halt.
 *  - **Concurrent.** Each target's live path waits up to DELIVERY_START_TIMEOUT_MS
 *    (10s) for the turn to start, so dispatching sequentially makes those bounds
 *    ADD UP — a 7-target halt would not even attempt target #7 until T+60s. Since
 *    the ticket exists because sequential sends were "slow exactly when speed
 *    matters", the deliveries run concurrently via `allSettled` and the report is
 *    re-ordered back into the caller's target order.
 *  - **Duplicate ids collapse.** `--to a,b,a` messages `a` once; delivering the
 *    same halt twice is not harmless (it becomes two turns for the target).
 *
 * A caller that names ITSELF gets one `cannot message yourself` line among the
 * others (the existing refusal, unchanged) rather than a whole-command abort —
 * a per-target mistake stays per-target. */
export async function dispatchBroadcastMessageRequest(input: {
  from?: string;
  /** Explicit target ids (`--to`). Mutually exclusive with `children`. */
  to?: string[];
  /** Resolve targets as the caller's direct children (`--children`). */
  children?: boolean;
  text: string;
  /** #169 P4 (review F3, LEAD ruling D-W8-1). A broadcast is NOT a bypass by
   *  virtue of its shape — an ordinary `--to <peer>` of coordination text must be
   *  refused (#441: for every target) exactly like the positional path, or arbitrary
   *  fleet coordination dodges the bus via `--to`. Only an EXPLICIT `--emergency`
   *  (the #86 group-stop) bypasses, and it does so by passing this flag THROUGH to
   *  each per-target `dispatchMessageRequest` (never by hard-coding `true`). */
  emergency?: boolean;
}): Promise<BroadcastResult> {
  const text = input.text.trim();
  if (!text) return { ok: false, error: 'empty text' };

  let targets: string[];
  if (input.children) {
    // A children-broadcast is meaningless without a known caller: there is no
    // sensible "children of nobody". Refuse by NAME rather than resolving to an
    // empty set, or an emergency halt sent from a plain shell would report a
    // cheerful success having reached nobody.
    if (!input.from) {
      return { ok: false, error: 'cannot resolve --children: no caller workspace id' };
    }
    // Resolved SERVER-SIDE on purpose: `/peers` deliberately omits `parentId`,
    // and having the caller enumerate children and THEN send races the store —
    // a workspace spawned or archived in that gap is silently missed by an
    // emergency halt. Same flat-list filter the sidebar's own child lookup uses.
    targets = resolveDirectChildTargets(store.workspaces, input.from);
    if (targets.length === 0) {
      // NAMED outcome, not a silent success — see above.
      return { ok: false, error: 'no children to message' };
    }
  } else {
    targets = normalizeExplicitTargets(input.to ?? []);
    if (targets.length === 0) return { ok: false, error: 'no targets' };
  }

  // CONCURRENT, and this is the ticket's point rather than an optimisation.
  //
  // Each target's delivery awaits `sdkDeliverConfirmed`, which is bounded by
  // DELIVERY_START_TIMEOUT_MS (10s, sdk-delivery.ts) and can then additionally
  // await a wake. Dispatching sequentially makes those bounds ADD UP: for the
  // 7-target wave-6 halt that motivated issue #86, target #7 is not even
  // ATTEMPTED until T+60s if the six ahead of it each time out. The first cut of
  // this ticket did exactly that, on the reasoning that sequential is "at worst
  // identical to today's baseline of N sequential sends" — true, and beside the
  // point: the ticket exists because N sequential sends were "slow exactly when
  // speed matters". A broadcast no faster than the thing the ticket calls too
  // slow delivers the aggregate report but not the aggregate speed.
  //
  // The aggravating case is the one you actually broadcast about: a HUNG agent
  // is precisely what consumes the full 10s, so the targets most likely to
  // delay everyone behind them are the ones an emergency halt is aimed at.
  //
  // Concurrency is safe here because each target is already an independent unit:
  // `dispatchMessageRequest` resolves its own workspace, delivers to its own
  // session and writes its own inbox file, sharing no mutable state across
  // targets. `allSettled`, not `all`, so one thrown target cannot discard the
  // outcomes of the others — the whole point of the report is that a partial
  // failure stays visible per target.
  const results = await deliverToTargets(
    targets,
    async (id) => {
      // #169 P4 (review F1→F3, LEAD ruling D-W8-1) — pass the caller's EXPLICIT
      // emergency flag THROUGH per target, never a hard-coded `true`. The #86
      // group-stop (`--emergency --to`/`--children`) thereby bypasses the
      // closed-channel refusal and still lands, while
      // a plain `--to <peer>` of coordination text is refused exactly like the
      // positional path — so a broadcast is no longer a bypass by virtue of shape.
      const r = await dispatchMessageRequest({
        from: input.from,
        to: id,
        text,
        emergency: input.emergency === true,
      });
      return {
        ok: r.ok,
        ...(r.branch ? { branch: r.branch } : {}),
        ...(r.delivery ? { delivery: r.delivery } : {}),
        ...(r.error ? { error: r.error } : {}),
      };
    },
    (id, reason) => log.warn(`broadcast delivery threw for ${id}`, reason),
  );

  return { ok: results.every((r) => r.ok), results };
}

/** Append a formatted message block to a workspace's inbox file. Returns false
 * on write failure. The inbox SessionStart/UserPromptSubmit hook prints + clears
 * this file on the target's next session, and the composer inbox tray (#64)
 * parses the same framing.
 *
 * The body is SANITIZED first: a line of 40+ `=` inside a message would
 * otherwise be indistinguishable from the block delimiter, splitting one
 * message into several rows in the tray — and since removal re-serializes the
 * file from that parse, acting on a phantom row destroyed a NEIGHBOURING real
 * message (measured; see `sanitizeInboxBody`). Guarding here rather than in the
 * parser keeps "one appended block is one message" true by construction. */
async function queueInbox(id: string, body: string): Promise<boolean> {
  try {
    const block = `\n${INBOX_DELIMITER}\n${sanitizeInboxBody(body)}\n${INBOX_DELIMITER}\n`;
    // Serialized per-path so two concurrent large appends cannot splice one
    // block inside another (issue #93 — O_APPEND is atomic per write(2), not per
    // multi-chunk appendFile). appendInboxBlock also mkdir's the parent.
    await appendInboxBlock(inboxPathFor(id), block);
    return true;
  } catch (e) {
    log.warn(`inbox write failed for ${id}`, e);
    return false;
  }
}

/** Remove a workspace's queued inbox on hard delete so a recycled id can't
 * inherit stale messages. Best-effort. */
async function clearInbox(id: string): Promise<void> {
  try {
    await rm(inboxPathFor(id), { force: true });
  } catch {
    /* best-effort */
  }
}

/** Return a branch name not already taken in the repo. `desired` is returned
 * as-is when free (or when it equals the workspace's own current branch, which
 * is a no-op rather than a collision); otherwise a numeric suffix is appended
 * (-2, -3, …). Empty string if `desired` is empty or no slot is found. */
async function freeBranchName(repoPath: string, desired: string, current: string, opts?: BranchSlotOptions): Promise<string> {
  if (!desired) return '';
  return freeBranchSlot(await listBranches(repoPath), desired, current, opts); // shared/branch-slots.ts: the suffix rule, pure + tested
}

/** Switch the workspace to an existing branch. The worktree dir stays put —
 * branch is just a property. On success, stops the agent session
 * so it restarts against the new branch's files (any in-memory state from
 * the old branch would be stale), lazily, on the next send. */
export async function switchWorkspaceBranch(id: string, branch: string): Promise<Workspace> {
  const ws = store.getWorkspace(id);
  if (!ws) throw new Error('workspace not found');
  if (ws.branch === branch) return ws;

  // Run the git switch FIRST, while the agent session is still alive. If it
  // fails — e.g. the branch is already checked out in another worktree, or the
  // working tree would be clobbered — we throw without tearing anything down,
  // so the live session keeps running and the BranchPicker surfaces the error.
  await switchWorktreeBranch(ws.worktreePath, branch);

  // The STRUCTURED session is a live subprocess with the OLD branch baked into
  // its env (ORCHESTRA_BRANCH) and its context: stop it so the next send starts
  // against the new branch. Lazy restart (the renderer's next send re-opens it)
  // matches the SDK lifecycle everywhere else; without this the live session
  // kept stale branch context.
  await sdkStopIfLive(id);

  // The user explicitly chose this branch — a human pin (naming policy): never
  // auto-rename it, even if the workspace was still in its initial "awaiting first prompt" state.
  const decision = decideRename(ws, { kind: 'human' });
  if (!decision.allow) throw new Error(decision.error);
  const repoName = path.basename(ws.repoPath);
  const updated: Workspace = {
    ...ws,
    branch,
    name: `${repoName} · ${branch}`,
    hasInput: false,
    ...pinFields(ws, decision.pin),
  };
  await store.upsertWorkspace(updated);
  platform.broadcast('workspace:update', updated);
  return updated;
}

// ---------- Per-workspace Claude Code hooks ----------
//
// Two responsibilities live in the same `<worktree>/.claude/settings.local.json`:
//
// 1. Agent-driven branch rename. A SessionStart hook injects an instruction
//    telling the agent to rename the branch via the orchestra socket once it
//    understands the work. The hook gates on `ORCHESTRA_BRANCH_AUTO=1`, which
//    main only sets when `branchManuallySet === false` — so the instruction
//    stops appearing after the first successful rename (or after the user
//    types a name in the UI).
//
// 2. Activity tracking. UserPromptSubmit + Stop + Notification + PreToolUse +
//    PostToolUse(+Failure) + PostToolBatch hooks each append one JSON line to a durable per-workspace
//    spool file (via `.orchestra/orchestra-hook.sh`) that orchestra tails, so
//    workspace status flips running ↔ waiting from Claude's own lifecycle
//    events. A local append is atomic and never blocks, which is why this
//    replaced the old `curl --max-time 1` socket POST that silently dropped
//    events whenever orchestra's event loop was busy. The helper self-gates on
//    $ORCHESTRA_WS_ID so it's a no-op when claude is run outside orchestra.
//

// Every activity hook delegates to the same installed helper, passing the
// event name as $1. The `-f` guard + `|| true` make a genuinely-missing script
// (claude run outside a worktree orchestra manages) a silent no-op rather than
// a hook error, mirroring the rename/spawn hooks.
function activityHookCmd(event: string): string {
  return (
    'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/orchestra-hook.sh"; ' +
    `[ -f "$f" ] && bash "$f" ${event} || true`
  );
}

const HOOK_ACTIVITY_SUBMIT_CMD = activityHookCmd('submit');
const HOOK_ACTIVITY_STOP_CMD = activityHookCmd('stop');
const HOOK_ACTIVITY_NOTIFY_CMD = activityHookCmd('notify');
const HOOK_ACTIVITY_PRETOOL_CMD = activityHookCmd('pretool');
const HOOK_ACTIVITY_POSTTOOL_CMD = activityHookCmd('posttool');
// A tool call can END without PostToolUse (#199 residual, T6b): a FAILED call fires
// PostToolUseFailure instead, and a DENIED call fires neither — only the batch's
// PostToolBatch. Unwired, each strands its pretool until a false "hung mid-call".
const POSTTOOL_HOOK_EVENTS = ['PostToolUse', 'PostToolUseFailure'] as const;
const HOOK_ACTIVITY_TOOLBATCH_CMD = activityHookCmd('toolbatch');
// SessionStart, whose payload `source` distinguishes startup/resume from
// clear/compact — the two moments the persisted context-size badge goes stale
// (compaction/clearing rewrites the context without any turn-end hook firing).
const HOOK_ACTIVITY_SESSION_CMD = activityHookCmd('session');

// SessionStart hook delegates to a small shell script we drop into the
// worktree. Inlining the multi-line instruction in a single JSON-encoded
// hook command requires brutal quote-escaping, and a script file is far
// easier to read and modify. Resolved against $ORCHESTRA_WORKTREE (the
// absolute worktree root, set on the session env) rather than a relative path, so
// it still works after the agent `cd`s into a subdirectory — the relative form
// raised "No such file or directory" on every prompt once cwd left the root.
// The -f guard + `|| true` make a genuinely-missing script a silent no-op
// instead of a hook error.
const HOOK_SESSION_START_RENAME_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/rename-instruction.sh"; [ -f "$f" ] && bash "$f" || true';

// The spawn / comms / repo-routes capabilities are no longer advertised by
// SessionStart hooks. They moved to Claude Code project skills
// (orchestra-spawn / orchestra-comms / orchestra-repos), so only each skill's
// one-sentence description loads up front and the full CLI reference loads on
// demand — instead of ~1k tokens of prose re-billed as transcript every turn.

// Peer-gated comms reminder, fired on every UserPromptSubmit (the script
// self-silences when no sibling agents exist), so the comms capability is never
// missed once a peer actually shows up — not just at the context-free start.
// Now a single line pointing at the `orchestra-comms` skill, not the full
// command block (that lives in the skill body).
const HOOK_COMMS_RESURFACE_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/comms-resurface.sh"; [ -f "$f" ] && bash "$f" || true';

// Drains any queued peer messages into context. Runs on SessionStart AND every
// UserPromptSubmit so a message that landed in the inbox while the agent was
// between turns surfaces promptly (the script self-clears the file once read).
const HOOK_INBOX_DELIVER_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/inbox-instruction.sh"; [ -f "$f" ] && bash "$f" || true';

// Standing delegation reminder for orchestrator sessions, fired on
// SessionStart ONLY (the script self-silences on non-orchestrator workspaces).
// SessionStart covers startup, resume, clear AND post-compaction — exactly the
// moments where the one-time --append-system-prompt brief (or the skill's
// role text) gets summarized away and an orchestrator starts doing
// child-sized work itself. Deliberately NOT wired to UserPromptSubmit: a
// per-turn injection accumulates one copy per turn in the transcript and is
// re-billed as input on every later turn — the same compounding tax that
// pushed the capability prose into skills. Hard enforcement between
// SessionStarts is the zero-token orchestrator-guard PreToolUse hook below.
const HOOK_ORCHESTRATOR_INSTRUCTION_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/orchestrator-instruction.sh"; [ -f "$f" ] && bash "$f" || true';

// Field-guide injection for spawned children, SessionStart only (same cadence
// rationale as the orchestrator reminder: per-turn injections compound in the
// transcript, while SessionStart covers startup/resume/clear/post-compaction —
// exactly when previously-injected context was lost).
const HOOK_FIELDGUIDE_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/fieldguide-instruction.sh"; [ -f "$f" ] && bash "$f" || true';

// Hard enforcement of the orchestrator contract: a PreToolUse hook on the
// file-editing tools that DENIES the call (exit 2 → the agent sees the stderr
// and must change course) when an orchestrator edits files belonging to
// another workspace. Unlike an injected reminder this costs zero tokens until
// the agent actually drifts, and the deny message re-teaches delegation at
// the exact moment of the violation — the cheapest, most effective channel.
// No `|| true` (#446): it turned the script's exit 2 into 0, so the deny never landed.
const HOOK_ORCHESTRATOR_GUARD_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/orchestrator-guard.sh"; [ -f "$f" ] || exit 0; bash "$f"';

// Tools the orchestrator guard intercepts: the file-mutation tools only
// (MultiEdit is retired but kept for older Claude Code versions). Everything
// else — including Bash, which the orchestrator needs for the `orchestra`
// CLI — stays unguarded.
const ORCHESTRATOR_GUARD_MATCHER = 'Edit|MultiEdit|Write|NotebookEdit';

// Denies a tool call naming a NEW entry at $HOME root (agents littered ~ with
// rigs/logs); points them at ~/.orchestra/agent-tmp/<wsid>/. See home-root-guard.ts.
// No `|| true`: it turns the script's exit 2 into 0 and the deny never lands.
const HOOK_HOME_ROOT_GUARD_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/home-root-guard.sh"; [ -f "$f" ] || exit 0; bash "$f"';

// Denies a tool call naming a NEW entry directly in /tmp (tmpfs = RAM) when the session has a disk
// TMPDIR; points at it. See tmp-guard.ts / agent-tmpdir.ts. No `|| true` (same reason as above).
const HOOK_TMP_GUARD_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/tmp-guard.sh"; [ -f "$f" ] || exit 0; bash "$f"';

// Self-modification notice for agents working on Orchestra's OWN repo, fired
// on SessionStart only (startup / resume / clear / post-compaction — the same
// context-reset moments as the orchestrator reminder). The script self-gates
// on the worktree actually being the Orchestra codebase, so it is installed
// unconditionally like every other hook and stays silent everywhere else.
const HOOK_SELF_MODIFY_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/self-modify-instruction.sh"; [ -f "$f" ] && bash "$f" || true';

// Fleet-bus switch states, SessionStart only (#118, ledger #123). Tells the
// agent — and the fleet skill that branches on it — which bus mechanisms are
// AUTHORITATIVE for this run and which are merely COUNTED. Same cadence
// rationale as the other SessionStart injections: the switch set is frozen for
// the run, so re-printing it every turn would buy nothing and be re-billed as
// input forever.
const HOOK_BUS_SWITCHES_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/bus-switches-instruction.sh"; [ -f "$f" ] && bash "$f" || true';

// Bloc HTML instruction (#418), SessionStart only: printed when the session's CLI carries ORCHESTRA_BLOC_HTML (set at ITS start from the switch).
// The Agent tool's sub-agents fire no SessionStart, so they never get it.
const HOOK_BLOC_HTML_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/bloc-html-instruction.sh"; [ -f "$f" ] && bash "$f" || true';

// #850: the fil lié workspace's `orchestra slack reply` rule, SessionStart only (re-injected after a compaction); silent unless the CLI carries ORCHESTRA_SLACK_FIL_LIE.
const HOOK_SLACK_LINKED_THREAD_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/slack-fil-lie-instruction.sh"; [ -f "$f" ] && bash "$f" || true';
// #1078: the écoute standing rules, SessionStart only (after a compaction too); the script asks the host and is silent unless this workspace listens.
const HOOK_SLACK_LISTENING_CMD =
  'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/slack-ecoute-rules.sh"; [ -f "$f" ] && bash "$f" || true';

// #233: the SessionStart readiness-sentinel hook (touched $ORCHESTRA_READY_FILE for the PTY task injector) is retired — evicted from installed settings.
const isRetiredReadyCmd = (cmd: string): boolean => cmd.includes('ORCHESTRA_READY_FILE');

const RENAME_INSTRUCTION_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra. Asks the agent, on its first prompt, to name its
# auto-generated branch and to give the workspace the name the human reads. ONCE:
# a name that keeps moving loses the person reading it. Runs on SessionStart AND
# UserPromptSubmit until the rename lands.
#
# Gated on ORCHESTRA_BRANCH_AUTO=1 (orchestra sets it only while a human hasn't
# pinned the name and auto-renames remain). The live stage comes from the
# .branch-renamed sentinel (written by the /rename handler, fresher than the
# per-pty env) when present, else ORCHESTRA_AUTO_RENAME_COUNT — so the wording
# advances and the nudge self-disables the instant a rename lands, before any
# pty restart. The branch NAME is likewise read live from git (the per-pty
# ORCHESTRA_BRANCH env is frozen at spawn and goes stale the moment a rename
# lands mid-session), falling back to that env only if git can't be reached.
[ "\${ORCHESTRA_BRANCH_AUTO:-0}" = "1" ] || exit 0
[ -n "\${ORCHESTRA_SOCK:-}" ] || exit 0
worktree="\${ORCHESTRA_WORKTREE:-.}"
sentinel="\$worktree/.orchestra/.branch-renamed"
count="\${ORCHESTRA_AUTO_RENAME_COUNT:-0}"
if [ -f "\$sentinel" ]; then
  s="\$(cat "\$sentinel" 2>/dev/null)"
  case "\$s" in ''|*[!0-9]*) : ;; *) count="\$s" ;; esac
fi
branch="\$(git -C "\$worktree" rev-parse --abbrev-ref HEAD 2>/dev/null)"
[ -n "\$branch" ] && [ "\$branch" != "HEAD" ] || branch="\${ORCHESTRA_BRANCH:-unknown}"
# Budget spent → retire the nudge mid-session (belt-and-braces; the env gate
# also flips off on the next pty restart).
[ "\$count" -ge ${MAX_AUTO_RENAMES} ] 2>/dev/null && exit 0
cat <<EOF
[orchestra] This workspace is on the auto-generated branch '\$branch' and has no name yet. Name it NOW, on this very first prompt, with this exact command (do NOT use 'git branch -m'):

  orchestra workspace rename "\\\$ORCHESTRA_WS_ID" "<new-branch-name>" --space-name "<name the human reads>"

- <new-branch-name>: short kebab-case (3-6 words), e.g. add-stripe-webhook-retry.
- <name the human reads>: what the work is ABOUT, in the language the human writes to you, a few plain words (${SPACE_NAME_MAX} characters max), e.g. "Relance des webhooks Stripe". No kebab-case, no ticket id, no skill or command name. It is written ONCE and stays for the life of the workspace, so name the subject, not the first step.

On success it prints "Renamed to <final-name>"; on failure it prints an error. Later, change the human's name only if he asks: orchestra workspace name <workspace-id> "<name>".
EOF
`;

// ---------- Capability skills ----------
//
// Orchestra's standing capabilities — spawn a parallel agent, talk to peers,
// register repos / delete workspaces — used to be advertised in full prose
// (with embedded curl payloads) on every SessionStart. That text then lived in
// the conversation transcript and was reprocessed as INPUT on every subsequent
// turn, so a ~1k-token one-time fact silently became a per-turn tax that grows
// with conversation length.
//
// They are now packaged as Claude Code project skills under
// `<worktree>/.claude/skills/<name>/SKILL.md`. Only each skill's `description`
// (a single tight sentence, ~30 tokens) is ever loaded up front; the full body
// — including the exact `orchestra <subcommand>` invocation — loads only when
// the agent actually invokes the skill. The advertisement shrinks ~30x and the
// bodies cost nothing until used. Skills are auto-discovered from
// `.claude/skills/` with no settings.json registration; left model-invocable
// (default) so the agent pulls them when a task calls for delegation /
// coordination, and `/orchestra-spawn` etc. also work as manual commands.
//
// The bodies invoke the `orchestra` CLI rather than raw `curl --unix-socket`,
// so the IPC interface is uniform with the rename hook and human terminal use.
// The CLI resolves in the agent shell because agent-sdk.ts buildSdkEnv prepends the
// orchestra-owned bin dir (installAgentCliShim) to PATH, and it reads
// $ORCHESTRA_SOCK / $ORCHESTRA_WS_ID from the env to find the socket + identity.

const SPAWN_SKILL = `---
name: orchestra-spawn
description: Delegate independent work to a NEW parallel agent in a fresh git worktree. Use when the user asks to parallelize, delegate, or fan out a self-contained task that does not depend on the current uncommitted changes.
---

# Spawn a parallel agent

You can start a brand-new agent in its own git worktree, on a fresh branch cut
from the base branch. It begins working immediately and shares none of this
conversation's context, so the task must be a complete, standalone instruction.
The task text is the scarce resource — the agent is only as good as its brief.
State the INTENT (what and why), the BOUNDARIES (what it must not touch), and
the CLOSE-OUT DISPOSITION (which branch the work merges into, or that it is
deliberately not for merging — a spike/experiment) before spawning.

Use this only for work that does NOT depend on your current uncommitted changes
— the new worktree is cut from the base branch and will not see them. Only spawn
when the user asks you to parallelize or delegate; do not do it unprompted.

**Before running the command, answer in one line: does this child nest under me,
or is it top-level?** Quote the user's own words that decide it. Nesting is the
default and \`--detached\` is opt-in, so forgetting the flag silently produces the
OPPOSITE of a "standalone" request — and nothing fails: the child works
perfectly, it just appears in the wrong place, so only the user noticing the
sidebar ever catches it. If the user said **standalone, independent, separate,
or top-level** → \`--detached\`. (Careful: "standalone" also describes a
self-contained BRIEF, as in the paragraph above. What matters is whether the
user described the WORKSPACE that way, not the task.)

**Name the child — \`--name\` is REQUIRED.** You give it its sidebar name (and git
branch) at spawn: \`${NAME_CONVENTION}\`. Put the OBJECT in the human's own
words (what the child works on), never internal wave codes (\`h1\`, \`q9\`, \`g10\`,
\`fu\`, \`r4\`); end with the ticket number when there is one. A spawn without
\`--name\`, or whose name does not start with a rôle, is REFUSED and creates
nothing. The child is never nudged to rename itself: the name is YOURS to change
later (\`orchestra workspace rename <id> <name>\`). A name already taken is suffixed (\`-2\`,
\`-3\`…) — the CLI prints the FINAL branch. Flat names only (no \`/\`), 79 characters max.

Run this exact command (the \`orchestra\` CLI reads \$ORCHESTRA_SOCK /
\$ORCHESTRA_WS_ID from your env, and nests the new worktree under you):

\`\`\`bash
# nested under me (default) — I am tracking this child's work
orchestra workspace spawn --name impl-politique-nommage-381 --task "<full self-contained instructions for the new agent>" --space-name "Politique de nommage" --ticket 381

# top-level — the user asked for a standalone/independent/separate workspace
orchestra workspace spawn --detached --name explo-lenteur-sidebar --task "<full self-contained instructions>"
\`\`\`

The CLI REFUSES the spawn when the task text asks for a standalone agent but
\`--detached\` is missing. That check only sees the brief you wrote, not the
user's request, so it is a backstop — you still make the call above.

Got it wrong? \`orchestra workspace detach <id>\` pops an already-spawned child out to its
own section (\`orchestra workspace attach <id> <parentId>\` nests it back). Neither
interrupts the running agent; verify via the workspace's \`parentId\` rather than
trusting the command output.

On success it prints \`Spawned <workspace-id> on branch <branch>\` (the FINAL name)
once the worktree exists and its agent has started; otherwise it prints an error
and exits non-zero.

**The task you pass IS your dispatch to the child (#435).** The spawn records it
on the bus — from you to the new agent, in the run you coordinate — BEFORE the
agent starts, and prints \`Task recorded as your dispatch #<seq> to <id> (run <run>).\`
Nothing else to do: the child reports with
\`orchestra bus send --type worker_done --to <your-id> --cap "\$(orchestra bus token)" "<report>"\`
and it is accepted. Tell the child to end that way in the brief. If the bus write
fails, the spawn is REFUSED (non-zero, the workspace removed — no agent runs
without its dispatch). A \`--detached\` child has no parent and no dispatch. Sending
your own \`orchestra bus send --type dispatch --to <child-id>\` later RE-TASKS it:
the new dispatch supersedes the spawn's (the child fetches the live token with
\`orchestra bus token\`; a token fetched before is refused).

**Once you accept a child's \`worker_done\`, give it its Congé:** \`orchestra workspace release <child-id>\`.
The host archives it when it is between turns (nothing is deleted); a later \`dispatch\` brings it back.

Optional flags:
- \`--repo <abs path of another repo already added to orchestra>\` — spawn in a different repo.
- \`--base <branch>\` — cut the new branch from a specific base.
- \`--model <model>\` — pin the new agent to a model (an alias like \`haiku\`/
  \`sonnet\`/\`opus\` or a full model id). **Omitting it pins the child to the
  user's spawned-agent default model** (Orchestra's Default models settings) — except a \`scribe-\` name, whose role pins \`claude-haiku-5-5\` + effort low.
  Short versioned forms like \`opus-4-8\` are rejected — override with a full
  wire id. Do NOT downgrade implementation workers on your own
  initiative to economize — that trade-off is the user's call, not yours.
- \`--profile <id|name>\` — not needed: every child's browser panel already carries the
  profil principal (signed in). Any other profile is refused with a warning.
- \`--detached\` — create the workspace with NO parent, so it appears as its own
  top-level section grouped under its repo instead of nesting under you.
  Default to nesting (no flag). Pass \`--detached\` only when the user's request
  implies the new workspace is not yours to track — they asked for an
  "independent", "standalone", or "separate top-level" workspace. If genuinely
  ambiguous, ask.

## Delegating a milestone to a sub-orchestrator

For a piece that is itself several agents' worth of work, spawn it and say in
its brief that it delegates. Nothing else to run: a role follows position in the
tree, and the first agent the NEW workspace spawns makes it an OPS (it owns a
run of its own):

\`\`\`bash
orchestra workspace spawn --name "ops-<milestone-in-human-words>" --task "<milestone brief: spawn your own agents for the pieces, report back to me>" --space-name "<milestone, in the human's language>"   # prints the new <workspace-id>
\`\`\`

Its branch becomes the milestone's integration branch, the agents IT spawns
nest beneath it, and you hold it to the same close-out standard as any child
(\`orchestra workspace verify-landed <workspace-id>\` — see \`orchestra-comms\`). Keep the
tree shallow: at most one sub-orchestrator level — check with
\`orchestra workspace whoami\`: if YOU already have a parent, you are that level.

## Swarm field guide (orchestrators only)

Knowledge one child discovers (a convention, a pitfall, a decided interface)
rarely reaches its siblings. As an orchestrator you own a FIELD GUIDE — a
notes file injected into EVERY child at its session start (and after every
context reset), so write once, reach all:

\`\`\`bash
mkdir -p "\$(dirname "\$ORCHESTRA_EVENTS_DIR")/fieldguide"
\$EDITOR "\$(dirname "\$ORCHESTRA_EVENTS_DIR")/fieldguide/\$ORCHESTRA_WS_ID.md"   # or Write to it directly
\`\`\`

Keep it under 40 lines (injection hard-caps at 60) — the budget is what keeps
it trustworthy. Curate: fold in what children report, delete what expired.
Children read it as background context; only you write it.
`;

const COMMS_SKILL = `---
name: orchestra-comms
description: Coordinate with the OTHER agents running in sibling Orchestra workspaces — list them or send a peer a prompt. Use when the user asks you to coordinate agents, or to follow up on work you delegated to a spawned agent.
---

# Talk to sibling agents

Other agents may be running in sibling workspaces. You can discover them and
hand one a message. A few \`orchestra\` CLI
commands (each reads \$ORCHESTRA_SOCK / \$ORCHESTRA_WS_ID from your env, so they
already know who you are). Keep any message self-contained — the peer does not
share your conversation. The bus is the only channel between agents: you talk to
a peer with \`orchestra bus send\` (§2).

## 1. List the other agents

\`\`\`bash
orchestra workspace peers            # id  branch  [ex]  repo  status   (ex = ex-<former name>, only when some peer was renamed)
orchestra workspace peers --stats    # + each git peer's committed diff vs its base (files/+/-)
\`\`\`

Prints a table (yourself excluded), or \`No peer workspaces.\` when you are
alone. \`--stats\` costs one git subprocess per peer, so use it deliberately —
when sizing up a swarm, not on every glance. Read the numbers as a
coordination signal: a child whose diff dwarfs its siblings' for similar-sized
tasks usually means duplicated scaffolding, not extra productivity — review its
diff before merging it.

A renamed workspace shows its previous name in an \`ex\` column (\`ex-<old name>\`)
— use it to find a workspace that an old ledger or message still names.

## 2. Send a peer a message

To stop or pause a wave or a fleet: \`orchestra run pause\` (soft) or \`orchestra run pause --hard\` (§6) — never a message asking it to stop.

Every agent has a run, and the bus is the ONLY channel between agents:

\`\`\`bash
orchestra bus send --type status --to <peer-id> <your message...>
\`\`\`

The bus is durable, ack'd and re-driven — a message survives the peer being
stopped, mid-turn, or restarted.

An agent you share no ancestry with (another top-level agent, a member of someone
else's vague) takes the same plain \`orchestra bus send --type status --to <id>\` or
\`orchestra bus ask --to <id>\` — no \`--run\`: it is filed in ITS run and wakes it. A
\`dispatch\` or a decision gate to it is refused (only a coordinator gives or
withdraws the right to act).

\`orchestra bus message <peer-id> <text...>\` is REFUSED for every peer; it prints the
\`orchestra bus send\` to use instead. One escape survives:

- \`orchestra bus message --emergency <peer-id> <text...>\` — an out-of-band poke that
  pushes the text into the peer's session, for a reader that no longer reads its mail
  (wedged, never checks). \`--emergency\` MUST be the leading token (anything after
  \`<peer-id>\` is the message body, verbatim).

## 2b. If a parent SPAWNED you: close with a worker_done

The task you were spawned with is recorded on the bus as your parent's dispatch to
you (#435), so you hold a capability. Report the end of your work with:

\`\`\`bash
orchestra bus send --type worker_done --to <parent-id> --cap "\$(orchestra bus token)" "<what is done, what is not>"
\`\`\`

\`orchestra bus token\` prints your CURRENT capability (each call rotates it — fetch it
once, right before the report) and works without \`--run\`, also when you spawned
agents of your own. A report without a valid token is REJECTED and not recorded;
a later dispatch from your parent supersedes the earlier token — run
\`orchestra bus token\` again. Your own task is NOT in your inbox (already read).

If YOU spawned children, you read their reports in your own run, but a \`status\` from a
child that coordinates a run of its own is filed in THAT run: the wake order names it —
read it with \`orchestra bus check --run <run-named-in-the-wake>\` (its \`worker_done\` to you
always lands in your run).

## 3. Verify a delegated branch actually landed

A peer's "done"/"merged" report is a claim, not a state — agents keep
committing after they report (review feedback lands late), and nothing fails
loudly when those late commits strand. Before accepting delegated work as
complete, ask git instead of the agent:

\`\`\`bash
orchestra workspace verify-landed <peer-id>                  # against YOUR branch (you are a git worktree)
orchestra workspace verify-landed <peer-id> --into <branch>  # against an explicit branch in the peer's repo
\`\`\`

Once you have accepted its \`worker_done\` (landed, or intentionally unmerged), release a
peer you spawned: \`orchestra workspace release <peer-id>\` (its Congé: archived between
turns; a later \`dispatch\` brings it back).

Prints \`LANDED: … (0 unmerged)\` and exits 0 when every commit on the peer's
branch TIP is on the target, or \`NOT LANDED: <n> commit(s) …\` listing the
missing shas and exits 2. Exit 1 means the check could NOT be run at all
(unknown id, no git branch, no target branch, different repos, git failed) —
so never treat a bare non-zero as "not landed": 2 is a verdict, 1 is a
broken invocation, and only 0 lets you close the loop.

Require one of two EXPLICIT outcomes for every child before reporting a
milestone done: **LANDED**, or **INTENTIONALLY UNMERGED** for work whose brief
forbade merging (a spike, an experiment, evidence-gathering) — recorded as
such at close-out, never assumed. NOT LANDED with no declared disposition
means the work has silently stranded: chase it before closing.

## 4. Identify yourself

\`\`\`bash
orchestra workspace whoami
\`\`\`

Prints THIS workspace's own record: id, branch, kind, whether it can
orchestrate, its parent orchestrator (if any), repo and base branch. Useful
before tree decisions — e.g. if \`parent\` is set and you are an orchestrator,
you are already a sub-orchestrator: don't create another level.

## 5. Neutral merge arbitration

When TWO children's branches conflict, do not let either child resolve the
conflict — each is invested in its own reading of the seam, and the winner is
decided by politeness or timing instead of correctness. Spawn a NEUTRAL
arbiter agent with no stake in either branch (orchestra-spawn skill): its task
names both branches, the conflicting files, and each child's stated intent,
and it owns the resolution. Both children then review the arbiter's merge of
their own seam.

## 6. Pause a run (host-enforced)

\`\`\`bash
orchestra run pause [--hard] [--run <id>] [--as <handle>]  # PAUSE DOUCE (default) / PAUSE DURE (--hard) of the run + every descendant run
orchestra run confirm pause [--run <id>] [--as <handle>]   # a member's pause accusé: "command finished, work committed + pushed"
orchestra run resume [--run <id>] [--as <handle>]          # start the REPRISE (coordinators first — see below)
orchestra run release <ws>... | --all [--run <id>]         # (a coordinator) release your workers: each gets its Consigne de reprise
orchestra run confirm reprise                              # your reprise accusé, once you are back on your feet
orchestra run status [--run <id>] [--json]                 # phase, "N/M en pause — manquent : …", the Bilan de pause of every member
\`\`\`

A pause is a durable state on the bus that the HOST enforces — not a message you
must obey. While a run is paused: no réveil, no new turn, no spawn into it
(refused with \`run en pause — orchestra run resume --run <id>\`), an
\`orchestra bus message --emergency\` to its members is parked in their inbox, liveness is silenced; the host
also snapshots each member's worktree (uncommitted + untracked, non-ignored work) to a pause
ref \`refs/orchestra/pause/<run>/<ws>/<ts>\` without touching the worktree, its index
or any branch, interrupts the turn and kills the tool processes it was running
(never the session or the keeper). \`orchestra run status\` is the Bilan de pause:
what each member was doing, its snapshot ref (\`git diff <head> <ref>\` = the work
in progress), which commands were killed. Only the
run's coordinator or an ancestor run's coordinator may pause/resume (the human
acts \`--as\` the coordinator); a worker is refused. It needs the run's \`pause\`
switch ON at wave start (frozen; default OFF) — otherwise the verb is refused.

**Pause douce** (no \`--hard\`): the block above is the same, but the host first gives
each member up to 3 min to save its own work. A member with a turn running reads the order
at its next tool-result boundary (an \`[orchestra] PAUSE DOUCE\` text in a tool result, and a
\`pause\` bus row): **finish ONLY the command running now, start no other, commit + push your
own work, then run \`orchestra run confirm pause\` and stop.** A member with no turn running
is confirmed by the host. When everyone confirmed — or at 3 min — the host takes over (the
Pause dure above) for every member, stragglers included. \`orchestra bus status\` and \`run
status\` print "N/M en pause — manquent : <who>" — nobody checks by hand. \`--hard\` cuts a
douce short. Reprise is never automatic.

**A prompt a HUMAN types in a member's composer is still allowed and does NOT
lift the pause** (nor does restarting it from the toolbar). Every automatic start
is refused, including yours: if you are refused with \`run en pause\`, stop and
wait — do not retry in a loop.

**Reprise is structured, never a mass wake.** \`run resume\` does not lift the
pause for everyone: the host releases ONLY the coordinators of the run's subtree,
top-down, and sends each a \`reprise\` bus row (read it with \`orchestra bus check\`) =
the Bilan de pause of its wave. Every worker stays blocked (refused with \`run en
pause\`) until ITS coordinator runs \`orchestra run release <ws>\` (or \`--all\`),
which unblocks it and sends it its Consigne de reprise.

- **If you are a coordinator that was released:** read your wave's Bilan, then
  release your workers (\`release --all\` releases the members of YOUR OWN run; a
  worker of a run below yours is released by ITS OPS — or by you with its explicit
  id). Nobody restarts on their own — a worker you never release stays blocked.
- **If you received a Consigne de reprise** (a \`reprise\` row addressed to you):
  your tree was NOT touched by the Pause; the snapshot ref is a backup
  (\`git diff <head> <ref>\`). The commands it lists were KILLED — they are listed,
  never re-run for you: re-run one only if you still need it, after checking the
  tree. Then confirm: \`orchestra run confirm reprise\`.
- \`orchestra bus status\` shows "N/M repris — manquent : …" and who is still blocked.
`;

const WORKSPACE_ADMIN_SKILL = `---
name: orchestra-workspace-admin
description: Restructure Orchestra's workspaces and repos — release a finished worker (Congé), nest or detach one workspace under another, read your role by position, file an orchestrator under a repo section, register a repo, migrate a workspace to another Claude account, or delete a workspace. Use when the user asks for any of these by name.
---

# Workspace and repo administration

The \`orchestra\` CLI operations that change how Orchestra is structured. Each
reads \$ORCHESTRA_SOCK from your env; run \`orchestra --help\` for exact
signatures. This file carries what \`--help\` cannot: when to reach for each, and
the constraint behind it.

Discover ids with \`orchestra workspace peers\` (the \`orchestra-comms\` skill).

## Roles follow position

An agent's role is its place in the tree, never a switch you flip: **no parent =
LEAD**, **a parent and it owns a run = OPS**, **a parent and no run = worker**
(\`orchestra workspace whoami\` prints your role, your run and the run you are a member
of). The first agent an agent spawns makes it the owner of a run — that is what
makes it an OPS — there is no command to run and none to undo it.

A coordinator's job, wherever it sits:

${orchestratorBrief({ repoPath: '', branch: '', baseBranch: '' })}

If this session owns a GIT WORKTREE, two of those rules bend: you DO have a repo
(spawns inherit it, so \`--repo\` is only for targeting a DIFFERENT repo), and you
keep the integration/implementation work that belongs to your own branch while
delegating the rest — \`orchestra workspace verify-landed <child-id>\` then checks children
against THIS branch with no \`--into\` needed.

Use the \`orchestra-spawn\` skill for each spawn, and \`orchestra-comms\` to
track, follow up with, and verify the agents you spawn.

## Nest an existing workspace under another agent (or detach it)

A parent groups the worktrees it spawns. Attach pulls in a workspace it did NOT
spawn — one created earlier by you or another agent. ANY agent is a valid
parent: it does not have to have spawned anything yet.

\`\`\`bash
orchestra workspace attach <workspace-id> <parent-id>
orchestra workspace detach <workspace-id>          # back to its own repo section, as the lead of a mission of its own
\`\`\`

Both re-derive the run of the moved agent and its whole subtree: an attached
agent joins its new parent's run, a detached one starts a mission of its own,
and the mail it had not read yet follows it — delivered once, in its new run.
Attach is refused when the edge would create a parent cycle, or when the target
is archived or its run is closed. Any move is refused while the moved agent (or a
sub-agent) belongs to a paused run — lift the pause first. A move (attach or detach) is also refused while
the moved agent or one of its sub-agents has an open decision gate or an unanswered
ask with an agent that would end up outside its runs — the message names the
reply (\`orchestra bus send --thread <seq>\`) or the resolve verb that clears it.
A task the old coordinator dispatched cannot be completed to it after a move: the
new coordinator dispatches again, and a status always works.

## File an orchestrator under a repo section

A repo-less orchestrator sits in the pinned **Orchestrators** section. When the
work it coordinates all belongs to one repo, file it under that repo instead; it
takes its whole subtree along, so coordinator and children appear together.

\`\`\`bash
orchestra workspace set-repo "\$ORCHESTRA_WS_ID" /path/to/repo   # omit the path to clear
\`\`\`

Display only. The orchestrator stays repo-less — no branch, diff, merge or PR —
and \`orchestra workspace spawn\` still requires an explicit \`--repo\`: the association is
deliberately NOT inherited, so a sidebar choice can never silently decide where a
child's code gets written. Only an orchestrator-kind session qualifies; a git
worktree already groups under its own repo and is refused. The path must name a
repo Orchestra knows (register it below), so a typo cannot create a phantom
section.

## Register a git repo

Makes it appear in the app and become a spawn target. Pass an ABSOLUTE path —
relative paths resolve against your cwd, which is rarely what you mean.

\`\`\`bash
orchestra repo add <absolute-repo-path>
\`\`\`

## Migrate a workspace to another Claude account

Each workspace runs its agent under a pinned account (a separate Claude Code
config dir / login). Migrating stops the agent session, relocates its conversation
into the target account's config dir and re-pins it. Nothing restarts the agent:
its next message resumes the conversation under the new account — so migrating a
RUNNING session interrupts its current turn.
Works for git, scratch and orchestrator workspaces alike.

\`\`\`bash
orchestra account                                    # list ids + labels
orchestra account migrate <workspace-id> <account-id>
orchestra account migrate <workspace-id> --default    # back to the default login
\`\`\`

Archived workspaces cannot be migrated.

## Release a finished worker (Congé)

\`\`\`bash
orchestra workspace release <workspace-id>
\`\`\`

Give it after you accept the worker's \`worker_done\`. The host archives the worker
(its worktree stays on disk) at once if it is idle, else at the end of its turn;
it waits for a live background job like a Veille does, for every descendant to be
between turns, and for a paused run's Reprise. A later \`dispatch\` cancels it, or
unarchives the worker it archived. Refused (non-zero, with the reason) for a
workspace no agent spawned, a sandbox agent, a Boucle member (its Boucle releases
it) or a worker without a live launcher.

## Delete a workspace

Stops its agent, runs its archive script, removes the git worktree (the local
branch is KEPT), removes the Docker containers its agent created (and their anonymous
volumes; named volumes are listed, --volumes removes them too), and drops it
from the app. **Destructive and irreversible** — run it only
on an explicit user request to delete that workspace.

\`\`\`bash
orchestra workspace delete <workspace-id> --yes
\`\`\`
`;

const RENAME_SKILL = `---
name: orchestra-rename
description: Name THIS workspace: its git branch and the name the human reads in the sidebar. Use once, on the first prompt, or when the human asks for another name. NOT for an agent spawned by another agent — its parent named it.
---

# Name this workspace

If another agent spawned you, your branch was named by that agent (it starts with a
rôle: \`ops-\`, \`impl-\`, \`verif-\`, \`review-\`, \`explo-\` or \`scribe-\`): leave it, and ask your parent if
the scope changed. Otherwise: a fresh Orchestra workspace starts on an auto-generated branch name (e.g.
\`radiant-fox\`). Rename it to a short kebab-case name (3-6 words) that reflects
the actual work, the moment that work is clear. Orchestra renames the real git
branch for you — do NOT run \`git branch -m\` yourself.

Run this exact command (the \`orchestra\` CLI reads \$ORCHESTRA_SOCK /
\$ORCHESTRA_WS_ID from your env, so it renames THIS workspace):

\`\`\`bash
orchestra workspace rename "\$ORCHESTRA_WS_ID" "<new-branch-name>" --space-name "<name the human reads>"
\`\`\`

The space name is what the human reads everywhere: a few plain words about the
SUBJECT, in his language, ${SPACE_NAME_MAX} characters at most ("Export comptable"). It is written once:
a later \`rename\` moves the branch and leaves it. When the human asks for another
name: \`orchestra workspace name <workspace-id> "<name>"\`.

Prints \`Renamed to <final-name>\` on success, or an error if the name was refused
(e.g. already taken). Examples: fix-checkout-typo, add-stripe-webhook-retry,
route-demande-accessoire.

## Who may rename (human > parent > child)

A spawned agent is named by its PARENT and cannot rename itself: the command is
refused with "named by your parent (<name>) — ask them to run
\`orchestra workspace rename\`" — do not retry, ask the parent (if it says the parent no longer
exists, only the human can rename you, from the sidebar). A parent renames its child
at any time with \`orchestra workspace rename <child-id> <name>\` and the name sticks (the
child cannot overwrite it). A name the human typed in the sidebar over a parent's
name is final: neither the parent nor the agent can change it ("named by the
human"). A workspace nobody named still renames itself.
`;

const STATUS_SKILL = `---
name: orchestra-status
description: Keep THIS workspace's one-line status note current — a "what I'm doing right now" line shown in its sidebar row's tooltip and to peer agents. Update it WITHOUT being asked whenever your work enters a new phase (exploring → implementing → testing → blocked → done), so the human can scan progress across all agents without opening panes.
---

# Update this workspace's status note

Orchestra shows a one-line, agent-authored status note in the tooltip of this
workspace's sidebar row, and to other agents in \`orchestra workspace peers\`. Keep it
current as your work moves through phases — it is the only live progress signal
the human sees without opening your pane.

\`\`\`bash
orchestra workspace status "implementing the socket route; tests next"
\`\`\`

- One short line (≤160 chars; longer input is truncated with an ellipsis).
- Update on real phase changes, not every step: starting a phase, a key
  milestone landing, blocked / waiting on input, done.
- Clear it when it no longer applies — \`--clear\` is the ONLY clear path
  (whitespace-only text is rejected with a usage error, deliberately, so a
  mangled command cannot clear your note by accident):

\`\`\`bash
orchestra workspace status --clear
\`\`\`

Prints \`Status set: <note>\` (or \`Status cleared.\`) on success.
`;

// Peer-gated, one-line re-surface of the comms capability on every
// UserPromptSubmit. The `orchestra-comms` skill's description is always in
// context, but skill descriptions are easy to overlook mid-conversation — so
// this fires a single terse pointer the moment a sibling agent actually exists,
// landing the capability in attention exactly when it becomes relevant. It
// stays SILENT while the agent is alone (no spam in solo sessions). The full
// command reference lives in the skill body, not here, so this costs ~1 line
// even when it does fire. It live-queries /peers and counts the peer entries
// with pure bash (no jq) — a query failure or empty list is a no-op.
const COMMS_RESURFACE_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra. Re-surfaces the inter-agent comms reminder on
# each prompt, but ONLY when sibling agents currently exist.
[ -n "\${ORCHESTRA_SOCK:-}" ] || exit 0
[ -n "\${ORCHESTRA_WS_ID:-}" ] || exit 0
resp="\$(curl -s --max-time 5 --unix-socket "\$ORCHESTRA_SOCK" --data-binary "{\\"from\\":\\"\$ORCHESTRA_WS_ID\\"}" http://x/peers 2>/dev/null)"
# Count peer objects by their "id" keys; bash-only, no jq dependency. Strip up
# to the "peers": key (NOT including the "[", which is a glob metachar in some
# shells' pattern expansion); the "id"-key count below is unaffected by it.
rest="\${resp#*\\"peers\\":}"
[ "\$rest" = "\$resp" ] && exit 0
n=0
tmp="\$rest"
while [ "\$tmp" != "\${tmp#*\\"id\\":}" ]; do
  n=\$((n + 1))
  tmp="\${tmp#*\\"id\\":}"
done
[ "\$n" -gt 0 ] || exit 0
echo "[orchestra] \$n other agent(s) are running in sibling workspaces. Use the \\\`orchestra-comms\\\` skill to list them or send one a prompt — when the user asks you to coordinate agents or to follow up on delegated work."
exit 0
`;

// Standing role reminder for orchestrator sessions. The orchestrator brief is
// injected once as an appended system prompt (and, for an agent that became an OPS mid-session,
// only ever existed as skill text inside the transcript) — both get summarized
// away by context compaction, after which the orchestrator starts editing code
// and "just handling" follow-ups itself instead of driving its children. This
// hook re-injects a compact version of the contract on every SessionStart —
// which fires on startup, resume, clear AND post-compaction, i.e. exactly when
// the role text was lost — so it survives indefinitely at a cost of one
// injection per context reset rather than one per turn.
// Gated two ways, mirroring the rename nudge's env+sentinel design: the
// ORCHESTRA_KIND env var (set per-pty at spawn — covers every orchestrator,
// including ones created before the sentinel existed) OR the .orchestrator
// worktree sentinel (written at creation and at an agent's first spawn — `ensureParentOwnsRun` — so a
// session that just became an OPS picks the reminder up mid-session, before any pty
// restart refreshes its env).
const ORCHESTRATOR_INSTRUCTION_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra. Re-asserts the orchestrator delegation contract
# on SessionStart (startup / resume / clear / post-compaction) so it survives
# context compaction. Self-silences unless this workspace is an orchestrator
# (env var from pty spawn, or the sentinel written when the session was
# created as an orchestrator, or when it first spawned an agent).
${COORDINATOR_HOOK_GATE}
# Two kinds of orchestrator need two different contracts. A repo-less
# coordinator must never implement. An OPS/LEAD that owns a git worktree (sentinel
# content "dual", set by its repoPath) is an integration branch that coordinates children AND carries its own
# commits — telling it "do not edit code" would be false and would suppress the
# work it exists to do. Only the pure-coordinator text is absolute.
if [ "\$(cat "\$sentinel" 2>/dev/null)" = "dual" ]; then
cat <<'EOF'
[orchestra] Standing role reminder — you are an ORCHESTRATOR *and* a working branch. Child agents nest under this workspace, and this branch also carries your own commits, so both halves of the role are real: keep doing the integration/implementation work that belongs to THIS branch, and delegate work that belongs to a child. Route changes in an area a child agent already owns back to THAT child (orchestra-comms skill: \`orchestra bus send --type status --to <id> "<task>"\` — the bus is the only channel; \`orchestra bus message\` is refused, only \`--emergency\` survives) rather than editing their worktree — you cannot edit another workspace's files anyway. Spawn a NEW agent for independent work (orchestra-spawn skill); for a milestone-sized piece that itself needs several agents, spawn it with a brief that tells it to delegate — the first agent it spawns makes it a sub-orchestrator (a role follows position in the tree, nothing to switch on; at most one such level — run \`orchestra workspace whoami\`: if YOU have a parent, you are that level; don't create another). Keep tracking children (\`orchestra workspace peers\`) alongside your own work. To stop or pause a wave or a fleet: \`orchestra run pause\` (soft) or \`orchestra run pause --hard\` — never a message asking it to stop. And close the loop before declaring anything done: a child's "done"/"merged" report is a claim, not a state — agents keep committing after they report. Every child ends in one of two EXPLICIT states: LANDED — \`orchestra workspace verify-landed <child-id>\` (checks the child's branch tip against THIS branch), 0 unmerged commits — or INTENTIONALLY UNMERGED (its brief said not to merge: a spike, an experiment; record that disposition when closing it). Never the silent third state: a child believed merged that isn't.
EOF
else
cat <<'EOF'
[orchestra] Standing role reminder — you are an ORCHESTRATOR. You coordinate child agents; you do not implement. Do NOT edit code, fix bugs, or take over follow-up work yourself — not even a "quick" fix, and regardless of what earlier (possibly compacted-away) context said: delegate it. Route work in an area a child agent already owns back to THAT child (orchestra-comms skill: \`orchestra bus send --type status --to <id> "<task>"\` — the bus is the only channel; \`orchestra bus message\` is refused, only \`--emergency\` survives); spawn a NEW agent for independent work (orchestra-spawn skill); for a milestone-sized piece that itself needs several agents, spawn it with a brief that tells it to delegate — the first agent it spawns makes it a sub-orchestrator (a role follows position in the tree, nothing to switch on; at most one such level — run \`orchestra workspace whoami\`: if YOU have a parent, you are that level; don't create another). Reserve your own turns for planning, delegating, tracking children (\`orchestra workspace peers\`), reviewing their results, and reporting to the user. To stop or pause a wave or a fleet: \`orchestra run pause\` (soft) or \`orchestra run pause --hard\` — never a message asking it to stop. And close the loop before relaying "done" upward: a child's "done"/"merged" report is a claim, not a state — agents keep committing after they report. Every child ends in one of two EXPLICIT states: LANDED — \`orchestra workspace verify-landed <child-id> --into <branch-it-merged-into>\`, 0 unmerged commits — or INTENTIONALLY UNMERGED (its brief said not to merge: a spike, an experiment; record that disposition when closing it). Never the silent third state: a child believed merged that isn't.
EOF
fi
exit 0
`;

// Swarm "field guide" — stigmergy for a swarm: an orchestrator-owned,
// line-budgeted notes file injected into every child at SessionStart, so
// shared conventions, discovered pitfalls, and decided interfaces reach all
// siblings without per-child messages. The guide lives OUTSIDE any worktree
// (<orchestra-home>/fieldguide/<orchestrator-id>.md) so the orchestrator can
// write it — the PreToolUse guard blocks only OTHER workspaces' files — and
// every child can read it. Parent resolution is LIVE via `orchestra whoami`
// each SessionStart: `parentId` is mutable (`/attach`), so baking it into pty
// env or a sentinel would go stale on re-parenting. Self-silences when not an
// orchestra workspace, the CLI is missing, there is no parent, or the parent
// has written no guide. Hard-capped at injection so a runaway guide cannot
// flood every child's context: the cap is what keeps the channel trustworthy.
const FIELDGUIDE_INSTRUCTION_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra. Injects the parent orchestrator's swarm field
# guide on SessionStart. Safe no-op outside orchestra / no parent / no guide.
[ -n "\${ORCHESTRA_WS_ID:-}" ] || exit 0
command -v orchestra >/dev/null 2>&1 || exit 0
parent="\$(ORCHESTRA_FROM_HOOK=1 orchestra workspace whoami 2>/dev/null | awk '\$1=="parent"{print \$2}')"
case "\$parent" in ""|none) exit 0 ;; esac
guide="\$(dirname "\${ORCHESTRA_EVENTS_DIR:-\$HOME/.orchestra/events}")/fieldguide/\$parent.md"
[ -s "\$guide" ] || exit 0
echo "[orchestra] Swarm field guide from your orchestrator (curated background context shared with all sibling agents):"
head -n 60 "\$guide"
if [ "\$(wc -l < "\$guide")" -gt 60 ]; then
  echo "[orchestra] (guide truncated at 60 lines — over budget; tell your orchestrator to trim it)"
fi
exit 0
`;

// Orchestra can modify itself: registering this repo as a spawn target and
// pointing agents at it is a first-class use case (that is how Orchestra is
// developed). But an agent editing the app that is currently running it has
// two non-obvious footguns — edits only land after a release+install, and the
// worktree files Orchestra generates (hooks, skills, this very script) get
// rewritten on every spawn — so this SessionStart notice spells them out at
// the exact moment an agent starts working on the Orchestra repo. Double
// gate (package name AND the codebase-map dir) so a user's unrelated project
// that happens to be named "orchestra" never sees it.
const SELF_MODIFY_INSTRUCTION_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra. Tells an agent whose worktree IS the Orchestra
# repo that it is modifying the app currently running it. Self-silences in
# every other repo.
root="\${ORCHESTRA_WORKTREE:-.}"
grep -q '"name": *"orchestra"' "\$root/package.json" 2>/dev/null || exit 0
[ -d "\$root/docs/codebase-map" ] || exit 0
cat <<'EOF'
[orchestra] Self-modification notice: this repo is Orchestra ITSELF — the app currently running you. Keep in mind:
- You are editing a git worktree; the app you run under is a separately installed build. Nothing you change takes effect until it is built, released, and installed (the repo's ship skill / scripts/release.sh drives that) — so editing is safe, and "my change does nothing" usually means "not shipped yet", not "broken".
- The per-worktree files Orchestra auto-installs here (.orchestra/*.sh, the hooks in .claude/settings.local.json, .claude/skills/orchestra-*, .claude/skills/verified-fanout) are GENERATED by the running app and rewritten on spawn — to change them, edit their source in src/main/workspaces.ts (the orchestra-browser skill's text: src/shared/browser-skill.ts; verified-fanout's: src/shared/verified-fanout-skill.ts), never the generated files.
- Architecture reference: docs/codebase-map/ (routing table in CLAUDE.md). Everything is fair game to improve — the UI, the hooks and skills driving you, even this notice.
EOF
exit 0
`;

// Fleet-bus switch states injected into the startup notice (#118 acceptance 3,
// ledger #123 T118.3).
//
// WHY A STATE FILE AND NOT A CONSTANT: every other script here is a compile-time
// constant, and `installOrchestraHooks` short-circuits on a HASH of those
// constants — so a value that changes when a human flips a checkbox cannot live
// in the script body. It would be written once, at the version the workspace was
// first provisioned at, and then never again: the notice would confidently
// report last month's switch states forever, which is worse than not reporting
// them. The script therefore reads `.orchestra/bus-switches` — a plain file
// rewritten on EVERY spawn by writeBusSwitchState(), outside the hash gate.
//
// WHY EVERY MECHANISM PRINTS IN BOTH STATES: an agent cannot distinguish "the
// switch is off" from "this build has no switches" from "the notice got
// truncated" if OFF is encoded as silence. So OFF prints its own sentence
// naming the old channel as authoritative. That asymmetry is exactly what
// T118.3's negative control asserts — it requires the OPPOSITE string, not the
// absence of the positive one.
//
// The `-s` guard makes a missing/empty state file a silent no-op (a workspace
// spawned by an older build, or a sandbox where the file was never shipped)
// rather than a notice claiming every mechanism is off.
const BUS_SWITCHES_INSTRUCTION_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra (#118). Prints the fleet-bus switch states that
# were frozen for this run, so the fleet skill can branch on them. The states
# live in .orchestra/bus-switches, rewritten on every spawn — never edit this
# script to change them; edit src/main/workspaces.ts.
# #902 (ADR 0016): the startup notice of EVERY session names the grammar, before and whatever the switch file says.
echo '${GRAMMAR_NOTICE}'
f="\${ORCHESTRA_WORKTREE:-.}/.orchestra/bus-switches"
[ -s "\$f" ] || exit 0
cat "\$f"
exit 0
`;

// The hook script (src/shared/bloc-html-instruction.ts): a hash-gated constant; WHETHER it prints is the env var, frozen per CLI.
const BLOC_HTML_INSTRUCTION_SCRIPT = blocHtmlInstructionScript();
const SLACK_LINKED_THREAD_INSTRUCTION_SCRIPT = slackLinkedThreadInstructionScript();
const SLACK_LISTENING_RULES_SCRIPT = slackListeningRulesScript();

// Hard-enforcement companion to the reminder above, wired as a PreToolUse
// hook on the file-mutation tools (ORCHESTRATOR_GUARD_MATCHER). An
// orchestrator legitimately writes inside its own scratch worktree (plans,
// notes, handoffs) — what it must never do is edit files that belong to a
// CHILD workspace instead of delegating. So the guard denies (exit 2, stderr
// fed back to the agent) only when the target path is another workspace's
// worktree or scratch dir under ~/.orchestra, and allows everything else.
// Precision over reach: an allow-list approach (own worktree + tmp) would
// false-positive on memory writes, scratchpads, etc., and every false block
// teaches the agent to distrust the guard. Fail-open on any parse miss —
// enforcement is best-effort, never a brick.
const ORCHESTRATOR_GUARD_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra. Blocks an orchestrator from editing another
# workspace's files (it must delegate instead). No-op on non-orchestrator
# workspaces and outside orchestra.
${COORDINATOR_HOOK_GATE}

# Claude Code delivers the tool call as JSON on stdin; pull tool_input's
# file_path out with pure bash parameter expansion (no jq), same technique as
# orchestra-hook.sh. A parse miss yields an empty path → allow (fail-open).
input="\$(cat 2>/dev/null || true)"
fp=""
rest="\${input#*\\"file_path\\":}"
if [ "\$rest" != "\$input" ]; then
  rest="\${rest#*\\"}"
  fp="\${rest%%\\"*}"
fi
[ -n "\$fp" ] || exit 0
# Only judge absolute paths; a relative path resolves against an unknown cwd.
case "\$fp" in /*) : ;; *) exit 0 ;; esac
# The orchestrator's own worktree is always fine (notes, plans, handoffs).
own="\${ORCHESTRA_WORKTREE:-}"
if [ -n "\$own" ]; then
  case "\$fp" in "\$own"|"\$own"/*) exit 0 ;; esac
fi
# Another workspace's files → block and point back at delegation.
case "\$fp" in
  "\$HOME/.orchestra/worktrees/"*|"\$HOME/.orchestra/scratch/"*|"\$HOME/.orchestra-dev/worktrees/"*|"\$HOME/.orchestra-dev/scratch/"*)
    echo "[orchestra] BLOCKED: you are an ORCHESTRATOR and '\$fp' belongs to another workspace. Never edit a child's files directly — delegate: send the change to the child agent that owns that worktree (\\\`orchestra bus send --type status --to <id> \\"<task>\\"\\\` on a bus run, see orchestra-comms skill) or spawn a new agent for it (orchestra-spawn skill)." >&2
    exit 2
    ;;
esac
exit 0
`;

// Drains queued peer messages into the agent's context, then clears them. The
// main process writes pre-formatted message blocks (which already name the
// sender and show the reply command) into this file; the hook just prints and
// removes it. Self-gated on \$ORCHESTRA_WS_ID so it's a no-op outside orchestra,
// and on a non-empty file so it adds nothing when there's no mail.
const INBOX_INSTRUCTION_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra. Delivers messages other agents sent to this one
# while it was not running. Reads + clears \$HOME/.orchestra/inbox/<wsid>.txt.
[ -n "\${ORCHESTRA_WS_ID:-}" ] || exit 0
f="\${HOME}/.orchestra/inbox/\${ORCHESTRA_WS_ID}.txt"
[ -s "\$f" ] || exit 0
echo "[orchestra] You have message(s) from other agents:"
cat "\$f"
rm -f "\$f"
exit 0
`;

// Durable activity-event writer, dropped into every managed worktree and
// invoked by the five activity hooks. Appends one JSON line per event to the
// per-workspace spool file orchestra tails (events-spool.ts). A local append
// is atomic and sub-millisecond — it can't be dropped the way the old
// `curl --max-time 1` POST was, and it never blocks the agent on orchestra.
// For pre/posttool it mines the active tool name out of the hook's stdin JSON
// using pure bash parameter expansion (no jq/sed backrefs to keep it portable
// and dependency-free); a parse miss just yields an empty tool, never an error.
//
// Every line carries a per-workspace MONOTONIC sequence number so the reader
// can apply events exactly once and in order: it skips any line whose seq it
// has already consumed (a duplicate inotify/poll race no longer re-fires the
// "finished" chime) and it can detect a gap rather than silently reorder. The
// counter lives in a sibling `<wsid>.seq` file bumped under `flock`, so the
// pretool/posttool/stop hooks that can fire microseconds apart each get a
// distinct, strictly-increasing value. If flock is unavailable we degrade to
// seq=0 on every line and the reader treats 0 as "unsequenced" — apply always,
// no dedup — i.e. exactly the old behavior, never worse.
const ORCHESTRA_HOOK_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra. Do not edit — rewritten on every workspace start.
dir="\${ORCHESTRA_EVENTS_DIR:-\$HOME/.orchestra/events}"
[ -n "\${ORCHESTRA_WS_ID:-}" ] || exit 0
event="\${1:-}"
[ -n "\$event" ] || exit 0

# Claude Code delivers the hook's event payload as JSON on stdin. We read it
# once (when present) and pull values out with bash alone — no jq dependency:
# the active tool name (for the per-tool label) and the transcript path (so
# orchestra can compute the session's context size in TypeScript rather than
# parsing JSONL here, which would be fragile).
tool=""
tooluseid=""
transcript=""
crons=""
# mine KEY → \$mined = value after the FIRST "KEY" (next ':', next '"', up to the next '"'); 1 if none.
# mine KEY last → the LAST "KEY": "<string>" pair — a key, never a "KEY" string value.
# ONE linear regex scan: \${payload#*"KEY"} is O(n²) — 46 s on a real 295 KB Edit payload (#198 D20).
mine() {
  local LC_ALL=C re="\\"\$1\\"[^:]*:[^\\"]*\\"([^\\"]*)"
  [ "\${2:-}" = last ] && re=".*\\"\$1\\"[[:space:]]*:[[:space:]]*\\"([^\\"]*)"
  [[ \$payload =~ \$re ]] || return 1
  mined="\${BASH_REMATCH[1]}"
}
case "\$event" in
  pretool|posttool|stop|notify|session)
    payload="\$(cat)"
    mine tool_name && tool="\$mined"
    # #127: mine the tool_use id so the reader can pair a posttool with the exact
    # in-flight call it ended (a hung PARALLEL call must survive a fast sibling's
    # posttool). PreToolUse/PostToolUse/PostToolUseFailure payloads carry it as their LAST
    # "tool_use_id" — a WebSearch tool_response nests srvtoolu_ ids before it (#198 T11 F1).
    mine tool_use_id last && tooluseid="\$mined"
    # SessionStart carries no tool; reuse the tool slot for its "source"
    # (startup|resume|clear|compact) so orchestra can tell a context-resetting
    # clear/compact apart from a plain startup without a new line format.
    if [ "\$event" = "session" ]; then
      mine source && tool="\$mined"
    fi
    mine transcript_path && transcript="\$mined"
    # Loop level-signal: Stop/StopFailure payloads carry \`session_crons\` — the
    # CLI scheduler's OWN registry of pending ScheduleWakeup/CronCreate//loop
    # tasks ("[]" = definitively none scheduled). Reduced to a three-state flag
    # (none/some/absent) so the reader can set/clear the loop badge from the
    # authoritative source instead of transcript archaeology. The CLI emits
    # compact JSON (verified on live 2.1.234 payloads), so the bare-bracket
    # matches are safe; an older CLI without the field yields "" = no opinion.
    case "\$payload" in
      *'"session_crons":[]'*) crons="none" ;;
      *'"session_crons":['*) crons="some" ;;
    esac
    ;;
  toolbatch)
    # #199 residual (T6b): PostToolBatch lists EVERY call of a resolved batch —
    # the only end signal a DENIED call gets. Collect all ids comma-joined (an id
    # nested in a tool_response is a no-op downstream). grep -o, not mine() above:
    # that returns only the FIRST id; both are linear on a big payload (#198 D20).
    # Ids are [A-Za-z0-9_-] only, so the JSON line stays valid.
    tooluseid="\$(LC_ALL=C grep -oE '"tool_use_id"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_-]+"' | while IFS= read -r m; do m="\${m%'"'}"; printf '%s,' "\${m##*'"'}"; done)"
    tooluseid="\${tooluseid%,}"
    ;;
esac

mkdir -p "\$dir" 2>/dev/null || true
spool="\$dir/\$ORCHESTRA_WS_ID.jsonl"
seqf="\$dir/\$ORCHESTRA_WS_ID.seq"

# JSON-escape the transcript path's two structurally-significant characters
# (backslash, then double-quote) so an unusual path can't corrupt the line the
# reader JSON.parses. Tool names are identifiers and need no escaping. Done
# BEFORE the lock so the critical section stays as short as possible.
transcript="\${transcript//\\\\/\\\\\\\\}"
transcript="\${transcript//\\"/\\\\\\"}"

# Allocate the sequence number AND append the line under ONE exclusive lock.
#
# The seq bump alone used to be locked and the append left outside it. That is
# not enough: \`printf >> "\$spool"\` is a single O_APPEND *shell* redirect, but
# it is NOT a single write() once the line exceeds what the kernel writes at
# once (a long transcript path pushes a line past that). Two concurrent hooks
# then interleave their fragments and TEAR a line — the reader JSON.parses the
# wreckage, drops it, and a lifecycle event (typically the turn-ending stop) is
# lost, leaving the status dot stuck on \`running\`. Measured on the real hook
# shape: 6 of 20 concurrency trials tore at least one line with the append
# outside the lock, 0 of 20 with it inside.
#
# Holding the lock across the append serializes writers, so a line is either
# fully present or absent — never half-written. The lock is per-workspace and
# held for one small append, so hooks never contend with anything but each
# other. A missing flock leaves seq=0 and an unlocked append — the reader
# applies unsequenced lines unconditionally, so we degrade to exactly the old
# behavior rather than blocking the agent or losing an event.
seq=0
line_written=0
if command -v flock >/dev/null 2>&1; then
  exec 9>>"\$seqf"
  if flock -w 2 9; then
    cur="\$(cat "\$seqf" 2>/dev/null)"
    case "\$cur" in ''|*[!0-9]*) cur=0 ;; esac
    seq=\$((cur + 1))
    printf '%s' "\$seq" >"\$seqf"
    printf '{"seq":%s,"event":"%s","tool":"%s","toolUseId":"%s","transcript":"%s","crons":"%s"}\\n' "\$seq" "\$event" "\$tool" "\$tooluseid" "\$transcript" "\$crons" >> "\$spool"
    line_written=1
  fi
  exec 9>&-
fi

# No flock, or the lock timed out: fall back to the unsequenced unlocked append
# so an event is never silently dropped.
if [ "\$line_written" = 0 ]; then
  printf '{"seq":%s,"event":"%s","tool":"%s","toolUseId":"%s","transcript":"%s","crons":"%s"}\\n' "0" "\$event" "\$tool" "\$tooluseid" "\$transcript" "\$crons" >> "\$spool"
fi

# #254 Pause douce: deliver the host's pause order ONCE, at this tool-result boundary, as the tool result's additionalContext. The order file holds
# ONE JSON string literal; the rename makes delivery once-only and its ctime is the delivery receipt. No order = one stat, no fork. A SUBAGENT's call
# (the CLI adds agent_id to its payload) never takes it: the order waits for the member's own next boundary. An order older than 5 min is stale (the
# douce lasts 3): dropped, never injected.
if [ "\$event" = posttool ]; then
  po="\${dir%/*}/pause-orders/\$ORCHESTRA_WS_ID"
  if [ -s "\$po.json" ]; then
    if [ -n "\$(find "\$po.json" -mmin +5 2>/dev/null)" ]; then
      rm -f "\$po.json"
    else
      case "\$payload" in
        *'"agent_id"'*) ;;
        *)
          if mv "\$po.json" "\$po.taken" 2>/dev/null; then
            hen="PostToolUse"
            mine hook_event_name && hen="\$mined"
            case "\$hen" in PostToolUse|PostToolUseFailure) ;; *) hen="PostToolUse" ;; esac
            printf '{"hookSpecificOutput":{"hookEventName":"%s","additionalContext":%s}}\\n' "\$hen" "\$(cat "\$po.taken")"
          fi
          ;;
      esac
    fi
  fi
fi
exit 0
`;

function upsertHookCommand(list: unknown[], command: string): void {
  const present = list.some((entry) => {
    const inner = (entry as { hooks?: Array<{ command?: string }> })?.hooks ?? [];
    return inner.some((h) => h?.command === command);
  });
  if (!present) list.push({ hooks: [{ type: 'command', command }] });
}

/** Like {@link upsertHookCommand} but scopes the hook to specific tools via a
 * Claude Code `matcher` (e.g. `'Edit|Write'` on PreToolUse). Presence is keyed
 * on the command alone, so reinstalls never duplicate the entry — but that
 * also means changing the matcher later requires evicting the old entry
 * (removeHookCommand) before upserting. */
function upsertMatcherHookCommand(list: unknown[], matcher: string, command: string): void {
  const present = list.some((entry) => {
    const inner = (entry as { hooks?: Array<{ command?: string }> })?.hooks ?? [];
    return inner.some((h) => h?.command === command);
  });
  if (!present) list.push({ matcher, hooks: [{ type: 'command', command }] });
}

/** Drop any hook entry whose command matches the predicate. Used to evict
 * legacy hook commands installed by older orchestra versions. */
function removeHookCommand(list: unknown[], match: (cmd: string) => boolean): unknown[] {
  return list.filter((entry) => {
    const inner = (entry as { hooks?: Array<{ command?: string }> })?.hooks ?? [];
    return !inner.some((h) => typeof h?.command === 'string' && match(h.command));
  });
}

// Version sentinel for the hook bundle: a hash over every script body and
// every hook command the installer writes. When this matches the stamp a
// workspace already carries, installOrchestraHooks short-circuits — turning the
// ~17-syscall-per-spawn install into a single readFile. Any edit to the scripts
// or commands below changes the digest and forces exactly one reinstall.
const HOOKS_VERSION = createHash('sha256')
  .update(
    [
      RENAME_INSTRUCTION_SCRIPT,
      ORCHESTRA_HOOK_SCRIPT,
      COMMS_RESURFACE_SCRIPT,
      INBOX_INSTRUCTION_SCRIPT,
      ORCHESTRATOR_INSTRUCTION_SCRIPT,
      ORCHESTRATOR_GUARD_SCRIPT,
      HOME_ROOT_GUARD_SCRIPT,
      ROLE_GUARD_SCRIPT,
      TMP_GUARD_SCRIPT,
      SELF_MODIFY_INSTRUCTION_SCRIPT,
      BUS_SWITCHES_INSTRUCTION_SCRIPT,
      BLOC_HTML_INSTRUCTION_SCRIPT,
      SLACK_LINKED_THREAD_INSTRUCTION_SCRIPT,
      SLACK_LISTENING_RULES_SCRIPT,
      FIELDGUIDE_INSTRUCTION_SCRIPT,
      SPAWN_SKILL,
      COMMS_SKILL,
      WORKSPACE_ADMIN_SKILL,
      RENAME_SKILL,
      STATUS_SKILL,
      BROWSER_SKILL,
      FANOUT_RUN_SKILL,
      VERIFIED_FANOUT_SKILL,
      VERIFIED_FANOUT_SKILL_TEMPLATE, // #554: the per-switch variants (an edit to an off-only block must force the reinstall too)
      FANOUT_REVIEWER_SKILL_TEMPLATE, // #590: the role files (seatRecords=on) — an edit must force the reinstall too
      FANOUT_IMPLEMENTER_SKILL_TEMPLATE,
      FANOUT_LOOP_IMPLEMENTER_TEMPLATE, // #724: the loop's role texts — an edit forces the reinstall too
      FANOUT_LOOP_REVIEWER_TEMPLATE,
      JSON.stringify(VERIFIED_FANOUT_FILES),
      JSON.stringify(VERIFIED_FANOUT_V2_REFERENCES),
      HOOK_ACTIVITY_SUBMIT_CMD,
      HOOK_ACTIVITY_STOP_CMD,
      HOOK_ACTIVITY_NOTIFY_CMD,
      HOOK_ACTIVITY_PRETOOL_CMD,
      HOOK_ACTIVITY_POSTTOOL_CMD,
      // The wiring, not just the command: re-pointing an event at an existing
      // command must still force the one reinstall (T6b added PostToolUseFailure).
      POSTTOOL_HOOK_EVENTS.join(','),
      HOOK_ACTIVITY_TOOLBATCH_CMD,
      HOOK_ACTIVITY_SESSION_CMD,
      HOOK_SESSION_START_RENAME_CMD,
      HOOK_COMMS_RESURFACE_CMD,
      HOOK_INBOX_DELIVER_CMD,
      HOOK_ORCHESTRATOR_INSTRUCTION_CMD,
      HOOK_ORCHESTRATOR_GUARD_CMD,
      HOOK_SELF_MODIFY_CMD,
      HOOK_BUS_SWITCHES_CMD,
      HOOK_BLOC_HTML_CMD,
      HOOK_SLACK_LINKED_THREAD_CMD,
      HOOK_SLACK_LISTENING_CMD,
      HOOK_FIELDGUIDE_CMD,
      ORCHESTRATOR_GUARD_MATCHER,
      HOOK_HOME_ROOT_GUARD_CMD,
      HOME_ROOT_GUARD_MATCHER,
      HOOK_ROLE_GUARD_CMD,
      ROLE_GUARD_MATCHER,
      HOOK_TMP_GUARD_CMD,
      TMP_GUARD_MATCHER,
      SUBAGENT_MODEL_GUARD_SCRIPT, // #728: the loop members' Agent-model guard — an edit forces the reinstall too
      HOOK_SUBAGENT_MODEL_CMD,
      SUBAGENT_MODEL_MATCHER,
    ].join('\0'),
  )
  .digest('hex');

/**
 * The bus RUN id a workspace belongs to = its NEAREST ORCHESTRATOR at or above
 * it (LEAD ruling D1, ledger #135 §Decisions — this REPLACED the earlier
 * tree-root walk of #118 N2). Itself if it is an orchestrator (an OPS/LEAD is
 * its own run); else the first coordinating ancestor; else itself (a plain
 * spawn with no coordinator is its own run). Using the tree root instead would
 * put every wave on the LEAD's lifetime run, freezing the switches once and
 * defeating the per-wave "flip → next wave" the canary needs.
 *
 * A broken parent link (dangling `parentId` after a delete) stops the walk and
 * returns the nearest orchestrator found so far, else `ws` itself; never throws;
 * a cycle is bounded by the resolver's `seen` set.
 */
export function resolveWaveRunId(ws: Workspace): string {
  // The pure walk lives in wave-run-id.ts so it is unit-testable without the
  // store/Electron chain this module drags in; here we inject store.getWorkspace.
  return runIdOf(ws, (id) => store.getWorkspace(id));
}

/**
 * Resolve everything the anchor-start needs about a launching workspace: the
 * nearest-orchestrator run id, whether that anchor is a REAL orchestrator (a
 * plain standalone spawn resolves to itself WITHOUT being one — no run row), and
 * the anchor's own parent run id (`parent_run_id`: an orchestrator OR run-anchoring
 * ancestor, else the run-less plain parent — #221). The anchor may be a DIFFERENT
 * workspace than `ws` (when `ws` is a member), so it is computed from the ANCHOR node.
 */
export function resolveAnchorInfo(ws: Workspace): AnchorInfo {
  return computeAnchorInfo(ws, (id) => store.getWorkspace(id), runAnchorProbe(busRunAnchorDeps));
}

/** The injected collaborators for the anchor-start (#134). One place, so every
 *  call site is byte-identical and a new dep is added once. */
const busRunAnchorDeps = {
  getBus,
  startRun,
  getRun,
  refreezeRun,
  getLiveSwitches,
  warn: (m: string, e?: unknown) => log.warn(m, e),
};

/** #468: write the role guard's sentinel from the record — the BRANCH (ws.name is "<repo> · <branch>"), the frozen role, and the position in the tree. */
async function refreshRoleSentinel(ws: Workspace): Promise<void> {
  await writeRoleSentinel(ws.worktreePath, ws.branch, ws.spawnRole, isTopLevel(ws, (id) => store.getWorkspace(id)));
}

/**
 * #134 — start (and freeze) the bus run at `ws`'s anchor AND write the frozen
 * switch notice into its worktree. THE ONE place both effects happen, called
 * from every workspace-creation + launch chokepoint so the run row and
 * the `.orchestra/bus-switches` notice exist REGARDLESS of the launch path.
 *
 * WHY AT CREATION (review-F1/VERIFY-F G9): the DEFAULT spawn is
 * `dispatchSpawnRequest → startWorkspaceAgentHeadless → sdkStartAndDeliverResult`
 * (the structured session); wiring this into a launch function only made the
 * whole feature a NO-OP on the real AppImage — a spawned orchestrator got
 * RUNS=0 / no notice, the exact canary symptom the ticket exists to kill.
 * `createWorkspace`/`createScratchLikeWorkspace` are the common chokepoint for
 * EVERY spawn, so the effects live here.
 *
 * Idempotent (INSERT-OR-IGNORE + the notice re-write is stable per run).
 * Best-effort: `maybeStartRunAtAnchor` never throws (D1) and the notice write
 * swallows its own errors; a bus/notice failure must never break workspace creation.
 *
 * `remote` (sandbox) skips the local worktree notice write — the hooks/worktree
 * live in the container.
 */
async function startBusRunAndWriteNotice(ws: Workspace, remote = false): Promise<void> {
  const anchor = resolveAnchorInfo(ws);
  maybeStartRunAtAnchor(busRunAnchorDeps, anchor);
  if (!remote) await writeBusSwitchState(ws.worktreePath, anchor.anchorId);
  if (!remote) await refreshRoleSentinel(ws); // #468 (branch = the checked spawn name; ws.name is "<repo> · <branch>")
}

/** #434 — the first spawn of an agent makes its PARENT the owner of a run: `ownsRun` is recorded (persisted) and the standing-role
 *  sentinel written (the hook gate reads it before any restart), so the child's anchor — its parent — owns a row at once (vague,
 *  `parent_run_id` = the run the parent is itself a member of). Idempotent; a top-level parent or an owner already marked is a no-op. */
export async function ensureParentOwnsRun(child: Pick<Workspace, 'id' | 'parentId'>): Promise<void> {
  const parent = ownerToMark(child, (id) => store.getWorkspace(id));
  if (!parent) return;
  try {
    const updated: Workspace = { ...store.getWorkspace(parent.id)!, ownsRun: true };
    await store.upsertWorkspace(updated);
    platform.broadcast('workspace:update', updated);
    if (updated.host?.kind !== 'sandbox' && existsSync(updated.worktreePath)) await markOrchestratorWorktree(updated.worktreePath, coordinatorRoleOf(updated) === 'dual');
    log.info(`run-position: ${updated.branch} (${updated.id}) owns a run — its first agent was spawned`);
  } catch (e) {
    log.warn(`run-position: could not record that ${parent.id} owns a run`, e);
  }
}

/** #434 — a session START of a member whose parent owns no run row yet (attached later, pre-#434 data): the parent becomes the owner, its
 *  row is started and the member's notice written. Idempotent, best-effort, never throws; a top-level / sandbox workspace is a no-op. */
export async function ensureMemberRun(ws: Workspace): Promise<void> {
  if (!ws.parentId || ws.host?.kind === 'sandbox') return;
  try {
    await ensureParentOwnsRun(ws);
    const fresh = store.getWorkspace(ws.id) ?? ws;
    const anchor = resolveAnchorInfo(fresh);
    const had = runAnchorProbe(busRunAnchorDeps)(anchor.anchorId);
    maybeStartRunAtAnchor(busRunAnchorDeps, anchor);
    if (!had && existsSync(fresh.worktreePath)) await writeBusSwitchState(fresh.worktreePath, anchor.anchorId);
  } catch (e) {
    log.warn(`bus-run-anchor: launch-time member run start failed for ${ws.id}`, e);
  }
}

/** #433 — at app start, give every live top-level workspace without a run its mission, and rewrite every live
 *  worktree's notice (a stale "anchors no run" file from an older build is wiped). No session is restarted or woken;
 *  archived and sandbox workspaces are skipped. */
/** #434 — a top-level workspace whose parent LINK dangles owns its mission too: record it (`ownsRun`) so `coordinates` and `isTopLevel` give one answer. */
async function recordDanglingOwners(ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    const w = store.getWorkspace(id);
    if (w?.parentId && w.ownsRun !== true) await store.upsertWorkspace({ ...w, ownsRun: true }); // run-position: non-run — the ownership WRITE for a dangling link
  }
}

export async function startRunsForParentlessWorkspaces(): Promise<string[]> {
  const live = store.workspaces.filter((w) => !w.archived && w.host?.kind !== 'sandbox');
  const started = startRunsForParentless(busRunAnchorDeps, live, (id) => store.getWorkspace(id));
  await recordDanglingOwners(started);
  for (const ws of live) if (existsSync(ws.worktreePath)) await writeBusSwitchState(ws.worktreePath, resolveWaveRunId(ws));
  if (started.length) log.info(`bus-run-anchor: started a mission run for ${started.length} top-level workspace(s) without one`);
  return started;
}

/** #434 — at app start, give every live owner that has a parent and no run row its vague (an OPS of an older store, a plain parent of pre-#434 children),
 *  parents first; refreshes each started owner's members' notices is unnecessary (their notice is written at each launch). Best-effort. */
export async function startRunsForOwnerWorkspaces(): Promise<string[]> {
  const live = store.workspaces.filter((w) => w.archived !== true && w.host?.kind !== 'sandbox');
  const started = startRunsForOwners(busRunAnchorDeps, live, (id) => store.getWorkspace(id));
  for (const id of started) {
    const ws = store.getWorkspace(id);
    if (ws && existsSync(ws.worktreePath)) await writeBusSwitchState(ws.worktreePath, id);
  }
  for (const w of live) if (w.parentId && existsSync(w.worktreePath)) await writeBusSwitchState(w.worktreePath, resolveWaveRunId(w));
  // #440-fu: an older store's plain parent (children, never spawned under this build) has no standing-role file — write it (never clears: a childless owner may be legit)
  for (const w of live) {
    if (!existsSync(w.worktreePath) || existsSync(path.join(w.worktreePath, '.orchestra', COORDINATOR_SENTINEL_FILE))) continue;
    if (coordinatorSentinelWanted(w, live.some((c) => c.parentId === w.id))) await markOrchestratorWorktree(w.worktreePath, coordinatorRoleOf(w) === 'dual');
  }
  if (started.length) log.info(`bus-run-anchor: started a vague run for ${started.length} owner(s) with a parent and no run`);
  return started;
}

/** #433 — a session START of a workspace that became top-level after creation (detach, unarchive, parent deleted, sandbox
 *  eject) has no row yet: start its mission first. Top-level only (never refreezes a parent mission); best-effort, never throws. */
export async function ensureTopLevelRun(ws: Workspace): Promise<void> {
  if (ws.host?.kind === 'sandbox') return;
  try {
    const started = startRunsForParentless(busRunAnchorDeps, [ws], (id) => store.getWorkspace(id));
    await recordDanglingOwners(started);
    if (started.length && existsSync(ws.worktreePath)) await writeBusSwitchState(ws.worktreePath, ws.id);
  } catch (e) {
    log.warn(`bus-run-anchor: launch-time run start failed for ${ws.id}`, e);
  }
}

/**
 * #166 — BUMP the coordinator generation when a NEW coordinator process replaces
 * the OLD one on the SAME run. Every write the old process still has in flight
 * carries the pre-bump generation and is fenced out by `fencedWrite` once the
 * successor presents the bumped generation (plumbed into its env below).
 *
 * Gate (must fire on EVERY replacement and NEVER over-bump — #134 core risk):
 *  - the launching ws IS its own orchestrator anchor (`wsId === anchorId` &&
 *    `anchorIsOrchestrator`): a plain MEMBER's anchor is its OPS's run, so a
 *    member relaunch would fence the LIVE OPS's own writes — catastrophic;
 *  - a run row already EXISTS for that anchor: a bump on a run nobody started
 *    throws (bus.ts), and a first-ever start has no old coordinator to fence
 *    (acceptance arm 1: first-start stays 0, respawn bumps 0→1).
 *
 * Best-effort (D1): a bus failure/absence must never throw into the launch path.
 * Called ONLY from the restart chokepoints (never a first start), so gate G is
 * the sole discriminator that a replacement is happening.
 */
export function maybeBumpCoordinatorOnReplacement(ws: Workspace): void {
  try {
    const db = getBus();
    if (!db) return; // D1: no bus → fencing is inert for this run
    const anchor = resolveAnchorInfo(ws);
    const runRowExists = getRun(db, anchor.anchorId) != null;
    if (!shouldBumpCoordinatorGeneration(anchor, runRowExists)) return;
    const gen = bumpCoordinatorGeneration(db, anchor.anchorId);
    forgetSessionKey(ws.id); // #379: the replaced coordinator's key stops vouching AT the bump (same tick), else /identity hands it the NEW generation until the successor spawns
    log.info(`bus-fencing: coordinator generation for run ${anchor.anchorId} bumped to ${gen}`);
  } catch (e) {
    log.warn(`bus-fencing: coordinator-generation bump failed for ${ws.id}`, e);
  }
}

/**
 * Write the fleet-bus switch states into the worktree, for the SessionStart
 * notice to print (#118 acceptance 3, ledger #123 T118.3).
 *
 * SOURCES FROM THE RUN ROW, NOT THE LIVE SWITCHES (F2, reviewer 7c372e9a on
 * ledger #123). The notice's own text says "frozen at wave start — a mid-wave
 * flip does NOT change them", and the fleet skill BRANCHES on that freeze claim.
 * Reading `getLiveSwitches()` here made the claim false: two agents spawned into
 * the SAME run on either side of a human's flip received CONTRADICTORY notices,
 * each asserting the opposite — verbatim the "half a fleet reading wake=on while
 * the other half reads wake=off" split the freeze exists to prevent. So the
 * frozen flags come from `runFlags(db, runId)` — what the run OBEYED, recorded
 * on its row, invariant across every spawn of that run.
 *
 * A workspace whose run has no row (a plain child until #434) gets no notice (#433); when the bus
 * is down (getBus() === null) the run reads all-OFF — D1.
 *
 * DELIBERATELY OUTSIDE the hook-bundle hash short-circuit: `installOrchestraHooks`
 * skips its whole install when the script bundle is unchanged. This runs on every
 * spawn so a run row that appears (or a run boundary crossed) is picked up — but
 * within one run the row is frozen, so the notice does not change.
 *
 * Every mechanism is named in BOTH states — never "print the ON ones and stay
 * silent" — because an agent cannot tell an OFF switch from a build without
 * switches from a truncated notice. See busSwitchNotice().
 *
 * Best-effort: a bus/write failure must not block a spawn (D1 — no bus concern
 * blocks the app). On failure the notice is simply absent, and the script's `-s`
 * guard makes that a silent no-op rather than a false "all off" claim.
 */
export async function writeBusSwitchState(worktreePath: string, runId: string): Promise<void> {
  try {
    // #433: a run-less workspace (a plain child, until #434) prints NO notice; every call site starts
    // the row BEFORE this write. getBus() may be null / throw (D1): then the coexistence-safe all-OFF
    // frozen notice, never a claim we cannot prove.
    let notice: string | null;
    try {
      const db = getBus();
      if (!db) {
        notice = busSwitchNotice(getLiveSwitchesAllOff());
      } else {
        notice = busSwitchNoticeDecision({ runExists: getRun(db, runId) != null, frozen: runFlags(db, runId) });
      }
    } catch (busErr) {
      // A malformed/locked bus is "unavailable", not a spawn blocker (D1). Fall
      // through to the coexistence-safe all-OFF notice.
      log.warn('bus-switches: could not read the run row — notice reads all-OFF', busErr);
      notice = busSwitchNotice(getLiveSwitchesAllOff());
    }
    const file = path.join(worktreePath, '.orchestra', 'bus-switches');
    if (!notice) {
      await rm(file, { force: true });
      return;
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, notice + '\n');
  } catch (err) {
    log.warn('bus-switches: could not write the per-worktree switch state', err);
  }
}

/** The all-OFF switch set — the coexistence-safe default when no run row / no bus.
 *  Sourced from DEFAULT_BUS_SWITCHES (the one maintained default) so a new
 *  mechanism can never leave this literal short a field, silently reading a
 *  handful of switches as `undefined`. */
function getLiveSwitchesAllOff() {
  // Derive from DEFAULT_BUS_SWITCHES (every mechanism OFF) rather than a
  // hand-written literal, so a new BusMechanism (#128 fencing, #129 capability,
  // #130 receipts) is included automatically rather than silently dropped.
  return { ...DEFAULT_BUS_SWITCHES };
}

/** #724 — the generic capability skills a worktree gets: all of them, except for a member of a run the loop leads — it never gets one whose text teaches a raw `orchestra send` (the host refuses it); those are evicted. Content-driven, pinned by test. */
export function genericSkillsFor(loopRun: boolean): { write: Array<[string, string]>; evict: string[] } {
  const all: Array<[string, string]> = [['orchestra-spawn', SPAWN_SKILL], ['orchestra-comms', COMMS_SKILL], ['orchestra-workspace-admin', WORKSPACE_ADMIN_SKILL], ['orchestra-rename', RENAME_SKILL], ['orchestra-status', STATUS_SKILL], [BROWSER_SKILL_NAME, BROWSER_SKILL]];
  const teachesSend = (body: string): boolean => FANOUT_POINTER.test(body); // #741: a raw `orchestra bus send`, verified-fanout or a ledger
  const coordinatorOnly: Array<[string, string]> = [[FANOUT_RUN_SKILL_NAME, FANOUT_RUN_SKILL]]; // a loop member never launches a vague
  return loopRun ? { write: all.filter(([, b]) => !teachesSend(b)), evict: [...all.filter(([, b]) => teachesSend(b)).map(([n]) => n), ...coordinatorOnly.map(([n]) => n)] } : { write: [...all, ...coordinatorOnly], evict: [] };
}

export async function installOrchestraHooks(
  worktreePath: string,
): Promise<void> {
  try {
    const dir = path.join(worktreePath, '.orchestra');
    await mkdir(dir, { recursive: true });
    const gitignore = path.join(dir, '.gitignore');
    if (!existsSync(gitignore)) await writeFile(gitignore, '*\n');

    // The script bodies are compile-time constants, identical for every
    // workspace, so re-writing every script file + merging settings.json on every
    // single spawn/resume is pure waste. Stamp a version sentinel (a hash of
    // the whole hook bundle) into .orchestra/ and skip the entire install when
    // it already matches — the common case for an existing workspace. Any edit
    // to the scripts or hook commands changes the hash and forces one rewrite.
    // The role sentinel follows the workspace's CURRENT name, so it sits OUTSIDE the hash gate (every session start refreshes it).
    const roleWs = store.workspaces.find((w) => w.worktreePath === worktreePath);
    if (roleWs && roleWs.host?.kind !== 'sandbox') await refreshRoleSentinel(roleWs);
    const stamp = path.join(dir, '.hooks-version');
    // #554 (ledger D2): the verified-fanout skill is rendered from the switches frozen on the run's fanout state; the stamp carries a non-default set so a flip re-renders once.
    const fanoutSwitches = roleWs ? switchesForRun(orchestraHome(), resolveWaveRunId(roleWs)) : { ...DEFAULT_SWITCHES };
    const loopRun = roleWs ? isLoopRun(resolveWaveRunId(roleWs), (id) => store.getWorkspace(id)) : false; // #724: a run the loop leads gets the loop's role texts
    // #728: a loop member's subagents run on its own model — the sentinel (outside the hash gate, like the role's) and the `availableModels` layer follow it; the stamp carries it so a model change reinstalls once.
    const subModel = subagentModelWiring(loopRun, roleWs?.model);
    await writeSubagentModelSentinel(worktreePath, subModel.sentinel);
    const stampValue = switchesStamp(HOOKS_VERSION, fanoutSwitches) + (loopRun ? '+loop' : '') + (loopRun && roleWs?.model ? `+m:${roleWs.model}` : '');
    if (existsSync(stamp)) {
      try {
        if ((await readFile(stamp, 'utf8')).trim() === stampValue) return;
      } catch {
        /* unreadable stamp — fall through and reinstall */
      }
    }

    // Idempotent: rewrite the scripts every (real) install so updates to the
    // instruction text propagate to existing workspaces. Write them all in
    // parallel with the executable mode baked in — dropping the separate
    // chmod round-trips that doubled the syscall count here.
    // A fresh file renamed over the old one: a hook still RUNNING the previous
    // script keeps reading its own inode (an in-place rewrite corrupts it, #198 T11 F2).
    const w = async (name: string, body: string) => {
      const dest = path.join(dir, name);
      const tmp = `${dest}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, body, { mode: 0o755 });
        await rename(tmp, dest);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    };
    await Promise.all([
      w('rename-instruction.sh', RENAME_INSTRUCTION_SCRIPT),
      w('orchestra-hook.sh', ORCHESTRA_HOOK_SCRIPT),
      w('comms-resurface.sh', COMMS_RESURFACE_SCRIPT),
      w('inbox-instruction.sh', INBOX_INSTRUCTION_SCRIPT),
      w('orchestrator-instruction.sh', ORCHESTRATOR_INSTRUCTION_SCRIPT),
      w('orchestrator-guard.sh', ORCHESTRATOR_GUARD_SCRIPT),
      w('home-root-guard.sh', HOME_ROOT_GUARD_SCRIPT),
      w('role-guard.sh', ROLE_GUARD_SCRIPT),
      w('tmp-guard.sh', TMP_GUARD_SCRIPT),
      ...(subModel.hook ? [w('subagent-model-guard.sh', SUBAGENT_MODEL_GUARD_SCRIPT)] : [rm(path.join(dir, 'subagent-model-guard.sh'), { force: true })]), // #728: only a loop member carries it
      w('self-modify-instruction.sh', SELF_MODIFY_INSTRUCTION_SCRIPT),
      w('bus-switches-instruction.sh', BUS_SWITCHES_INSTRUCTION_SCRIPT),
      w('bloc-html-instruction.sh', BLOC_HTML_INSTRUCTION_SCRIPT),
      w('slack-fil-lie-instruction.sh', SLACK_LINKED_THREAD_INSTRUCTION_SCRIPT),
      w('slack-ecoute-rules.sh', SLACK_LISTENING_RULES_SCRIPT),
      w('fieldguide-instruction.sh', FIELDGUIDE_INSTRUCTION_SCRIPT),
    ]);

    // Evict the per-session capability instruction scripts + the ungated spawn
    // resurface — superseded by the capability skills below. Best-effort: a
    // missing file is fine (fresh workspace or already cleaned).
    await Promise.all(
      ['spawn-instruction.sh', 'comms-instruction.sh', 'repo-routes-instruction.sh', 'spawn-resurface.sh', 'link-instruction.sh', '.link-nudges'].map(
        (f) => rm(path.join(dir, f), { force: true }),
      ),
    );

    // Capability skills. Each lands at <worktree>/.claude/skills/<name>/SKILL.md
    // and is auto-discovered by Claude Code — only the one-line description
    // loads up front; the body (with the exact CLI invocation) loads on demand.
    const skillsDir = path.join(worktreePath, '.claude', 'skills');
    const writeSkill = async (name: string, body: string) => {
      const d = path.join(skillsDir, name);
      await mkdir(d, { recursive: true });
      await writeFile(path.join(d, 'SKILL.md'), body);
    };
    // Pre-upgrade worktrees carry the five skills that `orchestra-workspace-admin`
    // now covers. writeSkill only ever writes, so without this they would linger
    // as orphaned SKILL.md files — still auto-discovered, still spending their
    // descriptions on every turn, and pointing at a split that no longer exists.
    // Evict them before writing the current set.
    const RETIRED_SKILLS = [
      'orchestra-repos',
      'orchestra-promote',
      'orchestra-attach',
      'orchestra-set-repo',
      'orchestra-migrate-account',
      'orchestra-link',
    ];
    await Promise.all(
      RETIRED_SKILLS.map((name) =>
        rm(path.join(skillsDir, name), { recursive: true, force: true }).catch(
          () => undefined,
        ),
      ),
    );

    // #724: a member of a run the loop leads gets NO skill that teaches `orchestra send` (it is refused for it) — those are evicted; the bundled verified-fanout skill is the coordinator's, not its.
    const generic = genericSkillsFor(loopRun);
    await Promise.all([
      ...generic.write.map(([name, body]) => writeSkill(name, body)), // #399: the Browser pane skill is one of them (the in-process mcp__browser__* tools are gone)
      ...generic.evict.map((name) => rm(path.join(skillsDir, name), { recursive: true, force: true }).catch(() => undefined)),
      // #470: the bundled verified-fanout v2 + v1's references/ (D8); never overwrites a repo's own unmarked copy; a personal-level copy shadows it (docs/codebase-map/build-release.md)
      loopRun ? removeVerifiedFanoutSkill(skillsDir) : installVerifiedFanoutSkill(skillsDir, (e) => log.warn(`verified-fanout skill install skipped for ${worktreePath}`, e), fanoutSwitches),
      // #590: seatRecords=on ⇒ the reviewer's and the implementer's rules in `.orchestra/roles/` (ours, whatever skill the repo has); off ⇒ none
      installFanoutRoleFiles(worktreePath, (e) => log.warn(`fanout role files install skipped for ${worktreePath}`, e), fanoutSwitches, loopRun),
    ]);

    const settingsDir = path.join(worktreePath, '.claude');
    await mkdir(settingsDir, { recursive: true });
    const settingsFile = path.join(settingsDir, 'settings.local.json');
    let settings: Record<string, unknown> = {};
    if (existsSync(settingsFile)) {
      try {
        settings = JSON.parse(await readFile(settingsFile, 'utf8'));
      } catch {
        settings = {};
      }
    }
    const hooks = ((settings.hooks as Record<string, unknown>) ??= {});

    // Pre-upgrade workspaces carry the old relative rename command
    // (`bash .orchestra/rename-instruction.sh`), which errored once the agent
    // cd'd out of the worktree root. Evict it (any rename command lacking the
    // new $ORCHESTRA_WORKTREE resolution) before re-upserting the fixed one, or
    // both would run and the stale one would keep erroring.
    const isStaleRenameCmd = (cmd: string) =>
      cmd.includes('.orchestra/rename-instruction.sh') && !cmd.includes('ORCHESTRA_WORKTREE');

    // Evict the legacy `curl … http://x/event` activity POSTs from any
    // pre-upgrade workspace — they're superseded by the durable spool helper,
    // and leaving both wired would double-report every event.
    const isLegacyActivityCurl = (cmd: string) => cmd.includes('http://x/event');

    // Evict the retired capability hooks from any pre-upgrade workspace: the
    // three full-prose SessionStart instruction scripts and the ungated
    // per-turn spawn resurface, all superseded by the capability skills. Their
    // .sh files are removed above; this drops their hook wiring so they stop
    // firing on already-installed worktrees. Also the retired PR/Linear link
    // nudge (`orchestra link` was removed with the sidebar badges).
    const isRetiredCapabilityCmd = (cmd: string) =>
      cmd.includes('.orchestra/spawn-instruction.sh') ||
      cmd.includes('.orchestra/comms-instruction.sh') ||
      cmd.includes('.orchestra/repo-routes-instruction.sh') ||
      cmd.includes('.orchestra/spawn-resurface.sh') ||
      cmd.includes('.orchestra/link-instruction.sh');

    // Evict the legacy first-prompt.json writer from any pre-upgrade workspace
    // so prompts no longer get dumped to disk after this hook system landed.
    let submitList = ((hooks.UserPromptSubmit as unknown[]) ??= []);
    submitList = removeHookCommand(submitList, (cmd) => cmd.includes('.orchestra/first-prompt.json'));
    submitList = removeHookCommand(submitList, isStaleRenameCmd);
    submitList = removeHookCommand(submitList, isLegacyActivityCurl);
    submitList = removeHookCommand(submitList, isRetiredCapabilityCmd);
    upsertHookCommand(submitList, HOOK_ACTIVITY_SUBMIT_CMD);
    // Re-surface the branch-rename nudge on every prompt while still on the
    // auto branch (the script self-gates), so the agent gets reminded once the
    // work scope is clear — not only at the context-free SessionStart.
    upsertHookCommand(submitList, HOOK_SESSION_START_RENAME_CMD);
    // Re-surface the comms capability each turn, but only when a sibling agent
    // actually exists (the script self-silences otherwise). Spawn no longer has
    // a per-turn reminder: its skill description is always in context, and an
    // ungated every-turn line was pure compounding cost in solo sessions.
    upsertHookCommand(submitList, HOOK_COMMS_RESURFACE_CMD);
    // Surface any queued peer messages right before the agent's next turn.
    upsertHookCommand(submitList, HOOK_INBOX_DELIVER_CMD);
    // The orchestrator reminder is deliberately NOT on UserPromptSubmit (a
    // per-turn injection compounds in the transcript); it lives on
    // SessionStart, and the PreToolUse guard enforces between resets. Evict
    // the per-turn wiring from any workspace that got it from a dev build.
    submitList = removeHookCommand(submitList, (cmd) =>
      cmd.includes('.orchestra/orchestrator-instruction.sh'),
    );
    hooks.UserPromptSubmit = submitList;

    let stopList = ((hooks.Stop as unknown[]) ??= []);
    stopList = removeHookCommand(stopList, isLegacyActivityCurl);
    upsertHookCommand(stopList, HOOK_ACTIVITY_STOP_CMD);
    hooks.Stop = stopList;

    // Claude's Notification hook fires when the agent needs the user's
    // attention — most commonly the 60s-idle "waiting for your input"
    // reminder, occasionally a tool-permission prompt (rare with
    // --dangerously-skip-permissions but possible). Drives a louder OS
    // notification than the gentle Stop chime.
    let notifyList = ((hooks.Notification as unknown[]) ??= []);
    notifyList = removeHookCommand(notifyList, isLegacyActivityCurl);
    upsertHookCommand(notifyList, HOOK_ACTIVITY_NOTIFY_CMD);
    hooks.Notification = notifyList;

    // Per-tool granularity: PreToolUse surfaces which tool the agent is about
    // to run (Bash, Edit, …) and PostToolUse clears it. Status stays `running`
    // throughout — these only drive the ephemeral active-tool label.
    let preToolList = ((hooks.PreToolUse as unknown[]) ??= []);
    // #446 legacy: the pre-#468 orchestrator-guard command ended `|| true` (swallowed the deny); upsert never evicts it, so drop it.
    preToolList = removeHookCommand(preToolList, (cmd) => cmd.includes('.orchestra/orchestrator-guard.sh') && /\|\|\s*true/.test(cmd));
    upsertHookCommand(preToolList, HOOK_ACTIVITY_PRETOOL_CMD);
    // Orchestrator hard-guard: deny file edits that reach into another
    // workspace (the script self-silences on non-orchestrator workspaces).
    // Zero token cost until it fires, unlike an injected reminder.
    upsertMatcherHookCommand(preToolList, ORCHESTRATOR_GUARD_MATCHER, HOOK_ORCHESTRATOR_GUARD_CMD);
    // Every workspace: deny creating new entries at $HOME root.
    upsertMatcherHookCommand(preToolList, HOME_ROOT_GUARD_MATCHER, HOOK_HOME_ROOT_GUARD_CMD);
    // Fleet roles (#468): deny what the workspace's role may not do. INERT without `.orchestra/role` (written by writeRoleSentinel).
    upsertMatcherHookCommand(preToolList, ROLE_GUARD_MATCHER, HOOK_ROLE_GUARD_CMD);
    // Every workspace: deny creating new entries in /tmp when the session has a disk TMPDIR.
    upsertMatcherHookCommand(preToolList, TMP_GUARD_MATCHER, HOOK_TMP_GUARD_CMD);
    // #728: a member of a run the loop leads: deny an Agent/Task call whose `model` is not its own (inert without `.orchestra/subagent-model`). Any other workspace: evicted.
    preToolList = removeHookCommand(preToolList, (cmd) => cmd === HOOK_SUBAGENT_MODEL_CMD);
    if (subModel.hook) upsertMatcherHookCommand(preToolList, SUBAGENT_MODEL_MATCHER, HOOK_SUBAGENT_MODEL_CMD);
    hooks.PreToolUse = preToolList;

    // Every per-call END signal → `posttool` (see POSTTOOL_HOOK_EVENTS), plus the
    // per-batch PostToolBatch → `toolbatch`, the only end a DENIED call gets.
    for (const ev of POSTTOOL_HOOK_EVENTS) {
      const list = ((hooks[ev] as unknown[]) ??= []);
      upsertHookCommand(list, HOOK_ACTIVITY_POSTTOOL_CMD);
      hooks[ev] = list;
    }
    const toolBatchList = ((hooks.PostToolBatch as unknown[]) ??= []);
    upsertHookCommand(toolBatchList, HOOK_ACTIVITY_TOOLBATCH_CMD);
    hooks.PostToolBatch = toolBatchList;

    let sessionStartList = ((hooks.SessionStart as unknown[]) ??= []);
    sessionStartList = removeHookCommand(sessionStartList, isStaleRenameCmd);
    // Evict the retired full-prose capability advertisements (now skills).
    sessionStartList = removeHookCommand(sessionStartList, isRetiredCapabilityCmd);
    sessionStartList = removeHookCommand(sessionStartList, isRetiredReadyCmd);
    // Activity spool line for session starts: a clear/compact source resets
    // the context-size badge that would otherwise stay stale until turn-end.
    upsertHookCommand(sessionStartList, HOOK_ACTIVITY_SESSION_CMD);
    upsertHookCommand(sessionStartList, HOOK_SESSION_START_RENAME_CMD);
    upsertHookCommand(sessionStartList, HOOK_INBOX_DELIVER_CMD);
    upsertHookCommand(sessionStartList, HOOK_ORCHESTRATOR_INSTRUCTION_CMD);
    upsertHookCommand(sessionStartList, HOOK_SELF_MODIFY_CMD);
    // Fleet-bus switch states (#118) — SessionStart only; the set is frozen for
    // the run, so a per-turn injection would re-bill an unchanging block forever.
    upsertHookCommand(sessionStartList, HOOK_BUS_SWITCHES_CMD);
    upsertHookCommand(sessionStartList, HOOK_BLOC_HTML_CMD);
    upsertHookCommand(sessionStartList, HOOK_SLACK_LINKED_THREAD_CMD);
    upsertHookCommand(sessionStartList, HOOK_SLACK_LISTENING_CMD);
    // Parent's swarm field guide, re-injected at every context reset (the
    // script self-silences without a parent or a guide file).
    upsertHookCommand(sessionStartList, HOOK_FIELDGUIDE_CMD);
    hooks.SessionStart = sessionStartList;

    settings.hooks = hooks;
    // #728 second layer, MEASURED (docs/evidence/728-subagent-model.md): `availableModels: [<model>]` makes a subagent asked for another model run on the session's; CLAUDE_CODE_SUBAGENT_MODEL does not (not used).
    if (subModel.availableModels) settings.availableModels = subModel.availableModels;
    await writeFile(settingsFile, JSON.stringify(settings, null, 2));

    // Record the installed bundle version last, so a crash mid-install leaves
    // a missing/stale stamp and the next spawn redoes the work.
    await writeFile(path.join(worktreePath, '.orchestra', '.hooks-version'), stampValue).catch(
      () => {},
    );
  } catch {
    /* best-effort */
  }
}
