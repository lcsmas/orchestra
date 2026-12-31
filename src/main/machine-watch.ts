// ADR 0021 — the end notice of a loop that runs on another machine: that machine has no parent to tell, so the Local host looks (about every
// minute, over ssh, app closed or not) and, once a linked loop has ended, files ONE `status` mail to its parent on the local bus.
// A machine that is off says nothing: its loops are looked at again when it answers. Pure node: the host gives the ports.
import { execFile } from 'node:child_process';
import { hostCliWord, type Machine, type MachineChild } from '../shared/machines.ts';
import { SSH_OPTS } from './machine-tunnel.ts';

export const MACHINE_WATCH_EVERY_MS = 60_000;
/** The two machines' clocks are not the same one. */
const SKEW_MS = 5 * 60_000;
const PAUSED_EXIT = 4;

export interface FarWorkspace {
  id: string;
  branch?: string;
  noAgent?: boolean;
  archived?: boolean;
}
/** What `workspace output <id> --json` says of a no-agent workspace (the fields read here). */
export interface FarPane {
  running: boolean;
  startedAt?: string | null;
  board?: { end: { at: string; exit: number | null; merged: number | null; parked: number | null; reason: string } | null } | null;
}

export type Look =
  | { do: 'nothing'; patch?: Partial<MachineChild> }
  | { do: 'mark'; patch: Partial<MachineChild> }
  | { do: 'tell'; how: string; counts: string | null; patch: Partial<MachineChild> };

/** What one look at a linked workspace calls for. `entry` undefined = it is gone from that machine. */
export function decide(link: MachineChild, entry: FarWorkspace | undefined, pane: FarPane | null, now: number): Look {
  const since = link.at ?? 0;
  const tell = (how: string, news: boolean, counts: string | null = null): Look => (news ? { do: 'tell', how, counts, patch: { told: now } } : { do: 'mark', patch: { told: now } });
  if (!entry || entry.archived) {
    if (link.told || !link.seenRunning) return { do: 'nothing' };
    return tell(`${entry ? 'archived' : 'deleted'} there before its end`, true);
  }
  if (entry.noAgent !== true || !pane) return { do: 'nothing' }; // an agent has no end to tell
  if (pane.running) return { do: 'nothing', patch: { seenRunning: true, told: undefined, quiet: 0 } }; // (re)started: a new end to tell
  if (link.told) return { do: 'nothing' };
  if (pane.board) {
    const end = pane.board.end;
    // no `end` yet = its loop died: that machine's host ends the run within minutes. A pause is no end.
    if (!end || end.exit === PAUSED_EXIT) return { do: 'nothing' };
    const how = end.exit === 0 ? 'every ticket merged' : `${end.exit === 3 ? 'ended with at least one parked ticket' : `ended${end.exit === null ? '' : ` (exit ${end.exit})`}`}${end.reason ? `: ${end.reason.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`;
    const counts = end.merged === null && end.parked === null ? null : `Merged ${end.merged ?? 0} · parked ${end.parked ?? 0}.`;
    return tell(how, !!link.seenRunning || Date.parse(end.at) >= since - SKEW_MS, counts);
  }
  // a plain command: seen ended twice, so a host restart is not read as an end
  const quiet = (link.quiet ?? 0) + 1;
  if (quiet < 2) return { do: 'nothing', patch: { quiet } };
  return tell('its command ended', !!link.seenRunning || Date.parse(pane.startedAt ?? '') >= since - SKEW_MS);
}

export const noticeBody = (link: MachineChild, look: { how: string; counts: string | null }): string =>
  [`Boucle ${link.branch || link.childId} on ${link.machine} ended: ${look.how}.`, look.counts, `Detail: orchestra --machine ${link.machine} fanout audit ${link.childId}`].filter(Boolean).join('\n');

/** One ssh per machine: its workspaces, then the state of each linked one. Null when it does not answer. */
export function lookAt(machine: Machine, ids: readonly string[], ssh: string = process.env.ORCHESTRA_SSH || 'ssh'): Promise<{ list: FarWorkspace[]; panes: Map<string, FarPane | null> } | null> {
  const cli = hostCliWord(machine.home);
  const safe = ids.filter((id) => /^[A-Za-z0-9_-]{1,100}$/.test(id));
  const command = `${machine.home ? `export ORCHESTRA_HOME='${machine.home}'; ` : ''}export ORCHESTRA_NO_AUTOSTART=1; ${cli} workspace list --json || exit 1; for id in ${safe.join(' ') || "''"}; do ${cli} workspace output "$id" --json || echo null; done`;
  return new Promise((resolve) => {
    execFile(ssh, [...SSH_OPTS, '-o', 'ServerAliveInterval=15', '--', machine.ssh, command], { timeout: 60_000, maxBuffer: 64 << 20 }, (err, stdout) => {
      const lines = String(stdout).split('\n');
      const parse = <T>(s: string | undefined): T | null => {
        try {
          return JSON.parse(s ?? '') as T;
        } catch {
          return null;
        }
      };
      const list = parse<FarWorkspace[]>(lines[0]);
      if (err || !Array.isArray(list)) return resolve(null);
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

/** One pass over every linked workspace whose parent is live. Never throws. */
export async function watchPass(deps: WatchDeps): Promise<void> {
  const links = deps.links().filter((l) => deps.parentLive(l.parentId));
  await Promise.all(
    deps.machines().map(async (m) => {
      const mine = links.filter((l) => l.machine === m.name);
      if (!mine.length) return;
      const seen = await (deps.look ?? lookAt)(m, mine.map((l) => l.childId));
      if (!seen) return; // off or unreachable: tell nothing, look again later
      for (const link of mine) {
        try {
          const look = decide(link, seen.list.find((w) => w.id === link.childId), seen.panes.get(link.childId) ?? null, (deps.now ?? Date.now)());
          // a mail that cannot be sent leaves the link unmarked: the next pass tries again
          if (look.do === 'tell') deps.post({ to: link.parentId, sender: link.childId, body: noticeBody(link, look) });
          if (look.patch) deps.patch(link, look.patch);
          if (look.do === 'tell') deps.log?.(`machine ${m.name}: end of ${link.branch ?? link.childId} told to ${link.parentId}`);
        } catch (e) {
          deps.log?.(`machine ${m.name}: end notice of ${link.childId} failed (${e instanceof Error ? e.message : String(e)})`);
        }
      }
    }),
  );
}
