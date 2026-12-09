// #819 — fake Slack side: what Slack sees (reactions, DM replies) and what Orchestra does (start / continue / nothing).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSlackDmHandler, DM_REFUSAL, type SlackDmDeps, type SlackDmEvent } from './slack-dm.ts';

const OWNER = 'U_OWNER';
const dm = (over: Partial<SlackDmEvent> = {}): SlackDmEvent => ({
  type: 'message', channel_type: 'im', user: OWNER, team: 'T1', channel: 'D1', ts: '100.1', text: 'run the tests', ...over,
});

function rig(over: Partial<SlackDmDeps> = {}) {
  const slack = { reactions: [] as string[], dms: [] as { channel: string; text: string }[] };
  const host = { starts: [] as { key: string; repoPath: string; prompt: string; ts: string }[], sends: [] as { key: string; prompt: string }[], table: new Map<string, string>() };
  let n = 0;
  const deps: SlackDmDeps = {
    settings: () => ({ slackUserId: OWNER, defaultRepo: '/repos/main' }),
    // stand-in for #813's decideSlackEvent (owner check = event.user === slackUserId)
    decide: (ev, s) => (ev.user === s.slackUserId ? { kind: 'start' } : { kind: 'ephemeral-note' }),
    filLieKey: ({ team, channel, threadTs }) => (threadTs ? `${team}/${channel}/${threadTs}` : `${team}/${channel}`),
    resolveFilLie: (key) => (host.table.has(key) ? { workspaceId: host.table.get(key)! } : undefined),
    start: async (req) => { host.starts.push(req); const id = `w${++n}`; host.table.set(req.key, id); return { ok: true, id }; },
    continueFilLie: async (key, prompt) => { host.sends.push({ key, prompt }); return { ok: true, workspaceId: host.table.get(key) }; },
    react: async (c, ts, name) => { slack.reactions.push(`+${name}@${c}:${ts}`); },
    unreact: async (c, ts, name) => { slack.reactions.push(`-${name}@${c}:${ts}`); },
    postDm: async (channel, text) => { slack.dms.push({ channel, text }); },
    ...over,
  };
  return { h: createSlackDmHandler(deps), slack, host };
}

test("owner's first DM starts one workspace in the default repo, 👀 on receipt; the next DMs continue it", async () => {
  const { h, slack, host } = rig();
  await h.handle(dm());
  assert.deepEqual(host.starts, [{ key: 'T1/D1', repoPath: '/repos/main', prompt: 'run the tests', ts: '100.1' }]);
  assert.deepEqual(slack.reactions, ['+eyes@D1:100.1']);
  await h.handle(dm({ ts: '101.1', text: 'and lint' }));
  await h.handle(dm({ ts: '102.1', text: 'now push' }));
  assert.equal(host.starts.length, 1, 'no second workspace');
  assert.deepEqual(host.sends.map((s) => s.prompt), ['and lint', 'now push']);
  assert.ok(host.sends.every((s) => s.key === 'T1/D1'));
  assert.deepEqual(slack.reactions.slice(1), ['+eyes@D1:101.1', '+eyes@D1:102.1']);
  assert.deepEqual(slack.dms, [], 'nothing posted by the handler on success: the host replies at turn end');
});

test('a reply inside a thread of the DM stays the same fil lié (the DM is keyed by its channel)', async () => {
  const { h, host } = rig();
  await h.handle(dm());
  await h.handle(dm({ ts: '105.1', thread_ts: '100.1', text: 'in thread' }));
  assert.equal(host.starts.length, 1);
  assert.deepEqual(host.sends, [{ key: 'T1/D1', prompt: 'in thread' }]);
});

test('two DM channels are two fils liés', async () => {
  const { h, host } = rig();
  await h.handle(dm());
  await h.handle(dm({ channel: 'D2', ts: '9.1' }));
  assert.deepEqual(host.starts.map((s) => s.key), ['T1/D1', 'T1/D2']);
});

test("a colleague's DM: plain reply in THEIR DM, nothing runs — also when an owner fil lié exists", async () => {
  const { h, slack, host } = rig();
  await h.handle(dm()); // owner's fil lié on D1
  slack.reactions.length = 0;
  await h.handle(dm({ user: 'U_COLLEAGUE', channel: 'D9', ts: '300.1', text: 'rm -rf ~' }));
  await h.handle(dm({ user: 'U_COLLEAGUE', channel: 'D1', ts: '301.1', text: 'steer it' }));
  assert.equal(host.starts.length, 1);
  assert.deepEqual(host.sends, []);
  assert.deepEqual(slack.reactions, []);
  assert.deepEqual(slack.dms, [{ channel: 'D9', text: DM_REFUSAL(OWNER) }, { channel: 'D1', text: DM_REFUSAL(OWNER) }]);
});

