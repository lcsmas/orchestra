// #1014 — the host's half of the Avis de fin de boucle: who the launcher is (the live parent of the Boucle's workspace, nobody else), the status mail on the bus (filed in the parent's run, so the ordinary Réveil delivers it),
// and the notice for a Boucle the human archives / deletes. Logic: src/shared/fanout-loop-end-notice.ts. Kept light on purpose: noagent.ts (called by archive / delete) imports it.
import { send, getBus, ackedThrough } from './bus.ts';
import { mechanismFired } from './feature-watch.ts';
import { orchestraHome } from './platform/index.ts';
import { store } from './store';
import { coordinatorOf, runIdOf } from '../shared/run-position.ts';
import { noticeStopped, type EndNoticeDeps } from '../shared/fanout-loop-end-notice.ts';
import { log } from './logger';

/** The workspace that launched the Boucle `run` = its parent (`coordinatorOf`). Not a Boucle (an agent workspace), or a parent that is none / archived / deleted ⇒ null: no mail, no fallback recipient. */
export function launcherOf(run: string): string | null {
  const ws = store.getWorkspace(run);
  const parent = ws?.noAgent === true ? coordinatorOf(ws, (id) => store.getWorkspace(id)) : undefined;
  return parent && !parent.archived ? parent.id : null;
}

/** One `status` mail from the Boucle to its launcher, in the launcher's run. Throws when it cannot be sent. */
export function postEndNotice({ to, sender, body }: { to: string; sender: string; body: string }): void {
  const ws = store.getWorkspace(to);
  if (!ws) throw new Error(`unknown workspace ${to}`);
  const db = getBus();
  if (!db) throw new Error('the bus is not open');
  const seq = send(db, { runId: runIdOf(ws, (id) => store.getWorkspace(id)), sender, recipient: to, kind: 'status', body });
  // #1048: its effect is the parent READING it (the reader's ack).
  mechanismFired('avisFin', { isRead: () => ackedThrough(getBus()!, to, seq) === true });
}

export const endNoticeDeps = (): EndNoticeDeps => ({ home: orchestraHome(), now: () => new Date().toISOString(), parentOf: launcherOf, post: postEndNotice, log: (l) => log.info(l) });

/** The human archived / deleted the no-agent workspace `id` whose command was `wasRunning`: its launcher is told the Boucle was stopped (never throws). */
export function noticeFanoutLoopStopped(id: string, by: 'archived' | 'deleted', wasRunning: boolean): void {
  try { noticeStopped(endNoticeDeps(), id, { by, wasRunning }); } catch (e) { log.warn(`end notice of ${id} failed`, e); }
}
