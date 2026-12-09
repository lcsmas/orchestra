import json,os,re,collections,statistics as st,glob
from datetime import datetime
W=os.environ['TMPDIR']+'/rc265'
REPO='/home/lmas/.orchestra/worktrees/orchestra-explo-calibrage-rigs-265-d00230e1'
d=json.load(open(REPO+'/.github/ci-rigs.json')); g=json.load(open(W+'/gitdata.json')); ov=json.load(open(W+'/overlap.json'))
obs=json.load(open(W+'/obs2.json')) if os.path.exists(W+'/obs2.json') else json.load(open(W+'/obs.json'))
prs=json.load(open(W+'/prsample.json')); prruns=set(prs['runs'])
ismut=lambda i: bool(re.search(r'mutants',i)) or i.startswith('test:role-guard-matrix')
rows={}
by=collections.defaultdict(list)
for o in obs: by[o['rig']].append(o)
# issues
iss=json.load(open(W+'/ci_mut_issues_full.json'))
isscnt=collections.defaultdict(collections.Counter); issnums=collections.defaultdict(set)
for x in iss:
    for m in re.finditer(r'^- `([^`]+)` — (.*)$',x['body'],re.M):
        v=m.group(2); k='NO RESULT' if v.startswith('NO RESULT') else ('TIMEOUT' if v.startswith('timed out') else ('EXIT2/run0' if 'exited 2' in v else 'EXIT1'))
        isscnt[m.group(1)][k]+=1; issnums[m.group(1)].add(x['number'])
# PR sample selection rate
n_pr=len(prruns)
for r in d['rigs']:
    i=r['id']; os_=by.get(i,[])
    ok=[o for o in os_ if 'wall' in o and not o['why'].startswith('timed out')]
    recent=[o['wall'] for o in ok if o['created']>='2026-12-03']
    allw=[o['wall'] for o in ok]
    use=recent if len(recent)>=2 else allw
    wall=st.median(use) if use else None
    p90=sorted(use)[int(0.9*(len(use)-1))] if use else None
    prsel=len({o['run'] for o in os_ if o['run'] in prruns})
    disp=len({o['run'] for o in os_ if o['wf']=='ci' and o['event']=='workflow_dispatch'})
    mutruns=len({o['run'] for o in os_ if o['wf']=='mut'})
    reds=[o for o in os_ if not o['ok']]
    rows[i]=dict(id=i,cls=r['class'],mut=ismut(i),est=r.get('wallSec'),wall=wall,p90=p90,nwall=len(use),
        prsel=prsel,sel_rate=prsel/n_pr if not ismut(i) else 0.0,disp=disp,mutruns=mutruns,
        reds=[dict(run=o['run'],ev=o['event'],wf=o['wf'],sha=o['sha'][:8],br=o['branch'],why=o['why'][:90],surv=o.get('surv',[])) for o in reds],
        issues=dict(isscnt.get(i,{})),issnums=sorted(issnums.get(i,[])),
        reason=r.get('reason'),cmd=g[i]['cmd'],files=g[i]['files'],n_commits=g[i].get('n_commits'),n_since=g[i].get('n_since_1124'),first=g[i].get('first'),ov=ov.get(i))
json.dump(rows,open(W+'/rows.json','w'))
tot=sum(1 for r in rows.values() if r['cls']=='RUNS_IN_CI')
print(tot, sum(1 for r in rows.values() if r['cls']=='RUNS_IN_CI' and r['wall'] is None))
print('PR sample runs',n_pr)
ci=[r for r in rows.values() if r['cls']=='RUNS_IN_CI']
print('full-run rig seconds (measured):',sum(r['wall'] or 0 for r in ci)/60,' est:',sum(r['est'] or 0 for r in ci)/60)
print(' mutants:',sum(r['wall'] or 0 for r in ci if r['mut'])/60,' nonmut:',sum(r['wall'] or 0 for r in ci if not r['mut'])/60)
print(' expected rig-min per PR run:',sum((r['wall'] or 0)*r['sel_rate'] for r in ci if not r['mut'])/60)
print(sorted([(round(r['wall']/60,1),r['id'],round(r['sel_rate'],2)) for r in ci if not r['mut']],reverse=True)[:25])
