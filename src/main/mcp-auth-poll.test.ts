import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pollMcpAuth } from './mcp-auth-poll.ts';

// Fake clock advanced only when a sleep is actually awaited (on a macrotask):
// a loop that stops waiting never lets time pass and trips the poll cap.
function rig(opts: {
  authPromise: Promise<unknown>;
  live?: () => boolean;
  reading?: () => string | null;
  onSleep?: () => void;
}) {
  let t = 0;
  let polls = 0;
  let sleeps = 0;
  const run = pollMcpAuth<string>({
    first: null,
    poll: async () => {
      polls++;
      if (polls > 10_000) throw new Error('hot loop');
      return opts.reading ? opts.reading() : null;
    },
    stillPending: (r) => r === 'needs-auth',
    authPromise: opts.authPromise,
    authFailed: () => false,
    isLive: opts.live ?? (() => true),
    deadline: 180_000,
    intervalMs: 2_000,
    now: () => t,
    sleep: (ms) =>
      new Promise<void>((r) =>
        setImmediate(() => {
          sleeps++;
          t += ms;
          opts.onSleep?.();
          r();
        }),
      ),
  });
  return { run, stats: () => ({ polls, sleeps }) };
}

test('settled auth promise does not turn the poll into a hot loop', async () => {
  const { run, stats } = rig({ authPromise: Promise.resolve('url') });
  await run;
  // 180 s / 2 s = 90 iterations, each paced by one sleep.
  assert.equal(stats().polls, 90);
  assert.equal(stats().sleeps, 90);
});

test('stops polling once the session is no longer live', async () => {
  let live = true;
  const { run, stats } = rig({
    authPromise: Promise.resolve(),
    live: () => live,
    reading: () => {
      live = false; // session torn down after the first poll
      return 'needs-auth';
    },
  });
  assert.equal(await run, 'needs-auth');
  assert.equal(stats().polls, 1);
});

test('returns as soon as the server leaves needs-auth', async () => {
  let n = 0;
  const { run, stats } = rig({
    authPromise: new Promise(() => {}),
    reading: () => (++n < 3 ? 'needs-auth' : 'connected'),
  });
  assert.equal(await run, 'connected');
  assert.equal(stats().polls, 3);
});

test('session torn down during the wait: no further status call', async () => {
  let live = true;
  const { run, stats } = rig({
    authPromise: new Promise(() => {}),
    live: () => live,
    onSleep: () => (live = false),
  });
  assert.equal(await run, null);
  assert.equal(stats().polls, 0);
});
