import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { slackStatusCopy, type SlackStatus } from '../../shared/slack-state';

interface Props {
  onClose: () => void;
}

const POLL_MS = 2000;

/**
 * Bot Slack (#817, ADR 0015): the connection state — connected / disconnected with the reason, or off and why — and when the last demande
 * slack arrived. Read-only: the host owns the state (#813), no token ever reaches the renderer. Setup is `scripts/slack-bot-wizard.sh`.
 */
export function SlackSettings({ onClose }: Props) {
  const [status, setStatus] = useState<SlackStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [failures, setFailures] = useState(0);

  const refresh = useCallback(async () => {
    if (document.hidden) return;
    try {
      setStatus(await window.orchestra.slackStatus());
      setNow(Date.now());
      setFailures(0);
    } catch {
      setFailures((n) => n + 1); // a frozen « Connected » must not stay on screen: see `stale` below
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  const stale = failures >= 3;
  const copy = status && !stale ? slackStatusCopy(status, now) : null;
  const s = status?.view.settings;

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal sound-settings slack-settings" role="dialog" aria-label="Bot Slack">
        <h2>Bot Slack</h2>
        <div className="sound-hint">
          Mention your bot in a Slack thread (or message it) and a workspace starts on this computer. Off by default; only your Slack user id can
          start anything. First time: run <code>scripts/slack-bot-wizard.sh</code> (manifest <code>docs/slack/app-manifest.json</code>).
        </div>

        <div className="field">
          <div className="field-head">
            <span className="field-label">Connection</span>
          </div>
          <div data-slack-state={copy?.tone ?? 'loading'} role="status">
            <strong data-slack-headline>{stale ? 'Status unavailable' : (copy?.headline ?? 'Loading…')}</strong>
            {copy?.reason && (
              <div className="field-hint" data-slack-reason>
                {copy.reason}
              </div>
            )}
          </div>
        </div>

        <div className="field">
          <div className="field-head">
            <span className="field-label">Last demande</span>
          </div>
          <div className="field-hint" data-slack-last-demande>
            {copy?.lastDemande ?? '…'}
          </div>
        </div>

        {s && (
          <div className="field">
            <div className="field-head">
              <span className="field-label">Owner</span>
              <span className="field-hint">
                {s.slackUserId ? <code>{s.slackUserId}</code> : 'no Slack user id set'}
                {s.defaultRepo ? <> · default repo <code>{s.defaultRepo}</code></> : null}
              </span>
            </div>
          </div>
        )}

        <div className="modal-actions">
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
