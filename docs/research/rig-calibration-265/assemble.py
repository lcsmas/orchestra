import json,os,re,collections,statistics as st,glob
from datetime import datetime
W=os.environ['TMPDIR']+'/rc265'
REPO='/home/lmas/.orchestra/worktrees/orchestra-explo-calibrage-rigs-265-d00230e1'
S=json.load(open(W+'/summary.json')); M=S['meta']
rows=json.load(open(W+'/rows2.json'))
ci_runs=json.load(open(W+'/ci_runs.json'))
def dur(j):
    a=datetime.fromisoformat(j['started_at'].replace('Z','+00:00'));b=datetime.fromisoformat(j['completed_at'].replace('Z','+00:00'));return (b-a).total_seconds()/60
def rm(rid):
    f=f'{W}/jobs/{rid}.json'
    return sum(dur(j) for j in json.load(open(f)) if j['conclusion'] in('success','failure') and j.get('completed_at')) if os.path.exists(f) else None
prm=[rm(r['databaseId']) for r in ci_runs if r['event']=='pull_request' and r['conclusion'] in('success','failure')]
prm=[x for x in prm if x is not None]
pr_total=sum(prm); n_pr=len(prm)
mu_total=39135; n_mu=146
tbl1=open(W+'/tbl1.md').read(); tbl2=open(W+'/tbl2.md').read(); tbl3=open(W+'/tbl3.md').read()
ci=[r for r in rows.values() if r['cls']=='RUNS_IN_CI']
top=[rows[t[0]] for t in S['top']]
top_sum=sum(r['wall'] for r in top)/60
def link(rid): return f"[{rid}](https://github.com/lcsmas/orchestra/actions/runs/{rid})"
realtab=['| rig | run | event · head | red line | what it was (evidence) |','|---|---|---|---|---|']
EXPL={
 'test:fanout-record-mutants':'mutant **M28** survived (42 pass / 0 fail): a same-tree-rebase gap in `deliver`. [#674](https://github.com/lcsmas/orchestra/issues/674); fixed by a killing test in `a35379ba` / PR #678.',
 'test:fanout-run':'PR #779 (#771 ladder) red on 3 consecutive heads until `f05162e5` (`fanout-loop-judge.ts`: duplicate-agent = a spawn beside a LIVE implementer) + `687ca324` (arm). *Likely real* (the fix touched product code + judge, not only anchors); the rig exits 1 with 39/39 arms passing, so the exact trigger was not read from the log.',
 'test:fanout-run-mutants':'mutant **#708 R-B** survived: a lost assertion in the #723 test rewrite; restored in `fanout-plan.test.ts` by `c6deaa4a` (#738).',
 'test:fanout-run-mutants-3':'mutant **Rule 1** survived: the guard it mutated was unreachable dead code; removed by `968ac1be` (#704).',
 'test:fanout-run-mutants-4':'same lost assertion as `test:fanout-run-mutants` (#708 R-B), reported on the other part of the old 4-way split.',
 'test:fanout-switches':'PR #570 (#568) red on its first head (79/81); fix `85a70734` trimmed the always-read skill sentence to the 4,000-word budget (`verified-fanout-skill.ts`).',
}
for t in S['REAL']:
    i,rid,evn,sha,br,why=t
    realtab.append(f"| `{i}` | {link(rid)} | {evn} · `{sha}`{(' · '+br) if br else ''} | {why.replace('|','/')} | {EXPL.get(i,'')} |")
