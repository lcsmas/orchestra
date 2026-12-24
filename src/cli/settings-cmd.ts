// #899 — `orchestra settings …` / `orchestra account …`: argv → host calls (through the registry entries of #904's /call route) → printed reply. Pure: the socket and stdin are injected.
// Refusals are decided HERE, before any call: a wrong type names the type (exit 2), a secret in argv names `--stdin` (exit 2) and is never sent; a host refusal is exit 1.
import { refuseArgvSecret, redactSecret, secretArgOf, secretFromStdin, type SecretArgEntry } from '../shared/cli-secret-args.ts';
import { SETTINGS_ACCOUNT_REGISTRY_ENTRIES, SETTINGS_FRONT_VERBS } from '../shared/cli-registry-settings.ts';
import { renderVerbHelp } from '../shared/cli-grammar.ts';
import type { CliRegistryEntry } from '../shared/cli-registry.ts';
import {
  SETTINGS_KEYS, buildSetArgs, describeType, displaySettingValue, findSettingsKey, parseSettingValue, readSettingValue, type SettingsKey,
} from '../shared/cli-settings-keys.ts';

export interface CallOutcome { ok: boolean; result?: unknown; error?: string }
export interface SettingsDeps {
  /** One host call: `POST /call {method, args, target?}` (the caller identity is the transport's). */
  call: (method: string, args: unknown[], target?: string) => Promise<CallOutcome>;
  readStdin: () => string;
}
export interface CmdResult { exit: number; stdout: string; stderr: string }

export const EXIT_USAGE = 2;
export const EXIT_HOST = 1;
const refuse = (exit: number, msg: string): CmdResult => ({ exit, stdout: '', stderr: msg });
const ok = (stdout: string): CmdResult => ({ exit: 0, stdout, stderr: '' });

/** Fields that carry the phone pairing token: never printed (the window's Settings shows them to the human). */
const NEVER_PRINT = new Set(['pairingFragment', 'pairingUrl']);
const scrub = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, NEVER_PRINT.has(k) && x != null ? '[redacted]' : scrub(x)]));
  return v;
};

const cell = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
function table(rows: Array<Record<string, string>>, cols: string[]): string {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => (r[c] ?? '').length)));
  const line = (cells: string[]): string => cells.map((x, i) => x.padEnd(w[i])).join('  ').trimEnd();
  return [line(cols), line(cols.map((_, i) => '-'.repeat(w[i]))), ...rows.map((r) => line(cols.map((c) => r[c] ?? '')))].join('\n');
}

/** A reply as text: rows → a table, an object → `key: value`, a primitive → itself, nothing → `ok`. */
export function renderValue(value: unknown): string {
  const v = scrub(value);
  if (v === undefined || v === null) return 'ok';
  if (Array.isArray(v)) {
    if (!v.length) return '(none)';
    if (v.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      const cols = [...new Set(v.flatMap((x) => Object.keys(x as object)))].filter((c) => v.some((x) => typeof (x as Record<string, unknown>)[c] !== 'object' || (x as Record<string, unknown>)[c] === null));
      return table(v.map((x) => Object.fromEntries(cols.map((c) => [c, cell((x as Record<string, unknown>)[c])]))), cols);
    }
    return v.map(cell).join('\n');
  }
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k}: ${cell(x)}`).join('\n');
  return String(v);
}

const out = (json: boolean, value: unknown): string => (json ? JSON.stringify(scrub(value) ?? null, null, 2) : renderValue(value));

/** A setter answered `{ok:false,error}` (a host that validated and wrote nothing) → that error; else null. */
const hostRefusal = (result: unknown): string | null =>
  result && typeof result === 'object' && (result as { ok?: unknown }).ok === false ? String((result as { error?: unknown }).error ?? 'refused') : null;

function splitFlags(argv: string[]): { json: boolean; rest: string[] } {
  return { json: argv.includes('--json'), rest: argv.filter((a) => a !== '--json') };
}

function usageOf(noun: 'settings' | 'account'): string {
  const lines = noun === 'settings'
    ? [...SETTINGS_FRONT_VERBS.map((v) => `  ${v.usage.padEnd(62)}  ${v.help}`)]
    : [];
  const entries = SETTINGS_ACCOUNT_REGISTRY_ENTRIES.filter((x) => x.noun === noun && (noun === 'account' || false));
  lines.push(noun === 'settings' ? `  ${'orchestra settings clear <secret-key>'.padEnd(62)}  forget a stored secret (linear.key, slack.bot-token, slack.app-token, slack.user-token)` : `  ${'orchestra account clear-base-url <account>'.padEnd(62)}  forget an account's stored base URL`);
  for (const x of entries) lines.push(`  ${`orchestra ${x.noun} ${x.verb}${x.args.map((g) => ` <${g.name}>`).join('')}${x.secret ? ' --stdin' : ''}`.padEnd(62)}  ${x.help}`);
  return `usage: orchestra ${noun} <verb> [--json]\n${lines.join('\n')}`;
}

