// #1078 — the hooks-socket route /slackListeningRules: does this workspace listen? Read by the SessionStart hook that re-injects the écoute rules
// after a compaction. A boolean about the asking workspace, nothing else.

import { listSlackListenings } from './slack-listening.ts';

export function slackListeningRulesReply(msg: Record<string, unknown>): { ok: true; listening: boolean } {
  const id = typeof msg.id === 'string' ? msg.id : '';
  return { ok: true, listening: !!id && listSlackListenings(id).length > 0 };
}
