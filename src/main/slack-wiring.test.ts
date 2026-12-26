// Bot slack (#813): the wiring pins — what must stay true about WHERE the feature lives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string): string => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const code = (rel: string): string => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/.*$/gm, '');

test('the Slack operations exist ONLY on the private fd-3 channel: no route on the hooks socket, no network code in main', () => {
  assert.doesNotMatch(code('src/main/hooks-server.ts'), /\/slack\//);
  for (const f of ['src/main/slack-host.ts', 'src/main/slack-routes.ts', 'src/main/slack-linked-thread.ts']) {
    assert.doesNotMatch(code(f), /require\(['"]ws['"]\)|from ['"](ws|node:https?|node:net|node:tls|https?)['"]|\bfetch\(|WebSocket|slack\.com/, `${f} must open no socket for Slack`);
  }
  assert.match(code('src/main/slack-host.ts'), /serveRpc\(channel, getRoutes\(\)\.handlers/);
  assert.match(code('src/main/slack-host.ts'), /stdio: \['pipe', 'pipe', 'pipe', 'pipe'\]/);
});

test('the Slack process gets an allowlisted env (no token, no API key) and nothing but the private channel', () => {
  const host = code('src/main/slack-host.ts');
  assert.match(host, /const env: NodeJS\.ProcessEnv = \{ ELECTRON_RUN_AS_NODE: '1', PATH: [^}]*\};/);
  assert.doesNotMatch(host, /\.\.\.process\.env/);
  assert.doesNotMatch(host, /env\.[A-Z_]*TOKEN/);
  const proc = ['index.ts', 'bot.ts', 'socket.ts', 'api.ts'].map((f) => code(`src/slack-bot/${f}`)).join('\n');
  assert.doesNotMatch(proc, /process\.env/, 'the process reads no environment variable: the tokens come over fd 3');
});

test('feature off by default; the tokens are in the keyring file, never store.json or the settings view', () => {
  const store = code('src/main/store.ts');
  assert.match(store, /getSlackBotSettings\(\): SlackBotSettings \{\s*return normalizeSlackBotSettings\(this\.data\.slackBot\);/);
  assert.match(code('src/main/secrets.ts'), /slackTokens\?: Partial<Record<'bot' \| 'app' \| 'user', StoredSecret>>/);
  assert.doesNotMatch(code('src/shared/slack-bot.ts'), /botToken|appToken|userToken:/);
});

test('boot + quit + build wiring', () => {
  const index = (code('src/main/index.ts') + '\n' + code('src/main/host-services.ts'));
  assert.match(index, /startHostSidecars\(/); // #844: the composer starts + stops Slack with the other sidecars
  assert.match(index, /stopHostSidecars\(\);/);
  assert.match(read('src/main/host-sidecars.ts'), /startSlackBotHost\(\);[\s\S]*stopSlackBotHost\(\);/);
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
  assert.match(pkg.scripts['build:bundles'], /pnpm run build:slack-bot/);
  assert.match(pkg.scripts['build:slack-bot'], /vite\.slack-bot\.config\.ts/);
});

test('#1079: the écoute views hear every Slack health change, and read down / channel names from the host', () => {
  const host = code('src/main/slack-host.ts');
  assert.match(host, /down: \(\) => slackBotView\(\)\.health\.state !== 'connected'/);
  assert.match(host, /askSlackProcess\('channel-name', \{ channel \}\)/);
  assert.match(host, /push: \(snapshot\) => platform\.broadcast\('slack:ecoutes', snapshot\)/);
  assert.match(host, /noteClientsChanged\(\);[^\n]*\n\s*healthChanged\(\);/, 'on every /slack/health');
  assert.match(host, /child = null;\n\s*healthChanged\(\);/, 'on a process exit');
  assert.match(host, /c\.kill\('SIGTERM'\);\n\s*\}\n\s*healthChanged\(\);/, 'on a stop');
  assert.match(host, /slackListeningViews\(\);[^\n]*\n\}/, 'armed with the écoute wiring at boot');
});

test('a turn end posts only for a fil lié workspace, deduped per event', () => {
  const routes = code('src/main/slack-routes.ts');
  // #1080: or a demande still owed (its DM link dropped on upgrade); #1081: or a question thread. A spawned agent has none.
  assert.match(routes, /const link = findLinkedThreadByWorkspace\(workspaceId\);\s*const linkKey = link\?\.key \?\? questionKeysOfWorkspace\(workspaceId\)\[0\];[^;]*const owed = pending\.get\(workspaceId\) \?\? \[\];\s*if \(!linkKey && !owed\.length\) return;/);
  assert.match(routes, /lastTurn\.get\(workspaceId\) === stamp\) return;/);
});
