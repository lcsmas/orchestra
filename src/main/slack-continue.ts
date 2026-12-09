// Slack bot (#814, ADR 0015): a LATER demande slack in a fil lié (thread or DM) continues its workspace instead of starting one.
// Electron-free — every effect is a port, so `node --test` drives the REAL decisions (slack-continue.test.ts). The Electron binding
// (store / sdkSend / unarchive / dispatchSpawnRequest) is slack-continue-host.ts; the route /slack/send calls `continueFilLie` (contract c6).
//   · live workspace            ⇒ the prompt is sent as the HUMAN's (queued as the next turn when one is running — sdkSend's own queue);
//   · archived workspace        ⇒ unarchived (its run reopens with it), then the prompt is sent;
//   · deleted workspace         ⇒ a NEW top-level workspace gets the whole thread as its first prompt, and the fil lié points at it.

export interface ContinueWorkspace {
  id: string;
  archived?: boolean;
}

export interface ContinuePorts {
  /** slack-fil-lie.ts `resolveFilLie` (#813). */
  resolveFilLie(key: string): { workspaceId: string; lastReplyTs?: string } | undefined;
  /** slack-fil-lie.ts `recordFilLie` (#813) — re-points the key. */
  recordFilLie(key: string, workspaceId: string): void;
  /** The store's record, undefined once the workspace was deleted. */
  getWorkspace(id: string): ContinueWorkspace | undefined;
  /** The desktop's unarchive (reopens the run the workspace coordinates). */
  unarchive(id: string): Promise<void>;
  /** The human's send (origin 'human'): queued behind a running turn, wakes a Veille session. Resolves to the uuid of the turn it queued. */
  send(id: string, prompt: string): Promise<string>;
  /** The human-click launch (top-level, repo's Compte, default model/effort): the SAME path as /slack/start. */
  create(input: { repoPath: string; task: string }): Promise<{ ok: boolean; id?: string; error?: string }>;
  /** Settings' default repo (the repo of a deleted workspace is gone with its record). */
  defaultRepo(): string | undefined;
  /** The WHOLE thread as the prompt of a re-created workspace (the Slack process reads it; #815 labels it). Absent ⇒ `prompt` is used as is. */
  wholeThreadPrompt?(key: string, ts: string, prompt: string): Promise<string>;
  info?(line: string): void;
}

export type ContinueResult = { ok: true; workspaceId: string; how: 'sent' | 'unarchived' | 'recreated' } | { ok: false; error: string };

/** The demandes delivered into a workspace and not yet answered, by the uuid of the turn each one queued (sdkSend returns it): the turn-end
 *  poster asks `takeHandledDemande(workspaceId, turnUuid)` for the message to swap 👀 for ✅/❌ on. A turn that is not a Slack demande
 *  (the first one from /slack/start, a desktop-typed or wake turn) is not in it ⇒ undefined, never another demande's ts. */
const pending = new Map<string, Map<string, { key: string; ts: string }>>();

export function takeHandledDemande(workspaceId: string, turnUuid: string): { key: string; ts: string } | undefined {
  const q = pending.get(workspaceId);
  const hit = q?.get(turnUuid);
  q?.delete(turnUuid);
  if (q && q.size === 0) pending.delete(workspaceId);
  return hit;
}

function notePending(workspaceId: string, turnUuid: string, key: string, ts: string): void {
  const q = pending.get(workspaceId) ?? new Map();
  q.set(turnUuid, { key, ts });
  pending.set(workspaceId, q);
}

const isPending = (workspaceId: string, ts: string): boolean => [...(pending.get(workspaceId)?.values() ?? [])].some((e) => e.ts === ts);

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createContinueFilLie(ports: ContinuePorts): (key: string, prompt: string, ts: string) => Promise<ContinueResult> {
  // Two demandes of one fil lié never decide at once: two on a DELETED workspace would each create one.
  const tails = new Map<string, Promise<unknown>>();

  async function decide(key: string, prompt: string, ts: string): Promise<ContinueResult> {
    if (!prompt.trim()) return { ok: false, error: 'empty demande' };
    const link = ports.resolveFilLie(key);
    if (!link) return { ok: false, error: 'no fil lié for this thread' };
    const ws = ports.getWorkspace(link.workspaceId);

    if (ws) {
      if (isPending(ws.id, ts)) return { ok: true, workspaceId: ws.id, how: 'sent' }; // a redelivered event: the same demande is already queued
      let how: 'sent' | 'unarchived' = 'sent';
      if (ws.archived) {
        try {
          await ports.unarchive(ws.id);
        } catch (e) {
          return { ok: false, error: `could not unarchive ${ws.id}: ${msg(e)}` };
        }
        how = 'unarchived';
      }
      try {
        notePending(ws.id, await ports.send(ws.id, prompt), key, ts);
      } catch (e) {
        return { ok: false, error: msg(e) };
      }
      ports.info?.(`slack: demande ${how === 'sent' ? 'sent into' : 'reopened'} workspace ${ws.id}`);
      return { ok: true, workspaceId: ws.id, how };
    }

    // Deleted: a new workspace, the whole thread as context.
    const repoPath = ports.defaultRepo();
    if (!repoPath) return { ok: false, error: 'the workspace of this fil lié was deleted and no default repo is set' };
    let task = prompt;
    try {
      if (ports.wholeThreadPrompt) task = await ports.wholeThreadPrompt(key, ts, prompt);
    } catch (e) {
      ports.info?.(`slack: whole-thread read failed (${msg(e)}) — the demande alone starts the new workspace`);
    }
    let res: { ok: boolean; id?: string; error?: string };
    try {
      res = await ports.create({ repoPath, task });
    } catch (e) {
      return { ok: false, error: msg(e) };
    }
    if (!res.id) return { ok: false, error: res.error ?? 'could not create the workspace' };
    ports.recordFilLie(key, res.id); // re-pointed even when the start reported an error: the workspace EXISTS (kept), every later demande must reach it
    if (!res.ok) return { ok: false, error: res.error ?? 'the workspace was created but its agent did not start' };
    ports.info?.(`slack: workspace ${link.workspaceId} was deleted — fil lié re-pointed at new workspace ${res.id}`);
    return { ok: true, workspaceId: res.id, how: 'recreated' };
  }

  return (key, prompt, ts) => {
    const run = (tails.get(key) ?? Promise.resolve()).then(() => decide(key, prompt, ts));
    const tail = run.catch(() => {});
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  };
}

let configured: ReturnType<typeof createContinueFilLie> | undefined;

/** Main's boot hands the real ports once (slack-continue-host.ts); until then every call is refused, never silently dropped. */
export function configureContinueFilLie(ports: ContinuePorts): void {
  configured = createContinueFilLie(ports);
}

/** FROZEN interface (v1): (key, prompt, ts) ⇒ {ok, workspaceId}. */
export async function continueFilLie(key: string, prompt: string, ts: string): Promise<ContinueResult> {
  if (!configured) return { ok: false, error: 'slack continue is not configured' };
  return configured(key, prompt, ts);
}
