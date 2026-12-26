// #328 (wave H, ledger #329; epic #319; contract FI-1 v1) — a member's memory read from ITS kernel scope, Reliquats counted. PURE half (the I/O half is
// src/main/member-memory.ts). A Reliquat (GLOSSARY.md §Memory) = a process the member launched that left its tree; the process-tree walk cannot see it, the scope can.
// Dependency-free so `node --test` covers it without cgroups. Structural inputs only: this file never imports H1's memory-scope.ts types (FI-1.3 stays one-way).

import { keeperRoomOf, type KeeperRoom } from './keeper-room.ts';

/** One scope generation as read: the kernel meter + its members. `null` = could not be read (the scope vanished mid-read) — unmeasured, never 0. */
export interface ScopeReading {
  unit: string;
  gen: string;
  /** `memory.current` of the SCOPE — the whole member's bill: keeper + CLI + tools (page cache included). Since #332 the Plafond's hard level compares the WORK leaf's `memory.current` (the tools), not this: a bar of the cap must read the leaf. */
  currentBytes: number | null;
  /** The scope's members with their role (`reliquat` = chain reaches no live keeper of this scope, FI-1.4); null = could not be listed. */
  procs: ReadonlyArray<{ pid: number; startTicks: number; rssBytes: number; role: string; comm?: string }> | null;
  /** The live keeper of this member iff it runs INSIDE this scope (H1's identity read, or found by its argv when the pid file is not there yet); null = the member's keeper is not in this scope. */
  keeperPid: number | null;
  /** #323 (FI-1 `readScopeMemory`): the scope's hard limit (`memory.max`; null = no limit applied / unreadable), its WORKING SET (`memory.current` − `inactive_file`, R5; null = unreadable) and its peak. Optional: absent = not read. */
  maxBytes?: number | null;
  /** #332: `memory.current` of the cgroup that carries the cap (the work leaf) — the bar's figure. Absent / null = the scope's `currentBytes` (a scope without leaves, or an older reader). */
  capCurrentBytes?: number | null;
  workingSetBytes?: number | null;
  peakBytes?: number | null;
  /** #323-fu (review m2): FI-1 `readScopeMemory().limitApplied` — false = `memory.max` reads `max` (no limit applied on this scope), null/absent = unknown. */
  limitApplied?: boolean | null;
  /** #343 (FI-1 `readScopeMemory`): the scope's own `memory.max` (the backstop), the keeper leaf `k`'s bill / working set / kills, and the OOM episodes the scope itself opened. Optional: absent = not read. */
  backstopBytes?: number | null;
  keeperLeaf?: { currentBytes: number | null; workingSetBytes: number | null; oomKills: number | null } | null;
  scopeEpisodes?: number | null;
  /** #343 gap 2: the cap state THE KEEPER reported for this scope (`unprotected` = its tools are not confined to the capped leaf; `not-applied` = the limit did not fully take) — present only on the scope that holds the keeper. Absent = unknown. */
  capState?: 'active' | 'unprotected' | 'not-applied' | 'no-scope' | null;
}

/** #323: a member's usage against the cap its CURRENT session runs under — read from the scope that holds its keeper, so it is the limit the kernel really holds (not what the Garde mémoire window says now). */
export interface MemberCapView {
  unit: string;
  /** `memory.max` of that scope. */
  hardBytes: number;
  /** `memory.current` of the cgroup that carries the cap — the work leaf since #332 (the scope's total for a scope without leaves): the figure the hard level compares (R1). NOT the member's whole bill. */
  billBytes: number;
  /** `memory.current − inactive_file` — the figure the soft level compares (R5); null = unreadable. */
  workingSetBytes: number | null;
  peakBytes: number | null;
  /** How many scope generations the member has (the MEM figure beside the bar adds them all; the bar is the session's scope only). Absent = 1. */
  scopes?: number;
}

