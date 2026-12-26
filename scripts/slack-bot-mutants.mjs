#!/usr/bin/env node
// Bot slack (#813) — mutants of each guard: the unmutated tree is GREEN (control), every mutant must turn the Slack tests RED.
//   node scripts/slack-bot-mutants.mjs [--part i/4] [--only <id>] [--check-anchors]   (split #758: 36 mutants x ~40 s outgrew the 10-min cap)
// Each mutant edits ONE source file in place and restores it from memory afterwards (also on a signal).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parsePart, partProblem, sliceMutants } from './lib/mutant-part.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TESTS = ['src/shared/slack-core.test.ts', 'src/main/slack-linked-thread.test.ts', 'src/slack-bot/slack-bot.test.ts', 'src/main/slack-wiring.test.ts', 'src/main/secrets.test.ts', 'src/slack-bot/slack-repo-choice.test.ts', 'src/shared/slack-repo.test.ts', 'src/main/slack-reply-host.test.ts', 'src/shared/slack-thread-prompt.test.ts', 'src/shared/slack-linked-thread-instruction.test.ts', 'src/main/slack-listening-views-criteria.test.ts', 'src/shared/slack-listening-view.test.ts', 'src/slack-bot/slack-listening-talk.test.ts', 'src/shared/session-wedge.test.ts'].filter((t) => !(process.env.NO_WIRING && /wiring/.test(t)));

/** #1081: its mutants run this real-host rig alone (15 s), not the whole list: a part must stay under the 10-min cap. */
const OWNER_QUESTION_RIG = ['--import', './scripts/.r2-register.mjs', '--test-force-exit', 'src/main/slack-owner-question.real-host.rig.ts'];

/** #1138: as above, the waits' real-host rig alone. */
const WAIT_RIG = ['--import', './scripts/.r2-register.mjs', '--test-force-exit', 'src/main/slack-wait.real-host.rig.ts'];

