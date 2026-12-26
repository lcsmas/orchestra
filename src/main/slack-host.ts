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
import { orchestraHome, onBroadcast, platform } from './platform';
import { serveRpc, type RpcWire } from '../shared/acces-mobile-rpc';
import { CLOSE_INHERITED_FDS } from '../shared/acces-mobile';
import { projectSlackRepos } from '../shared/slack-repo';
import { createSlackRoutes, type SlackRoutes, type SlackRoutesDeps } from './slack-routes';
import { configureLinkedThread, linkedThreadKeyOfWorkspace, questionKeysOfWorkspace, resolveLinkedThread } from './slack-linked-thread';
import { configureSlackHeld } from './slack-held';
import { spaceLabel } from '../shared/space-name';
import { configureSlackListenings, listSlackListenings } from './slack-listening';
import { slackThreadPrompt, threadMessagesFrom, type SlackContextDeps } from './slack-request';
import { setSlackReadDeps } from './slack-read-host';
import { setSlackReplyDeps } from './slack-reply-host';
import { setSlackEditDeps } from './slack-edit-host';
import { setSlackListenDeps, type SlackThreadCheck } from './slack-listening-host';
import { configureSlackListeningTurn } from './slack-listening-turn';
import { recordUse } from './feature-store';
import { pauseRefusalById } from './pause-gate';
import { wakeHeldForMemory } from './admission-wake';
import type { SlackDirectoryUser } from '../shared/slack-listening';
import { sessionKeys } from './session-identity-host';
import { readLastSlackRequestIn, recordLastSlackRequestIn } from './slack-last-request';
import { createSlackListeningViews, type SlackListeningViews } from './slack-listening-views';
import { createSlackQuestionBridge, type SlackQuestionBridge } from './slack-question';
import { createWaitSender, type WaitSender } from './wait-send';
import { focusSettling, onSeenChange } from './hostd-focus';
import { getActiveWorkspaceId } from './hibernation-activity';
import { createSlackWaits, type SlackWaits } from './slack-wait';
import type { SentWait } from '../shared/slack-held';
import { listHumanWaits, onHumanWaitsChange, settleHumanWait } from './human-waits';
import { emptySession, foldEvents } from '../shared/agent-events';
import { isBareApproval, shouldPostWait, SLACK_WAIT_TAIL } from '../shared/slack-wait';
import { askWaitId, gateWaitId } from '../shared/human-waits-projection';
import { readHumanGatesOrNull, resolveHumanGate } from './human-gates';
import { getSlackTokens, setSlackToken, slackTokensSet, type SlackTokenKind } from './secrets';
import { slackTokenVerdict } from '../shared/host-sidecars';
import { dispatchSpawnRequest, unarchiveWorkspace } from './workspaces';
import type { AgentEvent } from '../shared/types';
import { noteClientsChanged } from './host-clients';
import { sdkAnswerAskUserQuestion, sdkAnswerPermission, sdkLiveAnswerables, sdkParkedByWorkspace, sdkSend, sdkHistory, sdkCliTurn, sdkQueuedTexts, sdkLastTurnInput, sdkRunningTurn, sdkWakeUntilStarted } from './agent-sdk';
import {
  patchSlackBotSettings,
  redactSlackTokens,
  SLACK_DM_NO_TOKEN,
  type SlackDmCoverage,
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

/** Test seam (#1075): run the Slack process from a source file instead of the installed bundle. */
let testScript: { script: string; execArgv: string[] } | null = null;
export function setSlackBotScriptForTest(script: string | null, execArgv: string[] = []): void {
  testScript = script ? { script, execArgv } : null;
}

/** Copy the bundle out of the install dir (asar / AppImage mount): ELECTRON_RUN_AS_NODE must not read from the asar. */
function installBundle(): string | null {
  if (testScript) return testScript.script;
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
/** #1082: what the running Slack process says of the owner's direct messages; `userTokenStored` answers while it has said nothing. */
let dmReported: SlackDmCoverage | null = null;
let userTokenStored: boolean | undefined;
const noUserToken: SlackDmCoverage = { covered: false, reason: SLACK_DM_NO_TOKEN };
const dmCoverage = (stored = userTokenStored): SlackDmCoverage => dmReported ?? (stored === false ? noUserToken : { covered: true });
let untap: (() => void) | null = null;
let routes: SlackRoutes | null = null;

// Seams the later tickets plug into at CONNECT — each is a one-line registration, nothing here knows their modules:
//   #817 is the DEFAULT listener (`recordLastSlackRequestIn`, Settings' « last demande »); #818 `setSlackAnswerPort(bridge.answerFromSlack)`;
//   #815 `askSlackProcess('read-thread', { key })` (the thread's messages, read by the Slack process).
// #817: the arrival of every owner demande is kept for Settings (« last demande »); a test or #818 may replace it.
let slackRequestListener: ((at: number) => void) | null = (at) => recordLastSlackRequestIn(slackDir(), at);
let answerPort: SlackRoutesDeps['answerFromSlack'] | null = null;
export function setSlackRequestListener(fn: ((at: number) => void) | null): void {
  slackRequestListener = fn;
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
    linkedThreadKeyOf: (id) => getRoutes().questionKey(id),
    openOwnerThread: (id, requestId, body) => getRoutes().openOwnerThread(id, requestId, body),
    markAnswered: (thread) => getRoutes().markAnswered(thread),
    postInThread: async (key, text) => void getRoutes().postNote(key, text),
    ownerAllows: (op) => {
      const s = settings();
      return s.enabled && !!s.slackUserId && op.user === s.slackUserId;
    },
    answer: sdkAnswerAskUserQuestion,
    answerPermission: sdkAnswerPermission,
    now: Date.now,
    log: (l) => log.info(l),
    // #1139: a listening agent's question waits for the send rule; a fil lié asks at once.
    hold: {
      asksOwner: (id) => getRoutes().asksOwner(id),
      hasThread: (id, requestId) => getRoutes().hasOwnerThread(id, requestId),
      // « Rien à faire » on its row: nothing is left to tell.
      stillParked: (id, requestId) => !dismissedAsks.has(askWaitId({ workspaceId: id, requestId })) && (sdkLiveAnswerables(id) ?? []).some((e) => e.requestId === requestId),
      changed: () => getWaitSender().poke(),
      openedAt: (id, requestId) => listHumanWaits().find((w) => w.id === askWaitId({ workspaceId: id, requestId }))?.openedAt,
      gaveUp: (requestId) => waitSender?.forget(requestId),
      now: () => Date.now(),
    },
  });
  return questions;
}