/** An unknown key is echoed only when it is key-shaped: a token like `linear.key=lin_api_…` never reaches a message. */
const keyName = (raw: string | undefined): string => (raw && /^[a-z][a-z0-9.-]{0,40}$/.test(raw) ? `"${raw}"` : '(not echoed)');

const typed = (type: string, raw: string, name: string): { ok: true; value: unknown } | { ok: false; error: string } => {
  switch (type) {
    case 'boolean': return raw === 'true' || raw === 'on' ? { ok: true, value: true } : raw === 'false' || raw === 'off' ? { ok: true, value: false } : { ok: false, error: `${name} is a boolean (true|false): "${raw}" is not one` };
    case 'number': return Number.isFinite(Number(raw)) && raw.trim() !== '' ? { ok: true, value: Number(raw) } : { ok: false, error: `${name} is a number: "${raw}" is not one` };
    case 'int': return /^-?\d+$/.test(raw) ? { ok: true, value: Number(raw) } : { ok: false, error: `${name} is an int: "${raw}" is not one` };
    case 'json': try { return { ok: true, value: JSON.parse(raw) }; } catch { return { ok: false, error: `${name} is JSON: "${raw}" does not parse` }; }
    default: return { ok: true, value: raw };
  }
};

/** One registry entry as a command: positional arguments in order, the secret one from stdin. */
async function runEntry(entry: CliRegistryEntry, rest: string[], json: boolean, deps: SettingsDeps): Promise<CmdResult> {
  const where = `orchestra ${entry.noun} ${entry.verb}`;
  const secretArg = secretArgOf(entry);
  let secret = '';
  if (secretArg) {
    const why = refuseArgvSecret(entry, rest);
    if (why) return refuse(EXIT_USAGE, why);
    const v = secretFromStdin(deps.readStdin());
    if (v === null) return refuse(EXIT_USAGE, `${where}: stdin was empty — pipe the ${secretArg.name} in (printf %s "$VALUE" | ${where} … --stdin)`);
    secret = v;
  }
  const unknown = rest.find((a) => a.startsWith('--') && a !== '--stdin');
  if (unknown) return refuse(EXIT_USAGE, `${where}: unknown flag ${unknown.split('=')[0]}`);
  const given = rest.filter((a) => !a.startsWith('--'));
  // A targetRequired entry's args[0] is the target: it rides as `target`, the route resolves it and passes it first to the handler.
  const wanted = entry.args.filter((a) => a.positional && a !== secretArg);
  const targetArg = entry.targetRequired ? entry.args[0] : undefined;
  if (given.length > wanted.length) return refuse(EXIT_USAGE, `${where}: too many arguments (takes ${wanted.map((a) => `<${a.name}>`).join(' ') || 'none'})`);
  const args: unknown[] = [];
  for (let i = 0; i < wanted.length; i++) {
    const raw = given[i];
    if (wanted[i] === targetArg) {
      if (raw === undefined) return refuse(EXIT_USAGE, `${where}: <${wanted[i].name}> (a workspace id, branch name or handle) is required`);
      continue;
    }
    if (raw === undefined) {
      if (wanted[i].required) return refuse(EXIT_USAGE, `${where}: <${wanted[i].name}> is required`);
      args.push(wanted[i].default ?? null);
      continue;
    }
    // `-` = « none » for an account argument (a repo / workspace back to the default login).
    const v = wanted[i].name === 'account' && raw === '-' ? { ok: true as const, value: null } : typed(wanted[i].type, raw, wanted[i].name);
    if (!v.ok) return refuse(EXIT_USAGE, `${where}: ${v.error}`);
    args.push(v.value);
  }
  if (secretArg) args.push(secret);
  const res = await deps.call(entry.method, args, targetArg ? given[0] : undefined);
  if (!res.ok) return refuse(EXIT_HOST, redactSecret(res.error ?? 'refused', secret));
  const why = hostRefusal(res.result);
  if (why) return refuse(EXIT_HOST, redactSecret(why, secret));
  // A secret entry's reply is « done », never the stored value; the pairing token is scrubbed from every view.
  if (entry.secret || entry.method === 'regenerateAccesMobileToken') return ok(json ? JSON.stringify({ ok: true }) : entry.secret ? 'stored' : 'regenerated');
  return ok(out(json, res.result));
}

