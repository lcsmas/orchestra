import { platform } from './platform';
import { migrateDelegatingKind } from '../shared/run-position';
import { migrateBaseUrlsIntoKeystore } from './secrets';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Account, BrowserProfile, PinnedTicket, RepoEntry, RepoScripts, Workspace } from '../shared/types';
import {
  legacyStoreBaseUrl,
  sanitizeAccountArtifact,
  sanitizeAccountAuth,
  sanitizeAccountEnv,
  sanitizeAccountEnvFile,
  sanitizeAccountInherit,
} from '../shared/accounts';
import { normalizeModelDefaults, type ModelDefaults } from '../shared/model-defaults';
import { normalizeEffortDefaults, type EffortDefaults } from '../shared/effort-defaults';
import { normalizeMemoryGuardSettings, type MemoryGuardSettings } from '../shared/memory-guard';
import { normalizeAccesMobileSettings, type AccesMobileSettings } from '../shared/acces-mobile';
import { normalizeSlackBotSettings, type SlackBotSettings } from '../shared/slack-bot';
import { adoptMainProfile, normalizeBrowserProfiles } from '../shared/browser-profile';
import { randomBytes } from 'node:crypto';
import { isHumanWait, type HumanWait } from '../shared/human-waits';
import { scoped } from './logger';

/** Store-scoped logger. Persistence failures are invisible at runtime — every
 *  reader uses the in-memory copy — so the damage only appears at the NEXT
 *  launch, long after the evidence would otherwise be gone. */
const slog = scoped('store');

const PORT_RANGE_START = 55100;
const PORT_RANGE_END = 55600; // exclusive — keeps 500 slots, well above realistic concurrency

interface StoreShape {
  repos: RepoEntry[];
  workspaces: Workspace[];
  /** Explicit list of Claude accounts for the per-workspace usage badge. Each
   *  account's `token` is a template (a `${VAR}` reference or literal label),
   *  NEVER an expanded secret — secrets stay in Orchestra's env, out of
   *  store.json. Absent on stores predating the feature → treated as `[]`. */
  accounts?: Account[];
  /** Linear tickets pinned into the sidebar's Tickets section. A ticket is NOT
   *  a workspace (see PinnedTicket in shared/types.ts for why) so it lives in
   *  its own collection. Absent on stores predating the feature → treated as
   *  `[]`, which renders no section at all. */
  tickets?: PinnedTicket[];
  /** Per-mechanism fleet-bus flip switches (#118). One boolean per mechanism,
   *  ALL OFF by default — the coexistence ruling as data: the bus ships in
   *  shadow mode and an adopter turns a mechanism on deliberately. These are the
   *  LIVE values the settings UI edits; a RUN obeys the copy frozen onto its run
   *  row at wave start (src/main/bus-runs.ts), never this field. Absent on
   *  stores predating the feature → every mechanism off. */
  busSwitches?: Partial<Record<string, boolean>>;
  /** The two default models (workspace / spawned agent), raw —
   *  shared/model-defaults.ts normalizes. Absent → both at the initial value. */
  modelDefaults?: Partial<ModelDefaults>;
  /** The two default reasoning efforts, raw — shared/effort-defaults.ts
   *  normalizes. Absent → both "model default" (no pin). */
  effortDefaults?: Partial<EffortDefaults>;
  /** Memory guard thresholds (GB) + the global Admission/fast-Veille toggle (#285), raw — shared/memory-guard.ts normalizes.
   *  LIVE values, read at every sample (never frozen per run). Absent → 6 / 3 GB, toggle ON. */
  memoryGuard?: Partial<MemoryGuardSettings>;
  /** Accès mobile (#334): on/off, ports, allowed Tailscale login — raw, shared/acces-mobile.ts normalizes. Absent → OFF.
   *  The token is NOT here: it lives in its own 0600 file (main/acces-mobile-host.ts). */
  accesMobile?: Partial<AccesMobileSettings>;
  /** Bot slack (#813): enabled / owner Slack user id / default repo. The two tokens are in the keyring (secrets.ts), never here. */
  slackBot?: Partial<SlackBotSettings>;
  /** Profils navigateur (#400, ADR 0010): the named persistent browser identities the human created. Raw —
   *  shared/browser-profile.ts normalizes. Absent → none. A workspace refers to one by `browserProfileId`. */
  browserProfiles?: BrowserProfile[];
  /** Bloc HTML switch (#418, ADR 0011): the instruction at session start + rendering. Absent → ON (shared/bloc-html-setting.ts). */
  blocHtmlEnabled?: boolean;
  cleanupDelayDays?: number;
  /** Vague endormie delays (#429), in minutes — raw, shared/wave-human.ts normalizes. Absent → 10 / 15. */
  vagueDelays?: { asleepMin?: unknown; humanMin?: unknown };
  /** #351 — hours before the host gives a forgotten Congé; 0 = off, absent → 24. Raw, shared/worker-release-auto.ts normalizes. */
  congeDelayHours?: unknown;
  /** « T'attend » (#1135): the open waits, apart from the workspace status; and whether turn ends are judged (absent ⇒ OFF). */
  humanWaits?: unknown[];
  waitJudgeEnabled?: boolean;
  /** #1137: the judging model; absent = the default. */
  waitJudgeModel?: unknown;
}

