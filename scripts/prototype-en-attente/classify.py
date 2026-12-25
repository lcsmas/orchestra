# PROTOTYPE, throwaway. classify.py <model> <out-name> [n]: one CLI call per message, on the account of the message's agent.
import json,os,subprocess,sys,time
from concurrent.futures import ThreadPoolExecutor
D=os.environ['TMPDIR']+'/en-attente/';model,name=sys.argv[1:3]
SYS=open(os.path.dirname(os.path.abspath(__file__))+'/prompt.md').read()
SCHEMA=json.dumps({"type":"object","additionalProperties":False,"required":["verdict","sure","line"],"properties":{"verdict":{"type":"string","enum":["attend","termine"]},"sure":{"type":"boolean"},"line":{"type":"string"}}})
def one(r):
    env=dict(os.environ)
    if r['account']=='perso':
        env={k:v for k,v in env.items() if not k.startswith('ANTHROPIC_')};env['CLAUDE_CONFIG_DIR']='/home/lmas/.claude-perso'
    for k in list(env):
        if k.startswith('ORCHESTRA_') or k=='CLAUDECODE': env.pop(k)
    body=f"<human_message>\n{r['prompt']}\n</human_message>\n<agent_final_message>\n{r['message'][-6000:]}\n</agent_final_message>"
    t=time.time();p=None
    try:
        p=subprocess.run(['claude','-p','--model',model,'--effort','low','--tools','','--safe-mode','--strict-mcp-config','--no-session-persistence','--system-prompt',SYS,'--output-format','json','--json-schema',SCHEMA],input=body,capture_output=True,text=True,env=env,cwd=D,timeout=180)
        o=json.loads(p.stdout);v=o.get('structured_output') or json.loads(o['result'])
        return dict(id=r['id'],**v,cost=o.get('total_cost_usd'),usage={k:o['usage'].get(k) for k in('input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens')},s=round(time.time()-t,1),models=list(o.get('modelUsage',{})))
    except Exception as e: return dict(id=r['id'],error=repr(e)[:200]+' '+((p.stdout+p.stderr)[:400] if p else ''))
rows=json.load(open(D+'sample.json'))
if len(sys.argv)>3: rows=rows[:int(sys.argv[3])]
with ThreadPoolExecutor(6) as ex: res=list(ex.map(one,rows))
json.dump(res,open(D+name+'.json','w'),ensure_ascii=False)
ok=[r for r in res if 'error' not in r]
print(model,'ok',len(ok),'errors',[r for r in res if 'error' in r][:3])
print('attend',sum(r['verdict']=='attend' for r in ok),'unsure',sum(not r['sure'] for r in ok),'cost',sum(r['cost'] or 0 for r in ok),'median s',sorted(r['s'] for r in ok)[len(ok)//2] if ok else None, ok[:1])