async function readKey(k: SettingsKey, deps: SettingsDeps): Promise<{ ok: true; raw: unknown; whole: unknown } | { ok: false; error: string }> {
  const r = await deps.call(k.getMethod, []);
  if (!r.ok) return { ok: false, error: r.error ?? 'refused' };
  return { ok: true, raw: readSettingValue(k, r.result), whole: r.result };
}

async function settingsList(json: boolean, deps: SettingsDeps): Promise<CmdResult> {
  const cache = new Map<string, Promise<CallOutcome>>();
  const read = (m: string): Promise<CallOutcome> => (cache.has(m) ? cache.get(m)! : (cache.set(m, deps.call(m, [])), cache.get(m)!));
  const rows: Array<{ key: string; type: string; value: string; secret: boolean; writable: boolean }> = [];
  for (const k of SETTINGS_KEYS) {
    const r = await read(k.getMethod);
    rows.push({ key: k.key, type: describeType(k), value: r.ok ? displaySettingValue(k, readSettingValue(k, r.result)) : `? (${r.error ?? 'refused'})`, secret: k.secret, writable: k.setMethod !== null });
  }
  return ok(json ? JSON.stringify(rows, null, 2) : table(rows.map((r) => ({ key: r.key, type: r.type, value: r.value })), ['key', 'type', 'value']));
}

async function settingsGet(rest: string[], json: boolean, deps: SettingsDeps): Promise<CmdResult> {
  const k = rest[0] ? findSettingsKey(rest[0]) : undefined;
  if (!k) return refuse(EXIT_USAGE, rest[0] ? `unknown settings key ${keyName(rest[0])} — 'orchestra settings list' lists them` : 'usage: orchestra settings get <key> [--json]');
  const r = await readKey(k, deps);
  if (!r.ok) return refuse(EXIT_HOST, r.error);
  const shown = displaySettingValue(k, r.raw);
  return ok(json ? JSON.stringify({ key: k.key, type: describeType(k), value: k.secret ? shown : r.raw ?? null }) : shown);
}

