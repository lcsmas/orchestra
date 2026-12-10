import json,os,re,collections,statistics as st
from datetime import datetime
W=os.environ['TMPDIR']+'/rc265'
REPO='/home/lmas/.orchestra/worktrees/orchestra-explo-calibrage-rigs-265-d00230e1'
rows=json.load(open(W+'/rows2.json'))
ps=json.load(open(W+'/pushsel.json')); NPATHS=sum(1 for v in ps.values() if v.get('mode')=='paths'); NPUSH=len(ps)
obs=json.load(open(W+'/obs2.json'))
ci_runs=json.load(open(W+'/ci_runs.json')); mu_runs=json.load(open(W+'/mut_runs.json'))
iss=json.load(open(W+'/ci_mut_issues_full.json'))
RUN='https://github.com/lcsmas/orchestra/actions/runs/'
def dur(j):
    a=datetime.fromisoformat(j['started_at'].replace('Z','+00:00'));b=datetime.fromisoformat(j['completed_at'].replace('Z','+00:00'));return (b-a).total_seconds()/60
# ---- headline CI cost from job metadata
import glob
jm={}
for f in glob.glob(W+'/jobs/*.json'):
    jm[int(os.path.basename(f)[:-5])]=json.load(open(f))
def runmins(rid): return sum(dur(j) for j in jm.get(rid,[]) if j['conclusion'] in('success','failure') and j.get('completed_at'))
pr_runs=[r for r in ci_runs if r['event']=='pull_request' and r['conclusion'] in('success','failure') and r['databaseId'] in jm]
pr_post=[r for r in pr_runs if r['createdAt']>='2026-11-27']
pm=[runmins(r['databaseId']) for r in pr_post]
full_pr=[m for m in pm if m>100]; sel_pr=[m for m in pm if m<=100]
mu_ok=[r for r in mu_runs if r['conclusion'] in('success','failure') and r['databaseId'] in jm]
mm=[runmins(r['databaseId']) for r in mu_ok]
latest=[r for r in mu_ok if r['event']=='push' and r['conclusion']=='success'][0]
latest_m=runmins(latest['databaseId'])
# mutants runs/day
byday=collections.Counter(r['createdAt'][:10] for r in mu_runs)
days=sorted(byday); 
ncancel=sum(1 for r in mu_runs if r['conclusion']=='cancelled')
evc=collections.Counter(r["event"] for r in mu_runs)
# ---- counts
allr=list(rows.values()); ci=[r for r in allr if r['cls']=='RUNS_IN_CI']; lo=[r for r in allr if r['cls']=='LOCAL_ONLY']
mut_all=[r for r in allr if r['mut']]; mut_sub=[r for r in allr if 'mutants' in r['id']]
V=collections.Counter(r['verdict'] for r in allr)
dropm=[r for r in ci if r['verdict']=='DROP' and r['mut']]; dropn=[r for r in ci if r['verdict']=='DROP' and not r['mut']]
sav_night=sum(r['wall'] for r in dropm)/60
sav_pr=sum(r['wall']*r['sel_rate'] for r in dropn)/60
unk_nm=[r for r in ci if r['verdict']=='UNKNOWN' and not r['mut']]
optB_pr=sum(r['wall']*r['sel_rate'] for r in unk_nm)/60
optB_full=sum(r['wall'] for r in unk_nm)/60
nm_ci=[r for r in ci if not r['mut']]
full_nm_wall=sum(r['wall'] for r in nm_ci)/60
mut_ci=[r for r in ci if r['mut']]
full_mut_wall=sum(r['wall'] for r in mut_ci)/60
est_full=sum((r['est'] or 0) for r in ci)/60
# ---- issues classification
runid_cat={}
cat_by_run=collections.defaultdict(collections.Counter)
for o in obs:
    if not o['ok']:
        k=None
    pass
# reds classification per (run)
runcats=collections.defaultdict(set)
for i,r in rows.items():
    for k,runs in r['redruns'].items():
        for rid in runs: runcats[rid].add(k)
icat=collections.Counter(); ilist=[]
for x in sorted(iss,key=lambda x:x['number']):
    m=re.search(r'runs/(\d+)',x['body']); rid=int(m.group(1)) if m else None
    nr=len(re.findall(r'— NO RESULT',x['body']))
    cats=runcats.get(rid,set())
    if nr and not cats: c='CANCELLED by hand (NO RESULT)'
    elif 'REAL' in cats: c='REAL (a mutant survived a real gap)'
    elif cats=={'TIMEOUT'} or cats<={'TIMEOUT'}: c='TIMEOUT (time cap)'
    elif 'MAINT' in cats and not ('ENV' in cats): c='MAINT (stale anchor / bundle name moved)'
    elif 'ENV' in cats: c='ENV (copied tree: no node_modules / build/, dirty control)'
    else: c='UNCLASSIFIED (no log)'
    icat[c]+=1; ilist.append((x['number'],c))
# ---- real catches table
REAL=[]
for i,r in rows.items():
    for rid in r['redruns'].get('REAL',[]):
        o=[o for o in r['reds'] if o['run']==rid][0]
        REAL.append((i,rid,o['ev'],o['sha'],o.get('br'),(o['surv'][0][:110] if o['surv'] else o['why'])))
