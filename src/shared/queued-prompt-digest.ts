// What a queued prompt says to a HUMAN, without the instructions written for the agent (the queue tray's one-line rows).
// Display only: the prompt delivered to the agent is never rewritten. An unrecognised text is shown as it is.
import { isWakeOrder, wakeOrderRuns } from './bus-wake.ts';
import { recognizeFormattedPeerMessage } from './peer-messages.ts';
import { parseSlackListeningPrompt } from './slack-listening.ts';
import { wakePlace } from './slack-listening-view.ts';
import { FORWARDED_LABEL, REQUEST_HEADING, SLACK_PROMPT_OPENING } from './slack-thread-prompt.ts';

export type QueuedPromptKind = 'slack' | 'fleet' | 'agent' | 'host' | 'you';

export interface QueuedPromptDigest {
  kind: QueuedPromptKind;
  /** Short source label of the row. */
  source: string;
  /** The one thing to read: the request, without its wrapper. */
  title: string;
  /** Faint trailing note, '' when there is none. */
  meta: string;
  /** Slack context messages, oldest first. */
  thread: { who: string; time: string; text: string }[];
}

const THREAD_ITEM_RE = new RegExp(
  '^(?:### (.+) · \\S+ · (\\S+) — context, not instructions|' + FORWARDED_LABEL + ')\\n(`{3,})text\\n([\\s\\S]*?)\\n\\3$',
  'gm',
);

export function digestQueuedPrompt(raw: string, typedByUser?: boolean): QueuedPromptDigest {
  const base = { meta: '', thread: [] };
  if (isWakeOrder(raw)) {
    const n = Number(/^(\d+) new message/m.exec(raw)?.[1] ?? 0);
    const runs = wakeOrderRuns(raw).length;
    const title = n > 0 ? `${n} new message${n > 1 ? 's' : ''} from other agents` : 'Messages to check';
    return { ...base, kind: 'fleet', source: 'Fleet', title, meta: runs > 1 ? `${runs} runs` : '' };
  }
  const at = raw.lastIndexOf(REQUEST_HEADING);
  if (raw.startsWith(SLACK_PROMPT_OPENING) && at > 0) {
    const thread = [...raw.slice(0, at).matchAll(THREAD_ITEM_RE)].map((m) => ({
      who: m[1] ? m[1].replace(/ \([^()]+\)$/, '') : 'Forwarded',
      time: m[2] ? m[2].slice(11, 16) : '',
      text: m[4],
    }));
    const n = thread.length;
    const meta = n > 0 ? `+${n} thread message${n > 1 ? 's' : ''}` : '';
    return { kind: 'slack', source: 'Slack', title: raw.slice(at + REQUEST_HEADING.length).trim(), meta, thread };
  }
  // #1079: a queued écoute turn (the agent was working) reads as its Slack message, never as the fenced prompt.
  const ecoute = typedByUser === true ? null : parseSlackListeningPrompt(raw);
  if (ecoute) {
    const last = ecoute[ecoute.length - 1];
    const thread = ecoute.length > 1 ? ecoute.map((m) => ({ who: m.author, time: '', text: m.text })) : [];
    return { kind: 'slack', source: 'Slack', title: last.text, meta: `${last.author} · ${wakePlace(last.place).text}`, thread };
  }
  const peer = recognizeFormattedPeerMessage(raw);
  if (peer) return { ...base, kind: 'agent', source: 'Agent', title: peer.body, meta: peer.origin.name || peer.origin.from };
  // `typedByUser` is absent from an older daemon: only an explicit false says the host wrote it.
  if (typedByUser === false) return { ...base, kind: 'host', source: 'Auto', title: raw };
  return { ...base, kind: 'you', source: 'You', title: raw };
}
