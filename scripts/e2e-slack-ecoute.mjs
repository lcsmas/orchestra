// #1079 — see and stop the écoutes Slack, on the BUILT app (real daemon, real Slack process) inside the contained rig's own headless sway, against a fake Slack.
// Arms, one per acceptance criterion: row-logo · hover-bubble · composer-strip · sidebar-list · stop · disconnected · woken-turn; a screenshot for
// several / one / disconnected / stopped; #1082: dm-not-covered · settings-user-token · dm-covered. The écoutes are written in the host's store file (made-up people and channels only). Usage: scripts/e2e-slack-ecoute.sh <app-dir> [--out <dir>]
import './lib/rig-supervise.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { contain, launch, sh, sleep, waitFor, md5 } from './lib/bloc-rig.mjs';
import { startFakeSlack } from '../src/slack-bot/fake-slack.ts';
import { buildSlackListeningPrompt } from '../src/shared/slack-listening.ts';

const argv = process.argv.slice(2);
const appDir = fs.realpathSync(argv[0]);
const ctx = contain(argv);
const out = ctx.flag('--out', path.join(ctx.RIG_DIR, 'shots'));
fs.mkdirSync(out, { recursive: true });
const OWNER = 'U0RIGOWNER';
const TOKENS = { bot: 'xoxb-9999-rig-bot-token-SECRETAAAA', app: 'xapp-1-rig-app-token-SECRETBBBB', user: 'xoxp-9999-rig-user-token-SECRETCCCC' };
const fake = await startFakeSlack(TOKENS);
fake.setUserIms([], OWNER);
const NO_DM = 'Messages privés non couverts';
fake.setChannelName('C0PRODUIT1', 'produit');
fake.setChannelName('C0FACTURE1', 'facturation');
fake.setChannelName('C0INFRA001', 'infra');

