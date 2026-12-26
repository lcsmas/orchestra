// #1212 — one MEASUREMENT case of how the real `claude` CLI treats a message sent during a turn, INSIDE the session-budget containment (harness.mjs `runInflightArm`):
// the SDK's `query` with streaming input, the real CLI, the local fake API (zero tokens). Nothing of Orchestra is under test here; the printed facts feed #1211.
// Last stdout line: `{"inflight": {...}}`.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const cfg = JSON.parse(process.env.SB_CONFIG ?? '{}');
const { REPO, root, arm } = cfg;
const HERE = path.join(REPO, 'scripts', 'session-budget');
const { assertScratch } = await import(`${HERE}/scratch-guard.mjs`);
const home = path.join(root, 'home');
const cfgDir = path.join(home, '.claude');
if (!Array.isArray(cfg.live) || cfg.live.length === 0) throw new Error('inflight-measure: cfg.live is empty — refusing to run without the scratch guard');
for (const [label, p] of [['HOME', home], ['CLAUDE_CONFIG_DIR', cfgDir]]) assertScratch(label, p, root, cfg.live);
fs.mkdirSync(cfgDir, { recursive: true });
process.env.HOME = home;
process.env.CLAUDE_CONFIG_DIR = cfgDir;

const { startFakeApi } = await import(`${HERE}/fake-anthropic-api.mjs`);
const { query } = await import('@anthropic-ai/claude-agent-sdk');

