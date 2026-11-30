// #604 (spec #601 decision 2; ledger #613 FROZEN NAMES v1) — the plan of a run of the Boucle: a JSON file written by a single-use agent, CHECKED BY CODE, then recorded as the run's plan (#587).
// #723 — a plan is a STRICT OBJECT checked in two passes. SHAPE: one Zod schema (the single source of the check, of the stored state and of the JSON Schema the plan brief embeds); an unknown key is refused,
// every refusal carries the JSON path, the rule and the value received. MEANING: pure functions over (plan, ctx) — ctx = the run's tickets + a SNAPSHOT of the base tree; no `src/` or extension guess anywhere.
// Pure (no fs, no Electron). The submit flow (attempts, the agent, the git snapshot) is fanout-plan-host.ts.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CONTRACT_ID, CONTRACT_MUST_MAX, CONTRACT_SCOPE_MAX, SPEC_TEXT_MAX, SeatRefusal, applyTicketPatchCore, planMissing, setPlan, stampDefaults, switchesLockedWhy, type FanoutState } from './fanout-state.ts';
import { ENTRIES_MAX, InterfaceEntrySchema, INTERFACE_KINDS, NAME_MAX, TriggerSchema, isExactName, shapeIssues, type ContractTrigger, type InterfaceEntry, type ShapeIssue } from './fanout-plan-schema.ts';

