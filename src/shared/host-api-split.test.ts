// #457 criterion 1 — the host / frontend split is pinned: a new `OrchestraAPI` member in NEITHER list fails here. Members are read off the real interface with the TypeScript compiler.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  FRONTEND_ONLY_API_METHODS,
  FRONTEND_ONLY_COMMANDS,
  FRONTEND_PUSH_COMMANDS,
  FRONTEND_PUSH_SUBSCRIPTIONS,
  HOST_API_METHODS,
  HOST_PUSH_SUBSCRIPTIONS,
  HOST_REGISTRAR_CHANNELS,
  WINDOW_PLUMBING_METHODS,
  WINDOW_PLUMBING_PUSHES,
} from './host-api-split.ts';

import { CLI_REGISTRY } from './cli-registry.ts';
import { COMMANDS } from '../cli/help.ts';

const root = path.resolve(import.meta.dirname, '../..');
const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');

function orchestraApiMembers(source = fs.readFileSync(path.join(root, 'src/shared/ipc.ts'), 'utf8')): string[] {
  const sf = ts.createSourceFile('ipc.ts', source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  sf.forEachChild((n) => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === 'OrchestraAPI') for (const m of n.members) if (m.name) out.push(m.name.getText());
  });
  return out;
}

/** Members in neither the method lists nor the subscription lists (the thing the criterion forbids). */
export function unclassified(members: string[]): string[] {
  const all = new Set([...HOST_API_METHODS, ...FRONTEND_ONLY_API_METHODS, ...HOST_PUSH_SUBSCRIPTIONS, ...FRONTEND_PUSH_SUBSCRIPTIONS]);
  return members.filter((m) => !all.has(m));
}

test('#457 C1 — every OrchestraAPI member is in HOST_API_METHODS or FRONTEND_ONLY_API_METHODS (an on* subscription in its push list)', () => {
  const members = orchestraApiMembers();
  assert.ok(members.length > 200, `read ${members.length} members off the interface`);
  assert.deepEqual(unclassified(members), [], 'a new OrchestraAPI member must be classified host or frontend-only in src/shared/host-api-split.ts');
  for (const m of members) {
    const methodLists = [HOST_API_METHODS, FRONTEND_ONLY_API_METHODS].filter((l) => l.includes(m)).length;
    const pushLists = [HOST_PUSH_SUBSCRIPTIONS, FRONTEND_PUSH_SUBSCRIPTIONS].filter((l) => l.includes(m)).length;
    assert.equal(methodLists + pushLists, 1, `${m} is in exactly one list`);
    assert.equal(m.startsWith('on'), pushLists === 1, `${m}: subscriptions (on*) live in the push lists, methods in the method lists`);
  }
});

test('#457 C1 must-FAIL arm — a NEW member in neither list is reported, and so is a stale list entry', () => {
  const real = fs.readFileSync(path.join(root, 'src/shared/ipc.ts'), 'utf8');
  const withNew = real.replace('export interface OrchestraAPI {', 'export interface OrchestraAPI {\n  brandNewMember: () => Promise<void>;');
  assert.notEqual(withNew, real);
  assert.deepEqual(unclassified(orchestraApiMembers(withNew)), ['brandNewMember'], 'the pin catches a member nobody classified');
  const members = new Set(orchestraApiMembers());
  const stale = [...HOST_API_METHODS, ...FRONTEND_ONLY_API_METHODS, ...HOST_PUSH_SUBSCRIPTIONS, ...FRONTEND_PUSH_SUBSCRIPTIONS].filter((m) => !members.has(m));
  assert.deepEqual(stale, [], 'a list entry that is not an OrchestraAPI member is dead weight');
});

test('#457 C1 — the lists agree with the ticket: ptyWrite/ptyResize, the browser* members, openExternal, revealLogs, getAppVersion, pickDirectory stay in the app; the ~20 registrar channels are host', () => {
  for (const m of ['ptyWrite', 'ptyResize', 'openExternal', 'revealLogs', 'getAppVersion', 'pickDirectory']) assert.ok(FRONTEND_ONLY_API_METHODS.includes(m), `${m} frontend-only`);
  const browser = [...orchestraApiMembers()].filter((m) => /^browser/.test(m));
  assert.ok(browser.length >= 17);
  for (const m of browser) assert.ok(FRONTEND_ONLY_API_METHODS.includes(m), `${m} frontend-only`);
  assert.equal(Object.keys(HOST_REGISTRAR_CHANNELS).length, 20, 'the ~20 host channels of the registrars');
  for (const m of Object.keys(HOST_REGISTRAR_CHANNELS)) assert.ok(HOST_API_METHODS.includes(m), `${m} is host`);
});

