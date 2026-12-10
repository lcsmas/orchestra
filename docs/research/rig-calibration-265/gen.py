import json,os,re,collections,statistics as st
from datetime import datetime
W=os.environ['TMPDIR']+'/rc265'
REPO='/home/lmas/.orchestra/worktrees/orchestra-explo-calibrage-rigs-265-d00230e1'
rows=json.load(open(W+'/rows.json')); d=json.load(open(REPO+'/.github/ci-rigs.json'))
obs=json.load(open(W+'/obs2.json'))
prs=json.load(open(W+'/prsample.json')); prruns=set(prs['runs']); NPR=len(prruns)
# ---------- wall recompute incl. timeouts, recent window
by=collections.defaultdict(list)
for o in obs: by[o['rig']].append(o)
CUT='2026-12-03T05:00'
for i,r in rows.items():
    os_=[o for o in by.get(i,[]) if 'wall' in o]
    rec=[o['wall'] for o in os_ if o['created']>=CUT]
    use=rec if len(rec)>=2 else [o['wall'] for o in os_]
    r['nwall']=len(use); r['wall']=st.median(use) if use else None
    r['p90']=sorted(use)[int(0.9*(len(use)-1))] if use else None
    r['maxw']=max(use) if use else None
    r['recent']=len(rec)>=2
# ---------- classify reds
def classify(rig,o):
    w=o['why']; br=o.get('br') or ''
    if o.get('surv'):
        if rig=='test:pause-trap-recycle': return 'FLAKE'
        return 'REAL'
    if w.startswith('timed out'): return 'TIMEOUT'
    if w.startswith('ran 0 tests'): return 'REDPROOF'
    if rig=='test:fanout-switches' and br.startswith('impl-ci-sur'): return 'REAL'
    if rig=='test:fanout-run' and br=='impl-echeance-etats-771': return 'REAL'
    if rig=='test:pause-trap-recycle': return 'FLAKE'
    if br.startswith('impl-ci-sur') and rig in ('scripts/e2e-pause-gates.mjs','scripts/e2e-acces-mobile.sh'): return 'BRINGUP'
    if rig=='test:fanout-record' : return 'ENV'
    if rig in ('test:harness-brief-mutants','test:fanout-relaunch-mutants','test:fanout-reprise-mutants','test:fanout-run-end-mutants','test:turn-error-retry-mutants') and ('exited 2' in w or 'fail=5' in w): return 'ENV'
    if 'exited 2' in w: return 'MAINT'
    return 'MAINT'
for i,r in rows.items():
    c=collections.Counter(); refs=collections.defaultdict(set)
    for o in r['reds']:
        k=classify(i,o); c[k]+=1; refs[k].add(o['run'])
    r['redc']=dict(c); r['redruns']={k:sorted(v) for k,v in refs.items()}
# family real attribution (record real only to record-mutants etc.)
REALFAM={'test:fanout-run-mutants':['test:fanout-run-mutants-%d'%n for n in range(2,9)]}
fam_real=set()
for i,r in rows.items():
    if r['redc'].get('REAL'):
        fam_real.add(i)
        for f in REALFAM.get(i,[]): fam_real.add(f)
        if re.match(r'test:fanout-run-mutants',i):
            fam_real|={'test:fanout-run-mutants'}|{'test:fanout-run-mutants-%d'%n for n in range(2,9)}
ps=json.load(open(W+'/pushsel.json'))
pm=[v for v in ps.values() if v.get('mode')=='paths']
NPATHS=len(pm)
for i,r in rows.items():
    r['relpaths']=sum(1 for v in pm if i in v['ran'])
# -------- unit refs in driver
for i,r in rows.items():
    refs=set()
    for f in r['files']:
        try: t=open(os.path.join(REPO,f)).read()
        except Exception: continue
        refs|=set(re.findall(r'(?:src|packages/[\w-]+/(?:src|test))/[\w/.-]+\.test\.ts',t))
    r['unit_refs']=sorted(refs)
# -------- structural pairs
fs={i:tuple(sorted(r['files'])) for i,r in rows.items()}
grp=collections.defaultdict(list)
for i,s in fs.items():
    if s: grp[s].append(i)
for i,r in rows.items():
    sib=[j for j in grp.get(fs[i],[]) if j!=i] if fs[i] else []
    r['sib']=sib
INTEG={'test:rig-selftest','test:fixtures','test:native-manifest','test:release-gate','test:release-reuse-pr-ci','test:release-receipt','test:release-receipt-mutants'}
RENDER_DUP={'test:wiring','test:pause-ui-render','test:memcap-render','test:memory-cap-row-render','test:watchers-strip-render'}
def verdict(i,r):
    f=[]
    cost=r['wall']
    if r['cls']=='LOCAL_ONLY':
        if 'refuse-real-runtime' in r['cmd']:
            return 'DROP','L1','dead stub: its command is `refuse-real-runtime.mjs` (exits 3 by design, never ran, never can catch); cost 0 min.'
        if i=='test:render':
            return 'DROP','L2','aggregate chain duplicated by 5 CI rigs ('+', '.join(sorted(RENDER_DUP))+') and already red locally (queue-tray-render-smoke TypeError, ci-rigs.json reason); cost 0 CI min.'
        return 'UNKNOWN','L3','never ran in CI (LOCAL_ONLY): no measured cost, no catch history. '+(('Why not CI: '+r['reason'][:150]) if r['reason'] else '')
    rc=r['redc']
    real=rc.get('REAL',0)
    if real or i in fam_real:
        return 'KEEP','L4','REAL catch in window'+('' if real else ' (shard of the test:fanout-run-mutants family, which caught)')
    if i in INTEG:
        return 'KEEP','L5','CI-integrity rig (guards the gate / release machinery itself); no catch in window.'
    if cost is not None and cost<=30:
        return 'KEEP','L6',f'cheap: {cost:.0f} s per run (≤30 s), nothing to save.'
    if r['mut']:
        if r['relpaths']>=10:
            return 'DROP','L7','mutant rig: 0 real catch in %d mutants runs; its closure was touched by %d of the %d path-selectable master pushes (so it was exercised); %.0f s/run.'%(r['mutruns'],r['relpaths'],NPATHS,cost or 0)
        return 'UNKNOWN','L7b','mutant rig, 0 real catch, but its closure was touched by only %d of %d path-selectable master pushes: too rarely exercised to call it redundant; %.0f s/run.'%(r['relpaths'],NPATHS,cost or 0)
    return 'UNKNOWN','L8','non-mutant rig ≥30 s with 0 real catch; exposure too thin to call it redundant, no overlap proven.'
for i,r in rows.items():
    r['verdict'],r['rule'],r['why']=verdict(i,r)
json.dump(rows,open(W+'/rows2.json','w'))
c=collections.Counter((r['cls'],r['verdict']) for r in rows.values()); print(c)
print(collections.Counter(r['rule'] for r in rows.values()))
ci=[r for r in rows.values() if r['cls']=='RUNS_IN_CI']
dm=[r for r in ci if r['verdict']=='DROP' and r['mut']]
print('DROP mutants',len(dm),'sum min/run',sum(r['wall'] for r in dm)/60)
print('all CI mutants sum',sum(r['wall'] for r in ci if r['mut'])/60, len([r for r in ci if r['mut']]))
un=[r for r in ci if r['verdict']=='UNKNOWN']
print('UNKNOWN CI',len(un), sum(r['wall']*r['sel_rate'] for r in un)/60)
print('REAL rigs',[ (i,r['redc']) for i,r in rows.items() if r['redc'].get('REAL')])
print('fam_real',sorted(fam_real))