export { INTERFACE_KINDS, NAME_MAX, isExactName };
export const PLAN_VERSION = 1;
export const PLAN_TITLE_MAX = 120;
export const PLAN_SPEC_MAX = 500;
export const NO_SHARED_MAX = 130;
/** Same shape as the state's ticket id (fanout-state.ts SAFE_TICKET): what a plan may name a ticket. */
export const TICKET_ID = /^[A-Za-z0-9][A-Za-z0-9._#:-]{0,63}$/;
const PRINTABLE_LINE = /^[^\x00-\x1f\x7f]+$/;
const PRINTABLE_TEXT = /^[^\x00-\x08\x0b-\x1f\x7f]+$/;

// ── the shape: ONE schema ─────────────────────────────────────────────────────────────────────────────────────────────
const TicketIdSchema = z.string().trim().regex(TICKET_ID, { message: 'must be a ticket id (letters, digits, . _ # : -, at most 64)' });
const oneLineOf = (max: number) => z.string().trim().min(1).max(max).regex(PRINTABLE_LINE, { message: 'must be one printable line' });
export const PlanTicketSchema = z.strictObject({
  id: TicketIdSchema.describe('the ticket id, exactly as listed above'),
  title: oneLineOf(PLAN_TITLE_MAX).describe('a label, one line'),
  spec: oneLineOf(PLAN_SPEC_MAX).describe('where the ticket text is (file, URL, ledger section)'),
  specText: z.string().min(1).max(SPEC_TEXT_MAX).regex(PRINTABLE_TEXT, { message: 'must be printable text' }).refine((s) => s.trim().length > 0, { message: 'must not be blank' }).describe("the ticket's FULL description, verbatim"),
  dependsOn: z.array(TicketIdSchema).max(200).describe('the tickets it depends on, as the tickets declare ([] = none)'),
});
export const PlanContractSchema = z.strictObject({
  id: z.string().trim().regex(CONTRACT_ID, { message: 'must be a short contract id (letters, digits, . _ # : -, at most 40)' }),
  owner: TicketIdSchema.describe('the ticket that provides the behaviour'),
  must: oneLineOf(CONTRACT_MUST_MAX).describe('the behaviour, one sentence'),
  consumers: z.array(TicketIdSchema).min(1).max(200).describe('the tickets that rely on it (each depends, directly or not, on the owner)'),
  trigger: TriggerSchema.describe('what sets it off: a state (preferred) or an event with the places that emit it today'),
  scope: oneLineOf(CONTRACT_SCOPE_MAX).optional().describe('which entities the contract covers'),
});
export const PlanSchema = z.strictObject({
  version: z.literal(PLAN_VERSION),
  tickets: z.array(PlanTicketSchema).max(500),
  interfaces: z.record(z.string().regex(TICKET_ID, { message: 'the key must be a ticket id' }), z.array(InterfaceEntrySchema).min(1).max(ENTRIES_MAX)).describe('per depended-on ticket: the entries its dependents build against'),
  contracts: z.array(PlanContractSchema).max(200).optional(),
  noSharedBehaviour: z.array(z.string().trim().min(1).max(NO_SHARED_MAX)).max(200).optional().describe('"A-B": dependency pairs that share no behaviour'),
});
export type PlanTicket = z.output<typeof PlanTicketSchema>;
export type PlanTrigger = ContractTrigger;
export type PlanContract = z.output<typeof PlanContractSchema>;
export type Plan = z.output<typeof PlanSchema>;

let jsonSchemaText: string | null = null;
/** The JSON Schema of {@link PlanSchema}, generated from it (never written by hand): what the plan brief embeds, so the brief and the check cannot drift. Compact, no `$schema`. */
export function planJsonSchemaText(): string {
  if (jsonSchemaText === null) {
    const { $schema: _s, ...rest } = z.toJSONSchema(PlanSchema) as Record<string, unknown>;
    jsonSchemaText = JSON.stringify(rest);
  }
  return jsonSchemaText;
}

export const PLAN_REASON_CODES = [
  // the shape
  'plan-bad-json', 'plan-bad-shape', 'plan-free-text', 'plan-spec-text-missing', 'plan-contract-empty', 'plan-contract-no-trigger', 'plan-contract-no-emitters', 'plan-interface-no-kind', 'plan-interface-no-shape', 'plan-interface-no-where', 'plan-interface-bad-name',
  // the meaning
  'plan-ticket-missing', 'plan-ticket-unknown', 'plan-duplicate-ticket', 'plan-bad-dependency', 'plan-cycle', 'plan-spec-text-short',
  'plan-interface-missing', 'plan-interface-duplicate-name',
  'plan-where-missing', 'plan-where-exists', 'plan-where-no-dir', 'plan-where-conflict',
  'plan-contract-unknown-ticket', 'plan-contract-self', 'plan-contract-duplicate', 'plan-contract-consumer-upstream', 'plan-contract-no-read', 'plan-contract-emitter-missing', 'plan-contract-emitter-line',
  'plan-contract-missing', 'plan-no-shared-bad',
] as const;
export type PlanReasonCode = (typeof PLAN_REASON_CODES)[number];
/** `path` = the JSON path of the field the reason is about (`interfaces.NMC-6146[0].where.path`), when it is about one. */
export interface PlanReason { code: PlanReasonCode; detail: string; path?: string }

/** parsePlan's refusal: every structural reason found, not only the first (the agent fixes them in ONE retry). */
export class PlanError extends Error {
  readonly reasons: PlanReason[];
  constructor(reasons: PlanReason[]) { super(reasons.map((r) => `[${r.code}] ${r.detail}`).join('; ')); this.reasons = reasons; }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** #720 — a value the check read tolerantly and rewrote to its canonical form (logged by the submit: prose line + typed `plan` event). #723: only a ticket id written in another case is still read so. */
export interface PlanNormalisation { field: string; from: string; to: string }

const TRIGGER_FIX = 'add "trigger":{"kind":"state","name":"<the column / field value the owner writes>","read":["<symbol the consumer reads>"]} (preferred) or {"kind":"event","name":"<event>","emitters":[{"path":"<file>","line":<n>}],"read":[…]}';
/** The reason code of a shape issue: the field it is about says which. */
function shapeCode(i: ShapeIssue): PlanReasonCode {
  if (i.rule.startsWith('unknown key')) return 'plan-free-text';
  const p = i.path;
  if (/^interfaces\..*\]\.where(?:\.|$)/.test(p)) return 'plan-interface-no-where';
  if (/^interfaces\..*\]\.kind$/.test(p)) return 'plan-interface-no-kind';
  if (/^interfaces\..*\]\.shape$/.test(p)) return 'plan-interface-no-shape';
  if (/^interfaces\..*\]\.name$/.test(p)) return 'plan-interface-bad-name';
  if (/^contracts\[\d+\]\.trigger\.emitters/.test(p)) return 'plan-contract-no-emitters';
  if (/^contracts\[\d+\]\.trigger/.test(p)) return 'plan-contract-no-trigger';
  if (/^contracts\[\d+\]\.(?:must|consumers)(?:\[|$)/.test(p)) return 'plan-contract-empty';
  if (/^tickets\[\d+\]\.specText$/.test(p)) return 'plan-spec-text-missing';
  return 'plan-bad-shape';
}
function shapeHint(i: ShapeIssue): string {
  if (/^interfaces\.[^.\[]+$/.test(i.path) && !i.rule.startsWith('unknown key')) return ' — the interface of a ticket is a LIST of entries: [{"name","kind","shape","where":{"path","new"}}]';
  if (/^interfaces\..*\.where\.path$/.test(i.path)) return ' — the file the name lives in (new:false = it exists in the repo, new:true = this ticket creates it): read the repo, do not guess';
  if (/\.trigger$/.test(i.path)) return ` — ${TRIGGER_FIX}`;
  return '';
}
const shapeReason = (i: ShapeIssue): PlanReason => ({ code: shapeCode(i), path: i.path, detail: `${i.path}: ${i.rule} (received: ${i.received})${shapeHint(i)}` });

/** What the shape pass could keep of a plan that failed it: the parts that parse on their own, and what is damaged (the meaning checks that depend on a damaged part are not run — they would only repeat it). */
export interface Salvage { plan: Plan; ticketsOk: boolean; contractsOk: boolean; badOwners: Set<string> }
function salvage(v: Record<string, unknown>): Salvage {
  const tickets: PlanTicket[] = [];
  let ticketsOk = Array.isArray(v.tickets);
  if (Array.isArray(v.tickets)) for (const t of v.tickets) { const r = PlanTicketSchema.safeParse(t); if (r.success) tickets.push(r.data); else ticketsOk = false; }
  const interfaces: Record<string, InterfaceEntry[]> = {};
  const badOwners = new Set<string>();
  if (isObj(v.interfaces)) for (const [k, x] of Object.entries(v.interfaces)) {
    const r = z.array(InterfaceEntrySchema).min(1).max(ENTRIES_MAX).safeParse(x);
    if (r.success && TICKET_ID.test(k)) interfaces[k] = r.data; else badOwners.add(k);
  }
  const contracts: PlanContract[] = [];
  let contractsOk = v.contracts === undefined || Array.isArray(v.contracts);
  if (Array.isArray(v.contracts)) for (const c of v.contracts) { const r = PlanContractSchema.safeParse(c); if (r.success) contracts.push(r.data); else contractsOk = false; }
  const ns = z.array(z.string().trim().min(1).max(NO_SHARED_MAX)).safeParse(v.noSharedBehaviour);
  if (v.noSharedBehaviour !== undefined && !ns.success) contractsOk = false;
  return { plan: { version: PLAN_VERSION, tickets, interfaces, ...(contracts.length ? { contracts } : {}), ...(ns.success && ns.data.length ? { noSharedBehaviour: ns.data } : {}) }, ticketsOk, contractsOk, badOwners };
}

/** The shape pass. `plan` null = it failed (`salvage` = what still parses); `reasons` = EVERY shape reason, each with its JSON path, the rule and the value received. */
export function parseShape(raw: unknown): { plan: Plan | null; reasons: PlanReason[]; salvage: Salvage | null } {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return { plan: null, reasons: [{ code: 'plan-bad-json', detail: `not JSON: ${e instanceof Error ? e.message : String(e)}` }], salvage: null }; } }
  if (!isObj(v)) return { plan: null, reasons: [{ code: 'plan-bad-json', detail: 'the plan must be a JSON object {version, tickets, interfaces}' }], salvage: null };
  const r = PlanSchema.safeParse(v);
  if (r.success) return { plan: { ...r.data, tickets: r.data.tickets.map((t) => ({ ...t, dependsOn: [...new Set(t.dependsOn)] })), ...(r.data.contracts ? { contracts: r.data.contracts.map((c) => ({ ...c, consumers: [...new Set(c.consumers)] })) } : {}), ...(r.data.noSharedBehaviour ? { noSharedBehaviour: [...new Set(r.data.noSharedBehaviour)] } : {}) }, reasons: [], salvage: null };
  return { plan: null, reasons: shapeIssues(r.error, v).map(shapeReason), salvage: salvage(v) };
}

