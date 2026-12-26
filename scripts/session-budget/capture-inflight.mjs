// Regenerates src/shared/fixtures/inflight-transcript.jsonl (#1213): the transcript the REAL `claude` CLI writes when messages are sent during a turn.
// Zero tokens (local fake API), no egress. Orchestra is not involved in the capture — it is the SDK's streaming input, priority `next` / `now`.
// `--joined` regenerates inflight-joined-transcript.jsonl instead: several messages sent as ONE array, two kept across an interrupt
// (Escape), and a waiting one taken back (`cancelAsyncMessage`) from between two that the CLI then merges.
//   bwrap --dev-bind / / --unshare-net --unshare-pid --proc /proc --tmpfs /tmp --die-with-parent node --experimental-strip-types scripts/session-budget/capture-inflight.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { startFakeApi } from './fake-anthropic-api.mjs';
import { formatPeerMessage } from '../../src/shared/peer-messages.ts';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const joined = process.argv.includes('--joined');
const out = path.join(repoRoot, 'src', 'shared', 'fixtures', joined ? 'inflight-joined-transcript.jsonl' : 'inflight-transcript.jsonl');
const root = '/tmp/inflight-capture';
const home = path.join(root, 'home');
const cfgDir = path.join(home, '.claude');
const cwd = path.join(root, 'repo');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });

/** 1x1 PNG. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PEER = formatPeerMessage('coordinator', 'ws-peer', 'IN-FLIGHT-TWO the schema changed, re-read it.');
const PEER_LATE = formatPeerMessage('coordinator', 'ws-peer', 'MERGED-TWO from the coordinator.');

// The fake model: each step is picked from what the request carries, so a reply never depends on timing.
const bash = (command, extra = {}) => ({ toolUse: { name: 'Bash', input: { command, ...extra } } });
let step = 0;
const api = await startFakeApi({
  keepMessages: true,
  reply: (rec) => {
    if (!(rec.tools > 0)) return undefined;
    const all = JSON.stringify(rec.messages);
    if (joined) {
      step++;
      if (step === 1) return bash('sleep 4; echo slow-done', { description: 'slow command' });
      if (step === 3) return bash('sleep 8; echo slow-done', { description: 'slow command' });
      // Slow text-only reply: the three messages of the take-back turn wait behind it.
      return { text: `REPLY-${step}`, ...(step === 5 ? { delayMs: 3000 } : {}) };
    }
    // The first turn is plain: what a rewind of OPENING-A must keep.
    if (!all.includes('OPENING-A')) return { text: 'REPLY-0' };
    step++;
    if (step === 1) return bash('sleep 1; echo bg-done', { run_in_background: true, description: 'background job' });
    if (step === 2) return bash('sleep 6; echo slow-done', { description: 'slow command' });
    // The queued messages ride this request; its text-only reply is slow, so TOO-LATE lands during it.
    if (step === 3) return { text: 'REPLY-A read all three.', delayMs: 3000 };
    // Slow again: three messages land during it and the CLI MERGES them into one `user` line.
    if (step === 4) return { text: 'REPLY-B read the late one.', delayMs: 3000 };
    if (step === 5) return { text: 'REPLY-C read the merged ones.' };
    if (step === 6) return bash('sleep 8; echo urgent-done', { description: 'long command' });
    return { text: `REPLY-${step}` };
  },
});

let push;
let end;
const pending = [];
async function* input() {
  for (;;) {
    while (pending.length) yield pending.shift();
    if (end) return;
    await new Promise((r) => (push = r));
  }
}
const send = (n, content, extra = {}) => {
  pending.push({ type: 'user', parent_tool_use_id: null, uuid: uuid(n), message: { role: 'user', content }, ...extra });
  push?.();
};

const q = query({
  prompt: input(),
  options: {
    cwd,
    model: 'claude-haiku-4-5',
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    settingSources: [],
    pathToClaudeCodeExecutable: execFileSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim(),
    env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: cfgDir, TERM: 'dumb', LANG: 'C.UTF-8',
      ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: 'sk-ant-api03-capture-fake-key-not-real',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let results = 0;
let sessionId = '';
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
const consume = (async () => {
  for await (const m of q) {
    if (m.session_id) sessionId = m.session_id;
    if (joined && m.type === 'assistant' && m.message.content.some((b) => b.type === 'tool_use')) {
      const escape = step >= 3;
      void sleep(1500).then(async () => {
        // One message holding several (each one's images in front of its text block), read during the turn.
        if (!escape) return send(2, [{ type: 'text', text: 'JOINED-ONE plain.' }, image, { type: 'text', text: 'JOINED-TWO with its screenshot.' }], { priority: 'next' });
        send(4, 'KEPT-ONE first.', { priority: 'next' });
        send(5, 'KEPT-TWO\nwith two lines.', { priority: 'next' });
        await sleep(1000);
        await q.interrupt();
      });
    }
    if (m.type === 'assistant' && !joined) {
      for (const b of m.message.content) {
        if (b.type !== 'tool_use') continue;
        const cmd = String(b.input.command ?? '');
        if (cmd.includes('slow-done')) {
          void (async () => {
            await sleep(2000); // the background job has finished by now: its notice is queued behind these
            send(2, 'IN-FLIGHT-ONE use tabs, not spaces.', { priority: 'next' });
            send(3, PEER, { priority: 'next' });
            send(4, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }, { type: 'text', text: 'IN-FLIGHT-THREE look at this screenshot.' }], { priority: 'next' });
          })();
        }
        if (cmd.includes('urgent-done')) {
          void sleep(1500).then(() => send(7, 'URGENT-NOW stop and answer me.', { priority: 'now', origin: { kind: 'human' } }));
        }
      }
    }
    if (!joined && m.type === 'user' && JSON.stringify(m.message.content).includes('slow-done')) {
      void sleep(1000).then(() => send(5, 'TOO-LATE one more thing.', { priority: 'next' }));
    }
    if (m.type === 'result') {
      results++;
    }
  }
})();

// Step 4's reply is being streamed: send the three that will be merged.
const lateGroup = joined ? null : (async () => {
  while (step < 4) await sleep(100);
  await sleep(1000);
  send(8, 'MERGED-ONE typed by the human.', { priority: 'next' });
  send(9, PEER_LATE, { priority: 'next' });
  send(10, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }, { type: 'text', text: 'MERGED-THREE with a screenshot.' }], { priority: 'next' });
})();
const until = async (n) => {
  const deadline = Date.now() + 60_000;
  while (results < n) {
    if (Date.now() > deadline) throw new Error(`capture: only ${results}/${n} results`);
    await sleep(100);
  }
};
if (joined) {
  send(1, 'OPENING-J run the slow command.');
  await until(1);
  send(3, 'OPENING-K run the long command.');
  await until(3);
  send(6, 'OPENING-L answer in words.');
  while (step < 5) await sleep(100);
  await sleep(1000);
  send(7, formatPeerMessage('coordinator', 'ws-peer', 'LEFT-ONE from the coordinator.'), { priority: 'next' });
  send(8, 'TAKEN-BACK never read.', { priority: 'next' });
  send(9, 'LEFT-TWO typed by the human.', { priority: 'next' });
  await sleep(300);
  if (!(await q.cancelAsyncMessage(uuid(8)))) throw new Error('capture: the CLI did not take the message back');
  await until(5);
} else {
  send(11, 'OPENING-0 say hello.');
  await until(1);
  send(1, 'OPENING-A run the slow command.');
  await lateGroup;
  await until(4);
  send(6, 'OPENING-D run the long command.');
  await until(5);
}
await sleep(1500);
end = true;
push?.();
await consume;
await api.stop();

const find = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? find(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const file = find(path.join(cfgDir, 'projects')).find((f) => f.endsWith(`${sessionId}.jsonl`));
fs.mkdirSync(path.dirname(out), { recursive: true });
// Public repo: drop the CLI's bulky request dumps (no `uuid`, no chain entry) and blank the prompts / skill list / OS string the chain entries carry.
const BULK = new Set(['api-request', 'api-request-blob', 'api-request-shape', 'api-request-route', 'atis-latch', 'tools-used', 'cost-state']);
const trimmed = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
  const e = JSON.parse(l);
  if (BULK.has(e.type)) return [];
  const a = e.attachment;
  if (a?.type === 'prompt_snapshot') e.attachment = { type: a.type, systemPrompt: [], tools: [] };
  if (a?.type === 'skill_listing') e.attachment = { ...a, content: '', names: [] };
  if (a?.type === 'environment') a.snapshot = { ...a.snapshot, osVersion: 'Linux' };
  if (a && a.type !== 'queued_command') delete e.rendered;
  return [JSON.stringify(e)];
});
fs.writeFileSync(out, `${trimmed.join('\n')}\n`);
console.log(`captured ${out} (${fs.statSync(out).size} bytes, ${results} results)`);
for (const l of fs.readFileSync(out, 'utf8').split('\n').filter(Boolean)) {
  const e = JSON.parse(l);
  const what = e.type === 'attachment' ? `${e.attachment.type} ${e.attachment.commandMode ?? ''} src=${e.attachment.source_uuid ?? ''} ${JSON.stringify(e.attachment.prompt ?? '').slice(0, 70)}`
    : e.type === 'user' || e.type === 'assistant' ? JSON.stringify(e.message.content).slice(0, 110) : `${e.operation ?? e.subtype ?? ''}`;
  console.log(e.type, what);
}
process.exit(0);
