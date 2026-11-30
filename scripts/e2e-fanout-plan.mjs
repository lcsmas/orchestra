#!/usr/bin/env node
// #604 rig (spec #601, ledger #613) — the plan step of the Boucle: every clause of the plan check, the single-use agent's host op, the submit (one retry, twice = the run does not start) and
// the no-decision-after-plan rule MUTATED in a scratch copy of src/; the three test files (and, for a mutant that lives in the CLI, the BUILT cli.js rebuilt in the scratch) must go RED.
// Light: no Electron, no network, no tokens; the scratch copy lives under $TMPDIR; the repo is never written.
//   node scripts/e2e-fanout-plan.mjs            control: the unpatched copy must be GREEN (0 fail, 0 skipped)
//   node scripts/e2e-fanout-plan.mjs --mutants  each mutant (exact string, must occur ONCE in its file — else REFUSED as stale) must be KILLED (≥1 test FAILs)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpBase = process.env.TMPDIR || os.tmpdir();
const scratch = fs.mkdtempSync(path.join(tmpBase, 'fanout-plan-rig-'));
if (!path.resolve(scratch).startsWith(path.resolve(tmpBase) + path.sep)) throw new Error(`refusing scratch outside ${tmpBase}`);
fs.cpSync(path.join(ROOT, 'src'), path.join(scratch, 'src'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'vite.cli.config.ts'), path.join(scratch, 'vite.cli.config.ts'));
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(scratch, 'package.json'));
fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(scratch, 'node_modules'), 'dir');
const UNIT = ['src/shared/fanout-plan.test.ts', 'src/cli/fanout-plan.test.ts', 'src/shared/fanout-plan-tree.test.ts', 'src/shared/fanout-state-migrate.test.ts'].map((f) => path.join(scratch, f));
const CLI_TEST = [path.join(scratch, 'src/cli/fanout-plan-cli.test.ts')];
const CLI_JS = path.join(scratch, 'dist-electron', 'cli.js');

function build() { // the scratch's own cli.js: a rig on a stale or absent bundle proves nothing
  fs.rmSync(path.join(scratch, 'dist-electron'), { recursive: true, force: true });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'vite.cli.config.ts'], { cwd: scratch, encoding: 'utf8', timeout: 240_000 });
  if (r.status !== 0 || !fs.existsSync(CLI_JS)) { console.error(`${r.stdout}\n${r.stderr}`); throw new Error('the scratch cli.js did not build'); }
}
function run(files) {
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', ...files], { cwd: scratch, encoding: 'utf8', timeout: 300_000, env: { ...process.env, TMPDIR: tmpBase, ORCHESTRA_TEST_CLI: CLI_JS } });
  const out = `${r.stdout}\n${r.stderr}`;
  const n = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(out)?.[1] ?? NaN);
  return { pass: n('pass'), fail: n('fail'), skipped: n('skipped'), tests: n('tests'), out };
}