/** `raw` = the parsed JSON, or its text. Throws PlanError (every shape reason). The meaning is checkPlan's. */
export function parsePlan(raw: unknown): Plan {
  const { plan, reasons } = parseShape(raw);
  if (!plan) throw new PlanError(reasons.length ? reasons : [{ code: 'plan-bad-json', detail: 'unreadable plan' }]);
  return plan;
}

// ── the meaning: pure functions over (plan, ctx) ───────────────────────────────────────────────────────────────────────
/** A SNAPSHOT of the base tree: the files of `git ls-tree -r --name-only <base sha>` and, for the files an emitter cites, their line count (`git show <base>:<path>`; null = unreadable). */
export interface PlanTree { has(path: string): boolean; hasDir(dir: string): boolean; lineCount(path: string): number | null }
/** `tickets` = the run's tickets. `tree` absent = no snapshot (a plan a human hands over): the checks that read the tree are not run, the others are. */
export interface PlanCtx { tickets: string[]; tree?: PlanTree | null }
/** A tree from its file list (a directory is every ancestor of a file) and a line counter. */
export function planTreeOf(files: Iterable<string>, lineCount: (path: string) => number | null = () => null): PlanTree {
  const set = new Set<string>(), dirs = new Set<string>();
  for (const f of files) { set.add(f); for (let i = f.indexOf('/'); i !== -1; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i)); }
  return { has: (p) => set.has(p), hasDir: (d) => d === '' || dirs.has(d), lineCount };
}
/** Which parts of the plan the meaning checks may read (all of them for a plan that passed the shape pass). */
export type PlanScope = Pick<Salvage, 'ticketsOk' | 'contractsOk' | 'badOwners'>;
const WHOLE: PlanScope = { ticketsOk: true, contractsOk: true, badOwners: new Set() };
const short = (s: string): string => (s.length > 60 ? `${s.slice(0, 57)}…` : s);
const dirOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));
/** `a/b/c` → `a/b/c`, `a/b`, `a` (the directory itself and every one above it, the root excluded: it always exists). */
const ancestorsOf = (dir: string): string[] => { const out: string[] = []; for (let d = dir; d; d = dirOf(d)) out.push(d); return out; };
const knownIds = (plan: Plan, ctx: PlanCtx, scope: PlanScope): Set<string> => new Set(scope.ticketsOk ? plan.tickets.map((t) => t.id) : ctx.tickets);

