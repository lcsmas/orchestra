// PROTOTYPE (throwaway): the three homes for the settings. Buttons are portalled into the real sidebar; Diff / Run / nvim are hidden by CSS.
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { GearIcon } from '../components/icons';
import { HelpIcon } from '../components/Help';
import { useStore } from '../store';
import { SidebarAppearanceSettings } from '../components/SidebarAppearanceSettings';
import { SoundSettings } from '../components/SoundSettings';
import { VoiceDictionarySettings } from '../components/VoiceDictionarySettings';
import { ModelDefaultsSettings } from '../components/ModelDefaultsSettings';
import { AccountsSettings } from '../components/AccountsSettings';
import { WaitJudgeSettings } from '../components/WaitJudgeSettings';
import { BlocHtmlSettings } from '../components/BlocHtmlSettings';
import { AccesMobileSettings } from '../components/AccesMobileSettings';
import { SlackBotSettings } from '../components/SlackBotSettings';
import { LinearSettings } from '../components/LinearSettings';
import { BrowserSettings } from '../components/BrowserSettings';
import { MemoryGuardSettings } from '../components/MemoryGuardSettings';
import { VagueEndormieSettings } from '../components/VagueEndormieSettings';
import { BusSwitchSettings } from '../components/BusSwitchSettings';

type Section = { id: string; name: string; now: string; words: string; Panel: ComponentType<{ onClose: () => void }> };
const s = (id: string, name: string, now: string, words: string, Panel: unknown): Section => ({ id, name, now, words, Panel: Panel as Section['Panel'] });
const GROUPS: { name: string; items: Section[] }[] = [
  { name: 'Général', items: [
    s('apparence', 'Apparence', '11,5 px', 'taille texte police densité largeur', SidebarAppearanceSettings),
    s('son', 'Son', 'Carillon', 'notification bruit alerte', SoundSettings),
    s('dictee', 'Dictionnaire vocal', '0 mot', 'dictée micro voix', VoiceDictionarySettings),
  ] },
  { name: 'Agents', items: [
    s('modeles', 'Modèles et effort', 'Opus 5.6', 'model opus sonnet défaut', ModelDefaultsSettings),
    s('comptes', 'Comptes Claude', '1 compte', 'login account clé api usage', AccountsSettings),
    s('attend', 'T’attend', 'Activé', 'attente juge question', WaitJudgeSettings),
    s('bloc', 'Bloc HTML', 'Activé', 'rendu réponse', BlocHtmlSettings),
  ] },
  { name: 'Connexions', items: [
    s('mobile', 'Accès mobile', 'Coupé', 'téléphone tailscale qr', AccesMobileSettings),
    s('slack', 'Bot Slack', 'Coupé', 'mention token', SlackBotSettings),
    s('linear', 'Linear', 'Clé enregistrée', 'ticket clé api', LinearSettings),
    s('navigateur', 'Profils navigateur', '1 profil', 'browser session chrome', BrowserSettings),
  ] },
  { name: 'Flotte', items: [
    s('memoire', 'Mémoire', '6 Go', 'garde pause ram seuil', MemoryGuardSettings),
    s('vague', 'Vague endormie', '10 min', 'relance délai', VagueEndormieSettings),
    s('bus', 'Mécanismes du bus', '6 sur 9', 'switch fleet', BusSwitchSettings),
  ] },
];
const ALL = GROUPS.flatMap((g) => g.items);
const VARIANTS = [
  { key: '0', name: 'Aujourd’hui', note: '14 icônes à gauche, Agent / Run / Diff et nvim à droite.' },
  { key: 'A', name: 'Page Réglages', note: 'Un ⚙ en haut ouvre une page pleine : sections à gauche, réglage à droite.' },
  { key: 'B', name: 'Menu ⚙', note: 'Un ⚙ ouvre un menu avec la valeur actuelle de chacun. Les fenêtres restent celles d’aujourd’hui.' },
  { key: 'C', name: 'Tiroir', note: 'Rien en haut sauf New. Réglages en bas à gauche, tiroir avec recherche, la conversation reste visible.' },
] as const;

const param = (k: string) => new URLSearchParams(location.search).get(k);
function setParam(k: string, v: string | null) {
  const u = new URL(location.href);
  if (v === null) u.searchParams.delete(k); else u.searchParams.set(k, v);
  history.replaceState(null, '', u);
}
const Into = ({ sel, children }: { sel: string; children: ReactNode }) => {
  const el = document.querySelector(sel);
  return el ? createPortal(children, el) : null;
};
/** The real panel, mounted inside #proto-slot (see the vite plugin): waits one render so the slot exists. */
function Slot({ section, onClose }: { section: Section; onClose: () => void }) {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return <div className="pr-slot"><div id="proto-slot" />{ready && <section.Panel onClose={onClose} />}</div>;
}
function HeaderButtons({ onGear, open }: { onGear: () => void; open: boolean }) {
  const setHelpOpen = useStore((st) => st.setHelpOpen);
  return (
    <span className="pr-head">
      <button className="header-icon-btn pr" title="Aide" aria-label="Aide" onClick={() => setHelpOpen(true)}><HelpIcon /></button>
      <button className="header-icon-btn pr pr-gear" title="Réglages" aria-label="Réglages" aria-expanded={open} onClick={onGear}><GearIcon /></button>
    </span>
  );
}

