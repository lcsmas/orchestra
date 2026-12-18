// The workspace the user had open, kept in localStorage so a restart reopens it
// instead of the first sidebar row. Pure + storage-injectable (node-testable),
// same split as `composer-vim-pref.ts`.

import type { Selectable } from './active-fallback.ts';

export const LAST_ACTIVE_KEY = 'orchestra:lastActiveWorkspace';

export function readLastActive(
  storage: Pick<Storage, 'getItem'> | undefined = safeLocalStorage(),
): string | null {
  try {
    return storage?.getItem(LAST_ACTIVE_KEY) || null;
  } catch {
    return null;
  }
}

/** Best-effort: a full / unavailable storage never breaks a workspace switch. */
export function writeLastActive(
  id: string,
  storage: Pick<Storage, 'setItem'> | undefined = safeLocalStorage(),
): void {
  try {
    storage?.setItem(LAST_ACTIVE_KEY, id);
  } catch {
    /* best-effort, like the other UI prefs */
  }
}

/** Which workspace to open at startup: the saved one while it still exists and
 *  is not archived, else the first non-archived row, else null. */
export function pickInitialActive<T extends Selectable>(workspaces: T[], savedId: string | null): string | null {
  const live = workspaces.filter((w) => !w.archived);
  if (savedId && live.some((w) => w.id === savedId)) return savedId;
  return live[0]?.id ?? null;
}

function safeLocalStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}
