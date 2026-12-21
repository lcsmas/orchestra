// PROTOTYPE — throwaway driver: boots the BUILT app in the contained rig and captures each composer-bar variant.
// Run: E2E_RIG_BASE=$HOME/.cache/proto-composer-bar scripts/e2e-contained-rig.sh node src/renderer/components/agent/__prototype__/drive.mjs "$PWD" --live-home "$HOME" --out <dir>
import fs from 'node:fs';
import path from 'node:path';
import { contain, launch, events, md5, sleep } from '../../../../../scripts/lib/bloc-rig.mjs';

const argv = process.argv.slice(2);
const appDir = argv[0];
const ctx = contain(argv);
const out = ctx.flag('--out', path.join(ctx.RIG_DIR, 'shots'));
fs.mkdirSync(out, { recursive: true });
const h = await launch(ctx, { appDir, armDir: path.join(ctx.RIG_DIR, 'arm'), tag: 'proto', w: 1400, h: 900 });
const { cdp } = h;
let code = 0;
try {
  const target = (await (await fetch(`http://127.0.0.1:${h.port}/json`)).json()).find((t) => t.url.includes('dist/index.html'));
  console.log(`target url: ${target.url}`);
  console.log(`running version: ${await cdp.eval(`window.orchestra?.appVersion ? window.orchestra.appVersion() : 'n/a'`).catch(() => 'n/a')} · built: ${JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version}`);
  console.log(`pin: ws.accountId=${h.world.ws.accountId} account.id=${h.world.account.id} configDir=${h.world.account.configDir}`);
  const ev = events();
  await h.inject(ev.user('la barre du bas prend trop de place'));
  await h.inject(ev.text('Voici une réponse de démonstration pour donner du contexte au composer.'));
  await h.inject({ type: 'turn-end', sessionId: 'proto-1', costUsd: 0.42, numTurns: 3, durationMs: 380000, contextUsedTokens: 68000, contextWindow: 200000, usage: { inputTokens: 12000, outputTokens: 4200, cacheCreationInputTokens: 900, cacheReadInputTokens: 51000 } });
  await sleep(800);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
  const hashes = new Map();
  const shot = async (name) => { const b = await cdp.shot(); const f = path.join(out, `${name}.png`); fs.writeFileSync(f, b); const m = md5(b); console.log(`  shot ${f} md5=${m}${hashes.has(m) ? ` DUPLICATE of ${hashes.get(m)}` : ''}`); if (hashes.has(m)) code = 1; hashes.set(m, name); };
  const state = () => cdp.eval(`(() => { const q = (s) => document.querySelector(s); const r = (s) => { const e = q(s); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; };
    const vis = (s) => { const e = q(s); return !!e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0; };
    return { proto: q('.av-composer')?.dataset.proto, composerH: r('.av-composer')?.h, strip: vis('.av-strip'), voiceEdit: vis('.av-composer-voice-edit'), rc: vis('.av-rc'), account: vis('.av-deck-account'), more: vis('.pt-more-btn'),
      gauge: q('.pt-ring-label, .pt-edge-label, .pt-meter-label, .av-strip .av-turn-stat-value')?.textContent ?? null, send: r('.av-composer-send'), stack: r('.av-composer-stack'), bar: r('.av-composer-bar'), switcher: q('.pt-switcher-label')?.textContent ?? null, vw: innerWidth, vh: innerHeight }; })()`);
  const setVariant = async (v, demo) => { await cdp.eval(`localStorage.setItem('orchestra.proto.composerBar', ${JSON.stringify(v)}); ${demo ? `localStorage.setItem('orchestra.proto.composerBar.demoPct','${demo}')` : `localStorage.removeItem('orchestra.proto.composerBar.demoPct')`}; window.dispatchEvent(new Event('orchestra-proto-composer-bar')); 1`); await sleep(600); };
  let prev = JSON.stringify(await state());
  console.log(`pre (no key): ${prev}`);
  for (const v of ['A', 'B', 'C', 'D']) {
    await setVariant(v);
    const s = await state(); const cur = JSON.stringify(s);
    console.log(`${v}: ${cur}${cur === prev ? '  UNCHANGED' : ''}`);
    prev = cur;
    await shot(`variant-${v}`);
  }
  // ⋯ popover in B, through a trusted click; must sit inside the viewport.
  await setVariant('B', 82);
  const btn = await cdp.eval(`(() => { const b = document.querySelector('.pt-more-btn').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1 });
  await sleep(500);
  const pop = await cdp.eval(`(() => { const e = document.querySelector('.pt-more-pop'); const b = e.getBoundingClientRect(); return { display: getComputedStyle(e).display, left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), vw: innerWidth, vh: innerHeight, text: e.innerText.replace(/\\s+/g, ' ') }; })()`);
  const inside = pop.display !== 'none' && pop.left >= 0 && pop.right <= pop.vw && pop.top >= 0 && pop.bottom <= pop.vh;
  console.log(`B overflow popover: ${JSON.stringify(pop)} inside-viewport=${inside}`);
  if (!inside) code = 1;
  await shot('variant-B-overflow-open-ctx82');
  await setVariant('D', 96);
  console.log(`D demo 96: ${JSON.stringify(await state())}`);
  await shot('variant-D-ctx96');
} catch (e) { console.log(`DRIVE ERROR: ${e.stack}`); code = 1; }
const left = await h.stop();
console.log(`stopped; processes left under the scratch home: ${left.length}`);
console.log(code === 0 ? 'DRIVE DONE' : 'DRIVE FAILED');
process.exit(code);