realtab='\n'.join(realtab)
icat=M['icat']
doc=f'''# Rig calibration (#265, scope: CI rigs and mutant rigs)

> Research output for [#265](https://github.com/lcsmas/orchestra/issues/265) — *Gate calibration report*, restricted to what `.github/ci-rigs.json` lists.
> Nothing was deleted or changed: this is a list for the human to decide from. Window: **2026-11-24 → 2026-12-09** (first `ci.yml` run → today), measured on `lcsmas/orchestra` at `{M['latest_sha']}`-era master.

## 1. Verdict

- **{len(rows)} rigs** in `ci-rigs.json`: {M['ci_n']} `RUNS_IN_CI` ({M['nNM']} non-mutant + {M['nM']} mutant) and {M['lo_n']} `LOCAL_ONLY`. By the substring `mutants` there are **{M['mut_sub']}** mutant rigs (the 91 of the brief); `isMutantRig` also counts the 2 `role-guard-matrix*` rigs = {M['mut_all']}.
- **Verdicts: KEEP {M['V']['KEEP']} · DROP {M['V']['DROP']} · UNKNOWN {M['V']['UNKNOWN']} · MERGE-INTO 0.** No MERGE-INTO survived the evidence test (§5): the only structural duplicates (`X` ↔ `X-mutants` pairs, shards) are cheap or are partitions of one rig.
- **In 15 days the rigs produced 5 distinct real catches** (3 survivors found by mutant rigs on master, 2 reds found by e2e rigs on PRs) — {len(S['REAL'])} red-run events in total, repeated by 12 `ci-mutants` issues. Everything else was noise (§4).
- **Cost of the mutant workflow: {mu_total:,} runner-min ({mu_total/60:,.0f} runner-hours) over {n_mu} finished runs in 14 days** (≈{mu_total/14/60:,.0f} runner-h/day); the latest full run (`{M['latest_sha']}`) took **{M['latest_m']:.0f} runner-min**. `mutants.yml` runs on **every push to master** ({M['ev']['push']} push-triggered runs), nightly ({M['ev']['schedule']}) and by dispatch ({M['ev']['workflow_dispatch']}).
- **Cost of `ci.yml`: {pr_total:,.0f} runner-min over {n_pr} finished PR runs.** The run is bimodal: **{M['n_full']} of {M['n_full']+M['n_sel']} PR runs since 11-27 ran every non-mutant rig** (median {M['pr_full_med']:.0f} runner-min), the other {M['n_sel']} ran a path selection (median {M['pr_sel_med']:.0f}).
- **Top savings if the DROPs are applied: −{M['sav_night']:.0f} runner-min per mutants run (= per night, = per master push)** of the {M['full_mut_wall']:.0f} min of mutant-rig wall; **−0 per PR** (no non-mutant rig earns a DROP on evidence). The top 10 drops alone are −{top_sum:.0f} min/run (§7).
- **Option outside the verdicts:** demoting the {M['unk_nm']} non-mutant UNKNOWN rigs (≥30 s, 0 real catch) from the PR path to nightly would save **~{M['optB_pr']:.0f} runner-min per PR** on average (§7).
- Evidence limit: rigs are almost never cited in commit messages (§8), and CI only exists since 11-24; before that only authoring-time hardening is visible. A 15-day window with 5 catches cannot prove a rig is useless — it proves what it cost for what it showed.

## 2. Method and sources

| Source | What was read | Used for |
|---|---|---|
| `gh run list/view` + job logs, `ci.yml` | {len(ci_runs)} runs, all failed jobs' logs, all 11 finished `workflow_dispatch` full runs, 40 sampled PR runs (every 2nd run since 11-27) = 1,002 job logs | cost per rig (the `[group N] ok <id> … Ns` line the runner prints for every rig), reds, how often a PR selects each rig |
| same, `mutants.yml` | 157 runs (all failed jobs + 14 green runs) | cost per mutant rig, red/survivor lines (`SURVIVED`, `UNEXPECTED`, `ANCHOR`) |
| `gh issue list --label ci-mutants` | 51 issues (#646 … #834), bodies + comments | verdict per run, cause when a human wrote one |
| `git log` (3,364 commits) | fix commits cited by those issues, PR commit lists between a red head and the next green head | classify a red as real / maintenance / env |
| `.github/ci-rigs.json`, `package.json` | `paths`, `command`, `wallSec`, driver scripts | overlap, estimates |
| `src/shared/ci-paths.ts` replayed on the 114 master pushes | which rigs a push's diff selects | how often a mutant rig's closure is really touched ("rel x/{M['NPATHS']}") |

**Cost** = median of the rig's own measured wall (`Ns` in the log), last-7-day samples when ≥2 exist, else all samples (`*` in the table); timeouts are kept (they are real minutes). It excludes per-job setup (install + bundles: median overhead measured at ~1 min per group job on full runs). Estimates from `ci-rigs.json` `wallSec` are shown in brackets: they sum to {M['est_full']:.0f} min vs **{M['full_nm_wall']+M['full_mut_wall']:.0f} min measured**.

**Real red** = a failing rig whose fix changed product behaviour or restored a lost test assertion (a mutant survived a gap), checked against the fix commit. **Noise** is anything else: `MAINT` (stale anchor / bundle name moved by a refactor), `ENV` (copied tree without `node_modules` / `build/`, dirty control), `TIMEOUT` (cap), `FLAKE` (rig timing, fixed in a later rig commit), `BRINGUP` (first CI run of #568), `REDPROOF` (deliberate red proof PRs), `CANCELLED` (NO RESULT).

**Not measured / not claimed:** the per-rig numbers before 11-24 (no CI), the ~4 days of runs older than the log window, token cost, and flakes that passed on re-run inside a job (the runner retries a dead compositor once and prints it, I did not count those).

## 3. What the rigs actually caught (complete list, 11-24 → 12-09)

{realtab}

Distinct defects: **M28** (record), **#708 R-B** (run), **Rule 1** (run), **fanout-switches word budget** (PR), **ladder duplicate-agent** (PR). The 12 `ci-mutants` issues that contain a survivor are re-reports of the first three, one per push until a fix landed.

Pre-CI, mutant rigs were used **at authoring time**: commits such as `c70e47f1` (pin the five unit-mutant survivors, #325), `16c88a04` / `8064489d` (#331), `0db9f4bd` (#257), `1d293ce5` (#294), `9d0eb827` (#287), `f11c3513` (T9), `fada47c0` (#330) and `1048135f` (a real popup bug "found by rebuilt-app mutant R16 surviving", #396) show the author/verifier running the mutant rig and pinning survivors **before merge**. That value does not depend on the rig running on every master push.

## 4. Noise ledger (what the rest of the red was)

`ci-mutants` issues by cause ({sum(icat.values())} issues): {', '.join(f"**{v}** {k}" for k,v in icat.items())}.

- **All 243 `NO RESULT` lines come from 5 issues (#828, #831–#834, 2026-12-09)**: runs cancelled by hand to free runners (their own comments say "Not a mutant finding"). `NO RESULT` carries no product signal, and `mutants.yml` opens an issue for a cancelled run.
- **Stale anchors** (`record`, `loop-skill`, `relaunch`, `role-guard-matrix`, `harness-amend`, `freeze-check`, `closeout`, `run-close`, `acceptance-forced`, `fanout-checks`, `release-receipt`): a refactor moved the line a mutant is anchored on. Since #665 (`scripts/ci/mutant-anchors.mjs`, in the PR `typecheck` job, seconds, no rig run) two of them were caught on the PR instead (`run-close-mutants` M36, `closeout-mutants`, both visible as `##[error]mutant anchor …` in the 11-28 logs): the anchor check already covers this class at ~0 cost.
- **ENV**: `build/` (bus-abi) or `node_modules` missing in the rig's scratch copy (#738–#740, #759–#763, #792–#802: fixed by `c6deaa4a`, `97792acd`, `13596d06`): the rig stayed red on master for 1–2 days per episode with an honest-looking verdict.
- **TIMEOUT**: `fanout-run-mutants-*` 20-min cap, `fanout-journal/audit-mutants` 45/60-min cap (split in #758), `fanout-contract-intent-mutants` and `fanout-plan-mutants` on the 12-09 full run.
- **FLAKE**: `test:pause-trap-recycle` red on 3 PR heads (11-25, 11-26, 12-01), fixed only on 12-06 by `aab8b5df` (rig timing). It is a PR-blocking rig.

## 5. Verdict rules (applied mechanically, in this order)

| Rule | Condition | Verdict |
|---|---|---|
| L1 | `LOCAL_ONLY` and the command is `refuse-real-runtime.mjs` (exit 3 by design) | DROP |
| L2 | `test:render`: an aggregate chain whose members are 5 CI rigs, already red locally | DROP |
| L3 | any other `LOCAL_ONLY` rig: never ran in CI, no cost or catch data | UNKNOWN |
| L4 | a real catch in the window (or a shard of the family that had one) | KEEP |
| L5 | CI-integrity rig (`rig-selftest`, `fixtures`, `native-manifest`, `release-*`) | KEEP |
| L6 | median ≤ 30 s: nothing worth saving | KEEP |
| L7 | mutant rig, > 30 s, 0 real catch, closure touched by ≥ 10 of the {M['NPATHS']} path-selectable master pushes (it *was* exercised) | DROP |
| L7b | same but touched by < 10 pushes (too rarely exercised) | UNKNOWN |
| L8 | non-mutant rig, > 30 s, 0 real catch, no proven overlap | UNKNOWN |

**DROP means "remove from the CI matrix"** (for mutant rigs: from the push/nightly `mutants.yml` matrix); the script stays in the repo for authoring-time use (§3). No `MERGE-INTO` verdict was issued: (a) `X` ↔ `X-mutants` pairs (18) share one driver and the mutants run starts with the base rig as its unmutated control, but 16 of the 18 base rigs cost ≤ 30 s (the two larger, `test:release-receipt` 70 s and `test:fanout-run` 50 s, are KEEP), so folding saves almost nothing; (b) `fanout-run/journal/audit-mutants-N`, `bloc-html-chrome-N`, `bloc-budget-N` are *partitions* of one rig, not overlaps; (c) selection twins (same import closure, e.g. `wiring`/`bus-notice`/`reparent-notice`, J≥0.95) are reported in the overlap column but import closure is not behavioural overlap, so I did not call them mergeable.

Overlap column legend: *pair* = same driver script as a sibling; *drives N unit test file(s)* = the driver itself runs unit tests that `pnpm test` also runs; *unit twin x/y* = x of the rig's y primary source files have a sibling `*.test.ts`; *selected together with* = same import closure (informational).

## 6. Per-rig tables

Columns: cost = median measured seconds (`n` samples, `*` = older layout samples, `[est]` = `ci-rigs.json` `wallSec`); exposure = `PR a/40` PR runs of the 40 sampled that ran it, `full b×` full dispatch runs, `mut c×` mutants runs, `rel d/{M['NPATHS']}` path-selectable master pushes whose diff touches its closure; reds = counts by class (real, maint, env, to = timeout, flake, bringup, redproof).

### 6.1 Non-mutant rigs that run in CI ({M['nNM']}), by cost

{tbl1}

### 6.2 Mutant rigs that run in CI ({M['nM']}), by cost

{tbl2}

### 6.3 `LOCAL_ONLY` rigs ({M['lo_n']}) — never ran in CI

{tbl3}

## 7. Totals if the DROP / MERGE verdicts are applied

| | per PR run | per nightly mutants run (= per master push) | per day at the observed rate |
|---|---|---|---|
| Measured today | non-mutant rigs: **{M['full_nm_wall']:.0f} min of rig wall** on a full run ({M['n_full']} of {M['n_full']+M['n_sel']} PR runs), ~{M['pr_sel_med']:.0f} runner-min when path-selected | **{M['full_mut_wall']:.0f} min of rig wall** (+ ~1 min setup × 8 jobs; latest full run {M['latest_m']:.0f} runner-min) | ~{n_mu and mu_total/14:,.0f} runner-min of mutants + ~{pr_total/14:,.0f} of PRs |
| DROP applied ({M['dropm']} CI mutant rigs, {M['dropn']} CI non-mutant; the other 8 DROPs are LOCAL_ONLY entries worth 0 CI min) | **−0** | **−{M['sav_night']:.0f} min** ({M['sav_night']/M['full_mut_wall']*100:.0f}% of mutant rig wall) | ≈ −{M['sav_night']*(M['ev']['push']+M['ev']['schedule'])/14:,.0f} runner-min (pushes + nightly only; dispatch runs not counted) |
| MERGE-INTO applied (0 rigs) | −0 | −0 | −0 |
| *Option B (not a verdict):* the {M['unk_nm']} non-mutant UNKNOWN rigs demoted from the PR path to nightly | **≈ −{M['optB_pr']:.0f} min** averaged over PR runs (full run: −{M['optB_full']:.0f}) | +{M['optB_full']:.0f} (they would run nightly instead) | — |

Rig wall is billed runner time minus setup; job count stays static (17 groups + 8 parts), so these are minutes saved, not jobs. If the DROP list is applied, `mutantParts` rebalances the 8 parts on the remaining `wallSec` values — which are stale (§8) — so refresh them first.

### Top 10 drops (by minutes saved per mutants run)

| # | rig | median s | closure touched (rel) | reds in window | why it is a drop |
|---|---|---|---|---|---|
''' 
for n,r in enumerate(top,1):
    doc+=f"| {n} | `{r['id']}` | {r['wall']:.0f} | {r['relpaths']}/{M['NPATHS']} | {', '.join(f'{k} {v}' for k,v in r['redc'].items()) or '0'} | 0 real catch in {r['mutruns']} runs while its closure was touched {r['relpaths']}× — {r['wall']/60:.0f} runner-min per run |\n"
