// Slack bot (#814): the Electron binding of slack-continue.ts — the desktop's own calls, nothing Slack-specific. Called ONCE at boot
// with the fil lié table's reader/writer (slack-fil-lie.ts, #813) and the Settings' default repo.

import { store } from './store';
import { sdkSend } from './agent-sdk';
import { dispatchSpawnRequest, unarchiveWorkspace } from './workspaces';
import { log } from './logger';
import { configureContinueFilLie, type ContinuePorts } from './slack-continue';

export function configureSlackContinue(from: Pick<ContinuePorts, 'resolveFilLie' | 'recordFilLie' | 'defaultRepo' | 'wholeThreadPrompt'>): void {
  configureContinueFilLie({
    ...from,
    getWorkspace: (id) => store.getWorkspace(id),
    unarchive: (id) => unarchiveWorkspace(id),
    // The composer's call: origin 'human' (queued when mid-turn, wakes a Veille session, allowed while a run is paused).
    send: (id, prompt) => sdkSend(id, prompt, undefined, undefined, undefined, false, false, 'human'),
    // Same launch as /slack/start and the phone: top-level, repo's Compte, default model/effort.
    create: ({ repoPath, task }) => dispatchSpawnRequest({ repoPath, task, detached: true, defaultKind: 'workspace', origin: 'human' }),
    info: (line) => log.info(line),
  });
}
