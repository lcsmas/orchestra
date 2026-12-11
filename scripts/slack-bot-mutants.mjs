#!/usr/bin/env node
// Bot slack (#813) — mutants of each guard: the unmutated tree is GREEN (control), every mutant must turn the Slack tests RED.
//   node scripts/slack-bot-mutants.mjs [--only <id>]
// Each mutant edits ONE source file in place and restores it from memory afterwards (also on a signal).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TESTS = ['src/shared/slack-core.test.ts', 'src/main/slack-fil-lie.test.ts', 'src/slack-bot/slack-bot.test.ts', 'src/main/slack-wiring.test.ts', 'src/main/secrets.test.ts', 'src/slack-bot/slack-repo-choice.test.ts', 'src/shared/slack-repo.test.ts', 'src/main/slack-reply-host.test.ts', 'src/shared/slack-thread-prompt.test.ts', 'src/shared/slack-fil-lie-instruction.test.ts'].filter((t) => !(process.env.NO_WIRING && /wiring/.test(t)));

/** id, file, [from, to], what the red test must be. */
const MUTANTS = [
  ['M1-owner-check-core', 'src/shared/slack-core.ts', [["if (event.user !== ownerUserId) {", 'if (false) {']], "the owner check in decideSlackEvent removed ⇒ a colleague's mention starts a workspace"],
  ['M2-owner-check-main', 'src/main/slack-routes.ts', [["if (body.user !== s.slackUserId) return { ok: false, error: 'not-owner' };", '']], "main's owner re-check removed ⇒ a forged /slack/start runs"],
  ['M3-token-in-process-log', 'src/slack-bot/index.ts', [["const api = createSlackApi(", "log(`hello ${hello.botToken} ${hello.appToken}`);\n  const api = createSlackApi("]], 'the process prints a token'],
  ['M4-token-in-host-log', 'src/main/slack-routes.ts', [["const apiBase = deps.apiBase?.();", "info(`hello ${t.bot} ${t.app}`);\n          const apiBase = deps.apiBase?.();"]], 'main logs a token'],
  ['M5-agents-post', 'src/main/slack-routes.ts', [["const link = findFilLieByWorkspace(workspaceId);\n    if (!link) return;", "const link = findFilLieByWorkspace(workspaceId) ?? findFilLieByWorkspace('ws-1');\n    if (!link) return;"], ["if (findFilLieByWorkspace(workspaceId)) return turnEnded(workspaceId, ev);", "return turnEnded(workspaceId, ev);"]], 'an unlinked workspace (a spawned agent) posts into the thread (both guards removed)'],
  ['M6-double-reply', 'src/main/slack-routes.ts', [["if (lastTurn.get(workspaceId) === stamp) return;", '']], 'the same turn end posts twice'],
  ['M11-reply-without-demande', 'src/main/slack-routes.ts', [["if (!target) return;", 'if (false) return;']], 'a turn typed in Orchestra (or an interrupt twin) posts a reply'],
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
  ['M13-token-in-plain-file', 'src/main/slack-routes.ts', [["const apiBase = deps.apiBase?.();", "recordFilLie('T0LEAK:C0LEAK:1.1', t.bot);\n          const apiBase = deps.apiBase?.();"]], 'a token lands in a plain file beside the fil lié table'],
  ['M14-pending-not-persisted', 'src/main/slack-fil-lie.ts', [["pending: Object.fromEntries(pendingTable), agentPosts", "pending: {}, agentPosts"]], 'the pending demandes are memory-only ⇒ a turn that outlives an app restart posts nothing'],
  ['M15-failed-send-stays-owed', 'src/main/slack-routes.ts', [["filter((x) => x.ts !== ts); // by ts", "filter((x) => x !== ({ ts } as never)); // by ts"]], 'a failed send keeps its pending entry (copies never match) ⇒ a later turn end posts a reply nobody asked for'],
  ['M24-nonfillie-caller-posts', 'src/main/slack-routes.ts', [["const link = findFilLieByWorkspace(workspaceId);\n      if (!link) return { ok: false, error: 'this workspace is not linked", "const link = findFilLieByWorkspace(workspaceId) ?? findFilLieByWorkspace('ws-5') ?? findFilLieByWorkspace('ws-1');\n      if (!link) return { ok: false, error: 'this workspace is not linked"]], 'a workspace that is not the fil lié (a spawned agent) posts into the thread (#850, main)'],
  ['M25-nonfillie-caller-host', 'src/main/slack-reply-host.ts', [["if (!deps.filLieKeyOf(id)) return", "if (false) return"]], 'the host does not refuse a caller without a fil lié (#850)'],
  ['M26-fleet-turn-autoposts', 'src/main/slack-routes.ts', [["if (!target) return;", "if (!target) { push({ id: nextId++, key: link.key, channel: where.channel, text: ev.resultText ?? '', reaction: 'white_check_mark', reactionTs: '', note: true }); return; }"]], 'a turn nobody asked a reply for (a fleet wake, the owner typing) posts by itself (#850)'],
  ['M27-agent-post-double', 'src/main/slack-routes.ts', [["setStoredAgentPosts(stored.filter((p) => p.id !== id));", "void stored;"]], 'a confirmed agent post stays stored ⇒ replayed to the next process / app and posted twice (#850)'],
  ['M28-agent-post-not-persisted', 'src/main/slack-routes.ts', [["setStoredAgentPosts([...storedAgentPosts(), {", "void ([...storedAgentPosts(), {"]], 'an agent post is memory-only ⇒ lost with an app restart (#850)'],
  ['M29-agent-post-swaps-reaction', 'src/main/slack-routes.ts', [["text: posted, reaction: 'white_check_mark', reactionTs: '', note: true });", "text: posted, reaction: 'white_check_mark', reactionTs: link.key.split(':')[2] ?? '1.1', note: true });"]], 'an agent post swaps a 👀/✅ on the thread root (#850)'],
  ['M30-agent-post-is-last-reply', 'src/main/slack-routes.ts', [["text: posted, reaction: 'white_check_mark', reactionTs: '', note: true });", "text: posted, reaction: 'white_check_mark', reactionTs: '' });"]], 'an agent post becomes the bot\'s last reply (lastReplyTs) ⇒ the next demande\'s thread context skips what was said before it (#850)'],
  ['M32-notice-for-every-workspace', 'src/main/agent-sdk.ts', [["if (ws.slackFilLie || filLieKeyOfWorkspace(ws.id)) env[SLACK_FIL_LIE_ENV] = '1';", "env[SLACK_FIL_LIE_ENV] = '1';"]], 'a workspace that is not a fil lié gets the `orchestra slack reply` session notice (#850)'],
  ['M33-spawn-not-flagged', 'src/main/slack-host.ts', [["origin: 'human', slackFilLie: true })", "origin: 'human' })"]], 'the Slack demande\'s workspace is not flagged at creation ⇒ its first session starts without the notice (#850)'],
  ['M31-prompt-silent-about-reply', 'src/shared/slack-thread-prompt.ts', [["parts.push(REPLY_COMMAND_NOTE);", ""]], 'the demande prompt no longer tells the agent `orchestra slack reply` exists (#850)'],
  ['M34-edit-any-ts', 'src/main/slack-routes.ts', [["if (!wasPostedByAgent(workspaceId, link.key, ts))", "if (false)"]], 'an agent may edit a message it did not post (a human\'s, the turn reply, another workspace\'s) (#873)'],
  ['M35-edit-not-recorded', 'src/main/slack-routes.ts', [["if (owner && typeof body.ts === 'string' && SLACK_TS.test(body.ts)) recordAgentPostedTs(", "if (false) recordAgentPostedTs("]], 'a confirmed agent post is never recorded as the workspace\'s own ⇒ `slack edit` refuses every ts (#873)'],
  ['M36-edit-other-workspace', 'src/main/slack-fil-lie.ts', [["return postedTsList.some((x) => x.workspaceId === workspaceId && x.key === key && x.ts === ts);", "return postedTsList.some((x) => x.key === key && x.ts === ts);"]], 'a ts another workspace posted passes the own-post check (#873)'],
];

