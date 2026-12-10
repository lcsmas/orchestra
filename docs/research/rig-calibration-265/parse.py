import json,os,re,glob,collections
W=os.environ['TMPDIR']+'/rc265'
ci=json.load(open(W+'/ci_runs.json')); mu=json.load(open(W+'/mut_runs.json'))
runs={}
for wf,lst in (('ci',ci),('mut',mu)):
    for x in lst: runs[x['databaseId']]=dict(x,wf=wf)
jobmeta={}
for f in glob.glob(W+'/jobs/*.json'):
    rid=int(os.path.basename(f)[:-5])
    for j in json.load(open(f)): jobmeta[j['id']]=dict(j,run=rid)
PAT=re.compile(r'\[group (\d+)\] (ok |RED) (\S+) — (.*?) \(run=(\d+) pass=(\d+) fail=(\d+) skipped=(\d+),? ?(\d+)s?\)?')
PAT2=re.compile(r'\[group (\d+)\] (ok |RED) (\S+) — (.*)$')
obs=[]
for f in glob.glob(W+'/logs/*.txt'):
    jid=int(os.path.basename(f)[:-4]); jm=jobmeta.get(jid)
    if not jm: continue
    r=runs[jm['run']]
    for l in open(f):
        m=PAT2.search(l)
        if not m: continue
        why=m.group(4)
        c=re.search(r'run=(\d+) pass=(\d+) fail=(\d+) skipped=(\d+), (\d+)s',why)
        o=dict(run=jm['run'],wf=r['wf'],event=r['event'],sha=r['headSha'],branch=r.get('headBranch'),job=jm['name'],jid=jid,rig=m.group(3),ok=m.group(2).strip()=='ok',why=why,created=r['createdAt'])
        if c: o.update(run_n=int(c[1]),pass_n=int(c[2]),fail_n=int(c[3]),skip_n=int(c[4]),wall=int(c[5]))
        obs.append(o)
json.dump(obs,open(W+'/obs.json','w'))
print(len(obs), collections.Counter((o['wf'],o['ok']) for o in obs))
print(len({o['rig'] for o in obs}))