function findCycle(plan: Plan): string[] | null {
  const deps = new Map(plan.tickets.map((t) => [t.id, t.dependsOn]));
  const mark = new Map<string, 1 | 2>();
  const visit = (id: string, chain: string[]): string[] | null => {
    if (mark.get(id) === 2) return null;
    if (mark.get(id) === 1) return [...chain.slice(chain.indexOf(id)), id];
    mark.set(id, 1);
    for (const d of deps.get(id) ?? []) { if (!deps.has(d)) continue; const c = visit(d, [...chain, id]); if (c) return c; }
    mark.set(id, 2);
    return null;
  };
  for (const id of deps.keys()) { const c = visit(id, []); if (c) return c; }
  return null;
}
/** Does `from` depend on `on`, directly or through other tickets? */
export function dependsTransitively(plan: Plan, from: string, on: string): boolean {
  const deps = new Map(plan.tickets.map((t) => [t.id, t.dependsOn]));
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) { const x = stack.pop()!; for (const d of deps.get(x) ?? []) { if (d === on) return true; if (!seen.has(d)) { seen.add(d); stack.push(d); } } }
  return false;
}

/** tickets: every run ticket exactly once, none unknown, dependencies inside the plan, no cycle, a specText at least as long as its title. */
export function checkTickets(plan: Plan, ctx: PlanCtx): PlanReason[] {
  const reasons: PlanReason[] = [];
  const want = [...new Set(ctx.tickets)];
  if (!plan.tickets.length) reasons.push({ code: 'plan-ticket-missing', detail: 'tickets: the plan holds no ticket' });
  const seen = new Map<string, number>();
  plan.tickets.forEach((t) => seen.set(t.id, (seen.get(t.id) ?? 0) + 1));
  for (const [id, n] of seen) if (n > 1) reasons.push({ code: 'plan-duplicate-ticket', detail: `tickets: ticket ${id} appears ${n} times` });
  for (const id of want) if (!seen.has(id)) reasons.push({ code: 'plan-ticket-missing', detail: `tickets: ticket ${id} is in the run and not in the plan` });
  plan.tickets.forEach((t, i) => { if (!want.includes(t.id)) reasons.push({ code: 'plan-ticket-unknown', path: `tickets[${i}].id`, detail: `tickets[${i}].id: ticket ${t.id} is in the plan and not in the run (${want.join(', ')})` }); });
  const known = new Set(plan.tickets.map((t) => t.id));
  plan.tickets.forEach((t, i) => t.dependsOn.forEach((d, j) => {
    if (d === t.id) reasons.push({ code: 'plan-bad-dependency', path: `tickets[${i}].dependsOn[${j}]`, detail: `tickets[${i}].dependsOn[${j}]: ${t.id} depends on itself` });
    else if (!known.has(d)) reasons.push({ code: 'plan-bad-dependency', path: `tickets[${i}].dependsOn[${j}]`, detail: `tickets[${i}].dependsOn[${j}]: ${t.id} depends on ${d}, which is not a ticket of the plan` });
  }));
  const cycle = findCycle(plan);
  if (cycle) reasons.push({ code: 'plan-cycle', detail: `tickets: dependency cycle: ${cycle.join(' -> ')}` });
  plan.tickets.forEach((t, i) => { if (t.specText.trim().length < t.title.length) reasons.push({ code: 'plan-spec-text-short', path: `tickets[${i}].specText`, detail: `tickets[${i}].specText: ${t.id}: specText (${t.specText.trim().length} characters) is shorter than the title you give (${t.title.length}): copy the ticket's whole description, not a summary` }); });
  return reasons;
}

