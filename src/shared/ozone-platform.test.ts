import test from 'node:test';
import assert from 'node:assert/strict';
import { ozoneRestartTarget, selfCliPrefix, userArgStart, withOzone } from './ozone-platform.ts';

const app = (effective: string, env: Record<string, string>, args: string[] = []) => ozoneRestartTarget({ role: 'app', effective, env, args });

test('the window restarts on Wayland only when Chromium chose something else', () => {
  assert.equal(app('x11', { WAYLAND_DISPLAY: 'w' }), 'wayland'); // a compositor started from a tty: no XDG_SESSION_TYPE
  assert.equal(app('wayland', { WAYLAND_DISPLAY: 'w' }), null);
  assert.equal(app('x11', { DISPLAY: ':0' }), null);
  assert.equal(app('wayland', {}), 'x11');
});

test('ORCHESTRA_OZONE outranks the command line; otherwise a named platform is kept', () => {
  assert.equal(app('x11', { WAYLAND_DISPLAY: 'w' }, ['--ozone-platform=x11']), null);
  assert.equal(app('x11', { WAYLAND_DISPLAY: 'w', ORCHESTRA_OZONE: 'wayland' }, ['--ozone-platform=x11']), 'wayland');
  assert.equal(app('wayland', { WAYLAND_DISPLAY: 'w', ORCHESTRA_OZONE: 'x11' }), 'x11');
});

test('the daemon wants headless whatever the display; the CLI only when there is none', () => {
  assert.equal(ozoneRestartTarget({ role: 'hostd', effective: 'x11', env: { DISPLAY: ':0' }, args: ['--ozone-platform=x11'] }), 'headless');
  assert.equal(ozoneRestartTarget({ role: 'hostd', effective: 'headless', env: {}, args: [] }), null);
  assert.equal(ozoneRestartTarget({ role: 'cli', effective: 'x11', env: {}, args: [] }), 'headless');
  assert.equal(ozoneRestartTarget({ role: 'cli', effective: 'x11', env: { DISPLAY: ':0' }, args: [] }), null);
  assert.equal(ozoneRestartTarget({ role: 'cli', effective: 'headless', env: {}, args: [] }), null);
});

test('the app\'s own arguments start past dev\'s `.` and the platform flag', () => {
  assert.equal(userArgStart(['cli', 'x']), 0);
  assert.equal(userArgStart(['--ozone-platform=headless', 'cli']), 1);
  assert.equal(userArgStart(['.', 'cli']), 1);
  assert.deepEqual(selfCliPrefix(['/e', '--ozone-platform=headless', 'cli', 'fanout']), ['--ozone-platform=headless', 'cli']);
  assert.deepEqual(selfCliPrefix(['/e', 'cli', 'fanout']), ['cli']);
  assert.deepEqual(selfCliPrefix(['/node', '/x/cli.js', 'fanout']), ['/x/cli.js']);
});

test('the platform flag replaces any other and goes first, before a `--`', () => {
  assert.deepEqual(withOzone(['--ozone-platform=x11', 'cli', '--', 'a'], 'headless'), ['--ozone-platform=headless', 'cli', '--', 'a']);
});

test('the order AppRun gives where user namespaces are refused: its --no-sandbox comes before our arguments', () => {
  const args = ['--no-sandbox', '--ozone-platform=headless', 'cli', 'repo', 'list'];
  assert.equal(userArgStart(args), 2, 'the CLI is recognised, not started as a window');
  assert.equal(userArgStart(['--no-sandbox', 'cli']), 1);
  // the flag survives a CLI process running itself again, and a restart on another platform
  assert.deepEqual(selfCliPrefix(['/app/orchestra', ...args]), ['--no-sandbox', '--ozone-platform=headless', 'cli']);
  assert.deepEqual(withOzone(['--no-sandbox', 'cli'], 'headless'), ['--ozone-platform=headless', '--no-sandbox', 'cli']);
});
