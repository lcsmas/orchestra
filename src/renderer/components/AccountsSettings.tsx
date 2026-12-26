import { useEffect, useState } from 'react';
import { followUp } from '../usage-gestures';
import { createPortal } from 'react-dom';
import type { Account, AccountInherit } from '../../shared/types';
import { artifactChecked, artifactFromChecked, formatEnvLines, parseEnvLines, sanitizeAccountEnv } from '../../shared/accounts';
import type { AccountAuth } from '../../shared/accounts';
import { AccountLoginModal } from './AccountLoginModal';
import { SecretsNotice } from './SecretsNotice';

interface Props {
  onClose: () => void;
  /** #762: open this account's login terminal as soon as the list is loaded (`orchestra accounts login`). */
  autoLoginId?: string | null;
}

interface Row {
  id: string;
  label: string;
  configDir: string;
  /** Inherit settings.json from the global ~/.claude. */
  inheritSettings: boolean;
  /** Inherit statusline-command.sh from the global ~/.claude. */
  inheritStatusline: boolean;
  /** Skill dir names inherited from ~/.claude/skills. */
  inheritSkills: string[];
  /** MCP server keys inherited from ~/.claude.json. */
  inheritMcp: string[];
  /** New scratch sessions pin this account (at most one row). */
  scratchDefault: boolean;
  /** #700: the host sets CLAUDE_CODE_ARTIFACT=1 for this account's agents (Artifact tool). */
  artifact: boolean;
  /** Per-account env as `KEY=value` lines (see Account.env). */
  env: string;
  /** #762: the account's env-file PATH (set by `orchestra accounts env-file`); carried through a save, never edited here. */
  envFile?: string;
  /** Auth mode: the OAuth login in the config dir, or a stored API key. */
  authMode: 'oauth' | 'apiKey';
  /** A NEW base URL typed in this session, to save. Blank = leave the stored one.
   *  Like the key, the stored VALUE never comes back to the renderer. */
  baseUrl: string;
  /** A base URL already lives in the keystore for this account. */
  hasStoredBaseUrl: boolean;
  /** A key already lives in the keystore for this account (never its value). */
  hasStoredKey: boolean;
  /** A NEW key typed in this session, to save. Blank = leave the stored one. */
  apiKey: string;
}

/** Map a stored Account into the editable Row shape. */
function rowFromAccount(a: Account): Row {
  return {
    id: a.id,
    label: a.label,
    configDir: a.configDir,
    inheritSettings: a.inherit?.settings ?? false,
    inheritStatusline: a.inherit?.statusline ?? false,
    inheritSkills: a.inherit?.skills ?? [],
    inheritMcp: a.inherit?.mcpServers ?? [],
    scratchDefault: a.scratchDefault ?? false,
    artifact: artifactChecked(a),
    env: formatEnvLines(a.env),
    envFile: a.envFile,
    authMode: a.auth?.mode === 'apiKey' ? 'apiKey' : 'oauth',
    baseUrl: '',
    hasStoredBaseUrl: false,
    hasStoredKey: false,
    apiKey: '',
  };
}

/** Build the (possibly undefined) auth spec for a Row. `oauth` is the default,
 *  so it stores nothing — keeping pre-existing accounts byte-identical. */
function authFromRow(r: Row): AccountAuth | undefined {
  if (r.authMode !== 'apiKey') return undefined;
  // The base URL is a keystore secret, not config — persisted separately.
  return { mode: 'apiKey' };
}

/** Build the (possibly undefined) inherit spec for a Row. */
function inheritFromRow(r: Row): AccountInherit | undefined {
  const out: AccountInherit = {};
  if (r.inheritSettings) out.settings = true;
  if (r.inheritStatusline) out.statusline = true;
  if (r.inheritSkills.length) out.skills = r.inheritSkills;
  if (r.inheritMcp.length) out.mcpServers = r.inheritMcp;
  return Object.keys(out).length ? out : undefined;
}

