// #818 — the agent's questions (AskUserQuestion) of a fil lié, answerable from its Slack thread. A parked question of a
// fil lié workspace is posted ONCE in the thread; the owner's reply resolves it through `sdkAnswerAskUserQuestion` (the
// Accès mobile path: the first answer wins, a second is refused). WHO may answer is the owner check of `decideSlackEvent`
// (c1) reached through the `ownerAllows` port; which workspace a thread is bound to is `resolveLinkedThread` (c2) through
// `linkedThreadKeyOf`. Electron-free: every effect is a port, so the fake-Slack tests drive the real bridge.
import { askWaitId, questionLine } from '../shared/human-waits-projection.ts';
import { ASK_USER_QUESTION } from '../shared/ask-user-question.ts';
import { parseAskUserQuestion, type AskQuestion } from '../shared/ask-user-question.ts';
import { formatSlackAnswerHint, formatSlackPermission, formatSlackQuestion, parseSlackAnswer, parseSlackPermission, SLACK_ALREADY_ANSWERED_NOTE, type SlackAnswerWhere } from '../shared/slack-question.ts';
import type { AgentEvent } from '../shared/types.ts';
import type { PendingSend } from './wait-send.ts';

/** An owner's thread message offered to a pending question (`/slack/answer`, after the route's owner gate; main re-checks `user` in `ownerAllows`). */
export interface SlackAnswerOp {
  key: string;
  /** The Slack user id of the author. */
  user: string;
  text: string;
  ts: string;
}

export type SlackAnswerOutcome =
  /** The reply resolved the question. */
  | 'answered'
  /** Addressed to the question but unreadable: a hint was posted, the question stays pending. */
  | 'unclear'
  /** Option-shaped reply to a question already settled (Orchestra first, or a duplicate): ignored, never a demande. */
  | 'already-answered'
  | 'not-owner'
  /** No question pending in that fil lié: the host treats the message as an ordinary demande. */
  | 'no-pending'
  /** The question died with its turn: the host treats the message as an ordinary demande. */
  | 'stale';

/** `handled` = the message is consumed (the host must NOT also send it into the workspace as a demande). */
export interface SlackAnswerResult {
  ok: true;
  handled: boolean;
  outcome: SlackAnswerOutcome;
}

export interface SlackQuestionPorts {
  /** `linkedThreadKey` of the fil lié whose workspace is `wsId` — undefined for any other workspace (an agent it spawned never posts, c3). */
  linkedThreadKeyOf(wsId: string): string | undefined;
  /** #1081: a LISTENING workspace with no fil lié asks in a new thread of the owner's direct messages; undefined = it does not (Orchestra only). */
  openOwnerThread?(wsId: string, requestId: string, body: string): Promise<OwnerThread> | undefined;
  /** #1139: the send rule (not seen, delay, quiet hours) over the owner threads — `changed` after one is held. Absent ⇒ post at once. */
  hold?: {
    /** This workspace asks in the owner's direct messages (no fil lié, an open écoute). */
    asksOwner(wsId: string): boolean;
    /** The request already has its thread (raised again after a restart): it is linked at once, nothing is posted. */
    hasThread(wsId: string, requestId: string): boolean;
    /** The request is still parked in its session (a turn interrupted takes its question with it). */
    stillParked(wsId: string, requestId: string): boolean;
    changed(): void;
    /** When its « T'attend » row opened (persisted: a restarted daemon keeps the age). */
    openedAt?(wsId: string, requestId: string): number | undefined;
    /** A post given up on: the same request may be held and sent again. */
    gaveUp(requestId: string): void;
    now(): number;
  };
  /** #1081: the question of an owner thread was answered in Orchestra: say so on the question itself. */
  markAnswered?(thread: OwnerThread): void;
  /** Post `text` in the fil lié's thread. */
  postInThread(key: string, text: string): Promise<unknown>;
  /** The owner check — true ONLY when `decideSlackEvent` classifies this event as the owner's (c1). */
  ownerAllows(op: SlackAnswerOp): boolean;
  /** `sdkAnswerAskUserQuestion`: refuses an answer applied twice or to a question that died with its turn. */
  answer(wsId: string, requestId: string, answers: Record<string, string[]>): { ok: true } | { ok: false; error: string };
  /** #458: `sdkAnswerPermission` — allow / deny a parked permission request; same first-answer-wins refusal. */
  answerPermission?(wsId: string, requestId: string, behavior: 'allow' | 'deny'): { ok: true } | { ok: false; error: string };
  now(): number;
  log?(line: string): void;
}

