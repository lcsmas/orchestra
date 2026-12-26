import path from 'node:path';
import { isScratchLike, type Workspace } from './types.ts';

/** The sidebar display name for a workspace on a given branch — the single answer to "what goes before the ` · `".
 * The KIND decides the prefix, never the git-ness: a scratch session that adopted a repo keeps its own. */
export function workspaceDisplayName(
  ws: Pick<Workspace, 'kind' | 'repoPath' | 'delegates'>,
  branch: string,
): string {
  if (ws.kind === 'scratch') return `scratch · ${branch}`;
  // A git worktree (promoted or not) is filed under its repo, so it reads best
  // named after it. `isScratchLike` guards the degenerate case of a worktree
  // record with no repoPath, where `path.basename('')` would yield ''.
  if (isScratchLike(ws) || !ws.repoPath) return `scratch · ${branch}`;
  return `${path.basename(ws.repoPath)} · ${branch}`;
}
