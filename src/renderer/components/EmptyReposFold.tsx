// Registered repos whose sidebar section would have no row, as ONE folded line under the sections
// (variant A of branch prototype/empty-repos, picked 2026-12-22). Which repos: `splitEmptyRepos` (sidebar-tree.ts).
import { MachineMark } from './Machines';
import { parseRepoKey } from '../../shared/machines';
import type React from 'react';
import { GearIcon, GitHubIcon } from './icons';

export interface EmptyRepoRow {
  path: string;
  name: string;
  color: string;
  remoteUrl?: string;
  /** Agents on this repo shown under their parent in another section. */
  nested: number;
}

interface Props {
  repos: EmptyRepoRow[];
  open: boolean;
  onToggle: () => void;
  onAdd: (e: React.MouseEvent, repoPath: string) => void;
  onPickBase: (repoPath: string, x: number, y: number) => void;
  onConfigure: (repoPath: string) => void;
}

export function EmptyReposFold({ repos, open, onToggle, onAdd, onPickBase, onConfigure }: Props) {
  if (repos.length === 0) return null;
  return (
    <div className="empty-repos">
      <button className="empty-repos-head" aria-expanded={open} onClick={onToggle} title={repos.map((r) => r.name).join(', ')}>
        <span className={`caret ${open ? 'open' : ''}`}>▸</span>
        <span>{repos.length} other repo{repos.length === 1 ? '' : 's'}</span>
        {!open && (
          <span className="empty-repos-dots" aria-hidden="true">
            {repos.map((r) => <i key={r.path} style={{ background: r.color }} />)}
          </span>
        )}
      </button>
      {open && repos.map((r) => (
        <div key={r.path} className="empty-repos-row" title={r.path}>
          <span className="empty-repos-name" style={{ color: r.color }}>{r.name}</span>
          <MachineMark machine={parseRepoKey(r.path)?.machine} />
          {r.nested > 0 && (
            <small title={`${r.nested} agent${r.nested === 1 ? '' : 's'} on this repo, shown under their parent in another section`}>
              {r.nested} nested
            </small>
          )}
          <span className="empty-repos-actions">
            {r.remoteUrl && (
              <button className="repo-scripts-btn" title={`Open ${r.name} on GitHub`} aria-label={`Open ${r.name} on GitHub`}
                onClick={() => void window.orchestra.openExternal(r.remoteUrl!)}>
                <GitHubIcon />
              </button>
            )}
            <button className="repo-scripts-btn" title={`Configure setup / run / archive scripts for ${r.name}`} aria-label={`Configure scripts for ${r.name}`}
              onClick={() => onConfigure(r.path)}>
              <GearIcon />
            </button>
            <button className="repo-add" title={`New workspace in ${r.name} — right-click to pick the base branch`} aria-label={`New workspace in ${r.name}`}
              onClick={(e) => onAdd(e, r.path)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onPickBase(r.path, e.clientX, e.clientY);
              }}>
              +
            </button>
          </span>
        </div>
      ))}
    </div>
  );
}
