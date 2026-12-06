import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldSyncUrlBar } from './browser-url-bar.ts';

test('#780 the URL bar follows main unless the user has typed into it', () => {
  // the lost-first-navigation trace: submitted (dirty cleared), blurred, refocused, THEN main pushes the url → the bar must take it
  assert.equal(shouldSyncUrlBar({ force: false, focused: true, dirty: false }), true);
  // the user is typing: a navigation event must not clobber the draft (the rule the focus check existed for)
  assert.equal(shouldSyncUrlBar({ force: false, focused: true, dirty: true }), false);
  // not focused: always follows; force (a tab switch) always follows
  assert.equal(shouldSyncUrlBar({ force: false, focused: false, dirty: true }), true);
  assert.equal(shouldSyncUrlBar({ force: true, focused: true, dirty: true }), true);
});
