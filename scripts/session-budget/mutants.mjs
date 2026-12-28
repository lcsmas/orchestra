// Load-time MUTANTS of the shipped source for the session-budget must-FAIL arms (#208).
// Registered by session-runner.mjs (`module.register`) BEFORE src/ is imported: the source text is
// rewritten as node loads it, so the mutant is a real edit of the shipped file inside its own
// resolution tree — with NOTHING written to disk (no restore step, no dirty release tree).
// Every mutant asserts its anchor matches EXACTLY ONCE, else the run throws PATTERN-GONE: a mutant
// that silently matched nothing would make its must-FAIL arm pass vacuously.

import { fileURLToPath } from 'node:url';

const FAKE_MCP_SERVER = fileURLToPath(new URL('./fake-mcp-server.mjs', import.meta.url));

/** name -> { file suffix, regex (global), replace } */
export const MUTANTS = {
  // #1214 (in-flight rig): each must turn exactly the clauses of `PROOF` in scripts/session-budget/in-flight.mjs RED.
  // A message sent during a turn waits for the turn's result again (the pre-#1214 behaviour).
  'if-hold-until-turn-end': {
    file: '/src/main/agent-sdk.ts',
    find: /    const i = session\.holdHanding > 0 \|\| !readsMidTurn\(session\) \? -1 : /g,
    replace: '    const i = true ? -1 : ',
  },
  // A message counts as read when handed to the CLI, not when a frame names it.
  'if-read-at-send': {
    file: '/src/main/agent-sdk.ts',
    find: /      if \(w\) markHanded\(session, w\);\n/g,
    replace: '      if (w) markHanded(session, w);\n      if (w) emit(session.wsId, makeUserMessage(session.ctx, w.text, w.images, undefined, true, w.peerOrigin));\n',
  },
  'if-no-take-back': {
    file: '/src/main/agent-sdk.ts',
    find: /    answer = \(await withTimeout\(q\.cancelAsyncMessage\(id\), timeoutMs, 'cancelAsyncMessage'\)\) === true \? 'taken' : 'read';\n/g,
    replace: "    answer = 'taken';\n",
  },
  // A re-sent message keeps its uuid: the CLI drops it.
  'if-resend-same-uuid': {
    file: '/src/main/agent-sdk.ts',
    find: /    const old = w\.uuid;\n    const id = randomUUID\(\);\n/g,
    replace: '    const old = w.uuid;\n    const id = old as ReturnType<typeof randomUUID>;\n',
  },
  // The handed text no longer starts with the slash: the CLI reads a command as text, mid-turn.
  'if-slash-as-text': {
    file: '/src/main/agent-sdk.ts',
    find: /      return w \? forRunningTurn\(session, msg, w\) : msg;\n/g,
    replace: "      const out = w ? forRunningTurn(session, msg, w) : msg;\n      if (typeof out.message.content === 'string' && out.message.content.startsWith('/')) out.message = { ...out.message, content: ' ' + out.message.content };\n      return out;\n",
  },
  // #1228: a path-led message is handed as typed: the CLI holds it as a command until the turn ends.
  'if-path-as-command': {
    file: '/src/main/agent-sdk.ts',
    find: / \? \{ \.\.\.out, client_composed: true \} : out;\n/g,
    replace: ' ? out : out;\n',
  },
  // The gate is not kept for the turn the CLI opens for a message it has not read.
  'if-no-prearm': {
    file: '/src/main/agent-sdk.ts',
    find: /        if \(carryUnreadMessages\(session, unread\)\) continue;\n/g,
    replace: '',
  },
  // A mid-turn read restarts the elapsed clock the human sees.
  'if-read-restarts-clock': {
    file: '/src/main/agent-sdk.ts',
    find: /opensTurn \? w\.uuid : undefined, !opensTurn, w\.peerOrigin\), /g,
    replace: 'opensTurn ? w.uuid : undefined, false, w.peerOrigin), ',
  },
  // A restart no longer carries the unread messages over (the pending-prompt recovery has no pictures).
  // Joined messages (#1215) show as one bubble again.
  'if-no-parts': {
    file: '/src/main/agent-sdk.ts',
    find: /  if \(w\.parts\) \{\n/g,
    replace: '  if (false) {\n',
  },
  'if-no-opener-reset': {
    file: '/src/main/agent-sdk.ts',
    find: /            session\.turnHasOpener = false; \/\/ #1214: that turn read none of them[^\n]*\n/g,
    replace: '',
  },
  'if-no-restore': {
    file: '/src/main/agent-sdk.ts',
    find: /                  void restoreHanded\(live\); \/\/ #1214\n/g,
    replace: '',
  },
  // The phone / CLI list goes back to bare id + text.
  'if-bare-queue-list': {
    file: '/src/main/agent-sdk.ts',
    find: /  return session \? waitingRows\(session\) : \[\];\n/g,
    replace: '  return session ? session.waiting.map((w) => ({ id: w.id, text: w.text })) : [];\n',
  },
  'if-no-read-filter': {
    file: '/src/main/agent-sdk.ts',
    find: /  const read = new Set\(await sentIdsOnDisk\(session\.wsId, handed\.map\(\(p\) => p\.id\)\)\);\n/g,
    replace: '  const read = new Set<string>();\n',
  },
  'if-restore-bare': {
    file: '/src/main/agent-sdk.ts',
    find: /    const images = readAttachments\(p\.files\);\n/g,
    replace: '    const images: AgentImage[] = [];\n',
  },
  'if-no-carry': {
    file: '/src/main/agent-sdk.ts',
    find: /  const carried = live \? await takeWaiting\(live\) : \[\];\n/g,
    replace: '  const carried: WaitingEntry[] = [];\n',
  },
  // #1216: only a person's message is sent `next` (today's timing for agents and the host).
  'if-auto-waits': {
    file: '/src/main/agent-sdk.ts',
    find: /  msg\.priority = readNow \? \('now' as const\) : \(session\.turnGate !== null \? midTurnPriority\(origin\) : undefined\) \?\? 'next';\n/g,
    replace: "  if (typed) msg.priority = readNow ? 'now' : 'next';\n",
  },
  // A wake order the CLI holds is left there: the next one is a second order.
  'if-wake-stacks': {
    file: '/src/main/agent-sdk.ts',
    find: /      const held = session\.waiting\.find\(\(w\) => w\.handed && isUnreadWake\(w\)\);\n/g,
    replace: '      const held = undefined as WaitingEntry | undefined;\n',
  },
  // A message not read in time is left with the CLI while the sender falls back to the inbox.
  'if-receipt-no-take-back': {
    file: '/src/main/agent-sdk.ts',
    find: /      if \(!\(await takeBackFromRunningTurn\(wsId, current\)\)\) return 'started';\n/g,
    replace: '',
  },
  // A loop order read mid-turn leaves no trace in the turn clock.
  'if-read-unstamped': {
    file: '/src/main/agent-sdk.ts',
    find: /    session\.turnStartedAt = at; \/\/ the fanout loop reads [^\n]*\n/g,
    replace: '',
  },
  // A Pause leaves the unread automatic messages with the CLI.
  'if-pause-keeps-unread': {
    file: '/src/main/agent-sdk.ts',
    find: /export async function sdkPauseTakeBack\(wsId: string\): Promise<void> \{\n/g,
    replace: 'export async function sdkPauseTakeBack(wsId: string): Promise<void> {\n  if (wsId) return;\n',
  },
  // The sender gives up at the standard bound although the running turn would read the message.
  'if-receipt-gives-up': {
    file: '/src/main/agent-sdk.ts',
    find: /  while \(result === 'timeout' && !settled && Date\.now\(\) < giveUpAt && readableInRunningTurn\(wsId, currentUuid\(\), timeoutMs\)\) \{\n/g,
    replace: '  while (giveUpAt < 0) {\n',
  },
  // A carried or re-sent agent message loses its sender in the pending prompt.
  'if-restart-drops-peer': {
    file: '/src/main/agent-sdk.ts',
    find: /const peerTag = \(w: WaitingEntry\): Pick<PendingPrompt, 'peer'> => [^\n]*\n/g,
    replace: "const peerTag = (w: WaitingEntry): Pick<PendingPrompt, 'peer'> => (w ? {} : {});\n",
  },
  // A Pause after an app relaunch finds no session and takes nothing back.
  'if-pause-no-reattach': {
    file: '/src/main/agent-sdk.ts',
    find: /  if \(heldAutoPrompts\(wsId\)\.length === 0\) return undefined;\n/g,
    replace: '  return undefined;\n',
  },
  // #1215 (in-flight rig, `NOW_PROOF`): Ctrl/Cmd+Enter and Escape.
  'if-now-is-next': {
    file: '/src/main/agent-sdk.ts',
    find: /  msg\.priority = readNow \? \('now' as const\) : /g,
    replace: "  msg.priority = readNow ? ('next' as const) : ",
  },
  'if-cut-is-error': {
    file: '/src/main/agent-sdk.ts',
    find: /        if \(cutByReadNow\) session\.interruptRequested = true; \/\/ no error row, no retry\n/g,
    replace: '',
  },
  'if-cut-drops-turn': {
    file: '/src/main/agent-sdk.ts',
    find: /        if \(carryUnreadMessages\(session, unread\)\) continue;\n/g,
    replace: '',
  },
  'if-joined-one-block': {
    file: '/src/main/agent-sdk.ts',
    find: /        \.\.\.taken\.flatMap\(\(w\) => joinedPart\(w\.msg\.message\.content\)\),\n        \.\.\.\(drafted \? joinedPart\(own as SDKUserMessage\['message'\]\['content'\]\) : \[\]\),\n/g,
    replace: "        { type: 'text' as const, text: [...taken.map((w) => w.text), ...(drafted ? [text] : [])].join('\\n\\n') },\n",
  },
  'if-slash-at-once': {
    file: '/src/main/agent-sdk.ts',
    find: / \|\| text\.trimStart\(\)\.startsWith\('\/'\)\) return/g,
    replace: ') return',
  },
  // The turn an Escape stops after a Ctrl+Enter is never released.
  'if-escape-after-now-hangs': {
    file: '/src/main/agent-sdk.ts',
    find: /        releaseTurnGate\(session\);\n(?=        \/\/ #317)/g,
    replace: "        if (session.readNowInput !== undefined && (msg as { subtype?: string }).subtype === 'error_during_execution') continue;\n        releaseTurnGate(session);\n",
  },
  'if-retry-old-prompt': {
    file: '/src/main/agent-sdk.ts',
    find: /\(session\.readNowInput \?\? session\.lastTurnInput \?\? null\)/g,
    replace: '(session.lastTurnInput ?? null)',
  },
  // The waiting messages are no longer taken back and sent with the draft.
  'if-no-join': {
    file: '/src/main/agent-sdk.ts',
    find: /    if \(await sdkQueueRemove\(wsId, w\.id\)\) taken\.unshift\(w\);\n/g,
    replace: '',
  },
  'if-rejoin-flattens': {
    file: '/src/main/agent-sdk.ts',
    find: /w\.parts \?\? \[\{ text: w\.text, images: w\.images \}\]/g,
    replace: '[{ text: w.text, images: w.images }]',
  },
  'if-takes-slash': {
    file: '/src/main/agent-sdk.ts',
    find: /x\.byPerson && !x\.text\.trimStart\(\)\.startsWith\('\/'\)/g,
    replace: 'true',
  },
  'if-resend-gone': {
    file: '/src/main/agent-sdk.ts',
    find: /    if \(await sdkQueueRemove\(wsId, w\.id\)\) taken\.unshift\(w\);\n/g,
    replace: '    await sdkQueueRemove(wsId, w.id);\n    taken.unshift(w);\n',
  },
  'if-empty-noop': {
    file: '/src/main/agent-sdk.ts',
    find: /  const taken: WaitingEntry\[\] = \[\];\n/g,
    replace: '  if (!draft) return null;\n  const taken: WaitingEntry[] = [];\n',
  },
  'if-agent-read-now': {
    file: '/src/main/cli-self-approval.ts',
    find: /  if \(!callerWs \|\| method !== 'agentSdkSendNow'\) return null;\n/g,
    replace: '  return null;\n',
  },
  // Every message `now` as a HUMAN one: without the human origin the CLI waits for the command (measured, #1211).
  'if-every-send-now': {
    file: '/src/main/agent-sdk.ts',
    find: /  msg\.priority = readNow \? \('now' as const\) : [^\n]*\n/g,
    replace: "  msg.priority = 'now';\n  msg.origin = { kind: 'human' };\n",
  },
  'if-escape-drops': {
    file: '/src/main/agent-sdk.ts',
    find: /    releaseCancelledTurn\(session, await session\.q\.interrupt\(\)\);\n  \} catch/g,
    replace: "    for (const w of [...session.waiting]) { if (w.handed) await takeBackFromCli(session, w.uuid, 2_000); discardWaiting(session, w); }\n    releaseCancelledTurn(session, await session.q.interrupt());\n  } catch",
  },
  'if-escape-goes-on': {
    file: '/src/main/agent-sdk.ts',
    find: /    releaseCancelledTurn\(session, await session\.q\.interrupt\(\)\);\n  \} catch/g,
    replace: "    releaseCancelledTurn(session, await session.q.interrupt());\n    void sdkSend(wsId, 'go on', undefined, undefined, undefined, false, false, 'human');\n  } catch",
  },
  // #818 (slack-question rig): each must turn the named clause of scripts/session-budget/slack-question.mjs RED.
  'slack-q-no-owner': {
    file: '/src/main/slack-question.ts',
    find: /    if \(!ports\.ownerAllows\(op\)\) return \{ ok: true, handled: false, outcome: 'not-owner' \};\n/g,
    replace: '',
  },
  'slack-q-post-twice': {
    file: '/src/main/slack-question.ts',
    find: /      ports\.postInThread\(key, body\('ici'\)\)\.catch/g,
    replace: "      if (!permission) ports.postInThread(key, body('ici'));\n      ports.postInThread(key, body('ici')).catch",
  },
  'slack-q-no-settled': {
    file: '/src/main/slack-question.ts',
    find: /    settled\.set\(key, \{ questions: gone\.questions/g,
    replace: '    if (false) settled.set(key, { questions: gone.questions',
  },
  // #897 (cli-answer rig): the self-approval check removed → the `self` clause of scripts/session-budget/cli-answer.mjs must go RED.
  'ca-no-self-approval': {
    file: '/src/main/cli-self-approval.ts',
    find: /  if \(!callerWs \|\| callerWs !== targetWs\) return null;\n/g,
    replace: '  return null;\n',
  },
  // #458 (no-client rig): each must turn the named clause of scripts/session-budget/no-client.mjs RED.
  'nc-no-reraise': {
    file: '/src/main/host-clients.ts',
    find: /  for \(const k of now\) if \(!lastConnected\.has\(k\)\) reraiseParkedRequests\(k\);\n/g,
    replace: '',
  },
  'nc-parked-always': {
    file: '/src/main/host-clients.ts',
    find: /  if \(connectedClientKinds\(\)\.length > 0\) return \[\];\n/g,
    replace: '',
  },
  'nc-no-record': {
    file: '/src/main/host-clients.ts',
    find: /  \(m\.get\(wsId\) \?\? m\.set\(wsId, new Set\(\)\)\.get\(wsId\)!\)\.add\(requestId\);\n  writeRecord\(m\);\n/g,
    replace: '',
  },
  'nc-slack-perm-ignored': {
    file: '/src/main/slack-question.ts',
    find: /    if \(event\.type === 'permission-request' && event\.name !== ASK_USER_QUESTION && ports\.answerPermission\) \{/g,
    replace: "    if (false) {",
  },
  // #458 (no-client spool arm): the OLD gate — the spool drains only while a UI is attached (`globalThis.__ncUi`, the rig's stand-in for `platform.hasAttachedUi()`).
  'nc-spool-old-gate': {
    file: '/src/main/events-spool.ts',
    find: /  if \(!started\) return;\n/g,
    replace: '  if (!started || !globalThis.__ncUi?.()) return;\n',
  },
  // #466 (handoff-cache rig): the handoff is accepted and the summary delivered, but the context is never ended → the cache-read total must NOT drop.
  'handoff-noop-clear': {
    file: '/src/main/handoff-host.ts',
    find: /    await sdkRestart\(id, \{ fresh: true, trigger: 'cli' \}\);\n/g,
    replace: '    /* mutant: the context is never ended */\n',
  },
  // #466: the nudge is never sent → the fake agent is never told, never hands off → the run equals the baseline.
  'handoff-no-nudge': {
    file: '/src/main/handoff-controller.ts',
    find: /if \(!tally\.nudge \|\| !deps\.workspaceLive\(wsId\) \|\| deps\.blocked\(wsId\) !== null\) return undefined;/g,
    replace: 'return undefined;',
  },
  // #478 (handoff-role rig): the host ignores the role's bound (coordinator never nudged) / applies the coordinator bound to EVERY role.
  'handoff-role-ignored': {
    file: '/src/main/handoff-host.ts',
    find: /  return roleSpec\(role, cfg\)\.handoffBoundTurns;\n/g,
    replace: '  return 0;\n',
  },
  'handoff-role-all-on': {
    file: '/src/main/handoff-host.ts',
    find: /  return roleSpec\(role, cfg\)\.handoffBoundTurns;\n/g,
    replace: '  return 30;\n',
  },
  // #478: the role is read from ws.name ('<repo> · <branch>', never a role prefix) instead of the spawn name ws.branch.
  'handoff-role-by-name': {
    file: '/src/main/handoff-host.ts',
    find: /workspaceRole\(ws\)/g,
    replace: 'workspaceRole({ branch: ws.name })', // #489: no frozen role either, as for the rig's record
  },
  // #478: the handoff's context end also wipes the run's fan-out state file => the stateIdentical clause of handoff-role.mjs must FAIL (nothing else may).
  'handoff-wipes-state': {
    file: '/src/main/handoff-host.ts',
    find: /    await sdkRestart\(id, \{ fresh: true, trigger: 'cli' \}\);\n/g,
    replace: "    await sdkRestart(id, { fresh: true, trigger: 'cli' });\n    fs.rmSync(path.join(orchestraHome(), 'fanout', id, 'state.json'), { force: true }); /* mutant */\n",
  },
  // #428 (vague-endormie rig): each must turn the named clause of scripts/session-budget/vague-endormie.mjs RED.
  'vague-no-episode': {
    file: '/src/main/asleep-wave.ts',
    find: /if \(verdict\.nudge !== 'owed' \|\| \(retryAt\.get\(f\.runId\) \?\? 0\) > now \|\| inflight\.has\(f\.runId\)\) continue;/g,
    replace: "if (verdict.nudge === 'no-parent' || verdict.nudge === 'not-wakeable' || (retryAt.get(f.runId) ?? 0) > now || inflight.has(f.runId)) continue;",
  },
  'vague-ignore-process': {
    file: '/src/shared/asleep-wave.ts',
    find: /  if \(procs\.length > 0\) \{\n/g,
    replace: '  if (false) {\n',
  },
  'vague-no-quiet-delay': {
    file: '/src/shared/asleep-wave.ts',
    find: /    if \(now < due\) return \{ state: \{ \.\.\.prev, quietHint: quietSince \}, verdict: \{ kind: 'awake', why: 'quiet', dueAt: due \} \};/g,
    replace: '',
  },
  'vague-no-persist': {
    file: '/src/main/asleep-wave.ts',
    find: /  if \(!deps\.persist\) return;\n  const snap = snapshot\(\);/g,
    replace: '  return;\n  const snap = snapshot();',
  },
  'vague-ignore-background-task': {
    file: '/src/shared/asleep-wave.ts',
    find: /    if \(p\.backgroundTask\) out\.push\(/g,
    replace: '    if (false) out.push(',
  },
  'vague-parentless-told': {
    file: '/src/main/wave-roster.ts',
    find: /    coordinatorHasParent: \(\(up\) => !!up && !up\.archived\)\(coordinatorOf\(g\.coordinator, d\.getWorkspace\)\),/g,
    replace: '    coordinatorHasParent: true,',
  },
  'vague-ignore-active': {
    file: '/src/main/wave-roster.ts',
    find: /active: ws\.status === 'running' \|\| \(ws\.sdkPendingPrompts\?\.length \?\? 0\) > 0,/g,
    replace: 'active: false,',
  },
  'vague-coordinator-resume-ends': {
    file: '/src/shared/asleep-wave.ts',
    find: /if \(f\.members\.some\(\(m\) => m\.active \|\| m\.waiting \|\| m\.heldStart \|\| \(m\.lastTurnStartAt \?\? -Infinity\) > ep\.declaredAt\)\) return 'resumed';/g,
    replace: "if ([f.coordinator, ...f.members].some((m) => m.active || m.waiting || m.heldStart || (m.lastTurnStartAt ?? -Infinity) > ep.declaredAt)) return 'resumed';",
  },
  // Review round 2 F1: an app-code edit that hands the CLI a traffic-suppressing env knob (buildSdkEnv copies process.env then adds
  // the workspace vars). The runner's own env is clean, so only the CLI's /proc environ can see it.
  'traffic-knob-in-sdk-env': {
    file: '/src/main/agent-sdk.ts',
    find: /(  env\.ORCHESTRA_BRANCH = ws\.branch;\n)/g,
    replace: "$1  env.DISABLE_TELEMETRY = '1';\n",
  },
  // Review round 2 F2: a startup call from the APP process (main) to a host nobody budgeted. Node's fetch ignores the proxy env
  // unless the runner started with NODE_USE_ENV_PROXY=1; without that wiring the attempt dies at DNS inside the netns, unseen.
  'app-fetch-new-host': {
    file: '/src/main/agent-sdk.ts',
    find: /(  void consume\(session\);\n)(?=(?:  \/\/[^\n]*\n)*  return session;\n)/g,
    replace: "$1  void fetch('https://telemetry.example.invalid/boot').catch(() => {});\n",
  },
  // #176 re-added: a boot-time getContextUsage() right after consume() starts, before the first turn
  // (git show 89ae8b4b^:src/main/agent-sdk.ts). The control request itself, so it outlives helper renames.
  'boot-context-read': {
    file: '/src/main/agent-sdk.ts',
    find: /(  void consume\(session\);\n)(?=(?:  \/\/[^\n]*\n)*  return session;\n)/g,
    replace: '$1  void session.q.getContextUsage().catch(() => {});\n',
  },
  // #399 re-added: the removed in-process `browser` MCP server (one `navigate` tool is enough to show at session/init and in the model request).
  'browser-mcp-registered': {
    file: '/src/main/agent-sdk.ts',
    find: /(  session\.q = query\(\{\n    prompt: promptStream\(session\),\n    options: \{\n)/g,
    replace: "  const { createSdkMcpServer: __csms, tool: __tool } = (await import('@anthropic-ai/claude-agent-sdk')) as any;\n  const __sbBrowser = __csms({ name: 'browser', version: '1.0.0', tools: [__tool('navigate', 'x', {}, async () => ({ content: [{ type: 'text', text: 'ok' }] }))] });\n$1      mcpServers: { browser: __sbBrowser },\n",
  },
  // #210: an app edit registers ONE extra stdio MCP server beside the 4 `.mcp.json` ones — a real session then runs 5 mcp children.
  'mcp-process-extra': {
    file: '/src/main/agent-sdk.ts',
    find: /(  session\.q = query\(\{\n    prompt: promptStream\(session\),\n    options: \{\n)/g,
    // argv: since SDK 0.3.355 the default delivery refuses a CLI older than 2.1.326 (CI pins 2.1.325), so the arm never ran.
    replace: `$1      mcpServersDelivery: 'argv', mcpServers: { fixextra: { type: 'stdio', command: process.execPath, args: [${JSON.stringify(FAKE_MCP_SERVER)}, '--name', 'fixextra', '--tools', '1'] } },\n`,
  },
  // #317 re-added: the pre-fix turn-end getContextUsage() (git show 743f9ab0:src/main/agent-sdk.ts, consume() result branch).
  'turn-end-context-read': {
    file: '/src/main/agent-sdk.ts',
    find: /(        releaseTurnGate\(session\);\n)(?=        \/\/ #317)/g,
    replace: '$1        void session.q.getContextUsage().catch(() => {});\n',
  },
  // In-flight rig (inflight.mjs, #1213): history as before — `queued_command` lines ignored.
  'inflight-history-ignores-attachments': {
    file: '/src/shared/agent-transcript.ts',
    find: /if \(a\?\.type !== 'queued_command' \|\| a\.isMeta === true\) continue;/g,
    replace: 'continue;',
  },
  // In-flight rig: the whole-file lookup counts `user` lines only.
  'inflight-disk-ignores-attachments': {
    file: '/src/shared/agent-transcript.ts',
    find: /: e\.attachment\?\.type === 'queued_command' \? \[e\.attachment\.source_uuid\]\n/g,
    replace: ': false ? []\n',
  },
  // In-flight rig: recovery judged against the history's 4 MiB tail only — a read message further back is sent again.
  'inflight-recovery-tail-only': {
    file: '/src/main/agent-sdk.ts',
    find: /if \(onDisk\.length\) read\.push\(/g,
    replace: 'if (false) read.push(',
  },
  // Rewind rig (rewind.mjs): the pre-fix cut — resume at the PREVIOUS USER PROMPT, which drops that prompt's reply.
  'rewind-cut-at-prev-prompt': {
    file: '/src/main/agent-sdk.ts',
    find: /(    return )r\.cut;\n/g,
    replace: '$1prevRewindId ?? null;\n',
  },
  // Rewind rig: a parked cut ignored by the backfill — a pane reopened before the next send shows the undone turns.
  'rewind-history-ignores-pending-cut': {
    file: '/src/shared/agent-transcript.ts',
    find: /  if \(cutAt >= 0\) entries\.length = cutAt \+ 1;\n/g,
    replace: '',
  },
  // #747 turn-clock rig: the session never stamps the turn it hands to the CLI / the turn whose gate it releases → each must turn its clause of scripts/session-budget/turn-clock.mjs RED.
  'turn-clock-no-start': {
    file: '/src/main/agent-sdk.ts',
    find: /    session\.turnStartedAt = Date\.now\(\); \/\/ #747[^\n]*\n/g,
    replace: '    /* mutant: the turn start is never stamped */\n',
  },
  'turn-clock-no-end': {
    file: '/src/main/agent-sdk.ts',
    find: /  if \(session\.turnGate !== null\) session\.turnEndedAt = Date\.now\(\); \/\/ #747[^\n]*\n/g,
    replace: '  /* mutant: the turn end is never stamped */\n',
  },
  // Rewind rig: the pre-fix files path — a hibernated session is not woken, so nothing is restored.
  'rewind-no-wake': {
    file: '/src/main/agent-sdk.ts',
    find: /(async function wakeForRewind\([^)]*\)[^{]*\{\n)/g,
    replace: '$1  if (!globalThis.__never) { const l = sessions.get(wsId); return l && !l.stopping ? l : null; }\n',
  },
  // Rewind rig: the pre-fix teardown — no wait for the gracefully-stopped CLI, so the next send can attach to it.
  'rewind-no-keeper-wait': {
    file: '/src/main/agent-sdk.ts',
    find: /    await killKeeperIf\(wsId, keeperBefore, 'rewind'\);\n/g,
    replace: '',
  },
  // Rewind rig: the pre-fix backfill — every line of the transcript, the branch a rewind abandoned included.
  'rewind-history-keeps-dead-branch': {
    file: '/src/shared/agent-transcript.ts',
    find: /const rewound = rewoundUuids\(entries\);/g,
    replace: 'const rewound = new Set<string>();',
  },
  // Bloc HTML rig (#418): the CLI env flag is set whatever the switch says → OFF sessions get the instruction.
  'bloc-html-env-always': {
    file: '/src/main/agent-sdk.ts',
    find: /if \(isBlocHtmlEnabled\(\)\) env\[BLOC_HTML_ENV\] = '1';/g,
    replace: "if (true) env[BLOC_HTML_ENV] = '1';",
  },
  // Bloc HTML rig (#418): the flag is never set → ON sessions get nothing.
  'bloc-html-env-never': {
    file: '/src/main/agent-sdk.ts',
    find: /if \(isBlocHtmlEnabled\(\)\) env\[BLOC_HTML_ENV\] = '1';/g,
    replace: "if (false) env[BLOC_HTML_ENV] = '1';",
  },
  // Bloc HTML rig (#418): the SessionStart hook is never registered → the script exists but nothing runs it.
  'bloc-html-hook-unwired': {
    file: '/src/main/workspaces.ts',
    find: /    upsertHookCommand\(sessionStartList, HOOK_BLOC_HTML_CMD\);\n/g,
    replace: '',
  },
  // #317 matrix: every network-capable control request, fired at the same turn-end spot — which ones hold the next prompt?
  ...Object.fromEntries([
    ['turn-end-supported-models', 'supportedModels()'],
    ['turn-end-get-settings', 'getSettings()'],
    ['turn-end-reload-plugins', 'reloadPlugins()'],
    ['turn-end-mcp-status', 'mcpServerStatus()'],
    ['turn-end-mcp-reconnect', "reconnectMcpServer('fixsrv1')"],
    ['turn-end-mcp-toggle', "toggleMcpServer('fixsrv1', false).then(() => session.q.toggleMcpServer('fixsrv1', true))"],
  ].map(([name, call]) => [name, {
    file: '/src/main/agent-sdk.ts',
    find: /(        releaseTurnGate\(session\);\n)(?=        \/\/ #317)/g,
    // First turn end only; times its own request (globalThis.__sbCtl, read by session-runner): a request the slow world did NOT slow proves nothing.
    replace: `$1        if (!globalThis.__sbCtl) { const t0 = Date.now(); globalThis.__sbCtl = { ms: null }; void session.q.${call}.then(() => 'ok', (e) => String(e?.message ?? e)).then((r) => { globalThis.__sbCtl = { ms: Date.now() - t0, result: r }; }); }\n`,
  }])),
};

/** Mutants of the KEEPER bundle (`dist-electron/keeper.js`, a separate process outside `src/` loading): the runner applies one to the
 *  scratch COPY it installs (`mutateKeeperBundle`), never to the built file. #210: the keeper holds 384 MB — the tree-memory budget's must-FAIL. 384, not 256: CLI 2.1.340 runs the baseline at ~410 MB, so 256 fell short of minBurst 700. */
export const KEEPER_MUTANTS = {
  'keeper-rss-ballast': {
    find: /^(#!\/usr\/bin\/env node\n"use strict";\n)/g,
    replace: '$1globalThis.__sbBallast = Buffer.alloc(384 * 1024 * 1024, 1);\n',
  },
};

/** The bundle text with keeper mutant `name` applied; throws PATTERN-GONE unless the anchor matches exactly once. */
export function mutateKeeperBundle(name, src) {
  const m = KEEPER_MUTANTS[name];
  const hits = [...src.matchAll(m.find)].length;
  if (hits !== 1) throw new Error(`keeper mutant ${name}: PATTERN-GONE — anchor matched ${hits}× in the keeper bundle (want exactly 1); the mutant no longer describes the shipped code`);
  return src.replace(m.find, m.replace);
}

let active = null;

export async function initialize(data) {
  active = data?.mutant ?? null;
  if (active && !MUTANTS[active] && !KEEPER_MUTANTS[active]) throw new Error(`unknown mutant: ${active}`);
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!active || !MUTANTS[active] || !url.endsWith(MUTANTS[active].file)) return result;
  const m = MUTANTS[active];
  const src = String(result.source);
  const hits = [...src.matchAll(m.find)].length;
  if (hits !== 1) throw new Error(`mutant ${active}: PATTERN-GONE — anchor matched ${hits}× in ${m.file} (want exactly 1); the mutant no longer describes the shipped code`);
  return { ...result, source: src.replace(m.find, m.replace) };
}
