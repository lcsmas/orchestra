import json,re,subprocess,os,collections
W=os.environ['TMPDIR']+'/rc265'
os.chdir('/home/lmas/.orchestra/worktrees/orchestra-explo-calibrage-rigs-265-d00230e1')
d=json.load(open('.github/ci-rigs.json')); pk=json.load(open('package.json'))['scripts']
def sh(*a): return subprocess.run(a,capture_output=True,text=True).stdout
def files_of(cmd):
    fs=set(re.findall(r'(?:scripts|src|packages)/[\w./-]+\.(?:mjs|sh|ts|js)',cmd))
    fs={f for f in fs if 'refuse-real-runtime' not in f and 'each-arm' not in f and '.r2-register' not in f}
    # follow package.json script references 'pnpm run X'
    for m in re.findall(r'pnpm run ([\w:.-]+)',cmd):
        if m in pk and not m.startswith('build'): fs|=files_of(pk[m])
    return fs
out={}
for r in d['rigs']:
    cmd=pk.get(r['id']) or r['command']
    fs=sorted(f for f in files_of(cmd) if os.path.exists(f))
    # extra mutant companion files: <script>-mutants.mjs referencing
    rec={'files':fs,'cmd':cmd}
    if fs:
        log=sh('git','log','--format=%h\t%ad\t%s','--date=short','--',*fs).strip().splitlines()
        rec['n_commits']=len(log); rec['first']=log[-1].split('\t')[1] if log else None
        rec['n_since_1124']=sum(1 for l in log if l.split('\t')[1]>='2026-11-24')
        rec['log']=log[:400]
    out[r['id']]=rec
json.dump(out,open(W+'/gitdata.json','w'))
print(len(out), sum(1 for v in out.values() if not v['files']))
print([k for k,v in out.items() if not v['files']])
