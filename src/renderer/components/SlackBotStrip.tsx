import { useEffect, useState } from 'react';
import type { SlackBotSettingsView } from '../../shared/slack-bot';
import { slackStripCopy } from '../../shared/slack-state';
import { alsoPrivateText, countText, NO_DIRECT_MESSAGES_TEXT, placeText, sinceText, whoText } from '../../shared/slack-listening-view';
import { spaceLabel } from '../../shared/space-name';
import { useStore } from '../store';
import { SlackLogo } from './SlackLogo';
import { StopSlackListening, useNow } from './SlackListenings';

const POLL_MS = 5000;

/** Bot slack status in the sidebar (prototype verdict B, 2026-12-18): a strip above the footer while the feature is on —
 *  « Slack connecté · dernière il y a 5 min », red with the host's reason when down. A click opens Settings > Bot Slack.
 *  With open écoutes (#1079) it counts those of every agent and unfolds (folded by default) into a list with a Stop each; Réglages still opens Settings. */
export function SlackBotStrip({ onOpen }: { onOpen: () => void }) {
  const [view, setView] = useState<SlackBotSettingsView | null>(null);
  const [failures, setFailures] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      if (document.hidden) return;
      try {
        const v = await window.orchestra.slackBot();
        if (!alive) return;
        setView(v);
        setFailures(0);
      } catch {
        if (alive) setFailures((n) => n + 1);
      }
      if (alive) setNow(Date.now());
    };
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  const ecoutes = useStore((s) => s.slackEcoutes);
  const workspaces = useStore((s) => s.workspaces);
  const [open, setOpen] = useState(false);
  const clock = useNow(open);
  const copy = slackStripCopy(view, now, failures >= 3);
  const list = ecoutes?.ecoutes ?? [];
  if (list.length === 0) {
    if (!copy) return null;
    return (
      <button className={`slack-bot-strip ${copy.tone}`} data-slack-strip={copy.tone} onClick={onOpen} title={copy.detail ? `${copy.label} — ${copy.detail}` : copy.label}>
        <span className="slack-bot-strip-dot" aria-hidden="true" />
        <span className="slack-bot-strip-label">{copy.label}</span>
        {copy.detail && <span className="slack-bot-strip-detail">{copy.detail}</span>}
      </button>
    );
  }
  // Écoutes exist even with the feature off: nothing hears them, so the strip stays, red.
  // The host's pushed `down` rules (the row and composer marks follow it at once); the 5 s poll only adds its own « unreadable ».
  const down = !!ecoutes?.down || failures >= 3;
  const label = !down ? 'Slack connecté' : (copy?.tone === 'bad' ? copy.label : 'Slack déconnecté');
  return (
    <div className={`se-fleet${down ? ' bad' : ''}`} data-slack-strip={down ? 'bad' : 'ok'}>
      <div className="se-fleet-head">
        <button type="button" className="se-fleet-toggle" aria-expanded={open} data-se-toggle="1" onClick={() => setOpen((o) => !o)} title={copy?.detail ? `${label} — ${copy.detail}` : label}>
          <span className="slack-bot-strip-dot" aria-hidden="true" />
          <span className="slack-bot-strip-label">{label}</span>
          <span className="se-fleet-count" data-se-count={list.length}>
            {countText(list.length)} <span aria-hidden="true">{open ? '▾' : '▴'}</span>
          </span>
        </button>
        <button type="button" className="se-fleet-settings" data-se-settings="1" onClick={onOpen} title="Réglages du bot Slack">
          Réglages
        </button>
      </div>
      {open && (
        <>
          {down && <div className="se-fleet-note">Rien n’est entendu pour l’instant.</div>}
          {ecoutes?.noDirectMessages && <div className="se-fleet-note se-info" data-se-no-dm="1">{NO_DIRECT_MESSAGES_TEXT}</div>}
          <div className="se-fleet-list" role="list" aria-label="Écoutes Slack">
            {list.map((e) => {
              const w = workspaces.find((x) => x.id === e.workspaceId);
              const name = w ? spaceLabel(w) : e.workspaceId;
              const detail = `attend ${whoText(e)} · ${placeText(e)}${alsoPrivateText(!!ecoutes?.noDirectMessages)} · ${sinceText(e.openedAt, clock)}`;
              return (
                <div className="se-fleet-row" role="listitem" key={e.id} data-se-item={e.id}>
                  <SlackLogo down={down} />
                  <div className="se-fleet-what" title={`${name} — ${detail}`}>
                    <div className="se-l1">{name}</div>
                    <div className="se-l2">{detail}</div>
                  </div>
                  <StopSlackListening ecoute={e} />
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