// [name, file, from, to, cli?] — `from` must occur exactly once in `file`; `cli` = the mutant lives in what the BUILT CLI bundles: rebuild and run the CLI test.
const P = 'src/shared/fanout-plan.ts';
const PH = 'src/shared/fanout-plan-host.ts';
const PB = 'src/shared/fanout-plan-brief.ts';
const PT = 'src/shared/fanout-plan-tree.ts';
const SC = 'src/shared/fanout-plan-schema.ts';
const SM = 'src/shared/fanout-state-migrate.ts';
const C = 'src/cli/fanout-plan.ts';
const H = 'src/shared/fanout-acceptance-host.ts';
const S = 'src/shared/fanout-state.ts';
const X = 'src/cli/index.ts';
const mutants = [
  // the check
  ['check: a ticket missing from the plan is not reported', P, "for (const id of want) if (!seen.has(id)) reasons.push", "for (const id of want) if (false as boolean) reasons.push"],
  ['check: a duplicate ticket is not reported', P, "if (n > 1) reasons.push", "if (n > 99) reasons.push"],
  ['check: a cycle is not reported', P, "if (cycle) reasons.push", "if (false as boolean && cycle) reasons.push"],
  ['check: the cycle search never closes a loop', P, "if (mark.get(id) === 1) return [...chain.slice(chain.indexOf(id)), id];", "if (mark.get(id) === 1) return null;"],
  ['check: a self-dependency is accepted', P, "if (d === t.id) reasons.push", "if (false as boolean) reasons.push"],
  // #682: kind + shape per name, a contract (or a declaration) per dependency
  ['pair: a dependency with no contract and no declaration is accepted', P, "if (!sharesContract(plan, a, b) && !declared.has(label)) reasons.push", "if (false as boolean) reasons.push"],
  ['pair: a declaration that is no dependency is accepted', P, "if (!pr) reasons.push({ code: 'plan-no-shared-bad',", "if (!pr) void ({ code: 'plan-no-shared-bad',"],
  ['pair: a declaration a contract contradicts is accepted', P, "else if (sharesContract(plan, pr[0], pr[1])) reasons.push", "else if (false as boolean) reasons.push"],
  ['pair: a declaration holds in one order only', P, "else declared.add(`${pr[0]}-${pr[1]}`), declared.add(`${pr[1]}-${pr[0]}`);", "else declared.add(`${pr[0]}-${pr[1]}`);"],
  ['pair: a contract covers only its owner and consumers pair', P, "return m.includes(a) && m.includes(b); });", "return c.owner === a && c.consumers.includes(b); });"],
  ['apply: noSharedBehaviour is not recorded', P, "if (plan.noSharedBehaviour?.length) st = { ...st, noSharedBehaviour:", "if (false as boolean) st = { ...st, noSharedBehaviour:"],
  ['hash: noSharedBehaviour is not in the hash', P, "...(plan.noSharedBehaviour?.length ? { noSharedBehaviour: plan.noSharedBehaviour } : {}) };\n  return createHash", "};\n  return createHash"],
  ['brief: no filled contract example', PB, "'A filled contract (a behaviour one ticket owns and another relies on):',", "'',"],
  ['brief: it does not tell the agent to read the code', PB, "THEN READ THE CODE the tickets name", "THEN"],
  ['brief: the checkout paths are not rendered', PB, "...opts.checkouts.map((c) => `- ${c.repo} → ${c.path}`)]", "]"],
  ['host: the repos are not checked out before the spawn', PH, "checkouts = await deps.checkouts({ run, repos, target });", "checkouts = [];"],
  ['host: a failed checkout still spawns', PH, "settle(null); return refusal('plan-checkout-failed'", "void 0; void refusal('plan-checkout-failed'"],
  ['host: the extra repos are not read', PH, "const repos = [...new Set([...(repo ? [repo as string] : []), ...alsoRepos])];", "const repos = [...(repo ? [repo as string] : [])];"],
  ['host: a bad repo slug reaches the brief', PH, "if (badRepo !== undefined) return refusal('plan-bad-repo'", "if (false as boolean) return refusal('plan-bad-repo'"],
  ['check: text that is not JSON is reported as free text', P, "catch (e) { return { plan: null, reasons: [{ code: 'plan-bad-json', detail: `not JSON:", "catch (e) { return { plan: null, reasons: [{ code: 'plan-free-text', detail: `not JSON:"],
  // recording
  ['apply: the marker is not set', P, "return { ...st, loopPlan: { at: now, hash, attempts }, updatedAt: now };", "return { ...st, updatedAt: now };"],
  ['apply: the attempts are not kept', P, "loopPlan: { at: now, hash, attempts }", "loopPlan: { at: now, hash, attempts: 1 }"],
  ['apply: the dependencies are not recorded', P, "for (const t of plan.tickets) st = applyTicketPatchCore(st, t.id, { dependsOn: t.dependsOn }, now);", "for (const t of plan.tickets) st = st;"],
  ['apply: the specs are not recorded', P, "{ dependsOn: [], spec: t.spec }", "{ dependsOn: [] }"],
  ['apply: the plan is not declared (setPlan skipped)', P, "let st = setPlan(state, ids, 'declare', now);", "let st = state;"],
  ['apply: a plan that fails the check is recorded', P, "if (!checked.ok) throw new SeatRefusal('plan-invalid'", "if (false as boolean) throw new SeatRefusal('plan-invalid'"],
  ['apply: another plan overwrites the first', P, "    throw new SeatRefusal('plan-already-applied',", "    return state; throw new SeatRefusal('plan-already-applied',"],
  ['apply: the same plan twice is refused (not idempotent)', P, "if (state.loopPlan.hash === hash) return state;", "if (false as boolean) return state;"],
  ['state: a run decision is accepted after the plan', S, "if (st.loopPlan) throw new SeatRefusal('decision-after-plan'", "if (false as boolean) throw new SeatRefusal('decision-after-plan'"],
  ['state: a loopPlan with a bad hash loads', S, "if (typeof v.hash !== 'string' || !SHA256.test(v.hash)) throw new FanoutStateError('loopPlan.hash", "if (false as boolean) throw new FanoutStateError('loopPlan.hash"],
  ['state: a loopPlan with an unknown field loads', S, "refuseUnknown(v, new Set(['at', 'hash', 'attempts']), 'loopPlan');", ""],
  ['state: the loopPlan is dropped when the state is read', S, "...(raw.loopPlan !== undefined ? { loopPlan: loopPlanOf(raw.loopPlan) } : {}),", ""],
  ['apply: a plan is applied to a run that already spawned', P, "if (locked) throw new SeatRefusal('plan-after-spawn'", "if (false as boolean) throw new SeatRefusal('plan-after-spawn'"],
  ['host: applyPlanText ignores a bad shape', PH, "try { ids = parsePlan(i.text).tickets.map((t) => t.id); } catch (e) { if (e instanceof PlanError) return { ok: false, reasons: e.reasons }; throw e; }", "ids = [];"],
  ['check: an empty plan is ok', P, "if (!plan.tickets.length) reasons.push({ code: 'plan-ticket-missing'", "if (false as boolean) reasons.push({ code: 'plan-ticket-missing'"],
  ['apply: a decision written before the plan survives it', P, "if (state.decisions?.length) throw new SeatRefusal('plan-after-decision'", "if (false as boolean) throw new SeatRefusal('plan-after-decision'"],
  ['apply: a remembered refusal does not stop a plan', P, "if (state.planRefusal) throw new SeatRefusal(state.planRefusal.code", "if (false as boolean) throw new SeatRefusal('plan-invalid'"],
  ['start: `fanout start` ignores a plan step that ended without a plan', 'src/shared/fanout-start.ts', "if (state.planRefusal) return new SeatRefusal(", "if (false as boolean) return new SeatRefusal("],
  ['state: the final refusal is not remembered', PH, "return final ? { ...cur, planRefusal:", "return false ? { ...cur, planRefusal:"],
  ['state: an unrecordable plan is not remembered', PH, "return { ...cur, planRefusal: { at: i.now, code: 'plan-apply-failed', detail: msg }, updatedAt: i.now };", "return cur;"],
  ['submit: the remembered refusal is not read (deleting the record reopens the step)', PH, "if (cur.planRefusal) throw new SeatRefusal(cur.planRefusal.code, `the plan step of run ${run} ended", "if (false as boolean) throw new SeatRefusal(cur.planRefusal.code, `the plan step of run ${run} ended"],
  ['host: the remembered refusal is not read (a new agent is spawned)', PH, "if (cur.planRefusal) { early = refusal(", "if (false as boolean) { early = refusal("],
  ['submit: an apply failure is swallowed (the agent is told nothing)', PH, "if (failure) throw failure;", "void failure;"],
  ['cli: the remembered refusal is not seen by the verb', C, "if (st?.planRefusal) return { code: 2,", "if (false as boolean) return { code: 2,"],
  ['M1: the host renders text from a ticket "id"', PH, "const badId = tickets.find((t) => !TICKET_ID.test(t));", "const badId = undefined as string | undefined;"],
  ['M1: the verb renders text from a ticket "id"', C, "const badId = tickets.find((t) => !TICKET_ID.test(t));", "const badId = undefined as string | undefined;"],
  // the submit
  ['submit: a second refusal does not end the run', PH, "const final = n >= PLAN_MAX_SUBMISSIONS;", "const final = n >= 99;"],
  ['submit: the first refusal ends the run (no correction round)', PH, "export const PLAN_MAX_SUBMISSIONS = 1 + PLAN_CORRECTION_ROUNDS;", "export const PLAN_MAX_SUBMISSIONS = 1;"],
  ['#720 rounds: one correction round only (it was 1)', PH, "export const PLAN_CORRECTION_ROUNDS = 3;", "export const PLAN_CORRECTION_ROUNDS = 1;"],
  ['#720 rounds: the run does not end after round 3 (a 5th submission is read)', PH, "export const PLAN_MAX_SUBMISSIONS = 1 + PLAN_CORRECTION_ROUNDS;", "export const PLAN_MAX_SUBMISSIONS = 2 + PLAN_CORRECTION_ROUNDS;"],
  ['#720 rounds: the refusal does not say how many rounds are left', PH, "left = PLAN_CORRECTION_ROUNDS - used + 1;", "left = 0;"],
  ['#720 rounds: the refusal does not number the round', PH, "fix ONLY the lines below and submit again: correction round ${used} of ${PLAN_CORRECTION_ROUNDS}", "fix the lines below and submit again: attempt ${used} of ${PLAN_CORRECTION_ROUNDS}"],
  ['submit: any caller submits', PH, "if (!i.caller || !sc.agent?.id || i.caller !== sc.agent.id) throw", "if (false as boolean) throw"],
  ['submit: an unrecorded agent id lets anyone in', PH, "if (!i.caller || !sc.agent?.id || i.caller !== sc.agent.id) throw", "if (!i.caller || (sc.agent?.id && i.caller !== sc.agent.id)) throw"],
  ['submit: a second plan after an accepted one is not refused', PH, "if (cur.loopPlan) throw new SeatRefusal('plan-closed'", "if (false as boolean) throw new SeatRefusal('plan-closed'"],
  ['submit: a submission with no request is read', PH, "if (!sc) throw new SeatRefusal('plan-not-requested'", "if (false as boolean) throw new SeatRefusal('plan-not-requested'"],
  ['submit: the agent is not told it is done', PH, "You are done: end your session now, write nothing else.", "Carry on."],
  ['submit: the reasons are not listed', PH, "Reasons:\\n${reasonsText(r.reasons)}\\nYou are done: end your session.", "Reasons:\\nYou are done: end your session."],
  // the host op
  ['host: any caller asks for a plan', PH, "if (!caller || caller !== run || !deps.vouches || !deps.vouches(caller, str(input.key))) return refusal(", "if (false as boolean) return refusal("],
  ['host: the key is not checked', PH, "|| !deps.vouches || !deps.vouches(caller, str(input.key))) return refusal(", "|| !deps.vouches) return refusal("],
  ['host: seatRecords=off is accepted', PH, "if (!seatRecordsOn(cur)) { early = refusal('seat-records-off'", "if (false as boolean) { early = refusal('seat-records-off'"],
  ['host: a call with no tickets spawns an agent', PH, "if (!tickets.length) return refusal('plan-no-tickets'", "if (false as boolean) return refusal('plan-no-tickets'"],
  ['host: the claim is not recorded before the spawn (two concurrent calls spawn two agents)', PH, "agent: { id: null, name, at: now }, spawns:", "agent: null, spawns:"],
  ['host: a live agent is not adopted (a second one is spawned)', PH, "if (live(a.id)) return { action: 'adopt', id: a.id };", "if (live(a.id)) return { action: 'respawn' };"],
  ['host: a dead agent is replaced without limit', PH, "export const PLAN_MAX_SPAWNS = 2;", "export const PLAN_MAX_SPAWNS = 99;"],
  ['host: a dead agent is never replaced', PH, "return sc.spawns >= PLAN_MAX_SPAWNS ? { action: 'refuse', refusal: 'plan-agent-dead', detail: `the plan agent ${a.name} (${a.id}) died", "return true ? { action: 'refuse', refusal: 'plan-agent-dead', detail: `the plan agent ${a.name} (${a.id}) died"],
  ['host: the ticket list may change after the request', PH, "if (!same) return { action: 'refuse', refusal: 'plan-tickets-changed'", "if (false as boolean) return { action: 'refuse', refusal: 'plan-tickets-changed'"],
  ['host: the brief is not the rendered one', PH, "task = renderPlanBrief(tickets, { run, checkouts });", "task = String(input.task ?? '');"],
  ['host: the agent is not a child of the coordinator', PH, "const parent = deps.isWorkspace(run) ? run : caller;", "const parent = undefined as unknown as string;"],
  ['host: a run holding a decision still gets a plan agent (the refusal comes too late)', PH, "if (cur.decisions?.length) { early = refusal('plan-after-decision'", "if (false as boolean) { early = refusal('plan-after-decision'"],
  ['cli: a run holding a decision still asks the host', C, "if (state.decisions?.length) throw new SeatRefusal('plan-after-decision'", "if (false as boolean) throw new SeatRefusal('plan-after-decision'"],
  ['host: a run that already spawned is asked for a plan', PH, "if (locked) { early = refusal('plan-after-spawn'", "if (false as boolean) { early = refusal('plan-after-spawn'"],
  ['host: a taken-over claim is overwritten by the late spawn', PH, "if (!sc || sc.agent?.id !== null || sc.agent.at !== now) { mine = false; return cur as FanoutState; }", "if (!sc) { mine = false; return cur as FanoutState; }"],
  ['submit: an apply failure is not recorded (the coordinator waits out its timeout)', PH, "writePlanSidecar(i.home, run, { ...sc, outcome: 'failed', failure: msg });", "void msg;"],
  ['host: a failed spawn stays claimed', PH, "{ ...sc, agent: null, spawns: Math.max(0, sc.spawns - 1) }", "{ ...sc }"],
  ['host: a failed spawn is reported as ok', PH, "if (!res.ok || !res.id) { const error", "if (false as boolean) { const error"],
  ['host: an accepted plan spawns another agent', PH, "if (cur.loopPlan) { adopted = { action: 'accepted', id: null }; return cur; }", ""],
  ['host: the route does not dispatch op plan', H, "if (input.op === 'plan') return await dispatchPlan(input, deps);", "if (input.op === 'plan-off') return await dispatchPlan(input, deps);"],
  ['brief: the agent is not named explo-plan-<run8>', PB, "export const PLAN_AGENT_PREFIX = 'explo-plan-';", "export const PLAN_AGENT_PREFIX = 'plan-';"],
  ['brief: the run id is not cut to 8', PB, ".slice(0, 8);\n  return `${PLAN_AGENT_PREFIX}", ".slice(0, 20);\n  return `${PLAN_AGENT_PREFIX}"],
  ['brief: a ticket is not listed', PB, "...tickets.map((id) => `- ${id}`),", "...tickets.slice(1).map((id) => `- ${id}`),"],
  ['brief: it does not say to copy the tickets\' own dependencies', PB, "dependsOn is what the tickets themselves declare", "dependsOn is what you think best"],
  ['brief: it does not name the submit command with the run', PB, "return `orchestra fanout plan submit <file> --run ${run}`;", "return `orchestra fanout plan submit <file>`;"],
  ['brief: it does not tell an explorer how to write the file', PB, "'Write the file under $TMPDIR (scratch only: your role edits no repository file", "'Write the file"],
  // #720 (second ask): ticket-id case, kind plural / alias, emitter #L42, version "1"
  ['#720 case: a ticket id in another case is never rewritten', P, "    if (m.length !== 1) return x;\n", "    return x;\n"],
  ['#720 case: an id matching two of the run\'s ids by case is guessed (the first)', P, "if (m.length !== 1) return x;", "if (m.length < 1) return x;"],
  ['#720 case: the dependsOn lists are not fixed', P, "dependsOn: t.dependsOn.map((d, j) => fix(d, `tickets[${i}].dependsOn[${j}]`))", "dependsOn: t.dependsOn"],
  ['#720 case: the interface keys are not fixed', P, "[fix(k, `interfaces.${k}`) as string, x]", "[k, x]"],
  ['#720 case: the contract owner is not fixed', P, "{ owner: fix(c.owner, `contracts[${i}].owner`) }", "{ owner: c.owner }"],
  ['#720 case: an exact match is rewritten too', P, "if (typeof x !== 'string' || ticketIds.includes(x.trim())) return x;", "if (typeof x !== 'string') return x;"],
  ['brief: it does not tell the agent to submit again, up to 3 rounds', PB, "fix it, submit again, up to 3 correction rounds. A refusal after the 3rd ends the run.", "fix it."],
  // #720: a `where` / an emitter the agent obviously meant is read, not refused on its wording
  ['#720 log: the typed event is not journaled', PH, "if (!n.length) return;\n  journalFromVerb", "return;\n  journalFromVerb"],
  ['#720 log: the sidecar forgets what the accepted plan normalised', PH, "ok: true, reasons: [], ...(result!.normalised.length ? { normalised: result!.normalised } : {}) }], outcome: 'accepted' });", "ok: true, reasons: [] }], outcome: 'accepted' });"],
  ['#720 log: the coordinator verb prints no normalisation line', C, "return accepted(st, note + normNote() + await release());", "return accepted(st, note + await release());"],
  // the verb
  ['cli: the caller is the bare env id', C, "const caller = (deps.vouchedCaller ?? '').trim(); // the HOST-vouched id (index.ts), never the bare env", "const caller = (deps.vouchedCaller ?? deps.env.ORCHESTRA_WS_ID ?? '').trim();", true],
  ['cli: the submitter is the bare env id', C, "const caller = (deps.vouchedCaller ?? '').trim() || null; // the HOST-vouched id, null = nobody", "const caller = (deps.vouchedCaller ?? deps.env.ORCHESTRA_WS_ID ?? '').trim() || null;", true],
  ['cli: the session key is not sent to the host', C, "key: deps.env.ORCHESTRA_SESSION_KEY?.trim() || undefined, tickets", "key: undefined, tickets"],
  ['cli: a dead agent is never re-asked', C, "if (nowMs() - lastAsk >= recheckMs) {", "if (false as boolean) {"],
  ['cli: a timeout exits 0', C, "return { code: 1, stdout: '', stderr: `${note}no accepted plan after", "return { code: 0, stdout: '', stderr: `${note}no accepted plan after"],
  ['cli: --print asks the host', C, "if (p.bools.has('--print')) return", "if (false as boolean) return"],
  ['cli: seatRecords=off is not refused', C, "if (!seatRecordsOn(state)) throw new SeatRefusal('seat-records-off'", "if (false as boolean) throw new SeatRefusal('seat-records-off'"],
  ['cli: --run is optional for the agent (its own id would be the run)', C, "if (!run) throw new FanoutStateError('--run <id> is required", "if (false as boolean) throw new FanoutStateError('--run <id> is required"],
  ['cli: plan is not routed', X, "if (args[0] === 'plan') { // #604", "if (args[0] === 'plan-off') { // #604", true],
  ['cli: plan is not settled with the host', X, "if (!noHost) await settleHostIdentity();", "if (false as boolean) await settleHostIdentity();", true],
  ['cli: an unvouched host is trusted', X, "fanoutDeps.vouchedCaller = !noHost && hostIdentity?.source === 'host' ?", "fanoutDeps.vouchedCaller = !noHost ?", true],
  ['cli: --help asks the host', X, "const noHost = args.includes('--help') || args.includes('-h') || args.includes('--print');", "const noHost = false;", true],
  ['cli: the host call has no key', X, "const pr = await runPlan(args.slice(1), fanoutDeps, (body) => request('/fanoutAcceptance', body, { timeoutMs: 180_000 }));", "const pr = await runPlan(args.slice(1), fanoutDeps, (body) => request('/fanoutAcceptance', { ...body, key: undefined }, { timeoutMs: 180_000 }));", true],
  // #723 — the plan is a strict OBJECT: the shape (one schema), then the meaning (pure functions over the plan + the run's tickets + a snapshot of the base tree)
  ['#723 shape: an unknown key at the top of the plan is accepted', P, "export const PlanSchema = z.strictObject({", "export const PlanSchema = z.object({"],
  ['#723 shape: an unknown key on a ticket is accepted', P, "export const PlanTicketSchema = z.strictObject({", "export const PlanTicketSchema = z.object({"],
  ['#723 shape: an unknown key on a contract is accepted', P, "export const PlanContractSchema = z.strictObject({", "export const PlanContractSchema = z.object({"],
  ['#723 shape: an unknown key on an interface entry is accepted', SC, "export const InterfaceEntrySchema = z.strictObject({", "export const InterfaceEntrySchema = z.object({"],
  ['#723 shape: an unknown key on a where is accepted', SC, "export const InterfaceWhereSchema = z.strictObject({", "export const InterfaceWhereSchema = z.object({"],
  ['#723 shape: an unknown key on a state trigger is accepted', SC, "z.strictObject({ kind: z.literal('state'),", "z.object({ kind: z.literal('state'),"],
  ['#723 shape: an unknown key on an emitter is accepted', SC, "export const EmitterSchema = z.strictObject({", "export const EmitterSchema = z.object({"],
  ['#723 shape: any word is a kind', SC, "kind: z.enum(INTERFACE_KINDS)", "kind: z.string()"],
  ['#723 shape: a placeholder (tbd) is a name', SC, ".refine((n) => isExactName(n),", ".refine(() => true,"],
  ['#723 shape: filler (TBD) is a shape', SC, ".refine(isShapeText,", ".refine(() => true,"],
  ['#723 shape: an absolute path is a repo path', SC, "export const REPO_PATH_RE = /^(?!\\/)(?!.*(?:^|\\/)\\.{1,2}(?:\\/|$))", "export const REPO_PATH_RE = /^(?!.*(?:^|\\/)\\.{1,2}(?:\\/|$))"],
  ['#723 shape: a `..` segment is a repo path', SC, "(?!\\/)(?!.*(?:^|\\/)\\.{1,2}(?:\\/|$))(?!.*\\/\\/)", "(?!\\/)(?!.*\\/\\/)"],
  ['#723 shape: a read symbol may be a pattern with a space', SC, ".regex(/^[^\\s\\x00-\\x1f\\x7f]+$/, { message: 'must be ONE literal symbol (an identifier, a column, a path:line): no space, not a pattern' })", ""],
  ['#723 shape: an event trigger may list no emitter', SC, "emitters: z.array(EmitterSchema).min(minEmitters)", "emitters: z.array(EmitterSchema).min(0)"],
  ['#723 shape: an emitter line may be 0', SC, "line: z.number().int().min(1).max(LINE_MAX)", "line: z.number().int().max(LINE_MAX)"],
  ['#723 shape: the JSON Schema is not the one of the check', P, "z.toJSONSchema(PlanSchema) as Record<string, unknown>", "z.toJSONSchema(z.object({})) as Record<string, unknown>"],
  ['#723 shape: the brief embeds no schema', PB, "    '```json',\n    planJsonSchemaText(),", "    '```json',\n    '{}',"],
  ['#723 shape: a shape reason does not lead the refusal', P, "const all = [...shape.reasons, ...meaning];", "const all = [...meaning, ...shape.reasons];"],
  ['#723 shape: a plan that fails the shape is not judged for its meaning at all', P, "const meaning = shape.plan ? checkPlan(shape.plan, ctx).reasons : shape.salvage ? checkPlan(shape.salvage.plan, ctx, shape.salvage).reasons : [];", "const meaning = shape.plan ? checkPlan(shape.plan, ctx).reasons : [];"],
  ['#723 shape: a damaged ticket list is judged for what it lacks', P, "...(scope.ticketsOk ? checkTickets(plan, ctx) : []),", "...checkTickets(plan, ctx),"],
  ['#723 shape: a damaged interface owner is told it has no interface', P, "if (scope.badOwners.has(d) || Object.hasOwn(plan.interfaces, d)) continue;", "if (Object.hasOwn(plan.interfaces, d)) continue;"],
  ['#723 shape: the old text form is read (a string interface is wrapped)', P, "const r = PlanSchema.safeParse(v);", "const r = PlanSchema.safeParse(isObj(v.interfaces) ? { ...v, interfaces: Object.fromEntries(Object.entries(v.interfaces).map(([k, x]) => [k, typeof x === 'string' ? [] : x])) } : v);"],
  // tickets
  ['#723 tickets: a ticket unknown to the run is not reported', P, "if (!want.includes(t.id)) reasons.push({ code: 'plan-ticket-unknown', path: `tickets[${i}].id`", "if (false as boolean) reasons.push({ code: 'plan-ticket-unknown', path: `tickets[${i}].id`"],
  ['#723 tickets: a dependency outside the plan is accepted', P, "else if (!known.has(d)) reasons.push({ code: 'plan-bad-dependency'", "else if (false as boolean) reasons.push({ code: 'plan-bad-dependency'"],
  ['#723 tickets: a specText shorter than its title is accepted', P, "if (t.specText.trim().length < t.title.length) reasons.push", "if (false as boolean) reasons.push"],
  ['#723 tickets: the checks of the tickets are not run', P, "...(scope.ticketsOk ? checkTickets(plan, ctx) : []),\n    ...checkInterfaces", "...checkInterfaces"],
  // interfaces
  ['#723 interfaces: an owner that is no ticket is accepted', P, "if (!known.has(owner)) reasons.push({ code: 'plan-ticket-unknown', path: `interfaces.${owner}`", "if (false as boolean) reasons.push({ code: 'plan-ticket-unknown', path: `interfaces.${owner}`"],
  ['#723 interfaces: a name twice for one owner is accepted', P, "if (first !== undefined) reasons.push({ code: 'plan-interface-duplicate-name'", "if (false as boolean) reasons.push({ code: 'plan-interface-duplicate-name'"],
  ['#723 interfaces: names are unique across owners (not per owner)', P, "const at = new Map<string, number>();", "const at = ((globalThis as Record<string, unknown>).__names ??= new Map<string, number>()) as Map<string, number>;"],
  ['#723 interfaces: a depended-on ticket with no interface is accepted', P, "if (scope.badOwners.has(d) || Object.hasOwn(plan.interfaces, d)) continue;", "continue;"],
  ['#723 interfaces: an inherited member name reads as an interface', P, "Object.hasOwn(plan.interfaces, d)) continue;", "(d in plan.interfaces)) continue;"],
  ['#723 interfaces: the interface checks are not run', P, "    ...checkInterfaces(plan, ctx, scope),\n", ""],
  // where (the base tree)
  ['#723 where: new:false on a path that is not in the tree is accepted', P, "} else if (tree && !tree.has(e.where.path)) {", "} else if (false as boolean) {"],
  ['#723 where: new:true on a path that already exists is accepted', P, "if (tree.has(e.where.path)) reasons.push({ code: 'plan-where-exists'", "if (false as boolean) reasons.push({ code: 'plan-where-exists'"],
  ['#723 where: a directory another new entry creates does not count', P, "ancestorsOf(dir).some((a) => tree.hasDir(a) || made.has(a))", "ancestorsOf(dir).some((a) => tree.hasDir(a))"],
  ['#723 where: an entry creates its own directory', P, "if (n.owner === except.owner && n.i === except.i) continue; ", ""],
  ['#723 where: two tickets creating the same new path is accepted', P, "if (c && c.owner !== owner) reasons.push({ code: 'plan-where-conflict'", "if (false as boolean) reasons.push({ code: 'plan-where-conflict'"],
  ['#723 where: one ticket declaring two names in the same new file is a conflict', P, "if (c && c.owner !== owner) reasons.push({ code: 'plan-where-conflict'", "if (c) reasons.push({ code: 'plan-where-conflict'"],
  ['#723 where: the where checks are not run', P, "    ...checkWhere(plan, ctx),\n", ""],
  ['#723 where: the snapshot is read at HEAD, not at the recorded sha', PT, "['ls-tree', '-r', '--name-only', '-z', b.sha]", "['ls-tree', '-r', '--name-only', '-z', 'HEAD']"],
  ['#723 where: a line count reads the working copy of HEAD, not the recorded sha', PT, "['show', `${b.sha}:${p}`]", "['show', `HEAD:${p}`]"],
  ['#723 where: a file with no final newline loses its last line', PT, "return buf.length > 0 && buf[buf.length - 1] !== 10 ? n + 1 : n;", "return n;"],
  ['#723 where: a base that cannot be read is an empty tree', PT, "catch (e) { throw new FanoutStateError(`could not read the base tree of", "catch (e) { continue; throw new FanoutStateError(`could not read the base tree of"],
  ['#723 where: the host records no base for the check', PH, "...(bases.length ? { bases } : {}) }", "}"],
  ['#723 where: the check runs without the snapshot', PH, "const ctx: PlanCtx = { tickets: sc.tickets, tree: sc.bases?.length ? snapshotTree(sc.bases) : null };", "const ctx: PlanCtx = { tickets: sc.tickets, tree: null };"],
  ['#723 where: the accepted event does not name the base', PH, "base: i.bases?.length ? i.bases.map((b) => `${b.repo}@${b.sha}`) : ['none']", "base: ['none']"],
  ['#723 where: the verb does not say the tree checks were not run', PH, "'NO base tree: the where / emitter checks were not run'", "'ok'"],
  // contracts
  ['#723 contracts: an owner that is no ticket is accepted', P, "if (!known.has(c.owner)) reasons.push({ code: 'plan-contract-unknown-ticket', path: `${at}.owner`", "if (false as boolean) reasons.push({ code: 'plan-contract-unknown-ticket', path: `${at}.owner`"],
  ['#723 contracts: a consumer that is no ticket is accepted', P, "else if (!known.has(d)) reasons.push({ code: 'plan-contract-unknown-ticket', path: cp", "else if (false as boolean) reasons.push({ code: 'plan-contract-unknown-ticket', path: cp"],
  ['#723 contracts: the owner among its consumers is accepted', P, "if (d === c.owner) reasons.push({ code: 'plan-contract-self'", "if (false as boolean) reasons.push({ code: 'plan-contract-self'"],
  ['#723 contracts: a consumer that does not depend on the owner is accepted', P, "else if (scope.ticketsOk && known.has(c.owner) && !dependsTransitively(plan, d, c.owner)) reasons.push", "else if (false as boolean) reasons.push"],
  ['#723 contracts: a consumer must depend DIRECTLY on the owner (a path through another ticket is not enough)', P, "if (!seen.has(d)) { seen.add(d); stack.push(d); }", ""],
  ['#723 contracts: a state trigger that reads nothing is accepted', P, "if (c.trigger.kind === 'state' && !c.trigger.read?.length) reasons.push", "if (false as boolean) reasons.push"],
  ['#723 contracts: an emitter that is not in the tree is accepted', P, "if (!tree.has(em.path)) { reasons.push({ code: 'plan-contract-emitter-missing'", "if (false as boolean) { reasons.push({ code: 'plan-contract-emitter-missing'"],
  ['#723 contracts: an emitter line past the end of the file is accepted', P, "else if (em.line > n) reasons.push", "else if (false as boolean) reasons.push"],
  ['#723 contracts: an emitter line is allowed one past the end', P, "else if (em.line > n) reasons.push", "else if (em.line > n + 1) reasons.push"],
  ['#723 contracts: an emitter file that cannot be read is accepted', P, "if (n === null) reasons.push({ code: 'plan-contract-emitter-line'", "if (false as boolean) reasons.push({ code: 'plan-contract-emitter-line'"],
  ['#723 contracts: the contract checks are not run', P, "    ...checkContracts(plan, ctx, scope),\n", ""],
  ['#723 contracts: the pair check is not run', P, "    ...(scope.ticketsOk && scope.contractsOk ? checkPairs(plan) : []),\n", ""],
  ['#723 contracts: the contracts of the plan are not copied as objects', P, "trigger: structuredClone(c.trigger)", "trigger: { kind: 'state' as const, name: c.trigger.name }"],
  ['#723 hash: the interface entries are not in the hash', P, "interfaces: Object.fromEntries(Object.keys(plan.interfaces).sort().map((k) => [k, plan.interfaces[k].map(entry)]))", "interfaces: {}"],
  ['#723 hash: where.new is not in the hash', P, "where: { path: e.where.path, new: e.where.new } });", "where: { path: e.where.path } });"],
  ['#723 hash: the read symbols are not in the hash', P, "...(t.read ? { read: t.read } : {}) } : { kind: t.kind, name: t.name, emitters:", "} : { kind: t.kind, name: t.name, emitters:"],
  ['#723 apply: the interfaces are not recorded', P, "for (const [id, entries] of Object.entries(plan.interfaces)) st = applyTicketPatchCore(st, id, { interface: entries }, now);", "for (const [id, entries] of Object.entries(plan.interfaces)) void entries;"],
  ['#723 brief: it does not say the paths are checked against the tree', PB, "Paths are checked against the target's file tree (git ls-tree of the base commit; any layout, any language)", "Paths are checked"],
  ['#723 brief: it asks for a regexp as trigger.read', PB, "its `read` lists the LITERAL symbols a consumer\\'s code contains where it uses the state (any one matches: write each spelling — `ReturnedToSender`, `returned_to_sender` — never a pattern)", "its `read` is a regexp"],
  // the rename and the journal
  ['#723 rename: the final refusal still carries the old code', PH, "planRefusal: { at: i.now, code: 'plan-refused-final', detail:", "planRefusal: { at: i.now, code: 'plan-refused-twice' as never, detail:"],
  ['#723 rename: a sidecar of the old name is not read as the new one', PH, "if ((v.outcome as string) === 'refused-twice') v.outcome = 'refused-final';", ""],
  ['#723 journal: no plan-accepted event', PH, "reason: 'plan-accepted', submission: i.attempts,", "reason: 'plan-accepted-off', submission: i.attempts,"],
  // the state: version 2 and the migration
  ['#723 state: the version is not bumped', S, "export const STATE_VERSION = 2;", "export const STATE_VERSION = 1;"],
  ['#723 tree: a nearest existing ancestor is not enough (the whole directory must exist)', P, "if (dir && !ancestorsOf(dir).some((a) => tree.hasDir(a) || made.has(a))) reasons.push", "if (dir && !(tree.hasDir(dir) || made.has(dir))) reasons.push"],
  ['#723 tree: an invented path (no ancestor at all) is accepted', P, "if (dir && !ancestorsOf(dir).some((a) => tree.hasDir(a) || made.has(a))) reasons.push", "if (false as boolean) reasons.push"],
  ['#723 tree: a submit with no base tree and no `off` is judged without a tree (silent skip)', PH, "if (!sc.bases?.length && sc.treeCheck !== 'off') throw new SeatRefusal('plan-tree-missing'", "if (false as boolean) throw new SeatRefusal('plan-tree-missing'"],
  ['#723 tree: the host spawns the agent with no base tree and no `off` (silent skip)', PH, "if (!bases.length && !noTreeCheck) { settle(null); return refusal('plan-tree-missing'", "if (false as boolean) { settle(null); return refusal('plan-tree-missing'"],
  ['#723 tree: asking to go without a tree is not recorded (a later submit is refused)', PH, "...(noTreeCheck ? { treeCheck: 'off' as const } : {}) });", "});"],
  ['#723 tree: going without a tree is not journaled', PH, "if (!bases.length) journalFromVerb(deps.home, run, 'host:plan',", "if (false as boolean) journalFromVerb(deps.home, run, 'host:plan',"],
  ['#723 tree: the verb does not send the flag to the host', C, "...(p.bools.has('--no-tree-check') ? { noTreeCheck: true } : {}) });", "});"],
  ['#723 tree: the verb does not say the tree checks are off', C, "tree checks OFF (--no-tree-check)", "ok"],
  ['#723 migration: a version-1 state is not converted at load', S, "const raw: Record<string, unknown> = input.version === 1 ? migrateStateV1(input).raw : input;", "const raw: Record<string, unknown> = input;"],
  ['#723 migration: a read of a version-1 file does not rewrite it', S, "if (r.migrated) { try { updateState(file, (cur) => cur as FanoutState); }", "if (false as boolean) { try { updateState(file, (cur) => cur as FanoutState); }"],
  ['#723 migration: a locked update mutates the old file before rewriting it', S, "if (read.migrated && read.state) { writeStateAtomic(file, read.state); logMigration(file, read.migrated); }", "if (false as boolean) { writeStateAtomic(file, read.state!); logMigration(file, read.migrated!); }"],
  ['#723 migration: the conversion is not said', S, "process.stderr.write(`[state-migrated] ${file}:", "void (`[state-migrated] ${file}:"],
  ['#723 migration: the conversion is said every time', S, "if (migrationLogged.has(file)) return;\n  migrationLogged.add(file);", ""],
  ['#723 migration: the refusal code is not renamed', SM, "code: 'plan-refused-final' };", "code: 'plan-refused-twice' };"],
  ['#723 migration: the history of an interface is not converted', SM, "return { ...rest, entries: legacyEntries(text).entries }; })", "return h; })"],
  ['#723 migration: a free text is dropped, not kept as a documentary entry', SM, "return { entries: [{ name: 'legacy-interface', kind: 'field',", "return { entries: [], documentary: true }; return { entries: [{ name: 'legacy-interface', kind: 'field',"],
  ['#723 migration: a line with an unknown kind is read as a column', SM, "if (!kind || !(INTERFACE_KINDS as readonly string[]).includes(kind) ||", "if (!kind ||"],
  ['#723 migration: a `new` where is read as an existing file', SM, "const isNew = !!wm && /^new\\b/i.test(wm[1]);", "const isNew = false;"],
  ['#723 migration: a :line suffix stays in the path', SM, ".replace(/:\\d+(?:-\\d+)?$/, '');", ";"],
  ['#723 migration: a regexp is kept as a symbol', SM, "if (!parts.length || parts.some((a) => !a || !/^[^\\s\\x00-\\x1f\\x7f()[\\]{}*+?^$|\\\\]+$/.test(a) || a.length > 120)) return null;", "if (!parts.length) return null;"],
  ['#723 migration: a new <path> emitter is converted', SM, "const m = /^(\\S+?):([1-9][0-9]*)(?:-[1-9][0-9]*)?$/.exec(x.trim());", "const m = /^(?:new )?(\\S+?):?([1-9][0-9]*)?(?:-[1-9][0-9]*)?$/.exec(x.trim());"],
  // #741: the accepted plan is archived; `plan check` replays the two passes
  ['archive: an accepted plan (agent submission) is not archived', PH, 'if (accepted.plan) archivePlan(i.home, run, accepted.plan);', 'if (false as boolean) archivePlan(i.home, run, accepted.plan!);'],
  ['archive: a plan handed over by file is not archived', PH, '  archivePlan(i.home, run, plan);\n  return { ok: true,', '  return { ok: true,'],
  ['plan check: a refused plan exits 0', C, "return { code: 2, stdout: '', stderr: `plan refused (${r.reasons.length} reason${r.reasons.length === 1 ? '' : 's'}; ${r.source};", "return { code: 0, stdout: '', stderr: `plan refused (${r.reasons.length} reason${r.reasons.length === 1 ? '' : 's'}; ${r.source};", true],
  ['plan check: the meaning pass is run against no tree (tree checks skipped)', PH, 'tree: i.base ? snapshotTree([i.base]) : null });', 'tree: null });'],
];

