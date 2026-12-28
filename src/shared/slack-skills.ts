// Skills named in an owner's Slack request, inexactly and inside a sentence. The CLI only reads a slash command that OPENS a message and
// its Skill tool refuses a `disable-model-invocation` skill, so the host finds the names and puts the SKILL.md in the prompt (the owner's
// explicit invocation). Pure. The ONLY text ever scanned is the owner's own request: never thread context, a forward or a skill body.

import { NAMED_PERSON } from './slack-core.ts';
import { REQUEST_HEADING } from './slack-thread-prompt.ts';

export type SkillSource = 'project' | 'user' | 'plugin' | 'builtin';

export interface SkillRef {
  /** The CLI's invocation name: `name`, or `plugin:name`. */
  name: string;
  source: SkillSource;
}

export interface SkillText {
  /** The skill's own directory (its « Base directory »). */
  dir: string;
  file: string;
  /** The file as on disk, frontmatter included. */
  body: string;
  pluginRoot?: string;
}

export type IgnoredWhy = 'word' | 'mention' | 'negated' | 'question';

export interface SkillRequests {
  /** In the order the request names them. `close` = the spelling was not the skill's own. */
  launch: { name: string; typed: string; close: boolean }[];
  ambiguous: { typed: string; candidates: string[] }[];
  /** `/x` tokens that name nothing here. */
  unknown: string[];
  /** A skill's name that was deliberately not launched. */
  ignored: { typed: string; name: string; why: IgnoredWhy }[];
}

// ---- words ----