doc+=f'''
Sum of the top 10: **{top_sum:.0f} runner-min per mutants run** ({top_sum/M['sav_night']*100:.0f}% of the full DROP saving). Eight of the ten are the `journal` / `audit` / `ladder` fanout-loop mutant rigs, which are also the ones that hit their time caps.\n\n**Regret risk, stated once:** all three mutant survivors of the window (`record` M28, `run` R-B and Rule 1) came from the *fanout-loop* family, the fastest-changing code in the repo; `journal` / `audit` / `ladder` / `contract-intent` belong to that same family, so they are the drops most likely to be missed. A softer reading of the same data is "nightly only, not on every master push" for that family (the 0-catch evidence stays the same, the push-triggered runs go away).

## 8. Structural observations (not rig verdicts, but they move the totals more than most verdicts)

1. **Every master push runs the whole mutant matrix.** {M['ev']['push']} pushes + {M['ev']['schedule']} nightly + {M['ev']['workflow_dispatch']} dispatches = {M['nmu']} runs in 14 days; {M['ncancel']} were cancelled. `concurrency.cancel-in-progress: false` means a superseded push still burns its ~{M['latest_m']:.0f} runner-min. Path-selecting the matrix would not help much today: **{M['NPUSH']-M['NPATHS']} of {M['NPUSH']} pushes select every rig** (a release `package.json` `version` bump counts as a shared file, as do `pathSets` edits), mean mutant minutes selected per push = 411 of 471.
2. **`ci.yml` full-selects most PRs**: {M['n_full']} of {M['n_full']+M['n_sel']} PR runs ran all {M['nNM']} non-mutant rigs. The reason is not logged (`group N: … selected (by path)`), but of the 20 full PR runs whose file list I could read, 18 touched `.github/ci-rigs.json` and/or `package.json`, and the replay of `selectRigs` on master reads a `pathSets` or `version` edit of those files as *shared* (`full`). That makes the non-mutant UNKNOWNs expensive per PR.
3. **About 27 CI rigs rebuild the bundles themselves** (`pnpm run build:bundles && …`, ~10 s each in the 11-25 log I read) although the group job's setup step already built them; 10 more re-run `build:cli`. ≈ 5–6 runner-min per full run, no verdict needed.
4. **`wallSec` drift**: estimates sum to {M['est_full']:.0f} min, measurement to {M['full_nm_wall']+M['full_mut_wall']:.0f}; worst: `fanout-ladder-mutants` 900 → 1,844 s, the 8 `fanout-run-mutants-N` 480 → ~1,050 s each. The group/part balancing and the `timeoutMin` caps are built on those numbers.
5. **Evidence gap in git**: commits cite tickets, not rigs. A strict search (rig id or driver file name + "caught by / survived / went red …") finds a citation for only 15 rigs, all generic. Hence per-rig evidence comes from CI logs and `ci-mutants` issues only; anything before 11-24 (verifier gates in Ledger comments) is not mined here.
6. **`test:render`** (LOCAL_ONLY) is already red locally (`queue-tray-render-smoke` TypeError) and chains `wiring`, `pause-ui-render`, `memcap-render`, `memory-cap-row-render`, `watchers-strip-render`, which also run as separate CI rigs.

## 9. Reproduction

`docs/research/rig-calibration-265/` holds the collector and parser scripts (they expect a scratch dir in `$TMPDIR/rc265`) and `rigs.json`, the per-rig numbers behind every table row (cost samples, exposure, reds with run ids, verdict + rule). Re-run: `collect.py meta|fail|succ` → `parse.py` → `attach.py` → `gitdata.py` → `rows.py` → `sel2.mjs` → `gen.py` → `gen_md.py` → `assemble.py`.
'''
os.makedirs(REPO+'/docs/research/rig-calibration-265',exist_ok=True)
open(REPO+'/docs/research/rig-calibration-265.md','w').write(doc)
# data
slim={i:{k:v for k,v in r.items() if k not in ('files','cmd')} for i,r in rows.items()}
json.dump(slim,open(REPO+'/docs/research/rig-calibration-265/rigs.json','w'),indent=0)
for f in ['collect.py','parse.py','attach.py','gitdata.py','rows.py','sel2.mjs','gen.py','gen_md.py','assemble.py']:
    open(f'{REPO}/docs/research/rig-calibration-265/{f}','w').write(open(f'{W}/{f}').read())
print(len(doc), pr_total, n_pr)
