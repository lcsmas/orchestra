# PROTOTYPE, throwaway. Puts the sample and Haiku's verdicts in the review page (private: stays in $TMPDIR).
import json,os,random,collections
D=os.environ['TMPDIR']+'/en-attente/'
s,h,o=[{r['id']:r for r in json.load(open(D+n+'.json'))} for n in('sample','haiku','opus')]
hot=[i for i in s if h[i].get('verdict')=='attend' or o[i].get('verdict')=='attend' or not h[i].get('sure') or not o[i].get('sure')]
cold=[i for i in s if i not in hot]
random.seed(3);random.shuffle(hot);random.shuffle(cold)
rows=[dict(id=i,name=s[i]['name'],at=s[i]['at'],prompt=s[i]['prompt'],message=s[i]['message'],h={k:h[i].get(k) for k in('verdict','sure','line')}) for i in hot+cold]
open(D+'index.html','w').write(open(os.path.dirname(os.path.abspath(__file__))+'/page.html').read().replace('/*DATA*/',json.dumps(rows,ensure_ascii=False).replace('<','\\u003c')))
print('first',len(hot),'then',len(cold),collections.Counter((h[i].get('verdict'),o[i].get('verdict')) for i in s),'disagree',[i for i in s if h[i].get('verdict')!=o[i].get('verdict')],'errors',sum('error' in r for r in h.values()))
