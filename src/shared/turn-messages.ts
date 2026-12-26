// #1212 — one running turn can answer SEVERAL messages (spec #1211): the pure bookkeeping of that set. Wiring: src/main/agent-sdk.ts (`Session.gateTurnMessages`).

/** One message handed to the CLI for the running turn, keyed by the uuid the CLI knows it under. */
export interface TurnMessage {
  /** Typed by the human: any such message makes the turn a human turn for the Pause. */
  byHuman: boolean;
  /** The text handed over. */
  input: string;
  /** Uuids whose text was folded into this one before the hand-over (tray merge): they end with it. */
  absorbed: string[];
  /** Handed over and not yet read: its delivery receipt is still open. The message that opens a turn is never awaiting. */
  awaiting: boolean;
}
export type TurnMessages = Map<string, TurnMessage>;

export const turnIsHuman = (messages: TurnMessages): boolean => [...messages.values()].some((m) => m.byHuman);

export const awaitingCount = (messages: TurnMessages): number => [...messages.values()].filter((m) => m.awaiting).length;

/** Every uuid the turn answers for, the absorbed ones included. */
export const turnUuids = (messages: TurnMessages): string[] => [...messages].flatMap(([uuid, m]) => [uuid, ...m.absorbed]);

/** The text of what the turn has read so far — what a retry re-sends and what a `turn-end` closes. */
export const readInput = (messages: TurnMessages): string =>
  [...messages.values()].filter((m) => !m.awaiting).map((m) => m.input).join('\n\n');

/** At a result of OUR turn: which messages it settles (the ones it names) and which the CLI still holds — those open its next
 *  turn by themselves. A result naming none of them (a CLI that names no turn) settles the whole set. */
export function splitAtResult(messages: TurnMessages, named: readonly string[]): { settled: TurnMessages; unread: TurnMessages } {
  const names = new Set(named);
  const all = !named.some((uuid) => messages.has(uuid));
  const settled: TurnMessages = new Map();
  const unread: TurnMessages = new Map();
  for (const [uuid, m] of messages) (all || names.has(uuid) ? settled : unread).set(uuid, m);
  return { settled, unread };
}
