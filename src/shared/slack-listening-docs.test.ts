// #1079 — the codebase map names the écoute views, and the fixtures of this ticket use made-up people only (public repo).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');

test('the codebase map names every module of the écoute views, and each exists', () => {
  const doc = read('docs/codebase-map/slack-bot.md');
  for (const file of [
    'src/main/slack-listening-views.ts', 'src/shared/slack-listening-view.ts', 'src/renderer/components/SlackListenings.tsx', 'src/renderer/components/SlackBotStrip.tsx',
    'src/renderer/components/agent/SlackWakeRow.tsx', 'scripts/e2e-slack-ecoute.mjs', 'src/main/slack-listening-views.real-host.rig.ts',
  ]) {
    assert.ok(doc.includes(file.startsWith('scripts/e2e-slack-ecoute') ? 'scripts/e2e-slack-ecoute' : file), `the map names ${file}`);
    assert.ok(fs.existsSync(path.join(root, file)), `${file} exists`);
  }
});

test('the fixtures await only made-up people', () => {
  const madeUp = new Set(['Alice', 'Bob', 'Chloé', 'Bot de déploiement', 'olive', 'alice.martin', 'bob.durand', 'Olive', 'Alice Martin', 'Bob Durand']);
  for (const f of ['scripts/e2e-slack-ecoute.mjs', 'src/main/slack-listening-views.real-host.rig.ts', 'src/shared/slack-listening-view.test.ts']) {
    const text = read(f);
    const names = [...text.matchAll(/(?:name|author): '([^']+)'|(?:e\('[\w-]+', \w+, '\w+', |open\('ws-\d', )\[([^\]]*)\]/g)].flatMap((m) => (m[1] ? [m[1]] : (m[2].match(/'([^']+)'/g) ?? []).map((s) => s.slice(1, -1))));
    assert.ok(names.length > 0, `${f}: names found`);
    assert.deepEqual(names.filter((n) => !madeUp.has(n)), [], `${f}: only made-up names`);
  }
});