/** One tracked member: the SUM over its scope generations (a restart while Reliquats keep the old scope alive leaves two). */
export interface MemberMemoryView {
  wsId: string;
  /** Scope generations found (≥ 1). */
  scopes: number;
  /** Σ kernel meter over the readable generations; null = none readable. With `unreadable > 0` it is a LOWER BOUND. */
  bytes: number | null;
  unreadable: number;
  /** Live Reliquats over the listable generations; null = none listable. With `unlisted > 0` it is a lower bound. */
  reliquats: number | null;
  /** Σ RSS of those Reliquats (null with `reliquats`) — RSS, NOT the kernel bill: a Reliquat's shared pages are counted per process here and once in `bytes`, so this can exceed the member's bill. */
  reliquatBytes: number | null;
  unlisted: number;
  /** The heaviest live Reliquats (≤ {@link MAX_LEFTOVER_PROCS}, by RSS) for the page's expanded row — pid + comm only, no argv. [] = none / not listable. */
  reliquatProcs: Array<{ pid: number; comm: string; rssBytes: number }>;
  /** Some scope of this member holds its keeper. false = the member's keeper (if any runs) is OUTSIDE every scope it has — the scopes are an older generation's leftovers, so the keeper tree and the scope bill are DISJOINT. */
  keeperInScope: boolean;
  /** Σ RSS of the keeper's process tree that is NOT in any scope of this member (a browser main that moved itself into its own systemd scope; #328 review F1): it is in nobody's kernel bill, so the row ADDS it. RSS, not bill. 0 = none / not measured. */
  outsideBytes: number;
  outsideCount: number;
  /** #323: usage vs cap of the scope holding the member's keeper; null = no limit applied there (a scope that only carries leftovers, an uncapped scope), unreadable, or the keeper is in no scope. */
  cap: MemberCapView | null;
  /** #323-fu (review m2): `'not-applied'` = the scope holding the member's keeper is READABLE and its `memory.max` reads `max` — a tracked member with NO limit (the mockup-A dim tooltip says why: no bar, never silence). null = capped (see `cap`), not tracked, no keeper scope, or the limit could not be read (unknown is never claimed as « not applied »).
   *  #343 gap 2: `'unprotected'` = the limit reads numeric but the KEEPER says the cap does not hold (its tools are not confined to the capped leaf, or the limit did not fully take): such a member never has a bar — an unprotected agent must not look protected. */
  capNote: 'not-applied' | 'unprotected' | null;
  /** #343: how close keeper + CLI (leaf `k`) are to the room under the scope's backstop; null/absent = not stateable (no backstop, no `k`, unreadable). */
  room?: KeeperRoom | null;
}

/** How many Reliquats a member's view carries for display (the IPC payload stays small; the count is exact regardless). */
export const MAX_LEFTOVER_PROCS = 8;

/** One reading of every live member. JSON-safe (IPC snapshot, /busStatus, resources.jsonl). */
export interface MemberMemoryReport {
  at: number;
  /** Members with ≥ 1 scope, heaviest first (unmeasured last), ties by id. */
  tracked: MemberMemoryView[];
  /** Live members (a keeper runs) WITHOUT a scope: their memory stays the process-tree figure and their Reliquats are NOT tracked. */
  untracked: string[];
  /** Why this host cannot scope anything at all (`scopeSupport()` reason); null = supported. */
  unsupported: string | null;
  /** Member scopes that exist on this host but belong to NO workspace we asked about (a workspace gone from the store whose detached processes live on): counted, NOT read — FI-1 cannot enumerate scopes without an id. null = not countable. */
  strayScopes: number | null;
}

