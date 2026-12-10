// #818 — an agent's question (AskUserQuestion) in a fil lié, as Slack sees it: the text posted in the thread and the
// reading of the owner's reply. Pure and Electron-free (the decision core of the Slack bot, #812). WHO may answer is
// NOT decided here: the owner check is `decideSlackEvent` (c1), the bridge in src/main/slack-question.ts calls it.
import type { AskQuestion } from './ask-user-question.ts';

/** The most a free-text « other » answer may weigh — the SDK refuses more (`sdkAnswerAskUserQuestion`). */
export const SLACK_ANSWER_MAX_CHARS = 2000;

/** The thread post for a parked question: each question numbered, each option numbered with its description. */
export function formatSlackQuestion(questions: AskQuestion[]): string {
  const several = questions.length > 1;
  const lines: string[] = [':question: *Une question de l’agent* — réponds ici ou dans Orchestra, la première réponse compte.'];
  questions.forEach((q, qi) => {
    lines.push('');
    const head = q.header ? `*${q.header}* — ` : '';
    lines.push(`${several ? `*Q${qi + 1}.* ` : ''}${head}${q.question}${q.multiSelect ? ' _(plusieurs choix possibles)_' : ''}`);
    q.options.forEach((o, oi) => lines.push(`  ${oi + 1}. *${o.label}*${o.description ? ` — ${o.description}` : ''}`));
  });
  lines.push('');
  lines.push(
    several
      ? '_Réponds une ligne par question : `Q1: 2`, `Q2: 1, 3`, ou ton propre texte après les deux points._'
      : questions[0]?.multiSelect
        ? '_Réponds par des numéros séparés par des virgules (`1, 3`), ou par ton propre texte._'
        : '_Réponds par un numéro (`2`), ou par ton propre texte._',
  );
  return lines.join('\n');
}

export type ParsedSlackAnswer =
  /** `answers` maps question text → the chosen label(s) — the shape `sdkAnswerAskUserQuestion` takes. */
  | { kind: 'answer'; answers: Record<string, string[]>; fromOptions: boolean }
  /** The reply is addressed to the question but cannot be applied (a missing question, two picks on a single choice…). */
  | { kind: 'unclear'; hint: string }
  | { kind: 'empty' };

/** Strip Slack's `<@U…>` mention tokens (an answer given by mentioning the bot) and surrounding space. */
function cleanSlackText(text: string): string {
  return text.replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** One question's answer text → labels: option numbers or labels (comma-separated), else the text verbatim as « other »
 *  (`other: true`, so a caller can tell a pick from a free-text reply). */
function readOneAnswer(q: AskQuestion, raw: string): { labels: string[]; other: boolean } | { hint: string } {
  const text = raw.trim();
  if (!text) return { hint: `pas de réponse pour « ${q.question.slice(0, 60)} »` };
  const parts = text.split(/\s*[,;]\s*/).filter(Boolean);
  const labelOf = (part: string): string | undefined => {
    if (/^\d{1,3}$/.test(part)) return q.options[Number(part) - 1]?.label;
    const hit = q.options.find((o) => o.label.trim().toLowerCase() === part.toLowerCase());
    return hit?.label;
  };
  const labels = parts.map(labelOf);
  if (labels.length > 0 && labels.every((l): l is string => !!l)) {
    const uniq = [...new Set(labels)];
    if (!q.multiSelect && uniq.length > 1) return { hint: `une seule réponse pour « ${q.question.slice(0, 60)} »` };
    return { labels: uniq, other: false };
  }
  // A number outside the options is a typo, not an « other » answer.
  if (parts.length === 1 && /^\d{1,3}$/.test(parts[0])) return { hint: `l’option ${parts[0]} n’existe pas (1 à ${q.options.length})` };
  return { labels: [text.slice(0, SLACK_ANSWER_MAX_CHARS)], other: true };
}

/** Read the owner's thread reply against the parked questions. One question: the whole text answers it. Several: one
 *  `Q<n>: …` line per question, every question answered. Never throws; never decides whose reply it is. */
export function parseSlackAnswer(questions: AskQuestion[], text: string): ParsedSlackAnswer {
  if (questions.length === 0) return { kind: 'empty' };
  const body = typeof text === 'string' ? cleanSlackText(text) : '';
  if (!body) return { kind: 'empty' };
  if (questions.length === 1) {
    const r = readOneAnswer(questions[0], body.replace(/^Q1\s*[:.)-]\s*/i, ''));
    return 'labels' in r
      ? { kind: 'answer', answers: { [questions[0].question]: r.labels }, fromOptions: !r.other }
      : { kind: 'unclear', hint: r.hint };
  }
  // Several questions: `cleanSlackText` collapsed the lines, so read the ORIGINAL line structure.
  const byIndex = new Map<number, string>();
  let current = 0;
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:<@[A-Z0-9]+(?:\|[^>]*)?>\s*)*Q(\d{1,2})\s*[:.)-]\s*(.*)$/i.exec(line);
    if (m) {
      current = Number(m[1]);
      if (byIndex.has(current)) return { kind: 'unclear', hint: `Q${current} est répondue deux fois` };
      byIndex.set(current, m[2]);
    } else if (current > 0) byIndex.set(current, `${byIndex.get(current)}\n${line}`); // a free-text answer may span lines
  }
  if (byIndex.size === 0) return { kind: 'unclear', hint: 'plusieurs questions : réponds une ligne par question (`Q1: 2`)' };
  const answers: Record<string, string[]> = {};
  let fromOptions = true;
  for (let i = 0; i < questions.length; i++) {
    const raw = byIndex.get(i + 1);
    if (raw === undefined) return { kind: 'unclear', hint: `il manque la réponse à Q${i + 1}` };
    const r = readOneAnswer(questions[i], raw);
    if (!('labels' in r)) return { kind: 'unclear', hint: `Q${i + 1} : ${r.hint}` };
    answers[questions[i].question] = r.labels;
    if (r.other) fromOptions = false;
  }
  return { kind: 'answer', answers, fromOptions };
}

/** The short thread note when a reply to a pending question could not be applied. */
export function formatSlackAnswerHint(hint: string): string {
  return `:thinking_face: Je n’ai pas pu lire ta réponse : ${hint}. La question reste en attente.`;
}

/** The thread note when an owner reply meets a question already answered (Orchestra first, or a duplicate). */
export const SLACK_ALREADY_ANSWERED_NOTE = ':information_source: Cette question a déjà reçu une réponse — ton message est ignoré. Renvoie-le si c’était une nouvelle demande.';

/** #458: the thread post for a parked PERMISSION request (a tool the agent wants to run). */
export function formatSlackPermission(title: string): string {
  return `:lock: *L’agent demande une permission* — ${title.slice(0, 300)}\n_Réponds \`oui\` pour autoriser ou \`non\` pour refuser (ou décide dans Orchestra) : la première réponse compte._`;
}

/** The owner's reply to a permission post: allow, deny, or neither (`empty` = not addressed to the request). */
export function parseSlackPermission(text: string): 'allow' | 'deny' | 'unclear' | 'empty' {
  const body = typeof text === 'string' ? cleanSlackText(text).toLowerCase().replace(/[.!]+$/, '') : '';
  if (!body) return 'empty';
  if (/^(oui|yes|y|ok|allow|autoriser|autorise|go)$/.test(body)) return 'allow';
  if (/^(non|no|n|deny|refuser|refuse|stop)$/.test(body)) return 'deny';
  return 'unclear';
}
