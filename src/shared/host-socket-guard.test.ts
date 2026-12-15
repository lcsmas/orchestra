// #934 — a CLI process pointed at a scratch ORCHESTRA_HOME must never reach the LIVE host's socket through an inherited ORCHESTRA_SOCK
// (the 5 `archiveWorkspace abc` calls of 2026-12-15 came from exactly that). Pure rule: shared/host-socket-guard.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { foreignHostSocketRefusal } from './host-socket-guard.ts';
import { hostSocketName } from './host-socket-name.ts';

const LIVE_HOME = '/home/u/.orchestra';
const liveSock = `/run/user/1000/${hostSocketName(LIVE_HOME)}`;

test('a socket named for ANOTHER home than ORCHESTRA_HOME is refused, naming both', () => {
  const why = foreignHostSocketRefusal({ ORCHESTRA_HOME: '/var/tmp/scratch-1', ORCHESTRA_SOCK: liveSock });
  assert.ok(why, 'refused');
  assert.match(why, /ORCHESTRA_SOCK/);
  assert.match(why, /ORCHESTRA_HOME/);
  assert.ok(why.includes(liveSock) && why.includes('/var/tmp/scratch-1'));
});

test('the socket of THIS home is not refused (a rig that started its own host, a dev app)', () => {
  const home = '/var/tmp/scratch-2';
  assert.equal(foreignHostSocketRefusal({ ORCHESTRA_HOME: home, ORCHESTRA_SOCK: `/run/user/1000/${hostSocketName(home)}` }), null);
});

test('no ORCHESTRA_HOME = the default (live) home: nothing to compare, never refused; no ORCHESTRA_SOCK likewise', () => {
  assert.equal(foreignHostSocketRefusal({ ORCHESTRA_SOCK: liveSock }), null);
  assert.equal(foreignHostSocketRefusal({ ORCHESTRA_HOME: '/var/tmp/scratch-3' }), null);
  assert.equal(foreignHostSocketRefusal({ ORCHESTRA_HOME: '  ', ORCHESTRA_SOCK: liveSock }), null);
});

test('a socket path that is not the host\'s `orchestra-<12 hex>.sock` form (a rig\'s own fake host) is not judged', () => {
  assert.equal(foreignHostSocketRefusal({ ORCHESTRA_HOME: '/var/tmp/scratch-4', ORCHESTRA_SOCK: '/var/tmp/scratch-4/fake.sock' }), null);
  assert.equal(foreignHostSocketRefusal({ ORCHESTRA_HOME: '/var/tmp/scratch-4', ORCHESTRA_SOCK: '/run/user/1000/orchestra-short.sock' }), null);
});

test('the Windows named pipe form is judged the same way', () => {
  const pipe = hostSocketName(LIVE_HOME, 'win32');
  assert.match(pipe, /^orchestra-[0-9a-f]{12}$/);
  assert.ok(foreignHostSocketRefusal({ ORCHESTRA_HOME: '/x', ORCHESTRA_SOCK: `\\\\.\\pipe\\${pipe}` }));
  assert.equal(foreignHostSocketRefusal({ ORCHESTRA_HOME: LIVE_HOME, ORCHESTRA_SOCK: `\\\\.\\pipe\\${pipe}` }), null);
});
