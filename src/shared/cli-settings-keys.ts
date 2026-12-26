// #899 — the key table `orchestra settings list | get <key> | set <key> <value>` is generated from: one row per setting the window's Settings dialog edits,
// with its type, the method that reads it and the one that writes it (HOST_API_METHODS members, or the window's own for `ui.…` keys: the CLI calls the SAME handlers the dialog does).
// Pure data + pure parsing, no Electron. A secret row is write-only: `get` shows whether one is stored, never the value.
import { BUS_MECHANISMS } from './bus-switches.ts';
import { MAX_WORKER_RELEASE_DELAY_HOURS } from './worker-release-auto.ts';
import { EFFORT_LEVELS, MODEL_DEFAULT_EFFORT } from './effort-defaults.ts';
import { isValidModelArg } from './model-defaults.ts';
import { WAVE_DELAY_MAX, WAVE_DELAY_MIN } from './wave-human.ts';
import { WAIT_DELAY_MAX_MIN } from './wait-send-rule.ts';
import { CLEANUP_DELAY_MAX_DAYS } from './workspace-cleanup-delay.ts';

export type SettingType = 'string' | 'bool' | 'int' | 'number' | 'enum';

/** How the write call is built: `patch` = `{ [field]: v }` · `value` = `v` · `merge` = `{ ...current, [field]: v }` (the host takes the whole object) · `kind` = `(fixed, v)`. */
export type SetForm = 'patch' | 'value' | 'merge' | 'kind';

export interface SettingsKey {
  key: string;
  type: SettingType;
  getMethod: string;
  /** null = read-only (no host setter). */
  setMethod: string | null;
  /** A secret: set from stdin only, never printed, never journaled; `get` answers stored / not set. */
  secret: boolean;
  /** Where the value sits in the getMethod's result (`[]` = the whole result). */
  read: readonly string[];
  form: SetForm;
  /** The patched / merged field (`patch`, `merge`). */
  field?: string;
  /** The first argument of a `kind` setter. */
  fixed?: string;
  choices?: readonly string[];
  min?: number;
  max?: number;
  help: string;
}

const row = (r: SettingsKey): SettingsKey => r;
const mem = (key: string, field: string, type: 'number' | 'bool', help: string): SettingsKey =>
  row({ key: `memory-guard.${key}`, type, getMethod: 'memoryGuard', setMethod: 'setMemoryGuard', secret: false, read: ['settings', field], form: 'patch', field, help });
const mobile = (key: string, field: string, type: SettingType, help: string, extra: Partial<SettingsKey> = {}): SettingsKey =>
  row({ key: `acces-mobile.${key}`, type, getMethod: 'accesMobile', setMethod: 'setAccesMobile', secret: false, read: ['settings', field], form: 'patch', field, help, ...extra });
const slack = (key: string, field: string, type: SettingType, help: string, extra: Partial<SettingsKey> = {}): SettingsKey =>
  row({ key: `slack.${key}`, type, getMethod: 'slackBot', setMethod: 'setSlackBot', secret: false, read: ['settings', field], form: 'patch', field, help, ...extra });

/** A preference of the window itself (`ui.…`): `get` reads it from the attached app, `set` sends it there. */
const win = (name: string, type: SettingType, read: readonly string[], help: string, extra: Partial<SettingsKey> = {}): SettingsKey =>
  row({ key: `ui.${name}`, type, getMethod: 'windowPrefs', setMethod: 'setWindowPref', secret: false, read, form: 'kind', fixed: name, help, ...extra });