/** interfaces: the owner is a ticket, names are unique per owner, every depended-on ticket has an interface. */
export function checkInterfaces(plan: Plan, ctx: PlanCtx, scope: PlanScope = WHOLE): PlanReason[] {
  const reasons: PlanReason[] = [];
  const known = knownIds(plan, ctx, scope);
  for (const [owner, entries] of Object.entries(plan.interfaces)) {
    if (!known.has(owner)) reasons.push({ code: 'plan-ticket-unknown', path: `interfaces.${owner}`, detail: `interfaces.${owner}: the owner ${owner} is not a ticket of the plan (${[...known].join(', ')})` });
    const at = new Map<string, number>();
    entries.forEach((e, i) => {
      const first = at.get(e.name);
      if (first !== undefined) reasons.push({ code: 'plan-interface-duplicate-name', path: `interfaces.${owner}[${i}].name`, detail: `interfaces.${owner}[${i}].name: ${JSON.stringify(e.name)} is already the name of interfaces.${owner}[${first}] — a name is declared once per owner` });
      else at.set(e.name, i);
    });
  }
  if (scope.ticketsOk) {
    for (const d of new Set(plan.tickets.flatMap((t) => t.dependsOn).filter((x) => known.has(x)))) {
      if (scope.badOwners.has(d) || Object.hasOwn(plan.interfaces, d)) continue; // a ticket named `constructor` is not an inherited member
      reasons.push({ code: 'plan-interface-missing', path: `interfaces.${d}`, detail: `interfaces.${d}: ${d} is depended on by ${plan.tickets.filter((t) => t.dependsOn.includes(d)).map((t) => t.id).join(', ')} and has no interface — add interfaces.${d} (a list of entries)` });
    }
  }
  return reasons;
}

/** where: `new:false` → the path is in the tree; `new:true` → it is NOT, and some directory above it is in the tree (or created by another `new` entry of the plan); two tickets creating the same new path → conflict. Needs the tree for the first three (absent = not run). */
export function checkWhere(plan: Plan, ctx: PlanCtx): PlanReason[] {
  const reasons: PlanReason[] = [];
  const tree = ctx.tree ?? null;
  const news: Array<{ owner: string; i: number; path: string }> = [];
  for (const [owner, entries] of Object.entries(plan.interfaces)) entries.forEach((e, i) => { if (e.where.new) news.push({ owner, i, path: e.where.path }); });
  const createdDirs = (except: { owner: string; i: number }): Set<string> => {
    const dirs = new Set<string>();
    for (const n of news) { if (n.owner === except.owner && n.i === except.i) continue; for (let k = n.path.indexOf('/'); k !== -1; k = n.path.indexOf('/', k + 1)) dirs.add(n.path.slice(0, k)); }
    return dirs;
  };
  const creator = new Map<string, { owner: string; i: number }>();
  for (const [owner, entries] of Object.entries(plan.interfaces)) entries.forEach((e, i) => {
    const w = `interfaces.${owner}[${i}].where.path`;
    if (e.where.new) {
      const c = creator.get(e.where.path);
      if (c && c.owner !== owner) reasons.push({ code: 'plan-where-conflict', path: w, detail: `${w}: ${JSON.stringify(e.where.path)} is also created by interfaces.${c.owner}[${c.i}] (ticket ${c.owner}) — one new file is created by ONE ticket: put both names in the first ticket's file, or give this one its own path` });
      else if (!c) creator.set(e.where.path, { owner, i });
      if (!tree) return;
      if (tree.has(e.where.path)) reasons.push({ code: 'plan-where-exists', path: w, detail: `${w}: new:true but ${JSON.stringify(e.where.path)} already exists in the base tree — set new:false, or give the path of the file this ticket creates` });
      else { // the nearest existing directory above the file is enough (a new folder under a real one is a new module); no ancestor at all = an invented path
        const dir = dirOf(e.where.path);
        const made = createdDirs({ owner, i });
        if (dir && !ancestorsOf(dir).some((a) => tree.hasDir(a) || made.has(a))) reasons.push({ code: 'plan-where-no-dir', path: w, detail: `${w}: new:true but no directory above ${JSON.stringify(e.where.path)} exists in the base tree (nor is created by another new entry): the path looks invented — read the repo for where the code lives` });
      }
    } else if (tree && !tree.has(e.where.path)) {
      reasons.push({ code: 'plan-where-missing', path: w, detail: `${w}: new:false but ${JSON.stringify(e.where.path)} is not in the base tree — read the repo for the real path, or set new:true if this ticket creates it (received: ${JSON.stringify(e.where.path)})` });
    }
  });
  return reasons;
}

const sharesContract = (plan: Plan, a: string, b: string): boolean => (plan.contracts ?? []).some((c) => { const m = [c.owner, ...c.consumers]; return m.includes(a) && m.includes(b); });
/** #682 — `"A-B"` as a direct dependency pair of the plan, in either order (a ticket id may hold `-`: every split is tried). null = not a pair of tickets joined by a dependency. */
export function resolveDependencyPair(entry: string, plan: Plan): [string, string] | null {
  const known = new Set(plan.tickets.map((t) => t.id));
  const joined = (a: string, b: string): boolean => plan.tickets.some((t) => (t.id === b && t.dependsOn.includes(a)) || (t.id === a && t.dependsOn.includes(b)));
  for (let i = entry.indexOf('-'); i !== -1; i = entry.indexOf('-', i + 1)) {
    const a = entry.slice(0, i), b = entry.slice(i + 1);
    if (known.has(a) && known.has(b) && a !== b && joined(a, b)) return [a, b];
  }
  return null;
}

