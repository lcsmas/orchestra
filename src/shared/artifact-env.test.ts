// #700 — the host turns Claude Code's Artifact tool on (CLAUDE_CODE_ARTIFACT=1) in every session's launch env; off per account; an explicit value wins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ARTIFACT_ENV, applyArtifactEnv, artifactChecked, artifactFromChecked, sanitizeAccountArtifact } from './accounts.ts';

test('default: no account / an account without the setting ⇒ the launch env carries CLAUDE_CODE_ARTIFACT=1', () => {
  const none: Record<string, string> = {};
  applyArtifactEnv(none, undefined);
  assert.equal(none[ARTIFACT_ENV], '1');
  const acct: Record<string, string> = {};
  applyArtifactEnv(acct, {});
  assert.equal(acct[ARTIFACT_ENV], '1');
  assert.equal(ARTIFACT_ENV, 'CLAUDE_CODE_ARTIFACT');
});

test('an account with the setting off ⇒ the host sets nothing', () => {
  const env: Record<string, string> = {};
  applyArtifactEnv(env, { artifact: false });
  assert.ok(!(ARTIFACT_ENV in env));
});

test('an explicit value already in the env is kept — an explicit 0 is not overridden; a blank one counts as unset', () => {
  const zero: Record<string, string> = { [ARTIFACT_ENV]: '0' };
  applyArtifactEnv(zero, undefined);
  assert.equal(zero[ARTIFACT_ENV], '0');
  const blank: Record<string, string> = { [ARTIFACT_ENV]: '  ' };
  applyArtifactEnv(blank, undefined);
  assert.equal(blank[ARTIFACT_ENV], '1');
});

test('the stored setting: only a literal false survives (absent / garbage reads as ON)', () => {
  assert.equal(sanitizeAccountArtifact(false), false);
  for (const v of [undefined, true, 0, 'false', null, {}]) assert.equal(sanitizeAccountArtifact(v), undefined);
});

test('the Accounts dialog checkbox: checked by default, unchecked when artifact=false, and an unchecked box saves artifact=false (a checked one saves nothing)', () => {
  assert.equal(artifactChecked({}), true);
  assert.equal(artifactChecked({ artifact: false }), false);
  assert.deepEqual(artifactFromChecked(true), {});
  assert.deepEqual(artifactFromChecked(false), { artifact: false });
});