const DEFAULT: StoreShape = { repos: [], workspaces: [], accounts: [] };

class Store {
  // Resolved lazily on first use, not in the constructor. The userData path
  // must be read AFTER the entry point has relocated it via ORCHESTRA_HOME and
  // installed the platform seam (initPlatform) — but the bundler runs this
  // module's top-level code (including the `export const store = new Store()`
  // singleton) before the entry's own top-level statements, so a constructor
  // read would capture the pre-override path (or an uninitialized seam).
  // Deferring to the first `file` access (always inside an async method that
  // runs well after boot) sidesteps the ordering entirely.
  private _file: string | null = null;
  private get file(): string {
    if (this._file === null) {
      this._file = path.join(platform.getUserDataDir(), 'orchestra', 'store.json');
    }
    return this._file;
  }
  private data: StoreShape = DEFAULT;
  // True ONLY after `load()` parsed an existing store.json off disk. An absent or
  // corrupt file leaves it false, so `this.data` (empty DEFAULT) is NOT trusted as
  // "the full set of live workspaces" — a destructive consumer (the #187 orphan
  // backfill) that treats absence-from-store as proof-of-deletion must refuse to
  // run in that state, or it closes the asks/gates of workspaces that are alive.
  private _loadedFromDisk = false;
  get loadedFromDisk(): boolean {
    return this._loadedFromDisk;
  }
  // #457: an app ATTACHED to the daemon never loads the store (the daemon owns store.json); a save from its empty DEFAULT would wipe the fleet on disk.
  private _readOnly: string | null = null;
  setReadOnly(reason: string | null): void {
    this._readOnly = reason;
  }
  private assertWritable(): void {
    if (this._readOnly) throw new Error(`the store is read-only: ${this._readOnly}`);
  }
  // Chain of pending saves — each save waits for the previous to finish before
  // writing. Prevents concurrent writeFile calls from interleaving and
  // truncating each other, which was corrupting store.json.
  private writeChain: Promise<void> = Promise.resolve();
  async load() {
    const dir = path.dirname(this.file);
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
    if (!existsSync(this.file)) {
      this.adoptMainBrowserProfile();
      await this.save();
      return;
    }
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      delete parsed?.selfTuneRuns; // the Insights page was removed: its run history leaves the file at the next save
      this.data = { ...DEFAULT, ...parsed };
      this._loadedFromDisk = true;
      slog.info(
        `loaded ${this.data.workspaces?.length ?? 0} workspace(s), ${this.data.repos?.length ?? 0} repo(s) from ${this.file}`,
      );
    } catch (e) {
      // This resets EVERY workspace, repo and account to defaults — from the
      // user's perspective the app "lost everything". It must never happen
      // quietly. Preserve the unreadable file so the data is recoverable and so
      // the corruption itself can be examined rather than overwritten by the
      // first save that follows.
      slog.error(`store.json unreadable — falling back to EMPTY defaults (user data not loaded)`, e);
      try {
        const salvage = `${this.file}.corrupt-${Date.now()}`;
        await rename(this.file, salvage);
        slog.error(`preserved the unreadable store at ${salvage}`);
      } catch (e2) {
        slog.error('could not preserve the unreadable store; it will be overwritten', e2);
      }
      this.data = DEFAULT;
    }
    // v0.5.265 stored an apiKey account's `auth.baseUrl` in store.json; a private
    // proxy hostname is sensitive, so lift any such value into the keystore and
    // drop it from config. Runs before anything reads accounts, and is a no-op
    // once done (the sanitizer never writes the field back).
    await this.migrateAuthBaseUrls();
    // `running` across a restart can only be stale state from a prior PTY
    // that no longer exists — reset to idle. The unread "agent finished" signal
    // from the previous session is still intentionally preserved so it survives
    // until the user actually views the workspace (markSeen) — it now rides on
    // `autoUnread` rather than on a `waiting` status, so a restored row shows
    // the bell instead of claiming an agent is blocked on an answer that no
    // live process is waiting for.
    // Previously-running agents are NOT relaunched at startup: the SDK session
    // starts (resuming `sdkSessionId`) when the user first opens the workspace.
    let mutated = this.adoptMainBrowserProfile();
    // #434/#440: a workspace OWNS a run when it already has a child (or a dangling parent link) — recorded as `ownsRun`, the field
    // `coordinates()` reads. A record written by an older build carries the retired `canOrchestrate` flag: it becomes `ownsRun` and the key is dropped.
    const parentsOfSomeone = new Set(this.data.workspaces.map((w) => w.parentId).filter((p): p is string => !!p));
    const knownIds = new Set(this.data.workspaces.map((w) => w.id));
    for (const ws of this.data.workspaces) {
      const legacy = ws as { canOrchestrate?: unknown }; // run-position: non-run — the ONE read of the retired flag (migration only)
      const hadFlag = 'canOrchestrate' in legacy; // run-position: non-run — load-time migration of the retired flag
      // a DANGLING parent link (the parent left the store) is top-level: it owns its mission (#433), recorded so `coordinates` agrees with `isTopLevel`
      if (!ws.ownsRun && (legacy.canOrchestrate === true || parentsOfSomeone.has(ws.id) || (!!ws.parentId && !knownIds.has(ws.parentId)))) { // run-position: non-run — load-time migration of the retired flag
        ws.ownsRun = true; // run-position: non-run — the migration write
        mutated = true;
      }
      // ADR 0020: `kind: 'orchestrator'` became a scratch session that delegates.
      if (migrateDelegatingKind(ws)) mutated = true;
      if (hadFlag) {
        delete legacy.canOrchestrate; // run-position: non-run — the retired flag is dropped from the record
        mutated = true;
      }
      // Migrate the obsolete 'stalled' status from older orchestra versions
      // (the PTY-quiescence watchdog has been removed) — treat as idle.
      if (ws.status === 'running' || (ws.status as string) === 'stalled') {
        ws.status = 'idle';
        mutated = true;
      }
      // A boot-stall flag describes a live session of the previous app run.
      if (ws.bootStallSince != null) {
        ws.bootStallSince = null;
        mutated = true;
      }
      // A restored `waiting` was written by a build where `waiting` meant BOTH
      // "blocked on you" and "finished, unseen". The process behind it is gone,
      // so the question it may have been asking can never be answered — resolve
      // it to the claim that is still true either way: there is output here the
      // user has not seen. That is `idle` + the auto-unread bell, which also
      // keeps the row's attention signal (inbox entry, hibernation protection)
      // exactly as the old yellow dot did. Same hazard Orca names
      // `restoredUnconfirmed`: a nonterminal state hydrated from disk with no
      // live hook since must never be trusted as current.
      if (ws.status === 'waiting') {
        ws.status = 'idle';
        ws.autoUnread = true;
        mutated = true;
      }
    }
    if (mutated) await this.save();
  }

  async save() {
    this.assertWritable();
    // Serialize every save through a single promise chain, and write atomically
    // (tmp + rename) so a mid-write crash or overlapping write can't leave a
    // truncated / interleaved store.json on disk.
    const next = this.writeChain.then(async () => {
      const started = Date.now();
      const payload = JSON.stringify(this.data, null, 2);
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, this.file);
      const ms = Date.now() - started;
      // The store is rewritten WHOLE on every save and the 8s stats poll queues
      // one per workspace onto this single chain, so a slow save is a real
      // source of UI latency (the status dot queues behind it). Surface the
      // outliers; the payload size explains them.
      if (ms >= 250) {
        slog.debug(`slow save: ${ms}ms for ${Math.round(payload.length / 1024)}KiB`);
      }
    });
    // Never let one failure poison subsequent saves — but a failed save means
    // the change the user just made is NOT on disk and will vanish on restart,
    // which is invisible at runtime because everything reads the in-memory copy.
    this.writeChain = next.catch((e) => {
      slog.error('store save FAILED — in-memory state is not persisted', e);
    });
    return next;
  }

  get repos() {
    return this.data.repos;
  }

  get workspaces() {
    return this.data.workspaces;
  }

  async addRepo(r: RepoEntry) {
    if (!this.data.repos.find((x) => x.path === r.path)) {
      this.data.repos.push(r);
      await this.save();
    }
    return r;
  }

  async removeRepo(absPath: string) {
    const before = this.data.repos.length;
    this.data.repos = this.data.repos.filter((r) => r.path !== absPath);
    if (this.data.repos.length !== before) await this.save();
  }

  async updateRepo(absPath: string, patch: Partial<RepoEntry>) {
    const i = this.data.repos.findIndex((r) => r.path === absPath);
    if (i < 0) return;
    this.data.repos[i] = { ...this.data.repos[i], ...patch };
    await this.save();
  }

  // Ids removed this run. A stale get→await→upsert must not re-insert them (#205); a tombstone (not
  // update-if-exists) keeps upsert's insert semantics for spawn/create, whose ids are fresh UUIDs.
  private removedIds = new Set<string>();

  async upsertWorkspace(w: Workspace) {
    this.assertWritable();
    const i = this.data.workspaces.findIndex((x) => x.id === w.id);
    if (i >= 0) this.data.workspaces[i] = w;
    else if (this.removedIds.has(w.id)) {
      slog.warn(`dropped upsert of removed workspace ${w.id} (stale read-modify-write)`);
      return;
    } else this.data.workspaces.push(w);
    await this.save();
  }

  async removeWorkspace(id: string) {
    this.removedIds.add(id);
    this.data.workspaces = this.data.workspaces.filter((w) => w.id !== id);
    await this.save();
  }

  /** Remove many workspaces in one filter + one atomic save. Bulk delete uses
   *  this so tearing down N workspaces costs a single store.json rewrite rather
   *  than N serialized rewrites. */
  async removeWorkspaces(ids: string[]) {
    const drop = new Set(ids);
    for (const id of drop) this.removedIds.add(id);
    this.data.workspaces = this.data.workspaces.filter((w) => !drop.has(w.id));
    await this.save();
  }

  /** Reorder workspaces to match `orderedIds`. Any workspace whose id is not
   *  in the list keeps its relative order and trails the listed ones. */
  async reorderWorkspaces(orderedIds: string[]) {
    const rank = new Map(orderedIds.map((id, i) => [id, i] as const));
    this.data.workspaces.sort(
      (a, b) =>
        (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );
    await this.save();
  }

  /** Reorder registered repos to match `orderedPaths`. Unknown paths keep
   *  their relative order and trail the listed ones. */
  async reorderRepos(orderedPaths: string[]) {
    const rank = new Map(orderedPaths.map((p, i) => [p, i] as const));
    this.data.repos.sort(
      (a, b) =>
        (rank.get(a.path) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(b.path) ?? Number.MAX_SAFE_INTEGER),
    );
    await this.save();
  }

  getWorkspace(id: string): Workspace | undefined {
    return this.data.workspaces.find((w) => w.id === id);
  }

  /** Hand out the next free port in [PORT_RANGE_START, PORT_RANGE_END). Counts
   * a port as taken iff a non-archived workspace holds it — archived ones can
   * recycle their ports since their dev servers are gone. */
  allocatePort(): number {
    const used = new Set<number>();
    for (const w of this.data.workspaces) {
      if (w.archived) continue;
      if (typeof w.port === 'number') used.add(w.port);
    }
    for (let p = PORT_RANGE_START; p < PORT_RANGE_END; p++) {
      if (!used.has(p)) return p;
    }
    throw new Error('No free Orchestra port available');
  }

  async setRepoScripts(absPath: string, scripts: RepoScripts) {
    const repo = this.data.repos.find((r) => r.path === absPath);
    if (!repo) throw new Error(`repo not found: ${absPath}`);
    // Drop empty fields so we don't persist junk like {setup: ''}.
    const cleaned: RepoScripts = {};
    if (scripts.setup && scripts.setup.trim()) cleaned.setup = scripts.setup;
    if (scripts.archive && scripts.archive.trim()) cleaned.archive = scripts.archive;
    if (Object.keys(cleaned).length === 0) {
      delete repo.scripts;
    } else {
      repo.scripts = cleaned;
    }
    await this.save();
    return repo;
  }

  getRepoScripts(absPath: string): RepoScripts {
    const repo = this.data.repos.find((r) => r.path === absPath);
    return repo?.scripts ?? {};
  }

  /** One-shot: move `auth.baseUrl` values written by v0.5.265 into the keystore,
   *  then strip them from store.json so the hostname lives in exactly one place.
   *  Best-effort — a keystore failure leaves the config untouched so the value
   *  is never lost between the two. */
  private async migrateAuthBaseUrls(): Promise<void> {
    const accounts = this.data.accounts ?? [];
    const legacy: Array<{ id: string; baseUrl: string }> = [];
    for (const acc of accounts) {
      const baseUrl = legacyStoreBaseUrl(acc);
      if (baseUrl && acc.id) legacy.push({ id: acc.id, baseUrl });
    }
    if (legacy.length === 0) return;
    try {
      const moved = await migrateBaseUrlsIntoKeystore(legacy);
      // Strip the field from EVERY legacy account, including one whose value was
      // already in the keystore — leaving a copy behind defeats the migration.
      for (const acc of accounts) {
        if (legacyStoreBaseUrl(acc)) delete (acc.auth as unknown as Record<string, unknown>).baseUrl;
      }
      await this.save();
      slog.info(`migrated ${moved.length} account base URL(s) out of store.json into the keystore`);
    } catch (e) {
      slog.error('could not migrate account base URLs into the keystore — left in store.json', e);
    }
  }

  get accounts(): Account[] {
    return this.data.accounts ?? [];
  }

  /** Replace the whole accounts list. Drops entries missing an id or label,
   *  trims fields, and keeps `id`/`label`/`configDir`/`inherit`/`env`. `configDir`
   *  is a path (optionally with `~`/`${VAR}`) — never a secret; the credentials
   *  live in that dir's `.credentials.json`, which Orchestra never persists here.
   *  `inherit` / `env` / `auth` are normalized via {@link sanitizeAccountInherit}
   *  / {@link sanitizeAccountEnv} / {@link sanitizeAccountAuth} and omitted when
   *  empty (`env` values are `${VAR}` templates, expanded only at spawn — never
   *  a secret either; an apiKey account's KEY lives in secrets.json, not here). */
  async setAccounts(accounts: Account[]): Promise<Account[]> {
    const cleaned: Account[] = [];
    // At most one account may be the scratch-session default — keep the first.
    let scratchDefaultSeen = false;
    for (const a of accounts) {
      const id = (a?.id ?? '').trim();
      const label = (a?.label ?? '').trim();
      if (!id || !label) continue;
      const inherit = sanitizeAccountInherit(a?.inherit);
      const env = sanitizeAccountEnv(a?.env);
      const auth = sanitizeAccountAuth(a?.auth);
      const envFile = sanitizeAccountEnvFile(a?.envFile);
      const artifact = sanitizeAccountArtifact(a?.artifact);
      const scratchDefault = a?.scratchDefault === true && !scratchDefaultSeen;
      if (scratchDefault) scratchDefaultSeen = true;
      cleaned.push({
        id,
        label,
        configDir: typeof a.configDir === 'string' ? a.configDir.trim() : '',
        ...(scratchDefault ? { scratchDefault: true } : {}),
        ...(inherit ? { inherit } : {}),
        ...(env ? { env } : {}),
        ...(envFile ? { envFile } : {}),
        ...(auth ? { auth } : {}),
        ...(artifact === false ? { artifact } : {}),
      });
    }
    this.data.accounts = cleaned;
    // Clear any repo's accountId that now points at a removed account, so a
    // dangling reference can't linger in store.json.
    const liveIds = new Set(cleaned.map((a) => a.id));
    for (const repo of this.data.repos) {
      if (repo.accountId && !liveIds.has(repo.accountId)) delete repo.accountId;
    }
    await this.save();
    return cleaned;
  }

  getHumanWaits(): HumanWait[] {
    return (this.data.humanWaits ?? []).filter(isHumanWait);
  }

  /** In memory at once; the promise is the disk write. */
  setHumanWaits(next: HumanWait[]): Promise<void> {
    this.data.humanWaits = next;
    return this.save();
  }

  getWaitJudgeEnabled(): boolean {
    return this.data.waitJudgeEnabled === true;
  }

  async setWaitJudgeEnabled(next: boolean): Promise<void> {
    this.data.waitJudgeEnabled = next === true;
    await this.save();
  }

  get tickets(): PinnedTicket[] {
    return this.data.tickets ?? [];
  }

  /** The LIVE fleet-bus switches (#118). Raw — {@link normalizeSwitches} in
   *  shared/bus-switches.ts is what turns this into a complete, validated set;
   *  the store deliberately does not know the mechanism list, so adding a
   *  mechanism never needs a store migration. */
  getBusSwitches(): Partial<Record<string, boolean>> {
    return this.data.busSwitches ?? {};
  }

  /** Persist the live switches. Touches NO run row — a flip is picked up by the
   *  next run's freeze, never by a run already in flight (#118 T118.2). */
  async setBusSwitches(next: Partial<Record<string, boolean>>): Promise<void> {
    this.data.busSwitches = next;
    await this.save();
  }

  /** The default models new workspaces are pinned to, normalized. */
  getModelDefaults(): ModelDefaults {
    return normalizeModelDefaults(this.data.modelDefaults);
  }

  async setModelDefaults(next: ModelDefaults): Promise<void> {
    this.data.modelDefaults = next;
    await this.save();
  }

  /** #1137: the judging model, raw; callers read it through shared/wait-judge-model.ts. */
  getWaitJudgeModel(): unknown {
    return this.data.waitJudgeModel;
  }

  async setWaitJudgeModel(next: string): Promise<void> {
    this.data.waitJudgeModel = next;
    await this.save();
  }

  /** The memory guard settings, normalized (always valid). */
  getMemoryGuardSettings(): MemoryGuardSettings {
    return normalizeMemoryGuardSettings(this.data.memoryGuard);
  }

  async setMemoryGuardSettings(next: MemoryGuardSettings): Promise<void> {
    this.data.memoryGuard = next;
    await this.save();
  }

  /** The Bloc HTML switch, raw (absent ⇒ undefined); callers normalize through shared/bloc-html-setting.ts. */
  /** #352: days after the archive before the automatic delete; absent = the default. */
  getCleanupDelayDays(): number | undefined {
    return this.data.cleanupDelayDays;
  }

  async setCleanupDelayDays(next: number): Promise<void> {
    this.data.cleanupDelayDays = next;
    await this.save();
  }

  getBlocHtmlEnabled(): boolean | undefined {
    return this.data.blocHtmlEnabled;
  }

  async setBlocHtmlEnabled(next: boolean): Promise<void> {
    this.data.blocHtmlEnabled = next;
    await this.save();
  }

  /** The Vague endormie delays, raw (absent ⇒ undefined); callers normalize through shared/wave-human.ts. */
  getWaveDelays(): StoreShape['vagueDelays'] {
    return this.data.vagueDelays;
  }

  async setVagueDelays(next: { asleepMin: number; humanMin: number }): Promise<void> {
    this.data.vagueDelays = next;
    await this.save();
  }

  getWorkerReleaseDelayHours(): unknown {
    return this.data.congeDelayHours;
  }

  async setCongeDelayHours(next: number): Promise<void> {
    this.data.congeDelayHours = next;
    await this.save();
  }

  /** Accès mobile settings, normalized (absent / malformed ⇒ OFF). */
  getAccesMobileSettings(): AccesMobileSettings {
    return normalizeAccesMobileSettings(this.data.accesMobile);
  }

  async setAccesMobileSettings(next: AccesMobileSettings): Promise<void> {
    this.data.accesMobile = next;
    await this.save();
  }

  /** Bot slack settings, normalized (absent / malformed ⇒ OFF). */
  getSlackBotSettings(): SlackBotSettings {
    return normalizeSlackBotSettings(this.data.slackBot);
  }

  async setSlackBotSettings(next: SlackBotSettings): Promise<void> {
    this.data.slackBot = next;
    await this.save();
  }

  /** #1160: the host's start makes sure the profil principal is on record. True when it changed something. */
  private adoptMainBrowserProfile(): boolean {
    const a = adoptMainProfile(this.getBrowserProfiles(), { mintId: () => `bp-${randomBytes(6).toString('hex')}`, now: () => Date.now() });
    if (a.changed) this.data = { ...this.data, browserProfiles: a.profiles };
    return a.changed;
  }

  /** The profils navigateur on record, normalized (a malformed entry never reaches a partition name). */
  getBrowserProfiles(): BrowserProfile[] {
    return normalizeBrowserProfiles(this.data.browserProfiles);
  }

  async setBrowserProfiles(next: BrowserProfile[]): Promise<void> {
    this.assertWritable();
    this.data.browserProfiles = next;
    await this.save();
  }

  /** The default efforts new workspaces are pinned to, normalized. */
  getEffortDefaults(): EffortDefaults {
    return normalizeEffortDefaults(this.data.effortDefaults);
  }

  async setEffortDefaults(next: EffortDefaults): Promise<void> {
    this.data.effortDefaults = next;
    await this.save();
  }

  /** Upsert one pinned ticket, keyed by canonical identifier — pinning the same
   *  issue twice updates it in place rather than duplicating the row. Ordering
   *  is stable: an existing ticket keeps its position (so a refresh never
   *  reshuffles the sidebar), a new one appends. */
  async upsertTicket(ticket: PinnedTicket): Promise<PinnedTicket> {
    const tickets = this.data.tickets ?? [];
    const i = tickets.findIndex((t) => t.identifier === ticket.identifier);
    if (i >= 0) tickets[i] = ticket;
    else tickets.push(ticket);
    this.data.tickets = tickets;
    await this.save();
    return ticket;
  }

  /** Replace every pinned ticket in one atomic save — the batched refresh uses
   *  this so updating N tickets costs one store.json rewrite, not N. */
  async setTickets(tickets: PinnedTicket[]): Promise<void> {
    this.data.tickets = tickets;
    await this.save();
  }

  /** Un-pin by identifier. Returns the removed ticket, or undefined if no such
   *  ticket was pinned (so the caller can report "not pinned" rather than a
   *  misleading success). */
  async removeTicket(identifier: string): Promise<PinnedTicket | undefined> {
    const tickets = this.data.tickets ?? [];
    const i = tickets.findIndex((t) => t.identifier === identifier);
    if (i < 0) return undefined;
    const [removed] = tickets.splice(i, 1);
    this.data.tickets = tickets;
    await this.save();
    return removed;
  }

  getTicket(identifier: string): PinnedTicket | undefined {
    return (this.data.tickets ?? []).find((t) => t.identifier === identifier);
  }

  /** Clear any ticket's `workspaceId` that points at a workspace that no longer
   *  exists. Without this a ticket whose workspace was deleted stays
   *  "graduated" forever: hidden from the Tickets section, yet still pinned —
   *  invisible state the user cannot see or act on. Returns true if anything
   *  changed (so the caller knows whether to broadcast). */
  async reconcileTicketWorkspaces(): Promise<boolean> {
    const tickets = this.data.tickets ?? [];
    const live = new Set(this.data.workspaces.map((w) => w.id));
    let mutated = false;
    for (const t of tickets) {
      if (t.workspaceId && !live.has(t.workspaceId)) {
        delete t.workspaceId;
        mutated = true;
      }
    }
    if (mutated) {
      this.data.tickets = tickets;
      await this.save();
    }
    return mutated;
  }

  /** Assign (or clear, with `null`/'') the account a repo's workspaces log in
   *  as. Unknown account ids are rejected so we never store a dangling ref. */
  async setRepoAccount(absPath: string, accountId: string | null): Promise<RepoEntry> {
    const repo = this.data.repos.find((r) => r.path === absPath);
    if (!repo) throw new Error(`repo not found: ${absPath}`);
    const id = (accountId ?? '').trim();
    if (!id) {
      delete repo.accountId;
    } else {
      if (!(this.data.accounts ?? []).some((a) => a.id === id)) {
        throw new Error(`unknown account: ${id}`);
      }
      repo.accountId = id;
    }
    await this.save();
    return repo;
  }
}

export const store = new Store();
