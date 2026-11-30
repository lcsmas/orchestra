// #733 — the CONTRACT point. A consumer whose reviewer holds the SAME contract finding on the SAME tree twice is not parked: the loop opens a contract point (an `openPoints[]` entry with `contract` set), and the plan step is asked about THAT
// contract only — amend its text (a new version; the consumer's reviewer answers it again on a new head) or confirm it (the consumer changes its code). The point holds the consumer only (never the owner). Pure; the loop's share is
// fanout-loop-contract-point.ts, the plan agent's submit is src/cli/fanout-contract-plan.ts, the host op is fanout-contract-plan-host.ts.
import { z } from 'zod';
import { PlanContractSchema, checkContracts, type Plan } from './fanout-plan.ts';
import { shapeIssues } from './fanout-plan-schema.ts';
import { contractFindingId, contractVersion, contractsOf } from './fanout-contracts.ts';
import { CONTRACT_AMENDMENTS_MAX, CONTRACT_MUST_MAX, OPEN_POINTS_MAX, OPEN_POINT_TEXT_MAX, SeatRefusal, applyTicketPatchCore, findingClosed, type ContractPointInfo, type ContractRecord, type FanoutState, type OpenPoint } from './fanout-state.ts';
import { openPointsOf } from './fanout-open-point.ts';
export { holdsTicket } from './fanout-open-point.ts';

/** Asks of the plan step for ONE point (a crash or a refused answer is asked again): past this the existing escalation (park) decides. */
export const CONTRACT_POINT_MAX_ASKS = 3;
/** Points for ONE (consumer, contract): the second only after an amendment; never one after a confirmation. */
export const CONTRACT_POINTS_MAX = 2;
const squash = (x: string): string => x.replace(/\s+/g, ' ').trim().toLowerCase();

export const contractPointsOf = (state: FanoutState): OpenPoint[] => openPointsOf(state).filter((p) => p.contract !== undefined);

/** The contracts of `ticket` whose CURRENT-version unmet finding is among `fix`: what a repeated situation holds. */
export function heldContracts(state: FanoutState, ticket: string, fix: readonly string[]): ContractRecord[] {
  return contractsOf(state, ticket).map((x) => x.c).filter((c) => fix.includes(contractFindingId(c)));
}
/** May a point be opened for (`ticket`, contract `c`)? null = yes; else why not (the situation parks as before). */
export function contractPointRefusal(state: FanoutState, ticket: string, c: ContractRecord): string | null {
  const mine = contractPointsOf(state).filter((p) => p.from === ticket && p.contract!.contract === c.id);
  if (mine.some((p) => p.status === 'open')) return `a contract point for ${c.id} is already open`;
  if (mine.some((p) => p.contract!.phase === 'confirmed')) return `the plan step confirmed ${c.id} for ${ticket}: it must change its code`;
  if (mine.length >= CONTRACT_POINTS_MAX) return `${mine.length} contract points already asked about ${c.id} for ${ticket}`;
  if ((c.amendments?.length ?? 0) >= CONTRACT_AMENDMENTS_MAX) return `${c.id} was amended ${c.amendments!.length} times already`;
  if (openPointsOf(state).length >= OPEN_POINTS_MAX) return `the run already holds ${OPEN_POINTS_MAX} open points`;
  return null;
}

/** Open the point. `findings` = the held finding ids, `head` / `tree` = the content the reviewer read twice. */
export function openContractPoint(state: FanoutState, a: { ticket: string; contract: ContractRecord; findings: string[]; head: string; tree: string | null; now: string }): { state: FanoutState; point: OpenPoint } {
  const list = openPointsOf(state);
  const text = `contract ${a.contract.id} (version ${contractVersion(a.contract)}): ${a.ticket}'s reviewer held ${a.findings.join(', ')} on the same tree twice — the plan step amends the text or confirms it: ${a.contract.must}`.slice(0, OPEN_POINT_TEXT_MAX);
  const point: OpenPoint = { id: list.length + 1, from: a.ticket, about: a.contract.owner, text, at: a.now, status: 'open', aboutHead: null, aboutTree: null,
    contract: { contract: a.contract.id, version: contractVersion(a.contract), findings: a.findings, head: a.head, tree: a.tree, phase: 'plan', asks: 0, at: a.now } };
  return { state: { ...state, openPoints: [...list, point], updatedAt: a.now }, point };
}
const patchPoint = (state: FanoutState, n: number, f: (p: OpenPoint) => OpenPoint, now: string): FanoutState => ({ ...state, openPoints: openPointsOf(state).map((p) => (p.id === n ? f(p) : p)), updatedAt: now });
/** One more ask of the plan step (counted BEFORE the ask: a crash mid-ask is not free). */
export const countAsk = (state: FanoutState, n: number, now: string): FanoutState => patchPoint(state, n, (p) => ({ ...p, contract: { ...p.contract!, asks: p.contract!.asks + 1 } }), now);
/** The point is settled by the review of the new head (`addressed`) or by the loop's decision. */
export const settleContractPoint = (state: FanoutState, n: number, how: { how: 'addressed'; ticket: string; head: string; now: string } | { how: 'decided'; text: string; now: string }): FanoutState =>
  patchPoint(state, n, (p) => ({ ...p, status: 'settled', settled: how.how === 'addressed' ? { how: 'addressed', at: how.now, by: 'loop', ticket: how.ticket, head: how.head } : { how: 'decided', at: how.now, by: 'loop', text: how.text } }), how.now);

