// #1138 (spec #1134) — a wait of « T'attend » as Slack sees it: may it be posted, what the message says, and which late reply is a bare
// approval. Pure and Electron-free; the effects are in src/main/slack-wait.ts.
import type { HumanWait } from './human-waits.ts';
import type { SlackBotSettings } from './slack-bot.ts';
import { MISSED_WAIT_LINE } from './wait-figures.ts';
import { escapeSlackText, mobileSlackLink, slackMrkdwnFrom } from './slack-core.ts';
import type { RepoEntry } from './types.ts';

/** How much of the end of the agent's message is shown. */
export const SLACK_WAIT_TAIL = 700;

/** How much of a gate's question is shown: its reply rules on it. */
export const SLACK_GATE_QUESTION_MAX = 3000;

/** The kinds posted by `slack-wait.ts`. A formal question and a permission are posted by the question bridge (#1081), which reads their answer. */
export const WAIT_THREAD_KINDS: ReadonlySet<HumanWait['kind']> = new Set(['words', 'stopped', 'gate']);

/** May this wait be posted? The messages are on (bot, global switch, the workspace's repo), the wait is a sure one, and no fil lié
 *  asks already. Every kind passes here (#1139); WHEN it goes is `decideWaitSend`'s. */
export function shouldPostWait(i: {
  wait: Pick<HumanWait, 'kind' | 'sure' | 'line'>;
  settings: Pick<SlackBotSettings, 'enabled' | 'slackUserId' | 'waitMessages'>;
  /** The workspace's registered repo; undefined = none (a scratch workspace): the global switch alone decides. */
  repo: Pick<RepoEntry, 'slackWaitMessages'> | undefined;
  hasLinkedThread: boolean;
}): boolean {
  return (
    i.settings.enabled &&
    !!i.settings.slackUserId &&
    i.settings.waitMessages === true &&
    i.repo?.slackWaitMessages !== false &&
    i.wait.sure &&
    // « Il m'attendait » (#1137): opened by the human, no model was sure of anything.
    i.wait.line !== MISSED_WAIT_LINE &&
    !i.hasLinkedThread
  );
}