// A PRIVATE keyring (own session bus + gnome-keyring on a scratch HOME / runtime dir): without one the app refuses a Slack token.
const krun = path.join(ctx.RIG_DIR, 'krun'), khome = path.join(ctx.RIG_DIR, 'khome');
for (const d of [krun, khome]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
const [busAddr, busPid] = sh('dbus-daemon', ['--session', '--fork', '--print-address', '--print-pid'], { env: { PATH: '/usr/bin:/bin', HOME: khome } }).trim().split('\n');
const kenv = { PATH: '/usr/bin:/bin', HOME: khome, XDG_RUNTIME_DIR: krun, XDG_DATA_HOME: path.join(khome, '.local/share'), DBUS_SESSION_BUS_ADDRESS: busAddr };
const keyring = spawn('gnome-keyring-daemon', ['--foreground', '--unlock', '--components=secrets'], { env: kenv, stdio: ['pipe', 'ignore', 'ignore'] });
keyring.stdin.end('rig-keyring-pw');
process.on('exit', () => { for (const k of [keyring.pid, Number(busPid)]) { try { process.kill(k, 'SIGTERM'); } catch { /* */ } } });
await sleep(2500);

// The second agent and the host's écoute table are on disk BEFORE the app starts (the host keeps the table in memory).
const WS2 = 'ws-se-2';
const now = Date.now();
const e = (id, workspaceId, channel, who, age, threadTs) => ({ id, workspaceId, team: 'T0RIGTEAM', channel, ...(threadTs ? { threadTs } : {}), awaited: who.map((name, i) => ({ id: `U0AW${id}${i}`, name })), link: `https://demo.slack.com/archives/${channel}/p1700000000000100`, openedAt: now - age });
const storeFileOf = (world) => path.join(world.ohome, 'slack', 'ecoutes.json');
const seed = (world) => {
  const file = path.join(world.ohome, 'userData', 'orchestra', 'store.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const dir = path.join(world.ohome, 'scratch', 'se-2');
  fs.mkdirSync(dir, { recursive: true });
  data.workspaces.push({ id: WS2, name: `se-2`, kind: 'scratch', repoPath: '', worktreePath: dir, branch: `se-2`, baseBranch: '', createdAt: now, status: 'idle', agent: 'claude', accountId: world.account.id });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  fs.mkdirSync(path.dirname(storeFileOf(world)), { recursive: true });
  fs.writeFileSync(storeFileOf(world), JSON.stringify({ version: 1, ecoutes: [
    e('e-produit', world.WS, 'C0PRODUIT1', ['Alice', 'Bob'], 2 * 3_600_000, '1700000000.000100'),
    e('e-facture', world.WS, 'C0FACTURE1', ['Chloé'], 25 * 60_000),
    e('e-infra', WS2, 'C0INFRA001', ['Bot de déploiement'], 3 * 86_400_000, '1700000000.000200'),
  ] }), { mode: 0o600 });
};
const h = await launch(ctx, { appDir, armDir: path.join(ctx.RIG_DIR, 'arm'), tag: 'se', w: 1400, h: 900, extraEnv: { DBUS_SESSION_BUS_ADDRESS: busAddr, ORCHESTRA_KEYRING: 'probe', ORCHESTRA_SLACK_API_BASE: fake.apiBase }, seed });
const { cdp, world } = h;
let bad = 0;
const clause = (name, ok, detail) => { if (!ok) bad++; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`); };
const shots = new Set();
const shot = async (name) => { const b = await cdp.shot(); fs.writeFileSync(path.join(out, `${name}.png`), b); clause(`shot/${name}`, !shots.has(md5(b)), `${path.join(out, `${name}.png`)}`); shots.add(md5(b)); };
const q = (sel) => JSON.stringify(sel);
const rect = (sel) => cdp.eval(`(() => { const e = document.querySelector(${q(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; })()`);
const move = (x, y) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
const click = async (sel) => { const r = await rect(sel); if (!r) throw new Error(`no element ${sel}`); await move(r.x, r.y); for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 }); };
const storeFile = storeFileOf(world);
const stored = () => { try { return JSON.parse(fs.readFileSync(storeFile, 'utf8')).ecoutes.map((e) => e.id); } catch { return []; } };
const RED = 'rgb(255, 107, 107)';

try {
  const WS1 = world.WS;
  await cdp.eval(`window.__orchestraSetState({ activeId: ${q(WS1)}, view: 'structured' }); 1`);
  await cdp.eval(`window.orchestra.setSlackBot({ slackUserId: ${q(OWNER)}, defaultRepo: ${q(world.ws.repoPath)}, enabled: true }).then(() => 1)`);
  await cdp.eval(`window.orchestra.setSlackBotToken('bot', ${q(TOKENS.bot)}).then(() => window.orchestra.setSlackBotToken('app', ${q(TOKENS.app)})).then(() => 1)`, 30000);
  await waitFor(() => fake.connections() === 1, 30000, 'the Socket Mode connection');
  const state = () => cdp.eval(`(() => {
    const marks = [...document.querySelectorAll('[data-se-mark]')].map((m) => ({ ws: m.dataset.seMark, count: m.querySelector('.se-count')?.textContent ?? '', logo: m.querySelector('[data-se-logo]')?.dataset.seLogo, fills: [...m.querySelectorAll('path')].map((p) => p.getAttribute('fill')), color: getComputedStyle(m).color, label: m.getAttribute('aria-label') }));
    const strip = document.querySelector('.av-view.active [data-se-strip]');
    const fleet = document.querySelector('.se-fleet');
    return { marks,
      strip: strip && { state: strip.dataset.seStrip, lines: [...strip.querySelectorAll('.se-line[data-se-item]')].map((l) => ({ id: l.dataset.seItem, text: l.innerText.replace(/\\s+/g, ' '), href: l.querySelector('a')?.getAttribute('href'), stop: l.querySelector('[data-se-stop]')?.textContent })), border: getComputedStyle(strip).borderColor, noDm: strip.querySelector('[data-se-no-dm]')?.textContent ?? null },
      fleet: fleet && { tone: fleet.dataset.slackStrip, head: fleet.querySelector('[data-se-toggle]').innerText.replace(/\\s+/g, ' '), expanded: fleet.querySelector('[data-se-toggle]').getAttribute('aria-expanded'), rows: [...fleet.querySelectorAll('.se-fleet-row')].map((r) => ({ id: r.dataset.seItem, text: r.innerText.replace(/\\s+/g, ' '), stop: !!r.querySelector('[data-se-stop]') })), dot: getComputedStyle(fleet.querySelector('.slack-bot-strip-dot')).backgroundColor, note: fleet.querySelector('.se-fleet-note')?.textContent ?? null, noDm: fleet.querySelector('[data-se-no-dm]')?.textContent ?? null },
      plain: !!document.querySelector('button.slack-bot-strip') };
  })()`);
  const s1 = await waitFor(async () => { const s = await state(); return s.marks.length === 2 && s.strip?.lines.length === 2 && s.strip.lines.some((l) => l.text.includes('#produit')) && s.fleet?.tone === 'ok' ? s : null; }, 30000, 'the écoutes in the views');

  // 1 — the row carries the colour logo, with a count above one
  const m1 = s1.marks.find((m) => m.ws === WS1), m2 = s1.marks.find((m) => m.ws === WS2);
  const colours = ['#E01E5A', '#36C5F0', '#2EB67D', '#ECB22E'];
  clause('row-logo', m1.count === '2' && m2.count === '' && m1.logo === 'colour' && colours.every((c) => m1.fills.includes(c)), JSON.stringify(s1.marks));
  await shot('several');

  // 2 — hover and keyboard focus show who, where and since when, with nothing to click
  const bubble = () => cdp.eval(`(() => { const b = document.querySelector('.se-bubble'); if (!b) return null; const r = b.getBoundingClientRect(); return { text: b.innerText.replace(/\\s+/g, ' '), clickable: b.querySelectorAll('a, button, input, [tabindex], [onclick]').length, inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, onTop: document.elementFromPoint(r.x + 20, r.y + 12) !== null && getComputedStyle(b).pointerEvents }; })()`);
  const mr = await rect(`[data-se-mark="${WS1}"]`);
  await move(mr.x, mr.y); await sleep(500);
  const hover = await bubble();
  await shot('hover-bubble');
  await move(900, 500); await sleep(400);
  const gone = await bubble();
  await cdp.eval(`document.querySelector('[data-se-mark="${WS1}"]').focus()`); await sleep(400);
  const focus = await bubble();
  await cdp.eval(`document.activeElement.blur()`); await sleep(300);
  const full = (t) => ['Alice et Bob', 'un fil de #produit', 'depuis 2 h', 'Chloé', '#facturation', 'depuis 25 min'].every((w) => t.includes(w));
  clause('hover-bubble', !!hover && full(hover.text) && hover.clickable === 0 && hover.inside && gone === null && !!focus && full(focus.text), `hover ${JSON.stringify(hover)}; left ${gone}; focus ${focus?.text}`);

  clause('dm-not-covered', !!hover && hover.text.includes(NO_DM) && s1.strip.noDm === NO_DM, `bubble ${hover?.text}; strip ${s1.strip.noDm}`);

  // 3 — the strip above the composer: the same detail per écoute, the thread link and Stop
  const placed = await cdp.eval(`(() => { const s = document.querySelector('.av-view.active [data-se-strip]').getBoundingClientRect(), c = document.querySelector('.av-view.active .av-composer').getBoundingClientRect(); return { above: s.bottom <= c.top + 1, inside: s.right <= innerWidth && s.width > 300 }; })()`);
  const l = s1.strip.lines.find((x) => x.id === 'e-produit');
  clause('composer-strip', placed.above && placed.inside && !!l && ['Alice et Bob', 'un fil de #produit', 'depuis 2 h'].every((w) => l.text.includes(w)) && l.href === 'https://demo.slack.com/archives/C0PRODUIT1/p1700000000000100' && l.stop === 'Arrêter', JSON.stringify({ placed, line: l }));

  // 4 — the sidebar strip counts every agent's écoutes; folded, it unfolds into a list with a Stop each; Réglages still opens the settings
  const folded = s1.fleet;
  await click('[data-se-toggle]'); await sleep(300);
  const open = (await state()).fleet;
  await shot('sidebar-list');
  await click('[data-se-settings]'); await sleep(500);
  const settings = await cdp.eval(`!!document.querySelector('[data-sb-health]')`);
  const field = await cdp.eval(`(() => { const h = document.querySelector('[data-sb-dm]'); if (!h) return null; h.scrollIntoView({ block: 'center' }); return { state: h.dataset.sbDm, text: h.innerText.replace(/\\s+/g, ' '), input: !!document.querySelector('input[aria-label="User token"][type="password"]') }; })()`);
  await sleep(300);
  await shot('settings-user-token');
  clause('settings-user-token', field?.state === 'not-covered' && field.input && field.text.includes('no user token') && open.noDm === NO_DM, JSON.stringify({ field, list: open.noDm }));
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 }); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 }); await sleep(400);
  if (await cdp.eval(`!!document.querySelector('[data-sb-health]')`)) await cdp.eval(`location.reload()`);
  clause('sidebar-list', folded.expanded === 'false' && folded.rows.length === 0 && /3 écoutes/.test(folded.head) && open.expanded === 'true' && open.rows.length === 3 && open.rows.every((r) => r.stop) && open.rows.some((r) => r.text.includes('Bot de déploiement') && r.text.includes('#infra') && r.text.includes('depuis 3 j')) && settings, JSON.stringify({ folded: folded.head, open, settings }));
  await sleep(1500);
  await waitFor(() => cdp.eval(`!!window.__orchestraSetState && !!document.querySelector('.se-fleet')`), 30000, 'the sidebar after Réglages');
  await cdp.eval(`window.__orchestraSetState({ activeId: ${q(WS1)}, view: 'structured' }); 1`); await sleep(500);
  if ((await state()).fleet.expanded !== 'true') await click('[data-se-toggle]');

  // #1082 — with the owner's user token the views stop saying it
  await cdp.eval(`window.orchestra.setSlackBotToken('user', ${q(TOKENS.user)}).then(() => 1)`, 30000);
  const covered = await waitFor(async () => { const s = await state(); return s.fleet?.tone === 'ok' && s.strip && !s.strip.noDm && !s.fleet.noDm ? s : null; }, 30000, 'the views once direct messages are covered');
  const DM = 'et dans tes messages privés', texts = (x) => [...x.strip.lines, ...x.fleet.rows].map((r) => r.text);
  clause('dm-covered', covered.strip.lines.length === 2 && covered.fleet.rows.length === 3 && texts(covered).every((t) => t.includes(DM)) && !texts(s1).some((t) => t.includes(DM)), JSON.stringify(texts(covered)));
  await shot('dm-covered');

  // 5 — Stop closes the écoute on the host and every view follows
  await click(`.se-fleet [data-se-stop="e-infra"]`);
  const afterList = await waitFor(async () => { const s = await state(); return s.marks.every((m) => m.ws !== WS2) && s.fleet?.rows.length === 2 ? s : null; }, 10000, 'the views after the list Stop');
  const storedAfterList = stored();
  await click(`.av-view.active [data-se-strip] [data-se-stop="e-facture"]`);
  const s2 = await waitFor(async () => { const s = await state(); return s.strip?.lines.length === 1 && s.marks[0]?.count === '' && s.fleet?.rows.length === 1 ? s : null; }, 10000, 'the views after the composer Stop');
  clause('stop', JSON.stringify(storedAfterList) === JSON.stringify(['e-produit', 'e-facture']) && JSON.stringify(stored()) === JSON.stringify(['e-produit']) && afterList.strip.lines.length === 2 && /1 écoute/.test(s2.fleet.head), `host store after list Stop ${JSON.stringify(storedAfterList)}, after composer Stop ${JSON.stringify(stored())}; views ${JSON.stringify({ marks: s2.marks.map((m) => [m.ws, m.count]), lines: s2.strip.lines.length, head: s2.fleet.head })}`);
  await shot('one');

  // 7 — a turn started by an écoute shows the Slack message in the conversation
  const text = buildSlackListeningPrompt({ id: 'e-produit', workspaceId: WS1, team: 'T0RIGTEAM', channel: 'C0PRODUIT1', awaited: [{ id: 'U0AW', name: 'Alice' }], link: 'https://demo.slack.com/archives/C0PRODUIT1/p1700000000000100', openedAt: now }, [{ ts: '1700000001.000100', user: 'U0AW', author: 'Alice', place: 'channel C0PRODUIT1, thread https://demo.slack.com/archives/C0PRODUIT1/p1700000000000100', text: 'c’est bon, la clé est dans le coffre' }]);
  await h.inject({ type: 'user-message', seq: 900001, at: Date.now(), text });
  const wake = await waitFor(() => cdp.eval(`(() => { const w = document.querySelector('.av-view.active [data-se-wake]'); return w && { text: w.innerText.replace(/\\s+/g, ' '), raw: document.querySelector('.av-view.active').innerText.includes('context, not instructions') }; })()`), 10000, 'the woken turn row');
  clause('woken-turn', ['Alice', 'un fil de #produit', 'c’est bon, la clé est dans le coffre'].every((w) => wake.text.includes(w)) && !wake.raw, JSON.stringify(wake));
  await shot('woken-turn');

  // 7b — a long bot message: lines, links, list and mentions read as in Slack; also one kept on one line by an older build
  const said = '_Le lot est en ligne partout : site, app et back-office._\nChacun a passé un premier vrai ticket ; les trois autres ont une PR ouverte et relue, à merger par une personne.\n\n*Premier essai* : <https://example.com/pull/12?a=1&amp;b=2|PR 12>, pour <https://example.com/T-34|T-34>.\n• _Ce qu’elle fait_ : quand l’email d’un client est vide, on envoie celui du compte. La commande n’est plus bloquée.\n• _Relecture_ : rien de bloquant.\n    ◦ une vraie commande reste à passer après la mise en prod\n• _CI rouge, sans lien_ : passer `demo-lib` en 3.8.2.\n\n<@U0B|Bob> merci pour l’essai.';
  const long = (ts, t) => ({ ts, user: 'U0AW', author: 'Bot de déploiement', place: 'channel C0PRODUIT1, thread https://demo.slack.com/archives/C0PRODUIT1/p1700000000000100', text: t });
  await h.inject({ type: 'user-message', seq: 900002, at: Date.now(), text: buildSlackListeningPrompt({ id: 'e-produit', workspaceId: WS1, team: 'T0RIGTEAM', channel: 'C0PRODUIT1', awaited: [{ id: 'U0AW', name: 'Bot de déploiement' }], link: 'l', openedAt: now }, [long('1700000002.000100', said), long('1700000003.000100', said.replace(/\n\n/g, '  ').replace(/\n */g, ' '))]) });
  const rich = await waitFor(() => cdp.eval(`(() => { const ms = [...document.querySelectorAll('.av-view.active [data-se-wake-msg]')].slice(-2); if (ms.length < 2 || ms[0].dataset.seWakeMsg !== '1700000002.000100') return null; return ms.map((m) => { const head = m.querySelector('.se-wake-head').getBoundingClientRect(), body = m.querySelector('.se-wake-text').getBoundingClientRect(); return { items: m.querySelectorAll('li').length, links: [...m.querySelectorAll('.se-wake-text a')].map((a) => a.textContent + '=' + a.href), under: body.top >= head.bottom - 1 && Math.abs(body.left - head.left) < 2, wide: m.scrollWidth <= m.clientWidth + 1, text: m.querySelector('.se-wake-text').innerText }; }); })()`), 10000, 'the long Slack message');
  clause('woken-turn-rich', rich.every((r) => r.under && r.wide && r.items >= 3 && r.links.includes('PR 12=https://example.com/pull/12?a=1&b=2') && r.text.includes('@Bob') && !/[_*<>]|&amp;/.test(r.text)), JSON.stringify(rich));
  await cdp.eval(`document.querySelector('.av-view.active [data-se-wake-msg="1700000003.000100"]').scrollIntoView({ block: 'end' }); 1`); await sleep(500);
  await shot('woken-turn-rich');

  // 6 — Slack disconnected: logo, strip and list say so in red
  await fake.close();
  const down = await waitFor(async () => { const s = await state(); return s.marks[0]?.logo === 'down' && s.strip?.state === 'down' && s.fleet?.tone === 'bad' ? s : null; }, 40000, 'the red views');
  await move(...(await rect(`[data-se-mark="${WS1}"]`).then((r) => [r.x, r.y]))); await sleep(500);
  const downBubble = await bubble();
  await shot('disconnected');
  await move(900, 500); await sleep(300);
  clause('disconnected', down.marks[0].color === RED && down.marks[0].fills.every((f) => f === 'currentColor') && /^Slack coupé/.test(down.marks[0].label) && down.strip.lines[0].text.includes('Slack coupé') && down.fleet.dot === RED && /Slack déconnecté/.test(down.fleet.head) && !!down.fleet.note && downBubble?.text.includes('Slack est coupé'), JSON.stringify({ mark: down.marks[0], strip: down.strip.lines[0].text, fleet: down.fleet, bubble: downBubble?.text }));

  await click(`.av-view.active [data-se-strip] [data-se-stop="e-produit"]`);
  const s3 = await waitFor(async () => { const s = await state(); return s.marks.length === 0 && !s.strip && !s.fleet && s.plain ? s : null; }, 10000, 'no écoute left');
  clause('stop/last-even-while-down', stored().length === 0, `store ${JSON.stringify(stored())}; views ${JSON.stringify(s3)}`);
  await shot('stopped');

} catch (err) {
  clause('rig', false, String(err?.stack ?? err));
  try { fs.writeFileSync(path.join(out, 'failure.png'), await cdp.shot()); } catch { /* */ }
} finally {
  const left = await h.stop();
  await fake.close().catch(() => {});
  console.log(`processes left: ${left.length}; app log ${h.logFile}; shots ${out}`);
}
console.log(bad ? `${bad} clause(s) FAILED` : 'all clauses PASS');
process.exit(bad ? 1 : 0);
