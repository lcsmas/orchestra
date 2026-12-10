import { useStore } from '../store';

/** #457 — shown while the app is attached to the daemon and the link is down (reconnecting: the app retries by itself) or refused (another Orchestra window holds the daemon). Hidden while attached and when the app hosts the fleet itself. */
export function HostLinkBanner() {
  const link = useStore((s) => s.hostLink);
  if (!link || link.state === 'attached' || link.state === 'closed') return null;
  const refused = link.state === 'refused';
  return (
    <div className={`memory-banner ${refused ? 'crit' : 'warn'}`} role="status" aria-live="polite" data-kind="host-link" data-state={link.state}>
      <span className="memory-banner-ico" aria-hidden="true">{refused ? '⏸' : '!'}</span>
      <span className="memory-banner-text">
        <span className="memory-banner-title">
          <strong>{refused ? 'Daemon occupé' : 'Daemon injoignable'}</strong>
          {refused ? ' — une autre fenêtre Orchestra est déjà attachée' : ' — reconnexion automatique'}
        </span>
        <span className="memory-banner-sub">{refused ? link.message : 'Les agents continuent de tourner ; cette fenêtre se rafraîchit toute seule dès que le daemon répond.'}</span>
      </span>
    </div>
  );
}
