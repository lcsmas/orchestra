// The two keys of the composer while the agent works (#1215), in the BUILT app: real keys typed into the composer, the real `claude`
// CLI on the local fake Anthropic API (zero tokens), a real Bash command running.
//   ctrl-enter  the draft reaches the model before the command ends, after the message already waiting; the command finishes anyway
//   empty       Ctrl+Enter on an empty composer sends the waiting message at once
//   escape      Escape stops the command, then the waiting message is read
//   escape-alone  with none waiting nothing more is asked of the model
//   texts       the send button, the Interrupt button and the help describe the two keys
// Run: pnpm run test:inflight-keys-app, or on a built tree: E2E_RIG_BASE=$HOME/.cache/e2e-inflight-keys scripts/e2e-contained-rig.sh node scripts/e2e-inflight-keys.mjs "$PWD" --live-home "$HOME" [--out <dir>]
import './lib/rig-supervise.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { contain, launch, sleep, waitFor } from './lib/bloc-rig.mjs';
import { startFakeApi } from './session-budget/fake-anthropic-api.mjs';

const argv = process.argv.slice(2);
const appDir = argv[0];
const ctx = contain(argv);
const out = ctx.flag('--out', path.join(ctx.RIG_DIR, 'shots'));
fs.mkdirSync(out, { recursive: true });
const marks = path.join(ctx.RIG_DIR, 'marks');
fs.mkdirSync(marks, { recursive: true });