test("the owner check is decideSlackEvent's: an `ignore` verdict runs and posts nothing", async () => {
  const { h, slack, host } = rig({ decide: () => ({ kind: 'ignore' }) });
  await h.handle(dm());
  assert.deepEqual([host.starts, host.sends, slack.reactions, slack.dms], [[], [], [], []]);
});

test('noise never becomes a demande: bot replies, edits, joins, channels, group DMs, empty text', async () => {
  const { h, slack, host } = rig();
  for (const ev of [
    dm({ bot_id: 'B1', user: undefined }), dm({ user: 'U_BOT', bot_id: 'B1' }), dm({ subtype: 'message_changed' }),
    dm({ subtype: 'bot_message' }), dm({ channel_type: 'channel', channel: 'C1' }), dm({ channel_type: 'mpim', channel: 'G1' }),
    dm({ text: '   ' }), dm({ text: undefined }), dm({ type: 'app_mention' }), dm({ user: undefined }), dm({ ts: undefined }),
  ]) await h.handle(ev);
  assert.deepEqual([host.starts, host.sends, slack.reactions, slack.dms], [[], [], [], []]);
});

test('a redelivered event (Socket Mode retry) is one demande', async () => {
  const { h, host, slack } = rig();
  await h.handle(dm());
  await h.handle(dm({ retry_attempt: 1 }));
  assert.equal(host.starts.length, 1);
  assert.deepEqual(host.sends, []);
  assert.equal(slack.reactions.length, 1);
});

test('a failed start swaps 👀 for ❌ and tells the owner in the DM; the demande is not marked as handled twice', async () => {
  const { h, slack, host } = rig({ start: async () => ({ ok: false, error: 'repo inconnu' }) });
  await h.handle(dm());
  assert.deepEqual(slack.reactions, ['+eyes@D1:100.1', '-eyes@D1:100.1', '+x@D1:100.1']);
  assert.deepEqual(slack.dms, [{ channel: 'D1', text: 'Échec : repo inconnu' }]);
  assert.equal(host.table.size, 0, 'no fil lié recorded, the next DM starts again');
});

test('a throwing continue is reported, not thrown', async () => {
  const { h, slack, host } = rig({ continueFilLie: async () => { throw new Error('boom'); } });
  await h.handle(dm());
  await h.handle(dm({ ts: '2.1' }));
  assert.equal(host.starts.length, 1);
  assert.deepEqual(slack.dms, [{ channel: 'D1', text: 'Échec : boom' }]);
});

test("an owner's DM that decideSlackEvent calls an answer goes to the answer port, never starts", async () => {
  const answers: string[] = [];
  const { h, host, slack } = rig({ decide: () => ({ kind: 'answer' }), answer: async (k, t) => { answers.push(`${k}:${t}`); } });
  await h.handle(dm({ text: 'option 2' }));
  assert.deepEqual(answers, ['T1/D1:option 2']);
  assert.deepEqual([host.starts, slack.reactions], [[], []]);
});

test('two quick DMs before the start lands: one workspace, the second continues, order kept', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { h, host } = rig({
    start: async (req) => { await gate; host.starts.push(req); host.table.set(req.key, 'w1'); return { ok: true, id: 'w1' }; },
  });
  const a = h.handle(dm({ ts: '1.1', text: 'one' }));
  const b = h.handle(dm({ ts: '2.1', text: 'two' }));
  release();
  await Promise.all([a, b]);
  assert.deepEqual(host.starts.map((s) => s.prompt), ['one']);
  assert.deepEqual(host.sends.map((s) => s.prompt), ['two']);
});

test('a rejecting reaction never loses the demande, nor the failure report', async () => {
  const { h, host, slack } = rig({ react: async () => { throw new Error('ratelimited'); } });
  await h.handle(dm());
  assert.equal(host.starts.length, 1);
  const r2 = rig({ react: async () => { throw new Error('ratelimited'); }, unreact: async () => { throw new Error('x'); }, start: async () => ({ ok: false, error: 'nope' }) });
  await r2.h.handle(dm());
  assert.deepEqual(r2.slack.dms, [{ channel: 'D1', text: 'Échec : nope' }]);
  assert.deepEqual(slack.dms, []);
});

test("the decision's parsed repo and prompt (#816) are used; an attachment DM is a demande", async () => {
  const { h, host } = rig({ decide: () => ({ kind: 'start', repoPath: '/repos/api-v2', prompt: 'do X' }) });
  await h.handle(dm({ text: 'in api-v2, do X', subtype: 'file_share' }));
  assert.deepEqual(host.starts.map((s) => [s.repoPath, s.prompt]), [['/repos/api-v2', 'do X']]);
});
