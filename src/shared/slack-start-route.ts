// Bot Slack (#816): the repo step between the owner's decided `start` (decideSlackEvent, #813) and `POST /slack/start`. Pure + ports:
// the Slack process runs `routeStartSlackRequest` (it alone talks to Slack), main wraps its start op in `guardSlackStart` (re-check).
// A refusal is a thread reply and NO start call — never a workspace.

import { checkSlackStartRepo, formatRepoRefusal, resolveSlackRepo, type SlackRepoDecision, type SlackRepoRow } from './slack-repo.ts';

export interface SlackStartRequest {
  key: string;
  repoPath: string;
  prompt: string;
  ts: string;
}

export type SlackStartResult = { ok: true; id: string } | { ok: false; error: string; code?: string };

export interface StartSlackRequestPorts {
  /** The registered repos (main's projection, over the private channel). */
  repos: () => Promise<readonly SlackRepoRow[]> | readonly SlackRepoRow[];
  /** Settings' default repo. */
  defaultRepo: () => string | undefined;
  /** One reply in the demande's thread. */
  reply: (text: string) => Promise<void>;
  /** `POST /slack/start`. */
  start: (req: SlackStartRequest) => Promise<SlackStartResult>;
}

export type StartSlackRequestOutcome =
  | { kind: 'started'; id: string }
  | { kind: 'refused'; decision: Exclude<SlackRepoDecision, { kind: 'use' }> }
  /** Main refused the start after the process chose (its re-check): `error` is main's. */
  | { kind: 'failed'; error: string };

/** The first demande of a fil lié: pick the repo, refuse with a reply when it cannot be used, else start in it. `text` = the mention text. */
export async function routeStartSlackRequest(input: { key: string; ts: string; text: string }, ports: StartSlackRequestPorts): Promise<StartSlackRequestOutcome> {
  const decision = resolveSlackRepo({ text: input.text, defaultRepo: ports.defaultRepo(), repos: await ports.repos() });
  if (decision.kind !== 'use') {
    await ports.reply(formatRepoRefusal(decision) ?? '');
    return { kind: 'refused', decision };
  }
  if (!decision.text.trim()) return { kind: 'failed', error: 'empty prompt' };
  const res = await ports.start({ key: input.key, repoPath: decision.repoPath, prompt: decision.text, ts: input.ts });
  return res.ok ? { kind: 'started', id: res.id } : { kind: 'failed', error: res.error };
}

/** Main's side of `POST /slack/start`: nothing the process sent is trusted — the repo must be registered and have a default Compte before `next` creates anything. */
export function guardSlackStart(deps: { repos: () => readonly SlackRepoRow[]; next: (req: SlackStartRequest) => Promise<SlackStartResult> }): (req: SlackStartRequest) => Promise<SlackStartResult> {
  return async (req) => {
    const c = checkSlackStartRepo(req.repoPath, deps.repos());
    if (!c.ok) return { ok: false, error: c.error, code: c.code };
    return deps.next(req);
  };
}