const run = () => spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=ExperimentalWarning', ...TESTS], { cwd: root, encoding: 'utf8', timeout: 240_000 });
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;

const control = run();
if (control.status !== 0) { console.error('CONTROL RED — fix the tests first:\n' + control.stdout.split('\n').filter((l) => /^not ok|# fail/.test(l)).join('\n')); process.exit(2); }
console.log('control: GREEN');

let escaped = 0;
for (const [id, file, edits, what] of MUTANTS) {
  const pairs = Array.isArray(edits[0]) ? edits : [edits];
  if (only && id !== only) continue;
  const abs = path.join(root, file);
  const original = fs.readFileSync(abs, 'utf8');
  if (pairs.some(([from]) => !original.includes(from))) { console.log(`${id}: STALE (pattern not found in ${file})`); escaped++; continue; }
  const restore = () => fs.writeFileSync(abs, original);
  process.once('SIGINT', () => { restore(); process.exit(130); });
  try {
    fs.writeFileSync(abs, pairs.reduce((src, [from, to]) => src.replace(from, to), original));
    const r = run();
    const red = (r.stdout.match(/^not ok .*/gm) ?? []).slice(0, 3);
    if (r.status === 0) { console.log(`${id}: SURVIVED — ${what}`); escaped++; } else console.log(`${id}: killed (${red.length ? red[0].slice(0, 90) : 'suite failed'}) — ${what}`);
  } finally { restore(); }
}
if (fs.readFileSync(path.join(root, 'src/shared/slack-core.ts'), 'utf8').includes('body = true ? m')) { console.error('RESTORE FAILED'); process.exit(3); }
console.log(escaped ? `${escaped} mutant(s) NOT killed` : 'all mutants killed');
process.exit(escaped ? 1 : 0);
