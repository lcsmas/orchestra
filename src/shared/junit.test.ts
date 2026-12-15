// #929 — the JUnit reader: the format every runner publishes, matched to a test file by path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { junitVerdicts, parseJUnit, sameTestFile } from './junit.ts';

const NODE = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="src/a.test.ts" tests="2" failures="0" file="/work/repo/src/a.test.ts">
    <testcase name="one" classname="src/a.test.ts" file="/work/repo/src/a.test.ts"/>
    <testcase name="two" classname="src/a.test.ts" file="/work/repo/src/a.test.ts"></testcase>
  </testsuite>
  <testsuite name="src/b.test.ts">
    <testcase name="ok &amp; fine" classname="src/b.test.ts" file="/work/repo/src/b.test.ts"/>
    <testcase name="bad" classname="src/b.test.ts" file="/work/repo/src/b.test.ts"><failure message="x &lt;y"><![CDATA[ <testcase name="fake"/> ]]></failure></testcase>
    <testcase name="later" classname="src/b.test.ts" file="/work/repo/src/b.test.ts"><skipped/></testcase>
  </testsuite>
  <testsuite name="src/c.test.ts">
    <testcase name="only skipped" file="/work/repo/src/c.test.ts"><skipped message="todo"/></testcase>
  </testsuite>
</testsuites>`;

test('R1 junit: testcases, their file, pass / fail / skip; entities decoded; CDATA never read as markup', () => {
  const c = parseJUnit(NODE)!;
  assert.equal(c.length, 6, 'the fake testcase inside CDATA is not one');
  assert.deepEqual(c.map((x) => x.status), ['pass', 'pass', 'pass', 'fail', 'skip', 'skip']);
  assert.equal(c[2].name, 'ok & fine');
});

test('R1 junit: not a report → null; an empty report → []', () => {
  assert.equal(parseJUnit('<html><testcase name="x"/></html>'), null);
  assert.equal(parseJUnit('not xml at all'), null);
  assert.deepEqual(parseJUnit('<testsuites/>'), []);
});

test('R1 junit verdicts: all pass = PASS, one failing testcase = FAIL (never hidden by the passes), only skipped or absent = no proof', () => {
  const v = junitVerdicts(parseJUnit(NODE)!, ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts', 'src/d.test.ts']);
  assert.equal(v['src/a.test.ts'].verdict, 'PASS');
  assert.match(v['src/a.test.ts'].line, /src\/a\.test\.ts — 2 testcases passed/);
  assert.equal(v['src/b.test.ts'].verdict, 'FAIL');
  assert.match(v['src/b.test.ts'].line, /1 of 3 testcases FAILED: bad/);
  assert.equal(v['src/c.test.ts'], undefined, 'a skipped test proves nothing');
  assert.equal(v['src/d.test.ts'], undefined);
});

test('R1 junit file match: a whole-segment suffix, either way; a lookalike is not it; classname / suite name carry the file when `file` is absent (Vitest, Jest)', () => {
  assert.ok(sameTestFile('packages/x/src/a.spec.ts', 'src/a.spec.ts'));
  assert.ok(sameTestFile('src/a.test.ts', '/work/repo/src/a.test.ts'));
  assert.ok(!sameTestFile('packages/x/aa.spec.ts', 'a.spec.ts'));
  assert.ok(!sameTestFile('x/modules/a.spec.ts', 'src/modules/a.spec.ts'));
  const vitest = parseJUnit('<testsuites><testsuite name="src/v.test.ts"><testcase classname="src/v.test.ts" name="t"/></testsuite></testsuites>')!;
  assert.equal(junitVerdicts(vitest, ['pkg/src/v.test.ts'])['pkg/src/v.test.ts'].verdict, 'PASS');
  const jest = parseJUnit('<testsuites><testsuite name="src/j.spec.ts"><testcase classname="a b c" name="t"/></testsuite></testsuites>')!;
  assert.equal(junitVerdicts(jest, ['src/j.spec.ts'])['src/j.spec.ts'].verdict, 'PASS', 'the suite name is the file when it looks like one');
  const py = parseJUnit('<testsuite name="pytest"><testcase classname="tests.test_a.TestX" name="t"/></testsuite>')!;
  assert.deepEqual(junitVerdicts(py, ['tests/test_a.py']), {}, 'a dotted classname is no file path: never a guess');
});