/** contracts: owner and consumers are tickets, a consumer is downstream of the owner, a state trigger names what it reads, an event's emitters are in the tree and their line is inside the file. */
export function checkContracts(plan: Plan, ctx: PlanCtx, scope: PlanScope = WHOLE): PlanReason[] {
  const reasons: PlanReason[] = [];
  const known = knownIds(plan, ctx, scope);
  const tree = ctx.tree ?? null;
  const cids = new Map<string, number>();
  (plan.contracts ?? []).forEach((c, i) => {
    const at = `contracts[${i}]`;
    cids.set(c.id, (cids.get(c.id) ?? 0) + 1);
    if (!known.has(c.owner)) reasons.push({ code: 'plan-contract-unknown-ticket', path: `${at}.owner`, detail: `${at}.owner: contract ${c.id}: owner ${c.owner} is not a ticket of the plan (${[...known].join(', ')})` });
    c.consumers.forEach((d, j) => {
      const cp = `${at}.consumers[${j}]`;
      if (d === c.owner) reasons.push({ code: 'plan-contract-self', path: cp, detail: `${cp}: contract ${c.id}: ${d} is both the owner and a consumer` });
      else if (!known.has(d)) reasons.push({ code: 'plan-contract-unknown-ticket', path: cp, detail: `${cp}: contract ${c.id}: consumer ${d} is not a ticket of the plan (${[...known].join(', ')})` });
      else if (scope.ticketsOk && known.has(c.owner) && !dependsTransitively(plan, d, c.owner)) reasons.push({ code: 'plan-contract-consumer-upstream', path: cp, detail: `${cp}: contract ${c.id}: consumer ${d} does not depend, directly or through other tickets, on the owner ${c.owner} — a consumer builds on the owner (add the dependency, or drop the consumer)` });
    });
    if (c.trigger.kind === 'state' && !c.trigger.read?.length) reasons.push({ code: 'plan-contract-no-read', path: `${at}.trigger.read`, detail: `${at}.trigger.read: contract ${c.id}: the state trigger ${JSON.stringify(c.trigger.name)} names nothing a consumer reads (received: (absent)) — add "read":["<symbol the consumer's code contains>"] (literal symbols, any one matches)` });
    if (c.trigger.kind === 'event' && tree) c.trigger.emitters.forEach((em, j) => {
      const ep = `${at}.trigger.emitters[${j}]`;
      if (!tree.has(em.path)) { reasons.push({ code: 'plan-contract-emitter-missing', path: `${ep}.path`, detail: `${ep}.path: contract ${c.id}: emitter ${JSON.stringify(em.path)} is not in the base tree — read the repo for the file that emits ${c.trigger.name} today` }); return; }
      const n = tree.lineCount(em.path);
      if (n === null) reasons.push({ code: 'plan-contract-emitter-line', path: `${ep}.line`, detail: `${ep}.line: contract ${c.id}: ${em.path} could not be read at the base — its line ${em.line} is unchecked` });
      else if (em.line > n) reasons.push({ code: 'plan-contract-emitter-line', path: `${ep}.line`, detail: `${ep}.line: contract ${c.id}: line ${em.line} is past the end of ${em.path} (${n} lines) — cite the line where ${c.trigger.name} is emitted (received: ${em.line})` });
    });
  });
  for (const [id, n] of cids) if (n >= 2) reasons.push({ code: 'plan-contract-duplicate', detail: `contracts: contract ${id} appears ${n} times` });
  return reasons;
}

