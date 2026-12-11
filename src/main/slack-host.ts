// Bot slack host (#813, ADR 0015): main's side. Owns the settings, the fil lié file and the Slack process — a separate process (the
// Accès mobile shape, ADR 0006) that holds the Socket Mode connection and every Slack Web API call. Main opens NO socket for Slack:
// it reaches the process only over the private fd-3 channel (`/slack/*` operations — never the hooks socket). Off by default; with the
// feature off, or without both tokens, nothing is spawned and nothing connects. A crash of the process is restarted with backoff and
// never takes the app down.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { store } from './store';
import { scoped } from './logger';
import { orchestraHome, onBroadcast } from './platform';
import { serveRpc, type RpcWire } from '../shared/acces-mobile-rpc';
import { CLOSE_INHERITED_FDS } from '../shared/acces-mobile';
import { projectSlackRepos } from '../shared/slack-repo';
import { createSlackRoutes, type SlackRoutes, type SlackRoutesDeps } from './slack-routes';
import { configureFilLie, filLieKeyOfWorkspace } from './slack-fil-lie';
import { slackThreadPrompt, threadMessagesFrom, type SlackContextDeps } from './slack-demande';
import { setSlackReadDeps } from './slack-read-host';
import { setSlackReplyDeps } from './slack-reply-host';
import { setSlackEditDeps } from './slack-edit-host';
import { sessionKeys } from './session-identity-host';
import { readLastDemandeIn, recordLastDemandeIn } from './slack-last-demande';
import { createSlackQuestionBridge, type SlackQuestionBridge } from './slack-question';
import { getSlackTokens, setSlackToken, slackTokensSet, type SlackTokenKind } from './secrets';
import { slackTokenVerdict } from '../shared/host-sidecars';
import { dispatchSpawnRequest, unarchiveWorkspace } from './workspaces';
import type { AgentEvent } from '../shared/types';
import { noteClientsChanged } from './host-clients';
import { sdkAnswerAskUserQuestion, sdkAnswerPermission, sdkLiveAnswerables, sdkParkedByWorkspace, sdkSend } from './agent-sdk';
import {
  patchSlackBotSettings,
  redactSlackTokens,
  type SlackBotHealth,
  type SlackBotSetResult,
  type SlackBotSettings,
  type SlackBotSettingsView,
  type SlackBotView,
} from '../shared/slack-bot';

const log = scoped('slack-bot');

const MAX_BACKOFF_MS = 30_000;
const STABLE_UPTIME_MS = 60_000;
/** A daemon started before any login finds the keyring locked (#844): tokens stored but unreadable — look again until the first login unlocks it. */
const KEYRING_RECHECK_MS = 60_000;

export function slackDir(): string {
  return path.join(orchestraHome(), 'slack');
}
function installedBotPath(): string {
  return path.join(orchestraHome(), 'bin', 'slack-bot.js');
}

/** Copy the bundle out of the install dir (asar / AppImage mount): ELECTRON_RUN_AS_NODE must not read from the asar. */
function installBundle(): string | null {
  const src = path.join(__dirname, 'slack-bot.js');
  if (!fs.existsSync(src)) {
    log.warn(`slack bundle missing at ${src} — bot slack unavailable`);
    return null;
  }
  const dst = installedBotPath();
  const body = fs.readFileSync(src);
  try {
    if (fs.existsSync(dst) && fs.readFileSync(dst).equals(body)) return dst;
  } catch {
    /* unreadable → rewrite */
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o755 });
  fs.renameSync(tmp, dst);
  return dst;
}

// ---------- state ----------

let child: ChildProcess | null = null;
/** What the child last REPORTED over the channel; reset at every spawn. */
let reported: SlackBotHealth = { state: 'disconnected', reason: 'connexion en cours' };
let lastReason = '';
let backoffMs = 1000;
let retryTimer: NodeJS.Timeout | null = null;
let keyringTimer: NodeJS.Timeout | null = null;
let quitting = false;
let untap: (() => void) | null = null;
let routes: SlackRoutes | null = null;