const sum = (xs: number[]): number => xs.reduce((n, x) => n + x, 0);
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** Fold a member's scope generations into one view. Never 0 for what could not be read. */
export function memberViewFrom(wsId: string, readings: readonly ScopeReading[], outside: ReadonlyArray<{ rssBytes: number }> = []): MemberMemoryView {
  const meters = readings.map((r) => r.currentBytes).filter(finite);
  const listed = readings.filter((r) => r.procs !== null);
  const reliquats = listed.flatMap((r) => (r.procs ?? []).filter((p) => p.role === 'reliquat'));
  return {
    wsId,
    scopes: readings.length,
    bytes: meters.length === 0 ? null : sum(meters),
    unreadable: readings.length - meters.length,
    reliquats: listed.length === 0 ? null : reliquats.length,
    reliquatBytes: listed.length === 0 ? null : sum(reliquats.map((p) => (finite(p.rssBytes) ? p.rssBytes : 0))),
    unlisted: readings.length - listed.length,
    reliquatProcs: reliquats
      .map((p) => ({ pid: p.pid, comm: p.comm ?? '?', rssBytes: finite(p.rssBytes) ? p.rssBytes : 0 }))
      .sort((a, b) => b.rssBytes - a.rssBytes || a.pid - b.pid)
      .slice(0, MAX_LEFTOVER_PROCS),
    keeperInScope: readings.some((r) => r.keeperPid !== null && r.keeperPid !== undefined),
    outsideBytes: sum(outside.map((o) => (finite(o.rssBytes) ? o.rssBytes : 0))),
    outsideCount: outside.length,
    cap: capOf(readings),
    capNote: capNoteOf(readings),
    room: roomOf(readings),
  };
}

/** #343: the margin of the keeper leaf of the scope that HOLDS the keeper (an older generation kept alive by Reliquats is not the session's). */
function roomOf(readings: readonly ScopeReading[]): KeeperRoom | null {
  const r = keeperReading(readings);
  if (!r || !r.keeperLeaf) return null;
  return keeperRoomOf({
    backstopBytes: finite(r.backstopBytes) ? (r.backstopBytes as number) : null,
    hardBytes: finite(r.maxBytes) && (r.maxBytes as number) > 0 ? (r.maxBytes as number) : null,
    kWorkingSetBytes: finite(r.keeperLeaf.workingSetBytes) ? r.keeperLeaf.workingSetBytes : null,
    kCurrentBytes: finite(r.keeperLeaf.currentBytes) ? r.keeperLeaf.currentBytes : null,
    scopeCurrentBytes: finite(r.currentBytes) ? (r.currentBytes as number) : null,
    kOomKills: finite(r.keeperLeaf.oomKills) ? r.keeperLeaf.oomKills : null,
    scopeEpisodes: finite(r.scopeEpisodes) ? (r.scopeEpisodes as number) : null,
  });
}

/** The scope generation that HOLDS the member's keeper — the session's own; an older generation kept alive by Reliquats is never it. */
const keeperReading = (readings: readonly ScopeReading[]): ScopeReading | undefined => readings.find((x) => x.keeperPid !== null && x.keeperPid !== undefined);

/** `'not-applied'` iff the keeper's scope has a finite meter AND explicitly reads « no limit » (never for an unreadable limit, a scope without the keeper, or a numeric cap). */
function capNoteOf(readings: readonly ScopeReading[]): 'not-applied' | 'unprotected' | null {
  const r = keeperReading(readings);
  if (!r || !finite(r.currentBytes)) return null;
  if (r.limitApplied === false) return 'not-applied';
  return keeperSaysCapDoesNotHold(r) ? 'unprotected' : null;
}

/** #343 gap 2: the keeper's own verdict on its cap (`unprotected` / `not-applied`) — sysfs alone cannot see that the tools never reach the capped leaf (`w/memory.max` stays numeric). */
const keeperSaysCapDoesNotHold = (r: ScopeReading): boolean => r.capState === 'unprotected' || r.capState === 'not-applied';

/** The cap view of the scope that holds the keeper — the generation the member's live session runs in. An older generation kept alive by Reliquats has its own limit but is not the session's. */
function capOf(readings: readonly ScopeReading[]): MemberCapView | null {
  const r = keeperReading(readings);
  if (!r || !finite(r.currentBytes) || !finite(r.maxBytes) || (r.maxBytes as number) <= 0) return null;
  if (keeperSaysCapDoesNotHold(r)) return null; // #343 gap 2: a numeric limit the keeper says does not protect the tools is NOT a cap to draw a bar for
  return { unit: r.unit, hardBytes: r.maxBytes as number, billBytes: finite(r.capCurrentBytes) ? (r.capCurrentBytes as number) : r.currentBytes, workingSetBytes: finite(r.workingSetBytes) ? (r.workingSetBytes as number) : null, peakBytes: finite(r.peakBytes) ? (r.peakBytes as number) : null, scopes: readings.length };
}

