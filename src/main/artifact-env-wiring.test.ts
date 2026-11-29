// #700 — WIRING of the Artifact env (agent-sdk.ts imports Electron seams, so it is pinned structurally; the rule itself is tested in shared/artifact-env.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const codeOf = (rel: string): string => fs.readFileSync(path.join(process.cwd(), rel), 'utf8').split('\n').filter((l) => { const t = l.trim(); return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*'); }).join('\n');

test('buildSdkEnv — the ONE launch env of every SDK session — applies the Artifact env after the account env, and nothing else sets it', () => {
  const a = codeOf('src/main/agent-sdk.ts');
  const acct = a.indexOf('Object.assign(env, acct.set);');
  const apply = a.indexOf('applyArtifactEnv(env, workspaceAccount(ws));');
  assert.ok(acct > 0 && apply > acct, 'after the account env, so an explicit account value wins');
  assert.equal((a.match(/applyArtifactEnv\(/g) ?? []).length, 1);
  assert.ok(a.indexOf('const { env: sdkEnv } = await buildSdkEnv(ws, { sessionKey });') > 0, 'the session start uses it');
  assert.ok(!/CLAUDE_CODE_ARTIFACT/.test(a), 'no second literal setter');
});

test('the store persists the per-account setting and the Accounts dialog edits it', () => {
  assert.ok(/artifact === false \? \{ artifact \}/.test(codeOf('src/main/store.ts')));
  const ui = codeOf('src/renderer/components/AccountsSettings.tsx');
  assert.ok(/artifact: artifactChecked\(a\),/.test(ui) && /\.\.\.artifactFromChecked\(r\.artifact\),/.test(ui), 'row <-> stored account through the pure helpers');
  assert.ok(/checked=\{r\.artifact\} onChange=\{\(e\) => update\(r\.id, \{ artifact: e\.target\.checked \}\)\}/.test(ui), 'the checkbox shows and edits the row');
  assert.ok(/artifact: true,\n/.test(ui), 'a NEW account row starts checked');
});
