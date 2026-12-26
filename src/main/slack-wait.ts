// #1138 (spec #1134) — a sure wait of « T'attend » as ONE thread of the owner's direct messages with the bot: posted once (retried like a
// question, #1081; WHEN is the send rule of #1139), remembered in the fil lié table, its owner reply passed on to the agent, the message marked when the wait ended in
// Orchestra. #1140: once the owner answered in a thread, the workspace's next wait is said there. The waits themselves are the store's (`human-waits.ts`, #1135): nothing of them is copied here. Electron-free: every effect is
// a port.

import type { HumanWait, HumanWaitEnd } from '../shared/human-waits.ts';
import type { SentWait } from '../shared/slack-held.ts';
import type { SlackBotSettings } from '../shared/slack-bot.ts';
import { formatSlackOwnerThread } from '../shared/slack-question.ts';
import { formatSlackWait, isBareApproval, shouldPostWait, SLACK_WAIT_CHANGED_NOTE, SLACK_WAIT_GONE_NOTE, SLACK_WAIT_SETTLED_NOTE, WAIT_THREAD_KINDS } from '../shared/slack-wait.ts';
import type { RepoEntry } from '../shared/types.ts';
import { askWaitId } from '../shared/human-waits-projection.ts';
import { linkedThreadKeysOfWorkspace, recordLinkedThread, resolveLinkedThread, setLinkedThreadWait, setLinkedThreadWaitSettled, setLinkedThreadWaitShown, waitThreads, type LinkedThreadWait } from './slack-linked-thread.ts';
import { continuedWaitThread, noteWaitAnsweredInSlack, noteWaitSettledElsewhere } from './slack-held.ts';
import { OWNER_POST_RETRY_MS, type OwnerThread } from './slack-question.ts';
import type { PendingSend } from './wait-send.ts';

export interface SlackWaitPorts {
  /** `listHumanWaits`. */
  waits(): HumanWait[];
  /** The owner answered in the thread and the agent has his text: end the wait (a gate is resolved with it). */
  answered(waitId: string, text: string): unknown;
  /** #1139: the send rule right before a message leaves (asked after every await, and at each retry). */
  mayPost?(sendId: string): boolean;
  /** #1139: something is owed: the sender looks again. `again` = this send did not happen and may be tried again. */
  owed?(again?: string[]): void;
  /** #1140: this row is a question the owner answered in its Slack thread. */
  answeredInSlack(waitId: string): boolean;
  /** #1140: a wait was just said in the earlier thread `key`. */
  reused?(key: string): void;
  settings(): SlackBotSettings;
  /** Undefined = deleted. */
  workspace(id: string): { name: string; repo: RepoEntry | undefined; startedFromSlack: boolean } | undefined;
  /** The whole question of a gate's row (the row's line is cut). */
  gateQuestion?(waitId: string): string | undefined;
  /** The agent's last message (its end is shown). */
  lastMessage(workspaceId: string): Promise<string | undefined>;
  mobileBase(): string;
  /** A new root in the owner's direct messages; rejects when Slack did not take it. */
  postRoot(text: string): Promise<{ key: string; channel: string; ts: string }>;
  /** A reply in one of those threads, with its Slack ts; rejects when Slack did not take it. */
  postInThread(threadTs: string, text: string): Promise<{ ts: string }>;
  /** Add « Répondu dans Orchestra » under a posted root. */
  markAnswered(thread: OwnerThread): void;
  /** Post a note in a thread. */
  note(key: string, text: string): void;
  /** Slack can be written to now. */
  connected(): boolean;
  log?(line: string): void;
}

/** What a thread reply to a wait thread means: refused (a note was posted), or delivered — tell how the send went. */
export type SlackWaitReply = { refused: string } | { delivered(): void; failed(): void };

export interface SlackWaits {
  /** Post one wait as the root of its own thread (no-op when it may not be posted, or already was). `tried` = its first attempt is over. */
  postWaitThread(wait: HumanWait, tried?: () => void): Promise<void>;
  /** #1139: what is owed and not said yet, for the sender: each leaves when the send rule allows it. */
  pending(): PendingSend[];
  /** After any change of the waits, the switches or the connection: mark what ended in Orchestra, offer what is owed. */
  sweep(): void;
  /** An owner message (`ts`) in the thread `key`; undefined = nothing particular (not a wait thread, or an ordinary later message). */
  reply(key: string, text: string, ts: string): SlackWaitReply | undefined;
  /** #1140: the waits posted and still open, oldest first. */
  sent(): SentWait[];
  /** #1140: a wait ended; answered anywhere but in its thread, the next one opens a new thread. */
  ended(wait: HumanWait, how: HumanWaitEnd): void;
}

