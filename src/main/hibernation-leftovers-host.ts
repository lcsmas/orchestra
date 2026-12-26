// Production wiring of the Veille's Reliquat port (#326; the port itself: hibernation-leftovers-port.ts, verdict: hibernation-leftovers.ts). The app-side pieces it needs: the Pause's keeper/CLI identity,
// #331's browser census + pass (resource-monitor), and the member's INBOX for the notice (printed at its next SessionStart / UserPromptSubmit WITHOUT waking it — a bus row would wake it
// straight out of its Veille).

import { cliOfMember } from './pause-trap-host.ts';
import { countBrowserLeftoversOf, stopBrowserLeftoversOf } from './resource-monitor.ts';
import { appendInboxBlock } from './inbox-write.ts';
import { inboxFilePath } from './inbox-tray.ts';
import { INBOX_DELIMITER, sanitizeInboxBody } from '../shared/inbox-blocks.ts';
import { makeHibernationLeftoverPort, type HibernationLeftoverPortDeps } from './hibernation-leftovers-port.ts';
import type { HibernationLeftoverPort } from './hibernation-leftovers.ts';

/** Queue `text` as one block of the member's inbox file; false = it could not be written. */
export async function queueInboxText(wsId: string, text: string, file: string = inboxFilePath(wsId)): Promise<boolean> {
  try {
    await appendInboxBlock(file, `\n${INBOX_DELIMITER}\n${sanitizeInboxBody(text)}\n${INBOX_DELIMITER}\n`);
    return true;
  } catch {
    return false;
  }
}

export function productionHibernationLeftoverPort(over: Partial<HibernationLeftoverPortDeps> = {}): HibernationLeftoverPort {
  return makeHibernationLeftoverPort({
    cliOf: cliOfMember,
    countBrowsers: (wsId) => countBrowserLeftoversOf(wsId),
    stopBrowsers: (wsId, ctx) => stopBrowserLeftoversOf(wsId, { ignoreWindow: true, ...(ctx?.stillWanted ? { stillWanted: ctx.stillWanted } : {}), ...(ctx?.stillWantedAfterSignal ? { stillWantedAfterSignal: ctx.stillWantedAfterSignal } : {}) }),
    tell: (wsId, text) => queueInboxText(wsId, text),
    ...over,
  });
}