/** Test seam: a rig looks more often than every 10 s. */
let waitTiming: { tickMs?: number; startupGraceMs?: number } = {};
export function setWaitSendTimingForTest(timing: { tickMs?: number; startupGraceMs?: number }): void {
  waitTiming = timing;
}
/** #1139: the questions and permissions whose « T'attend » row the human cleared before they were sent. */
const dismissedAsks = new Set<string>();

/** #1139: the ONE sender of what waits for the owner: not while seen, after the delay, outside quiet hours, oldest first. */
let waitSender: WaitSender | null = null;
let unfollowSeen: (() => void) | null = null;
function getWaitSender(): WaitSender {
  if (waitSender) return waitSender;
  const sender = createWaitSender({
    // The daemon's one « seen » notion (#842): the attached client has the window focused ON this workspace.
    isSeen: (id) => platform.isFocused() && getActiveWorkspaceId() === id,
    unsure: focusSettling,
    follow: () => listHumanWaits().map((w) => w.workspaceId),
    settings,
    now: () => Date.now(),
    log: (l) => log.warn(l),
    ...waitTiming,
  });
  waitSender = sender;
  sender.addSource(() => getQuestions().heldPosts());
  sender.addSource(() => getWaits().pending());
  unfollowSeen = onSeenChange(() => sender.poke());
  return sender;
}

function stopWaitSender(): void {
  unfollowSeen?.();
  unfollowSeen = null;
  waitSender?.stop();
  waitSender = null;
}

function settings(): SlackBotSettings {
  return store.getSlackBotSettings();
}

/** #1138: the end of each workspace's last turn message, as its `turn-end` said it (a wait opens right after). */
const lastMessages = new Map<string, string>();
/** Behind a restart: the transcript's last assistant text. */
async function lastMessageOf(wsId: string): Promise<string | undefined> {
  const seen = lastMessages.get(wsId);
  if (seen) return seen;
  const rows = foldEvents(emptySession(wsId), await sdkHistory(wsId)).messages;
  return [...rows].reverse().find((m) => m.role === 'assistant' && !!m.text?.trim())?.text;
}