/** The parties (owner + consumers, but the holder) an amendment to `c` touches: `reanswer` = unmerged tickets whose last answer to the contract was at an older version (they are held until a review answers the new one); `merged` = parties already merged. A party that has not answered yet, or is parked / dropped, is not listed: it answers the new text in its first review, or is out. */
export function amendmentParties(state: FanoutState, c: ContractRecord, holder: string): { reanswer: string[]; merged: string[] } {
  const reanswer: string[] = [], merged: string[] = [];
  for (const id of [c.owner, ...c.consumers]) {
    const t = state.tickets[id];
    if (id === holder || !t || t.status === 'dropped' || t.status === 'parked') continue;
    if (t.status === 'merged') { merged.push(id); continue; }
    if (lastAnswerVersion(t, c.id) !== null && lastAnswerVersion(t, c.id)! < contractVersion(c)) reanswer.push(id);
  }
  return { reanswer, merged };
}
/** The version of contract `id` the ticket's last review that answered it judged (1 when the entry predates versions); null = no review answered it. */
export function lastAnswerVersion(t: FanoutState['tickets'][string], id: string): number | null {
  const r = [...(t.reviews ?? [])].reverse().find((x) => x.contracts?.[id]);
  return r ? r.contractVersions?.[id] ?? 1 : null;
}
/** Has `ticket` answered contract `c` at its current version (an approve of a review recorded since the amendment)? */
export const answeredCurrent = (t: FanoutState['tickets'][string], c: ContractRecord): boolean => (lastAnswerVersion(t, c.id) ?? 0) >= contractVersion(c);

// ── the plan step's answer: a strict object, the contract's own fields (the plan schema's, #723/#726) ─────────────────
const AnswerShape = {
  reason: z.string().trim().min(10).max(1000).regex(/^[^\x00-\x1f\x7f]+$/, { message: 'must be one printable line' }).describe('why: what the reviewer\'s evidence and the consumer\'s code show'),
};
export const ContractPlanAnswerSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('amend'), ...AnswerShape, contract: z.strictObject({ must: PlanContractSchema.shape.must, trigger: PlanContractSchema.shape.trigger, scope: PlanContractSchema.shape.scope }).describe('the amended contract: the new sentence, its trigger (a state trigger names what a consumer reads) and the scope') }),
  z.strictObject({ decision: z.literal('confirm'), ...AnswerShape }),
]);
export type ContractPlanAnswer = z.output<typeof ContractPlanAnswerSchema>;
export interface ContractAnswerReason { path: string; rule: string }

/** The answer, checked: its shape (strict) then its meaning (the amended contract passes the plan's own contract check; the sentence really changed). `reasons` = every thing still wrong. */
export function parseContractAnswer(raw: unknown, state: FanoutState, c: ContractRecord): { ok: true; answer: ContractPlanAnswer } | { ok: false; reasons: ContractAnswerReason[] } {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return { ok: false, reasons: [{ path: '(answer)', rule: `not JSON: ${e instanceof Error ? e.message : String(e)}` }] }; } }
  const r = ContractPlanAnswerSchema.safeParse(v);
  if (!r.success) return { ok: false, reasons: shapeIssues(r.error, v).map((i) => ({ path: i.path, rule: `${i.rule} (received: ${i.received})` })) };
  const a = r.data;
  if (a.decision === 'confirm') return { ok: true, answer: a };
  const reasons: ContractAnswerReason[] = [];
  const same = squash(a.contract.must) === squash(c.must) && JSON.stringify(a.contract.trigger) === JSON.stringify(c.trigger) && (a.contract.scope ?? c.scope ?? '') === (c.scope ?? '');
  if (same) reasons.push({ path: 'contract', rule: 'the amended contract is the one the plan wrote: nothing is amended — answer "confirm" if the text stands' });
  if (a.contract.must.length > CONTRACT_MUST_MAX) reasons.push({ path: 'contract.must', rule: `at most ${CONTRACT_MUST_MAX} characters` });
  const one: Plan = { version: 1, tickets: [], interfaces: {}, contracts: [{ id: c.id, owner: c.owner, must: a.contract.must, consumers: [...c.consumers], trigger: a.contract.trigger, ...(a.contract.scope !== undefined ? { scope: a.contract.scope } : {}) }] } as Plan;
  for (const x of checkContracts(one, { tickets: Object.keys(state.tickets), tree: null }, { ticketsOk: false, contractsOk: true, badOwners: new Set() })) reasons.push({ path: x.path ?? 'contract', rule: `[${x.code}] ${x.detail}` });
  return reasons.length ? { ok: false, reasons } : { ok: true, answer: a };
}
/** The answer kept on the point (the loop writes it after `parseContractAnswer`; the submit verb writes it for the live plan agent). */
export function recordContractAnswer(state: FanoutState, n: number, a: ContractPlanAnswer, now: string): FanoutState {
  const p = openPointsOf(state).find((x) => x.id === n);
  if (!p?.contract || p.status !== 'open') throw new SeatRefusal('contract-point-unknown', `contract point ${n} is not open`);
  if (p.contract.answer) throw new SeatRefusal('contract-point-answered', `contract point ${n} already holds the plan step's answer (${p.contract.answer.decision}): it is final`);
  return patchPoint(state, n, (x) => ({ ...x, contract: { ...x.contract!, answer: a.decision === 'amend'
    ? { decision: 'amend', reason: a.reason, must: a.contract.must, trigger: a.contract.trigger, ...(a.contract.scope !== undefined ? { scope: a.contract.scope } : {}), at: now }
    : { decision: 'confirm', reason: a.reason, at: now } } }), now);
}

