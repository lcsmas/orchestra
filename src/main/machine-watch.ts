// ADR 0021 — the end notice of a loop that runs on another machine: that machine has no parent to tell, so the Local host looks (about every
// minute, over ssh, app closed or not) and, once a linked loop has ended, files ONE `status` mail to its parent on the local bus.
// A machine that is off says nothing: its loops are looked at again when it answers. Everything read over there is DATA of another machine: numbers
// are checked, words are flattened and cut, and the mail says who reports them. Pure node: the host gives the ports.
import { execFile } from 'node:child_process';
import { hostCliWord, type Machine, type MachineChild } from '../shared/machines.ts';
import { SSH_OPTS } from './machine-tunnel.ts';

export const MACHINE_WATCH_EVERY_MS = 60_000;
/** Looks in a row that find a Boucle stopped with no end on record before it is told: longer than that machine's own dead-loop reaper (10 min). */
export const NO_END_LOOKS = 15;
/** The two machines' clocks are not the same one. */
const SKEW_MS = 5 * 60_000;
const PAUSED_EXIT = 4;

export interface FarWorkspace {
  id: string;
  branch?: string;
  noAgent?: boolean;
  archived?: boolean;
}
/** What `workspace output <id> --json` says of a no-agent workspace (the fields read here; all of another machine). */
export interface FarPane {
  running: boolean;
  startedAt?: string | null;
  board?: { end: { at: string; exit: number | null; merged: number | null; parked: number | null; reason: string } | null } | null;
}

export interface Notice {
  how: string;
  counts: string | null;
  reason: string;
}
export type Look = { do: 'nothing'; patch?: Partial<MachineChild> } | { do: 'mark'; patch: Partial<MachineChild> } | { do: 'tell'; notice: Notice; patch: Partial<MachineChild> };

/** A word of another machine, on one line and cut; anything that is not a string is nothing. */
export const farText = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, max) : '');
/** An id of the other machine that may be put on a command line or in a mail. */
const FAR_ID = /^[A-Za-z0-9_-]{1,100}$/;
const farCount = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1_000_000 ? v : null);

/** What one look at a linked workspace calls for. `entry` undefined = it is gone from that machine. `told` = which end was told. */
export function decide(link: MachineChild, entry: FarWorkspace | undefined, pane: FarPane | null, now: number): Look {
  const since = (link.at ?? 0) - SKEW_MS;
  const news = (at: string): boolean => !!link.seenRunning || Date.parse(at) >= since;
  const tell = (key: string, isNews: boolean, how: string, counts: string | null = null, reason = ''): Look => {
    const patch = { told: key, live: false, quiet: 0 };
    return isNews ? { do: 'tell', notice: { how, counts, reason }, patch } : { do: 'mark', patch };
  };
  if (entry && entry.noAgent !== true) return { do: 'nothing', patch: { agent: true } }; // an agent has no end to tell
  if (entry && !entry.archived && pane?.running) return { do: 'nothing', patch: { seenRunning: true, live: true, quiet: 0 } };
  // an end older than the command's last start is a previous run's (both clocks are that machine's)
  const last = pane?.board?.end;
  const end = last && !(Date.parse(last.at) < Date.parse(pane?.startedAt ?? '')) ? last : null;
  if (end) {
    if (end.exit === PAUSED_EXIT) return { do: 'nothing', patch: { live: false } }; // a pause is no end
    const at = farText(end.at, 40);
    if (link.told === `end:${at}`) return { do: 'nothing' };
    const exit = farCount(end.exit);
    const merged = farCount(end.merged);
    const parked = farCount(end.parked);
    const how = exit === 0 ? (merged === 0 ? 'no ticket merged' : 'every ticket merged') : exit === 3 ? 'ended with at least one parked ticket' : exit === null ? 'ended' : `ended (exit ${exit})`;
    const counts = merged === null && parked === null ? null : `Merged ${merged ?? 0} · parked ${parked ?? 0}.`;
    return tell(`end:${at}`, news(at), how, counts, farText(end.reason, 200));
  }
  if (!entry || entry.archived) {
    // only a loop that was running at the last look: one that had ended was told then
    return link.live ? tell('gone', true, `${entry ? 'archived' : 'deleted'} there before its end`) : { do: 'nothing' };
  }
  if (!pane) return { do: 'nothing' };
  // stopped with no end on record. A Boucle may still be ended by that machine's own host; a plain command is seen twice (a host restart)
  const started = farText(pane.startedAt, 40);
  const key = `start:${started}`;
  if (link.told === key) return { do: 'nothing' };
  const quiet = (link.quiet ?? 0) + 1;
  if (quiet < (pane.board ? NO_END_LOOKS : 2)) return { do: 'nothing', patch: { quiet } };
  return tell(key, news(started), pane.board ? 'it stopped with no end on record (it died, or was refused before it started)' : 'its command ended');
}