/** #1138: a sure wait in words is posted in the owner's direct messages; the reply in its thread reaches the agent. */
let waits: SlackWaits | null = null;
let unwatchWaits: (() => void) | null = null;
function getWaits(): SlackWaits {
  waits ??= createSlackWaits({
    waits: listHumanWaits,
    answered: (id, text) => {
      // A gate is ruled on where it was opened (the same call as its row's answer); its row then leaves by itself.
      const gate = readHumanGatesOrNull()?.find((g) => gateWaitId({ gateId: g.id }) === id);
      if (gate) resolveHumanGate(gate.id, text);
      else void settleHumanWait(id, 'answered');
    },
    mayPost: (id) => getWaitSender().allows(id),
    owed: (again) => {
      for (const id of again ?? []) waitSender?.forget(id);
      waitSender?.poke();
    },
    answeredInSlack: (id) => getQuestions().answeredHere(id),
    reused: (key) => getQuestions().supersede(key),
    settings,
    workspace: (id) => {
      const ws = store.getWorkspace(id);
      return ws ? { name: spaceLabel(ws), repo: store.repos.find((r) => r.path === ws.repoPath), startedFromSlack: ws.slackFilLie === true } : undefined;
    },
    gateQuestion: (waitId) => readHumanGatesOrNull()?.find((g) => gateWaitId({ gateId: g.id }) === waitId)?.question,
    lastMessage: lastMessageOf,
    mobileBase,
    postRoot: (text) => getRoutes().postOwnerRoot(text),
    postInThread: (threadTs, text) => getRoutes().postOwnerRoot(text, threadTs),
    markAnswered: (thread) => getRoutes().markAnswered(thread),
    note: (key, text) => void getRoutes().postNote(key, text),
    connected: () => slackBotView().health.state === 'connected',
    log: (l) => log.info(l),
  });
  return waits;
}

/** #1138: after anything that decides which waits are posted or marked. */
export function sweepSlackWaits(): void {
  if (slackBotView().health.state === 'connected') {
    getWaits().sweep();
    getQuestions().sweep();
  } else waitSender?.poke(); // a wait that opens in front of the human is noted as seen even while Slack is down
}

/** #1139/#1140: every wait told to the owner and still open: the wait threads, then the questions asked in a thread (#1081, a fil lié). */
export const sentSlackWaits = (): SentWait[] => {
  const parked = (wsId: string, requestId: string): boolean => (sdkLiveAnswerables(wsId) ?? []).some((e) => e.requestId === requestId);
  const questionWaits = getQuestions().sent(parked).map((q) => {
    const ws = store.getWorkspace(q.wsId);
    return { key: q.key, workspaceId: q.wsId, waitId: q.requestId, name: ws ? spaceLabel(ws) : q.wsId, line: q.line };
  });
  return [...getWaits().sent(), ...questionWaits];
};

/** A switch of the direct messages changed: what it held back is offered again, questions and permissions included. */
export function slackSwitchesChanged(): void {
  if (slackBotView().health.state === 'connected') replayLiveToSlack();
  sweepSlackWaits();
}

/** #1139: may this workspace's questions and permissions be asked in the owner's direct messages? The gate of every wait message. */
function mayAskOwner(workspaceId: string): boolean {
  const ws = store.getWorkspace(workspaceId);
  if (!ws || ws.slackFilLie === true) return false;
  return shouldPostWait({ wait: { kind: 'permission', sure: true, line: '' }, settings: settings(), repo: store.repos.find((r) => r.path === ws.repoPath), hasLinkedThread: false });
}

function mobileBase(): string {
  const am = store.getAccesMobileSettings();
  return am.tailnetHost ? `https://${am.tailnetHost}:${am.servePort}` : '';
}

/** A thread the bot opened for a wait, question and permission threads included. */
const isWaitThread = (key: string): boolean => !!resolveLinkedThread(key)?.wait || !!resolveLinkedThread(key)?.question;

/** #815: the thread as the Slack process reads it, and the owner id that labels the owner's own messages. */
const contextDeps: SlackContextDeps = {
  ownerId: () => settings().slackUserId,
  readThread: async (key) => threadMessagesFrom(await askSlackProcess('read-thread', { key })),
  // #1138: a bare approval of a wait thread approves only when it is the demande itself — a refused one must not come back as context.
  hidden: (key, m) => isWaitThread(key) && m.user === settings().slackUserId && isBareApproval(m.text ?? ''),
};

