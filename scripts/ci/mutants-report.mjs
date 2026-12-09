#!/usr/bin/env node
// #623 — the verdict of a mutants.yml run: `mutants-report.mjs <result-dir>` prints the markdown body of the ci-mutants issue (failing rigs + the merge commit).
// Exit 0 = every mutant rig of every part green. Exit 1 = a RED rig (a mutant survived, an arm failed, a part reported nothing — a missing result is red, never a silent green): a release gated on
// this run becomes a pre-release. #758: exit 3 = nothing red, but a rig hit its time cap with 0 failures and 0 surviving mutants (a TIMEOUT: the rest of its arms did not run) — named as such,
// #820: exit 4 = nothing red, nothing timed out, but a rig gave NO VERDICT (cancelled / no result / run=0): not green, no issue, a release stays unvouched. The run is still not green, but it is not a red mutant run and mutants.yml does not mark a release a pre-release for it (`mutantVerdict`, src/shared/ci-rigs.ts).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mutantParts, mutantVerdict, readRigFile } from '../../src/shared/ci-rigs.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = process.argv[2];
const file = readRigFile(root);
const want = mutantParts(file, 1)[0];
const results = (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))).filter((r) => r.id) : []);
const { red, timeouts, incomplete, rc } = mutantVerdict(want, results);
const sha = process.env.GITHUB_SHA || 'unknown';
const run = process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '(local)';
if (rc === 0) { console.log(`all ${want.length} mutant rigs green at ${sha}`); process.exit(0); }
const out = [];
if (red.length) out.push(`${red.length} of ${want.length} mutant rig(s) red at \`${sha}\` (${process.env.GITHUB_EVENT_NAME || 'local'}).\n\n${red.join('\n')}`);
if (timeouts.length) out.push(`${red.length ? 'Also: ' : ''}${timeouts.length} mutant rig(s) TIMED OUT at \`${sha}\` (${process.env.GITHUB_EVENT_NAME || 'local'}) — a timeout, not a red mutant run: every arm that finished passed, none survived; the arms after the cap did not run.\n\n${timeouts.join('\n')}\n\nThe rig outgrew its cap (split it: PARTS, #758) — rerunning will not help.`);
if (incomplete.length) out.push(`${incomplete.length} mutant rig(s) gave NO VERDICT (cancelled, no result, or 0 arms run) — the run is not green but this is not a red mutant run (#820; no issue):\n\n${incomplete.join('\n')}`);
out.push(`Run: ${run}`);
if (red.length) out.push('Mutant rigs do not block a pull_request (#623); a red one means a rig no longer catches a defect it used to catch, or a flake — rerun the failing job once before digging.');
console.log(out.join('\n\n'));
process.exit(rc);