/** #1081: the thread the bot opened for one question: its fil lié key and the root message as posted. */
export interface OwnerThread {
  key: string;
  channel: string;
  ts: string;
  text: string;
}

/** How long after a question settled an option-shaped owner reply in the thread is still read as ITS late answer. */
export const SETTLED_GRACE_MS = 5 * 60_000;

interface PendingQuestion {
  requestId: string;
  wsId: string;
  questions: AskQuestion[];
  /** #1140: what the owner is asked, for the list of the waits sent to him. */
  line: string;
  /** #458: a tool permission (no questions): answered `oui` / `non`. */
  permission?: boolean;
  /** #1081: the owner thread opened for it (absent: posted in a fil lié). */
  thread?: OwnerThread;
  /** The answer being applied comes from Slack: the question needs no « answered in Orchestra » mark. */
  fromSlack?: boolean;
}
interface SettledQuestion {
  questions: AskQuestion[];
  at: number;
  /** #1081: a permission asked in an owner thread — its late `oui` must not reach the agent as a new message. */
  permission?: boolean;
}

/** A failed owner-thread post is tried again, on the outbox reply's backoff (bot.ts `onReply`). */
export const OWNER_POST_RETRY_MS = [2_000, 4_000, 8_000, 16_000, 32_000];

export function createSlackQuestionBridge(ports: SlackQuestionPorts) {
  /** Posted, unsettled questions per fil lié key, oldest first. */
  const pending = new Map<string, PendingQuestion[]>();
  const settled = new Map<string, SettledQuestion>();
  const seen = new Set<string>();
  /** requestId → the key it was posted under: a settle is forgotten by what was stored, not by a fresh `linkedThreadKeyOf` lookup. */
  const keyOfRequest = new Map<string, string>();
  /** #1140: the « T'attend » rows of the questions answered here — their end was not made in Orchestra. */
  const answeredIds = new Set<string>();
  /** #1081: requests whose owner thread is being opened: `settled` = answered in Orchestra before Slack answered. */
  const opening = new Map<string, { settled: boolean }>();
  const SEEN_MAX = 500;
  /** #1139: owner-thread posts not yet allowed by the send rule, by request id. */
  const held = new Map<string, PendingSend>();
  const raisedAt = new Map<string, number>();

  const drop = (key: string, requestId: string): PendingQuestion | undefined => {
    const list = pending.get(key) ?? [];
    const hit = list.find((p) => p.requestId === requestId);
    if (!hit) return undefined;
    keyOfRequest.delete(requestId);
    const rest = list.filter((p) => p !== hit);
    if (rest.length) pending.set(key, rest);
    else pending.delete(key);
    return hit;
  };

  const remember = (requestId: string): void => {
    seen.add(requestId);
    if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);
  };

  /** Post a new question where its workspace asks: its fil lié, else (#1081, listening) a new owner thread, else nowhere. */
  function ask(wsId: string, requestId: string, questions: AskQuestion[], permission: boolean, line: string, body: (where: SlackAnswerWhere) => string): void {
    const entry: PendingQuestion = { requestId, wsId, questions, line, ...(permission ? { permission: true } : {}) };
    const failed = (e: unknown): void => ports.log?.(`slack ${permission ? 'permission' : 'question'} post failed: ${e instanceof Error ? e.message : String(e)}`);
    const add = (key: string): void => {
      keyOfRequest.set(requestId, key);
      pending.set(key, [...(pending.get(key) ?? []), entry]);
    };
    const key = ports.linkedThreadKeyOf(wsId);
    if (key) {
      remember(requestId);
      add(key);
      ports.postInThread(key, body('ici')).catch(failed);
      return;
    }
    /** Post it in a new owner thread; resolves once this try settled (so held messages leave in order). */
    const post = (tries: number): Promise<void> | undefined => {
      const thread = ports.openOwnerThread?.(wsId, requestId, body('dans ce fil'));
      if (!thread) return;
      remember(requestId);
      const state = opening.get(requestId) ?? { settled: false };
      opening.set(requestId, state);
      const giveUp = (): void => {
        opening.delete(requestId);
        seen.delete(requestId); // still parked: the next Slack connection offers it again
        ports.hold?.gaveUp(requestId);
      };
      let tried: () => void = () => {};
      const first = new Promise<void>((resolve) => (tried = resolve));
      const follow = (attempt: Promise<OwnerThread>, n: number): void =>
        void attempt.then(
          (t) => {
            tried();
            opening.delete(requestId);
            entry.thread = t;
            if (!state.settled && ports.hold?.stillParked(wsId, requestId) !== false) return add(t.key);
            settled.set(t.key, { questions, at: ports.now(), permission });
            ports.markAnswered?.(t);
          },
          (e) => {
            tried();
            failed(e);
            const delay = OWNER_POST_RETRY_MS[n];
            if (delay === undefined || state.settled) return giveUp();
            setTimeout(() => {
              if (state.settled) return giveUp();
              // #1139: a new try is a new message: it waits for the send rule like the first one.
              if (ports.hold) {
                opening.delete(requestId);
                ports.hold.gaveUp(requestId);
                return holdPost(n + 1);
              }
              const again = ports.openOwnerThread?.(wsId, requestId, body('dans ce fil'));
              if (again) follow(again, n + 1);
              else giveUp();
            }, delay).unref?.();
          },
        );
      follow(thread, tries);
      return first;
    };
    /** When this request was first raised here: a re-offer keeps its age (its delay, its place in « oldest first »). */
    const openedAt = (): number => {
      const at = ports.hold!.openedAt?.(wsId, requestId) ?? raisedAt.get(requestId) ?? ports.hold!.now();
      raisedAt.set(requestId, at);
      return at;
    };
    const holdPost = (tries: number): void => {
      remember(requestId);
      held.set(requestId, {
        id: requestId,
        wsId,
        openedAt: openedAt(),
        send: () => {
          held.delete(requestId);
          const posting = post(tries);
          if (!posting) seen.delete(requestId);
          return posting;
        },
      });
      ports.hold!.changed();
    };
    const hold = ports.hold;
    if (!hold || hold.hasThread(wsId, requestId)) return void post(0);
    if (hold.asksOwner(wsId)) holdPost(0);
  }

  /** #1139: the held posts whose request is still parked. A request gone with its turn is forgotten, never sent. */
  function heldPosts(): PendingSend[] {
    for (const [requestId, item] of held) {
      if (ports.hold?.stillParked(item.wsId, requestId) === false) {
        held.delete(requestId);
        seen.delete(requestId);
      }
    }
    return [...held.values()];
  }

  /** Feed every agent event of every workspace (`tapAnswerableEvents`): posts a new question once, forgets a settled one. */
  function onAgentEvent(wsId: string, event: AgentEvent): void {
    if (event.type === 'permission-request' && event.name !== ASK_USER_QUESTION && ports.answerPermission) {
      if (seen.has(event.requestId)) return;
      ask(wsId, event.requestId, [], true, `Autoriser ${event.title ?? event.name}`, (where) => formatSlackPermission(event.title ?? event.name, where));
      return;
    }
    if (event.type === 'permission-request' && event.name === ASK_USER_QUESTION) {
      if (seen.has(event.requestId)) return;
      const parsed = parseAskUserQuestion(ASK_USER_QUESTION, event.input);
      if (!parsed) return;
      ask(wsId, event.requestId, parsed.questions, false, questionLine(event.input), (where) => formatSlackQuestion(parsed.questions, where));
      return;
    }
    if (event.type === 'answerable-resolved' && event.kind === 'permission') {
      raisedAt.delete(event.requestId);
      if (held.delete(event.requestId)) return ports.hold?.changed(); // answered before it was due: nothing is ever posted
      const state = opening.get(event.requestId);
      if (state) state.settled = true;
      const key = keyOfRequest.get(event.requestId);
      if (!key) return;
      settle(key, event.requestId);
    }
  }

  function settle(key: string, requestId: string): void {
    const gone = drop(key, requestId);
    if (!gone) return;
    settled.set(key, { questions: gone.questions, at: ports.now(), permission: !!(gone.permission && gone.thread) });
    if (gone.thread && !gone.fromSlack) ports.markAnswered?.(gone.thread);
  }

  /** #1139: an owner thread whose request ended with no `answerable-resolved` (turn interrupted, « rien à faire ») says so too. */
  function sweep(): void {
    for (const [key, list] of [...pending]) {
      for (const p of list) if (p.thread && !p.fromSlack && ports.hold?.stillParked(p.wsId, p.requestId) === false) settle(key, p.requestId);
    }
  }

  /** The owner's thread reply. Resolves the oldest still-parked question of the fil lié, or says why it did not. */
  function answerFromSlack(op: SlackAnswerOp): SlackAnswerResult {
    if (!ports.ownerAllows(op)) return { ok: true, handled: false, outcome: 'not-owner' };
    let sawStale = false;
    // A question that died with its turn (interrupt, restart: no `answerable-resolved`) is refused by the session: drop it and
    // try the next, so it never hides a live question parked after it.
    while (pending.get(op.key)?.length) {
      const head = pending.get(op.key)![0];
      if (head.permission) {
        const verdict = parseSlackPermission(op.text);
        if (verdict === 'empty') return { ok: true, handled: false, outcome: 'no-pending' };
        if (verdict === 'unclear') {
          ports.postInThread(op.key, formatSlackAnswerHint('réponds `oui` ou `non`')).catch(() => {});
          return { ok: true, handled: true, outcome: 'unclear' };
        }
        head.fromSlack = true; // the resolution event fires inside the call
        answeredIds.add(askWaitId({ workspaceId: head.wsId, requestId: head.requestId }));
        const done = ports.answerPermission!(head.wsId, head.requestId, verdict);
        if (done.ok) return { ok: true, handled: true, outcome: 'answered' };
        answeredIds.delete(askWaitId({ workspaceId: head.wsId, requestId: head.requestId }));
        drop(op.key, head.requestId);
        ports.log?.(`slack permission answer refused: ${done.error}`);
        sawStale = true;
        continue;
      }
      const parsed = parseSlackAnswer(head.questions, op.text);
      if (parsed.kind === 'empty') return { ok: true, handled: false, outcome: 'no-pending' };
      if (parsed.kind === 'unclear') {
        ports.postInThread(op.key, formatSlackAnswerHint(parsed.hint)).catch(() => {});
        return { ok: true, handled: true, outcome: 'unclear' };
      }
      head.fromSlack = true;
      answeredIds.add(askWaitId({ workspaceId: head.wsId, requestId: head.requestId }));
      const applied = ports.answer(head.wsId, head.requestId, parsed.answers);
      if (applied.ok) return { ok: true, handled: true, outcome: 'answered' }; // the SDK's `answerable-resolved` moves it to `settled`
      answeredIds.delete(askWaitId({ workspaceId: head.wsId, requestId: head.requestId }));
      drop(op.key, head.requestId);
      ports.log?.(`slack answer refused: ${applied.error}`);
      sawStale = true;
    }
    if (sawStale) return { ok: true, handled: false, outcome: 'stale' };
    const late = settled.get(op.key);
    if (late && ports.now() - late.at <= SETTLED_GRACE_MS) {
      const r = parseSlackAnswer(late.questions, op.text);
      const verdict = late.permission ? parseSlackPermission(op.text) : 'empty';
      if (verdict === 'allow' || verdict === 'deny' || (r.kind === 'answer' && r.fromOptions)) {
        settled.delete(op.key);
        // Never silent: a real demande that looked like an option can be sent again.
        ports.postInThread(op.key, SLACK_ALREADY_ANSWERED_NOTE).catch(() => {});
        return { ok: true, handled: true, outcome: 'already-answered' };
      }
    }
    return { ok: true, handled: false, outcome: 'no-pending' };
  }

  /** #1140: the questions posted to the owner and still parked, the oldest of each thread. One that died with its turn AHEAD of a live
   *  one is dropped, so a reply there answers the live one. */
  const sent = (parked: (wsId: string, requestId: string) => boolean): { key: string; wsId: string; requestId: string; line: string }[] =>
    [...pending].flatMap(([key, list]) => {
      const at = list.findIndex((p) => parked(p.wsId, p.requestId));
      if (at < 0) return [];
      for (const dead of list.slice(0, at)) drop(key, dead.requestId);
      const { wsId, requestId, line } = list[at];
      return [{ key, wsId, requestId, line }];
    });

  /** #1140: a newer wait is said in this thread — a reply there answers IT, never the question settled before. */
  const supersede = (key: string): void => void settled.delete(key);

  return { onAgentEvent, answerFromSlack, heldPosts, sweep, sent, supersede, answeredHere: (waitId: string) => answeredIds.has(waitId), pendingCount: (key: string) => pending.get(key)?.length ?? 0 };
}

export type SlackQuestionBridge = ReturnType<typeof createSlackQuestionBridge>;