/** Add/remove `name` from a string-list field on one row. */
function toggleInList(list: string[], name: string): string[] {
  return list.includes(name) ? list.filter((n) => n !== name) : [...list, name];
}

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `acc-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  }
}

// Turn a label into a sensible default config dir, e.g. "work" → ~/.claude-work.
// Keeps it filesystem-safe; blank label → just ~/.claude- (user edits it).
function defaultDirFor(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `~/.claude-${slug}`;
}

export function AccountsSettings({ onClose, autoLoginId }: Props) {
  const [rows, setRows] = useState<Row[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The account currently being logged in (drives the login terminal modal).
  const [loginFor, setLoginFor] = useState<{ id: string; label: string } | null>(null);
  // Whether the OS can actually encrypt stored secrets here — the key hint must
  // not promise encryption on a box with no keyring (measured: this happens).
  const [encrypted, setEncrypted] = useState(true);
  // What the global ~/.claude offers to inherit (populates the checkbox lists).
  const [inheritables, setInheritables] = useState<{ skills: string[]; mcpServers: string[] }>({
    skills: [],
    mcpServers: [],
  });

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      window.orchestra.listAccounts(),
      window.orchestra.listGlobalInheritables().catch(() => ({ skills: [], mcpServers: [] })),
      window.orchestra.listAccountApiKeyIds().catch((): string[] => []),
      window.orchestra.isSecretStorageEncrypted().catch(() => true),
      window.orchestra.listAccountBaseUrlIds().catch((): string[] => []),
    ])
      .then(([accounts, available, keyIds, isEncrypted, urlIds]) => {
        if (cancelled) return;
        setEncrypted(isEncrypted);
        const withKeys = new Set(keyIds);
        const withUrls = new Set(urlIds);
        setRows(
          accounts.map((a) => ({
            ...rowFromAccount(a),
            hasStoredKey: withKeys.has(a.id),
            hasStoredBaseUrl: withUrls.has(a.id),
          })),
        );
        setInheritables(available);
        setLoaded(true);
      })
      .catch((e) => {
        if (cancelled) return;
        setError((e as Error).message);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!autoLoginId || !loaded) return;
    const hit = rows.find((r) => r.id === autoLoginId);
    if (hit) setLoginFor({ id: hit.id, label: hit.label });
    // Once per request: the rows change on every keystroke, the request does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoLoginId, loaded]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Don't close the settings modal on Escape while the login terminal is up
      // — Escape there belongs to the terminal.
      if (e.key === 'Escape' && !loginFor) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, loginFor]);

  const update = (id: string, patch: Partial<Row>) =>
    setRows((rs) =>
      rs.map((r) => {
        if (r.id !== id) return r;
        const next = { ...r, ...patch };
        // If the dir is still the auto-suggested one (or empty) and the label
        // changed, keep the suggestion in sync so it doesn't go stale.
        if (patch.label !== undefined && (!r.configDir || r.configDir === defaultDirFor(r.label))) {
          next.configDir = defaultDirFor(next.label);
        }
        return next;
      }),
    );
  const remove = (id: string) => setRows((rs) => rs.filter((r) => r.id !== id));
  // New accounts default to inheriting the shared global config (settings +
  // statusline); skills/MCP start empty for the user to pick.
  const add = () =>
    setRows((rs) => [
      ...rs,
      {
        id: newId(),
        label: '',
        configDir: '',
        inheritSettings: true,
        inheritStatusline: true,
        inheritSkills: [],
        inheritMcp: [],
        scratchDefault: false,
        artifact: true,
        env: '',
        authMode: 'oauth',
        baseUrl: '',
        hasStoredBaseUrl: false,
        hasStoredKey: false,
        apiKey: '',
      },
    ]);

  // Drop the stored key immediately (not on Save): it's a destructive act on a
  // secret, so it should not sit pending behind an unsaved form.
  const onClearKey = async (id: string) => {
    try {
      await window.orchestra.clearAccountApiKey(id);
      setRows((rs) => rs.map((r) => (r.id === id ? { ...r, hasStoredKey: false, apiKey: '' } : r)));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // Same immediate-clear semantics as the key: a stored secret is removed now,
  // not on Save.
  const onClearBaseUrl = async (id: string) => {
    try {
      await window.orchestra.saveAccountBaseUrl(id, '');
      setRows((rs) => rs.map((r) => (r.id === id ? { ...r, hasStoredBaseUrl: false, baseUrl: '' } : r)));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const pickDir = async (id: string) => {
    const dir = await window.orchestra.pickDirectory();
    if (dir) update(id, { configDir: dir });
  };

  const toggleSkill = (id: string, name: string) =>
    setRows((rs) =>
      rs.map((r) => (r.id === id ? { ...r, inheritSkills: toggleInList(r.inheritSkills, name) } : r)),
    );
  const toggleMcp = (id: string, name: string) =>
    setRows((rs) =>
      rs.map((r) => (r.id === id ? { ...r, inheritMcp: toggleInList(r.inheritMcp, name) } : r)),
    );
  // Radio-like: at most one account is the scratch default, so checking a row
  // unchecks every other.
  const setScratchDefault = (id: string, on: boolean) =>
    setRows((rs) => rs.map((r) => ({ ...r, scratchDefault: r.id === id ? on : on ? false : r.scratchDefault })));

  // Persist current edits, returning the saved list (so a Login click can save
  // first — main needs the account to exist before it can spawn its login).
  // One click is one emploi: setAccounts carries it (none when the click is Login, whose own call does).
  const persist = async (partOfLogin = false): Promise<Account[] | null> => {
    const accounts: Account[] = rows
      .map((r) => {
        const inherit = inheritFromRow(r);
        const env = sanitizeAccountEnv(parseEnvLines(r.env));
        const auth = authFromRow(r);
        return {
          id: r.id,
          label: r.label.trim(),
          configDir: r.configDir.trim(),
          ...(r.scratchDefault ? { scratchDefault: true } : {}),
          ...artifactFromChecked(r.artifact),
          ...(inherit ? { inherit } : {}),
          ...(env ? { env } : {}),
          ...(r.envFile ? { envFile: r.envFile } : {}),
          ...(auth ? { auth } : {}),
        };
      })
      .filter((r) => r.label);
    try {
      // Keys go to the keystore, never through setAccounts: store.json holds the
      // MODE, the secret lives encrypted in secrets.json. Saved first so the
      // prune inside setAccounts (which drops keys of removed accounts) sees them.
      for (const r of rows) {
        if (r.authMode !== 'apiKey') continue;
        if (r.apiKey.trim()) {
          followUp('saveAccountApiKey');
          await window.orchestra.saveAccountApiKey(r.id, r.apiKey.trim());
        }
        if (r.baseUrl.trim()) {
          followUp('saveAccountBaseUrl');
          await window.orchestra.saveAccountBaseUrl(r.id, r.baseUrl.trim());
        }
      }
      if (partOfLogin) followUp('setAccounts');
      const saved = await window.orchestra.setAccounts(accounts);
      const [keyIds, urlIds] = await Promise.all([
        window.orchestra.listAccountApiKeyIds().catch((): string[] => []),
        window.orchestra.listAccountBaseUrlIds().catch((): string[] => []),
      ]);
      const withKeys = new Set(keyIds);
      const withUrls = new Set(urlIds);
      // Re-derive rows from the persisted list, but keep the presence flags
      // (server-side truth) and clear the typed-once secrets from component state.
      setRows(
        saved.map((a) => ({
          ...rowFromAccount(a),
          hasStoredKey: withKeys.has(a.id),
          hasStoredBaseUrl: withUrls.has(a.id),
        })),
      );
      return saved;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  };

  const onSave = async () => {
    setSaving(true);
    setError(null);
    const saved = await persist();
    setSaving(false);
    if (saved) onClose();
  };

  const onLogin = async (row: Row) => {
    if (!row.label.trim()) {
      setError('Give the account a label before logging in.');
      return;
    }
    setError(null);
    setSaving(true);
    const saved = await persist(true);
    setSaving(false);
    if (!saved) return;
    // Use the persisted row (its id is stable) so the login PTY targets it.
    const acc = saved.find((a) => a.id === row.id);
    if (acc) setLoginFor({ id: acc.id, label: acc.label });
  };

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !loginFor) onClose();
      }}
    >
      <div className="modal accounts-settings" role="dialog" aria-label="Claude accounts">
        <div className="modal-header">
          <div>
            <h2>Claude accounts</h2>
            <div className="modal-sub">Usage badges per workspace</div>
          </div>
          <button className="modal-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        {!loaded ? (
          <div className="modal-body">Loading…</div>
        ) : (
          <div className="modal-body">
            <SecretsNotice />
            <p className="modal-hint">
              Each account is a separate Claude Code config directory
              (<code>CLAUDE_CONFIG_DIR</code>) with its own login. Assign an account to a repo in its
              Workspace scripts settings; that repo's agents then run as that account, and the
              workspace badge shows its rolling 5h / 7d usage. Claude Code manages and refreshes the
              token in the dir — Orchestra only reads it to show usage and never copies it anywhere.
            </p>
            <p className="modal-hint">
              Use <strong>Login</strong> to authenticate an account's dir (runs <code>claude /login</code>{' '}
              there). The usage endpoint needs a login with the <code>user:profile</code> scope.
            </p>

            {rows.length === 0 && <div className="accounts-empty">No accounts yet. Add one below.</div>}

            <div className="accounts-rows">
              {rows.map((r) => (
                <div className="account-card" key={r.id}>
                  <div className="account-card-row">
                    <label className="account-field">
                      <span className="account-field-label">Label</span>
                      <input
                        className="accounts-input label"
                        placeholder="e.g. work"
                        value={r.label}
                        spellCheck={false}
                        onChange={(e) => update(r.id, { label: e.target.value })}
                      />
                    </label>
                    <div className="account-card-actions">
                      <button
                        className="accounts-login"
                        title="Run `claude /login` in this account's config dir"
                        onClick={() => onLogin(r)}
                        disabled={saving}
                      >
                        Login
                      </button>
                      <button
                        className="accounts-remove"
                        title="Remove account"
                        aria-label={`Remove account ${r.label || 'unnamed'}`}
                        onClick={() => remove(r.id)}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                  <label className="account-field">
                    <span className="account-field-label">Config directory</span>
                    <div className="account-dir-row">
                      <input
                        className="accounts-input dir"
                        placeholder="~/.claude-work"
                        value={r.configDir}
                        spellCheck={false}
                        autoCorrect="off"
                        autoCapitalize="off"
                        onChange={(e) => update(r.id, { configDir: e.target.value })}
                      />
                      <button
                        className="accounts-pick"
                        title="Choose directory…"
                        aria-label="Choose config directory"
                        onClick={() => pickDir(r.id)}
                      >
                        …
                      </button>
                    </div>
                  </label>

                  <label className="account-field">
                    <span className="account-field-label">Authentication</span>
                    <div className="account-auth-modes">
                      <label className="account-auth-mode">
                        <input
                          type="radio"
                          name={`auth-${r.id}`}
                          checked={r.authMode === 'oauth'}
                          onChange={() => update(r.id, { authMode: 'oauth' })}
                        />
                        <span>
                          Claude login <em>OAuth in the config dir — use the Login button</em>
                        </span>
                      </label>
                      <label className="account-auth-mode">
                        <input
                          type="radio"
                          name={`auth-${r.id}`}
                          checked={r.authMode === 'apiKey'}
                          onChange={() => update(r.id, { authMode: 'apiKey' })}
                        />
                        <span>
                          API key <em>an Anthropic key, optionally via a proxy</em>
                        </span>
                      </label>
                    </div>
                  </label>

                  {r.authMode === 'apiKey' && (
                    <div className="account-auth-details">
                      <label className="account-field">
                        <span className="account-field-label">
                          API key{r.hasStoredKey && <span className="account-key-set"> · saved</span>}
                        </span>
                        <div className="account-dir-row">
                          <input
                            className="accounts-input dir"
                            type="password"
                            placeholder={r.hasStoredKey ? 'Stored — type to replace' : 'sk-ant-…'}
                            value={r.apiKey}
                            spellCheck={false}
                            autoComplete="off"
                            autoCorrect="off"
                            autoCapitalize="off"
                            onChange={(e) => update(r.id, { apiKey: e.target.value })}
                          />
                          {r.hasStoredKey && (
                            <button
                              className="accounts-pick"
                              title="Remove the stored key"
                              aria-label={`Clear stored API key for ${r.label || 'unnamed'}`}
                              onClick={() => void onClearKey(r.id)}
                            >
                              ×
                            </button>
                          )}
                        </div>
                        <em className="account-field-hint">
                          {encrypted ? (
                            <>Stored encrypted outside <code>store.json</code>, and never shown again.</>
                          ) : (
                            <>
                              Stored outside <code>store.json</code> and never shown again — but this system
                              offers no keyring, so it is saved <strong>unencrypted</strong> in a
                              user-only file.
                            </>
                          )}{' '}
                          This account&apos;s agents use it instead of any OAuth login.
                        </em>
                      </label>
                      <label className="account-field">
                        <span className="account-field-label">
                          Base URL (optional)
                          {r.hasStoredBaseUrl && <span className="account-key-set"> · saved</span>}
                        </span>
                        <div className="account-dir-row">
                          <input
                            className="accounts-input dir"
                            type="password"
                            placeholder={r.hasStoredBaseUrl ? 'Stored — type to replace' : 'https://api.anthropic.com'}
                            value={r.baseUrl}
                            spellCheck={false}
                            autoComplete="off"
                            autoCorrect="off"
                            autoCapitalize="off"
                            onChange={(e) => update(r.id, { baseUrl: e.target.value })}
                          />
                          {r.hasStoredBaseUrl && (
                            <button
                              className="accounts-pick"
                              title="Remove the stored base URL"
                              aria-label={`Clear stored base URL for ${r.label || 'unnamed'}`}
                              onClick={() => void onClearBaseUrl(r.id)}
                            >
                              ×
                            </button>
                          )}
                        </div>
                        <em className="account-field-hint">
                          A private proxy hostname is sensitive, so it is stored with the key rather than
                          in <code>store.json</code>. Blank uses <code>api.anthropic.com</code>.
                        </em>
                      </label>
                    </div>
                  )}

                  <label className="account-field">
                    <span className="account-field-label">Extra env</span>
                    <textarea
                      className="accounts-input env"
                      placeholder={'KEY=value\nOTHER=${FROM_SHELL}'}
                      value={r.env}
                      rows={2}
                      spellCheck={false}
                      autoCorrect="off"
                      autoCapitalize="off"
                      onChange={(e) => update(r.id, { env: e.target.value })}
                    />
                    <em className="account-field-hint">
                      <code>KEY=value</code> per line; <code>{'${VAR}'}</code> expands from your shell env at
                      spawn. Your shell&apos;s <code>ANTHROPIC_API_KEY</code> / <code>ANTHROPIC_AUTH_TOKEN</code> /{' '}
                      <code>ANTHROPIC_BASE_URL</code> are dropped for this account unless set here or by the
                      API-key mode above.
                    </em>
                  </label>

                  <label className="account-inherit-check account-scratch-default">
                    <input
                      type="checkbox"
                      checked={r.scratchDefault}
                      onChange={(e) => setScratchDefault(r.id, e.target.checked)}
                    />
                    <span>
                      Default for scratch sessions
                      <em> new scratch sessions run as this account</em>
                    </span>
                  </label>

                  <label className="account-inherit-check">
                    <input type="checkbox" checked={r.artifact} onChange={(e) => update(r.id, { artifact: e.target.checked })} />
                    <span>
                      Artifact tool
                      <em> agents get Claude Code&apos;s Artifact tool (<code>CLAUDE_CODE_ARTIFACT=1</code>); an explicit value in the env above wins</em>
                    </span>
                  </label>

                  <div className="account-inherit">
                    <span className="account-field-label">Inherit from global ~/.claude</span>
                    <div className="account-inherit-toggles">
                      <label className="account-inherit-check">
                        <input
                          type="checkbox"
                          checked={r.inheritSettings}
                          onChange={(e) => update(r.id, { inheritSettings: e.target.checked })}
                        />
                        <span>
                          <code>settings.json</code>
                          <em> model, hooks, statusline, editor mode</em>
                        </span>
                      </label>
                      <label className="account-inherit-check">
                        <input
                          type="checkbox"
                          checked={r.inheritStatusline}
                          onChange={(e) => update(r.id, { inheritStatusline: e.target.checked })}
                        />
                        <span>
                          <code>statusline-command.sh</code>
                        </span>
                      </label>
                    </div>

                    <div className="account-inherit-group">
                      <span className="account-inherit-group-label">Skills</span>
                      {inheritables.skills.length === 0 ? (
                        <span className="account-inherit-empty">None in ~/.claude/skills</span>
                      ) : (
                        <div className="account-inherit-chips">
                          {inheritables.skills.map((name) => (
                            <label key={name} className="account-inherit-chip">
                              <input
                                type="checkbox"
                                checked={r.inheritSkills.includes(name)}
                                onChange={() => toggleSkill(r.id, name)}
                              />
                              <span>{name}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="account-inherit-group">
                      <span className="account-inherit-group-label">MCP servers</span>
                      {inheritables.mcpServers.length === 0 ? (
                        <span className="account-inherit-empty">None in ~/.claude.json</span>
                      ) : (
                        <div className="account-inherit-chips">
                          {inheritables.mcpServers.map((name) => (
                            <label key={name} className="account-inherit-chip">
                              <input
                                type="checkbox"
                                checked={r.inheritMcp.includes(name)}
                                onChange={() => toggleMcp(r.id, name)}
                              />
                              <span>{name}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <button className="accounts-add" onClick={add}>
              + Add account
            </button>

            {error && <div className="modal-error">{error}</div>}
          </div>
        )}
        <div className="modal-footer">
          <button onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button className="primary" onClick={onSave} disabled={saving || !loaded}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
      {loginFor && (
        <AccountLoginModal
          accountId={loginFor.id}
          label={loginFor.label}
          onClose={() => setLoginFor(null)}
        />
      )}
    </div>,
    document.body,
  );
}
