// PROTOTYPE (throwaway): the three treatments of repos whose sidebar section has no row.
import React, { useState } from 'react';

export interface EmptyRepo { path: string; name: string; color: string; elsewhere: number }
interface Props { repos: EmptyRepo[]; onAdd: (e: React.MouseEvent, path: string) => void }
const tip = (r: EmptyRepo) =>
  r.elsewhere ? `${r.elsewhere} agent${r.elsewhere > 1 ? 's' : ''} on this repo, shown under their parent in another section` : 'No agent on this repo';

/** A — one folded line; opens into tight rows. */
export function VariantA({ repos, onAdd }: Props) {
  const [open, setOpen] = useState(false);
  if (!repos.length) return null;
  return (
    <div className="er-a">
      <button className="er-a-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`caret ${open ? 'open' : ''}`}>▸</span>
        {repos.length} other repo{repos.length > 1 ? 's' : ''}
        {!open && <span className="er-dots">{repos.map((r) => <i key={r.path} style={{ background: r.color }} />)}</span>}
      </button>
      {open && repos.map((r) => (
        <div key={r.path} className="er-a-row" title={tip(r)}>
          <span style={{ color: r.color }}>{r.name}</span>
          {r.elsewhere > 0 && <small>{r.elsewhere} nested</small>}
          <button className="repo-add" aria-label={`New workspace in ${r.name}`} onClick={(e) => onAdd(e, r.path)}>+</button>
        </div>
      ))}
    </div>
  );
}

/** B — every name visible, as chips that start an agent. */
export function VariantB({ repos, onAdd }: Props) {
  if (!repos.length) return null;
  return (
    <div className="er-b">
      {repos.map((r) => (
        <button key={r.path} title={`${tip(r)} — click to start one`} onClick={(e) => onAdd(e, r.path)}>
          <span className="er-plus">+</span>
          <span style={{ color: r.color }}>{r.name}</span>
          {r.elsewhere > 0 && <small>{r.elsewhere}</small>}
        </button>
      ))}
    </div>
  );
}

/** C — nothing in the list; these entries go in the "+ New" menu. */
export function VariantCMenu({ repos, onAdd }: Props) {
  if (!repos.length) return null;
  return (
    <div className="er-c">
      <div className="er-c-head">Repos not in the sidebar</div>
      {repos.map((r) => (
        <button key={r.path} role="menuitem" title={tip(r)} onClick={(e) => onAdd(e, r.path)}>
          <i style={{ background: r.color }} />{r.name}
          {r.elsewhere > 0 && <small>{r.elsewhere} nested</small>}
        </button>
      ))}
    </div>
  );
}
