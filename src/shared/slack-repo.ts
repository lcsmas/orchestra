// Bot Slack (#816): choosing the repo of a demande slack. Pure (no fs / Electron / Slack): the Slack process and main share ONE definition.
// The default repo (Settings) is used unless the mention names a registered one ("in api-v2, …"). An unknown name, a repo with no
// default Compte, or no repo at all is a refusal: a thread reply, never a workspace.

import { resolveWorkspaceAccountId, type Account } from './accounts.ts';
import { NAMED_PERSON } from './slack-core.ts';
import type { RepoEntry } from './types.ts';

/** What the Slack process knows of a registered repo: main projects it (the process never reads the store or the Comptes). */
export interface SlackRepoRow {
  name: string;
  path: string;
  /** The repo has a default Compte (its accountId resolves to an existing one). Without it, no workspace starts. */
  hasAccount: boolean;
}

/** Every registered repo with whether it has a default Compte, sorted by name. */
export function projectSlackRepos(repos: readonly RepoEntry[], accounts: readonly Account[]): SlackRepoRow[] {
  const known = new Set(accounts.map((a) => a.id));
  return repos
    .map((r): SlackRepoRow => ({ name: r.name, path: r.path, hasAccount: resolveWorkspaceAccountId(r.accountId, known) !== null }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

/** People named at the head (the bot's own mention is already gone): read past, and kept. */
const LEADING_PEOPLE_RE = new RegExp(`^(?:(?:${NAMED_PERSON.source})[\\s,:]*)*`, 'u');
/** "in <name>," or "in <name>:" at the head — ONE word then a comma or colon, so "in the morning, …" is never a repo name. */
const NAMED_REPO_RE = /^in\s+(<[^>|#@]+\|[^>]+>|[^\s,:<>]+)\s*[,:]\s*/i;
const AUTOLINK_RE = /^<[^>|]+\|([^>]+)>$/;

export interface ParsedRepoName {
  /** The name the mention gave, or null when it named none. */
  name: string | null;
  /** The request without the "in <name>," head. Never empty: an empty rest keeps the text. */
  text: string;
}

/** Parse the optional repo head of a mention. Slack may wrap a name that looks like a domain (`api.v2`) in a `<url|label>` link: the label is the name. */
export function parseSlackRepoName(raw: string): ParsedRepoName {
  const text = raw.trim();
  const people = LEADING_PEOPLE_RE.exec(text)![0];
  const m = NAMED_REPO_RE.exec(text.slice(people.length));
  if (!m) return { name: null, text };
  const token = m[1];
  const label = AUTOLINK_RE.exec(token);
  const rest = text.slice(people.length + m[0].length).trim();
  return { name: label ? label[1] : token, text: rest ? people + rest : text };
}

export type SlackRepoDecision =
  | { kind: 'use'; repoPath: string; repoName: string; text: string }
  /** The mention named a repo that is not registered (or two share the name): list the registered ones. */
  | { kind: 'unknown-repo'; name: string; registered: string[]; ambiguous?: boolean }
  /** The repo (named or default) has no default Compte. */
  | { kind: 'no-account'; repoName: string }
  /** Nothing named and no usable default: unset, or no longer registered (`missing` = what Settings holds). */
  | { kind: 'no-default-repo'; registered: string[]; missing?: string };

/** Decide the repo of a demande. `defaultRepo` is what Settings holds: a registered repo's path (its name is tolerated). */
export function resolveSlackRepo(input: { text: string; defaultRepo: string | undefined; repos: readonly SlackRepoRow[] }): SlackRepoDecision {
  const { repos } = input;
  const registered = repos.map((r) => r.name);
  const parsed = parseSlackRepoName(input.text);
  let chosen: SlackRepoRow | undefined;
  if (parsed.name !== null) {
    const wanted = parsed.name.toLowerCase();
    const exact = repos.filter((r) => r.name === parsed.name);
    const hits = exact.length === 1 ? exact : repos.filter((r) => r.name.toLowerCase() === wanted);
    if (hits.length !== 1) return { kind: 'unknown-repo', name: parsed.name, registered, ...(hits.length > 1 ? { ambiguous: true } : {}) };
    chosen = hits[0];
  } else {
    const d = input.defaultRepo?.trim();
    if (!d) return { kind: 'no-default-repo', registered };
    chosen = repos.find((r) => r.path === d) ?? (repos.filter((r) => r.name === d).length === 1 ? repos.find((r) => r.name === d) : undefined);
    if (!chosen) return { kind: 'no-default-repo', registered, missing: d };
  }
  if (!chosen.hasAccount) return { kind: 'no-account', repoName: chosen.name };
  return { kind: 'use', repoPath: chosen.path, repoName: chosen.name, text: parsed.text };
}

/** Main's re-check of what the Slack process sent to start (`POST /slack/start`): the path is registered AND has a default Compte. Nothing is trusted from the process. */
export function checkSlackStartRepo(repoPath: string, repos: readonly SlackRepoRow[]): { ok: true } | { ok: false; code: 'unknown-repo' | 'no-account'; error: string } {
  const r = repos.find((x) => x.path === repoPath);
  if (!r) return { ok: false, code: 'unknown-repo', error: 'unknown repo' };
  if (!r.hasAccount) return { ok: false, code: 'no-account', error: `repo ${r.name} has no default Compte` };
  return { ok: true };
}

const LIST_MAX = 30;
function listRepos(names: readonly string[]): string {
  if (names.length === 0) return 'aucun dépôt enregistré dans Orchestra';
  const shown = names.slice(0, LIST_MAX).map((n) => `\`${n}\``).join(', ');
  return names.length > LIST_MAX ? `${shown} … (+${names.length - LIST_MAX})` : shown;
}

/** The thread reply of a refusal (French, like "suite dans Orchestra"). `null` for `use`: nothing to say, the demande runs. */
export function formatRepoRefusal(d: SlackRepoDecision): string | null {
  switch (d.kind) {
    case 'use':
      return null;
    case 'unknown-repo':
      return (d.ambiguous ? `Plusieurs dépôts s’appellent \`${d.name}\`` : `Dépôt inconnu : \`${d.name}\``) + `. Dépôts enregistrés : ${listRepos(d.registered)}. Rien n’a été lancé.`;
    case 'no-account':
      return `Le dépôt \`${d.repoName}\` n’a pas de Compte par défaut : choisis-en un dans Orchestra (réglages du dépôt). Rien n’a été lancé.`;
    case 'no-default-repo':
      return (d.missing ? `Le dépôt par défaut (\`${d.missing}\`) n’est plus enregistré` : 'Aucun dépôt par défaut') + ` : choisis-en un dans Settings > Bot Slack, ou nomme-le (« in <dépôt>, … »). Dépôts enregistrés : ${listRepos(d.registered)}. Rien n’a été lancé.`;
  }
}
