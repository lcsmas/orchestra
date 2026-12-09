import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const REPO='/home/lmas/.orchestra/worktrees/orchestra-explo-calibrage-rigs-265-d00230e1';
const W=process.env.TMPDIR+'/rc265';
const { selectRigs } = await import(REPO+'/src/shared/ci-paths.ts');
const { createWalker, repoTree } = await import(REPO+'/src/shared/ci-closure.ts');
const { readRigFile } = await import(REPO+'/src/shared/ci-rigs.ts');
const git=(...a)=>execFileSync('git',a,{cwd:REPO,stdio:['ignore','pipe','ignore'],maxBuffer:1<<27}).toString();
const file = readRigFile(REPO);   // CURRENT rig list (paths of today) applied to past diffs
const shas = JSON.parse(fs.readFileSync(W+'/pushshas.json','utf8'));
let walker; const out={}; let bad=0;
for (const sha of shas) {
  try {
    const changed = git('diff','--name-only','--no-renames','-z',sha+'^1',sha).split('\0').filter(Boolean);
    const ctx = {
      before:(p)=>{try{return git('show',`${sha}^1:${p}`)}catch{return null}},
      after:(p)=>{try{return git('show',`${sha}:${p}`)}catch{return null}},
      scriptsReachedBy:(rig)=>{ walker ??= createWalker(repoTree(REPO), JSON.parse(fs.readFileSync(path.join(REPO,'package.json'),'utf8')).scripts ?? {}); return walker.closure(rig.command).scripts; },
    };
    const sel = selectRigs(file, changed, null, ctx);
    out[sha]={mode:sel.mode,n:changed.length,ran:sel.ran.map(r=>r.id),why:sel.fullReason||null};
  } catch(e){ bad++; out[sha]={err:String(e).slice(0,120)}; }
}
fs.writeFileSync(W+'/pushsel.json',JSON.stringify(out));
console.log('done',shas.length,'bad',bad);