// Seams the later tickets plug into at CONNECT — each is a one-line registration, nothing here knows their modules:
//   #817 is the DEFAULT listener (`recordLastDemandeIn`, Settings' « last demande »); #818 `setSlackAnswerPort(bridge.answerFromSlack)`;
//   #815 `askSlackProcess('read-thread', { key })` (the thread's messages, read by the Slack process).
// #817: the arrival of every owner demande is kept for Settings (« last demande »); a test or #818 may replace it.
let demandeListener: ((at: number) => void) | null = (at) => recordLastDemandeIn(slackDir(), at);
let answerPort: SlackRoutesDeps['answerFromSlack'] | null = null;
export function setSlackDemandeListener(fn: ((at: number) => void) | null): void {
  demandeListener = fn;
}
export function setSlackAnswerPort(fn: SlackRoutesDeps['answerFromSlack'] | null): void {
  answerPort = fn;
}
/** Run an operation inside the Slack process and wait for its answer. Rejects when the process is not running. */
export function askSlackProcess(op: string, body: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
  return getRoutes().request(op, body, timeoutMs);
}

/** #818: an agent's question in a fil lié is posted in its thread; the owner's reply resolves it (first answer wins). The owner is re-checked here. */
let questions: SlackQuestionBridge | null = null;
function getQuestions(): SlackQuestionBridge {
  questions ??= createSlackQuestionBridge({
    filLieKeyOf: filLieKeyOfWorkspace,
    postInThread: async (key, text) => void getRoutes().postNote(key, text),
    ownerAllows: (op) => {
      const s = settings();
      return s.enabled && !!s.slackUserId && op.user === s.slackUserId;
    },
    answer: sdkAnswerAskUserQuestion,
    answerPermission: sdkAnswerPermission,
    now: Date.now,
    log: (l) => log.info(l),
  });
  return questions;
}

function settings(): SlackBotSettings {
  return store.getSlackBotSettings();
}

function mobileBase(): string {
  const am = store.getAccesMobileSettings();
  return am.tailnetHost ? `https://${am.tailnetHost}:${am.servePort}` : '';
}

/** #815: the thread as the Slack process reads it, and the owner id that labels the owner's own messages. */
const contextDeps: SlackContextDeps = {
  ownerId: () => settings().slackUserId,
  readThread: async (key) => threadMessagesFrom(await askSlackProcess('read-thread', { key })),
};

/** #815: `orchestra slack read` (hooks socket) → this workspace's fil lié thread, through the Slack process. Off / not running ⇒ 'unavailable'. */
function registerSlackRead(): void {
  setSlackReadDeps({
    verify: (id, key) => sessionKeys().verify(id, key),
    isLiveWorkspace: (id) => {
      const ws = store.getWorkspace(id);
      return !!ws && !ws.archived;
    },
    filLieKeyOf: filLieKeyOfWorkspace,
    readThread: contextDeps.readThread,
    ownerId: () => (settings().enabled ? settings().slackUserId || undefined : undefined),
  });
}

/** #458: offer the answerables already parked to the bridge (it posts each once: `seen`), so a request raised while Slack was down is answerable from the thread. */
function replayLiveToSlack(): void {
  for (const { wsId } of sdkParkedByWorkspace()) for (const ev of sdkLiveAnswerables(wsId) ?? []) getQuestions().onAgentEvent(wsId, ev as AgentEvent);
}

/** #850: `orchestra slack reply` (hooks socket) → main's outbox → the Slack process. Off / not running ⇒ the command says so. */
function registerSlackReply(): void {
  setSlackReplyDeps({
    verify: (id, key) => sessionKeys().verify(id, key),
    isLiveWorkspace: (id) => {
      const ws = store.getWorkspace(id);
      return !!ws && !ws.archived;
    },
    filLieKeyOf: filLieKeyOfWorkspace,
    post: (id, text) => getRoutes().postFromAgent(id, text),
  });
}

/** #873: `orchestra slack edit` (hooks socket) → main's routes (the ts must be this workspace's own post) → the Slack process's `chat.update`. */
function registerSlackEdit(): void {
  setSlackEditDeps({
    verify: (id, key) => sessionKeys().verify(id, key),
    isLiveWorkspace: (id) => {
      const ws = store.getWorkspace(id);
      return !!ws && !ws.archived;
    },
    filLieKeyOf: filLieKeyOfWorkspace,
    edit: (id, ts, text) => getRoutes().editFromAgent(id, ts, text),
  });
}

