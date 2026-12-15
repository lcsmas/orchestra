// #929 — a `node --test` reporter that writes JUnit XML WITH the test file of every testcase (Node 22's own `junit` reporter drops it): `node --test --test-reporter=./scripts/ci/junit-reporter.mjs --test-reporter-destination=<file>`.
import path from 'node:path';
import { renderJUnit } from './junit.mjs';

const rel = (f) => (f ? path.relative(process.cwd(), f).split(path.sep).join('/') : null);

export default async function* junitReporter(source) {
  const cases = [];
  for await (const ev of source) {
    if (ev.type !== 'test:pass' && ev.type !== 'test:fail') continue;
    const d = ev.data;
    if (ev.type === 'test:pass' && d.details?.type === 'suite') continue; // a passing suite is its children
    const file = rel(d.file);
    cases.push({ file: file && !file.startsWith('..') ? file : d.file ?? null, name: d.name, status: ev.type === 'test:fail' ? 'fail' : d.skip || d.todo ? 'skip' : 'pass', time: d.details?.duration_ms, message: d.details?.error?.message });
  }
  yield renderJUnit(cases, 'suite');
}
