// orchestra-slack-bot — the Slack process (#813, ADR 0015, ADR 0006 shape). Spawned and supervised by main
// (src/main/slack-host.ts) with an allowlisted env; dies with it (main holds our stdin pipe). It owns EVERY Slack connection and
// Web API call; main opens no socket for Slack. fd 3 = the private channel to main — the only way in or out. The two tokens
// arrive over it once (`/slack/hello`), never through an environment variable or a file, and are never written anywhere.

import fs from 'node:fs';
import net from 'node:net';
import { createRpcClient } from '../shared/acces-mobile-rpc.ts';
import { createSlackApi } from './api.ts';
import { createBot } from './bot.ts';
import { startSocketMode } from './socket.ts';

const log = (line: string): void => void process.stderr.write(`slack-bot: ${line}\n`);

function fail(msg: string): never {
  log(msg);
  process.exit(2);
}

let channel: net.Socket;
try {
  if (!fs.fstatSync(3).isSocket()) fail('fd 3 is not the main channel');
  channel = new net.Socket({ fd: 3, readable: true, writable: true });
} catch {
  fail('no main channel on fd 3');
}
channel.on('error', () => {});
// Main gone ⇒ exit: main restarts us with backoff; a process that outlived its channel could never answer anyone.
const rpc = createRpcClient(channel, 8000, () => fail('main channel lost'));

async function main(): Promise<void> {
  const hello = (await rpc.call('/slack/hello', {})) as { ok?: boolean; error?: string; botToken?: string; appToken?: string; apiBase?: string };
  if (!hello?.ok || !hello.botToken || !hello.appToken) fail(`not started: ${hello?.error ?? 'refused'}`);
  const api = createSlackApi({ botToken: hello.botToken, appToken: hello.appToken, base: hello.apiBase });
  const bot = createBot({ rpc, api, log });
  const report = (h: { state: 'connected' } | { state: 'disconnected'; reason: string }): void => {
    rpc.call('/slack/health', h).catch(() => {});
  };
  // main → us: replies to post, over a stream (replayed after a restart until we confirm them).
  rpc.stream(
    '/slack/events',
    (m) => void bot.onMain(m).catch((e) => log(`main message failed: ${(e as Error).message}`)),
    () => fail('main event stream ended'),
  );
  startSocketMode({
    api,
    log,
    onHealth: report,
    onEvent: (payload) => void bot.onEvent(payload).catch((e) => log(`event failed: ${(e as Error).message}`)),
  });
  process.stdout.write('ready\n');
}

process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
process.stdin.resume();
process.on('SIGTERM', () => process.exit(0));
main().catch((e) => fail(`start failed: ${(e as Error).message}`));