function getRoutes(): SlackRoutes {
  routes ??= createSlackRoutes({
    threadPrompt: (i) => slackThreadPrompt(i, contextDeps),
    settings,
    tokens: getSlackTokens,
    repos: () => projectSlackRepos(store.repos, store.accounts),
    // The phone launch's path: human defaults — the repo's Compte, default model + effort, top-level, bypassPermissions, generated branch.
    spawn: ({ repoPath, task }) => dispatchSpawnRequest({ repoPath, task, detached: true, defaultKind: 'workspace', origin: 'human', slackFilLie: true }),
    send: async (id, text) => {
      await sdkSend(id, text, undefined, undefined, undefined, false, false, 'human');
    },
    workspaceState: (id) => {
      const ws = store.getWorkspace(id);
      return !ws ? 'gone' : ws.archived ? 'archived' : 'live';
    },
    unarchive: (id) => unarchiveWorkspace(id), // reopens the run the workspace coordinates (#437)
    mobileBase,
    // Test-only: the fake Slack's base URL, read from MAIN's own environment, never from a setting.
    apiBase: () => process.env.ORCHESTRA_SLACK_API_BASE || undefined,
    setHealth: (h) => {
      reported = h;
      if (h.state === 'disconnected' && h.reason) lastReason = h.reason;
      if (h.state === 'connected') replayLiveToSlack(); // #458: a request raised before Slack was up is posted now
      noteClientsChanged(); // #458: Slack connected = a client that can answer a parked request
    },
    onDemande: (at) => demandeListener?.(at),
    answerFromSlack: (i) => (answerPort ? answerPort(i) : { handled: getQuestions().answerFromSlack(i).handled }),
    info: (l) => log.info(l),
  });
  return routes;
}

function scheduleRetry(why: string): void {
  if (retryTimer) clearTimeout(retryTimer);
  const wait = backoffMs;
  backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  lastReason = `${why} — nouvel essai dans ${Math.round(wait / 1000)} s`;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!child && !quitting) void reconcile(false); // the doubled backoff stays: only a stable run (the exit handler) resets it
  }, wait);
}

function stopChild(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (keyringTimer) {
    clearTimeout(keyringTimer);
    keyringTimer = null;
  }
  const c = child;
  child = null;
  if (c && c.exitCode === null && c.signalCode === null) {
    log.info(`stopping slack process (pid=${c.pid})`);
    c.stdin?.end();
    c.kill('SIGTERM');
  }
}