/** Apply the recorded answer. `amend`: the contract's text moves to version n+1 (the text it replaces is kept), the held findings are DECIDED on the consumer (their contract is another sentence now) and the point goes `amended` — the consumer's reviewer answers
 *  the new version on a new head. `confirm`: the point goes `confirmed`, nothing else moves (the findings stand: the consumer changes its code). */
export function applyContractAnswer(state: FanoutState, n: number, now: string): FanoutState {
  const p = openPointsOf(state).find((x) => x.id === n);
  const ans = p?.contract?.answer;
  if (!p?.contract || !ans || p.contract.phase !== 'plan') return state;
  if (ans.decision === 'confirm') return patchPoint(state, n, (x) => ({ ...x, contract: { ...x.contract!, phase: 'confirmed' } }), now);
  const c = (state.contracts ?? []).find((x) => x.id === p.contract!.contract);
  if (!c) throw new SeatRefusal('contract-point-unknown', `contract ${p.contract.contract} is not in the plan`);
  const version = contractVersion(c) + 1;
  const next: ContractRecord = { ...c, must: ans.must!, ...(ans.trigger ? { trigger: ans.trigger } : {}), ...(ans.scope !== undefined ? { scope: ans.scope } : {}), version, amendments: [...(c.amendments ?? []), { version, was: c.must, at: now, point: n, reason: ans.reason }] };
  let s: FanoutState = { ...state, contracts: (state.contracts ?? []).map((x) => (x.id === c.id ? next : x)), updatedAt: now };
  const t = s.tickets[p.from];
  const decide = Object.fromEntries(p.contract.findings.filter((id) => t?.findings[id] && !findingClosed(t.findings[id])).map((id) => [id, { by: 'loop', text: `contract ${c.id} amended to version ${version} by the plan step (open point ${n}): ${ans.reason}`.slice(0, 1000) }]));
  if (Object.keys(decide).length) s = applyTicketPatchCore(s, p.from, { decide }, now);
  // the text moved for EVERY party: the owner and the other consumers answer it again; a party already merged gets a point of its own (a follow-up ticket checks its merged code) — never silence
  const { reanswer, merged } = amendmentParties(s, next, p.from);
  for (const m of merged) {
    const list = openPointsOf(s);
    const about = s.tickets[m];
    s = { ...s, openPoints: [...list, { id: list.length + 1, from: p.from, about: m, text: `contract ${c.id} is now version ${version}: ${next.must} — ${m} is merged and answered the earlier text: check that the merged code meets the new sentence, and fix it if it does not`.slice(0, OPEN_POINT_TEXT_MAX), at: now, status: 'open', aboutHead: about.head ?? null, aboutTree: about.tree ?? null }], updatedAt: now };
  }
  return patchPoint(s, n, (x) => ({ ...x, contract: { ...x.contract!, phase: 'amended', ...(reanswer.length ? { reanswer } : {}), ...(merged.length ? { merged } : {}) } }), now);
}

