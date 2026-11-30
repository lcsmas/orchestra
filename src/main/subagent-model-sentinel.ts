// #728 — `.orchestra/subagent-model` (src/shared/subagent-model-guard.ts): the model a fanout member's subagents may run on. Written for a member of a run the loop leads, removed for any other
// workspace ⇒ the guard is inert. Out of workspaces.ts (Electron-bound) so a test can drive it. Best-effort: a failure leaves the guard inert and never blocks a spawn.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SUBAGENT_MODEL_FILE } from '../shared/subagent-model-guard.ts';

/** `body` = `subagentModelWiring(...).sentinel`: the member's own model (an empty line = the login default), or null for a workspace outside a loop run (the file is removed). Idempotent. */
export async function writeSubagentModelSentinel(worktreePath: string, body: string | null): Promise<void> {
  const file = path.join(worktreePath, '.orchestra', SUBAGENT_MODEL_FILE);
  try {
    if (body === null) { await rm(file, { force: true }); return; }
    if (existsSync(file) && (await readFile(file, 'utf8')) === body) return;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  } catch { /* inert is the safe failure */ }
}