test('#457 C1 — every HOST member has an ipcMain channel (METHOD_IPC_CHANNELS or a registrar channel), and no frontend-only member shares a channel with a host one', () => {
  const src = fs.readFileSync(path.join(root, 'src/main/api-handlers.ts'), 'utf8');
  const body = src.slice(src.indexOf('export const METHOD_IPC_CHANNELS'), src.indexOf('export const apiHandlers'));
  const table: Record<string, string> = {};
  for (const m of body.matchAll(/^\s{2}(\w+): '([^']+)',$/gm)) table[m[1]] = m[2];
  assert.ok(Object.keys(table).length > 150);
  for (const m of HOST_API_METHODS) assert.ok(table[m] || HOST_REGISTRAR_CHANNELS[m], `${m} has a channel`);
  const hostChannels = new Set(HOST_API_METHODS.map((m) => table[m] ?? HOST_REGISTRAR_CHANNELS[m]));
  for (const m of FRONTEND_ONLY_API_METHODS) if (table[m]) assert.ok(!hostChannels.has(table[m]), `${m}'s channel is not a host channel`);
});

/** Commands that are hand-written in the CLI (not registry entries) and may be named as « already does it ». */
const HAND_WRITTEN = ['orchestra account login', 'orchestra account check', 'orchestra browser sign-in'];

/** The members whose action another member's command already does. */
const SAME_AS: Readonly<Record<string, string>> = { pickDirectory: 'addRepo', getAppVersion: 'appUpdateState', createScratchOnMachine: 'createScratchWorkspace' };

/** What is wrong with a window member's command: it must be a registry entry (naming that member when the member is a method) or a hand-written command that exists. */
function commandProblems(commands: Readonly<Record<string, string>>, methods: boolean): string[] {
  return Object.entries(commands).flatMap(([member, command]) => {
    const [, noun, verb] = /^orchestra (\S+) ([a-z-]+)$/.exec(command) ?? [];
    if (!noun) return [`${member}: « ${command} » is not a command (orchestra <noun> <verb>) — no « human-only » reason is accepted (ADR 0016)`];
    const entry = CLI_REGISTRY.find((e) => e.noun === noun && e.verb === verb);
    if (entry) return methods && entry.method !== member && entry.method !== SAME_AS[member] ? [`${member}: ${command} serves ${entry.method}, not ${member}`] : [];
    return HAND_WRITTEN.includes(command) ? [] : [`${member}: ${command} is not a command`];
  });
}

test('#1187 every window-only member names the command that does the same — no « human-only » reason', () => {
  assert.deepEqual(commandProblems(FRONTEND_ONLY_COMMANDS, true), []);
  assert.deepEqual(commandProblems(FRONTEND_PUSH_COMMANDS, false), []);
  assert.match(commandProblems({ brandNew: 'human-only by design: the human decides' }, true)[0], /human-only/);
  assert.equal(commandProblems({ brandNew: 'orchestra app no-such-verb' }, true).length, 1, 'must-FAIL: a command that does not exist');
  assert.equal(commandProblems({ browserNavigate: 'orchestra panel back' }, true).length, 1, 'must-FAIL: a command of another action');
  for (const c of HAND_WRITTEN) {
    const [, noun] = c.split(' ');
    assert.ok(COMMANDS.some((x) => x.name === noun), `${c}: the CLI has no ${noun} command`);
  }
});

/** The CLOSED list of window plumbing. Adding a member means editing this test: say why no action is behind it. */
const PLUMBING_METHODS = ['pathForFile', 'browserSetBounds', 'ptyWrite', 'ptyResize', 'voiceAvailable', 'voiceStart', 'voicePcm', 'voiceStop', 'reportUsage', 'windowCommandReply'];
const PLUMBING_PUSHES = ['onHostLink', 'onMachinesStatus', 'onPtyData', 'onPtyExit', 'onVoiceEvent', 'onWindowCommand'];

test('#1187 the window plumbing is a closed list, and nothing is both plumbing and an action', () => {
  assert.deepEqual(Object.keys(WINDOW_PLUMBING_METHODS).sort(), [...PLUMBING_METHODS].sort());
  assert.deepEqual(Object.keys(WINDOW_PLUMBING_PUSHES).sort(), [...PLUMBING_PUSHES].sort());
  for (const m of PLUMBING_METHODS) assert.ok(!(m in FRONTEND_ONLY_COMMANDS) && !CLI_REGISTRY.some((e) => e.method === m), m);
  for (const m of PLUMBING_PUSHES) assert.ok(!(m in FRONTEND_PUSH_COMMANDS), m);
  for (const [m, why] of Object.entries({ ...WINDOW_PLUMBING_METHODS, ...WINDOW_PLUMBING_PUSHES })) assert.ok(why.trim().split(/\s+/).length >= 4, `${m}: say what the plumbing is`);
});