export const SETTINGS_KEYS: readonly SettingsKey[] = [
  row({ key: 'model.workspace', type: 'string', getMethod: 'modelDefaults', setMethod: 'setModelDefaults', secret: false, read: ['workspace'], form: 'patch', field: 'workspace', help: 'default model of a workspace a human creates' }),
  row({ key: 'model.spawned', type: 'string', getMethod: 'modelDefaults', setMethod: 'setModelDefaults', secret: false, read: ['spawned'], form: 'patch', field: 'spawned', help: 'default model of a workspace an agent spawns' }),
  row({ key: 'effort.workspace', type: 'enum', getMethod: 'effortDefaults', setMethod: 'setEffortDefaults', secret: false, read: ['workspace'], form: 'patch', field: 'workspace', choices: [MODEL_DEFAULT_EFFORT, ...EFFORT_LEVELS], help: 'default effort of a workspace a human creates' }),
  row({ key: 'effort.spawned', type: 'enum', getMethod: 'effortDefaults', setMethod: 'setEffortDefaults', secret: false, read: ['spawned'], form: 'patch', field: 'spawned', choices: [MODEL_DEFAULT_EFFORT, ...EFFORT_LEVELS], help: 'default effort of a workspace an agent spawns' }),
  row({ key: 'wait-judge.enabled', type: 'bool', getMethod: 'waitJudgeEnabled', setMethod: 'setWaitJudgeEnabled', secret: false, read: [], form: 'value', help: 'judge turn ends to list the agents that wait for you (off by default)' }),
  row({ key: 'wait-judge.model', type: 'string', getMethod: 'waitJudgeModel', setMethod: 'setWaitJudgeModel', secret: false, read: [], form: 'value', help: 'model that judges a turn end for « T\'attend » (the next turn end uses it)' }),
  row({ key: 'bloc-html', type: 'bool', getMethod: 'blocHtmlEnabled', setMethod: 'setBlocHtmlEnabled', secret: false, read: [], form: 'value', help: 'Bloc HTML in agent replies (sessions started afterwards follow it)' }),
  row({ key: 'vague.asleep-min', type: 'int', getMethod: 'vagueDelays', setMethod: 'setVagueDelays', secret: false, read: ['asleepMin'], form: 'merge', field: 'asleepMin', min: WAVE_DELAY_MIN, max: WAVE_DELAY_MAX, help: 'minutes before a quiet vague is declared asleep' }),
  row({ key: 'vague.human-min', type: 'int', getMethod: 'vagueDelays', setMethod: 'setVagueDelays', secret: false, read: ['humanMin'], form: 'merge', field: 'humanMin', min: WAVE_DELAY_MIN, max: WAVE_DELAY_MAX, help: 'minutes before the human is told after the coordinator\'s Relance' }),
  row({ key: 'cleanup.delay-days', type: 'int', getMethod: 'cleanupDelayDays', setMethod: 'setCleanupDelayDays', secret: false, read: [], form: 'value', min: 0, max: CLEANUP_DELAY_MAX_DAYS, help: 'days after an agent-spawned workspace is archived before it is deleted if nothing is lost (0 = off)' }),
  row({ key: 'conge.delay-hours', type: 'number', getMethod: 'congeDelayHours', setMethod: 'setCongeDelayHours', secret: false, read: [], form: 'value', min: 0, max: MAX_WORKER_RELEASE_DELAY_HOURS, help: 'hours after its last worker_done before the host releases a forgotten worker (0 = off, default 24)' }),
  mem('admission-gb', 'admissionGb', 'number', 'MemAvailable (GB) below which Admission is held'),
  mem('critical-gb', 'criticalGb', 'number', 'MemAvailable (GB) below which a memory Pause is due (below admission-gb)'),
  mem('admission-enabled', 'admissionEnabled', 'bool', 'the Admission hold + fast Veille toggle'),
  mem('cap-soft-gb', 'capSoftGb', 'number', 'Plafond mémoire soft level (GB)'),
  mem('cap-hard-gb', 'capHardGb', 'number', 'Plafond mémoire hard level (GB)'),
  mem('reliquat-wait-min', 'reliquatWaitMin', 'number', 'minutes an idle member with live Reliquats waits before its Veille'),
  mobile('enabled', 'enabled', 'bool', 'serve the phone PWA'),
  mobile('serve-port', 'servePort', 'int', 'HTTPS port `tailscale serve` exposes', { min: 1, max: 65535 }),
  mobile('allowed-login', 'allowedLogin', 'string', 'the one Tailscale login allowed in'),
  mobile('tailnet-host', 'tailnetHost', 'string', 'this machine\'s MagicDNS name'),
  slack('enabled', 'enabled', 'bool', 'run the Slack bot'),
  slack('user-id', 'slackUserId', 'string', 'the owner\'s Slack user id (U…)'),
  slack('default-repo', 'defaultRepo', 'string', 'path of the repo a fresh demande starts in'),
  slack('wait-messages', 'waitMessages', 'bool', 'post a wait of « T\'attend » in your direct messages (per repo: `repo slack-wait-messages`)'),
  slack('wait-delay-min', 'waitDelayMin', 'int', 'minutes before a wait is sent to you in Slack (0 = at once)', { min: 0, max: WAIT_DELAY_MAX_MIN }),
  slack('quiet-start', 'quietStart', 'string', 'HH:MM from which no wait is sent (same as quiet-end = no quiet hours)'),
  slack('quiet-end', 'quietEnd', 'string', 'HH:MM at which the waits still open are sent'),
  row({ key: 'slack.bot-token', type: 'string', getMethod: 'slackBot', setMethod: 'setSlackBotToken', secret: true, read: ['tokens', 'bot'], form: 'kind', fixed: 'bot', help: 'Slack bot token xoxb-… (stdin only)' }),
  row({ key: 'slack.app-token', type: 'string', getMethod: 'slackBot', setMethod: 'setSlackBotToken', secret: true, read: ['tokens', 'app'], form: 'kind', fixed: 'app', help: 'Slack app-level token xapp-… (stdin only)' }),
  row({ key: 'slack.user-token', type: 'string', getMethod: 'slackBot', setMethod: 'setSlackBotToken', secret: true, read: ['tokens', 'user'], form: 'kind', fixed: 'user', help: 'your Slack user token xoxp-…, reads your direct messages only (stdin only)' }),
  row({ key: 'linear.key', type: 'string', getMethod: 'getLinearKeySource', setMethod: 'saveLinearKey', secret: true, read: [], form: 'value', help: 'Linear API key (stdin only; get shows stored | env | none)' }),
  ...BUS_MECHANISMS.map((m) => row({ key: `bus.${m}`, type: 'bool', getMethod: 'busSwitches', setMethod: 'setBusSwitches', secret: false, read: [m], form: 'patch', field: m, help: `bus switch ${m} (the NEXT run freezes it)` })),
  // the window's own preferences (#1187): read and written in the attached app, which validates them
  win('sound', 'string', ['sound'], 'the notification sound (an id of Settings > Sound; `none` = silent)'),
  win('sidebar.font', 'number', ['sidebar', 'font'], 'sidebar text size in px', { min: 10, max: 14 }),
  win('sidebar.row-height', 'int', ['sidebar', 'rowH'], 'sidebar row height in px', { min: 20, max: 36 }),
  win('sidebar.gap', 'int', ['sidebar', 'gap'], 'gap between sidebar rows in px', { min: 0, max: 8 }),
  win('transcript.font', 'int', ['transcript', 'font'], 'Agent view prose size in px', { min: 12, max: 17 }),
  win('transcript.column', 'int', ['transcript', 'col'], 'Agent view column width in px (1600 = full width)', { min: 600, max: 1600 }),
  win('voice-dictionary', 'string', ['voiceDictionary'], 'the words voice dictation spells your way, one per line (empty = none)'),
  row({ key: 'log.level', type: 'string', getMethod: 'logLevel', setMethod: null, secret: false, read: [], form: 'value', help: 'active log level (set with $ORCHESTRA_LOG_LEVEL at start)' }),
];

