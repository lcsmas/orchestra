import json,subprocess,os,re,sys
from concurrent.futures import ThreadPoolExecutor
POOL=ThreadPoolExecutor(8)
W=os.environ['TMPDIR']+'/rc265'
R='lcsmas/orchestra'
def api(p):
    return subprocess.check_output(['gh','api',p],stderr=subprocess.DEVNULL)
def jobs(run):
    f=f'{W}/jobs/{run}.json'
    if os.path.exists(f): return json.load(open(f))
    try: j=json.loads(api(f'repos/{R}/actions/runs/{run}/jobs?per_page=100'))['jobs']
    except Exception: return []
    j=[{k:x[k] for k in ['id','name','conclusion','started_at','completed_at','status']} for x in j]
    json.dump(j,open(f,'w')); return j
PAT=re.compile(r'\[group (\d+)\] (ok |RED) (\S+) — (.*)$')
def logs(jid):
    f=f'{W}/logs/{jid}.txt'
    if os.path.exists(f): return
    try: t=api(f'repos/{R}/actions/jobs/{jid}/logs').decode(errors='replace')
    except Exception as e:
        open(f,'w').write('FETCHFAIL\n'); return
    keep=[]
    for l in t.splitlines():
        l=re.sub(r'^\d{4}-\d\d-\d\dT[\d:.]+Z ','',l)
        if '[group ' in l and (' ok  ' in l or ' RED ' in l) or 'rig(s) selected' in l or 'no rig selected' in l or '##[error]' in l or 'SURVIVED' in l or 'TIMEOUT' in l or 'TIMED OUT' in l:
            keep.append(l[:600])
    open(f,'w').write('\n'.join(keep)+'\n')
def main(which):
    ci=json.load(open(f'{W}/ci_runs.json')); mu=json.load(open(f'{W}/mut_runs.json'))
    allr=ci+mu
    if which=='meta':
        ids=[x['databaseId'] for x in allr if x['conclusion'] in ('success','failure')]
        list(POOL.map(jobs,ids)); print('meta done',len(ids))
    if which=='fail':
        jj=[]
        for x in allr:
            if x['conclusion']=='failure':
                jj+= [j['id'] for j in jobs(x['databaseId']) if j['conclusion']=='failure']
        list(POOL.map(logs,jj)); print('fail done',len(jj))
    if which=='succ':
        jj=[]
        for x in ci:
            if x['event']=='workflow_dispatch' and x['conclusion'] in ('success','failure'):
                jj+=[j['id'] for j in jobs(x['databaseId']) if j['name'].startswith('rigs')]
        ms=[x for x in mu if x['conclusion']=='success']
        for x in ms[:14]:
            jj+=[j['id'] for j in jobs(x['databaseId']) if j['name'].startswith('mutants')]
        list(POOL.map(logs,jj)); print('succ done',len(jj))
main(sys.argv[1])
