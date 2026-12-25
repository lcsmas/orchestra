// PROTOTYPE (throwaway): three shapes of « T'attend » in the real Sidebar. Every action is a stub in memory.
import { useState } from 'react';
import { useStore } from '../store';
import { spaceLabel } from '../../shared/space-name';
import { ageOf, settle, useProto, type Wait } from './state';

const useName = (id: string) => useStore((s) => { const w = s.workspaces.find((x) => x.id === id); return w ? spaceLabel(w) : id; });
const open = (id: string) => useStore.setState({ activeId: id } as never);
const Head = ({ n, children }: { n: number; children?: React.ReactNode }) => (
  <div className="pw-head"><span>T’attend</span><b>{n}</b>{children}</div>
);

function RowA({ w }: { w: Wait }) {
  const name = useName(w.id);
  return (
    <div className="pw-a-row">
      <button className="pw-a-open" onClick={() => open(w.id)}>
        <span className="pw-line">{w.line}</span>
        <span className="pw-sub">{name}<i>{w.doubt ? 'pas sûr' : ageOf(w.min)}</i></span>
      </button>
      <button className="pw-x" title="Rien à faire" aria-label={`Rien à faire : ${name}`} onClick={() => settle(w.id, `${name} : rien à faire`)}>✓</button>
    </div>
  );
}
function VariantA({ waits }: { waits: Wait[] }) {
  const [more, setMore] = useState(false);
  const shown = more ? waits : waits.slice(0, 5);
  return (
    <section className="pw pw-a" aria-label="T’attend">
      <Head n={waits.length} />
      {shown.map((w) => <RowA key={w.id} w={w} />)}
      {waits.length > 5 && <button className="pw-link pw-a-more" onClick={() => setMore(!more)}>{more ? 'Réduire' : `Voir les ${waits.length - 5} autres`}</button>}
    </section>
  );
}

function VariantB({ waits }: { waits: Wait[] }) {
  const [at, setAt] = useState(0);
  const [text, setText] = useState('');
  const i = Math.min(at, waits.length - 1);
  const w = waits[i];
  const name = useName(w.id);
  const send = () => { if (text.trim()) { settle(w.id, `Réponse envoyée à ${name} : « ${text.trim()} »`); setText(''); } };
  const go = (d: number) => { setAt((i + d + waits.length) % waits.length); setText(''); };
  return (
    <section className="pw pw-b" aria-label="T’attend">
      <Head n={waits.length}>
        {waits.length > 1 && <span className="pw-nav"><button onClick={() => go(-1)} aria-label="Précédente">‹</button>{i + 1}/{waits.length}<button onClick={() => go(1)} aria-label="Suivante">›</button></span>}
      </Head>
      <div className="pw-b-body">
        <button className="pw-b-name" onClick={() => open(w.id)}>{name}<i>{w.doubt ? 'pas sûr' : ageOf(w.min)}</i></button>
        <p className="pw-b-line">{w.line}</p>
        <p className="pw-b-tail">{w.tail}</p>
        <textarea rows={2} value={text} placeholder="Ta réponse" aria-label={`Répondre à ${name}`} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <div className="pw-b-acts">
          <button className="pw-b-send" disabled={!text.trim()} onClick={send}>Envoyer</button>
          <button className="pw-link" onClick={() => settle(w.id, `${name} : rien à faire`)}>Rien à faire</button>
        </div>
      </div>
    </section>
  );
}

function VariantC({ waits }: { waits: Wait[] }) {
  const active = useStore((s) => s.activeId);
  const next = () => {
    const w = waits[(waits.findIndex((x) => x.id === active) + 1) % waits.length];
    open(w.id);
    document.querySelector(`[data-wait="${w.id}"]`)?.scrollIntoView({ block: 'center' });
  };
  return (
    <button className="pw-c-bar" onClick={next}>
      <span>{waits.length === 1 ? '1 agent t’attend' : `${waits.length} agents t’attendent`}</span><b>Suivant ↓</b>
    </button>
  );
}

export function ProtoWaiting() {
  const p = useProto();
  if (!p?.waits.length) return null;
  return p.variant === 'A' ? <VariantA waits={p.waits} /> : p.variant === 'B' ? <VariantB waits={p.waits} /> : <VariantC waits={p.waits} />;
}

/** Variant C: the wait, under the row's name. */
export function ProtoWaitLine({ id }: { id: string }) {
  const p = useProto();
  const w = p?.variant === 'C' ? p.waits.find((x) => x.id === id) : undefined;
  if (!w) return null;
  return (
    <div className="pw-c-line" data-wait={id}>
      <span>{w.line}</span><i>{w.doubt ? 'pas sûr' : ageOf(w.min)}</i>
      <button className="pw-x" title="Rien à faire" aria-label="Rien à faire" onClick={(e) => { e.stopPropagation(); settle(id, 'Rien à faire'); }}>✓</button>
    </div>
  );
}
