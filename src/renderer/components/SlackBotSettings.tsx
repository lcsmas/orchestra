import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SlackBotSettingsView } from '../../shared/slack-bot';
import { slackStatusCopy } from '../../shared/slack-state';
import { useStore } from '../store';

interface Props {
  onClose: () => void;
}

const POLL_MS = 2000;

/**
 * Bot slack (#813, ADR 0015): off by default. Your Slack user id (the ONLY author whose mention runs anything), the default repo and the
 * two tokens (the bot token `xoxb-…`, the app-level token `xapp-…` — kept in the keyring, never shown again) turn it on; main then starts
 * the Slack process. The health line says whether Slack is connected, and why not.
 */
export function SlackBotSettings({ onClose }: Props) {
  const repos = useStore((s) => s.repos);
  const [view, setView] = useState<SlackBotSettingsView | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [botToken, setBotToken] = useState('');
  const [appToken, setAppToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [failures, setFailures] = useState(0);

  const refresh = useCallback(async () => {
    if (document.hidden) return;
    try {
      setView(await window.orchestra.slackBot());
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

  const s = view?.settings;
  const apply = async (patch: Partial<SlackBotSettingsView['settings']>): Promise<void> => {
    try {
      const res = await window.orchestra.setSlackBot(patch);
      setView(res.view);
      setError(res.ok ? null : res.error);
      if (res.ok) setUserId(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const saveToken = async (kind: 'bot' | 'app', value: string): Promise<void> => {
    try {
      const res = await window.orchestra.setSlackBotToken(kind, value);
      setView(res.view);
      setError(res.ok ? null : res.error);
      if (res.ok) (kind === 'bot' ? setBotToken : setAppToken)('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const h = view?.health;
  // #817: connected / disconnected + the reason, and when the last demande slack arrived.
  const stale = failures >= 3;
  const copy = view && !stale ? slackStatusCopy(view, now) : null;
  const healthText = stale ? 'Status unavailable.' : copy ? `${copy.headline}${copy.reason ? ` — ${copy.reason}` : ''}` : '…';

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal sound-settings slack-bot-settings" role="dialog" aria-label="Bot Slack">
        <h2>Bot Slack</h2>
        <div className="sound-hint">
          Mention your bot in a Slack thread and an agent on this computer does it, then answers in the thread. It acts <strong>only for you</strong>: a mention by anyone
          else runs nothing. Off by default.
        </div>

        <div className="field">
          <div className="field-head">
            <span className="field-label">Your Slack user id</span>
            <span className="field-hint">Slack → your profile → ⋯ → Copy member ID (looks like U0123ABCD).</span>
          </div>
          <input
            className="mg-input"
            data-sb-user
            aria-label="Slack user id"
            placeholder="U0123ABCD"
            value={userId ?? s?.slackUserId ?? ''}
            disabled={!s}
            onChange={(e) => setUserId(e.target.value)}
            onBlur={() => userId !== null && void apply({ slackUserId: userId })}
            onKeyDown={(e) => e.key === 'Enter' && userId !== null && void apply({ slackUserId: userId })}
          />
        </div>

        <div className="field">
          <div className="field-head">
            <span className="field-label">Default repo</span>
            <span className="field-hint">Where a mention without a repo starts.</span>
          </div>
          <select className="mg-input" data-sb-repo aria-label="Default repo" value={s?.defaultRepo ?? ''} disabled={!s} onChange={(e) => void apply({ defaultRepo: e.target.value })}>
            <option value="">—</option>
            {repos.map((r) => (
              <option key={r.path} value={r.path}>
                {r.name}
              </option>
            ))}
          </select>
        </div>

        {(['bot', 'app'] as const).map((kind) => {
          const value = kind === 'bot' ? botToken : appToken;
          const stored = view?.tokens[kind] ?? false;
          return (
            <div className="field" key={kind}>
              <div className="field-head">
                <span className="field-label">{kind === 'bot' ? 'Bot token (xoxb-…)' : 'App-level token (xapp-…)'}</span>
                <span className="field-hint" data-sb-token-state={stored ? 'set' : 'unset'}>
                  {stored ? 'Stored in the keyring. Paste a new one to replace it.' : 'Not set.'}
                </span>
              </div>
              <div className="mg-input-row">
                <input
                  className="mg-input"
                  type="password"
                  autoComplete="off"
                  data-sb-token={kind}
                  aria-label={kind === 'bot' ? 'Bot token' : 'App-level token'}
                  placeholder={kind === 'bot' ? 'xoxb-…' : 'xapp-…'}
                  value={value}
                  onChange={(e) => (kind === 'bot' ? setBotToken : setAppToken)(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && value.trim() && void saveToken(kind, value)}
                />
                <button className="btn" data-sb-save={kind} disabled={!value.trim()} onClick={() => void saveToken(kind, value)}>
                  Save
                </button>
                {stored && (
                  <button className="btn" data-sb-clear={kind} onClick={() => void saveToken(kind, '')}>
                    Clear
                  </button>
                )}
              </div>
            </div>
          );
        })}

        <label className="mg-toggle">
          <input type="checkbox" data-sb-toggle checked={s?.enabled ?? false} disabled={!s} onChange={(e) => void apply({ enabled: e.target.checked })} />
          <span>
            <span className="field-label">Bot slack on</span>
            <span className="field-hint" data-sb-health={stale ? 'unavailable' : (h?.state ?? 'off')}>
              {healthText}
            </span>
            <span className="field-hint" data-sb-last-demande>
              {copy?.lastDemande ?? '…'}
            </span>
          </span>
        </label>

        {error && (
          <div className="mg-error" role="alert" data-sb-error>
            ⚠ {error}
          </div>
        )}
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