/** The last lines of the agent's message: at most {@link SLACK_WAIT_TAIL} characters, cut at a line or word boundary. */
export function slackWaitTail(message: string): string {
  const text = message.trim();
  if (text.length <= SLACK_WAIT_TAIL) return text;
  let tail = text.slice(-SLACK_WAIT_TAIL);
  const cut = tail.search(/\n/) >= 0 && tail.search(/\n/) < 200 ? tail.search(/\n/) : tail.search(/\s/);
  if (cut >= 0 && cut < 200) tail = tail.slice(cut + 1);
  // A tail that starts inside a code block would read its closing fence as an opening one.
  if ((tail.match(/^ {0,3}```/gm) ?? []).length % 2) tail = `\`\`\`\n${tail}`;
  return `…\n${tail.replace(/^[\uDC00-\uDFFF]/, '')}`;
}

/** The body of the message, after the workspace name (`formatSlackOwnerThread`): what is expected, the end of the agent's message, the
 *  link to Orchestra (when there is an https base to link to) and « Réponds dans ce fil ». */
export function formatSlackWait(i: { line: string; question?: string; lastMessage: string | undefined; workspaceId: string; mobileBase: string; changed?: boolean }): string {
  const asked = i.question?.trim();
  const line = asked ? 'Décision demandée' : escapeSlackText(i.line.replace(/\s+/g, ' ').trim());
  const whole = !asked ? [] : [escapeSlackText(asked.slice(0, SLACK_GATE_QUESTION_MAX)) + (asked.length > SLACK_GATE_QUESTION_MAX ? '…\n_Question coupée : la suite est dans Orchestra._' : '')];
  const tail = slackWaitTail(i.lastMessage ?? '');
  const link = mobileSlackLink(i.mobileBase, i.workspaceId);
  return [`:hourglass_flowing_sand: ${i.changed ? 'La demande a changé : ' : ''}*${line}*`, ...whole, ...(tail ? [slackMrkdwnFrom(tail)] : []), `_Réponds dans ce fil._${link ? ` · ${link}` : ''}`].join('\n\n');
}

const APPROVAL_CORE = new Set(['ok', 'okay', 'okey', 'oki', 'k', 'oui', 'ouais', 'yes', 'yep', 'yeah', 'go', 'send', 'envoie', 'vasy', 'allez', 'approved', 'approve', 'lgtm', 'valide', 'valid', 'parfait', 'nickel', 'daccord', 'dac', 'cestbon', 'ship', 'sure', 'fonce', 'banco', 'approuve', 'proceed', '+1', 'confirme', 'confirmed', 'entendu', 'carrement', 'autorise', 'autoriser', 'allow']); // the last three: what `parseSlackPermission` takes as yes
const APPROVAL_FILLER = new Set(['it', 'ahead', 'merci', 'thanks', 'stp', 'please', 'svp', 'alors', 'then', 'tres', 'bien', 'super', 'top', 'for', 'me', 'je', 'cest', 'pour', 'moi', 'le', 'la', 'les', 'y']);
const APPROVAL_EMOJI = /^(?:\+1|thumbsup|white_check_mark|heavy_check_mark|ok_hand|rocket)$/;
/** Says nothing either way: dropped, and no approval on its own. */
const SMILE_EMOJI = /^(?:slightly_smiling_face|smile|smiley|blush|grinning|wink|pray|tada|raised_hands|clap|muscle|fire|heart)$/;

/** A reply that only approves (« ok », « oui », « go », « send ok »…): every word of it says yes. Anything more is a message. */
export function isBareApproval(text: string): boolean {
  let t = text
    .replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, ' ')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[’']/g, '')
    .replace(/\bvas[\s-]+y\b/g, 'vasy')
    .replace(/\bcest bon\b/g, 'cestbon')
    .replace(/\bca (?:marche|roule|me va)\b/g, 'ok')
    .replace(/\bbien sur\b/g, 'oui')
    .replace(/\bdo it\b/g, 'go')
    .replace(/\bcest parti\b/g, 'ok')
    .replace(/\bfais[\s-]+le\b/g, 'go')
    .replace(/[:;]-?\)/g, ' ');
  let emoji = false;
  t = t
    .replace(/:([a-z0-9_+-]+?)(?:::skin-tone-\d)?:/g, (all, name: string) => (APPROVAL_EMOJI.test(name) ? ((emoji = true), ' ') : SMILE_EMOJI.test(name) ? ' ' : all))
    .replace(/[\u{1F44D}\u{2705}\u{1F44C}\u{1F680}\u{2714}]/gu, () => ((emoji = true), ' '))
    .replace(/[\u{1F600}\u{1F601}\u{1F604}\u{1F609}\u{1F60A}\u{1F642}\u{1F64F}\u{1F389}\u{1F64C}\u{1F44F}\u{1F4AA}\u{1F525}\u{2764}\u{1F3FB}-\u{1F3FF}\u{FE0F}]/gu, '');
  const words = t.split(/[\s.,;!…()-]+/).filter(Boolean);
  if (!words.length) return emoji;
  return words.every((w) => APPROVAL_CORE.has(w) || APPROVAL_FILLER.has(w)) && (emoji || words.some((w) => APPROVAL_CORE.has(w)));
}

/** Told in a settled thread instead of passing a bare approval on. */
export const SLACK_WAIT_SETTLED_NOTE = ':information_source: Cette attente est déjà réglée — ton accord n’est pas transmis à l’agent. Écris ce que tu approuves si tu veux le lui envoyer.';
/** Told when a bare approval was written for a request the thread no longer shows. */
export const SLACK_WAIT_CHANGED_NOTE = ':information_source: La demande de cet agent a changé depuis ce message — ton accord n’est pas transmis. Réponds à la demande à jour, ou écris ce que tu approuves.';
/** Told when the thread's workspace no longer exists. */
export const SLACK_WAIT_GONE_NOTE = ':information_source: Cet agent n’existe plus — ton message n’est transmis à personne.';