/** #815: `orchestra slack read` (hooks socket) → this workspace's fil lié thread, through the Slack process. Off / not running ⇒ 'unavailable'. */
function registerSlackRead(): void {
  setSlackReadDeps({
    verify: (id, key) => sessionKeys().verify(id, key),
    isLiveWorkspace: (id) => {
      const ws = store.getWorkspace(id);
      return !!ws && !ws.archived;
    },
    // #1078: with several linked threads, `slack read` reads the one the current demande came from.
    linkedThreadKeyOf: (id) => getRoutes().askKey(id) ?? linkedThreadKeyOfWorkspace(id),
    readThread: async (key) => (await contextDeps.readThread(key)).filter((m) => !contextDeps.hidden?.(key, m)), // #1138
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
    linkedThreadKeyOf: (id) => linkedThreadKeyOfWorkspace(id) ?? questionKeysOfWorkspace(id)[0],
    listens: (id) => listSlackListenings(id).length > 0,
    post: (id, text, to) => getRoutes().postFromAgent(id, text, to),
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
    linkedThreadKeyOf: (id) => linkedThreadKeyOfWorkspace(id) ?? questionKeysOfWorkspace(id)[0],
    listens: (id) => listSlackListenings(id).length > 0,
    edit: (id, ts, text, to) => getRoutes().editFromAgent(id, ts, text, to),
  });
}

/** #1075: the écoutes — the gates of a wake turn, and `orchestra slack open | list | close` (hooks socket). */
function registerSlackListening(): void {
  configureSlackListenings(null, (l) => log.warn(l));
  const workspaceState = (id: string): 'live' | 'archived' | 'gone' => {
    const ws = store.getWorkspace(id);
    return !ws ? 'gone' : ws.archived ? 'archived' : 'live';
  };
  configureSlackListeningTurn({
    workspaceState,
    paused: (id) => pauseRefusalById(id, 'auto') !== null,
    heldForMemory: async (id, retry) => {
      const ws = store.getWorkspace(id);
      return !!ws && wakeHeldForMemory(ws, retry, { site: 'slack-ecoute' });
    },
    start: (id, text) => sdkWakeUntilStarted(id, text), // automatic origin — never the human's
    runningTurn: sdkRunningTurn,
    onFailed: () => void recordUse(orchestraHome(), { feature: 'slack-listen', part: '/slack/ecoute', source: 'host', outcome: 'failed' }),
    log: (l) => log.warn(l),
  });
  setSlackListenDeps({
    verify: (id, key) => sessionKeys().verify(id, key),
    isLiveWorkspace: (id) => workspaceState(id) === 'live',
    bot: () => slackBotView().health,
    ownerId: () => settings().slackUserId,
    checkThread: async (channel, ts) => {
      const check = (await askSlackProcess('check-thread', { channel, ...(ts ? { ts } : {}) }, 30_000)) as SlackThreadCheck;
      if (check.botUserId) getRoutes().noteBotUserId(check.botUserId);
      return check;
    },
    listUsers: async (bots) => (await askSlackProcess('list-users', { bots }, 90_000)) as SlackDirectoryUser[],
    directMessages: async () => dmCoverage((await slackTokensSet()).user),
  });
  slackListeningViews(); // #1079: pushes on every store change from boot
}

/** The routes served to the Slack process. */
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
    cliTurn: sdkCliTurn,
    queuedInputs: sdkQueuedTexts,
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
      healthChanged();
      sweepSlackWaits(); // #1138: a wait opened, or ended, while Slack was down
    },
    onSlackRequest: (at) => slackRequestListener?.(at),
    waitReply: (key, text, ts) => getWaits().reply(key, text, ts),
    mayAskOwner,
    sentWaits: sentSlackWaits,
    answerFromSlack: (i) => (answerPort ? answerPort(i) : getQuestions().answerFromSlack(i)),
    turnInput: sdkLastTurnInput, // #1075: read while the `turn-end` is broadcast, before the next queued turn starts
    setDmCoverage: (c) => {
      dmReported = c;
      healthChanged();
    },
    featureHome: orchestraHome, // #1047
    workspaceName: (id) => {
      const ws = store.getWorkspace(id);
      return ws ? spaceLabel(ws) : undefined;
    },
    info: (l) => log.info(l),
  });
  return routes;
}

/** #1079: the écoutes as every view shows them (row, strips), red while nothing is heard. */
let listeningViews: SlackListeningViews | null = null;
export function slackListeningViews(): SlackListeningViews {
  listeningViews ??= createSlackListeningViews({
    down: () => slackBotView().health.state !== 'connected',
    directMessages: () => dmCoverage().covered,
    channelName: async (channel) => {
      const name = await askSlackProcess('channel-name', { channel });
      return typeof name === 'string' ? name : undefined;
    },
    push: (snapshot) => platform.broadcast('slack:ecoutes', snapshot),
  });
  return listeningViews;
}
/** Call after anything that can change `slackBotView().health`. */
function healthChanged(): void {
  listeningViews?.refresh();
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
  dmReported = null;
  if (c && c.exitCode === null && c.signalCode === null) {
    log.info(`stopping slack process (pid=${c.pid})`);
    c.stdin?.end();
    c.kill('SIGTERM');
  }
  healthChanged();
}

