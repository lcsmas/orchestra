import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { GearIcon } from './icons';
import { useStore } from '../store';
import { SOUNDS, getSelectedSoundId } from '../chime';
import { useSidebarDensity } from '../sidebar-density';
import { readVoiceDictionary } from '../voice-dictionary';
import { countSwitchesOn } from '../../shared/bus-switches';
import { shortModel } from '../../shared/dario-pool';
import { SETTINGS_GROUPS, countLabel, linearKeyLabel, onOff, type SettingId } from '../settings-menu';
import { AccesMobileSettings } from './AccesMobileSettings';
import { AccountsSettings } from './AccountsSettings';
import { BlocHtmlSettings } from './BlocHtmlSettings';
import { BrowserSettings } from './BrowserSettings';
import { BusSwitchSettings } from './BusSwitchSettings';
import { LinearSettings } from './LinearSettings';
import { MemoryGuardSettings } from './MemoryGuardSettings';
import { ModelDefaultsSettings } from './ModelDefaultsSettings';
import { SidebarAppearanceSettings } from './SidebarAppearanceSettings';
import { SlackBotSettings } from './SlackBotSettings';
import { SoundSettings } from './SoundSettings';
import { AsleepWaveSettings } from './AsleepWaveSettings';
import { VoiceDictionarySettings } from './VoiceDictionarySettings';
import { WaitJudgeSettings } from './WaitJudgeSettings';

type Values = Partial<Record<SettingId, string>>;

/** What the host holds, read each time the menu opens. A failed read leaves its value blank: never a guessed state. */
const HOST_VALUES: Partial<Record<SettingId, () => Promise<string>>> = {
  models: () => window.orchestra.modelDefaults().then((d) => shortModel(d.workspace)),
  accounts: () => window.orchestra.listAccounts().then((a) => countLabel(a.length, 'account')),
  waits: () => window.orchestra.waitJudgeEnabled().then(onOff),
  'bloc-html': () => window.orchestra.blocHtmlEnabled().then(onOff),
  mobile: () => window.orchestra.accesMobile().then((v) => onOff(v.settings.enabled)),
  slack: () => window.orchestra.slackBot().then((v) => onOff(v.settings.enabled)),
  linear: () => window.orchestra.getLinearKeySource().then(linearKeyLabel),
  browser: () => window.orchestra.browserProfiles().then((p) => countLabel(p.length, 'profile')),
  memory: () => window.orchestra.memoryGuard().then((v) => `${v.settings.admissionGb} GB`),
  vague: () => window.orchestra.vagueDelays().then((d) => `${d.asleepMin} min`),
  bus: () => window.orchestra.busSwitches().then((s) => { const { on, total } = countSwitchesOn(s); return `${on} of ${total} on`; }),
};

/** The header's gear: every setting in one menu, each with its current value. Picking one opens its own dialog. */
export function SettingsMenu({ onPick }: { onPick: (id: SettingId) => void }) {
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState<Values>({});
  const density = useSidebarDensity();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setHost({});
    for (const [id, read] of Object.entries(HOST_VALUES)) {
      void read().then((v) => { if (!cancelled) setHost((h) => ({ ...h, [id]: v })); }).catch(() => {});
    }
    menu.current?.querySelector('button')?.focus();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setOpen(false); button.current?.focus(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = [...(menu.current?.querySelectorAll('button') ?? [])];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      e.preventDefault();
      items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      cancelled = true;
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const values: Values = open
    ? {
        ...host,
        appearance: `${density.font}px`,
        sound: SOUNDS.find((s) => s.id === getSelectedSoundId())?.name,
        voice: countLabel(readVoiceDictionary().length, 'word'),
      }
    : {};
  return (
    <>
      <button
        ref={button}
        className="header-icon-btn settings-btn"
        onClick={() => setOpen((v) => !v)}
        title="Settings"
        aria-label="Settings"
        aria-haspopup="menu"
        aria-expanded={open}
        data-settings-open
      >
        <GearIcon />
      </button>
      {open && createPortal(
        <div ref={menu} className="settings-menu" role="menu" aria-label="Settings" style={{ top: (button.current?.getBoundingClientRect().bottom ?? 40) + 6 }}>
          {SETTINGS_GROUPS.map((g) => (
            <div key={g.name} role="group" aria-label={g.name}>
              <div className="settings-menu-group">{g.name}</div>
              {g.items.map((it) => (
                <button key={it.id} role="menuitem" className="settings-menu-item" data-setting={it.id} onClick={() => { setOpen(false); onPick(it.id); }}>
                  <span>{it.label}</span>
                  <small>{values[it.id] ?? ''}</small>
                </button>
              ))}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}

interface DialogProps {
  id: SettingId;
  onClose: () => void;
  /** #762: the account whose login terminal the host asked to open. */
  autoLoginId: string | null;
  onLinearChanged: () => void;
}

export function SettingsDialog({ id, onClose, autoLoginId, onLinearChanged }: DialogProps) {
  const activeId = useStore((s) => s.activeId);
  const dialogs: Record<SettingId, () => ReactNode> = {
    appearance: () => <SidebarAppearanceSettings onClose={onClose} />,
    sound: () => <SoundSettings onClose={onClose} />,
    voice: () => <VoiceDictionarySettings onClose={onClose} />,
    models: () => <ModelDefaultsSettings workspaceId={activeId ?? undefined} onClose={onClose} />,
    accounts: () => <AccountsSettings autoLoginId={autoLoginId} onClose={onClose} />,
    waits: () => <WaitJudgeSettings onClose={onClose} />,
    'bloc-html': () => <BlocHtmlSettings onClose={onClose} />,
    mobile: () => <AccesMobileSettings onClose={onClose} />,
    slack: () => <SlackBotSettings onClose={onClose} />,
    linear: () => <LinearSettings onClose={onClose} onChanged={onLinearChanged} />,
    browser: () => <BrowserSettings onClose={onClose} />,
    memory: () => <MemoryGuardSettings onClose={onClose} />,
    vague: () => <AsleepWaveSettings onClose={onClose} />,
    bus: () => <BusSwitchSettings onClose={onClose} />,
  };
  return <>{dialogs[id]()}</>;
}