/** id, file, [from, to], what the red test must be, the test args if not TESTS. A guard held in several layers: id, [[file, from, to]…], what, args. */
const MUTANTS = [
  ['M1-owner-check-core', 'src/shared/slack-core.ts', [["if (event.user !== ownerUserId) return {", "if (false) return {"]], "the owner check in decideSlackEvent removed ⇒ a colleague's mention starts a workspace"],
  ['M2-owner-check-main', 'src/main/slack-routes.ts', [["if (body.user !== s.slackUserId) return { ok: false, error: 'not-owner' };", '']], "main's owner re-check removed ⇒ a forged /slack/start runs"],
  ['M3-token-in-process-log', 'src/slack-bot/index.ts', [["const api = createSlackApi(", "log(`hello ${hello.botToken} ${hello.appToken}`);\n  const api = createSlackApi("]], 'the process prints a token'],
  ['M4-token-in-host-log', 'src/main/slack-routes.ts', [["const apiBase = deps.apiBase?.();", "info(`hello ${t.bot} ${t.app}`);\n          const apiBase = deps.apiBase?.();"]], 'main logs a token'],
  ['M5-agents-post', 'src/main/slack-routes.ts', [["const link = findLinkedThreadByWorkspace(workspaceId);", "const link = findLinkedThreadByWorkspace(workspaceId) ?? findLinkedThreadByWorkspace('ws-1');"], ["if (linkedKeys(workspaceId).length || pending.get(workspaceId)) return turnEnded(workspaceId, ev);", "return turnEnded(workspaceId, ev);"]], 'an unlinked workspace (a spawned agent) posts into the thread (both guards removed)'],
  ['M6-double-reply', 'src/main/slack-routes.ts', [["if (lastTurn.get(workspaceId) === stamp) return;", '']], 'the same turn end posts twice'],
  ['M11-reply-without-demande', 'src/main/slack-routes.ts', [["if (i < 0) return;", "if (i < 0) return void post(workspaceId, link.key, ev, { ts: '', at: now() }, ev.resultText);"]], 'a turn typed in Orchestra (or an interrupt twin) posts a reply'],
  ['M7-off-connects', 'src/main/slack-routes.ts', [["if (!s.enabled) return { ok: false, error: 'bot slack is off' };\n          const t", "const t"]], 'feature off still hands the tokens out ⇒ the process connects'],
  ['M8-no-clip', 'src/shared/slack-core.ts', [["return m.length <= SLACK_REPLY_CLIP ? m : clipMrkdwn(m);", "return true ? m : clipMrkdwn(m);"]], 'a long result is not clipped'],
  ['M9-no-escape', 'src/shared/slack-core.ts', [["return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');", 'return text;']], 'an agent text can mention @channel'],
  ['M18-bold-not-converted', 'src/shared/slack-core.ts', [["const bold = c !== '~' && n >= 2;", "const bold = false;"]], 'the agent\'s **bold** is not converted to Slack *bold* (the 2026-12-10 raw-Markdown reply)'],
  ['M19-link-not-converted', 'src/shared/slack-core.ts', [["if (url) out +=", "if (false) out +="]], 'a [text](https://…) is not converted to <url|text> (« t (u) » stays)'],
  ['M20-escape-skipped-outside-links', 'src/shared/slack-core.ts', [["const text = (t: string): string => ctx.esc(t);", "const text = (t: string): string => t;"]], 'the converter emits the agent\'s text unescaped outside the links it builds ⇒ <!channel> mentions'],
  ['M21-clip-fence-open', 'src/shared/slack-core.ts', [["if ((cut.match(/^```$/gm) ?? []).length % 2)", "if (false)"]], 'the clip cuts inside a code fence and leaves it open'],
  ['M22-clip-inside-link', 'src/shared/slack-core.ts', [["if (cut.lastIndexOf('<') > cut.lastIndexOf('>'))", "if (false)"]], 'the clip cuts inside a <url|text> link'],
  ['M23-clip-half-entity', 'src/shared/slack-core.ts', [["cut = cut.replace(/&[a-z]{0,3}$/, '')", "cut = cut.replace(/&[a-z]{0,3}$/, '&')"]], 'the clip leaves half an entity (&am…) at the cut'],
  ['M10-unregistered-repo', 'src/main/slack-routes.ts', [["if (!repoCheck.ok) return repoCheck;", '']], 'main creates a workspace in a repo that is not registered'],
  ['M16-repo-no-compte', 'src/shared/slack-repo.ts', [["if (!r.hasAccount) return { ok: false, code: 'no-account'", "if (false) return { ok: false, code: 'no-account'"]], 'main starts a workspace in a repo with no default Compte (#816)'],
  ['M17-repo-step-skipped', 'src/slack-bot/bot.ts', [['text: decision.prompt },', "text: 'x' },"]], 'the process ignores the repo a mention names (#816)'],
  ['M12-token-plaintext-fallback', 'src/main/secrets.ts', [["if (trimmed && !platform.isEncryptionAvailable()) throw new Error(NO_KEYRING_ERROR);", '']], 'no keyring ⇒ the Slack token is written in clear to secrets.json (the refusal removed)'],
  ['M13-token-in-plain-file', 'src/main/slack-routes.ts', [["const apiBase = deps.apiBase?.();", "recordLinkedThread('T0LEAK:C0LEAK:1.1', t.bot);\n          const apiBase = deps.apiBase?.();"]], 'a token lands in a plain file beside the fil lié table'],
  ['M14-pending-not-persisted', 'src/main/slack-linked-thread.ts', [["pending: Object.fromEntries(pendingTable), agentPosts", "pending: {}, agentPosts"]], 'the pending demandes are memory-only ⇒ a turn that outlives an app restart posts nothing'],
  ['M15-failed-send-stays-owed', 'src/main/slack-routes.ts', [["filter((x) => x.ts !== ts); // by ts", "filter((x) => x !== ({ ts } as never)); // by ts"]], 'a failed send keeps its pending entry (copies never match) ⇒ a later turn end posts a reply nobody asked for'],
  ['M24-nonfillie-caller-posts', 'src/main/slack-routes.ts', [["[running] : linkedThreadKeysOfWorkspace(workspaceId);", "[running] : linkedThreadKeysOfWorkspace(workspaceId).length ? linkedThreadKeysOfWorkspace(workspaceId) : linkedThreadKeysOfWorkspace('ws-1');"]], 'a workspace that is not the fil lié (a spawned agent) posts into the thread (#850, main)'],
  ['M25-nonfillie-caller-host', 'src/main/slack-reply-host.ts', [["if (!deps.linkedThreadKeyOf(id) && !deps.listens?.(id)) return", "if (false) return"]], 'the host does not refuse a caller without a fil lié or écoute (#850)'],
  ['M26-fleet-turn-autoposts', 'src/main/slack-routes.ts', [["if (i < 0) return;", "if (i < 0) { push({ id: nextId++, key: link.key, channel: parseLinkedThreadKey(link.key)!.channel, text: ev.resultText ?? '', reaction: 'white_check_mark', reactionTs: '', note: true }); return; }"]], 'a turn nobody asked a reply for (a fleet wake, the owner typing) posts by itself (#850)'],
  ['M27-agent-post-double', 'src/main/slack-routes.ts', [["setStoredAgentPosts(stored.filter((p) => p.id !== id));", "void stored;"]], 'a confirmed agent post stays stored ⇒ replayed to the next process / app and posted twice (#850)'],
  ['M28-agent-post-not-persisted', 'src/main/slack-routes.ts', [["setStoredAgentPosts([...storedAgentPosts(), {", "void ([...storedAgentPosts(), {"]], 'an agent post is memory-only ⇒ lost with an app restart (#850)'],
  ['M29-agent-post-swaps-reaction', 'src/main/slack-routes.ts', [["text: posted, reaction: 'white_check_mark', reactionTs: '', note: true });", "text: posted, reaction: 'white_check_mark', reactionTs: key.split(':')[2] ?? '1.1', note: true });"]], 'an agent post swaps a 👀/✅ on the thread root (#850)'],
  ['M30-agent-post-is-last-reply', 'src/main/slack-routes.ts', [["text: posted, reaction: 'white_check_mark', reactionTs: '', note: true });", "text: posted, reaction: 'white_check_mark', reactionTs: '' });"]], 'an agent post becomes the bot\'s last reply (lastReplyTs) ⇒ the next demande\'s thread context skips what was said before it (#850)'],
  ['M32-notice-for-every-workspace', 'src/main/agent-sdk.ts', [["if (ws.slackFilLie || linkedThreadKeyOfWorkspace(ws.id)) env[SLACK_LINKED_THREAD_ENV] = '1';", "env[SLACK_LINKED_THREAD_ENV] = '1';"]], 'a workspace that is not a fil lié gets the `orchestra slack reply` session notice (#850)'],
  ['M33-spawn-not-flagged', 'src/main/slack-host.ts', [["origin: 'human', slackFilLie: true })", "origin: 'human' })"]], 'the Slack demande\'s workspace is not flagged at creation ⇒ its first session starts without the notice (#850)'],
  ['M31-prompt-silent-about-reply', 'src/shared/slack-thread-prompt.ts', [["parts.push(REPLY_COMMAND_NOTE);", ""]], 'the demande prompt no longer tells the agent `orchestra slack reply` exists (#850)'],
  ['M34-edit-any-ts', 'src/main/slack-routes.ts', [["const posted = agentPostedKeys(workspaceId, ts);", "const posted = agentPostedKeys(workspaceId, ts).length ? agentPostedKeys(workspaceId, ts) : own;"]], 'an agent may edit a message it did not post (a human\'s, the turn reply, another workspace\'s) (#873)'],
  ['M35-edit-not-recorded', 'src/main/slack-routes.ts', [["if (owner && typeof body.ts === 'string' && SLACK_TS.test(body.ts)) recordAgentPostedTs(", "if (false) recordAgentPostedTs("]], 'a confirmed agent post is never recorded as the workspace\'s own ⇒ `slack edit` refuses every ts (#873)'],
  ['M36-edit-other-workspace', 'src/main/slack-linked-thread.ts', [["postedTsList.filter((x) => x.workspaceId === workspaceId && x.ts === ts)", "postedTsList.filter((x) => x.ts === ts)"]], 'a ts another workspace posted passes the own-post check (#873)'],
  ['M37-ecoute-stop-closes-nothing', 'src/main/slack-listening-views.ts', [["stop: (id) => closeSlackListening(id)", "stop: (id) => !!id"]], 'the Stop button reports success and the écoute stays open on the host (#1079)'],
  ['M38-ecoute-views-deaf-to-store', 'src/main/slack-listening-views.ts', [["const off = onSlackListeningsChanged(refresh);", "const off = (): void => void onSlackListeningsChanged;"]], 'a close on the host is never pushed: the views keep a closed écoute (#1079)'],
  ['M39-ecoute-down-hidden', 'src/main/slack-listening-views.ts', [["const next = { down: deps.down(), ", "const next = { down: false, "]], 'Slack is gone and no view says so (#1079)'],
  ['M40-ecoute-turn-not-shown', 'src/shared/agent-render-items.ts', [["const slack = m.role === 'user' && !m.origin ? parseSlackListeningPrompt(m.text ?? '') : null;", "const slack = null as ReturnType<typeof parseSlackListeningPrompt>;"]], 'the turn an écoute started shows the raw fenced prompt, not the Slack message (#1079)'],
  ['M41-ecoute-channel-unnamed', 'src/slack-bot/bot.ts', [["? { ok: true, result: name }", "? { ok: true, result: channel }"]], 'the views show a channel id for the place (#1079)'],
  ['M42-ecoute-health-not-told', 'src/main/slack-host.ts', [["noteClientsChanged(); // #458: Slack connected = a client that can answer a parked request\n      healthChanged();", "noteClientsChanged(); // #458: Slack connected = a client that can answer a parked request"]], 'the views never hear that Slack came or went: they stay green while deaf (#1079)'],
  ['M43-post-anywhere', 'src/shared/slack-place.ts', [["const e = ecoutes.find((x) => x.channel === link.channel && (!x.threadTs || x.threadTs === root));", "const e = ecoutes[0];"], ["if (linkedThreadKeys.includes(place.key)) return true;", "return true;"]], 'an agent posts outside the place it listens to (#1078)'],
  ['M44-closed-place-editable', 'src/main/slack-routes.ts', [["places = places.filter((p) => slackPlaceAllowed(p, own, ecoutes));", ""]], 'a message of a closed écoute can still be edited (#1078)'],
  ['M45-dm-writable', 'src/shared/slack-place.ts', [["if (place.channel.startsWith('D') || !place.threadTs) return false;", "if (!place.threadTs) return false;"]], 'an agent posts in a direct message with a colleague (#1078)'],
  ['M46-colleague-note-back', 'src/slack-bot/bot.ts', [["if (decision.kind === 'ignore') {", "if (decision.kind === 'ignore') {\n      if (decision.reason === 'not-owner' && !ev.plain) await d.api.call('chat.postMessage', { channel: ev.channel, text: 'This bot acts only for its owner.' });"]], 'a colleague gets the automatic refusal again (#1078)'],
  ['M47-several-listeners-pick-one', 'src/main/slack-routes.ts', [["return ids.size === 1 ? [...ids][0] : undefined;", "return [...ids][0];"]], 'with several listeners the mention goes to one of them (#1078)'],
  ['M48-listener-not-linked', 'src/main/slack-routes.ts', [["recordLinkedThread(c.key, listener);", ""]], 'the thread is not linked to the listening workspace (#1078)'],
  ['M49-reply-first-thread', 'src/main/slack-routes.ts', [["const key = target.key ?? linkKey ?? '';", "const key = linkKey ?? '';"]], "a second thread's demande is answered in the first thread (#1078)"],
  ['M50-no-rules-in-wake', 'src/shared/slack-listening.ts', [["parts.push(slackListeningRules(ecoute));", ""]], 'a wake turn carries no standing rules (#1078)'],
  ['M51-earlier-turn-posted', 'src/main/slack-routes.ts', [["const after = cutBlock(rest, d.prompt);", "const after = rest;"]], 'a turn that is not the demande\'s own is posted as its answer (#1078)'],
  ['M52-cli-turn-posted', 'src/main/slack-routes.ts', [["let rest = deps.cliTurn?.(workspaceId) ? '' : input;", "let rest = input;"]], 'a CLI-started turn (background task) is posted as the demande\'s answer (#1078)'],
  ['M53-dropped-stays-owed', 'src/main/slack-routes.ts', [["else if (cut && !queued.some", "else if (false && !queued.some"]], 'a demande thrown away by Escape is never told to its thread (#1078)'],
  ['M54-question-first-thread', 'src/main/slack-routes.ts', [["if (own.length <= 1) return own[0];", "return own[0];"]], 'a question of the second thread\'s demande is asked in the first thread (#1078)'],
  ['M55-rules-hook-silent', 'src/main/slack-listening-rules-host.ts', [["listening: !!id && listSlackListenings(id).length > 0", "listening: false"]], 'the SessionStart hook never re-injects the rules (#1078)'],
  ['M56-cli-turn-ends-gate', 'src/shared/session-wedge.ts', [['return i.gateUuid !== null && !i.named.includes', 'return false && !i.named.includes']], "a CLI-started turn's result releases the turn waiting behind it (#1078)"],
  ['M62-question-any-thread', 'src/main/slack-question.ts', [["let sawStale = false;", "let sawStale = false;\n    op = { ...op, key: pending.keys().next().value ?? op.key };"]], 'an answer reaches another agent (#1081)', OWNER_QUESTION_RIG],
  ['M63-question-answered-twice', 'src/main/agent-sdk.ts', [["session.pendingAsks.delete(requestId);\n", "\n"], ["session.pending.delete(requestId);\n  if (reply.behavior === 'allow')", "if (reply.behavior === 'allow')"]], 'two answers to one question are both accepted (#1081)', OWNER_QUESTION_RIG],
  ['M64-question-colleague-answers', [['src/shared/slack-core.ts', "if (event.user !== ownerUserId) return {", "if (false) return {"], ['src/shared/slack-core.ts', "if (event.dm && (!settings.botDmChannel || event.channel !== settings.botDmChannel))", "if (false)"], ['src/slack-bot/bot.ts', "if (ev.user === settings.slackUserId && (!ev.dm || ev.channel === settings.botDmChannel)) {", "if (true) {"], ['src/main/slack-routes.ts', "if (body.user !== s.slackUserId) return { ok: false, error: 'not-owner' };", ''], ['src/main/slack-host.ts', "return s.enabled && !!s.slackUserId && op.user === s.slackUserId;", 'return true;']], "a colleague's message is taken as the owner's answer (#1081)", OWNER_QUESTION_RIG],
  ['M65-question-in-channel', 'src/slack-bot/bot.ts', [["const sent = { channel: user, text,", "const sent = { channel: 'C0CHANNEL1', text,"]], 'the question is posted where a colleague reads it (#1081)', OWNER_QUESTION_RIG],
  ['M57-cron-turn-ends-gate', 'src/shared/session-wedge.ts', [["(i.cliNamesTurns || i.originKind === 'task-notification')", "(i.originKind === 'task-notification')"]], 'a cron turn, which names no origin, releases the turn waiting behind it (#1078)'],
  ['M58-dm-one-link', 'src/shared/slack-core.ts', [["return linkedThreadKeyOf({ team: event.team, channel: event.channel, threadTs: event.threadTs ?? event.ts });", "return linkedThreadKeyOf({ team: event.team, channel: event.channel, threadTs: event.dm ? undefined : (event.threadTs ?? event.ts) });"]], 'the whole DM is one link again: a reply in one thread reaches another workspace (#1080)'],
  ['M59-any-dm-is-a-demande', 'src/shared/slack-core.ts', [["if (event.dm && (!settings.botDmChannel || event.channel !== settings.botDmChannel))", "if (false)"]], "a direct message of another conversation starts a workspace (#1080)"],
  ['M60-former-dm-link-kept', 'src/main/slack-linked-thread.ts', [["if (at.channel.startsWith('D') && !at.threadTs) continue;", ""]], 'the former single link of the DM survives the upgrade (#1080)'],
  ['M61-owed-demande-lost', 'src/main/slack-routes.ts', [["if (!linkKey && !owed.length) return;", "if (!linkKey) return;"]], 'a demande owed when the DM link is dropped is never answered (#1080)'],
  ['wait-unsure-posted', 'src/shared/slack-wait.ts', [["    i.wait.sure &&\n", '']], 'a wait the model was not sure about is posted (#1138)', WAIT_RIG],
  ['wait-repo-off-posts', 'src/shared/slack-wait.ts', [["    i.repo?.slackWaitMessages !== false &&\n", '']], 'a repo switched off still posts (#1138)', WAIT_RIG],
  ['wait-second-message', 'src/shared/slack-wait.ts', [["    !i.hasLinkedThread\n", '    true\n']], 'an agent started from Slack gets a second message (#1138)', WAIT_RIG],
  ['wait-late-ok-approves', 'src/main/slack-wait.ts', [["if (!isBareApproval(text)) {", 'if (true) {']], 'a late « ok » in a settled thread reaches the agent (#1138)', WAIT_RIG],
  ['wait-slack-answer-marked', 'src/main/slack-wait.ts', [["    for (const t of threads) setLinkedThreadWaitSettled(t.key, 'slack');\n", '']], 'an answer given in Slack is marked « Répondu dans Orchestra », and a second « ok » passes (#1138)', WAIT_RIG],
  ['wait-stale-ok-approves', 'src/main/slack-wait.ts', [["if (stale && isBareApproval(text)) {", 'if (false) {']], 'an « ok » written for an older request approves the new one (#1138)', WAIT_RIG],
  ['wait-refused-ok-in-context', 'src/main/slack-host.ts', [["hidden: (key, m) => isWaitThread(key)", 'hidden: (key, m) => false && isWaitThread(key)']], 'a refused « ok » comes back to the agent as thread context (#1138)', WAIT_RIG],
  ['wait-missed-posted', 'src/shared/slack-wait.ts', [["    i.wait.line !== MISSED_WAIT_LINE &&\n", '']], 'a wait the human opened by « il m’attendait » is sent (#1138)', WAIT_RIG],
  ['wait-posted-twice', 'src/main/slack-wait.ts', [["if (posting.has(id) || posted(wait) || !eligible(wait)) return;", 'if (posting.has(id) || !eligible(wait)) return;']], 'a wait is posted again after a change or a restart (#1138)', WAIT_RIG],
  ['private-non-awaited-sent', 'src/slack-bot/bot.ts', [["if (!a.ids?.some((x) => x === heard.user || x === heard.botId)) return;", '']], 'a direct message by someone nobody awaits is sent to main (#1082)'],
  ['private-user-token-posts', 'src/slack-bot/api.ts', [["if (!Object.hasOwn(SLACK_USER_METHOD_SCOPES, method)) return { ok: false, error: 'user_token_is_read_only' };", '']], 'the user token is used to post (#1082)'],
];

