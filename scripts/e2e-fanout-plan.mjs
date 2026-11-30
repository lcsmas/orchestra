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
const UNIT = ['src/shared/fanout-plan.test.ts', 'src/cli/fanout-plan.test.ts'].map((f) => path.join(scratch, f));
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
const C = 'src/cli/fanout-plan.ts';
const H = 'src/shared/fanout-acceptance-host.ts';
const S = 'src/shared/fanout-state.ts';
const X = 'src/cli/index.ts';
const mutants = [
  // the check
  ['check: a ticket missing from the plan is not reported', P, "for (const id of want) if (!seen.has(id)) reasons.push", "for (const id of want) if (false as boolean) reasons.push"],
  ['check: a ticket unknown to the run is not reported', P, "for (const id of seen.keys()) if (!want.includes(id)) reasons.push", "for (const id of seen.keys()) if (false as boolean) reasons.push"],
  ['check: a duplicate ticket is not reported', P, "if (n > 1) reasons.push", "if (n > 99) reasons.push"],
  ['check: a cycle is not reported', P, "if (cycle) reasons.push", "if (false as boolean && cycle) reasons.push"],
  ['check: the cycle search never closes a loop', P, "if (mark.get(id) === 1) return [...chain.slice(chain.indexOf(id)), id];", "if (mark.get(id) === 1) return null;"],
  ['check: a dependency outside the plan is accepted', P, "else if (!known.has(d)) reasons.push", "else if (false as boolean) reasons.push"],
  ['check: a self-dependency is accepted', P, "if (d === t.id) reasons.push", "if (false as boolean) reasons.push"],
  ['check: an interface keyed on an unknown ticket is accepted', P, "for (const k of Object.keys(plan.interfaces)) if (!known.has(k)) reasons.push", "for (const k of Object.keys(plan.interfaces)) if (false as boolean) reasons.push"],
  ['check: a depended-on ticket with no interface is accepted', P, "if (text === undefined || !text.trim()) reasons.push", "if (text === undefined && false as boolean) reasons.push"],
  ['check: an interface with no name in backticks is accepted', P, "else if (!interfaceNames(text).length) reasons.push", "else if (false as boolean) reasons.push"],
  // #682: kind + shape per name, a contract (or a declaration) per dependency
  ['kind: a name with no kind is accepted', P, "if (!e.kind) reasons.push", "if (false as boolean) reasons.push"],
  ['kind: any word is a kind', P, "kind: k && (INTERFACE_KINDS as readonly string[]).includes(k) ? k : null", "kind: k"],
  ['shape: a name with no shape is accepted', P, "if (!e.shape) reasons.push", "if (false as boolean) reasons.push"],
  ['shape: filler (TBD) is a shape', P, "&& !NOT_A_NAME.has(sh.toLowerCase());", ";"],
  ['entry: several names on one line are accepted', P, "if (e.names.length > 1) reasons.push", "if (false as boolean) reasons.push"],
  ['pair: a dependency with no contract and no declaration is accepted', P, "if (!sharesContract(plan, a, b) && !declared.has(label)) reasons.push", "if (false as boolean) reasons.push"],
  ['pair: a declaration that is no dependency is accepted', P, "if (!pr) reasons.push({ code: 'plan-no-shared-bad',", "if (!pr) void ({ code: 'plan-no-shared-bad',"],
  ['pair: a declaration a contract contradicts is accepted', P, "else if (sharesContract(plan, pr[0], pr[1])) reasons.push", "else if (false as boolean) reasons.push"],
  ['pair: a declaration holds in one order only', P, "else declared.add(`${pr[0]}-${pr[1]}`), declared.add(`${pr[1]}-${pr[0]}`);", "else declared.add(`${pr[0]}-${pr[1]}`);"],
  ['pair: a contract covers only its owner and consumers pair', P, "return m.includes(a) && m.includes(b); });", "return c.owner === a && c.consumers.includes(b); });"],
  ['apply: noSharedBehaviour is not recorded', P, "if (plan.noSharedBehaviour?.length) st = { ...st, noSharedBehaviour:", "if (false as boolean) st = { ...st, noSharedBehaviour:"],
  ['hash: noSharedBehaviour is not in the hash', P, "...(plan.noSharedBehaviour?.length ? { noSharedBehaviour: plan.noSharedBehaviour } : {}) };\n  return createHash", "};\n  return createHash"],
  ['brief: no filled interface example', PB, "'A filled interface (ONE line per name; name in backticks, then its kind, its shape and where it lives):',", "'',"],
  ['brief: no filled contract example', PB, "'A filled contract (a behaviour one ticket owns and another relies on):',", "'',"],
  ['brief: it does not say every dependency needs a contract or a declaration', PB, "EVERY dependency needs one: for each pair of tickets joined by a dependency", "For each pair of tickets joined by a dependency"],
  ['where: an entry with no where is accepted', P, "if (!e.where) {", "if (false as boolean) {"],
  ['where: a sentence is a where', P, "return rest.length > 0 && rest.length <= 200 && WHERE_PATH.test(rest) && /[/.]/.test(rest);", "return rest.length > 0;"],
  ['where: a bare `new` is a where', P, "const rest = w.trim().replace(/^new\\b\\s*:?\\s*/i, '');", "const rest = w.trim();"],
  ['brief: it does not tell the agent to read the code', PB, "THEN READ THE CODE the tickets name", "THEN"],
  ['brief: the checkout paths are not rendered', PB, "...opts.checkouts.map((c) => `- ${c.repo} → ${c.path}`)]", "]"],
  ['host: the repos are not checked out before the spawn', PH, "checkouts = await deps.checkouts({ run, repos, target });", "checkouts = [];"],
  ['host: a failed checkout still spawns', PH, "settle(null); return refusal('plan-checkout-failed'", "void 0; void refusal('plan-checkout-failed'"],
  ['host: the extra repos are not read', PH, "const repos = [...new Set([...(repo ? [repo as string] : []), ...alsoRepos])];", "const repos = [...(repo ? [repo as string] : [])];"],
  ['host: a bad repo slug reaches the brief', PH, "if (badRepo !== undefined) return refusal('plan-bad-repo'", "if (false as boolean) return refusal('plan-bad-repo'"],
  ['check: a free-text key at the top of the plan is accepted', P, "if (!['version', 'tickets', 'interfaces', 'contracts', 'noSharedBehaviour'].includes(k)) free(", "if (false as boolean) free("],
  ['check: a free-text key on a ticket is accepted', P, "if (!['id', 'title', 'spec', 'specText', 'dependsOn'].includes(k)) free(", "if (false as boolean) free("],
  ['check: a title of any length is accepted', P, "else if (t.title.length > PLAN_TITLE_MAX || CTRL_LINE.test(t.title)) free(", "else if (false as boolean) free("],
  ['check: a multi-line spec is accepted', P, "else if (t.spec.length > PLAN_SPEC_MAX || CTRL_LINE.test(t.spec)) free(", "else if (false as boolean) free("],
  ['check: the version is not checked', P, "if (version !== PLAN_VERSION) bad(", "if (false as boolean) bad("],
  ['check: text that is not JSON is reported as free text', P, "catch (e) { return { plan: null, reasons: [{ code: 'plan-bad-json', detail: `not JSON:", "catch (e) { return { plan: null, reasons: [{ code: 'plan-free-text', detail: `not JSON:"],
  ['check: parsePlan returns a plan with reasons', P, "if (reasons.length || !plan) throw new PlanError(", "if (!plan) throw new PlanError("],
  ['check: validatePlan stops at the first reason class (the graph is skipped on a shape reason)', P, "const graph = plan ? checkPlan(plan, ticketIds).reasons : [];", "const graph = plan && !reasons.length ? checkPlan(plan, ticketIds).reasons : [];"],
  // recording
  ['apply: the marker is not set', P, "return { ...st, loopPlan: { at: now, hash, attempts }, updatedAt: now };", "return { ...st, updatedAt: now };"],
  ['apply: the attempts are not kept', P, "loopPlan: { at: now, hash, attempts }", "loopPlan: { at: now, hash, attempts: 1 }"],
  ['apply: the dependencies are not recorded', P, "for (const t of plan.tickets) st = applyTicketPatchCore(st, t.id, { dependsOn: t.dependsOn }, now);", "for (const t of plan.tickets) st = st;"],
  ['apply: the interfaces are not recorded', P, "for (const [id, text] of Object.entries(plan.interfaces)) st = applyTicketPatchCore(st, id, { interface: text }, now);", "for (const [id, text] of Object.entries(plan.interfaces)) void text;"],
  ['apply: the specs are not recorded', P, "{ dependsOn: [], spec: t.spec }", "{ dependsOn: [] }"],
  ['apply: the plan is not declared (setPlan skipped)', P, "let st = setPlan(state, ids, 'declare', now);", "let st = state;"],
  ['apply: a plan that fails the check is recorded', P, "if (!checked.ok) throw new SeatRefusal('plan-invalid'", "if (false as boolean) throw new SeatRefusal('plan-invalid'"],
  ['apply: another plan overwrites the first', P, "    throw new SeatRefusal('plan-already-applied',", "    return state; throw new SeatRefusal('plan-already-applied',"],
  ['apply: the same plan twice is refused (not idempotent)', P, "if (state.loopPlan.hash === hash) return state;", "if (false as boolean) return state;"],
  ['hash: the interfaces are not in the hash', P, "interfaces: Object.fromEntries(Object.keys(plan.interfaces).sort().map((k) => [k, plan.interfaces[k]])), ...(plan.contracts?.length", "interfaces: {}, ...(plan.contracts?.length"],
  ['state: a run decision is accepted after the plan', S, "if (st.loopPlan) throw new SeatRefusal('decision-after-plan'", "if (false as boolean) throw new SeatRefusal('decision-after-plan'"],
  ['state: a loopPlan with a bad hash loads', S, "if (typeof v.hash !== 'string' || !SHA256.test(v.hash)) throw new FanoutStateError('loopPlan.hash", "if (false as boolean) throw new FanoutStateError('loopPlan.hash"],
  ['state: a loopPlan with an unknown field loads', S, "refuseUnknown(v, new Set(['at', 'hash', 'attempts']), 'loopPlan');", ""],
  ['state: the loopPlan is dropped when the state is read', S, "...(raw.loopPlan !== undefined ? { loopPlan: loopPlanOf(raw.loopPlan) } : {}),", ""],
  ['apply: a plan is applied to a run that already spawned', P, "if (locked) throw new SeatRefusal('plan-after-spawn'", "if (false as boolean) throw new SeatRefusal('plan-after-spawn'"],
  ['check: an inherited member name reads as an interface (TypeError)', P, "const text = Object.hasOwn(plan.interfaces, d) ? plan.interfaces[d] : undefined;", "const text = plan.interfaces[d];"],
  ['host: applyPlanText ignores a bad shape', PH, "try { ids = parsePlan(i.text).tickets.map((t) => t.id); } catch (e) { if (e instanceof PlanError) return { ok: false, reasons: e.reasons }; throw e; }", "ids = [];"],
  ['check: punctuation / digits in backticks is a name', P, "|| !/[A-Za-z]/.test(n) || CTRL_LINE.test(n)) return false;", "|| CTRL_LINE.test(n)) return false;"],
  ['check: a one-character span is a name', P, "if (n.length < 2 || n.length > NAME_MAX", "if (n.length < 1 || n.length > NAME_MAX"],
  ['check: a name may be of any length', P, "n.length > NAME_MAX ||", ""],
  ['check: a placeholder (TODO, it, thing) is a name', P, "if (NOT_A_NAME.has(n.toLowerCase())) return false;", ""],
  ['check: a sentence in backticks is a name', P, "return parts.length === 2 && HTTP_METHOD.test(parts[0]) && parts[1].startsWith('/');", "return true;"],
  ['check: any two words are a name (not METHOD /path)', P, "return parts.length === 2 && HTTP_METHOD.test(parts[0]) && parts[1].startsWith('/');", "return parts.length === 2;"],
  ['check: the METHOD is not checked', P, "return parts.length === 2 && HTTP_METHOD.test(parts[0]) && parts[1].startsWith('/');", "return parts.length === 2 && parts[1].startsWith('/');"],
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
  ['brief: it does not say a name is ONE token', PB, "each in backticks, ONE token (or \\`METHOD /path\\`, ≤ 80 chars), at least one, ONE name per line.", "each in backticks, at least one."],
  // the submit
  ['submit: a second refusal does not end the run', PH, "const final = n >= PLAN_MAX_SUBMISSIONS;", "const final = n >= 99;"],
  ['submit: the first refusal ends the run (no correction round)', PH, "export const PLAN_MAX_SUBMISSIONS = 1 + PLAN_CORRECTION_ROUNDS;", "export const PLAN_MAX_SUBMISSIONS = 1;"],
  ['#720 rounds: one correction round only (it was 1)', PH, "export const PLAN_CORRECTION_ROUNDS = 3;", "export const PLAN_CORRECTION_ROUNDS = 1;"],
  ['#720 rounds: the run does not end after round 3 (a 5th submission is read)', PH, "export const PLAN_MAX_SUBMISSIONS = 1 + PLAN_CORRECTION_ROUNDS;", "export const PLAN_MAX_SUBMISSIONS = 2 + PLAN_CORRECTION_ROUNDS;"],
  ['#720 rounds: the refusal does not say how many rounds are left', PH, "left = PLAN_CORRECTION_ROUNDS - used + 1;", "left = 0;"],
  ['#720 rounds: the refusal does not number the round', PH, "fix ONLY the lines below and submit again: correction round ${used} of ${PLAN_CORRECTION_ROUNDS}", "fix the lines below and submit again: attempt ${used} of ${PLAN_CORRECTION_ROUNDS}"],
  ['#720 rounds: a refusal drops the value received (where)', P, "(where received: ${received(e.whereRaw)}; ${why})", "(${why})"],
  ['#720 rounds: a refusal drops the value received (kind)', P, "(kind received: ${received(e.kindRaw)})", "()"],
  ['#720 rounds: a refusal drops the paths found in a two-path where', P, "${found.length} repo paths in it (${found.join(', ')}): keep the ONE the name lives in", "${found.length} repo paths in it"],
  ['submit: any caller submits', PH, "if (!i.caller || !sc.agent?.id || i.caller !== sc.agent.id) throw", "if (false as boolean) throw"],
  ['submit: an unrecorded agent id lets anyone in', PH, "if (!i.caller || !sc.agent?.id || i.caller !== sc.agent.id) throw", "if (!i.caller || (sc.agent?.id && i.caller !== sc.agent.id)) throw"],
  ['submit: a second plan after an accepted one is not refused', PH, "if (cur.loopPlan) throw new SeatRefusal('plan-closed'", "if (false as boolean) throw new SeatRefusal('plan-closed'"],
  ['submit: a submission with no request is read', PH, "if (!sc) throw new SeatRefusal('plan-not-requested'", "if (false as boolean) throw new SeatRefusal('plan-not-requested'"],
  ['submit: a refused plan is not counted', PH, "writePlanSidecar(i.home, run, { ...sc, attempts: [...sc.attempts, { at: i.now, ok: false, reasons: v.reasons, ...(v.normalised.length ? { normalised: v.normalised } : {}) }], outcome: final ? 'refused-twice' : 'open' });", "void final;"],
  ['submit: the agent is not told it is done', PH, "You are done: end your session now, write nothing else.", "Carry on."],
  ['submit: the first refusal does not say a refusal after the last round ends the run', PH, "a refusal after the last round ends the run. Each line names the field and the value received:", "Each line names the field and the value received:"],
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
  ['#720 kind: a plural is no kind', P, "if (w.endsWith('s') && (INTERFACE_KINDS as readonly string[]).includes(w.slice(0, -1))) return w.slice(0, -1);", ""],
  ['#720 kind: no alias is known', P, "const a = KIND_ALIASES[w] ?? (w.endsWith('s') ? KIND_ALIASES[w.slice(0, -1)] : undefined);", "const a = undefined;"],
  ['#720 kind: a stranger word becomes `column`', P, "return a ?? null;\n}", "return a ?? 'column';\n}"],
  ['#720 kind: the rewritten kind is not recorded', P, "raw = raw.slice(0, km.index) + km[1] + kto + raw.slice(km.index + km[0].length); }", "}"],
  ['#720 emitter: `path#L42` is refused', P, "if (an && !EMITTER_RE.test(v)) {", "if (false as boolean) {"],
  ['#720 emitter: the end of an anchor range is dropped', P, "${an[3] ? `-${an[3]}` : ''}", ""],
  ['#720 version: any string is version 1', P, "/^\\s*1(?:\\.0+)?\\s*$/.test(version)", "/./.test(version)"],
  ['#720 version: the string is kept (not recorded as 1)', P, "version = PLAN_VERSION; } // #720", "} // #720"],
  ['brief: it does not tell the agent to submit again, up to 3 rounds', PB, "fix it, submit again, up to 3 correction rounds. A refusal after the 3rd ends the run.", "fix it."],
  ['brief: it does not say a where with ONE repo path is read as it', PB, "prose with exactly ONE repo path is read as it", "prose is refused"],
  // #720: a `where` / an emitter the agent obviously meant is read, not refused on its wording
  ['#720 where: prose holding one path is never read (strict form only)', P, "  if (isWhere(v)) return v;\n  const paths = repoPathsIn(v, pathExists);", "  if (isWhere(v)) return v;\n  return null;\n  const paths = repoPathsIn(v, pathExists);"],
  ['#720 where: two paths are accepted (the first wins)', P, "if (paths.length !== 1) return null;\n  return /^new", "if (paths.length < 1) return null;\n  return /^new"],
  ['#720 where: no path at all is accepted', P, "if (paths.length !== 1) return null;\n  return /^new", "if (paths.length > 1) return null;\n  return /^new"],
  ['#720 where: the leading `new` is dropped', P, "return /^new\\b/i.test(v) ? `new ${paths[0]}` : paths[0];", "return paths[0];"],
  ['#720 where: `and/or` and `i.e.` count as paths (no extension needed)', P, "/[^/]\\.[A-Za-z0-9]{2,8}$/.test(base)", "true"],
  ['#720 where: the same file with and without a :line is two paths', P, "const base = tok.replace(LINE_SUFFIX, '');", "const base = tok;"],
  ['#720 where: a path that exists in the target tree is not a repo path', P, "|| pathExists?.(base))) continue;", "|| false)) continue;"],
  ['#720 where: a bare word that exists in the tree is a path (a dir named `test`)', P, "if (!tok.includes('/') || tok.length > 200", "if (tok.length > 200"],
  ['#720 where: the canonical form is not recorded (the text stays as written)', P, "return raw.slice(0, wm.index) + wm[1] + to;", "return raw;"],
  ['#720 where: a value already canonical is logged as normalised', P, "if (to === null || to === wm[2].trim()) return raw;", "if (to === null) return raw;"],
  ['#720 where: the normalisation is not returned (no log)', P, "reasons: all, normalised: [...pre, ...normalised] };", "reasons: all, normalised: [] };"],
  ['#720 emitter: `new <word> <path>` is refused', P, "if (EMITTER_RE.test(v) || !/^new\\b/i.test(v)) return x;", "return x;"],
  ['#720 emitter: two paths are accepted', P, "return paths.length === 1 ? `new ${paths[0].replace(LINE_SUFFIX, '')}` : x;", "return paths.length >= 1 ? `new ${paths[0].replace(LINE_SUFFIX, '')}` : x;"],
  ['#720 log: the typed event is not journaled', PH, "if (!n.length) return;\n  journalFromVerb", "return;\n  journalFromVerb"],
  ['#720 log: the prose line is not in the accepted answer to the agent', PH, "${r.hash.slice(0, 12)}). ${normalisedText(r.normalised)}You are done", "${r.hash.slice(0, 12)}). You are done"],
  ['#720 log: the sidecar forgets what the accepted plan normalised', PH, "ok: true, reasons: [], ...(result!.normalised.length ? { normalised: result!.normalised } : {}) }], outcome: 'accepted' });", "ok: true, reasons: [] }], outcome: 'accepted' });"],
  ['#720 log: the coordinator verb prints no normalisation line', C, "return accepted(st, note + normNote() + await release());", "return accepted(st, note + await release());"],
  ['#720 tree: a path outside the checkout counts as existing in it', PH, "if (!roots?.length || path.isAbsolute(rel) || rel.split('/').includes('..')) return false;", "if (!roots?.length) return false;"],
  ['#720 tree: the checkout paths are not kept for the submit', PH, "...(checkouts.length ? { roots: checkouts.map((c) => c.path) } : {}) }", "}"],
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
];

only_and_main();
function only_and_main() {
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
  build();
  const base = run([...UNIT, ...CLI_TEST]);
  const baseOk = base.fail === 0 && base.skipped === 0 && base.pass >= 53 && base.pass === base.tests;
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