only_and_main();
function only_and_main() {
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
  build();
  const base = run([...UNIT, ...CLI_TEST]);
  const baseOk = base.fail === 0 && base.skipped === 0 && base.pass >= 160 && base.pass === base.tests;
  console.log(`control (unpatched copy): ${base.pass} pass / ${base.fail} fail / ${base.skipped} skipped → ${baseOk ? 'GREEN' : 'RED'}`);
  if (!baseOk) { console.log(base.out.split('\n').filter((l) => /^not ok|error:/.test(l)).slice(0, 12).join('\n')); process.exit(1); }
  if (!process.argv.includes('--mutants')) { fs.rmSync(scratch, { recursive: true, force: true }); process.exit(0); }

  let survived = 0, refused = 0;
  for (const [i, [name, file, from, to, cli]] of mutants.entries()) {
    if (only && !name.includes(only)) continue;
    const f = path.join(scratch, file);
    const orig = fs.readFileSync(f, 'utf8');
    const n = orig.split(from).length - 1;
    if (n !== 1) { console.log(`M${String(i + 1).padStart(2, '0')} REFUSED (stale: the string occurs ${n}×, need exactly 1) — ${name}`); refused++; continue; }
    fs.writeFileSync(f, orig.replace(from, () => to));
    let r;
    try { if (cli) build(); r = run(cli ? CLI_TEST : UNIT); } finally { fs.writeFileSync(f, orig); }
    const killed = r.fail > 0 || Number.isNaN(r.pass); // a mutant that breaks loading (no TAP summary) is dead too
    if (!killed) survived++;
    console.log(`M${String(i + 1).padStart(2, '0')} ${killed ? 'KILLED' : 'SURVIVED'} (${r.pass} pass / ${r.fail} fail) — ${name}`);
  }
  build();
  const after = run([...UNIT, ...CLI_TEST]); // the restore is real: the copy is green again
  const same = after.fail === 0 && after.pass === base.pass && after.skipped === 0;
  console.log(`\n${mutants.length - survived - refused}/${mutants.length} mutants killed, ${survived} survived, ${refused} refused; scratch restored → ${same ? 'GREEN' : 'RED'}`);
  fs.rmSync(scratch, { recursive: true, force: true });
  process.exit(survived || refused || !same ? 1 : 0);
}
