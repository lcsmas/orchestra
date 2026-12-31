// #1046 (spec #1044) — what the window counts. Pure: the catalogue and the store come in as `WindowUsageDeps` (src/main/window-usage-host.ts binds the real ones).
import { thrownIsRefusal } from './feature-report.ts';
import { FRONTEND_ONLY_API_METHODS, HOST_API_METHODS, isHostMethod } from './host-api-split.ts';

export type UsageOutcome = 'ok' | 'refused' | 'failed';
export type UsageSurface = 'host' | 'frontend';

export interface WindowUsageDeps {
  partOf: (surface: UsageSurface, name: string) => { feature: string; part: string; kind: string } | undefined;
  emploi: (x: { feature: string; part: string; outcome: UsageOutcome; durationMs?: number; at: number }) => void;
  abandon: (x: { feature: string; part: string; at: number }) => void;
}

/** A gesture with no counted call of its own. `call` = the method that serves it AND refreshes (counted by the gesture only where the catalogue says that call does not count). */
export const WINDOW_GESTURES = {
  'resources-page': { surface: 'host', name: 'sampleResources', call: true },
  'bus-page': { surface: 'host', name: 'busSnapshot', call: true },
  'browser-panel': { surface: 'frontend', name: 'browserShow', call: true },
  'design-mode': { surface: 'frontend', name: 'browserDesignArm', call: true },
  'jump-palette': { surface: 'frontend', name: 'jumpPalette', call: false },
} as const satisfies Record<string, { surface: UsageSurface; name: string; call: boolean }>;

export type WindowGesture = keyof typeof WINDOW_GESTURES;

/** Abandons only the window can see (no call says « closed without applying »). A dictation is seen by voice.ts, a removed queued prompt by its own call. */
export const WINDOW_ABANDONS = {
  rewind: { surface: 'host', name: 'agentSdkRewind' },
} as const satisfies Record<string, { surface: UsageSurface; name: string }>;

export type WindowAbandon = keyof typeof WINDOW_ABANDONS;

export type WindowReport =
  | { kind: 'gesture'; name: WindowGesture; at: number }
  | { kind: 'abandon'; name: WindowAbandon; at: number }
  /** The NEXT call of this member belongs to a gesture already counted: its success is not a second emploi (its failure still is). */
  | { kind: 'follow-up'; name: string; at: number };

const MEMBERS: ReadonlySet<string> = new Set([...HOST_API_METHODS, ...FRONTEND_ONLY_API_METHODS]);

/** The channel the window reports its batches on (preload `reportUsage`). */
export const USAGE_REPORT_CHANNEL = 'usage:report';
export const USAGE_REPORT_MAX = 500;

/** Frontend-only members whose ipcMain channel is in no table (their own registrar owns it). channel → member. */
export const FRONTEND_CHANNEL_MEMBERS: Readonly<Record<string, string>> = {
  'dialog:pickDir': 'pickDirectory',
  'voice:available': 'voiceAvailable',
  'voice:start': 'voiceStart',
  'voice:pcm': 'voicePcm',
  'voice:stop': 'voiceStop',
  'blocNav:pending': 'blocNavigationPending',
  'blocNav:answer': 'answerBlocNavigation',
  'browserProfiles:list': 'browserProfiles',
  'browserProfiles:create': 'browserProfileCreate',
  'browserProfiles:rename': 'browserProfileRename',
  'browserProfiles:delete': 'browserProfileDelete',
  'browser:profileAttach': 'browserProfileAttach',
  'chromeSync:state': 'chromeSyncState',
  'chromeSync:setEnabled': 'chromeSyncSetEnabled',
  'chromeSync:exclude': 'chromeSyncExclude',
  'chromeSync:include': 'chromeSyncInclude',
  'window:prefs': 'windowPrefs',
  'window:setPref': 'setWindowPref',
  'window:commandReply': 'windowCommandReply',
  'machines:createScratch': 'createScratchOnMachine',
};

/** channel → member over every table the app registers from. */
export function channelMembers(...memberToChannel: Array<Readonly<Record<string, string>>>): Map<string, string> {
  const out = new Map<string, string>(Object.entries(FRONTEND_CHANNEL_MEMBERS));
  for (const table of memberToChannel) for (const [member, channel] of Object.entries(table)) out.set(channel, member);
  return out;
}

/** A queued prompt removed = the prompt queue's abandon (both queues: the usage-limit one and the composer's). */
const REMOVES_QUEUED: ReadonlySet<string> = new Set(['agentSdkQueueRemove', 'removeQueuedPrompt']);

/** Members whose `false` means « nothing was done ». (A blanket rule would refuse `setBlocHtmlEnabled(false)`.) */
const FALSE_IS_REFUSED: ReadonlySet<string> = new Set([
  'voiceStart',
  'agentSdkQueueRemove',
  'agentSdkQueueEdit',
  'agentSdkOpenTaskTranscript',
  'agentSdkStopTask',
  'agentSdkBackgroundTasks',
]);

/** A thrown call: the daemon's verdict where it sent one (a forwarded error keeps its message only), else #1045's `thrownIsRefusal`. */
export function outcomeOfThrow(e: unknown): UsageOutcome {
  const failed = (e as { failed?: unknown } | null)?.failed;
  return (typeof failed === 'boolean' ? failed : !thrownIsRefusal(e)) ? 'failed' : 'refused';
}