const repoDir = path.join(root, 'repo');
fs.mkdirSync(repoDir, { recursive: true });
fs.writeFileSync(path.join(repoDir, 'README.md'), '# inflight\n');
execFileSync('git', ['init', '-q'], { cwd: repoDir });
execFileSync('git', ['add', '.'], { cwd: repoDir });
execFileSync('git', ['-c', 'user.email=rig@invalid', '-c', 'user.name=rig', 'commit', '-qm', 'init'], { cwd: repoDir });

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nO3NMQ0AAAzDsPJHNlgj0X6Wcse5ZNr2DgAAAAAAAAAAAIrAA0iKIC5rH3/9AAAAAElFTkSuQmCC';
const TAGS = ['P1', 'IMG', 'P2', 'P3', 'P4'];
/** Which of the sent messages a model request carries, anywhere in its conversation. */
const carried = (msgs) => TAGS.filter((t) => JSON.stringify(msgs ?? []).includes(`MARK-${t}`));
const api = await startFakeApi({
  apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
  reply: (rec) => {
    if (!(rec.tools > 0)) return undefined;
    const lastMsg = JSON.stringify((rec.messages ?? []).at(-1) ?? '');
    if (lastMsg.includes('tool_result')) return { text: 'DONE-AFTER-TOOL' };
    if (lastMsg.includes('MARK-P1') && lastMsg.includes('DO-SLEEP')) return { toolUse: { name: 'Bash', input: { command: 'sleep 5' } } };
    if (lastMsg.includes('MARK-P1') && lastMsg.includes('DO-WRITE')) return { toolUse: { name: 'Write', input: { file_path: path.join(repoDir, 'w.txt'), content: 'x' } } };
    if (lastMsg.includes('MARK-P1') && lastMsg.includes('DO-ASK')) {
      return { toolUse: { name: 'AskUserQuestion', input: { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] } } };
    }
    return { text: 'TEXT-REPLY' };
  },
});
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
Object.assign(process.env, {
  ANTHROPIC_BASE_URL: api.url,
  ANTHROPIC_API_KEY: 'sk-ant-api03-inflight-measure-fake-key-not-real',
  HTTPS_PROXY: api.proxyUrl, HTTP_PROXY: api.proxyUrl, https_proxy: api.proxyUrl, http_proxy: api.proxyUrl,
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = [];
const note = (e, extra = {}) => log.push({ t: Date.now() - t0, e, ...extra });
const names = new Map();
const nameOf = (u) => names.get(u) ?? u;

/** One live CLI over streaming input. */
function open({ resume, askDelayMs = 0 } = {}) {
  const queue = [];
  let wake = null, ended = false;
  async function* prompt() {
    for (;;) {
      while (queue.length) yield queue.shift();
      if (ended) return;
      await new Promise((r) => (wake = r));
    }
  }
  const parked = [];
  let child = null;
  const q = query({
    prompt: prompt(),
    options: {
      cwd: repoDir, includePartialMessages: true, permissionMode: 'default', model: 'claude-haiku-4-5-20251001',
      settingSources: [],
      ...(resume ? { resume } : {}),
      spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
        child = spawnProc(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stderr.on('data', () => {});
        return child;
      },
      canUseTool: async (tool, input, o) => {
        note('can-use-tool', { tool });
        o.signal?.addEventListener('abort', () => note('can-use-tool-aborted', { tool }));
        if (tool === 'Bash') return { behavior: 'allow', updatedInput: input };
        parked.push(tool);
        await sleep(askDelayMs);
        note('can-use-tool-answered', { tool });
        return { behavior: 'allow', updatedInput: tool === 'AskUserQuestion' ? { ...input, answers: { 'Which one?': 'A' } } : input };
      },
    },
  });
  const results = [];
  const frames = [];
  let sessionId = null, lifecycle = [];
  const pump = (async () => {
    try {
      for await (const m of q) {
        if (m.session_id) sessionId = m.session_id;
        const named = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []);
        if (named.length) frames.push({ type: m.type, sub: m.subtype ?? m.event?.type, named: named.map(nameOf) });
        if (m.type === 'system' && m.subtype === 'command_lifecycle') lifecycle.push({ uuid: nameOf(m.command_uuid), state: m.state });
        else if (m.type === 'command_lifecycle') lifecycle.push({ uuid: nameOf(m.command_uuid), state: m.state });
        if (m.type === 'result') {
          results.push({ t: Date.now() - t0, subtype: m.subtype, named: named.map(nameOf), origin: m.origin?.kind ?? null });
          note('result', { subtype: m.subtype, named: named.map(nameOf) });
        }
      }
      note('stream-end');
    } catch (err) {
      note('stream-error', { message: String(err?.message ?? err).slice(0, 160) });
    }
  })();
  const send = (tag, text, extra = {}) => {
    const uuid = randomUUID();
    names.set(uuid, tag);
    const { image, ...rest } = extra;
    const content = image
      ? [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }, { type: 'text', text: `MARK-${tag} ${text}` }]
      : `MARK-${tag} ${text}`;
    queue.push({ type: 'user', uuid, parent_tool_use_id: null, message: { role: 'user', content }, ...rest });
    note('send', { tag, priority: rest.priority ?? null });
    wake?.();
    return uuid;
  };
  return {
    q, send, results, frames, parked, pump, lifecycle,
    get sessionId() { return sessionId; },
    get child() { return child; },
    end: () => { ended = true; wake?.(); },
    until: async (pred, what, ms = 20_000) => {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) { note('timeout', { what }); return false; }
        await sleep(50);
      }
      return true;
    },
  };
}
const { spawn: spawnProc } = await import('node:child_process');

