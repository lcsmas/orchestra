// In-flight messages (#1211/#1214): a message sent to a working agent waits until a CLI frame names its uuid.
// Pure decisions; the session side is agent-sdk.ts.

/** One message sent and not yet read. `handed` = the CLI holds it (priority `next`); else Orchestra still does. */
export interface Waiting<M = unknown> {
  /** The tray's id: stable for the message's whole wait. */
  id: string;
  /** The uuid the CLI knows it by: a message handed again gets a new one. */
  uuid: string;
  /** What the human sees and edits (the SDK message may carry a `!command` context prefix). */
  text: string;
  handed: boolean;
  /** A person typed it: it goes to the CLI during a turn. Agents' and host messages wait for the turn to end. */
  atOnce: boolean;
  msg: M;
}

/** Which of `waiting` a frame's `named` uuids read, in the frame's order (consumption order). A message Orchestra
 *  still holds cannot have been read. */
export function readBy<W extends Waiting>(waiting: readonly W[], named: readonly string[]): W[] {
  return named.flatMap((uuid) => waiting.filter((w) => w.uuid === uuid && w.handed));
}

/** The one read message that OPENED its turn (a rewind target, not a mid-turn read), or null. A batch the CLI merged
 *  into one turn is recorded under its LAST member's uuid. */
export function openerAmong<W extends Waiting>(read: readonly W[], turnHasOpener: boolean): W | null {
  return turnHasOpener || read.length === 0 ? null : read[read.length - 1];
}

/** To edit or cancel `id` among the messages the CLI holds without reordering them, take back from the LAST one down
 *  to it: whatever the CLI reads meanwhile is then always a prefix. Empty when `id` is not held by the CLI. */
export function takeBackOrder<W extends Waiting>(waiting: readonly W[], id: string): W[] {
  const handed = waiting.filter((w) => w.handed);
  const i = handed.findIndex((w) => w.id === id);
  return i < 0 ? [] : handed.slice(i).reverse();
}
