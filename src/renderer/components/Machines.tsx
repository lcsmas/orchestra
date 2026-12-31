import { useEffect, useState } from 'react';
import { useStore } from '../store';
import { bannerCopy } from '../../shared/machines';

/** The mark of a workspace or a repository that lives on a Remote machine; nothing for the Local one. */
export function MachineMark({ machine }: { machine?: string }) {
  const down = useStore((s) => !!machine && s.machines.find((m) => m.name === machine)?.state !== 'up');
  if (!machine) return null;
  return (
    <span className={`machine-mark${down ? ' down' : ''}`} data-machine={machine} title={down ? `${machine} : injoignable` : `Sur la machine ${machine}`}>
      {machine}
    </span>
  );
}

/** One line per Remote machine that is unreachable, or that runs another version than this app. */
export function MachinesBanner() {
  const machines = useStore((s) => s.machines);
  const [version, setVersion] = useState('');
  useEffect(() => void window.orchestra.getAppVersion().then(setVersion).catch(() => {}), []);
  return (
    <>
      {machines.map((m) => {
        const copy = bannerCopy(m, version);
        if (!copy) return null;
        return (
          <div key={m.name} className={`memory-banner ${copy.tone}`} role="status" aria-live="polite" data-kind="machine" data-machine={m.name} data-state={m.state}>
            <span className="memory-banner-ico" aria-hidden="true">!</span>
            <span className="memory-banner-text">
              <span className="memory-banner-title">
                <strong>{copy.title}</strong>
              </span>
              <span className="memory-banner-sub">{copy.sub}</span>
            </span>
          </div>
        );
      })}
    </>
  );
}
