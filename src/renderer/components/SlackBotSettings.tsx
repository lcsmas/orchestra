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
 * two tokens (the bot token `xoxb-…`, the app-level token `xapp-…` — kept in the keyring, never shown again) turn it on; a third, optional
 * user token `xoxp-…` lets écoutes hear the awaited people's direct messages (#1082); main then starts
 * the Slack process. The health line says whether Slack is connected, and why not.
 */
export function SlackBotSettings({ onClose }: Props) {
  const repos = useStore((s) => s.repos);
  const refreshRepos = useStore((s) => s.refreshRepos);
  const [view, setView] = useState<SlackBotSettingsView | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [botToken, setBotToken] = useState('');
  const [appToken, setAppToken] = useState('');
  const [userToken, setUserToken] = useState('');
  const [delay, setDelay] = useState<string | null>(null);
  const [quiet, setQuiet] = useState<{ quietStart?: string; quietEnd?: string }>({});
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
      if (res.ok) {
        // Only the drafts this save carried: another field may be half typed.
        if ('slackUserId' in patch) setUserId(null);
        if ('waitDelayMin' in patch) setDelay(null);
        setQuiet((q) => ({ quietStart: 'quietStart' in patch ? undefined : q.quietStart, quietEnd: 'quietEnd' in patch ? undefined : q.quietEnd }));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const applyRepo = async (repoPath: string, on: boolean): Promise<void> => {
    try {
      await window.orchestra.setRepoSlackWaitMessages(repoPath, on);
      setError(null);
      await refreshRepos();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const saveToken = async (kind: 'bot' | 'app' | 'user', value: string): Promise<void> => {
    try {
      const res = await window.orchestra.setSlackBotToken(kind, value);
      setView(res.view);
      setError(res.ok ? null : res.error);
      if (res.ok) ({ bot: setBotToken, app: setAppToken, user: setUserToken })[kind]('');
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

        <div className="field">
          <div className="field-head">
            <span className="field-label">Delay before a message (minutes)</span>
            <span className="field-hint">What waits for you is sent once you have not been looking at its workspace for this long. 0 = at once.</span>
          </div>
          <input
            className="mg-input"
            type="number"
            min={0}
            max={1440}
            data-sb-delay
            aria-label="Delay before a message in minutes"
            value={delay ?? s?.waitDelayMin ?? ''}
            disabled={!s}
            onChange={(e) => setDelay(e.target.value)}
            onBlur={() => delay !== null && delay !== '' && void apply({ waitDelayMin: Number(delay) })}
            onKeyDown={(e) => e.key === 'Enter' && delay !== null && delay !== '' && void apply({ waitDelayMin: Number(delay) })}
          />
        </div>

        <div className="field">
          <div className="field-head">
            <span className="field-label">Quiet hours</span>
            <span className="field-hint">Nothing is sent between these times; what still waits is sent when they end. Same time twice = no quiet hours.</span>
          </div>
          <div className="mg-input-row">
            {(['quietStart', 'quietEnd'] as const).map((field) => (
              <input
                key={field}
                className="mg-input"
                type="time"
                data-sb-quiet={field}
                aria-label={field === 'quietStart' ? 'Quiet hours start' : 'Quiet hours end'}
                value={quiet[field] ?? s?.[field] ?? ''}
                disabled={!s}
                onChange={(e) => setQuiet((q) => ({ ...q, [field]: e.target.value }))}
                onBlur={() => quiet[field] && void apply({ [field]: quiet[field] })}
                onKeyDown={(e) => e.key === 'Enter' && quiet[field] && void apply({ [field]: quiet[field] })}
              />
            ))}
          </div>
        </div>

        {(['bot', 'app', 'user'] as const).map((kind) => {
          const { value, set, label, name, placeholder } = {
            bot: { value: botToken, set: setBotToken, label: 'Bot token (xoxb-…)', name: 'Bot token', placeholder: 'xoxb-…' },
            app: { value: appToken, set: setAppToken, label: 'App-level token (xapp-…)', name: 'App-level token', placeholder: 'xapp-…' },
            user: { value: userToken, set: setUserToken, label: 'Your user token (xoxp-…), optional', name: 'User token', placeholder: 'xoxp-…' },
          }[kind];
          const stored = view?.tokens[kind] ?? false;
          return (
            <div className="field" key={kind}>
              <div className="field-head">
                <span className="field-label">{label}</span>
                <span className="field-hint" data-sb-token-state={stored ? 'set' : 'unset'}>
                  {stored ? 'Stored in the keyring. Paste a new one to replace it.' : 'Not set.'}
                </span>
                {kind === 'user' && (
                  <span className="field-hint" data-sb-dm={view?.directMessages.covered ? 'covered' : 'not-covered'}>
                    Reads your direct messages with the people an agent awaits, nothing else; it can never post.{' '}
                    {view && !view.directMessages.covered && `Direct messages are not covered: ${view.directMessages.reason ?? 'unknown reason'}.`}
                  </span>
                )}
              </div>
              <div className="mg-input-row">
                <input
                  className="mg-input"
                  type="password"
                  autoComplete="off"
                  data-sb-token={kind}
                  aria-label={name}
                  placeholder={placeholder}
                  value={value}
                  onChange={(e) => set(e.target.value)}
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
            <span className="field-hint" data-sb-last-request>
              {copy?.lastDemande ?? '…'}
            </span>
          </span>
        </label>

        <label className="mg-toggle">
          <input type="checkbox" data-sb-wait-messages checked={s?.waitMessages ?? true} disabled={!s} onChange={(e) => void apply({ waitMessages: e.target.checked })} />
          <span>
            <span className="field-label">Message me when an agent waits for me</span>
            <span className="field-hint">A wait of « T'attend » arrives in your direct messages with the bot; reply in its thread. On by default, sent as the delay and quiet hours above say.</span>
          </span>
        </label>
        {s?.waitMessages && repos.length > 0 && (
          <div className="sb-wait-repos" data-sb-wait-repos>
            <span className="field-hint">For these repos — untick one to keep its work out of Slack.</span>
            {repos.map((r) => (
              <label className="mg-toggle" key={r.path}>
                <input type="checkbox" data-sb-wait-repo={r.name} checked={r.slackWaitMessages !== false} onChange={(e) => void applyRepo(r.path, e.target.checked)} />
                <span className="sb-wait-repo-name">{r.name}</span>
              </label>
            ))}
          </div>
        )}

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