/** #682 — every direct dependency is covered by a contract naming both tickets, or declared in `noSharedBehaviour`. */
export function checkPairs(plan: Plan): PlanReason[] {
  const reasons: PlanReason[] = [];
  const known = new Set(plan.tickets.map((t) => t.id));
  const pairs = new Map<string, [string, string]>(); // every direct dependency, dependency first
  for (const t of plan.tickets) for (const d of t.dependsOn) if (known.has(d) && d !== t.id) pairs.set(`${d}-${t.id}`, [d, t.id]);
  const declared = new Set<string>();
  (plan.noSharedBehaviour ?? []).forEach((entry, i) => {
    const pr = resolveDependencyPair(entry, plan);
    if (!pr) reasons.push({ code: 'plan-no-shared-bad', path: `noSharedBehaviour[${i}]`, detail: `noSharedBehaviour[${i}]: "${entry}" is not a pair of tickets joined by a dependency (pairs: ${[...pairs.keys()].join(', ') || 'none'})` });
    else if (sharesContract(plan, pr[0], pr[1])) reasons.push({ code: 'plan-no-shared-bad', path: `noSharedBehaviour[${i}]`, detail: `noSharedBehaviour[${i}]: "${entry}" contradicts a contract naming both ${pr[0]} and ${pr[1]} — keep the contract or drop the declaration` });
    else declared.add(`${pr[0]}-${pr[1]}`), declared.add(`${pr[1]}-${pr[0]}`);
  });
  for (const [label, [a, b]] of pairs) if (!sharesContract(plan, a, b) && !declared.has(label)) reasons.push({ code: 'plan-contract-missing', detail: `contracts: ${label}: ${b} depends on ${a} and no contract names both — add a contract {owner, must, consumers} for the behaviour ${b} relies on, or state "noSharedBehaviour": ["${label}"] if they share none` });
  return reasons;
}

/** The meaning pass: tickets, interfaces, where, contracts, pairs — each reason with its code. `ok` = no reason. `scope` = what a plan that failed the shape pass still lets us read. */
export function checkPlan(plan: Plan, ctx: PlanCtx, scope: PlanScope = WHOLE): { ok: boolean; reasons: PlanReason[] } {
  const reasons: PlanReason[] = [
    ...(scope.ticketsOk ? checkTickets(plan, ctx) : []),
    ...checkInterfaces(plan, ctx, scope),
    ...checkWhere(plan, ctx),
    ...checkContracts(plan, ctx, scope),
    ...(scope.ticketsOk && scope.contractsOk ? checkPairs(plan) : []),
  ];
  return { ok: reasons.length === 0, reasons };
}

/** #720 — a ticket id written in another case (`nmc-6145` for `NMC-6145`) is the run's ticket when exactly one of the run's ids matches case-insensitively and none matches exactly: in `tickets[].id`, `dependsOn`, the `interfaces` keys and the contracts' owner / consumers. */
export function normaliseTicketCase(v: unknown, ticketIds: string[], norm: PlanNormalisation[]): unknown {
  if (!isObj(v)) return v;
  const fix = (x: unknown, field: string): unknown => {
    if (typeof x !== 'string' || ticketIds.includes(x.trim())) return x;
    const m = ticketIds.filter((id) => id.toLowerCase() === x.trim().toLowerCase());
    if (m.length !== 1) return x;
    norm.push({ field, from: x, to: m[0] });
    return m[0];
  };
  const out: Record<string, unknown> = { ...v };
  if (Array.isArray(v.tickets)) out.tickets = v.tickets.map((t, i) => (isObj(t) ? { ...t, ...(t.id !== undefined ? { id: fix(t.id, `tickets[${i}].id`) } : {}), ...(Array.isArray(t.dependsOn) ? { dependsOn: t.dependsOn.map((d, j) => fix(d, `tickets[${i}].dependsOn[${j}]`)) } : {}) } : t));
  if (isObj(v.interfaces)) out.interfaces = Object.fromEntries(Object.entries(v.interfaces).map(([k, x]) => [fix(k, `interfaces.${k}`) as string, x]));
  if (Array.isArray(v.contracts)) out.contracts = v.contracts.map((c, i) => (isObj(c) ? { ...c, ...(c.owner !== undefined ? { owner: fix(c.owner, `contracts[${i}].owner`) } : {}), ...(Array.isArray(c.consumers) ? { consumers: c.consumers.map((d, j) => fix(d, `contracts[${i}].consumers[${j}]`)) } : {}) } : c));
  return out;
}

/** Shape, then meaning, in one call (what the submit verb answers with): ALL the reasons still wrong — the shape ones first, then the meaning ones of every part that parsed — so one retry can fix them all. */
export function validatePlan(raw: unknown, ctx: PlanCtx): { ok: boolean; plan: Plan | null; reasons: PlanReason[]; normalised: PlanNormalisation[] } {
  const pre: PlanNormalisation[] = [];
  let input = raw;
  if (typeof raw === 'string') { try { input = JSON.parse(raw); } catch { input = raw; } } // an unreadable text is parseShape's to refuse
  input = normaliseTicketCase(input, ctx.tickets, pre);
  const shape = parseShape(input);
  const meaning = shape.plan ? checkPlan(shape.plan, ctx).reasons : shape.salvage ? checkPlan(shape.salvage.plan, ctx, shape.salvage).reasons : [];
  const all = [...shape.reasons, ...meaning];
  return { ok: all.length === 0, plan: all.length === 0 ? shape.plan : null, reasons: all, normalised: pre };
}