function VariantA() {
  const [id, setId] = useState<string | null>(param('section'));
  const pick = (v: string | null) => { setParam('section', v); setId(v); };
  const cur = ALL.find((x) => x.id === id);
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if (e.key === 'Escape') pick(null); };
    window.addEventListener('keydown', f);
    return () => window.removeEventListener('keydown', f);
  }, []);
  return (
    <>
      <Into sel=".sidebar-header-actions"><HeaderButtons open={!!cur} onGear={() => pick(cur ? null : 'apparence')} /></Into>
      {cur && (
        <Into sel=".main">
          <div className="pr-page" role="dialog" aria-label="Réglages">
            <nav className="pr-nav">
              <button className="pr-back" onClick={() => pick(null)}>← Retour</button>
              {GROUPS.map((g) => (
                <div key={g.name}>
                  <div className="pr-group">{g.name}</div>
                  {g.items.map((x) => <button key={x.id} className="pr-link" aria-current={x.id === id} onClick={() => pick(x.id)}>{x.name}</button>)}
                </div>
              ))}
            </nav>
            <div className="pr-body"><Slot key={cur.id} section={cur} onClose={() => pick(null)} /></div>
          </div>
        </Into>
      )}
    </>
  );
}

function VariantB() {
  const [menu, setMenu] = useState(param('menu') === '1');
  const [cur, setCur] = useState<Section | null>(null);
  useEffect(() => {
    const f = (e: Event) => { if (!(e.target as HTMLElement).closest('.pr-menu, .pr-gear')) setMenu(false); };
    window.addEventListener('mousedown', f);
    return () => window.removeEventListener('mousedown', f);
  }, []);
  return (
    <>
      <Into sel=".sidebar-header-actions"><HeaderButtons open={menu} onGear={() => setMenu((v) => !v)} /></Into>
      {menu && (
        <div className="pr-menu" role="menu" aria-label="Réglages">
          {GROUPS.map((g) => (
            <div key={g.name} className="pr-menu-group">
              <div className="pr-group">{g.name}</div>
              {g.items.map((x) => (
                <button key={x.id} role="menuitem" className="pr-link" onClick={() => { setMenu(false); setCur(x); }}><span>{x.name}</span><small>{x.now}</small></button>
              ))}
            </div>
          ))}
        </div>
      )}
      {cur && <cur.Panel onClose={() => setCur(null)} />}
    </>
  );
}

function VariantC() {
  const [open, setOpen] = useState(param('section') !== null);
  const [id, setId] = useState<string | null>(param('section'));
  const [q, setQ] = useState('');
  const [more, setMore] = useState(false);
  const setHelpOpen = useStore((st) => st.setHelpOpen);
  const pick = (v: string | null) => { setParam('section', v); setId(v); };
  const click = (sel: string) => { setMore(false); document.querySelector<HTMLButtonElement>(sel)?.click(); };
  const hit = (x: Section) => `${x.name} ${x.words}`.toLowerCase().includes(q.trim().toLowerCase());
  return (
    <>
      <Into sel=".sidebar-footer">
        <span className="pr-foot">
          <button className="pr-foot-btn" aria-expanded={open} onClick={() => { setOpen((v) => !v); pick(null); }}><GearIcon /> Réglages</button>
          <button className="sidebar-footer-link" title="Aide" aria-label="Aide" onClick={() => setHelpOpen(true)}><HelpIcon size={14} /></button>
        </span>
      </Into>
      <Into sel=".toolbar">
        <span className="pr-more">
          <button className="header-icon-btn pr" title="Plus" aria-label="Plus" aria-expanded={more} onClick={() => setMore((v) => !v)}>⋯</button>
          {more && (
            <span className="pr-more-menu" role="menu">
              <button role="menuitem" className="pr-link" onClick={() => click('.pane-toggle[aria-label$="browser pane"]')}>Navigateur</button>
              <button role="menuitem" className="pr-link" onClick={() => click('.restart-btn')}>Redémarrer l’agent</button>
            </span>
          )}
        </span>
      </Into>
      {open && (
        <aside className="pr-drawer" aria-label="Réglages">
          <div className="pr-drawer-head"><b>Réglages</b><button className="icon-btn" aria-label="Fermer" onClick={() => { setOpen(false); pick(null); }}>×</button></div>
          <input className="pr-search" autoFocus placeholder="Chercher un réglage" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="pr-drawer-list">
            {ALL.filter(hit).map((x) => (
              <div key={x.id} className="pr-acc" data-open={x.id === id}>
                <button className="pr-link" aria-expanded={x.id === id} onClick={() => pick(x.id === id ? null : x.id)}><span>{x.name}</span><small>{x.now}</small></button>
                {x.id === id && <Slot section={x} onClose={() => pick(null)} />}
              </div>
            ))}
            {!ALL.some(hit) && <p className="pr-none">Aucun réglage pour « {q} ».</p>}
          </div>
        </aside>
      )}
    </>
  );
}

export function Reglages() {
  const [v, setV] = useState(() => (VARIANTS.some((x) => x.key === param('variant')) ? param('variant')! : 'A'));
  const i = VARIANTS.findIndex((x) => x.key === v);
  const go = (d: number) => {
    const next = VARIANTS[(i + d + VARIANTS.length) % VARIANTS.length].key;
    setParam('variant', next); setParam('section', null); setParam('menu', null); setV(next);
  };
  document.documentElement.dataset.proto = v;
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest?.('input, textarea, select, [contenteditable]')) return;
      if (e.key === 'ArrowLeft') go(-1);
      if (e.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', f);
    return () => window.removeEventListener('keydown', f);
  });
  return (
    <>
      {v === 'A' && <VariantA />}
      {v === 'B' && <VariantB />}
      {v === 'C' && <VariantC />}
      <div className="pr-switcher">
        <button onClick={() => go(-1)} aria-label="Variante précédente">←</button>
        <div><b>{v} — {VARIANTS[i].name}</b><small>{VARIANTS[i].note}</small></div>
        <button onClick={() => go(1)} aria-label="Variante suivante">→</button>
      </div>
    </>
  );
}
