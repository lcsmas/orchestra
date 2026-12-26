// #1214 — in-flight messages in the BUILT app: the real composer (keys through CDP), the tray, the move into the conversation,
// edit, cancel, "already read", and no Rewind on a message read mid-turn. Contained sway, the real `claude` CLI against the
// local fake Anthropic API (zero tokens). Run: pnpm run test:in-flight-app   (--out <dir> keeps the screenshots elsewhere)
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

// A turn: RUN-TOOL<n> calls `sleep n`; its tool result is answered by what the SAME request carries.
const flat = (m) => JSON.stringify(m?.content ?? '');
const lastUser = (msgs) => [...(msgs ?? [])].reverse().find((m) => m.role === 'user');
const api = await startFakeApi({ keepMessages: true, reply: (r) => {
  if (!(r.tools > 0)) return undefined;
  const last = flat(lastUser(r.messages));
  if (last.includes('tool_result')) return last.includes('STEER') ? { text: 'CHANGED-PLAN', delayMs: 6000 } : { text: 'DONE' }; // the delay leaves the turn open, to be looked at
  const tool = /RUN-TOOL(\d+)/.exec(last);
  return tool ? { toolUse: { name: 'Bash', input: { command: `sleep ${tool[1]}; echo done` } } } : undefined;
} });

const h = await launch(ctx, { appDir, armDir: path.join(ctx.RIG_DIR, 'arm'), tag: 'inflight', w: 1400, h: 900 });
fs.writeFileSync(path.join(h.world.stubDir, 'claude'), `#!/bin/sh\nexport ANTHROPIC_BASE_URL=${api.url} ANTHROPIC_API_KEY=sk-ant-fake-rig-key HTTPS_PROXY=${api.proxyUrl} HTTP_PROXY=${api.proxyUrl} NO_PROXY=127.0.0.1,localhost\nexec ${fs.realpathSync(path.join(ctx.LIVE_HOME, '.local/bin/claude'))} "$@"\n`, { mode: 0o755 });