REALsorted=sorted(REAL,key=lambda t:(t[0],t[1]))
# ---------- per-rig table
def exp(r):
    if r['cls']=='LOCAL_ONLY': return 'never in CI'
    if r['mut']: return f"mut {r['mutruns']}× · rel {r['relpaths']}/{NPATHS}"
    return f"PR {r['prsel']}/40 · full {r['disp']}×"
def redtxt(r):
    c=r['redc']
    if not c: return '0'
    nm={'REAL':'real','MAINT':'maint','ENV':'env','TIMEOUT':'to','FLAKE':'flake','BRINGUP':'bringup','REDPROOF':'redproof'}
    return ' '.join(f"{nm[k]}{v}" for k,v in sorted(c.items(),key=lambda kv:-kv[1]))
def cost(r):
    if r['wall'] is None: return '—'
    e=f" [est {r['est']}]" if r['est'] not in (None,) else ''
    t='' if r['recent'] else '*'
    return f"{r['wall']:.0f}s (n={r['nwall']}{t}){e}"
def over(r):
    o=[]
    if r['sib']:
        sibs=r['sib']
        if re.match(r'test:fanout-(run|journal|audit)-mutants|test:bloc-|test:fanout-run$',r['id']) and len(sibs)>1: o.append(f"shard of {len(sibs)+1}-rig family")
        elif r['id'].endswith('-mutants') or any(s.endswith('-mutants') for s in sibs): o.append('pair '+', '.join(f'`{s}`' for s in sibs[:2])+' (mutants rig re-runs the base rig as its control arm)')
        else: o.append('same driver as '+', '.join(f'`{s}`' for s in sibs[:2]))
    if r['id'] in ('test:wiring','test:pause-ui-render','test:memcap-render','test:memory-cap-row-render','test:watchers-strip-render'): o.append('also chained inside LOCAL_ONLY `test:render`')
    if r['unit_refs']: o.append(f"drives {len(r['unit_refs'])} unit test file(s) the suite also runs")
    ov=r.get('ov') or {}
    if ov.get('n_src'): o.append(f"unit twin on {ov['n_twin']}/{ov['n_src']} primary src files")
    if ov.get('best_j',0)>=0.95 and ov.get('best') and r['cls']=='RUNS_IN_CI': o.append(f"selected together with `{ov['best']}` (J={ov['best_j']}; import closure, not behaviour)")
    return '; '.join(o) if o else '—'
def ev(r):
    s=r['why']
    if r['redc']:
        extra=[]
        if r['redc'].get('REAL'): extra.append('real: '+', '.join(f"[{t[1]}]({RUN}{t[1]})" for t in REAL if t[0]==r['id'])[:400])
        if extra: s+=' '+' '.join(extra)
    if r['issues']: s+=' ci-mutants lines: '+', '.join(f"{k}={v}" for k,v in sorted(r['issues'].items()))+'.'
    return s.replace('|','\\|')
def table(lst):
    out=['| rig | cost (median s; n; [est ci-rigs.json]) | exposure | reds in window | overlap | verdict | evidence |','|---|---|---|---|---|---|---|']
    for r in lst:
        out.append(f"| `{r['id']}` | {cost(r)} | {exp(r)} | {redtxt(r)} | {over(r).replace('|','\\|')} | **{r['verdict']}** | {ev(r)} |")
    return '\n'.join(out)
g1=sorted([r for r in ci if not r['mut']],key=lambda r:-(r['wall'] or 0))
g2=sorted([r for r in ci if r['mut']],key=lambda r:-(r['wall'] or 0))
g3=sorted(lo,key=lambda r:r['id'])
top=sorted([r for r in ci if r['verdict']=='DROP'],key=lambda r:-(r['wall'] or 0))[:10]
res=dict(rows=rows)
meta=dict(NPATHS=NPATHS,NPUSH=NPUSH,V=dict(V),sav_night=sav_night,sav_pr=sav_pr,optB_pr=optB_pr,optB_full=optB_full,full_nm_wall=full_nm_wall,full_mut_wall=full_mut_wall,est_full=est_full,
 pr_full_med=st.median(full_pr),pr_sel_med=st.median(sel_pr),n_full=len(full_pr),n_sel=len(sel_pr),mu_med=st.median(mm),latest_m=latest_m,latest_sha=latest['headSha'][:8],
 mut_all=len(mut_all),mut_sub=len(mut_sub),ci_n=len(ci),lo_n=len(lo),ncancel=ncancel,ev=dict(evc),nmu=len(mu_runs),byday=dict(byday),icat=dict(icat),nreal=len(REAL),nM=len(mut_ci),nNM=len(nm_ci),dropm=len(dropm),dropn=len(dropn),unk_nm=len(unk_nm))
json.dump(dict(meta=meta,top=[(r['id'],r['wall'],r['relpaths'],r['redc']) for r in top],REAL=REALsorted,ilist=ilist),open(W+'/summary.json','w'),indent=1)
print(json.dumps(meta,indent=1)); print(top[0]['id'])
open(W+'/tbl1.md','w').write(table(g1)); open(W+'/tbl2.md','w').write(table(g2)); open(W+'/tbl3.md','w').write(table(g3))