/** What the model was sent, one line per main (tool-carrying) request. */
const requests = () => api.requests.filter((r) => r.type === 'model' && r.tools > 0).map((r, i) => {
  const last = (r.messages ?? []).at(-1);
  return {
    carries: carried(r.messages),
    lastRole: last?.role,
    lastBlocks: i === 0 ? '(boot context)' : (Array.isArray(last?.content) ? last.content : [{ type: 'text', text: last?.content }]).map((b) => (b.type === 'text' ? `text:${String(b.text).replace(/\s+/g, ' ').slice(0, 90)}` : b.type)),
    // The image bytes anywhere in the body (the CLI may nest them inside another block), and the last message's blocks one level down.
    hasImage: JSON.stringify(r.messages ?? []).includes(PNG.slice(0, 40)),
    lastMessage: JSON.stringify(last?.content ?? '').replaceAll(PNG, '<PNG>').slice(-700),
  };
});
const transcriptLines = (sid) => {
  const dir = path.join(cfgDir, 'projects');
  const file = fs.readdirSync(dir, { recursive: true }).map(String).find((f) => f.endsWith(`${sid}.jsonl`));
  if (!file) return [];
  return fs.readFileSync(path.join(dir, file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).flatMap((o) => {
    const tags = TAGS.filter((t) => JSON.stringify(o).includes(`MARK-${t}`));
    if (!tags.length || o.type === 'assistant') return [];
    return [{ type: o.type, sub: o.attachment?.type ?? o.operation ?? o.subtype ?? null, tags, sourceUuid: o.attachment?.source_uuid ? nameOf(o.attachment.source_uuid) : null }];
  });
};

const out = { arm };
const toolRunning = (s) => () => log.some((l) => l.e === 'can-use-tool') || s.frames.length > 0;
try {
  if (arm === 'image') {
    const s = open();
    s.send('P1', 'DO-SLEEP');
    await s.until(toolRunning(s), 'tool');
    await sleep(1500);
    s.send('IMG', 'look at this screenshot', { priority: 'next', image: true });
    await s.until(() => s.results.length >= 1, 'result');
    await sleep(2000);
    out.facts = { results: s.results, frames: s.frames, sid: s.sessionId };
    s.end(); await s.pump;
  } else if (arm === 'permission' || arm === 'question') {
    const s = open({ askDelayMs: 4000 });
    s.send('P1', arm === 'permission' ? 'DO-WRITE' : 'DO-ASK');
    await s.until(() => s.parked.length > 0, 'parked');
    await sleep(800);
    s.send('P2', 'sent while you wait', { priority: 'next' });
    await sleep(1500);
    out.abortedWhileParked = log.some((l) => l.e === 'can-use-tool-aborted');
    out.requestsWhileParked = requests().length;
    out.resultsWhileParked = s.results.length;
    await s.until(() => s.results.length >= 1, 'result');
    await sleep(2000);
    out.facts = { results: s.results, sid: s.sessionId };
    s.end(); await s.pump;
  } else if (arm === 'interrupt-keep' || arm === 'interrupt-takeback' || arm === 'interrupt-then-takeback') {
    const s = open();
    s.send('P1', 'DO-SLEEP');
    await s.until(toolRunning(s), 'tool');
    await sleep(1500);
    const u2 = s.send('P2', 'automatic mail', { priority: 'next' });
    await sleep(800);
    if (arm === 'interrupt-takeback') out.takenBack = await s.q.cancelAsyncMessage(u2);
    note('interrupt');
    const receipt = await s.q.interrupt();
    out.receipt = { still_queued: receipt?.still_queued?.map(nameOf), cancelled: receipt?.cancelled?.map(nameOf) };
    if (arm === 'interrupt-then-takeback') out.takenBack = await s.q.cancelAsyncMessage(u2);
    await sleep(8000);
    out.facts = { results: s.results, frames: s.frames, sid: s.sessionId };
    s.end(); await s.pump;
  } else if (arm === 'restart-kill' || arm === 'restart-close' || arm === 'restart-interrupt-close') {
    const s = open();
    s.send('P1', 'DO-SLEEP');
    await s.until(toolRunning(s), 'tool');
    await sleep(1500);
    s.send('P2', 'unread when the session restarts', { priority: 'next' });
    await sleep(800);
    const sid = s.sessionId;
    if (arm === 'restart-kill') s.child.kill('SIGKILL');
    else if (arm === 'restart-close') s.end(); // stdin end: the CLI is left to finish what it holds
    else { await s.q.interrupt(); s.q.close(); }
    await s.until(() => s.child.exitCode !== null || s.child.signalCode !== null, 'exit', 30_000);
    await sleep(500);
    const before = { results: s.results.slice(), requests: requests(), transcript: transcriptLines(sid) };
    note('restart');
    const n = before.requests.length;
    const s2 = open({ resume: sid });
    s2.send('P3', 'after the restart');
    await s2.until(() => s2.results.length >= 1, 'result after restart');
    await sleep(3000);
    out.facts = { before, after: { results: s2.results, requests: requests().slice(n) }, sid };
    s2.end(); await s2.pump;
  } else throw new Error(`unknown arm ${arm}`);
  out.requests = requests();
  out.transcript = transcriptLines(out.facts.sid);
  out.lifecycleCount = log.length;
  out.log = log;
} catch (e) {
  out.error = String(e?.stack ?? e);
  out.log = log;
}
await api.stop().catch(() => {});
console.log(JSON.stringify({ inflight: out }));
process.exit(0);