/** One wait and its thread: a workspace's wait that opened at that instant (a re-judged one keeps its age). */
const same = (w: HumanWait, workspaceId: string, openedAt: number): boolean => w.workspaceId === workspaceId && w.openedAt === openedAt && WAIT_THREAD_KINDS.has(w.kind);
const sendId = (w: HumanWait): string => `wait:${w.workspaceId}@${w.openedAt}`;
const updateId = (key: string, line: string): string => `update:${key}:${line}`;

export function createSlackWaits(ports: SlackWaitPorts): SlackWaits {
  const posting = new Set<string>();
  const updating = new Set<string>();
  /** Sends Slack refused until the retries ran out: offered again at the next change or connection. */
  const gaveUp = new Set<string>();

  const openWait = (workspaceId: string, openedAt: number): HumanWait | undefined => ports.waits().find((w) => same(w, workspaceId, openedAt));
  const posted = (w: HumanWait): boolean => waitThreads().some((t) => same(w, t.workspaceId, t.wait.openedAt));

  const hasLinkedThread = (workspaceId: string): boolean => !!ports.workspace(workspaceId)?.startedFromSlack || linkedThreadKeysOfWorkspace(workspaceId).length > 0;

  function eligible(wait: HumanWait, fil = hasLinkedThread(wait.workspaceId)): boolean {
    const ws = ports.workspace(wait.workspaceId);
    return !!ws && WAIT_THREAD_KINDS.has(wait.kind) && shouldPostWait({ wait, settings: ports.settings(), repo: ws.repo, hasLinkedThread: fil });
  }
  const mayPost = (id: string): boolean => ports.mayPost?.(id) ?? true;
  /** Its thread exists already: a fil lié linked since does not leave it showing an old request. */
  const eligibleForUpdate = (wait: HumanWait): boolean => eligible(wait, false);

  /** The threads whose wait is over and were not answered in Slack get « Répondu dans Orchestra ». */
  function markEnded(): void {
    if (!ports.connected()) return; // the next connection marks them
    for (const t of waitThreads()) {
      if (t.wait.settled || openWait(t.workspaceId, t.wait.openedAt)) continue;
      const [, channel, root] = t.key.split(':');
      setLinkedThreadWaitSettled(t.key, 'orchestra');
      ports.markAnswered({ key: t.key, channel, ts: t.wait.messageTs ?? root, text: t.wait.text });
    }
  }

  /** Run `post` until Slack takes it, as a question is (#1081); given up = false, the next connection offers it again. */
  async function retried(post: () => Promise<void>, tried?: () => void): Promise<boolean> {
    for (let tries = 0; ; tries++) {
      try {
        await post();
        return true;
      } catch (e) {
        ports.log?.(`slack wait post failed: ${e instanceof Error ? e.message : String(e)}`);
        const delay = OWNER_POST_RETRY_MS[tries];
        if (delay === undefined) return false;
        tried?.(); // #1139: the next wait does not queue behind the retries
        await new Promise((r) => (setTimeout(r, delay) as NodeJS.Timeout).unref?.());
      }
    }
  }

  async function body(wait: HumanWait, changed: boolean): Promise<string> {
    // A gate opens mid-turn: the last message is the previous turn's, and the owner rules on the question itself.
    const question = wait.kind === 'gate' ? (ports.gateQuestion?.(wait.id) ?? wait.line) : undefined;
    const lastMessage = question === undefined ? await ports.lastMessage(wait.workspaceId).catch(() => undefined) : undefined;
    return formatSlackWait({ line: wait.line, question, lastMessage, workspaceId: wait.workspaceId, mobileBase: ports.mobileBase(), changed });
  }

  /** #1140: the thread the owner last answered this workspace in, while it can take the next wait. */
  function continuedThread(workspaceId: string): string | undefined {
    const key = continuedWaitThread(workspaceId);
    const link = key ? resolveLinkedThread(key) : undefined;
    if (!link || link.workspaceId !== workspaceId || !(link.wait || link.question)) return undefined;
    return link.wait && openWait(workspaceId, link.wait.openedAt) ? undefined : key;
  }

  async function postWaitThread(wait: HumanWait, tried?: () => void): Promise<void> {
    const id = sendId(wait);
    if (posting.has(id) || posted(wait) || !eligible(wait)) return;
    posting.add(id);
    let held = false;
    let taken = true;
    try {
      taken = await retried(async () => {
        const said = await body(openWait(wait.workspaceId, wait.openedAt) ?? wait, false);
        // Read again after every await: settled, switched off, re-judged or looked at meanwhile.
        const now = openWait(wait.workspaceId, wait.openedAt);
        if (!now || !eligible(now)) return;
        if (!mayPost(id)) return void (held = true);
        const text = formatSlackOwnerThread(ports.workspace(now.workspaceId)?.name ?? now.workspaceId, said);
        const kept = { id: now.id, openedAt: now.openedAt, text, line: now.line };
        // The ONE way out, a new thread or the continued one: whatever holds a post back (#1139) belongs above.
        const key = continuedThread(now.workspaceId);
        if (key) {
          // `changedTs`: an « ok » written before this message approved the earlier request.
          const { ts } = await ports.postInThread(key.split(':')[2], text);
          setLinkedThreadWait(key, { ...kept, messageTs: ts, changedTs: ts });
          ports.reused?.(key);
        } else {
          const root = await ports.postRoot(text);
          recordLinkedThread(root.key, now.workspaceId, { wait: kept });
        }
        markEnded(); // it may have ended while Slack was answering
      }, tried);
    } finally {
      posting.delete(id);
    }
    if (!taken) gaveUp.add(id);
    ports.owed?.(held ? [id] : undefined); // it may have been judged again meanwhile
  }

  /** The open wait a thread no longer says: judged again with another line. */
  function changed(key: string): { wait: HumanWait; shown: LinkedThreadWait } | undefined {
    const link = resolveLinkedThread(key);
    if (!link?.wait || link.wait.settled) return undefined;
    const wait = openWait(link.workspaceId, link.wait.openedAt);
    return wait && wait.line !== link.wait.line ? { wait, shown: link.wait } : undefined;
  }

  /** Say the new request in the SAME thread: an approval must answer what the thread shows. `rule` = the send rule holds it. */
  async function updateThread(key: string, rule: boolean, tried?: () => void): Promise<void> {
    if (updating.has(key)) return;
    const [, , threadTs] = key.split(':');
    updating.add(key);
    let held: string | undefined;
    let failed: string | undefined;
    try {
      const taken = await retried(async () => {
        for (let c = changed(key); c && eligibleForUpdate(c.wait); c = changed(key)) {
          const said = await body(c.wait, true);
          if (rule && !mayPost(updateId(key, c.wait.line))) return void (held = updateId(key, c.wait.line));
          const { ts } = await ports.postInThread(threadTs, said);
          setLinkedThreadWaitShown(key, c.wait.line, ts);
        }
      }, tried);
      const c = taken ? undefined : changed(key);
      if (c) failed = updateId(key, c.wait.line);
    } finally {
      updating.delete(key);
    }
    if (failed) gaveUp.add(failed);
    if (held) ports.owed?.([held]);
  }

  /** The owner is writing in the thread: what it asks now is said at once. */
  function updateNow(key: string): void {
    if (ports.connected()) void updateThread(key, false).catch((e) => ports.log?.(`slack wait: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** A send as the sender sees it: resolves once the first attempt is over. */
  const firstTry = (run: (tried: () => void) => Promise<void>): Promise<void> =>
    new Promise((resolve) => {
      void run(resolve)
        .catch((e) => ports.log?.(`slack wait: ${e instanceof Error ? e.message : String(e)}`))
        .finally(resolve);
    });

  function pending(): PendingSend[] {
    const out: PendingSend[] = [];
    const canSend = (): boolean => ports.connected();
    for (const w of ports.waits()) {
      if (posted(w) || !eligible(w)) continue;
      out.push({ id: sendId(w), wsId: w.workspaceId, openedAt: w.openedAt, canSend, send: () => firstTry((tried) => postWaitThread(w, tried)) });
    }
    for (const t of waitThreads()) {
      const c = changed(t.key);
      if (c && eligibleForUpdate(c.wait)) out.push({ id: updateId(t.key, c.wait.line), wsId: t.workspaceId, openedAt: c.wait.openedAt, canSend, send: () => firstTry((tried) => updateThread(t.key, true, tried)) });
    }
    return out;
  }

  /** The human wrote to the workspace in its wait thread `key`: `threads` are answered there, their waits end once the text is delivered. */
  function answeredHere(key: string, workspaceId: string, threads: { key: string; wait: HumanWait; before: LinkedThreadWait['settled'] }[], text: string): SlackWaitReply | undefined {
    if (!threads.length) return undefined;
    // Marked BEFORE the send: the send itself ends the wait, and that end must not read as « answered in Orchestra ».
    for (const t of threads) setLinkedThreadWaitSettled(t.key, 'slack');
    return {
      delivered: () => {
        threads.forEach((t) => void ports.answered(t.wait.id, text));
        noteWaitAnsweredInSlack(workspaceId, key); // #1140: after the ends above, which read as made elsewhere when no thread held the wait
      },
      failed: () => threads.forEach((t) => setLinkedThreadWaitSettled(t.key, t.before)),
    };
  }

  return {
    postWaitThread,
    pending,
    sweep() {
      markEnded();
      const again = [...gaveUp];
      gaveUp.clear();
      ports.owed?.(again);
    },
    reply(key, text, ts) {
      const link = resolveLinkedThread(key);
      // A settled question or permission thread: nothing parked takes this « ok », and it must not reach the agent as a new message.
      if (link?.question && !link.wait && isBareApproval(text) && !ports.waits().some((w) => w.id === askWaitId({ workspaceId: link.workspaceId, requestId: link.question! }))) {
        ports.note(key, SLACK_WAIT_SETTLED_NOTE);
        return { refused: 'the wait is already settled' };
      }
      if (!link?.wait) return undefined;
      const ws = ports.workspace(link.workspaceId);
      // A deleted workspace is never replaced for a wait thread: the answer would reach another agent.
      if (!ws) {
        ports.note(key, SLACK_WAIT_GONE_NOTE);
        return { refused: 'the workspace of this wait is gone' };
      }
      const wait = openWait(link.workspaceId, link.wait.openedAt);
      const before = link.wait.settled;
      if (before || !wait) {
        // Words of their own reach the agent, and answer whatever it waits for now.
        if (!isBareApproval(text)) {
          return answeredHere(key, link.workspaceId, waitThreads().flatMap((t) => {
            const open = t.workspaceId === link.workspaceId && !t.wait.settled ? openWait(t.workspaceId, t.wait.openedAt) : undefined;
            // A gate is ruled on in its own thread only: other words must not resolve it.
            return open && open.kind !== 'gate' ? [{ key: t.key, wait: open, before: t.wait.settled }] : [];
          }), text);
        }
        ports.note(key, SLACK_WAIT_SETTLED_NOTE);
        return { refused: 'the wait is already settled' };
      }
      // Judged again since: an approval written for the old request approves nothing.
      const stale = wait.line !== link.wait.line || Number(ts) < Number(link.wait.changedTs ?? 0);
      if (stale && isBareApproval(text)) {
        ports.note(key, SLACK_WAIT_CHANGED_NOTE);
        updateNow(key);
        return { refused: 'the request of this wait changed' };
      }
      return answeredHere(key, link.workspaceId, [{ key, wait, before }], text);
    },
    sent() {
      return waitThreads()
        .flatMap((t) => {
          // By id, whatever the kind: every wait that has a thread was sent.
          const open = t.wait.settled ? undefined : ports.waits().find((w) => w.id === t.wait.id && w.workspaceId === t.workspaceId);
          if (!open) return [];
          return [{ key: t.key, workspaceId: t.workspaceId, waitId: open.id, name: ports.workspace(t.workspaceId)?.name ?? t.workspaceId, line: t.wait.line, openedAt: open.openedAt }];
        })
        .sort((a, b) => a.openedAt - b.openedAt)
        .map(({ openedAt: _, ...w }) => w);
    },
    ended(wait, how) {
      // Every kind: a formal question, a permission or a gate answered in Orchestra is an answer there too. A stop ends on its own.
      if (how !== 'answered' && how !== 'dismissed') return;
      // Answered from Slack: a wait thread is marked BEFORE the send, a question remembers it.
      if (ports.answeredInSlack(wait.id)) return;
      if (waitThreads().some((t) => same(wait, t.workspaceId, t.wait.openedAt) && t.wait.settled === 'slack')) return;
      noteWaitSettledElsewhere(wait.workspaceId);
    },
  };
}
