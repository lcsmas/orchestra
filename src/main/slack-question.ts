// #818 — the agent's questions (AskUserQuestion) of a fil lié, answerable from its Slack thread. A parked question of a
// fil lié workspace is posted ONCE in the thread; the owner's reply resolves it through `sdkAnswerAskUserQuestion` (the
// Accès mobile path: the first answer wins, a second is refused). WHO may answer is the owner check of `decideSlackEvent`
// (c1) reached through the `ownerAllows` port; which workspace a thread is bound to is `resolveFilLie` (c2) through
// `filLieKeyOf`. Electron-free: every effect is a port, so the fake-Slack tests drive the real bridge.
import { ASK_USER_QUESTION } from '../shared/ask-user-question.ts';
import { parseAskUserQuestion, type AskQuestion } from '../shared/ask-user-question.ts';
import { formatSlackAnswerHint, formatSlackPermission, formatSlackQuestion, parseSlackAnswer, parseSlackPermission, SLACK_ALREADY_ANSWERED_NOTE } from '../shared/slack-question.ts';
import type { AgentEvent } from '../shared/types.ts';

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
  /** `filLieKey` of the fil lié whose workspace is `wsId` — undefined for any other workspace (an agent it spawned never posts, c3). */
  filLieKeyOf(wsId: string): string | undefined;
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

/** How long after a question settled an option-shaped owner reply in the thread is still read as ITS late answer. */
export const SETTLED_GRACE_MS = 5 * 60_000;

interface PendingQuestion {
  requestId: string;
  wsId: string;
  questions: AskQuestion[];
  /** #458: a tool permission (no questions): answered `oui` / `non`. */
  permission?: boolean;
}
interface SettledQuestion {
  questions: AskQuestion[];
  at: number;
}

export function createSlackQuestionBridge(ports: SlackQuestionPorts) {
  /** Posted, unsettled questions per fil lié key, oldest first. */
  const pending = new Map<string, PendingQuestion[]>();
  const settled = new Map<string, SettledQuestion>();
  const seen = new Set<string>();
  /** requestId → the key it was posted under: a settle is forgotten by what was stored, not by a fresh `filLieKeyOf` lookup. */
  const keyOfRequest = new Map<string, string>();
  const SEEN_MAX = 500;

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

  /** Feed every agent event of every workspace (`tapAnswerableEvents`): posts a fil lié's new question once, forgets a settled one. */
  function onAgentEvent(wsId: string, event: AgentEvent): void {
    if (event.type === 'permission-request' && event.name !== ASK_USER_QUESTION && ports.answerPermission) {
      const key = ports.filLieKeyOf(wsId);
      if (!key || seen.has(event.requestId)) return;
      seen.add(event.requestId);
      if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);
      keyOfRequest.set(event.requestId, key);
      pending.set(key, [...(pending.get(key) ?? []), { requestId: event.requestId, wsId, questions: [], permission: true }]);
      ports.postInThread(key, formatSlackPermission(event.title ?? event.name)).catch((e) => ports.log?.(`slack permission post failed: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    if (event.type === 'permission-request' && event.name === ASK_USER_QUESTION) {
      const key = ports.filLieKeyOf(wsId);
      if (!key || seen.has(event.requestId)) return;
      const parsed = parseAskUserQuestion(ASK_USER_QUESTION, event.input);
      if (!parsed) return;
      seen.add(event.requestId);
      if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);
      keyOfRequest.set(event.requestId, key);
      pending.set(key, [...(pending.get(key) ?? []), { requestId: event.requestId, wsId, questions: parsed.questions }]);
      ports.postInThread(key, formatSlackQuestion(parsed.questions)).catch((e) => ports.log?.(`slack question post failed: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    if (event.type === 'answerable-resolved' && event.kind === 'permission') {
      const key = keyOfRequest.get(event.requestId);
      if (!key) return;
      keyOfRequest.delete(event.requestId);
      const gone = drop(key, event.requestId);
      if (gone) settled.set(key, { questions: gone.questions, at: ports.now() });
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
        const done = ports.answerPermission!(head.wsId, head.requestId, verdict);
        if (done.ok) return { ok: true, handled: true, outcome: 'answered' };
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
      const applied = ports.answer(head.wsId, head.requestId, parsed.answers);
      if (applied.ok) return { ok: true, handled: true, outcome: 'answered' }; // the SDK's `answerable-resolved` moves it to `settled`
      drop(op.key, head.requestId);
      ports.log?.(`slack answer refused: ${applied.error}`);
      sawStale = true;
    }
    if (sawStale) return { ok: true, handled: false, outcome: 'stale' };
    const late = settled.get(op.key);
    if (late && ports.now() - late.at <= SETTLED_GRACE_MS) {
      const r = parseSlackAnswer(late.questions, op.text);
      if (r.kind === 'answer' && r.fromOptions) {
        settled.delete(op.key);
        // Never silent: a real demande that looked like an option can be sent again.
        ports.postInThread(op.key, SLACK_ALREADY_ANSWERED_NOTE).catch(() => {});
        return { ok: true, handled: true, outcome: 'already-answered' };
      }
    }
    return { ok: true, handled: false, outcome: 'no-pending' };
  }

  return { onAgentEvent, answerFromSlack, pendingCount: (key: string) => pending.get(key)?.length ?? 0 };
}

export type SlackQuestionBridge = ReturnType<typeof createSlackQuestionBridge>;
