// #747 case 2 — the host's reading of "did a turn of this session start / when did it end" must not depend on the spool alone. The spool (hook lines applied by `applyAgentEvent`) feeds `lastTurnStartAt` and the idle clock;
// the SDK session itself KNOWS when it hands a turn to the CLI and when the result lands (agent-sdk.ts `promptStream` / `releaseTurnGate`). The loop reads the later of the two, so a 6 s wake turn whose spool lines are late is still a turn.
// Pure (node --test); the wiring is src/main/fanout-acceptance-wiring.ts.

/** What the live SDK session stamped (epoch ms); null = no live session / no turn since it started. `readAt`: the last time a running turn read a
 *  message sent during it (#1216): such a message opens no turn, so its reading is the only sign the session took it. */
export interface SdkTurnClock { startedAt: number | null; endedAt: number | null; readAt?: number | null }

const fin = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n);

/** Epoch ms a turn last took something in: the later of the spool's turn start (`Workspace.lastTurnStartAt`, persisted across a restart), the SDK session's, and the last in-flight read. null = none known. */
export function mergedTurnStart(spoolMs: number | null | undefined, sdk: SdkTurnClock | null): number | null {
  const all = [spoolMs, sdk?.startedAt, sdk?.readAt].filter(fin);
  return all.length ? Math.max(...all) : null;
}

/** When the session went idle, for `idleReading`: the later of the idle clock (last spooled event) and the SDK's last turn END — a turn that ended after the last spooled event leaves the session idle SINCE ITS END, not since an older event. */
export function idleSinceOf(idleClockMs: number, sdk: SdkTurnClock | null): number {
  return fin(sdk?.endedAt) ? Math.max(idleClockMs, sdk.endedAt) : idleClockMs;
}