/** The outcome a RESOLVED window call reports. */
export function outcomeOfResult(member: string, result: unknown): UsageOutcome {
  if (result === false) return FALSE_IS_REFUSED.has(member) ? 'refused' : 'ok';
  if (member === 'relanceVague') return result === 'sent' || result === 'pending' ? 'ok' : result === 'failed' ? 'failed' : 'refused';
  if (member === 'answerBlocNavigation') return result === 'stale' ? 'refused' : 'ok';
  if (!result || typeof result !== 'object') return 'ok';
  const r = result as { ok?: unknown; error?: unknown; outcome?: unknown; explain?: unknown; result?: unknown; kind?: unknown };
  if (r.ok === false) return (r as { failed?: unknown }).failed === true ? 'failed' : 'refused';
  if (member === 'pausePause' || member === 'pauseResume') return r.outcome === 'bus-unavailable' ? 'failed' : r.explain ? 'refused' : 'ok';
  if (member === 'pauseRelease') {
    const raw = r.result as { error?: unknown } | null | undefined;
    return !raw || raw.error ? 'refused' : 'ok';
  }
  if (member === 'runClaudeCodeUpdate') return r.kind === 'failed' ? 'failed' : 'ok';
  return typeof r.error === 'string' && r.error && r.ok !== true ? 'failed' : 'ok';
}

export interface WindowUsage {
  /** Run one window call, count it if its part is an act. The call's result / throw are passed through untouched. */
  call: <T>(member: string, run: () => T | Promise<T>, args?: readonly unknown[]) => Promise<T>;
  /** One batch from the window: its gestures and abandons. Unknown names are ignored (nothing the renderer sends is ever stored as text). */
  report: (batch: unknown) => void;
  abandoned: (surface: UsageSurface, name: string, at?: number) => void;
}

export function createWindowUsage(deps: WindowUsageDeps, now: () => number = Date.now): WindowUsage {
  // Counting never slows or breaks a feature.
  const quietly = (f: () => void): void => {
    try {
      f();
    } catch {
      /* the store records its own gaps */
    }
  };
  const abandoned: WindowUsage['abandoned'] = (surface, name, at = now()) =>
    quietly(() => {
      const p = deps.partOf(surface, name);
      if (p) deps.abandon({ feature: p.feature, part: p.part, at });
    });
  const followUps = new Map<string, number>();
  // A queued prompt already counted as removed: a second click on it removes nothing, and the call does not say so.
  const removed = new Set<string>();
  const count = (member: string, args: readonly unknown[], outcome: UsageOutcome, at: number, followUp: boolean): void => {
    const surface: UsageSurface = isHostMethod(member) ? 'host' : 'frontend';
    quietly(() => {
      if (followUp && outcome === 'ok') return;
      const p = deps.partOf(surface, member);
      if (p?.kind === 'act') deps.emploi({ feature: p.feature, part: p.part, outcome, durationMs: now() - at, at });
    });
    if (outcome === 'ok' && REMOVES_QUEUED.has(member)) {
      const key = `${member} ${String(args[0])} ${String(args[1])}`;
      if (!removed.has(key)) abandoned(surface, member, at);
      removed.add(key);
    }
  };
  return {
    async call(member, run, args = []) {
      const at = now();
      const pending = followUps.get(member) ?? 0;
      if (pending) followUps.set(member, pending - 1);
      let result;
      try {
        result = await run();
      } catch (e) {
        count(member, args, outcomeOfThrow(e), at, pending > 0);
        throw e;
      }
      count(member, args, outcomeOfResult(member, result), at, pending > 0);
      // Interrupt / clear throw away the queued prompts with no removal call: one abandon per prompt.
      const dropped = (result as { droppedPrompts?: unknown } | null | undefined)?.droppedPrompts;
      if (typeof dropped === 'number') for (let i = 0; i < Math.min(dropped, USAGE_REPORT_MAX); i++) abandoned('host', 'agentSdkQueueRemove', at);
      return result;
    },
    report(batch) {
      if (!Array.isArray(batch)) return;
      for (const item of batch.slice(0, USAGE_REPORT_MAX) as Array<Partial<WindowReport> | null>) {
        if (!item || typeof item.name !== 'string') continue;
        const at = typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : now();
        if (item.kind === 'follow-up') {
          if (MEMBERS.has(item.name)) followUps.set(item.name, (followUps.get(item.name) ?? 0) + 1);
        } else if (item.kind === 'abandon' && Object.hasOwn(WINDOW_ABANDONS, item.name)) {
          const a = WINDOW_ABANDONS[item.name as WindowAbandon];
          abandoned(a.surface, a.name, at);
        } else if (item.kind === 'gesture' && Object.hasOwn(WINDOW_GESTURES, item.name)) {
          const g = WINDOW_GESTURES[item.name as WindowGesture];
          quietly(() => {
            const p = deps.partOf(g.surface, g.name);
            // Where the catalogue counts the call itself, the gesture would be the second count.
            if (p && p.kind !== 'plumbing' && !(g.call && p.kind === 'act')) deps.emploi({ feature: p.feature, part: p.part, outcome: 'ok', at });
          });
        }
      }
    },
    abandoned,
  };
}

type IpcLike = { handle: (channel: string, fn: (event: any, ...args: any[]) => unknown) => void };

/** Count every window call at its ipcMain entry: wraps `ipc.handle` so EVERY later registration (table, registrars, forwarders to the daemon) is seen. App role only. */
export function instrumentIpc(ipc: IpcLike, usage: WindowUsage, members: () => ReadonlyMap<string, string>): void {
  const original = ipc.handle.bind(ipc);
  ipc.handle = (channel, fn) => {
    original(channel, (event, ...args) => {
      const member = members().get(channel);
      return member ? usage.call(member, () => fn(event, ...args), args) : fn(event, ...args);
    });
  };
  ipc.handle(USAGE_REPORT_CHANNEL, (_e, batch: unknown) => usage.report(batch));
}