// ── what the plan step and the author read ─────────────────────────────────────────────────────────────────────────
export interface ContractPlanRequest {
  point: number; run: string; contract: ContractRecord; consumer: string; owner: string; branch: string | null; head: string;
  /** the held findings: id, severity, the reviewer's text */
  findings: Array<{ id: string; severity: string; text: string }>;
  /** every review of the consumer that answered the contract: its answer, and for `met-equivalent` / `unmet` the evidence */
  answers: Array<{ review: number; head: string; verdict: string; answer: string; evidence?: string; notMet?: string }>;
  /** the reasons the last answer was refused (asked again) */
  refused: string[];
}
export function contractPlanRequest(state: FanoutState, n: number, refused: string[] = []): ContractPlanRequest {
  const p = openPointsOf(state).find((x) => x.id === n);
  if (!p?.contract) throw new SeatRefusal('contract-point-unknown', `contract point ${n} does not exist`);
  const c = (state.contracts ?? []).find((x) => x.id === p.contract!.contract);
  if (!c) throw new SeatRefusal('contract-point-unknown', `contract ${p.contract.contract} is not in the plan`);
  const t = state.tickets[p.from];
  return {
    point: n, run: state.run, contract: c, consumer: p.from, owner: c.owner, branch: t.branch ?? null, head: p.contract.head,
    findings: p.contract.findings.map((id) => ({ id, severity: t.findings[id]?.severity ?? '?', text: (t.findings[id]?.text ?? '').replace(/\s+/g, ' ').slice(0, 600) })),
    answers: (t.reviews ?? []).filter((r) => r.contracts?.[c.id]).map((r) => ({ review: r.n, head: r.head.slice(0, 12), verdict: r.verdict, answer: r.contracts![c.id], ...(r.contractEvidence?.[c.id] ? { evidence: r.contractEvidence[c.id] } : {}), ...(r.contractNotMet?.[c.id] ? { notMet: r.contractNotMet[c.id] } : {}) })),
    refused,
  };
}
/** The single-use plan agent's brief for a contract point (`explo-cplan-…`): rendered by code from the request, the answer's schema generated from the object the check runs. */
export function renderContractPlanBrief(req: ContractPlanRequest, opts: { checkouts?: Array<{ repo: string; path: string }> } = {}): string {
  const { contract: c } = req;
  const { $schema: _s, ...schema } = z.toJSONSchema(ContractPlanAnswerSchema) as Record<string, unknown>;
  return [
    `You answer ONE question of run ${req.run}: contract ${c.id} (version ${contractVersion(c)}), one JSON file, then you end. You change no repository file and write no code.`,
    '',
    `The contract, written by the plan: ${c.owner} MUST — ${c.must}`,
    `Consumers: ${c.consumers.join(', ')}.${c.scope ? ` Scope: ${c.scope}.` : ''}${c.trigger ? ` Trigger: ${c.trigger.kind} ${c.trigger.name}${c.trigger.read?.length ? ` (a consumer's code must read: ${c.trigger.read.join(' | ')})` : ''}.` : ''}`,
    '',
    `${req.consumer}'s reviewer held this contract finding on the SAME tree twice, so the loop did not park it: it asks you. Its findings:`,
    ...req.findings.map((f) => `- ${f.id} ${f.severity}: ${f.text || '(no text)'}`),
    ...(req.answers.length ? ['The reviewer\'s answers about this contract:', ...req.answers.map((a) => `- review ${a.review} on ${a.head} (${a.verdict}): ${a.answer}${a.evidence ? ` — evidence: ${a.evidence}` : ''}${a.notMet ? ` — part of the sentence not met: ${a.notMet}` : ''}`)] : []),
    '',
    `The consumer's code: branch ${req.branch ?? '(none recorded)'} at ${req.head.slice(0, 12)} — ${opts.checkouts?.length ? `read it in the checkout (git fetch the branch, git show ${req.head.slice(0, 12)}:<path>): ${opts.checkouts.map((x) => `${x.repo} → ${x.path}`).join(', ')}` : 'read it in your working directory (git fetch the branch, git show <head>:<path>)'}. Read the code the finding names AND the owner's code before you answer.`,
    '',
    'Decide ONE of two:',
    '- "amend": the consumer meets the INTENT of the contract another way and the sentence over-specifies it (an order, a place, a name). Write the sentence the owner and the consumer can BOTH meet — same intent, no more order than the intent needs — and its trigger (a state trigger names the literal symbols the consumer\'s code must read; any one matches).',
    '- "confirm": the sentence states behaviour the consumer really lacks. The consumer must change its code; the text stands.',
    ...(req.refused.length ? ['', 'Your previous answer was refused — fix ONLY these:', ...req.refused.map((r) => `- ${r}`)] : []),
    '',
    'The file is this JSON Schema (strict: any other key is refused):',
    '```json', JSON.stringify(schema), '```',
    `Submit: \`orchestra fanout contract-plan submit <file|-> --run ${req.run} --point ${req.point}\`. It answers at once; refused → it lists what is wrong: fix it and submit again. Accepted → you are done: end your session.`,
  ].join('\n');
}
export type { ContractPointInfo };