export function buildMemberMemoryReport(at: number, tracked: readonly MemberMemoryView[], untracked: readonly string[], unsupported: string | null, strayScopes: number | null = null): MemberMemoryReport {
  const order = (v: MemberMemoryView): number => v.bytes ?? -1;
  return {
    at,
    tracked: [...tracked].sort((a, b) => order(b) - order(a) || a.wsId.localeCompare(b.wsId)),
    untracked: [...untracked].sort(),
    unsupported,
    strayScopes,
  };
}

export const viewFor = (r: MemberMemoryReport | null | undefined, wsId: string | null): MemberMemoryView | undefined => (r && wsId ? r.tracked.find((m) => m.wsId === wsId) : undefined);

/** Total live Reliquats over the report (lower bound when `anyUnlisted`). */
export function leftoverTotals(r: MemberMemoryReport): { count: number; bytes: number; members: number; anyUnlisted: boolean } {
  let count = 0;
  let bytes = 0;
  let members = 0;
  let anyUnlisted = false;
  for (const m of r.tracked) {
    if (m.unlisted > 0) anyUnlisted = true;
    if (m.reliquats && m.reliquats > 0) {
      count += m.reliquats;
      bytes += m.reliquatBytes ?? 0;
      members++;
    }
  }
  return { count, bytes, members, anyUnlisted };
}

/**
 * What the Resources row shows as the member's process memory (before containers). A scope-tracked member = the scope's meter (it holds the keeper's whole tree AND every Reliquat) PLUS the PTY sessions
 * (the Electron-hosted terminals are outside the scope); the `<wsId>:sdk` keeper tree is INSIDE it, so it is NOT added a second time. Untracked / meter unreadable → the plain tree sum (master's figure).
 * A partial read (one generation unreadable) is a lower bound: never below the keeper tree it replaces. When NO scope holds the keeper (`keeperInScope` false: the live keeper runs unscoped next to an older generation's leftovers)
 * the two are disjoint and ADD — never the stale scope in place of the live tree. The keeper tree's processes that ESCAPED the scope (`outsideBytes`) are added too: the bill cannot see them.
 */
export function rowProcessBytes(sessions: ReadonlyArray<{ kind: string; memBytes: number }>, view: MemberMemoryView | undefined): number {
  const all = sum(sessions.map((s) => s.memBytes));
  if (!view || view.bytes === null) return all;
  if (!view.keeperInScope) return all + view.bytes;
  const sdk = sum(sessions.filter((s) => s.kind === 'sdk').map((s) => s.memBytes));
  const outside = all - sdk;
  const covered = view.bytes + view.outsideBytes; // the scope's bill + what the keeper's tree holds OUTSIDE it (RSS)
  return outside + (view.unreadable > 0 ? Math.max(covered, sdk) : covered);
}

