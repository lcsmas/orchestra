// PROTOTYPE (throwaway): what a sidebar row prints as the workspace's name.
import type { Workspace } from '../../shared/types';
import { useStore } from '../store';
import { useProto, type NameInfo } from './variant';

const ROLE: Record<string, string> = { ops: 'pilote', impl: 'code', verif: 'vérifie', review: 'relit', explo: 'explore', scribe: 'note', accept: 'teste', boucle: 'boucle' };
const FAMILY: Record<string, string> = { planifie: 'organise', pilote: 'organise', code: 'code', relit: 'controle', vérifie: 'controle', teste: 'controle', explore: 'explore', boucle: 'organise' };
const branchAt = (w: Workspace, n: NameInfo | undefined, moment: number) =>
  moment >= 2 || !n?.history.length ? w.branch : n.history[Math.min(moment, n.history.length - 1)];

function VariantA({ title }: { title: string }) { return <>{title}</>; }

function VariantB({ title, now }: { title: string; now: string }) {
  return <span className="pn-b"><span>{title}</span><small>{now}</small></span>;
}

const roleOf = (w: Workspace) => (w.parentId || w.noAgent ? (w.branch.startsWith('explo-plan-') ? 'planifie' : ROLE[w.branch.split('-')[0]]) : undefined);
const ticketNo = (w: Workspace) => /-(\d{3,5})$/.exec(w.branch)?.[1];
const strip = (t: string) => t.replace(/\s*[([]?\b[A-Z]{2,5}-\d+\b[)\]]?(\s*→\s*\d+)?\s*:?\s*/g, ' ').trim() || t;

/** The rows of one ticket under one parent, for the grouped layouts; null = not a ticket row. */
function Grouped({ w, group, names }: { w: Workspace; group: number; names: Record<string, NameInfo> }) {
  const all = useStore((s) => s.workspaces);
  const activeId = useStore((s) => s.activeId);
  const setActive = useStore((s) => s.setActive);
  const no = ticketNo(w)!;
  const mates = all.filter((x) => x.parentId === w.parentId && ticketNo(x) === no && FAMILY[roleOf(x) ?? ''] !== 'organise');
  const titleOf = (x: Workspace) => strip(names[x.id]?.title || x.branch);
  const lead = mates.find((x) => roleOf(x) === 'code') ?? mates[0];
  const head = titleOf(lead);
  const first = mates[0].id === w.id;
  const ticket = /\b[A-Z]{2,5}-\d+\b/.exec(names[lead.id]?.title ?? '')?.[0] ?? `#${no}`;
  const em = (x: Workspace) => <em className={`pn-${FAMILY[roleOf(x) ?? ''] ?? 'autre'}`}>{roleOf(x)}</em>;
  if (group === 1) return <span className={`pn-c pn-g1${first ? ' pn-first' : ''}`}>{em(w)}<span>{titleOf(w)}</span>{first && <code>{ticket}</code>}</span>;
  if (group === 2) {
    if (names[lead.id]?.merged) return first ? <span className="pn-c pn-merged"><span>{head}</span><small>✓ fusionné</small><code>{ticket}</code></span> : <span className="pn-hide" />;
    const own = titleOf(w);
    const rest = own === head ? '' : own.startsWith(head) ? own.slice(head.length).replace(/^[\s,:—-]+/, '') : own;
    return <span className={`pn-c pn-g2${first ? ' pn-first' : ''}`}>{first && <strong><span>{head}</span><code>{ticket}</code></strong>}{em(w)}<span>{rest}</span></span>;
  }
  if (!first) return <span className="pn-hide" />;
  return (
    <span className="pn-g3">
      <span className="pn-c"><span>{head}</span><code>{ticket}</code></span>
      <span className="pn-steps">
        {mates.map((x) => (
          <button key={x.id} aria-pressed={x.id === activeId} title={titleOf(x)} onClick={(e) => { e.stopPropagation(); setActive(x.id); }}>
            <i className={`pn-s-${x.status}`} />{em(x)}
          </button>
        ))}
      </span>
    </span>
  );
}

function VariantC({ w, title, hideCode, color }: { w: Workspace; title: string; hideCode?: boolean; color?: boolean }) {
  const role = w.parentId || w.noAgent ? (w.branch.startsWith('explo-plan-') ? 'planifie' : ROLE[w.branch.split('-')[0]]) : undefined;
  const ticket = /\b([A-Z]{2,5}-\d+)\b/.exec(title)?.[1] ?? /-(\d{3,5})$/.exec(w.branch)?.[1]?.replace(/^/, '#');
  const clean = title.replace(/\s*[([]?\b[A-Z]{2,5}-\d+\b[)\]]?(\s*→\s*\d+)?\s*:?\s*/g, ' ').trim() || title;
  return (
    <span className="pn-c">
      {role && !(hideCode && role === 'code') && <em className={color ? `pn-${FAMILY[role] ?? 'autre'}` : undefined}>{role}</em>}
      <span>{clean}</span>
      {ticket && <code>{ticket}</code>}
    </span>
  );
}

export function ProtoName({ w }: { w: Workspace }) {
  const p = useProto();
  if (!p) return <>{w.branch}</>;
  const n = p.names[w.id];
  const branch = branchAt(w, n, p.moment);
  if (p.variant === '0') return <>{branch}</>;
  const title = n?.title || w.branch;
  if (p.moment === 0 && !w.parentId) return <i className="pn-new">Nouvel espace</i>;
  if (p.variant === 'B') return <VariantB title={title} now={p.moment < 2 ? branch : n?.now || branch} />;
  if (p.variant === 'C') return <VariantC w={w} title={title} />;
  if (p.variant === 'D') return <VariantC w={w} title={title} hideCode />;
  if (p.variant === 'E' && p.order === 2 && p.group && w.parentId && ticketNo(w) && FAMILY[roleOf(w) ?? ''] !== 'organise') return <Grouped w={w} group={p.group} names={p.names} />;
  if (p.variant === 'E') return <VariantC w={w} title={title} color />;
  return <VariantA title={title} />;
}
