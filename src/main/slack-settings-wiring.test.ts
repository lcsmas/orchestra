import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('Settings › Bot Slack: channel, handler, preload, type and the sidebar button are wired to ONE channel name', () => {
  assert.match(read('src/main/api-handlers.ts'), /slackStatus: 'settings:slackStatus'/);
  assert.match(read('src/main/api-handlers.ts'), /slackStatus: async \(\) => slackStatus\(\)/);
  assert.match(read('src/preload/index.ts'), /slackStatus: \(\) => ipcRenderer\.invoke\('settings:slackStatus'\)/);
  assert.match(read('src/shared/ipc.ts'), /slackStatus: \(\) => Promise<SlackStatus>/);
  const sidebar = read('src/renderer/components/Sidebar.tsx');
  assert.match(sidebar, /<SlackSettings onClose=/);
  assert.match(sidebar, /data-slack-open/);
});

test('the Settings panel shows the state, the reason and the last demande, and no token field', () => {
  const tsx = read('src/renderer/components/SlackSettings.tsx');
  for (const marker of ['data-slack-state', 'data-slack-reason', 'data-slack-last-demande']) assert.ok(tsx.includes(marker), marker);
  assert.ok(!/type="password"|xoxb|xapp-/.test(tsx), 'the panel never holds a token');
});
