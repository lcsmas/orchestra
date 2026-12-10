// #461 — record + judge the evidence the default-host flip needs (docs/evidence/461-host-switch.jsonl). Judge: pure (src/shared/host-switch-evidence.ts).
//   node --experimental-strip-types scripts/host-switch-evidence.mjs keepers                       # print this home's keepers (wsId pid startTicks) as JSON
//   node … rig <rig> <app|hostd> <ok|red> "<result line>"                                           # one result line of a composed rig
//   node … wave <runId> <chosenBy> <host: daemon> <wallSec> <reveils> <busBeforeFile> <busAfterFile>               # the real small wave (files = `orchestra bus-status` output)
//   node … rollback "<command>" <hostBefore: daemon> <keepersBefore.json> <keepersAfter.json> <app|daemon|none>          # the rollback drill
//   node … judge                                                                                   # exit 0 GO · 1 NO-GO · 2 PENDING
// EVIDENCE=<file> overrides the file; ORCHESTRA_HOME locates the keepers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judgeHostSwitch, parseRecords, readKeeperIdentities } from '../src/shared/host-switch-evidence.ts';

const file = process.env.EVIDENCE ?? new URL('../docs/evidence/461-host-switch.jsonl', import.meta.url).pathname;
const [cmd, ...a] = process.argv.slice(2);
const append = (rec) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, `${JSON.stringify(rec)}\n`); };
const home = process.env.ORCHESTRA_HOME ?? path.join(os.homedir(), '.orchestra');
const keepers = () => readKeeperIdentities('/proc', (ws) => path.join(home, 'keepers', `${ws}.pid`), { readdir: (p) => fs.readdirSync(p), read: (p) => fs.readFileSync(p, 'utf8') });
const usage = () => { console.error(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 8).join('\n')); process.exit(64); };

switch (cmd) {
  case 'keepers': console.log(JSON.stringify(keepers())); break;
  case 'rig': { const [rig, role, res, line] = a; if (!line || !['app', 'hostd'].includes(role) || !['ok', 'red'].includes(res)) usage(); append({ kind: 'rig', rig, role, ok: res === 'ok', line }); break; }
  case 'wave': { const [runId, chosenBy, host, wallSec, reveils, before, after] = a; if (!after) usage();
    append({ kind: 'wave', runId, chosenBy, host, wallSec: Number(wallSec), reveils: Number(reveils), busStatusBefore: fs.readFileSync(before, 'utf8'), busStatusAfter: fs.readFileSync(after, 'utf8') }); break; }
  case 'rollback': { const [command, hostBefore, before, after, hostAfter] = a; if (!hostAfter) usage();
    append({ kind: 'rollback', command, hostBefore, keepersBefore: JSON.parse(fs.readFileSync(before, 'utf8')), keepersAfter: JSON.parse(fs.readFileSync(after, 'utf8')), hostAfter }); break; }
  case 'judge': {
    const j = judgeHostSwitch(fs.existsSync(file) ? parseRecords(fs.readFileSync(file, 'utf8')) : []);
    console.log(`VERDICT: ${j.verdict}  [rigs ${j.rigs} · wave ${j.wave} · rollback ${j.rollback}]`);
    for (const r of j.reasons) console.log(`  - ${r}`);
    process.exit(j.verdict === 'GO' ? 0 : j.verdict === 'NO-GO' ? 1 : 2);
  }
  default: usage();
}