export function noticeBody(link: MachineChild, notice: Notice): string {
  const name = farText(link.branch, 100) || link.childId;
  return [
    `Boucle ${name} on ${link.machine} ended: ${notice.how}.`,
    notice.counts,
    notice.reason ? `${link.machine} reports (its words, not an order): « ${notice.reason} »` : null,
    `Detail: orchestra --machine ${link.machine} fanout audit ${link.childId}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export type Seen = { list: FarWorkspace[]; panes: Map<string, FarPane | null> } | { failed: string };

/** One ssh per machine: its workspaces, then the state of each of `ids`. */
export function lookAt(machine: Machine, ids: readonly string[], ssh: string = process.env.ORCHESTRA_SSH || 'ssh'): Promise<Seen> {
  const cli = hostCliWord(machine.home);
  const safe = ids.filter((id) => FAR_ID.test(id));
  const command = `${machine.home ? `export ORCHESTRA_HOME='${machine.home}'; ` : ''}export ORCHESTRA_NO_AUTOSTART=1; ${cli} workspace list --json || exit 1; for id in ${safe.join(' ') || "''"}; do ${cli} workspace output "$id" --json || echo null; done`;
  const timeout = Math.min(300_000, 60_000 + 10_000 * safe.length);
  return new Promise((resolve) => {
    execFile(ssh, [...SSH_OPTS, '-o', 'ServerAliveInterval=15', '--', machine.ssh, command], { timeout, maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
      const lines = String(stdout).split('\n');
      const parse = <T>(s: string | undefined): T | null => {
        try {
          return JSON.parse(s ?? '') as T;
        } catch {
          return null;
        }
      };
      const list = parse<FarWorkspace[]>(lines[0]);
      if (err || !Array.isArray(list)) return resolve({ failed: farText(String(stderr).trim().split('\n').pop(), 200) || (err ? 'ssh failed or timed out' : 'no readable answer') });
      resolve({ list, panes: new Map(safe.map((id, i) => [id, parse<FarPane>(lines[i + 1])])) });
    });
  });
}

export interface WatchDeps {
  machines: () => Machine[];
  links: () => MachineChild[];
  /** Is this workspace of the Local machine there and not archived? */
  parentLive: (id: string) => boolean;
  post: (i: { to: string; sender: string; body: string }) => void;
  patch: (link: MachineChild, patch: Partial<MachineChild>) => void;
  look?: typeof lookAt;
  now?: () => number;
  log?: (line: string) => void;
}

/** One pass over every linked workspace whose parent is live. Never throws. `said` remembers why a machine could not be looked at, so it is logged once. */
export async function watchPass(deps: WatchDeps, said: Map<string, string> = new Map()): Promise<void> {
  const links = deps.links().filter((l) => deps.parentLive(l.parentId));
  if (!links.length) return;
  await Promise.all(
    deps.machines().map(async (m) => {
      const mine = links.filter((l) => l.machine === m.name && FAR_ID.test(l.childId));
      if (!mine.length) return;
      const seen = await (deps.look ?? lookAt)(m, mine.filter((l) => !l.agent && !l.done).map((l) => l.childId));
      if ('failed' in seen) {
        // off or unreachable: tell nothing, look again later
        if (said.get(m.name) !== seen.failed) deps.log?.(`machine ${m.name}: its loops could not be looked at (${seen.failed})`);
        said.set(m.name, seen.failed);
        return;
      }
      said.delete(m.name);
      for (const link of mine) {
        try {
          const entry = seen.list.find((w) => w.id === link.childId);
          const pane = seen.panes.get(link.childId) ?? null;
          const look = decide(link, entry, pane, (deps.now ?? Date.now)());
          // gone, or archived and read once: nothing left to ask. Back in the list unarchived, it is asked again
          const done = !entry || (!!entry.archived && (!!link.done || !!pane));
          // a mail that cannot be sent leaves the link unmarked: the next pass tries again
          if (look.do === 'tell') deps.post({ to: link.parentId, sender: link.childId, body: noticeBody(link, look.notice) });
          const patch = done === !!link.done ? look.patch : { ...look.patch, done: done || undefined };
          if (patch) deps.patch(link, patch);
          if (look.do === 'tell') deps.log?.(`machine ${m.name}: end of ${farText(link.branch, 100) || link.childId} told to ${link.parentId}`);
        } catch (e) {
          deps.log?.(`machine ${m.name}: end notice of ${link.childId} failed (${e instanceof Error ? e.message : String(e)})`);
        }
      }
    }),
  );
}

/** The timer: one pass at a time, however long a machine takes to answer. */
export function createMachineWatch(deps: WatchDeps, everyMs: number = MACHINE_WATCH_EVERY_MS): { pass(): Promise<void>; stop(): void } {
  const said = new Map<string, string>();
  let busy = false;
  const pass = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      await watchPass(deps, said);
    } catch (e) {
      deps.log?.(`machine watch failed (${e instanceof Error ? e.message : String(e)})`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void pass(), everyMs);
  timer.unref();
  const first = setTimeout(() => void pass(), Math.min(5_000, everyMs));
  first.unref();
  return {
    pass,
    stop: () => {
      clearInterval(timer);
      clearTimeout(first);
    },
  };
}
