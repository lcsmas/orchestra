// #1079 — the écoutes Slack as the human sees them (prototype verdict D): the logo on a listening agent's row with a read-only bubble, and the strip above its composer
// with a link and Stop per écoute. Every piece reads the ONE store slice `slackEcoutes`, pushed by the host; Stop only asks the host, the push removes the line.
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useStore } from '../store';
import { alsoPrivateText, markLabel, NO_DIRECT_MESSAGES_TEXT, placeText, sinceText, whoText, type SlackListeningView } from '../../shared/slack-listening-view';
import { SlackLogo } from './SlackLogo';

/** The wall clock while something on screen shows « depuis … ». */
export function useNow(live: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [live]);
  return now;
}

const NONE: SlackListeningView[] = [];

/** This workspace's écoutes; the same array until the host pushes another snapshot. */
export function useSlackListeningsOf(wsId: string): { list: SlackListeningView[]; down: boolean; noDirect: boolean } {
  const snapshot = useStore((s) => s.slackEcoutes);
  const list = snapshot?.ecoutes.filter((e) => e.workspaceId === wsId) ?? NONE;
  return { list, down: !!snapshot?.down, noDirect: !!snapshot?.noDirectMessages };
}

export function StopSlackListening({ ecoute }: { ecoute: SlackListeningView }) {
  const [stopping, setStopping] = useState(false);
  const stop = (): void => {
    setStopping(true);
    window.orchestra.stopSlackEcoute(ecoute.id).then(
      (ok) => ok || setStopping(false),
      () => setStopping(false),
    );
  };
  return (
    <button type="button" className="se-stop" disabled={stopping} data-se-stop={ecoute.id} aria-label={`Arrêter l’écoute de ${whoText(ecoute)}`} onClick={stop}>
      {stopping ? 'Arrêt…' : 'Arrêter'}
    </button>
  );
}

const DOWN_TEXT = 'Slack est coupé : rien n’est entendu pour l’instant.';

/** The row's mark: the Slack logo, a count above one, and on hover or focus a read-only bubble. */
export function SlackListeningMark({ wsId }: { wsId: string }) {
  const { list, down, noDirect } = useSlackListeningsOf(wsId);
  const ref = useRef<HTMLSpanElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const bubbleId = useId();
  const now = useNow(!!at);
  // The mark leaves without a mouseleave when its last écoute closes: a later one must not come up with the bubble open.
  const none = list.length === 0;
  useEffect(() => { if (none) setAt(null); }, [none]);
  if (none) return null;
  const show = (): void => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setAt({ left: Math.min(r.right + 10, window.innerWidth - 312), top: Math.max(8, Math.min(r.top - 6, window.innerHeight - 40 - list.length * 62)) });
  };
  const hide = (): void => setAt(null);
  return (
    <span
      ref={ref}
      className={`se-mark${down ? ' se-down' : ''}`}
      tabIndex={0}
      role="img"
      aria-label={markLabel(list, down)}
      aria-describedby={at ? bubbleId : undefined}
      // The row's own tooltip would cover the bubble.
      title=""
      data-se-mark={wsId}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      onKeyDown={(e) => e.key === 'Escape' && hide()}
    >
      <SlackLogo down={down} />
      {list.length > 1 && <span className="se-count">{list.length}</span>}
      {at &&
        createPortal(
          <div className="se-bubble" role="tooltip" id={bubbleId} style={{ left: at.left, top: at.top }}>
            {down && <div className="se-error">{DOWN_TEXT}</div>}
            {list.map((e) => (
              <div className="se-item" key={e.id} data-se-item={e.id}>
                <div>
                  Attend <span className="se-who">{whoText(e)}</span>
                </div>
                <div className="se-where">dans {placeText(e)}{alsoPrivateText(noDirect)}</div>
                <div className="se-since">{sinceText(e.openedAt, now)}</div>
              </div>
            ))}
            {noDirect && <div className="se-since" data-se-no-dm="1">{NO_DIRECT_MESSAGES_TEXT}</div>}
          </div>,
          document.body,
        )}
    </span>
  );
}

/** Above the composer: one line per écoute — who, where (a link to the thread), since when, Stop. */
export function SlackListeningStrip({ workspaceId }: { workspaceId: string }) {
  const { list, down, noDirect } = useSlackListeningsOf(workspaceId);
  const now = useNow(list.length > 0);
  if (list.length === 0) return null;
  return (
    <div className={`se-strip${down ? ' se-down' : ''}`} role="region" aria-label="Écoutes Slack" data-se-strip={down ? 'down' : 'ok'}>
      {list.map((e) => (
        <div className="se-line" key={e.id} data-se-item={e.id}>
          <SlackLogo down={down} />
          <span className="se-text">
            {down && <span className="se-error">Slack coupé · </span>}
            Attend <span className="se-who">{whoText(e)}</span>{' '}
            <span className="se-where">
              dans{' '}
              <a
                className="se-link"
                href={e.link}
                onClick={(ev) => {
                  ev.preventDefault();
                  void window.orchestra.openExternal(e.link);
                }}
              >
                {placeText(e)}
              </a>
              {alsoPrivateText(noDirect)}
            </span>
          </span>
          <span className="se-since">{sinceText(e.openedAt, now)}</span>
          <StopSlackListening ecoute={e} />
        </div>
      ))}
      {noDirect && <div className="se-line se-since" data-se-no-dm="1">{NO_DIRECT_MESSAGES_TEXT}</div>}
    </div>
  );
}
