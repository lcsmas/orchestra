// #456 hostd rig — BUILD-LEVEL mutants of the PACKAGED app (same mechanism as scripts/pause-canary/mutants.mjs: a SAME-LENGTH byte edit of a unique anchor in a LIVE
// bundle of a COPY of the unpacked app; a count mismatch is PATTERN-GONE = the arm is VOID, never a silent green).
// `unguarded` removes EVERY "one host at a time" guard of the daemon: the verdict check, the lock-taken check, the live-listener precheck and the hooks-server connect probe.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { applyEdits, liveBundles } from '../pause-canary/mutants.mjs';

const rx = (re, to, expect = 1) => ({ re: new RegExp(re.source, 'g'), to, expect, label: re.source.slice(0, 70) });

export const MUTANTS = {
  unguarded: {
    desc: 'a second host is never refused: verdict ignored, lock result ignored, no live-listener precheck, the hooks-server probe never says live/unknown (an unconditional unlink, as before #456)',
    edits: [
      rx(/\.info\(`hostd: fleetHost='\$\{(\w+)\}' lock-verdict='\$\{(\w+)\}' [^`]*`\),(\w+)\.role!=="hostd"\)/, (m) => m[0].replace(`${m[3]}.role!=="hostd")`, `${m[3]}.role==="hostx")`)),
      rx(/await (\w+)\((\w+)\(\)\)!=="dead"&&/, (m) => `await ${m[1]}(${m[2]}())==="deax"&&`),
      rx(/if\(await (\w+)\((\w+)\)!=="taken"\)\{/, (m) => `if(await ${m[1]}(${m[2]})==="takex"){`),
      rx(/(\w+)==="live"\|\|\1==="unknown"\)throw new/, (m) => `${m[1]}==="lixe"||${m[1]}==="unknowx")throw new`),
    ],
  },
  // the hooks-server probe alone (the lock is still free: a squatter that wrote no record) — the hostd's own live-listener precheck is removed too, so ONLY the probe at bind would remain: it is removed as well
  'no-probe': {
    desc: 'no connect probe anywhere on the socket path (precheck + bind-time): a live listener without a lock record is unlinked',
    edits: [
      rx(/await (\w+)\((\w+)\(\)\)!=="dead"&&/, (m) => `await ${m[1]}(${m[2]}())==="deax"&&`),
      rx(/(\w+)==="live"\|\|\1==="unknown"\)throw new/, (m) => `${m[1]}==="lixe"||${m[1]}==="unknowx")throw new`),
    ],
  },
};

const sha = (b) => createHash('sha256').update(b).digest('hex');

/** Copy the unpacked app (reflink) and patch the copy's app.asar. Throws PATTERN-GONE on a count mismatch. */
export function makeMutantApp(baseDir, name, outDir) {
  const m = MUTANTS[name];
  if (!m) throw new Error(`unknown mutant ${name} (have: ${Object.keys(MUTANTS).join(', ')})`);
  const baseAsar = path.join(baseDir, 'resources', 'app.asar');
  const baseBefore = sha(fs.readFileSync(baseAsar));
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(outDir), { recursive: true });
  execFileSync('cp', ['-a', '--reflink=auto', baseDir, outDir]);
  const asar = path.join(outDir, 'resources', 'app.asar');
  fs.rmSync(asar);
  const buf = fs.readFileSync(baseAsar);
  const report = m.edits.map((e) => ({ label: e.label, hits: 0, expect: e.expect, where: [] }));
  for (const rg of liveBundles(buf)) {
    const text = buf.toString('latin1', rg.start, rg.end);
    const { out, hits } = applyEdits(text, m.edits);
    hits.forEach((h, i) => { if (h > 0) { report[i].hits += h; report[i].where.push(`${rg.name}×${h}`); } });
    if (out !== text) Buffer.from(out, 'latin1').copy(buf, rg.start);
  }
  for (const r of report) if (r.hits !== r.expect) throw new Error(`PATTERN-GONE: mutant ${name}: anchor ${JSON.stringify(r.label)} matched ${r.hits}× (${r.where.join(',') || 'none'}), expected ${r.expect}`);
  fs.writeFileSync(asar, buf);
  if (sha(fs.readFileSync(baseAsar)) !== baseBefore) throw new Error(`BASE APP MODIFIED under mutant ${name}`);
  return { dir: outDir, bin: path.join(outDir, 'orchestra'), edits: report, baseSha: baseBefore.slice(0, 12), copySha: sha(buf).slice(0, 12) };
}
