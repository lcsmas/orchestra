import json,os,re
W=os.environ['TMPDIR']+'/rc265'
obs=json.load(open(W+'/obs.json'))
byjob={}
for o in obs: byjob.setdefault(o['jid'],{})[o['rig']]=o
for jid,rigs in byjob.items():
    pend=[]
    for l in open(f'{W}/logs/{jid}.txt'):
        l=l.rstrip('\n')
        m=re.search(r'\[group \d+\] (ok |RED) (\S+) — ',l)
        if m:
            o=rigs.get(m.group(2))
            if o is not None:
                o['surv']=[p for p in pend if ('UNEXPECTED' in p or ('SURVIVED' in p and 'equivalent, expected' not in p and not p.startswith('|')) or 'ANCHOR' in p)][:6]
                o['n_equiv']=sum(1 for p in pend if 'equivalent, expected' in p)
            pend=[]
        elif 'rig(s) selected' in l: pass
        else: pend.append(l)
json.dump(obs,open(W+'/obs2.json','w'))
