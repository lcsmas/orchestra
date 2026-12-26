// hermetic-test.mjs gives the tests a throwaway ORCHESTRA_HOME: unset, a store falls back to the owner's real one (a test erased the live Slack écoutes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('a test that writes the default écoute file never touches the home of the person running it', () => {
  const root = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermetic-home-'));
  try {
    const real = path.join(dir, '.orchestra', 'slack', 'ecoutes.json');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, 'untouched');
    const fixture = path.join(dir, 'fixture.test.ts');
    fs.writeFileSync(fixture, `
import { writeFileSync } from 'node:fs';
import { openSlackListening } from ${JSON.stringify(path.join(root, 'src/main/slack-listening.ts'))};
openSlackListening({ workspaceId: 'w', team: 'T', channel: 'C', awaited: [{ id: 'U', name: 'u' }], link: 'l' });
writeFileSync(${JSON.stringify(path.join(dir, 'home'))}, String(process.env.ORCHESTRA_HOME));
`);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, ORCHESTRA_HOME: path.join(dir, '.orchestra'), ALL_TESTS: '1' };
    delete env.NODE_TEST_CONTEXT; // else the inner runner reports to this one
    delete env.CI_JUNIT_FILE;
    const r = spawnSync(process.execPath, [path.join(root, 'scripts/hermetic-test.mjs'), fixture], { cwd: root, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(real, 'utf8'), 'untouched');
    const home = fs.readFileSync(path.join(dir, 'home'), 'utf8');
    assert.ok(path.isAbsolute(home) && !home.startsWith(dir), home);
    assert.equal(fs.existsSync(home), false, 'the throwaway home is removed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