function startChild(): void {
  const script = installBundle();
  if (!script) {
    scheduleRetry('slack bundle missing');
    return;
  }
  configureLinkedThread(path.join(slackDir(), 'fil-lie.json'));
  // Allowlisted env: nothing of main's environment (no API key, no token) reaches the network-facing process.
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1', PATH: process.env.PATH ?? '/usr/bin:/bin' };
  const startedAt = Date.now();
  const viaBash = process.platform === 'linux' && fs.existsSync('/bin/bash');
  const argv = [...(testScript?.execArgv ?? []), script];
  const c = viaBash
    ? spawn('/bin/bash', ['-c', CLOSE_INHERITED_FDS, 'orchestra-slack-bot', process.execPath, ...argv], { env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
    : spawn(process.execPath, argv, { env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const channel = c.stdio[3] as unknown as (RpcWire & { on(e: 'error', cb: () => void): unknown }) | null;
  if (channel) {
    channel.on('error', () => {});
    serveRpc(channel, getRoutes().handlers, (e) => log.warn('slack channel error', e));
  }
  child = c;
  dmReported = null;
  reported = { state: 'disconnected', reason: 'connexion en cours' };
  healthChanged();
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
    healthChanged();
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
      const ev = args[1] as AgentEvent;
      if (ev.type === 'turn-end' && ev.resultText?.trim()) lastMessages.set(String(args[0]), ev.resultText.slice(-4 * SLACK_WAIT_TAIL));
    });
    // #844: « stored » is not « usable » — under a locked keyring (a daemon started before any login) the ciphertext exists but does not decrypt.
    userTokenStored = (await slackTokensSet()).user; // #1082: said even when the process cannot start
    healthChanged();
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
  registerSlackListening();
  quitting = false;
  getWaitSender(); // dated at boot: what was already waiting then gets the app time to say what is in front of the human
  configureSlackHeld(path.join(slackDir(), 'held.json')); // #1140: before any end of a wait is noted, process or not
  unwatchWaits ??= onHumanWaitsChange((change) => {
    if (change.type === 'settled') {
      if (change.how === 'dismissed') dismissedAsks.add(change.wait.id);
      getWaits().ended(change.wait, change.how); // #1140: connected or not
    }
    sweepSlackWaits();
  });
  void reconcile();
}

export function stopSlackBotHost(): void {
  quitting = true;
  stopWaitSender();
  stopChild();
  untap?.();
  untap = null;
  unwatchWaits?.();
  unwatchWaits = null;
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
  const tokens = await slackTokensSet();
  return { ...slackBotView(), tokens, directMessages: dmCoverage(tokens.user), lastDemandeAt: readLastSlackRequestIn(slackDir()) };
}

export async function setSlackBotSettings(patch: Partial<SlackBotSettings>): Promise<SlackBotSetResult> {
  const res = patchSlackBotSettings(store.getSlackBotSettings(), patch);
  if (!res.ok) return { ok: false, error: res.error, view: await slackBotSettingsView() };
  const before = store.getSlackBotSettings();
  await store.setSlackBotSettings(res.settings);
  log.info(`settings changed — ${before.enabled ? 'ON' : 'OFF'}→${res.settings.enabled ? 'ON' : 'OFF'}`);
  if (before.slackUserId !== res.settings.slackUserId) stopChild(); // the process reads the owner per event, but a fresh start is the clean cut
  await reconcile();
  waitSender?.poke(); // #1139: a new delay or new quiet hours apply to what is already held
  slackSwitchesChanged(); // the messages may just have been switched on
  return { ok: true, view: await slackBotSettingsView() };
}

/** A token pasted in Settings: stored in the keyring (never store.json), the process restarted so it reads the new one. */
export async function setSlackBotToken(kind: SlackTokenKind, token: string): Promise<SlackBotSetResult> {
  const t = token.trim();
  const shape = { bot: [/^xoxb-/, 'the bot token starts with xoxb-'], app: [/^xapp-/, 'the app-level token starts with xapp-'], user: [/^xoxp-/, 'the user token starts with xoxp-'] } as const;
  if (!Object.hasOwn(shape, kind)) return { ok: false, error: 'the token kind is bot, app or user', view: await slackBotSettingsView() };
  if (t && !shape[kind][0].test(t)) return { ok: false, error: shape[kind][1], view: await slackBotSettingsView() };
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