function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(n / 1024 ** 2)} MB`;
}

export const leftoverWord = (n: number): string => `${n} Reliquat${n === 1 ? '' : 's'}`;

const untrackedWhy = (r: MemberMemoryReport): string =>
  // never NAME a cause we did not observe: OFF-for-its-run is one of several (a human workspace, a session started before the switch, an unsupported host)
  r.unsupported ?? 'no live member has a scope (e.g. memory_cap OFF for its run, a session started before it was ON, a human workspace)';
const strayPhrase = (n: number): string => `${n} scope${n === 1 ? '' : 's'} of workspaces not in the store ${n === 1 ? 'was' : 'were'} not read`;

/**
 * The dim line under the Resources page's Agents table (D-Q3 option A): « Reliquats not tracked … » and the stray scopes. null = nothing to say (no live member, or every live member is tracked
 * and no stray scope) — a healthy page shows no line. Not a problem state: the page renders it dim, not yellow.
 */
export function leftoversNote(r: MemberMemoryReport | null | undefined): string | null {
  if (!r) return null;
  const stray = r.strayScopes ?? 0;
  const bits: string[] = [];
  if (r.tracked.length === 0) {
    if (r.untracked.length > 0 || stray > 0) bits.push(`Reliquats not tracked — ${untrackedWhy(r)}`);
  } else if (r.untracked.length > 0) bits.push(`Reliquats not tracked for ${r.untracked.length} member${r.untracked.length === 1 ? '' : 's'} (no scope)`);
  if (stray > 0) bits.push(strayPhrase(stray));
  return bits.length === 0 ? null : bits.join(' · ');
}

/** The tooltip of a row's « ⚠ N Reliquats » chip: the count, their RSS, and what a Reliquat IS. */
export function leftoverChipTitle(c: { count: number; bytes: number; partial: boolean }): string {
  return `${leftoverWord(c.count)}${c.partial ? ' (at least — a scope could not be listed)' : ''} · ${fmtBytes(c.bytes)} RSS — processes this workspace launched that outlived its session or left its process tree`;
}

/** The `reliquats:` line of `orchestra bus-status` (host-wide, like `containers:`). Always one line when the app returned a report. */
export function formatLeftoversLine(r: MemberMemoryReport, labelOf: (wsId: string) => string): string {
  const stray = r.strayScopes ?? 0;
  const strayText = strayPhrase(stray);
  if (r.tracked.length === 0) return `reliquats: Reliquats not tracked — ${untrackedWhy(r)}${stray > 0 ? ` · ${strayText}` : ''}`;
  const parts: string[] = [];
  const withR = r.tracked.filter((m) => m.reliquats !== null && m.reliquats > 0);
  const t = leftoverTotals(r);
  if (withR.length === 0) parts.push(t.anyUnlisted ? '0 live (lower bound)' : '0 live');
  else parts.push(`${t.count} live${t.anyUnlisted ? ' (lower bound)' : ''} — ${withR.map((m) => `${labelOf(m.wsId)} ×${m.reliquats} · ${fmtBytes(m.reliquatBytes ?? 0)} RSS`).join(', ')}`);
  parts.push(`${r.tracked.length} member${r.tracked.length === 1 ? '' : 's'} tracked`);
  if (r.untracked.length > 0) parts.push(`Reliquats not tracked for ${r.untracked.length} member${r.untracked.length === 1 ? '' : 's'} (no scope)`);
  const blind = r.tracked.filter((m) => m.unlisted > 0 || m.bytes === null).length;
  if (blind > 0) parts.push(`${blind} member${blind === 1 ? '' : 's'} could not be fully read — figures incomplete`);
  if (stray > 0) parts.push(strayText);
  return `reliquats: ${parts.join(' · ')}`;
}

/**
 * The `memory room:` line of `orchestra bus-status` (#343): how close keeper + CLI (leaf `k`) are to the room a full tool leaf leaves under the scope's backstop — the closest member first. Always ONE line when the app
 * returned a report: nothing tracked / no margin stateable says so (never silence). `scope kills` counts what the backstop already did (kills charged to `k` + episodes the scope opened) on the live scopes.
 */
export function formatRoomLine(r: MemberMemoryReport, labelOf: (wsId: string) => string): string {
  const withRoom = r.tracked.flatMap((m) => (m.room ? [{ m, room: m.room }] : []));
  if (r.tracked.length === 0) return 'memory room: no member has a scope — nothing to measure';
  if (withRoom.length === 0) return `memory room: ${r.tracked.length} tracked member${r.tracked.length === 1 ? '' : 's'}, no margin stateable (no scope-level backstop or no keeper-leaf reading — e.g. rig scopes, or a scope without the two-leaf layout)`;
  const closest = withRoom.reduce((a, b) => (b.room.frac > a.room.frac ? b : a));
  const events = withRoom.reduce((n, x) => n + x.room.netEvents, 0);
  const tag = closest.room.tone === 'crit' ? ' — ABOVE the room: a full tool leaf would open a scope-level OOM' : closest.room.tone === 'warn' ? ' — close' : '';
  const approx = closest.room.approx ? ' (upper bound: cache not separable)' : '';
  return `memory room: ${withRoom.length} member${withRoom.length === 1 ? '' : 's'} measured · least room: ${labelOf(closest.m.wsId)} — keeper+CLI ${fmtBytes(closest.room.kBytes)}${approx} of ${fmtBytes(closest.room.roomBytes)} room (${closest.room.pct} %)${tag} · scope backstop events: ${events}`;
}