const { cdp } = h;
const VIEW = '.av-view.active';
let bad = 0;
const clause = (name, ok, detail = '') => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
const shot = async (name) => fs.writeFileSync(path.join(out, `${name}.png`), await cdp.shot());
const q = (expr) => cdp.eval(expr);
const texts = (sel) => q(`[...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.getClientRects().length).map((e) => (e.value ?? e.textContent).trim())`);
const rows = () => texts(`${VIEW} .av-queue-row .av-queue-text, ${VIEW} .av-queue-row .av-queue-edit`);
const bubbles = () => texts(`${VIEW} .av-message-user`);
const has = async (sel) => (await texts(sel)).length > 0;
const click = (sel, index = 0) => waitFor(() => q(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].filter((x) => x.getClientRects().length && !x.disabled)[${index}]; if (!e) return false; e.click(); return true; })()`), 30_000, sel);
const key = async (k, code, vk, modifiers = 0) => {
  const base = { key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(k === 'Enter' ? { text: '\r' } : {}) });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
};
/** Type into the real composer and press Enter. */
const type = async (text) => {
  await q(`document.querySelector('${VIEW} .av-composer-field .cm-content').focus(); 1`);
  await cdp.send('Input.insertText', { text });
  await sleep(100);
  await key('Enter', 'Enter', 13);
  await sleep(250);
};
const lastRequestWith = (marker) => JSON.stringify(api.requests.filter((r) => r.type === 'model' && r.tools > 0 && JSON.stringify(r.messages ?? []).includes(marker)).at(-1)?.messages ?? []);
const everSent = (marker) => api.requests.some((r) => JSON.stringify(r.messages ?? []).includes(marker));

try {
  // ── The waiting message ──
  await type('P1 RUN-TOOL20 please');
  await waitFor(() => q(`!!document.querySelector('${VIEW} .av-working-line')`), 30_000, 'Working…');
  await sleep(2500); // the tool call is up
  await type('STEER-NOTE stop that');
  await type('EDIT-OLD second note');
  await type('CANCEL-ME third note');
  await waitFor(async () => (await rows()).length === 3, 15_000, 'three rows in the tray');
  const atWait = { rows: await rows(), bubbles: await bubbles() };
  await shot('1-waiting');
  clause('a message sent during a command waits above the composer, not in the conversation',
    atWait.rows.length === 3 && !atWait.bubbles.some((b) => /STEER-NOTE|EDIT-OLD|CANCEL-ME/.test(b)), JSON.stringify(atWait));
  const mergeOrMove = await q(`[...document.querySelectorAll('${VIEW} .av-queue button')].map((b) => (b.getAttribute('aria-label') ?? '') + ' ' + b.textContent).filter((t) => /merge|move|↑|↓/i.test(t)).length`);
  clause('the tray offers edit and cancel only (no merge, no reorder)', mergeOrMove === 0);

  // ── Edit and cancel ──
  await click(`${VIEW} .av-queue-actions button[aria-label="Edit message 2"]`);
  await waitFor(() => has(`${VIEW} .av-queue-edit`), 10_000, 'the editor');
  await key('a', 'KeyA', 65, 2);
  await cdp.send('Input.insertText', { text: 'EDIT-NEW second note' });
  await key('Enter', 'Enter', 13);
  await waitFor(async () => !(await has(`${VIEW} .av-queue-edit`)) && (await rows()).includes('EDIT-NEW second note'), 10_000, 'the edited row');
  clause('an edit keeps three rows and raises no « already read » notice', (await rows()).length === 3 && !(await has(`${VIEW} .av-queue-notice`)), JSON.stringify(await rows()));
  await click(`${VIEW} .av-queue-actions button[aria-label="Cancel message 3"]`);
  await waitFor(async () => (await rows()).length === 2, 10_000, 'the cancelled row gone');
  await shot('2-edited-cancelled');
  clause('edit keeps the order; cancel removes the row', JSON.stringify(await rows()) === JSON.stringify(['STEER-NOTE stop that', 'EDIT-NEW second note']), JSON.stringify(await rows()));

  // ── Read: into the conversation, no Rewind ──
  await waitFor(async () => (await bubbles()).some((b) => b.includes('EDIT-NEW')), 45_000, 'the messages in the conversation');
  await sleep(500);
  const workingDuring = await has(`${VIEW} .av-working-line`);
  await waitFor(async () => !(await has(`${VIEW} .av-working-line`)), 45_000, 'the turn to end');
  await sleep(1000);
  const after = await bubbles();
  await shot('3-read');
  const replyAt = await q(`(() => { const all = [...document.querySelectorAll('${VIEW} .av-message')]; const i = all.findIndex((e) => e.textContent.includes('EDIT-NEW')); const j = all.findIndex((e) => e.textContent.includes('CHANGED-PLAN')); return [i, j]; })()`);
  clause('once read, each moves into the conversation at that point, above the reply to it',
    after.some((b) => b.includes('STEER-NOTE')) && after.some((b) => b.includes('EDIT-NEW')) && !(await has(`${VIEW} .av-queue-row`)) && replyAt[0] >= 0 && replyAt[0] < replyAt[1], JSON.stringify({ after, replyAt }));
  clause('the model got the steering and the new text in the same turn, never the old or the cancelled one',
    lastRequestWith('STEER-NOTE').includes('EDIT-NEW') && !everSent('EDIT-OLD') && !everSent('CANCEL-ME'));
  clause('Working… stays up while the turn answers them, and goes when it ends', workingDuring === true);
  const rewind = await q(`[...document.querySelectorAll('${VIEW} .av-message-user')].map((e) => { const row = e.closest('[data-index]') ?? e.parentElement; return { t: e.textContent.slice(0, 12), rewind: !!row.querySelector('.av-rewind-btn') }; })`);
  clause('a message read mid-turn has no Rewind; the message that opened the turn keeps it',
    rewind.some((r) => /P1 RUN/.test(r.t) && r.rewind) && rewind.filter((r) => /(STEER|EDIT)/.test(r.t)).length === 2 && rewind.filter((r) => /(STEER|EDIT)/.test(r.t)).every((r) => !r.rewind), JSON.stringify(rewind));

  // ── Read while being edited ──
  await type('P2 RUN-TOOL8 again');
  await waitFor(() => q(`!!document.querySelector('${VIEW} .av-working-line')`), 30_000, 'Working…');
  await sleep(2500);
  await type('LATE-ORIGINAL note');
  await click(`${VIEW} .av-queue-actions button[aria-label="Edit message 1"]`);
  await waitFor(() => has(`${VIEW} .av-queue-edit`), 10_000, 'the editor');
  await key('a', 'KeyA', 65, 2);
  await cdp.send('Input.insertText', { text: 'LATE-REWRITE note' });
  await waitFor(async () => (await bubbles()).some((b) => b.includes('LATE-ORIGINAL')), 45_000, 'the original read');
  await sleep(500);
  const told = { notice: await texts(`${VIEW} .av-queue-notice`), editor: await texts(`${VIEW} .av-queue-edit`) };
  await key('Enter', 'Enter', 13);
  await sleep(3000);
  await shot('4-read-while-editing');
  clause('read during the edit: the human is told and the text stays in the editor', told.notice.join(' ').includes('already read') && told.editor[0] === 'LATE-REWRITE note', JSON.stringify(told));
  clause('…and nothing is sent twice', !everSent('LATE-REWRITE') && (await texts(`${VIEW} .av-queue-edit`))[0] === 'LATE-REWRITE note');
  await click(`${VIEW} .av-queue-notice button`);
  clause('Dismiss closes it', !(await has(`${VIEW} .av-queue`)));
} catch (e) {
  bad++;
  console.log(`FAIL rig — ${e.stack ?? e}`);
  await shot('failure').catch(() => {});
}
await h.stop();
await api.stop();
console.log(`shots in ${out}`);
console.log(bad ? `in-flight app: FAIL (${bad})` : 'in-flight app: PASS');
process.exit(bad ? 1 : 0);