const PARTS = 4; // package.json: test:slack-bot-mutants (part 1/4), -2 … -4; .github/ci-rigs.json has one entry per part (src/shared/mutant-part.test.ts pins them)
const args = process.argv.slice(2);
const budgetBad = partProblem(MUTANTS.length, PARTS);
/** One mutant, its edits grouped by the file they change. */
const read = ([id, file, edits, what, tests]) => {
  if (Array.isArray(file)) { // [id, [[file, from, to]…], what, tests]
    const out = new Map();
    for (const [f, from, to] of file) out.set(f, [...(out.get(f) ?? []), [from, to]]);
    return { id, files: [...out], what: edits, tests: what };
  }
  return { id, files: [[file, Array.isArray(edits[0]) ? edits : [edits]]], what, tests };
};
if (args.includes('--check-anchors')) {
  const stale = MUTANTS.map(read).filter((m) => m.files.some(([f, pairs]) => { const src = fs.readFileSync(path.join(root, f), 'utf8'); return pairs.some(([from]) => !src.includes(from)); }));
  for (const { id } of stale) console.log(`STALE anchor: ${id}`);
  if (budgetBad) console.log(`BAD part budget: ${budgetBad}`);
  process.exit(stale.length || budgetBad ? 1 : 0);
}
const { part } = parsePart(args, PARTS);
// ASYNC on purpose (#963): a blocking spawnSync holds the event loop, so run-job's SIGTERM at the 10-min cap never reached the restore handler and a mutated src stayed in the checkout.
const run = (args = TESTS) => new Promise((resolve) => {
  const c = spawn(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=ExperimentalWarning', ...args], { cwd: root, timeout: 240_000, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  c.stdout.on('data', (d) => { stdout += d; });
  c.on('close', (status) => resolve({ status, stdout }));
});
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;

const MINE = sliceMutants(MUTANTS, part, PARTS).map(read);
for (const tests of new Set([undefined, ...MINE.map((m) => m.tests)])) {
  const control = await run(tests);
  if (control.status !== 0) { console.error('CONTROL RED — fix the tests first:\n' + control.stdout.split('\n').filter((l) => /^not ok|# fail/.test(l)).join('\n')); process.exit(2); }
}
console.log('control: GREEN');

let escaped = 0;
console.log(`PART ${part}/${PARTS}: ${MINE.length} of ${MUTANTS.length} mutants`);
for (const { id, files: edited, what, tests } of MINE) {
  if (only && id !== only) continue;
  const files = edited.map(([f, pairs]) => ({ f, pairs, abs: path.join(root, f), original: fs.readFileSync(path.join(root, f), 'utf8') }));
  const stale = files.find(({ pairs, original }) => pairs.some(([from]) => !original.includes(from)));
  if (stale) { console.log(`${id}: STALE (pattern not found in ${stale.f})`); escaped++; continue; }
  const restore = () => { for (const { abs, original } of files) fs.writeFileSync(abs, original); };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => { restore(); process.exit(130); }); // #963: run-job's 10-min cap sends SIGTERM — a mutated src left in the checkout rebuilt the next rig's bundle under a new hash
  try {
    for (const { abs, pairs, original } of files) fs.writeFileSync(abs, pairs.reduce((src, [from, to]) => src.replace(from, to), original));
    const r = await run(tests);
    const red = (r.stdout.match(/^not ok .*/gm) ?? []).slice(0, 3);
    if (r.status === 0) { console.log(`${id}: SURVIVED — ${what}`); escaped++; } else console.log(`${id}: killed (${red.length ? red[0].slice(0, 90) : 'suite failed'}) — ${what}`);
  } finally { restore(); }
}
if (fs.readFileSync(path.join(root, 'src/shared/slack-core.ts'), 'utf8').includes('body = true ? m')) { console.error('RESTORE FAILED'); process.exit(3); }
console.log(escaped ? `${escaped} mutant(s) NOT killed` : 'all mutants killed');
process.exit(escaped ? 1 : 0);
