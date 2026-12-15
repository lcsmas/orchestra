// #929 — JUnit XML, the one format every test runner can publish (node --test via scripts/ci/junit-reporter.mjs, Jest, Vitest, pytest, Go): the fanout loop reads CI test results from it, never from one runner's console lines. Pure.
/** The reviewer-facing sentence of a head whose CI published no JUnit report (the `no-report` read). */
export const NO_REPORT_WORDING = 'this CI publishes no readable test results';
/** The warning at run start and the head of the closing report when the CI publishes no readable test results (#929). */
export const NO_REPORT_LINE = `${NO_REPORT_WORDING}: criteria will be proven by local runs only`;
export interface JUnitCase { /** the test file as the report writes it (`file`, else a path-like `classname`, else the enclosing suite's `file` / path-like `name`); null = the report does not say */ file: string | null; name: string; status: 'pass' | 'fail' | 'skip' }
export interface JUnitFileVerdict { verdict: 'PASS' | 'FAIL'; line: string; cases: number }

const PATHISH = /[\\/]|\.(?:[cm]?[jt]sx?|py|go|rb|java|kt|rs|php|cs|sh|bash)$/;
const decode = (s: string): string => s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_, e: string) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()]);
const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
const attrsOf = (s: string): Record<string, string> => { const o: Record<string, string> = {}; for (const m of s.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) o[m[1]] = decode(m[2] ?? m[3] ?? ''); return o; };

/** The testcases of one JUnit document, or null when the text is no JUnit report (root other than testsuites / testsuite). Tolerant: CDATA, comments and a processing instruction are skipped; a testcase is `fail` on a nested failure / error, `skip` on a nested skipped. */
export function parseJUnit(xml: string): JUnitCase[] | null {
  const text = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '');
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  const suites: Array<{ file: string | null }> = [];
  const out: JUnitCase[] = [];
  let cur: JUnitCase | null = null, root: string | null = null;
  for (const m of text.matchAll(tag)) {
    const [, close, name, rawAttrs, self] = m;
    if (root === null && !close) { root = name; if (name !== 'testsuites' && name !== 'testsuite') return null; }
    if (name === 'testsuite') {
      if (close) suites.pop();
      else { const a = attrsOf(rawAttrs); const f = a.file ?? (a.name && PATHISH.test(a.name) ? a.name : null); suites.push({ file: f ?? suites[suites.length - 1]?.file ?? null }); if (self) suites.pop(); }
    } else if (name === 'testcase') {
      if (close) { if (cur) out.push(cur); cur = null; continue; }
      const a = attrsOf(rawAttrs);
      const file = a.file ?? (a.classname && PATHISH.test(a.classname) ? a.classname : null) ?? suites[suites.length - 1]?.file ?? null;
      const c: JUnitCase = { file: file ? norm(file) : null, name: a.name ?? '', status: 'pass' };
      if (self) out.push(c); else cur = c;
    } else if (cur && !close && (name === 'failure' || name === 'error')) cur.status = 'fail';
    else if (cur && !close && name === 'skipped' && cur.status === 'pass') cur.status = 'skip';
  }
  return root === null ? null : out;
}

/** A report path matches an asked repo file on a whole-segment suffix either way (an absolute path ends with the repo path; a package-relative one is a suffix of it). */
export const sameTestFile = (asked: string, inReport: string): boolean => { const a = norm(asked), p = norm(inReport); return a === p || a.endsWith(`/${p}`) || p.endsWith(`/${a}`); };

/** Per asked file: FAIL when any of its testcases failed (a FAIL is never hidden by a pass), PASS when at least one passed and none failed; a file with no testcase, or only skipped ones, proves nothing (no entry). */
export function junitVerdicts(cases: JUnitCase[], files: string[]): Record<string, JUnitFileVerdict> {
  const out: Record<string, JUnitFileVerdict> = {};
  for (const f of files) {
    const mine = cases.filter((c) => c.file !== null && sameTestFile(f, c.file));
    const failed = mine.filter((c) => c.status === 'fail'), passed = mine.filter((c) => c.status === 'pass');
    if (failed.length) out[f] = { verdict: 'FAIL', cases: mine.length, line: `${f} — ${failed.length} of ${mine.length} testcases FAILED: ${failed.slice(0, 3).map((c) => c.name).join('; ')}`.replace(/\s+/g, ' ').slice(0, 290) };
    else if (passed.length) out[f] = { verdict: 'PASS', cases: mine.length, line: `${f} — ${passed.length} testcase${passed.length === 1 ? '' : 's'} passed, 0 failed` };
  }
  return out;
}