export const findSettingsKey = (key: string): SettingsKey | undefined => SETTINGS_KEYS.find((k) => k.key === key);

/** « bool (true|false) », « int 1…1440 », « enum (app|daemon) » — what a refusal names. */
export function describeType(k: SettingsKey): string {
  if (k.type === 'bool') return 'bool (true|false)';
  if (k.type === 'enum') return `enum (${(k.choices ?? []).join('|')})`;
  if (k.min !== undefined && k.max !== undefined) return `${k.type} ${k.min}…${k.max}`;
  return k.type;
}

export type ParsedSetting = { ok: true; value: string | number | boolean } | { ok: false; error: string };

/** The typed value of `raw` for `k`, or a refusal naming the key and the type. A secret's value is never put in a message. */
export function parseSettingValue(k: SettingsKey, raw: string): ParsedSetting {
  const bad = (): ParsedSetting => ({ ok: false, error: `${k.key} is a ${describeType(k)}${k.secret ? '' : `: "${raw}" is not one`}` });
  switch (k.type) {
    case 'bool': {
      const v = raw.trim().toLowerCase();
      if (v === 'true' || v === 'on') return { ok: true, value: true };
      if (v === 'false' || v === 'off') return { ok: true, value: false };
      return bad();
    }
    case 'int':
    case 'number': {
      const t = raw.trim();
      if (k.type === 'int' ? !/^-?\d+$/.test(t) : !/^-?(\d+\.?\d*|\.\d+)$/.test(t)) return bad();
      const n = Number(t);
      if (!Number.isFinite(n) || (k.min !== undefined && n < k.min) || (k.max !== undefined && n > k.max)) return bad();
      return { ok: true, value: n };
    }
    case 'enum': {
      const v = raw.trim();
      return k.choices?.includes(v) ? { ok: true, value: v } : bad();
    }
    case 'string': {
      if (k.key.startsWith('model.') && !isValidModelArg(raw.trim())) return { ok: false, error: `${k.key} is a string naming a model (letters, digits, . _ : / [ ] -, up to 64): "${raw}" is not one` };
      return { ok: true, value: k.secret ? raw : raw.trim() };
    }
  }
}

/** The args of the write call for `k` ← `value`; `current` = the getMethod's result (only the `merge` form reads it). */
export function buildSetArgs(k: SettingsKey, value: string | number | boolean, current: unknown): unknown[] {
  switch (k.form) {
    case 'value': return [value];
    case 'kind': return [k.fixed, value];
    case 'patch': return [{ [k.field as string]: value }];
    case 'merge': return [{ ...((current && typeof current === 'object' ? current : {}) as Record<string, unknown>), [k.field as string]: value }];
  }
}

/** The value of `k` inside the getMethod's result (`undefined` when the shape is not the expected one). */
export function readSettingValue(k: SettingsKey, result: unknown): unknown {
  let cur: unknown = result;
  for (const p of k.read) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/** What `settings list|get` prints for `k`: a secret shows only whether one is stored. */
export function displaySettingValue(k: SettingsKey, raw: unknown): string {
  if (k.secret) {
    if (k.getMethod === 'getLinearKeySource') return raw === 'env' ? 'set (from the environment)' : raw === 'stored' ? 'stored' : 'not set';
    return raw === true ? 'stored' : 'not set';
  }
  if (raw === undefined) return '?';
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}