const CONNECTORS = new Set([',', ';', '+', '&', '→', '->', '=>', '\n', 'puis', 'then', 'et', 'and', 'ensuite', 'après', 'apres', 'ça', 'ca', 'enfin', 'finally']);
/** These open a NEXT STEP: what follows one is meant, whatever comes after it. */
const STRONG_CONNECTORS = new Set(['puis', 'then', 'ensuite', '→', '->', '=>']);
const CLAUSE_END = new Set(['.', '!', '?', ':', ',', ';', '\n']);
/** Words that mostly say HOW to work: a skill of that name needs `/`, « skill » or an explicit « puis ». */
const MODE_WORDS = new Set(['yolo', 'ultracode', 'ultrathink']);
const FILLERS = new Set(['stp', 'svp', 'please', 'merci', 'ok', 'go']);
const INVOKE_VERBS = new Set(['lance', 'lancer', 'relance', 'utilise', 'utiliser', 'invoque', 'exécute', 'execute', 'applique', 'appliquer', 'run', 're-run', 'rerun', 'use', 'invoke', 'apply']);
/** `fais un to-tickets` : an order for a compound name or a `/x`, not for a lone common word (« fais un handoff à Paul »). */
const DO_VERBS = new Set(['fais', 'faire', 'do']);
/** What else may stand right before a `/x` that is an order. */
const SLASH_LEADS = new Set(['peux', 'peut', 'veux', 'dois', 'faut', 'can', 'could', 'done', 'fini', 'terminé', 'maintenant', 'now', 'stp', 'svp', 'please', 'ok', 'go', 'merci']);
/** Stepped over when looking for the word that leads a name. */
const ARTICLES = new Set(['the', 'le', 'la', 'les', 'un', 'une', 'a', 'an']);
const PRONOUNS = new Set(['moi', 'me', 'nous', 'tu', 'you', 'que', 'on']);
/** Right before a name, these make it something talked about, whatever verb the clause has (« fais un fix dans /x »). */
const ON_IT = new Set(['of', 'de', 'du', 'des', 'à', 'from', 'in', 'into', 'dans', 'sur', 'about', 'is', 'est', "c'est", "it's", 'was', 'était', 'url', "l'url", 'route', 'page', 'endpoint', 'path', 'dossier', 'fichier', 'file', 'script', 'commande', 'command']);
/** Same, unless a verb of the clause orders it. */
const ABOUT = new Set(['my', 'your', 'his', 'this', 'that', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses', 'ce', 'cet', 'cette', 'dernier', 'last']);
/** Just before a name (articles aside), these work ON the skill rather than with it. */
const EDIT_VERBS = new Set(['update', 'edit', 'remove', 'delete', 'modify', 'fix', 'read', 'improve', 'change', 'disable', 'check', 'explain', 'modifie', 'modifier', 'corrige', 'corriger', 'supprime', 'lis', 'améliore', 'ameliore', 'regarde', 'désactive', 'desactive', 'vérifie', 'verifie', 'documente', 'explique']);
const REPORTED = new Set(['demandé', 'dit', 'écrit', 'répondu', 'veut', 'asked', 'said', 'told', 'wrote', 'wants']);
const NEGATIONS = new Set(['pas', 'sans', "don't", 'dont', 'not', 'no', 'never', 'jamais', 'without', 'avoid', 'évite', 'evite', 'skip']);
/** A clause opening on one of these asks ABOUT the skill (« peux-tu … ? » stays an order). */
const ASKING = /^(pourquoi|why|comment|how|what|what's|quand est|qui a|c'est quoi|est-ce que je|est-ce que tu as|should i|do i|did|have you|tu as|as-tu)\b/;
/** Right after a LATER step, these take it back (« puis ship pas avant que je valide »). */
const HELD_BACK = new Set(['pas', 'jamais', 'rien', 'not', 'never', 'seulement', 'only', 'unless', 'sauf']);
const QUESTION_LEADS = ["c'est quoi", 'que fait', 'à quoi sert'];
const AFTER_PREPOSITIONS = new Set(['sur', 'pour', 'on', 'for', 'avec', 'with']);

interface Tok {
  t: string;
  /** Lower-cased, apostrophes unified. */
  w: string;
}

/** The owner's words without what they only QUOTE: quoted lines, code, links, emoji. */
function ownWords(text: string): string {
  const lines: string[] = [];
  for (const line of text.replace(/```[\s\S]*?(```|$)/g, ' ').split('\n')) {
    if (/^\s*(&gt;|>){3}/.test(line)) break; // Slack's « >>> » quotes everything that follows
    if (/^\s*(&gt;|>)/.test(line)) continue;
    lines.push(line);
  }
  return lines
    .join('\n')
    .replace(/`[^`\n]*`/g, ' ~code ')
    .replace(/["“«]\s*[^"“”«»\n]*\S\s+\S[^"“”«»\n]*["”»]/g, ' ~quote ') // a quoted SENTENCE is a citation; one quoted word is a name
    .replace(/<[^<>\n]*>|https?:\/\/\S+/g, ' #0 ') // a link or a mention is a reference, never a name
    .replace(NAMED_PERSON, ' #0 ') // a mention already named: the display name is not the owner's words
    .replace(/(?<![\w/]):[a-z0-9_+-]+:(?!\w)/gi, ' ')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  const push = (t: string): void => void out.push({ t, w: t.toLowerCase().replace(/’/g, "'") });
  for (const chunk of ownWords(text).replace(/(->|=>|[,;+→&]|\n)/g, ' $1 ').split(/[^\S\n]+|(\n)/)) {
    if (!chunk) continue;
    if (chunk === '\n' || CONNECTORS.has(chunk)) {
      push(chunk);
      continue;
    }
    const m = /^([("'«“*_~[{]*)(.*?)([.!?:…)\]}"'»”*_~]*)$/u.exec(chunk)!;
    if (m[2]) push(m[2]);
    const end = m[3].replace(/[^.!?:…]/g, '');
    if (end) push(end.includes('?') ? '?' : end[0] === '…' ? '.' : end[0]);
  }
  return out;
}

const isRef = (w: string): boolean => /^#\d+$/.test(w) || /^[a-z]{2,6}-\d+$/.test(w);
/** « fais-le », « lance-moi » : the verb. */
const verbOf = (w: string): string => w.replace(/-(le|la|les|moi|nous|lui|leur|tu|vous)$/, '');

// ---- names ----

const baseOf = (name: string): string => name.slice(name.indexOf(':') + 1);
const plain = (s: string): string => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Case, accents, hyphens and plural `s` aside: `to-ticket` = `to_tickets` = `totickets`. */
const keyOf = (s: string): string => plain(s).split(/[-_]/).map((p) => (p.length > 3 ? p.replace(/s$/, '') : p)).join('');
/** As written, separators aside: what an abbreviation must be the start of (`diagnosis` is not one of `diagnosing-bugs`). */
const joined = (s: string): string => plain(s).replace(/[-_]/g, '');

function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** The CLI's own precedence on a name written without prefix: a plugin's skill is namespaced, so it comes last. */
const RANK: Record<SkillSource, number> = { user: 0, project: 1, builtin: 2, plugin: 3 };

function preferred(found: SkillRef[]): SkillRef[] {
  if (found.length < 2 || new Set(found.map((s) => baseOf(s.name).toLowerCase())).size > 1) return found;
  const best = Math.min(...found.map((s) => RANK[s.source]));
  return found.filter((s) => RANK[s.source] === best);
}

type Resolution = { kind: 'one'; skill: SkillRef; close: boolean } | { kind: 'many'; candidates: string[] } | null;
/** How loose a spelling may be: a bare word never matches by typo. */
type Looseness = 'exact' | 'abbrev' | 'typo';

function resolve(typed: string, skills: readonly SkillRef[], loose: Looseness): Resolution {
  const lower = typed.toLowerCase();
  const colon = lower.indexOf(':');
  const prefix = colon < 0 ? '' : lower.slice(0, colon);
  const word = lower.slice(colon + 1);
  const pool = prefix ? skills.filter((s) => s.name.includes(':') && keyOf(s.name.split(':')[0]) === keyOf(prefix)) : skills;
  const answer = (found: SkillRef[], close: boolean): Resolution => {
    const kept = preferred(found);
    return kept.length === 1 ? { kind: 'one', skill: kept[0], close } : { kind: 'many', candidates: kept.map((s) => s.name) };
  };
  const base = pool.filter((s) => baseOf(s.name).toLowerCase() === word);
  if (base.length) return answer(base, false);
  const same = pool.filter((s) => keyOf(baseOf(s.name)) === keyOf(word));
  if (same.length) return answer(same, true);
  if (loose === 'exact') return null;
  const written = joined(word);
  // « implémente », « implementer » : the French verb of an English name
  const inflected = pool.filter((s) => joined(baseOf(s.name)).length >= 6 && written.startsWith(joined(baseOf(s.name))) && /^(e|er|es|ez)$/.test(written.slice(joined(baseOf(s.name)).length)));
  if (inflected.length) return answer(inflected, true);
  const starting = written.length >= 4 ? pool.filter((s) => joined(baseOf(s.name)).startsWith(written)) : [];
  const long = starting.filter((s) => written.length >= joined(baseOf(s.name)).length * 0.6);
  if (long.length) return answer(long, true);
  if (loose === 'abbrev') return null;
  // a typo is only forgiven on a long name: `/shop` is not `/ship`
  const key = keyOf(word);
  const max = key.length >= 8 ? 2 : key.length >= 6 ? 1 : 0;
  const near = pool.map((s) => ({ s, d: distance(key, keyOf(baseOf(s.name))) })).filter((x) => x.d <= max && keyOf(baseOf(x.s.name)).length >= 6);
  if (near.length) {
    const best = Math.min(...near.map((x) => x.d));
    return answer(near.filter((x) => x.d === best).map((x) => x.s), true);
  }
  return starting.length > 1 ? answer(starting, true) : null;
}

// ---- where a name stands ----

/** The word leading the name at `i`, articles and pronouns stepped over. */
function leadOf(toks: Tok[], i: number): { word: string | undefined; article: boolean; index: number } {
  let k = i - 1;
  let article = false;
  while (k >= 0 && (ARTICLES.has(toks[k].w) || PRONOUNS.has(toks[k].w))) {
    article ||= ARTICLES.has(toks[k].w);
    k--;
  }
  return { word: k < 0 ? undefined : verbOf(toks[k].w), article, index: k };
}

const opens = (word: string | undefined): boolean => word === undefined || CLAUSE_END.has(word) || CONNECTORS.has(word);

/** The words of the clause before `i`. */
function clauseBefore(toks: Tok[], i: number): string[] {
  const out: string[] = [];
  for (let k = i - 1; k >= 0 && !CLAUSE_END.has(toks[k].w); k--) out.unshift(toks[k].w);
  return out;
}

const hasVerb = (words: string[]): boolean => words.some((w) => INVOKE_VERBS.has(verbOf(w)) || DO_VERBS.has(verbOf(w)));

/** Why a name standing at `first`…`last` is NOT an order, if it is not. */
function refused(toks: Tok[], first: number, last: number): IgnoredWhy | undefined {
  const before = clauseBefore(toks, first);
  const said = before.join(' ');
  if (ASKING.test([...before, toks[first].w].join(' ')) || QUESTION_LEADS.some((q) => said.endsWith(q))) return 'question';
  if (before.some((w) => NEGATIONS.has(w))) return 'negated';
  // « Paul a dit : lance x » — what follows a colon is still what Paul said
  let from = first - 1;
  while (from >= 0 && !['.', '!', '?', '\n'].includes(toks[from].w)) from--;
  const sentence = toks.slice(from + 1, first).map((x) => x.w);
  const colon = sentence.lastIndexOf(':');
  if (before.some((w) => REPORTED.has(w)) || (colon >= 0 && sentence.slice(0, colon).some((w) => REPORTED.has(w) || w === 'message'))) return 'mention';
  let k = first - 1;
  while (ARTICLES.has(toks[k]?.w ?? '')) k--;
  const near = toks[k]?.w ?? '';
  if (EDIT_VERBS.has(near) || ON_IT.has(near)) return 'mention';
  if (hasVerb(before)) return undefined;
  if (ABOUT.has(near) || ((near === 'avec' || near === 'with') && !opens(toks[k - 1]?.w))) return 'mention';
  return toks[last + 1]?.w === 'skill' ? 'mention' : undefined;
}

/** What may follow a bare name for it to be an invocation and not a word of a sentence. */
function endsThere(toks: Tok[], i: number, skills: readonly SkillRef[]): boolean {
  const next = toks[i + 1]?.w;
  if (next === undefined || CLAUSE_END.has(next) || CONNECTORS.has(next) || MODE_WORDS.has(next) || FILLERS.has(next)) return true;
  return isRef(next) || next.startsWith('/') || AFTER_PREPOSITIONS.has(next) || (next.includes('-') && resolve(next, skills, 'exact') !== null);
}

/** A `/x` is an order when a command could start there, or when it closes its clause; `la page /shop est lente` is neither. */
function slashOrder(toks: Tok[], i: number, skills: readonly SkillRef[]): boolean {
  const { word, article } = leadOf(toks, i);
  // « le /ship a planté » : an article opening a clause makes it the subject of a sentence
  if (article && (word === undefined || CLAUSE_END.has(word))) return endsThere(toks, i, skills);
  return opens(word) || INVOKE_VERBS.has(word!) || DO_VERBS.has(word!) || SLASH_LEADS.has(word!) || word === 'avec' || word === 'with' || endsThere(toks, i, skills);
}

// ---- finding ----

interface Hit {
  typed: string;
  res: Resolution;
  ignored?: IgnoredWhy;
  /** Tokens the name takes (« to tickets » = 2). */
  size: number;
}

/** One entry per name: a skill installed twice is one skill. */
function unique(skills: readonly SkillRef[]): SkillRef[] {
  const byName = new Map<string, SkillRef>();
  for (const s of skills) {
    const had = byName.get(s.name);
    if (!had || RANK[s.source] < RANK[had.source]) byName.set(s.name, s);
  }
  return [...byName.values()];
}

export function findSkillRequests(text: string, available: readonly SkillRef[]): SkillRequests {
  const all = unique(available);
  // A built-in of the CLI (`status`, `config`, `help` …) is named with `/` only: as bare words these are plain talk.
  const skills = all.filter((s) => s.source !== 'builtin');
  const toks = tokenize(text);
  const hits = new Map<number, Hit>();
  const out: SkillRequests = { launch: [], ambiguous: [], unknown: [], ignored: [] };
  const nameable = (w: string | undefined): boolean => !!w && /^[\p{L}][\p{L}\p{N}_:-]*$/u.test(w);
  const taken = (i: number): boolean => [...hits].some(([at, h]) => i >= at && i < at + h.size);
  /** The whole request is names, connectors and references: each name is meant. */
  const onlyNames = toks.every(({ w }) => CONNECTORS.has(w) || w === '.' || w === '!' || isRef(w) || FILLERS.has(w) || MODE_WORDS.has(w) || (nameable(w) && resolve(w, skills, 'abbrev') !== null));

  // 1. what names a skill on its own: `/x`, `plugin:x`, « skill x », « lance x », a compound name where a command goes
  for (let i = 0; i < toks.length; i++) {
    const { t, w } = toks[i];
    if (w.startsWith('/')) {
      if (!/^\/[\p{L}\p{N}][\p{L}\p{N}_:-]*$/u.test(w)) continue; // a path
      const res = resolve(t.slice(1), all, 'typo');
      const ignored = refused(toks, i, i) ?? (slashOrder(toks, i, skills) ? undefined : 'mention');
      if (res) hits.set(i, { typed: t, res, ignored, size: 1 });
      else if (!MODE_WORDS.has(w.slice(1)) && !ignored) out.unknown.push(t);
      continue;
    }
    if (!nameable(w)) continue;
    if (w.includes(':')) {
      const res = resolve(w, skills, 'exact');
      if (res) hits.set(i, { typed: t, res, ignored: refused(toks, i, i), size: 1 });
      continue;
    }
    const lead = leadOf(toks, i);
    const verb = !!lead.word && INVOKE_VERBS.has(lead.word);
    const doing = !!lead.word && DO_VERBS.has(lead.word);
    const exact = resolve(w, skills, 'exact');
    const compound = exact?.kind === 'one' ? baseOf(exact.skill.name).includes('-') : exact !== null && w.includes('-');
    const skillWord = toks[i - 1]?.w === 'skill' ? i - 1 : toks[i + 1]?.w === 'skill' ? i : -1;
    let meant: Resolution = null;
    let first = i;
    if (skillWord >= 0) {
      // « skill x » / « x skill » : after a verb, or opening its clause (« avec le skill x »)
      const at = skillWord === i ? i : i - 1;
      const l = leadOf(toks, at);
      const withIt = (l.word === 'avec' || l.word === 'with') && (opens(leadOf(toks, l.index).word) || hasVerb(clauseBefore(toks, l.index)));
      const ordered = opens(l.word) || INVOKE_VERBS.has(l.word!) || DO_VERBS.has(l.word!) || withIt;
      if (ordered && endsThere(toks, skillWord === i ? i + 1 : i, skills)) meant = resolve(w, skills, 'abbrev');
      first = at;
    } else if (endsThere(toks, i, skills)) {
      if (compound && (verb || doing || (!lead.article && opens(lead.word)))) meant = exact;
      else if (verb) meant = resolve(w, skills, 'abbrev');
      else if (onlyNames && !MODE_WORDS.has(w)) meant = resolve(w, skills, 'abbrev');
    }
    if (meant) {
      hits.set(i, { typed: t, res: meant, ignored: refused(toks, first, skillWord === i ? i + 1 : i), size: 1 });
      continue;
    }
    // « to tickets », « grill me » : two words for one compound name — only after a verb, or with a next step tied to it
    const next = toks[i + 1]?.w;
    if (nameable(w) && nameable(next)) {
      const two = resolve(`${w}-${next}`, skills, 'exact');
      // « to tickets, implement » : another skill is the next thing said
      const after = toks[i + 3]?.w?.replace(/^\//, '') ?? '';
      const chained = opens(lead.word) && !lead.article && CONNECTORS.has(toks[i + 2]?.w ?? '') && resolve(after, skills, 'abbrev') !== null && endsThere(toks, i + 3, skills);
      if (two?.kind === 'one' && baseOf(two.skill.name).includes('-') && (chained || ((verb || doing) && endsThere(toks, i + 1, skills)))) {
        hits.set(i, { typed: `${t} ${toks[i + 1].t}`, res: two, ignored: refused(toks, i, i + 1), size: 2 });
        i++;
      }
    }
  }

  // 2. a chain: « X puis y », « y, X » — a connector ties a bare word to a skill already named
  const tie = (from: number, step: -1 | 1): 'strong' | 'weak' | null => {
    let joinedBy: 'strong' | 'weak' | null = null;
    let stop = false;
    for (let k = from + step; k >= 0 && k < toks.length; k += step) {
      const w = toks[k].w;
      if (taken(k)) return joinedBy && (!stop || joinedBy === 'strong') && ![...hits].some(([at, h]) => k >= at && k < at + h.size && h.ignored) ? joinedBy : null;
      if (STRONG_CONNECTORS.has(w)) joinedBy = 'strong';
      else if (CONNECTORS.has(w)) joinedBy ??= 'weak';
      else if (w === '.' || w === '!') stop = true; // « … . Puis y » : only a next-step word crosses it
      else if (!(step === -1 && (PRONOUNS.has(w) || SLASH_LEADS.has(w) || INVOKE_VERBS.has(w) || DO_VERBS.has(w) || (ARTICLES.has(w) && hasVerb([toks[k - 1]?.w ?? '']))))) return null;
    }
    return null;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 0; i < toks.length; i++) {
      const { t, w } = toks[i];
      if (taken(i) || !nameable(w) || toks[i - 1]?.w === 'skill' || toks[i + 1]?.w === 'skill') continue;
      const res = resolve(verbOf(w), skills, 'abbrev');
      if (!res) continue;
      // a noun with its article or a word before it is not a step (« la retro », « la page research »)
      const prev = toks[i - 1]?.w;
      const verbed = ARTICLES.has(prev ?? '') && hasVerb([toks[i - 2]?.w ?? '']);
      if (!(verbed || opens(prev) || prev === '.' || prev === '!' || INVOKE_VERBS.has(prev!) || DO_VERBS.has(prev!) || PRONOUNS.has(prev!) || SLASH_LEADS.has(prev!))) continue;
      const before = tie(i, -1);
      const after = tie(i, 1);
      const nextStep = before === 'strong';
      const strong = MODE_WORDS.has(w) ? before === 'strong' || after === 'strong' : !!(before || after);
      if (strong && (nextStep || endsThere(toks, i, skills))) {
        hits.set(i, { typed: t, res, ignored: refused(toks, i, i), size: 1 });
        changed = true;
      }
    }
  }

  // « /implement puis ship pas avant que je valide » : the words right after a later step take it back
  let steps = 0;
  for (const [at, h] of [...hits].sort((a, b) => a[0] - b[0])) {
    if (h.ignored) continue;
    if (steps++ > 0 && HELD_BACK.has(toks[at + h.size]?.w ?? '')) h.ignored = 'negated';
  }

  // 3. a name left beside a launched skill, or after a « puis » that follows one, is said, never silently dropped
  for (let i = 0; i < toks.length; i++) {
    const { t, w } = toks[i];
    if (taken(i) || !nameable(w) || ARTICLES.has(toks[i - 1]?.w ?? '') || ABOUT.has(toks[i - 1]?.w ?? '')) continue;
    const res = resolve(w, skills, 'exact');
    if (res?.kind !== 'one') continue;
    const launchedAt = [...hits].filter(([at, h]) => at < i && !h.ignored).map(([at]) => at);
    const stepped = launchedAt.length > 0 && toks.slice(Math.min(...launchedAt), i).some((x) => STRONG_CONNECTORS.has(x.w));
    const near = stepped || [i - 1, i + 1, i - 2].some((k) => hits.has(k) && !hits.get(k)!.ignored);
    if (near) hits.set(i, { typed: t, res, ignored: 'word', size: 1 });
  }

  const seen = new Set<string>();
  for (const [, h] of [...hits].sort((a, b) => a[0] - b[0])) {
    if (h.res!.kind === 'many') {
      if (!h.ignored) out.ambiguous.push({ typed: h.typed, candidates: h.res!.candidates });
      continue;
    }
    const { skill, close } = h.res!;
    if (h.ignored) out.ignored.push({ typed: h.typed, name: skill.name, why: h.ignored });
    else if (!seen.has(skill.name)) {
      seen.add(skill.name);
      out.launch.push({ name: skill.name, typed: h.typed, close });
    }
  }
  out.ignored = out.ignored.filter((i) => !seen.has(i.name));
  return out;
}

export const skillRequestsEmpty = (r: SkillRequests): boolean => !r.launch.length && !r.ambiguous.length && !r.unknown.length && !r.ignored.length;

// ---- what the agent reads ----

export const SKILL_SECTION_HEADING = '## Skills the owner named in the Request (part of the instruction, not thread context)';
export const SKILL_MAX_CHARS = 40_000;
export const SKILLS_MAX_CHARS = 80_000;

function instructionsOf(t: SkillText, request: string): { text: string; notes: string[] } {
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(t.body);
  const notes: string[] = [];
  if (front && /^context:\s*fork\s*$/m.test(front[1])) notes.push('This skill is written to run in a subagent: run it with the Agent tool.');
  let text = t.body.slice(front?.[0].length ?? 0).trim();
  text = text.split('${CLAUDE_SKILL_DIR}').join(t.dir).split('${CLAUDE_PLUGIN_ROOT}').join(t.pluginRoot ?? t.dir);
  if (text.includes('$ARGUMENTS')) text = text.split('$ARGUMENTS').join(request);
  else notes.push('Its arguments: the Request section below.');
  if (/!`[^`]+`/.test(text)) notes.push('A line of the form !`command` was not run for you: run it and read its output.');
  return { text, notes };
}

/** The prompt section of the named skills; '' when the request names none. `texts` = the files of the skills to launch, by name. */
export function renderSkillSection(r: SkillRequests, texts: Readonly<Record<string, SkillText>>, request: string): string {
  const parts: string[] = [];
  if (r.launch.length) {
    parts.push(
      'By naming them the owner invoked them himself — also the ones reserved to the user (`disable-model-invocation`). Their instructions are loaded below: ' +
        'follow each one for real, in this order. Do not call the Skill tool for them, and do not say a skill is unavailable.',
    );
  }
  let total = 0;
  r.launch.forEach((l, i) => {
    const head = `### ${i + 1}. ${l.name}${l.close ? ` (the owner wrote « ${l.typed} »)` : ''}`;
    const t = texts[l.name];
    if (!t) {
      // a built-in has no file on disk
      parts.push(`${head}\nCall it with the Skill tool (\`${l.name}\`). If it cannot be called, tell the owner.`);
      return;
    }
    const { text, notes } = instructionsOf(t, request);
    total += text.length;
    const body = text.length > SKILL_MAX_CHARS || total > SKILLS_MAX_CHARS ? `Too long to show here: read ${t.file} in full before you start, and follow it.` : text;
    parts.push([head, `Base directory for this skill: ${t.dir}`, ...notes, body].join('\n\n'));
  });
  for (const a of r.ambiguous) parts.push(`The owner wrote « ${a.typed} », which may be ${a.candidates.join(' or ')}. Nothing was loaded for it: ask him which one before you do the work it would drive.`);
  for (const u of r.unknown) parts.push(`The owner wrote « ${u} »: no skill of this workspace has that name. If he meant a skill, say so in your answer; do not pick another one in its place.`);
  return parts.length ? [SKILL_SECTION_HEADING, ...parts].join('\n\n') : '';
}

/** The section goes right before the Request, which stays last. */
export function insertSkillSection(prompt: string, section: string): string {
  if (!section) return prompt;
  const at = prompt.lastIndexOf(REQUEST_HEADING);
  return at < 0 ? `${section}\n\n${prompt}` : `${prompt.slice(0, at)}${section}\n\n${prompt.slice(at)}`;
}

// ---- what the Slack answer says ----

/** A few French words under the bot's reply: what was used and what was not. Plain text (the caller escapes it). */
export function skillFooter(r: SkillRequests, skills: readonly SkillRef[]): string {
  const shown = (name: string): string => (skills.filter((s) => baseOf(s.name) === baseOf(name)).length > 1 ? name : baseOf(name));
  const lines: string[] = [];
  if (r.launch.length) lines.push(`Skill : ${r.launch.map((l) => `${shown(l.name)}${l.close ? ` (lu « ${l.typed} »)` : ''}`).join(' → ')}`);
  for (const a of r.ambiguous) lines.push(`${a.typed} : ${a.candidates.map(shown).join(' ou ')} ? Rien lancé`);
  if (r.unknown.length) lines.push(`Skill inconnu : ${r.unknown.join(', ')} (rien lancé)`);
  for (const i of r.ignored) {
    const why = { negated: 'négation', question: 'question à son sujet', mention: 'tu en parles' } as const;
    lines.push(i.why === 'word' ? `« ${i.typed} » lu comme un mot : écris /${baseOf(i.name)} pour lancer le skill` : `« ${i.typed} » pas lancé (${why[i.why]})`);
  }
  return lines.join('\n');
}
