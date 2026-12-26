// #1047: acts made from the phone and Slack, counted at their entry (never in the shared handlers: the window and the CLI count their own).
// Each counts for the feature it uses AND for Accès mobile / Bot Slack, source human. `home` absent = nothing is counted.

import { partOf } from '../shared/feature-catalogue.ts';
import { thrownIsRefusal, type UseOutcome } from '../shared/feature-report.ts';
import { recordAbandon, recordUse } from './feature-store.ts';

export type RemoteSurface = 'phone' | 'slack';
export type FeatureHome = (() => string) | undefined;

const UMBRELLA: Record<RemoteSurface, string> = { phone: 'mobile-access', slack: 'slack-bot' };
/** A preview nobody applied or cancelled (the page was killed) is an abandon after this long. */
export const PREVIEW_ABANDON_MS = 30 * 60_000;

/** A reply that says no: refused, unless it carries `failed` (`brokeFlag`: something broke). */
function replyOutcome(result: unknown): UseOutcome {
  const r = result as { ok?: unknown; failed?: unknown } | null | undefined;
  return r?.ok !== false ? 'ok' : r.failed === true ? 'failed' : 'refused';
}
const thrownOutcome = (e: unknown): UseOutcome => (thrownIsRefusal(e) ? 'refused' : 'failed');

export function recordRemoteUse(home: FeatureHome, surface: RemoteSurface, op: string, outcome: UseOutcome, durationMs?: number): void {
  if (!home) return;
  try {
    const part = partOf(surface, op);
    if (!part || part.kind !== 'act') return;
    for (const feature of new Set([part.feature, UMBRELLA[surface]])) {
      recordUse(home(), { feature, part: part.part, source: 'human', outcome, ...(durationMs === undefined ? {} : { durationMs }) });
    }
  } catch {
    /* counting never changes the act */
  }
}

/** A repeated request answered with the SAME object (the phone launch's request-id repeat) is one act. */
const counted = new WeakSet<object>();

export async function countRemote<T>(home: FeatureHome, surface: RemoteSurface, op: string, run: () => T | Promise<T>): Promise<T> {
  const started = Date.now();
  let result: T;
  try {
    result = await run();
  } catch (e) {
    recordRemoteUse(home, surface, op, thrownOutcome(e), Date.now() - started);
    throw e;
  }
  if (result && typeof result === 'object') {
    if (counted.has(result)) return result;
    counted.add(result);
  }
  recordRemoteUse(home, surface, op, replyOutcome(result), Date.now() - started);
  return result;
}

/** The phone's previewed-but-not-applied Rewinds, one per workspace (the page shows one confirmation at a time). */
export function createRewindAbandons(home: FeatureHome, timeoutMs = PREVIEW_ABANDON_MS) {
  const pending = new Map<string, { rewindId: string; timer: NodeJS.Timeout }>();
  function take(wsId: string): string | undefined {
    const p = pending.get(wsId);
    if (!p) return undefined;
    clearTimeout(p.timer);
    pending.delete(wsId);
    return p.rewindId;
  }
  function abandon(wsId: string): void {
    if (take(wsId) === undefined || !home) return;
    try {
      const part = partOf('phone', '/mobile/rewind');
      if (part) recordAbandon(home(), { feature: part.feature, part: part.part, source: 'human' });
    } catch {
      /* counting never changes the act */
    }
  }
  return {
    previewed(wsId: string, rewindId: string): void {
      if (pending.get(wsId)?.rewindId === rewindId) return;
      abandon(wsId); // another message's confirmation replaced it
      const timer = setTimeout(() => abandon(wsId), timeoutMs);
      timer.unref?.();
      pending.set(wsId, { rewindId, timer });
    },
    /** The preview itself did not succeed: it is counted as such, and is no longer pending. */
    unpreviewed(wsId: string, rewindId: string): void {
      if (pending.get(wsId)?.rewindId === rewindId) take(wsId);
    },
    applied(wsId: string, rewindId: string): void {
      if (pending.get(wsId)?.rewindId === rewindId) take(wsId);
      else abandon(wsId);
    },
    cancelled(wsId: string, rewindId: string): void {
      if (pending.get(wsId)?.rewindId === rewindId) abandon(wsId);
    },
  };
}

/** Every `/mobile/*` call of the private channel goes through here; what counts is the catalogue's `act` parts. */
export function createPhoneCounter(home: FeatureHome, abandonAfterMs?: number) {
  const rewinds = createRewindAbandons(home, abandonAfterMs);
  return async function <T>(route: string, msg: Record<string, unknown>, run: () => T | Promise<T>): Promise<T> {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const rewindId = typeof msg.rewindId === 'string' ? msg.rewindId : '';
    if (route === '/mobile/rewind-preview') {
      // A preview is no emploi; one that is refused or breaks is a refused / failed Rewind.
      rewinds.previewed(id, rewindId);
      try {
        const result = await run();
        const outcome = replyOutcome(result);
        if (outcome !== 'ok') {
          rewinds.unpreviewed(id, rewindId);
          recordRemoteUse(home, 'phone', '/mobile/rewind', outcome);
        }
        return result;
      } catch (e) {
        rewinds.unpreviewed(id, rewindId);
        recordRemoteUse(home, 'phone', '/mobile/rewind', thrownOutcome(e));
        throw e;
      }
    }
    if (route === '/mobile/refused') {
      // The phone server refused an act itself: it names the operation, nothing else.
      if (typeof msg.route === 'string') recordRemoteUse(home, 'phone', msg.route, 'refused');
      return run();
    }
    if (route === '/mobile/rewind-cancel') {
      rewinds.cancelled(id, rewindId);
      return run();
    }
    if (route === '/mobile/rewind') rewinds.applied(id, rewindId);
    return countRemote(home, 'phone', route, run);
  };
}