/** sha256 of the normalised plan (tickets in the plan's order, fixed key order): the `loopPlan.hash`. */
export function planHash(plan: Plan): string {
  const entry = (e: InterfaceEntry) => ({ name: e.name, kind: e.kind, shape: e.shape, where: { path: e.where.path, new: e.where.new } });
  const trig = (t: ContractTrigger) => (t.kind === 'state' ? { kind: t.kind, name: t.name, ...(t.read ? { read: t.read } : {}) } : { kind: t.kind, name: t.name, emitters: t.emitters.map((x) => ({ path: x.path, line: x.line })), ...(t.read ? { read: t.read } : {}) });
  const norm = { version: plan.version, tickets: plan.tickets.map((t) => ({ id: t.id, title: t.title, spec: t.spec, specText: t.specText, dependsOn: t.dependsOn })), interfaces: Object.fromEntries(Object.keys(plan.interfaces).sort().map((k) => [k, plan.interfaces[k].map(entry)])), ...(plan.contracts?.length ? { contracts: plan.contracts.map((c) => ({ id: c.id, owner: c.owner, must: c.must, consumers: c.consumers, trigger: trig(c.trigger), ...(c.scope !== undefined ? { scope: c.scope } : {}) })) } : {}), ...(plan.noSharedBehaviour?.length ? { noSharedBehaviour: plan.noSharedBehaviour } : {}) };
  return createHash('sha256').update(JSON.stringify(norm)).digest('hex');
}

/** Record `plan` as the run's plan (#587): `setPlan`, per ticket `dependsOn` (+ `depsDeclared`), `spec`, the interface v1 of each depended-on ticket, and the `loopPlan` marker. Pure. Needs seatRecords=on
 *  (`[seat-records-off]`); a run that already holds a DIFFERENT loop plan is refused `[plan-already-applied]` (the same plan again is a no-op). `attempts` = submissions it took (default 1). The plan is re-checked here (the meaning that needs no tree): a plan that does not pass is never recorded. */
export function applyPlan(state: FanoutState, plan: Plan, now: string, attempts = 1): FanoutState {
  const hash = planHash(plan);
  if (state.loopPlan) {
    if (state.loopPlan.hash === hash) return state;
    throw new SeatRefusal('plan-already-applied', `run ${state.run} already holds the plan of the loop (${state.loopPlan.at}, ${state.loopPlan.hash.slice(0, 12)}) — a plan is applied once`);
  }
  if (state.decisions?.length) throw new SeatRefusal('plan-after-decision', `run ${state.run} already holds ${state.decisions.length} run decision(s): they ride in every brief verbatim, and no order may exist next to a plan of the loop — start from a state with none`);
  if (state.planRefusal) throw new SeatRefusal(state.planRefusal.code, `the plan step of run ${state.run} ended (${state.planRefusal.at}): ${state.planRefusal.detail}`);
  const locked = switchesLockedWhy(stampDefaults(state)); // the plan is declared BEFORE the first spawn: after it, the tickets' seats, dependencies and interfaces are in use
  if (locked) throw new SeatRefusal('plan-after-spawn', `run ${state.run} already spawned (${locked}) — the plan of the loop is written before the first spawn`);
  const ids = plan.tickets.map((t) => t.id);
  const checked = checkPlan(plan, { tickets: ids });
  if (!checked.ok) throw new SeatRefusal('plan-invalid', checked.reasons.map((r) => `[${r.code}] ${r.detail}`).join('; '));
  let st = setPlan(state, ids, 'declare', now); // seat-records-off / plan-frozen
  for (const t of plan.tickets) st = applyTicketPatchCore(st, t.id, { dependsOn: [], spec: t.spec }, now, { specText: t.specText }); // #675: the full text rides with the reference, as `state set --spec-text` does by hand. pass 1: every ticket exists (a dependency may name a later one)
  for (const t of plan.tickets) st = applyTicketPatchCore(st, t.id, { dependsOn: t.dependsOn }, now);
  for (const [id, entries] of Object.entries(plan.interfaces)) st = applyTicketPatchCore(st, id, { interface: entries }, now);
  if (plan.contracts?.length) st = { ...st, contracts: plan.contracts.map((c) => ({ id: c.id, owner: c.owner, must: c.must, consumers: [...c.consumers], trigger: structuredClone(c.trigger), ...(c.scope !== undefined ? { scope: c.scope } : {}) })), updatedAt: now }; // #680: rendered in the briefs, answered in every approve
  if (plan.noSharedBehaviour?.length) st = { ...st, noSharedBehaviour: [...plan.noSharedBehaviour], updatedAt: now }; // #682: listed in the closing report
  const missing = planMissing(st);
  if (missing.length) throw new SeatRefusal('plan-incomplete', `the plan leaves ${missing.length} thing(s) missing: ${missing.join('; ')}`);
  return { ...st, loopPlan: { at: now, hash, attempts }, updatedAt: now };
}
