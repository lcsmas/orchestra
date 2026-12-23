// PROTOTYPE (throwaway): three variants of a sidebar row's right side. `slot` = where the Sidebar mounts it.
import type { Workspace } from '../../shared/types';
import { useStore } from '../store';
import { runningScripts } from '../../shared/background-scripts';
import { ticketText } from '../../shared/space-name';
import { useProto } from './variant';

interface Info { ticket?: string; scripts: number; push: number; add: number; del: number }
const short = (n: number) => (n < 1000 ? String(n) : `${(n / 1000).toFixed(1).replace('.', ',').replace(',0', '')}k`);
const s = (n: number) => (n > 1 ? 's' : '');

function VariantA({ i }: { i: Info }) {
  return (
    <span className="pr-a">
      <span className="pr-scripts" title={`${i.scripts} script${s(i.scripts)} en arrière-plan`}>{i.scripts > 0 && <>›_{i.scripts > 1 && i.scripts}</>}</span>
      <span className="pr-push" title={`${i.push} commit${s(i.push)} à pousser`}>{i.push > 0 && `↑${i.push}`}</span>
      <span className="pr-add">{i.add > 0 && `+${short(i.add)}`}</span>
      <span className="pr-del">{i.del > 0 && `−${short(i.del)}`}</span>
      <span className="pr-ticket">{i.ticket}</span>
    </span>
  );
}

/** A failing CI takes the figures' place: it is the one thing to look at. */
function VariantLight({ i, ci, minus }: { i: Info; ci: boolean; minus: boolean }) {
  const tip = [`+${i.add} −${i.del}`, i.push > 0 && `${i.push} commit${s(i.push)} à pousser`, i.scripts > 0 && `${i.scripts} script${s(i.scripts)} en arrière-plan`].filter(Boolean).join('\n');
  return (
    <span className={`pr-a ${ci ? 'pr-ci' : minus ? 'pr-a3' : 'pr-a2'}`} title={tip}>
      {!ci && !minus && <span className="pr-push">{i.push > 0 && '↑'}</span>}
      {!ci && <span className="pr-add">{i.add > 0 && `+${short(i.add)}`}</span>}
      {!ci && minus && <span className="pr-del">{i.del > 0 && `−${short(i.del)}`}</span>}
      <span className="pr-ticket">{i.ticket}</span>
    </span>
  );
}

function VariantA4({ i }: { i: Info }) {
  return (
    <span className="pr-a pr-a4">
      <span className="pr-scripts" title={`${i.scripts} script${s(i.scripts)} en arrière-plan`}>{i.scripts > 0 && <><b>›_</b> {i.scripts}</>}</span>
      <span className="pr-ticket">{i.ticket}</span>
    </span>
  );
}

function VariantB({ i }: { i: Info }) {
  return (
    <span className="pr-b">
      <span className="pr-more">
        {i.scripts > 0 && <span>›_ {i.scripts}</span>}
        {i.push > 0 && <span>↑{i.push}</span>}
        {i.add + i.del > 0 && <span><b className="pr-add">+{short(i.add)}</b> <b className="pr-del">−{short(i.del)}</b></span>}
      </span>
      <span className="pr-ticket">{i.ticket}</span>
    </span>
  );
}

function VariantC({ i }: { i: Info }) {
  const parts = [
    i.ticket,
    i.add + i.del > 0 && `+${short(i.add)} −${short(i.del)}`,
    i.push > 0 && `${i.push} à pousser`,
    i.scripts > 0 && `${i.scripts} script${s(i.scripts)}`,
  ].filter(Boolean);
  return parts.length ? <div className="pr-c">{parts.join('  ·  ')}</div> : null;
}

export function ProtoRowRight({ w, slot, headed }: { w: Workspace; slot: 'end' | 'below'; headed?: boolean }) {
  const p = useProto();
  const stats = useStore((st) => st.stats[w.id]);
  const scripts = useStore((st) => runningScripts(st.agentSessions[w.id]?.tasks).length);
  const ci = useStore((st) => st.checks[w.id]?.state === 'fail');
  if (!p || p.variant === '0') return null;
  const i: Info = { ticket: w.ticket && !headed ? ticketText(w.ticket) : undefined, scripts, push: w.unpushedAhead ?? 0, add: stats?.additions ?? 0, del: stats?.deletions ?? 0 };
  if (slot === 'below') return p.variant === 'C' ? <VariantC i={i} /> : null;
  if (p.variant === 'A2' || p.variant === 'A3') return <VariantLight i={i} ci={ci} minus={p.variant === 'A3'} />;
  if (p.variant === 'A4') return <VariantA4 i={i} />;
  return p.variant === 'A' ? <VariantA i={i} /> : p.variant === 'B' ? <VariantB i={i} /> : null;
}