function startChild(): void {
  const script = installBundle();
  if (!script) {
    scheduleRetry('slack bundle missing');
    return;
  }
  configureFilLie(path.join(slackDir(), 'fil-lie.json'));
  // Allowlisted env: nothing of main's environment (no API key, no token) reaches the network-facing process.
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1', PATH: process.env.PATH ?? '/usr/bin:/bin' };
  const startedAt = Date.now();
  const viaBash = process.platform === 'linux' && fs.existsSync('/bin/bash');
  const c = viaBash
    ? spawn('/bin/bash', ['-c', CLOSE_INHERITED_FDS, 'orchestra-slack-bot', process.execPath, script], { env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
    : spawn(process.execPath, [script], { env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const channel = c.stdio[3] as unknown as (RpcWire & { on(e: 'error', cb: () => void): unknown }) | null;
  if (channel) {
    channel.on('error', () => {});
    serveRpc(channel, getRoutes().handlers, (e) => log.warn('slack channel error', e));
  }
  child = c;
  reported = { state: 'disconnected', reason: 'connexion en cours' };
  log.info(`slack process starting (pid=${c.pid})`);
  let lastErr = '';
  c.stdout?.setEncoding('utf8');
  c.stdout?.on('data', () => {});
  c.stderr?.setEncoding('utf8');
  c.stderr?.on('data', (chunk: string) => {
    for (const raw of chunk.split('\n')) {
      if (!raw.trim()) continue;
      const line = redactSlackTokens(raw).replace(/^slack-bot: /, '').slice(0, 300);
      lastErr = line.slice(0, 200);
      log.warn(`slack-bot: ${line}`);
    }
  });
  c.stdin?.on('error', () => {});
  c.on('error', (e) => {
    lastErr = redactSlackTokens(e.message);
  });
  c.on('exit', (code, signal) => {
    if (child !== c) return; // a stop / restart we asked for
    child = null;
    if (quitting || !settings().enabled) return;
    if (Date.now() - startedAt > STABLE_UPTIME_MS) backoffMs = 1000;
    const error = lastErr || `exited (${signal ?? code})`;
    log.warn(`slack process exited (${signal ?? code}): ${error} — restarting in ${backoffMs} ms`);
    scheduleRetry(error);
  });
}

/** Bring the process in line with the settings + tokens: on and paired ⇒ running; anything else ⇒ stopped, nothing connects. */
async function reconcile(resetBackoff = true): Promise<void> {
  try {
    const s = settings();
    if (!s.enabled) {
      stopChild();
      untap?.();
      untap = null;
      lastReason = '';
      return;
    }
    if (!untap) untap = onBroadcast((channel, args) => {
      if (channel !== 'agent:event') return;
      getRoutes().onAgentEvent(String(args[0]), args[1] as { type: string });
      getQuestions().onAgentEvent(String(args[0]), args[1] as AgentEvent);
    });
    // #844: « stored » is not « usable » — under a locked keyring (a daemon started before any login) the ciphertext exists but does not decrypt.
    const [stored, dec] = await Promise.all([slackTokensSet(), getSlackTokens()]);
    if (quitting) return; // a stop that landed during the keyring read: never spawn behind it (#844)
    const verdict = slackTokenVerdict({ stored, usable: { bot: !!dec.bot, app: !!dec.app } });
    if (!verdict.ok) {
      stopChild();
      lastReason = verdict.reason;
      if (verdict.locked && !quitting) {
        keyringTimer = setTimeout(() => {
          keyringTimer = null;
          if (!child && !quitting) void reconcile(false);
        }, KEYRING_RECHECK_MS);
        keyringTimer.unref?.();
      }
      return;
    }
    if (child) return;
    if (resetBackoff) backoffMs = 1000;
    startChild();
  } catch (e) {
    // An OPTIONAL feature never stops main's boot.
    log.warn(`slack start failed: ${redactSlackTokens(e instanceof Error ? e.message : String(e))}`);
    stopChild();
    scheduleRetry('start failed');
  }
}

/** Boot: called once the store is loaded and the hooks socket is up. */
export function startSlackBotHost(): void {
  registerSlackRead();
  registerSlackReply();
  registerSlackEdit();
  quitting = false;
  void reconcile();
}

export function stopSlackBotHost(): void {
  quitting = true;
  stopChild();
  untap?.();
  untap = null;
}

export function slackBotView(): SlackBotView {
  const s = settings();
  let health: SlackBotHealth;
  if (!s.enabled) health = { state: 'off' };
  else if (child && reported.state === 'connected') health = { state: 'connected' };
  else health = { state: 'disconnected', reason: (child ? (reported.state === 'disconnected' ? reported.reason : undefined) : undefined) ?? (lastReason || undefined) };
  return { settings: s, health };
}

export async function slackBotSettingsView(): Promise<SlackBotSettingsView> {
  return { ...slackBotView(), tokens: await slackTokensSet(), lastDemandeAt: readLastDemandeIn(slackDir()) };
}

export async function setSlackBotSettings(patch: Partial<SlackBotSettings>): Promise<SlackBotSetResult> {
  const res = patchSlackBotSettings(store.getSlackBotSettings(), patch);
  if (!res.ok) return { ok: false, error: res.error, view: await slackBotSettingsView() };
  const before = store.getSlackBotSettings();
  await store.setSlackBotSettings(res.settings);
  log.info(`settings changed — ${before.enabled ? 'ON' : 'OFF'}→${res.settings.enabled ? 'ON' : 'OFF'}`);
  if (before.slackUserId !== res.settings.slackUserId) stopChild(); // the process reads the owner per event, but a fresh start is the clean cut
  await reconcile();
  return { ok: true, view: await slackBotSettingsView() };
}

/** A token pasted in Settings: stored in the keyring (never store.json), the process restarted so it reads the new one. */
export async function setSlackBotToken(kind: SlackTokenKind, token: string): Promise<SlackBotSetResult> {
  const t = token.trim();
  if (t && !(kind === 'bot' ? /^xoxb-/ : /^xapp-/).test(t)) return { ok: false, error: kind === 'bot' ? 'the bot token starts with xoxb-' : 'the app-level token starts with xapp-', view: await slackBotSettingsView() };
  try {
    await setSlackToken(kind, t);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), view: await slackBotSettingsView() }; // « pas de trousseau » — nothing written
  }
  log.info(`slack ${kind} token ${t ? 'saved' : 'cleared'}`); // never the value
  stopChild();
  await reconcile();
  return { ok: true, view: await slackBotSettingsView() };
}
