// #934 — every unit test that spawns the BUILT CLI runs it against its own host: its child env names a scratch ORCHESTRA_HOME / ORCHESTRA_SOCK (or uses the helper), never the
// ambient one. Static gate (the runtime guard, shared/host-socket-guard.ts, catches the rest). The must-FAIL arm feeds the checker a test that spawns the CLI with the ambient env.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');

/** Files that name the CLI bundle without running it on the ambient env — each with its reason. */
const NOT_AMBIENT: Readonly<Record<string, string>> = {
  'src/cli/cli-grammar.test.ts': 'spawns scripts/e2e-cli-grammar.mjs, whose CLI child env is a whitelist with its own ORCHESTRA_HOME + ORCHESTRA_SOCK (e2e-cli-grammar.mjs `run`)',
  'src/shared/ci-rigs.test.ts': 'mentions dist-electron/cli.js inside a TAP fixture string; spawns nothing',
};

/** Names of the files (of `files`) that spawn the built CLI but never name ORCHESTRA_HOME / ORCHESTRA_SOCK. */
export function cliTestsOnAmbientHost(files: readonly { name: string; text: string }[]): string[] {
  const spawnsCli = (t: string) => /dist-electron\/cli\.js/.test(t) && /\b(spawnSync|spawn|execFileSync|execFile|execSync|exec)\s*\(/.test(t);
  return files.filter((f) => spawnsCli(f.text) && !/ORCHESTRA_HOME|ORCHESTRA_SOCK/.test(f.text)).map((f) => f.name);
}

function testFiles(dir: string, out: { name: string; text: string }[] = []): { name: string; text: string }[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) testFiles(p, out);
    else if (e.name.endsWith('.test.ts') && p !== import.meta.filename) out.push({ name: path.relative(root, p), text: fs.readFileSync(p, 'utf8') });
  }
  return out;
}

test('#934: no unit test spawns the built CLI on the ambient env (it must name its own ORCHESTRA_HOME / ORCHESTRA_SOCK)', () => {
  const files = testFiles(path.join(root, 'src'));
  assert.ok(files.some((f) => /dist-electron\/cli\.js/.test(f.text)), 'the scan found no CLI-spawning test — scan broken?');
  assert.deepEqual(cliTestsOnAmbientHost(files).filter((n) => !(n in NOT_AMBIENT)), []);
  for (const n of Object.keys(NOT_AMBIENT)) assert.ok(files.some((f) => f.name === n), `${n} no longer exists — drop it from NOT_AMBIENT`);
});

test('#934 must-FAIL arm: a test that spawns the CLI with the ambient env IS caught', () => {
  const bad = { name: 'x.test.ts', text: "const cli = 'dist-electron/cli.js';\nconst r = spawnSync(process.execPath, [cli, 'workspace', 'archive', 'abc'], { env: process.env });" };
  const good = { name: 'y.test.ts', text: "const cli = 'dist-electron/cli.js';\nspawnSync(process.execPath, [cli], { env: { ...env, ORCHESTRA_HOME: home } });" };
  assert.deepEqual(cliTestsOnAmbientHost([bad, good]), ['x.test.ts']);
});