const textsOf = (m) => (typeof m?.content === 'string' ? [m.content] : (m?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text));
const userTexts = (msgs) => (msgs ?? []).filter((m) => m.role === 'user').flatMap(textsOf).filter((t) => !t.startsWith('<system-reminder>'));
const started = new Set();
const api = await startFakeApi({ keepMessages: true, reply: (r) => {
  if (!r.stream || !r.tools) return undefined;
  const newest = userTexts(r.messages).join('\n');
  for (const [, name] of newest.matchAll(/CMD-([a-z]+)/g)) {
    if (!started.has(name)) {
      started.add(name);
      return { toolUse: { name: 'Bash', input: { command: `touch ${marks}/${name}.started; sleep 12; touch ${marks}/${name}.done`, description: `command ${name}` } } };
    }
  }
  return { text: 'REPLY' };
} });
const h = await launch(ctx, { appDir, armDir: path.join(ctx.RIG_DIR, 'arm'), tag: 'keys', w: 1400, h: 900 });
fs.writeFileSync(path.join(h.world.stubDir, 'claude'), `#!/bin/sh\nexport ANTHROPIC_BASE_URL=${api.url} ANTHROPIC_API_KEY=sk-ant-fake-rig-key HTTPS_PROXY=${api.proxyUrl} HTTP_PROXY=${api.proxyUrl} NO_PROXY=127.0.0.1,localhost\nexec ${fs.realpathSync(path.join(ctx.LIVE_HOME, '.local/bin/claude'))} "$@"\n`, { mode: 0o755 });
const { cdp } = h;
let bad = 0;
const clause = (name, ok, detail) => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`); };
const shot = async (name) => fs.writeFileSync(path.join(out, `${name}.png`), await cdp.shot());

const PANE = '.av-view.active';
const KEYS = { Enter: 13, Escape: 27 };
const press = async (key, modifiers = 0) => {
  const base = { key, code: key, windowsVirtualKeyCode: KEYS[key], modifiers };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
};
const CTRL = 2;
const focus = () => cdp.eval(`document.querySelector('${PANE} .cm-content').focus(); 1`);
const composer = () => cdp.eval(`(() => { const c = document.querySelector('${PANE} .cm-content'); return c.querySelector('.cm-placeholder') ? '' : c.textContent; })()`);
const type = async (text) => {
  await focus();
  await cdp.send('Input.insertText', { text });
  await waitFor(async () => (await composer()) === text, 5000, `the composer to hold ${text}`);
};
const enter = async (text, modifiers = 0) => {
  if (text) await type(text);
  else await focus();
  await press('Enter', modifiers);
  await waitFor(async () => (await composer()) === '', 5000, 'the composer to empty');
};
const running = () => cdp.eval(`document.querySelector('${PANE} .av-controls-interrupt').disabled === false`);
const idle = () => waitFor(async () => { if (await running()) return false; await sleep(2000); return !(await running()); }, 60000, 'the agent to be idle');
const bubbles = () => cdp.eval(`[...document.querySelectorAll('${PANE} .av-message-user')].map((e) => ({ text: e.querySelector('.av-message-text')?.textContent.trim() ?? '', queued: e.dataset.queued === '1' }))`);
// The composer's Vim keys are on by default: the first Esc leaves insert mode, the next one stops the agent.
const escape = async () => {
  await focus();
  await press('Escape');
  await sleep(400);
  const insertOnly = await running();
  if (insertOnly) await press('Escape');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'i', code: 'KeyI', windowsVirtualKeyCode: 73, text: 'i' }); // back to insert
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'i', code: 'KeyI', windowsVirtualKeyCode: 73 });
  return insertOnly;
};
const has = (name, ext) => fs.existsSync(path.join(marks, `${name}.${ext}`));
const requests = () => api.requests.filter((r) => r.type === 'model' && r.tools > 0);
/** Waits for `mark` to reach the model; true when the command `name` was still running then. */
const readDuring = async (name, mark) => {
  await waitFor(() => requests().some((r) => userTexts(r.messages).some((t) => t.includes(mark))), 30000, `${mark} to reach the model`);
  return !has(name, 'done');
};
const times = (mark) => userTexts(requests().at(-1)?.messages).join('\n').split(mark).length - 1;
const order = (a, b) => { const all = userTexts(requests().at(-1)?.messages).join('\n'); return all.indexOf(a) >= 0 && all.indexOf(a) < all.indexOf(b); };
const start = async (name) => { await enter(`CMD-${name} run it`); await waitFor(() => has(name, 'started'), 60000, `the command ${name} to start`); };

try {
  await waitFor(() => cdp.eval(`!!document.querySelector('${PANE} .cm-content')`), 60000, 'the composer');

  await start('one');
  await focus(); // the send button's tooltip names Vim's extra Esc while Vim keys are on
  const titles = await cdp.eval(`({ send: document.querySelector('${PANE} .av-composer-send').title, stop: document.querySelector('${PANE} .av-controls-interrupt').title })`);
  await enter('WAIT-one');
  await enter('DRAFT-one', CTRL);
  const during = await readDuring('one', 'DRAFT-one');
  await shot('1-ctrl-enter');
  await waitFor(() => has('one', 'done'), 30000, 'the backgrounded command to finish');
  await idle();
  const b1 = await bubbles();
  clause('ctrl-enter', during && order('WAIT-one', 'DRAFT-one') && times('WAIT-one') === 1
    && ['WAIT-one', 'DRAFT-one'].every((m) => b1.filter((b) => b.text === m && !b.queued).length === 1),
    JSON.stringify({ during, bubbles: b1 }));

  await start('two');
  await enter('WAIT-two');
  await enter('', CTRL);
  const during2 = await readDuring('two', 'WAIT-two');
  await waitFor(() => has('two', 'done'), 30000, 'the backgrounded command to finish');
  await idle();
  clause('empty', during2 && times('WAIT-two') === 1, JSON.stringify({ during2, times: times('WAIT-two') }));

  await start('three');
  await enter('WAIT-three');
  const vim = await escape();
  await readDuring('three', 'WAIT-three');
  await idle();
  clause('escape', !has('three', 'done') && times('WAIT-three') === 1, JSON.stringify({ secondEsc: vim, commandFinished: has('three', 'done'), times: times('WAIT-three') }));
  await shot('2-escape');

  await start('four');
  const before = requests().length;
  await escape();
  await idle();
  await sleep(14000);
  clause('escape-alone', requests().length === before && !has('four', 'done') && !(await running()), `requests after Escape: ${requests().length - before}`);

  await cdp.eval(`window.__orchestraSetState({ helpOpen: true }); 1`);
  const help = await waitFor(() => cdp.eval(`[...document.querySelectorAll('.help-item')].find((e) => e.textContent.includes('While the agent works'))?.textContent ?? null`), 10000, 'the help entry');
  await shot('3-help');
  const keys = (t) => /Ctrl\/Cmd\+Enter[^.]*read at once/.test(t) && /Esc \(twice from Vim insert mode\): stop/.test(t) && /then reads the waiting messages/.test(t);
  clause('texts', keys(titles.send) && /\(Esc in the composer\).*waiting messages are then read/.test(titles.stop) && /first Esc only leaves insert mode/.test(help) && /Ctrl\/Cmd\+Enter/.test(help) && /background/.test(help) && /Esc: the agent stops, then reads the waiting messages/.test(help),
    JSON.stringify({ titles, help }));
} catch (e) {
  bad++;
  console.log(`FAIL drive — ${e.message}\nbubbles ${JSON.stringify(await bubbles().catch(() => null))}`);
  await shot('failure').catch(() => {});
  console.log(fs.readFileSync(h.logFile, 'utf8').slice(-2500));
}
const left = await h.stop();
await api.stop();
console.log(`${bad ? 'RIG FAIL' : 'RIG PASS'} (${bad} bad) — processes left ${left.length}`);
process.exit(bad ? 1 : 0);
