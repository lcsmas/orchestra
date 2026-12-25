# PROTOTYPE, throwaway. Samples 100 real turn ends of parentless agents. The output holds PRIVATE text: never commit it.
import json,os,glob,random,subprocess,collections
OUT=os.environ['TMPDIR']+'/en-attente/sample.json'
MC='539d0a16-03ae-4149-91a6-30a46c189074'
EXCLUDE=set(os.environ.get('EXCLUDE','').split(','))  # intimate conversations stay out of the test
idx={}
for d in ('/home/lmas/.claude-mc/projects','/home/lmas/.claude-perso/projects'):
    for f in glob.glob(d+'/*/*.jsonl'): idx.setdefault(os.path.basename(f)[:-6],f)
ws=json.loads(subprocess.check_output(['orchestra','workspace','list','--json']))
ws=ws if isinstance(ws,list) else ws['workspaces']
def text(o):
    c=o['message']['content']
    return c if isinstance(c,str) else '\n'.join(x.get('text','') for x in c if x.get('type')=='text')
pool=[]
for w in ws:
    if w.get('parentId') or w.get('noAgent') or w['id']==os.environ.get('ORCHESTRA_WS_ID') or w['id'][:8] in EXCLUDE: continue
    f=idx.get(w.get('sdkSessionId'))
    if not f: continue
    prompt=None;last=None;tool=False;rows=[]
    def end(nxt):
        # a turn whose last act is a tool call did not end on a message
        if prompt and last and not tool and 'interrupted by user' not in nxt: rows.append(dict(ws=w['id'],name=w.get('spaceName') or w['name'],account='mc' if w.get('accountId')==MC else 'perso',at=last[0],prompt=prompt[-1500:],message=last[1],next=nxt[:600]))
    for l in open(f):
        try:o=json.loads(l)
        except ValueError: continue
        if o.get('isSidechain') or o.get('isMeta') or o.get('type') not in('user','assistant'): continue
        t=text(o)
        if o['type']=='user':
            if t.strip(): end(t); prompt,last,tool=t,None,False
        else:
            c=o['message']['content']
            if isinstance(c,list) and any(x.get('type')=='tool_use' for x in c): tool=True
            if t.strip(): last=(o.get('timestamp',''),t);tool=False
    end('')
    pool+=[r for r in rows if r['at']>='2026-11-25']
random.seed(7);random.shuffle(pool)
per={};out=[]
for r in pool:
    if per.get(r['ws'],0)>=4 or len(out)==100: continue
    per[r['ws']]=per.get(r['ws'],0)+1;r['id']=len(out)+1;out.append(r)
json.dump(out,open(OUT,'w'),ensure_ascii=False)
print(len(pool),'turn ends,',len(out),'kept from',len(per),'workspaces',collections.Counter(r['account'] for r in out))