async function settingsSet(rest: string[], json: boolean, deps: SettingsDeps): Promise<CmdResult> {
  const k = rest[0] && !rest[0].startsWith('--') ? findSettingsKey(rest[0]) : undefined;
  if (!k) return refuse(EXIT_USAGE, rest[0] && !rest[0].startsWith('--') ? `unknown settings key ${keyName(rest[0])} — 'orchestra settings list' lists them` : 'usage: orchestra settings set <key> <value> | set <secret-key> --stdin');
  if (k.setMethod === null) return refuse(EXIT_USAGE, `${k.key} is read-only (${k.help})`);
  let secret = '';
  let raw: string;
  if (k.secret) {
    // The synthetic entry of `set <secret-key>`: the key is positional, the value comes on stdin.
    const why = refuseArgvSecret({ secret: true, noun: 'settings', verb: 'set', args: [{ name: 'key', positional: true }, { name: 'value', positional: true }] } satisfies SecretArgEntry, rest);
    if (why) return refuse(EXIT_USAGE, why);
    const stray = rest.find((a) => a.startsWith('--') && a !== '--stdin');
    if (stray) return refuse(EXIT_USAGE, `settings set ${k.key}: unknown flag ${stray.split('=')[0]}`);
    const v = secretFromStdin(deps.readStdin());
    if (v === null) return refuse(EXIT_USAGE, `settings set ${k.key}: stdin was empty — pipe the value in (printf %s "$VALUE" | orchestra settings set ${k.key} --stdin)`);
    secret = raw = v;
  } else {
    const given = rest.slice(1).filter((a) => !a.startsWith('--'));
    if (given.length !== 1) return refuse(EXIT_USAGE, `usage: orchestra settings set ${k.key} <value> — ${describeType(k)}`);
    raw = given[0];
  }
  const parsed = parseSettingValue(k, raw);
  if (!parsed.ok) return refuse(EXIT_USAGE, parsed.error);
  let current: unknown;
  if (k.form === 'merge') {
    const r = await readKey(k, deps);
    if (!r.ok) return refuse(EXIT_HOST, r.error);
    current = r.whole;
  }
  const res = await deps.call(k.setMethod, buildSetArgs(k, parsed.value, current));
  if (!res.ok) return refuse(EXIT_HOST, redactSecret(res.error ?? 'refused', secret));
  const why = hostRefusal(res.result);
  if (why) return refuse(EXIT_HOST, redactSecret(why, secret));
  if (k.secret) return ok(json ? JSON.stringify({ key: k.key, stored: true }) : `${k.key} stored`);
  // What the dialog reads now — not what was asked (the host may normalize).
  const back = await readKey(k, deps);
  const now = back.ok ? back.raw : parsed.value;
  return ok(json ? JSON.stringify({ key: k.key, value: now ?? null }) : `${k.key} = ${displaySettingValue(k, now)}`);
}

/** The deliberate « forget the stored secret » verbs (the window clears with an empty string; stdin may never be empty): `account clear-base-url <account>`, `settings clear <secret-key>`. */
async function runClear(argv: string[], json: boolean, deps: SettingsDeps, label: string, method: string, args: unknown[]): Promise<CmdResult> {
  void argv;
  const res = await deps.call(method, args);
  if (!res.ok) return refuse(EXIT_HOST, res.error ?? 'refused');
  const why = hostRefusal(res.result);
  if (why) return refuse(EXIT_HOST, why);
  return ok(json ? JSON.stringify({ ok: true, cleared: label }) : `${label} cleared`);
}

export async function runNounCommand(noun: 'settings' | 'account', argv: string[], deps: SettingsDeps): Promise<CmdResult> {
  const { json, rest: all } = splitFlags(argv);
  const [verb, ...rest] = all;
  if (!verb || verb === '--help' || verb === 'help') return ok(usageOf(noun));
  // A help flag never runs the verb (nor reads stdin): the registry verb's generated help, else this noun's usage.
  if (rest.some((a) => a === '--help' || a === '-h')) return ok(renderVerbHelp(noun, verb) ?? usageOf(noun));
  if (noun === 'account' && verb === 'clear-base-url') {
    return rest.length === 1 && !rest[0].startsWith('--') ? runClear(rest, json, deps, `base URL of ${rest[0]}`, 'saveAccountBaseUrl', [rest[0], '']) : refuse(EXIT_USAGE, 'usage: orchestra account clear-base-url <account>');
  }
  if (noun === 'settings') {
    if (verb === 'clear') {
      const k = rest.length === 1 ? findSettingsKey(rest[0]) : undefined;
      if (!k || !k.secret) return refuse(EXIT_USAGE, `usage: orchestra settings clear <${SETTINGS_KEYS.filter((x) => x.secret).map((x) => x.key).join('|')}>`);
      return k.form === 'kind' ? runClear(rest, json, deps, k.key, k.setMethod as string, [k.fixed, '']) : runClear(rest, json, deps, k.key, 'clearLinearKey', []);
    }
    if (verb === 'list') return settingsList(json, deps);
    if (verb === 'get') return settingsGet(rest, json, deps);
    if (verb === 'set') return settingsSet(rest, json, deps);
  }
  const entry = SETTINGS_ACCOUNT_REGISTRY_ENTRIES.find((x) => x.noun === noun && x.verb === verb);
  if (!entry) return refuse(EXIT_USAGE, `orchestra ${noun}: unknown verb "${verb}"\n${usageOf(noun)}`);
  return runEntry(entry, rest, json, deps);
}
