// #604 (spec #601 decision 2; ledger #613 FROZEN NAMES v1) — the plan of a run of the Boucle: a JSON file written by a single-use agent, CHECKED BY CODE, then recorded as the run's plan (#587).
// Pure (no fs, no Electron). The form is the whole contract: every ticket present, no cycle, each depended-on ticket carries an interface with at least one exact name in backticks,
// and NO free text (any key beyond the schema is refused `plan-free-text`): a run decision ("wait for X") cannot ride in a plan. The submit flow (attempts, the agent) is fanout-plan-host.ts.
import { createHash } from 'node:crypto';
import { CONTRACT_ID, CONTRACT_MUST_MAX, CONTRACT_SCOPE_MAX, EMITTER_RE, SPEC_TEXT_MAX, SeatRefusal, TRIGGER_NAME_MAX, TRIGGER_READ_MAX, applyTicketPatchCore, planMissing, setPlan, stampDefaults, switchesLockedWhy, type ContractTrigger, type FanoutState } from './fanout-state.ts';

export const PLAN_VERSION = 1;
export const PLAN_TITLE_MAX = 120;
export const PLAN_SPEC_MAX = 500;
export const PLAN_IFACE_MAX = 20_000;
/** Same shape as the state's ticket id (fanout-state.ts SAFE_TICKET): what a plan may name a ticket. */
export const TICKET_ID = /^[A-Za-z0-9][A-Za-z0-9._#:-]{0,63}$/;
const CTRL_LINE = /[\x00-\x1f\x7f]/;
const CTRL_TEXT = /[\x00-\x08\x0b-\x1f\x7f]/;

export const PLAN_REASON_CODES = ['plan-bad-json', 'plan-free-text', 'plan-ticket-missing', 'plan-ticket-unknown', 'plan-duplicate-ticket', 'plan-cycle', 'plan-interface-missing', 'plan-interface-no-name', 'plan-bad-dependency', 'plan-spec-text-missing', 'plan-spec-text-short', 'plan-contract-empty', 'plan-contract-unknown-ticket', 'plan-contract-self', 'plan-contract-duplicate', 'plan-interface-no-kind', 'plan-interface-no-shape', 'plan-interface-multi-name', 'plan-contract-missing', 'plan-no-shared-bad', 'plan-interface-no-where', 'plan-contract-no-trigger', 'plan-contract-no-emitters'] as const;
export type PlanReasonCode = (typeof PLAN_REASON_CODES)[number];
export interface PlanReason { code: PlanReasonCode; detail: string }

/** `specText` (#675) = the ticket's FULL description, verbatim (its sentences and numbered criteria are what the review is held to): recorded as `tickets.<id>.specText`. */
export interface PlanTicket { id: string; title: string; spec: string; specText: string; dependsOn: string[] }
/** #680 — a behaviour ONE ticket owns and others rely on (`must`, one line); the code renders it in the briefs of the owner, the consumers and their reviewers, and every approve answers it. */
/** Rule 2 — what sets the contract off: a `state` (preferred) or an `event`; an event lists the places that emit it TODAY (`<path>:<line>`, or `new <path>` for an event the owner creates). */
export type PlanTrigger = ContractTrigger;
/** #708 (R-B): `scope` = which entities the contract covers (text copied from the criteria); `trigger.read` = a regexp the consumer's code must contain at the line its `contractEvidence` cites. Both optional (absent = what it was). */
export interface PlanContract { id: string; owner: string; must: string; consumers: string[]; trigger: PlanTrigger; scope?: string }
const TRIGGER_FIX = 'add "trigger":{"kind":"state","name":"<the column / field value the owner writes>"} (preferred) or {"kind":"event","name":"<event>","emitters":["<path>:<line>",…]}';
/** Rule 2 — a contract names its trigger. null = refused (the reason is pushed); the caller keeps a placeholder so the rest of the plan is still checked. */
function triggerOf(raw: unknown, id: string, reasons: PlanReason[], normalised: PlanNormalisation[], pathExists?: (p: string) => boolean): PlanTrigger | null {
  const where = `contract ${id}`;
  if (raw === undefined || raw === null) { reasons.push({ code: 'plan-contract-no-trigger', detail: `${where}: no trigger — what sets it off? ${TRIGGER_FIX}` }); return null; }
  if (!isObj(raw) || Object.keys(raw).some((k) => !['kind', 'name', 'emitters', 'read'].includes(k)) || (raw.kind !== 'state' && raw.kind !== 'event') || typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > TRIGGER_NAME_MAX || CTRL_LINE.test(raw.name)) {
    reasons.push({ code: 'plan-contract-no-trigger', detail: `${where}: the trigger must be {kind: "state"|"event", name: <one printable line>, emitters?, read?} — ${TRIGGER_FIX}` });
    return null;
  }
  const name = raw.name.trim();
  let read: string | undefined; // #708 (R-B): the regexp the consumer's code must contain; a bad one is refused here, not at the first record
  if (raw.read !== undefined) {
    let ok = typeof raw.read === 'string' && !!raw.read.trim() && raw.read.length <= TRIGGER_READ_MAX && !CTRL_LINE.test(raw.read);
    if (ok) { try { new RegExp(raw.read as string); } catch { ok = false; } }
    if (!ok) { reasons.push({ code: 'plan-contract-no-trigger', detail: `${where}: trigger.read must be a valid regular expression on one printable line (at most ${TRIGGER_READ_MAX} characters), e.g. "ParcelState\\.ReturnedToSender|\\.state\\b" — the identifier the consumer's code reads` }); return null; }
    read = (raw.read as string).trim();
  }
  if (raw.kind === 'state') {
    if (raw.emitters !== undefined) { reasons.push({ code: 'plan-contract-no-trigger', detail: `${where}: a state trigger has no "emitters" (they belong to an event) — drop them, or make the trigger an event` }); return null; }
    return { kind: 'state', name, ...(read !== undefined ? { read } : {}) };
  }
  const em = raw.emitters;
  if (!Array.isArray(em) || em.length === 0) { reasons.push({ code: 'plan-contract-no-emitters', detail: `${where}: the event trigger ${name} lists no emitters — list every place that emits it today ("<path>:<line>", or "new <path>" when the owner creates it), or use a state trigger (preferred: the state the owner writes, not an event other code may already send)` }); return null; }
  const fixed = em.map((x) => (typeof x === 'string' ? normaliseEmitter(x, pathExists) : x));
  fixed.forEach((to, k) => { const from = em[k]; if (typeof from === 'string' && to !== from && typeof to === 'string' && EMITTER_RE.test(to)) normalised.push({ field: `${where} emitter of ${name}`, from: from.trim(), to }); });
  const bad = fixed.filter((x) => typeof x !== 'string' || !EMITTER_RE.test(x));
  if (bad.length) { reasons.push({ code: 'plan-contract-no-emitters', detail: `${where}: emitters of ${name} must each be "<path>:<line>" (where it is emitted today) or "new <path>", got ${bad.map((x) => JSON.stringify(x)).join(', ')}` }); return null; }
  return { kind: 'event', name, emitters: [...new Set(fixed as string[])], ...(read !== undefined ? { read } : {}) };
}
export interface Plan { version: 1; tickets: PlanTicket[]; interfaces: Record<string, string>; /** absent = none (a plan with no contract is what it was) */ contracts?: PlanContract[];
  /** #682 — `["A-B"]`: the dependency pairs the plan states share NO behaviour (no contract needed). Absent = none declared. */ noSharedBehaviour?: string[] }

/** parsePlan's refusal: every structural reason found, not only the first (the agent fixes them in ONE retry). */
export class PlanError extends Error {
  readonly reasons: PlanReason[];
  constructor(reasons: PlanReason[]) { super(reasons.map((r) => `[${r.code}] ${r.detail}`).join('; ')); this.reasons = reasons; }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const short = (s: string): string => (s.length > 60 ? `${s.slice(0, 57)}…` : s);
/** #720 — a field value as a refusal quotes it back: the exact text received (cut at 200), or `(absent)`. */
const received = (v: string | null): string => (v === null ? '(absent)' : JSON.stringify(v.length > 200 ? `${v.slice(0, 199)}…` : v));

/** #720 — a value the check read tolerantly and rewrote to its canonical form (logged by the submit: prose line + typed `plan` event). `field` = where in the plan, `from` = what the agent wrote. */
export interface PlanNormalisation { field: string; from: string; to: string }
/** `pathExists` (#720) = does this repo-relative path exist in the target tree (the checkouts the plan agent was given)? Absent = only `src/…`, `packages/…` and `<dir>/<file>.<ext>` count as repo paths. */
export interface PlanCheckOpts { pathExists?: (p: string) => boolean }
const WHERE_PATH = /^[\w@.\/-]+(?::\d+(?:-\d+)?)?$/;
const LINE_SUFFIX = /:\d+(?:-\d+)?$/;
/** #720 — the distinct repo paths a free text holds (a token with a `/` that starts at `src/` or `packages/`, ends in `.<ext>`, or exists in the tree; the first spelling of each, `:line` kept). `and/or`, `i.e.` and urls are not paths. */
export function repoPathsIn(text: string, pathExists?: (p: string) => boolean): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/[\s,;()\[\]{}<>"'`]+/)) {
    const tok = raw.replace(/[.:]+$/, '');
    if (!tok.includes('/') || tok.length > 200 || !WHERE_PATH.test(tok)) continue;
    const base = tok.replace(LINE_SUFFIX, '');
    if (!(/^(?:src|packages)\//.test(base) || /[^/]\.[A-Za-z0-9]{2,8}$/.test(base) || pathExists?.(base))) continue;
    if (!seen.has(base)) { seen.add(base); out.push(tok); }
  }
  return out;
}
/** #720 — the canonical `where` of a value: one that is already a path / `new <path>` is returned as written; prose holding EXACTLY ONE repo path becomes `new <path>` (it starts with the word `new`) or `<path>`. null = none (zero paths, or two or more). */
export function normaliseWhere(w: string, pathExists?: (p: string) => boolean): string | null {
  const v = w.trim();
  if (isWhere(v)) return v;
  const paths = repoPathsIn(v, pathExists);
  if (paths.length !== 1) return null;
  return /^new\b/i.test(v) ? `new ${paths[0]}` : paths[0];
}
const WHERE_CLAUSE = /((?:;\s*|\s)where:\s*)(\S.*?)\s*$/;
/** #720 — every entry line of an interface text with its `where` rewritten by {@link normaliseWhere} (a line with no usable where is left as written: the check refuses it, naming the value). */
function normaliseInterfaceText(text: string, key: string, norm: PlanNormalisation[], pathExists?: (p: string) => boolean): string {
  return text.split('\n').map((line) => {
    const names = interfaceNames(line);
    if (!names.length) return line;
    let raw = line;
    const km = /(\bkind:\s*)([A-Za-z]+)(?=\s*(?:;|$))/.exec(raw); // #720: `columns` / `method` → the kind the plural / alias names
    const kto = km ? canonicalKind(km[2]) : null;
    if (km && kto) { norm.push({ field: `interfaces.${key} \`${names[0]}\` kind`, from: km[2], to: kto }); raw = raw.slice(0, km.index) + km[1] + kto + raw.slice(km.index + km[0].length); }
    const wm = WHERE_CLAUSE.exec(raw);
    if (!wm) return raw;
    const to = normaliseWhere(wm[2], pathExists);
    if (to === null || to === wm[2].trim()) return raw;
    norm.push({ field: `interfaces.${key} \`${names[0]}\` where`, from: wm[2].trim(), to });
    return raw.slice(0, wm.index) + wm[1] + to;
  }).join('\n');
}
/** #720 — a `kind:` word that is no kind but plainly names one: the plural (`columns`) or a known alias (`method` = function, `endpoint` = route, `attribute` / `property` = field). null = it is a kind already, or none. */
const KIND_ALIASES: Readonly<Record<string, string>> = { method: 'function', endpoint: 'route', attribute: 'field', property: 'field' };
export function canonicalKind(word: string): string | null {
  const w = word.toLowerCase();
  if ((INTERFACE_KINDS as readonly string[]).includes(w)) return null;
  if (w.endsWith('s') && (INTERFACE_KINDS as readonly string[]).includes(w.slice(0, -1))) return w.slice(0, -1);
  const a = KIND_ALIASES[w] ?? (w.endsWith('s') ? KIND_ALIASES[w.slice(0, -1)] : undefined);
  return a ?? null;
}
const ANCHOR_EMITTER = /^([^\s:#]+)#L(\d+)(?:-L?(\d+))?$/;
/** #720 — an event emitter written `new <words> <path>` is `new <path>` (ONE repo path, its `:line` dropped), `path#L42` is `path:42`; anything else is returned as written. */
export function normaliseEmitter(x: string, pathExists?: (p: string) => boolean): string {
  const v = x.trim();
  const an = ANCHOR_EMITTER.exec(v); // #720: `path#L42` / `path#L42-L50` → `path:42` / `path:42-50`
  if (an && !EMITTER_RE.test(v)) { const r = `${an[1]}:${an[2]}${an[3] ? `-${an[3]}` : ''}`; if (EMITTER_RE.test(r)) return r; }
  if (EMITTER_RE.test(v) || !/^new\b/i.test(v)) return x;
  const paths = repoPathsIn(v, pathExists);
  return paths.length === 1 ? `new ${paths[0].replace(LINE_SUFFIX, '')}` : x;
}

/** The shape pass: collects every structural reason and builds the plan from what is usable (an unknown key is reported and dropped). `plan` null = nothing usable (not an object, no tickets list). */
function readPlan(raw: unknown, opts: PlanCheckOpts = {}): { plan: Plan | null; reasons: PlanReason[]; normalised: PlanNormalisation[] } {
  const reasons: PlanReason[] = [];
  const normalised: PlanNormalisation[] = [];
  const bad = (detail: string): void => { reasons.push({ code: 'plan-bad-json', detail }); };
  const free = (detail: string): void => { reasons.push({ code: 'plan-free-text', detail }); };
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return { plan: null, reasons: [{ code: 'plan-bad-json', detail: `not JSON: ${e instanceof Error ? e.message : String(e)}` }], normalised }; } }
  if (!isObj(v)) return { plan: null, reasons: [{ code: 'plan-bad-json', detail: 'the plan must be a JSON object {version, tickets, interfaces}' }], normalised };
  for (const k of Object.keys(v)) if (!['version', 'tickets', 'interfaces', 'contracts', 'noSharedBehaviour'].includes(k)) free(`unknown key "${k}" at the top of the plan — the plan holds only version, tickets, interfaces, contracts, noSharedBehaviour (no decisions, notes or order)`);
  let version: unknown = v.version;
  if (typeof version === 'string' && /^\s*1(?:\.0+)?\s*$/.test(version)) { normalised.push({ field: 'version', from: JSON.stringify(version), to: String(PLAN_VERSION) }); version = PLAN_VERSION; } // #720: "1" is 1
  if (version !== PLAN_VERSION) bad(`version must be ${PLAN_VERSION}`);
  if (!Array.isArray(v.tickets)) { bad('tickets must be a list of {id, title, spec, specText, dependsOn}'); return { plan: null, reasons, normalised }; }
  const tickets: PlanTicket[] = [];
  v.tickets.forEach((t, i) => {
    const at = `tickets[${i}]`;
    if (!isObj(t)) { bad(`${at} must be an object {id, title, spec, specText, dependsOn}`); return; }
    for (const k of Object.keys(t)) if (!['id', 'title', 'spec', 'specText', 'dependsOn'].includes(k)) free(`${at}: unknown key "${k}" — a ticket holds only id, title, spec, specText, dependsOn`);
    const id = typeof t.id === 'string' ? t.id : '';
    if (!TICKET_ID.test(id)) { bad(`${at}.id must be a ticket id (letters, digits, . _ # : -), got ${JSON.stringify(t.id)}`); return; }
    const where = `ticket ${id}`;
    let title = '';
    if (typeof t.title !== 'string' || !t.title.trim()) bad(`${where}: title must be a non-blank string`);
    else if (t.title.length > PLAN_TITLE_MAX || CTRL_LINE.test(t.title)) free(`${where}: title must be one printable line of at most ${PLAN_TITLE_MAX} characters (${t.title.length} given) — a title is a label, not a place for text`);
    else title = t.title.trim();
    let spec = '';
    if (typeof t.spec !== 'string' || !t.spec.trim()) bad(`${where}: spec must name where the ticket's text is (a file, a URL, a ledger section)`);
    else if (t.spec.length > PLAN_SPEC_MAX || CTRL_LINE.test(t.spec)) free(`${where}: spec must be one printable line of at most ${PLAN_SPEC_MAX} characters (a file, a URL, a ledger section)`);
    else spec = t.spec.trim();
    let specText = '';
    if (typeof t.specText !== 'string' || !t.specText.trim()) reasons.push({ code: 'plan-spec-text-missing', detail: `${where}: specText must be the ticket's full description, verbatim (the reviewer is held to its sentences and numbered criteria) — it is empty or absent` });
    else if (t.specText.length > SPEC_TEXT_MAX || CTRL_TEXT.test(t.specText)) free(`${where}: specText must be printable text of at most ${SPEC_TEXT_MAX} characters`);
    else if (title && t.specText.trim().length < title.length) reasons.push({ code: 'plan-spec-text-short', detail: `${where}: specText (${t.specText.trim().length} characters) is shorter than the title you give (${title.length}): copy the ticket's whole description, not a summary` });
    else specText = t.specText.replace(/\r\n/g, '\n');
    let dependsOn: string[] = [];
    if (!Array.isArray(t.dependsOn) || t.dependsOn.some((d) => typeof d !== 'string')) bad(`${where}: dependsOn must be a list of ticket ids ([] = none)`);
    else dependsOn = [...new Set((t.dependsOn as string[]).map((d) => d.trim()))];
    tickets.push({ id, title, spec, specText, dependsOn });
  });
  const ifaceEntries: Array<[string, string]> = [];
  if (v.interfaces === undefined) bad('interfaces must be an object {<ticket id>: <text>} ({} when no ticket is depended on)');
  else if (!isObj(v.interfaces)) bad('interfaces must be an object {<ticket id>: <text>}');
  else {
    for (const [k, t] of Object.entries(v.interfaces)) {
      if (typeof t !== 'string') { bad(`interfaces.${k} must be a string`); continue; }
      if (t.length > PLAN_IFACE_MAX || CTRL_TEXT.test(t)) { free(`interfaces.${k}: must be printable text of at most ${PLAN_IFACE_MAX} characters`); continue; }
      ifaceEntries.push([k, normaliseInterfaceText(t.replace(/\r\n/g, '\n'), k, normalised, opts.pathExists)]);
    }
  }
  const contracts: PlanContract[] = [];
  if (v.contracts !== undefined) {
    if (!Array.isArray(v.contracts)) bad('contracts must be a list of {id, owner, must, consumers, trigger} ([] = none)');
    else v.contracts.forEach((c, i) => {
      const at = `contracts[${i}]`;
      if (!isObj(c)) { bad(`${at} must be an object {id, owner, must, consumers, trigger}`); return; }
      for (const k of Object.keys(c)) if (!['id', 'owner', 'must', 'consumers', 'trigger', 'scope'].includes(k)) free(`${at}: unknown key "${k}" — a contract holds only id, owner, must, consumers, trigger, scope`);
      const id = typeof c.id === 'string' ? c.id : '';
      if (!CONTRACT_ID.test(id)) { bad(`${at}.id must be a short contract id (letters, digits, . _ # : -, at most 40), got ${JSON.stringify(c.id)}`); return; }
      const where = `contract ${id}`;
      let must = '';
      if (typeof c.must !== 'string' || !c.must.trim()) reasons.push({ code: 'plan-contract-empty', detail: `${where}: must is empty — name the behaviour the owner provides (one sentence)` });
      else if (c.must.length > CONTRACT_MUST_MAX || CTRL_LINE.test(c.must)) free(`${where}: must must be one printable line of at most ${CONTRACT_MUST_MAX} characters`);
      else must = c.must.trim();
      const owner = typeof c.owner === 'string' ? c.owner.trim() : '';
      if (!TICKET_ID.test(owner)) bad(`${where}: owner must be a ticket id, got ${JSON.stringify(c.owner)}`);
      let consumers: string[] = [];
      if (!Array.isArray(c.consumers) || c.consumers.some((d) => typeof d !== 'string')) bad(`${where}: consumers must be a list of ticket ids`);
      else if (!c.consumers.length) reasons.push({ code: 'plan-contract-empty', detail: `${where}: consumers is empty — a contract is a behaviour OTHER tickets rely on` });
      else consumers = [...new Set((c.consumers as string[]).map((d) => d.trim()))];
      let scope: string | undefined;
      if (c.scope !== undefined) {
        if (typeof c.scope !== 'string' || !c.scope.trim() || c.scope.length > CONTRACT_SCOPE_MAX || CTRL_LINE.test(c.scope)) free(`${where}: scope must be one printable line of at most ${CONTRACT_SCOPE_MAX} characters (which entities the contract covers, copied from the criteria)`);
        else scope = c.scope.trim();
      }
      const trig = triggerOf(c.trigger, id, reasons, normalised, opts.pathExists);
      if (trig) contracts.push({ id, owner, must, consumers, trigger: trig, ...(scope !== undefined ? { scope } : {}) });
      else contracts.push({ id, owner, must, consumers, trigger: { kind: 'state', name: '' } }); // refused above (a reason is recorded): placeholder so the other checks still run
    });
  }
  let noShared: string[] = [];
  if (v.noSharedBehaviour !== undefined) {
    if (!Array.isArray(v.noSharedBehaviour) || v.noSharedBehaviour.some((d) => typeof d !== 'string' || !d.trim() || d.length > NO_SHARED_MAX)) bad(`noSharedBehaviour must be a list of "<ticket>-<ticket>" pairs (each at most ${NO_SHARED_MAX} characters; [] = none)`);
    else noShared = [...new Set((v.noSharedBehaviour as string[]).map((d) => d.trim()))];
  }
  return { plan: { version: PLAN_VERSION, tickets, interfaces: Object.fromEntries(ifaceEntries), ...(contracts.length ? { contracts } : {}), ...(noShared.length ? { noSharedBehaviour: noShared } : {}) }, reasons, normalised };
}

export const NO_SHARED_MAX = 130;
export const NAME_MAX = 80;
const HTTP_METHOD = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
/** Placeholders and filler that are one token but no name. */
const NOT_A_NAME = new Set(['it', 'this', 'that', 'the', 'thing', 'things', 'stuff', 'todo', 'tbd', 'tba', 'fixme', 'wip', 'none', 'na', 'n/a', 'name', 'names', 'foo', 'bar', 'baz', 'xxx', 'etc']);
/** A name is ONE token — an identifier / column / route / event (`orders.status`, `OrderCreated`, `/orders/:id`) — or `METHOD /path` (`POST /orders`): ≤ 80 chars, a letter in it, not a placeholder. A span of words is a sentence, not a name. */
export function isExactName(span: string): boolean {
  const n = span.trim();
  if (n.length < 2 || n.length > NAME_MAX || !/[A-Za-z]/.test(n) || CTRL_LINE.test(n)) return false;
  if (NOT_A_NAME.has(n.toLowerCase())) return false;
  const parts = n.split(/\s+/);
  if (parts.length === 1) return true;
  return parts.length === 2 && HTTP_METHOD.test(parts[0]) && parts[1].startsWith('/');
}

/** The exact names an interface text holds: its backticked spans that pass {@link isExactName}. Prose around the names is allowed; a backticked sentence is not a name. */
export function interfaceNames(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/`([^`\n]{2,200})`/g)) if (isExactName(m[1])) out.push(m[1].trim());
  return out;
}

/** #682 — what an interface entry says it IS: the kinds a dependent can build against (a table column, a field, an event, a function, a route; a query / mutation of an API). */
export const INTERFACE_KINDS = ['field', 'column', 'event', 'function', 'route', 'query', 'mutation'] as const;
/** One interface entry = one line holding ONE name in backticks, then `kind: <kind>; shape: <type, or the payload's fields>; where: <path of the existing code it extends | new <module path>>` (no backticks after the name). */
/** `kindRaw` / `shapeRaw` / `whereRaw` (#720) = the value as written (null = the field is absent): what a refusal quotes back. */
export interface InterfaceEntry { line: string; names: string[]; kind: string | null; shape: string | null; where: string | null; kindRaw: string | null; shapeRaw: string | null; whereRaw: string | null }
/** #682: `where` = a path (`src/orders/order.ts`, `…:42`) of the code the name extends, or `new <module path>`; `new` alone or a sentence is none. */
export function isWhere(w: string): boolean {
  const rest = w.trim().replace(/^new\b\s*:?\s*/i, '');
  return rest.length > 0 && rest.length <= 200 && WHERE_PATH.test(rest) && /[/.]/.test(rest);
}
/** The entries of an interface text: every line that holds an exact name (a line with none is prose, ignored). `kind` null = absent or not one of {@link INTERFACE_KINDS}; `shape` null = absent or filler. */
export function interfaceEntries(text: string): InterfaceEntry[] {
  const out: InterfaceEntry[] = [];
  for (const raw of text.split('\n')) {
    const names = interfaceNames(raw);
    if (!names.length) continue;
    const kr = /\bkind:\s*([^;\s][^;]*)?/.exec(raw)?.[1]?.trim() ?? null;
    const k = /\bkind:\s*([A-Za-z]+)/.exec(raw)?.[1]?.toLowerCase() ?? null;
    const wm = /(?:;\s*|\s)where:\s*(\S.*?)\s*$/.exec(raw);
    const sh = /\bshape:\s*(\S.*?)\s*$/.exec(wm ? raw.slice(0, wm.index) : raw)?.[1] ?? null;
    const shapeOk = sh !== null && sh.length >= 2 && /[A-Za-z]/.test(sh) && !NOT_A_NAME.has(sh.toLowerCase());
    out.push({ line: raw.trim(), names, kind: k && (INTERFACE_KINDS as readonly string[]).includes(k) ? k : null, shape: shapeOk ? sh : null, where: wm && isWhere(wm[1]) ? wm[1].trim() : null, kindRaw: kr, shapeRaw: sh, whereRaw: wm ? wm[1].trim() : null });
  }
  return out;
}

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
const sharesContract = (plan: Plan, a: string, b: string): boolean => (plan.contracts ?? []).some((c) => { const m = [c.owner, ...c.consumers]; return m.includes(a) && m.includes(b); });

/** `raw` = the parsed JSON, or its text. Throws PlanError (every structural reason: bad JSON, a wrong type, a free-text key or an over-long label). The graph is checkPlan's. */
export function parsePlan(raw: unknown, opts: PlanCheckOpts = {}): Plan {
  const { plan, reasons } = readPlan(raw, opts);
  if (reasons.length || !plan) throw new PlanError(reasons.length ? reasons : [{ code: 'plan-bad-json', detail: 'unreadable plan' }]);
  return plan;
}

/** The graph against the run's ticket list: every ticket present once, none unknown, dependencies inside the list, no cycle, an interface (with ≥ 1 exact name) for EVERY depended-on ticket. `ok` = no reason. */
export function checkPlan(plan: Plan, ticketIds: string[]): { ok: boolean; reasons: PlanReason[] } {
  const reasons: PlanReason[] = [];
  const want = [...new Set(ticketIds)];
  if (!plan.tickets.length) reasons.push({ code: 'plan-ticket-missing', detail: 'the plan holds no ticket' });
  const seen = new Map<string, number>();
  for (const t of plan.tickets) seen.set(t.id, (seen.get(t.id) ?? 0) + 1);
  for (const [id, n] of seen) if (n > 1) reasons.push({ code: 'plan-duplicate-ticket', detail: `ticket ${id} appears ${n} times` });
  for (const id of want) if (!seen.has(id)) reasons.push({ code: 'plan-ticket-missing', detail: `ticket ${id} is in the run and not in the plan` });
  for (const id of seen.keys()) if (!want.includes(id)) reasons.push({ code: 'plan-ticket-unknown', detail: `ticket ${id} is in the plan and not in the run (${want.join(', ')})` });
  const known = new Set(plan.tickets.map((t) => t.id));
  for (const t of plan.tickets) for (const d of t.dependsOn) {
    if (d === t.id) reasons.push({ code: 'plan-bad-dependency', detail: `${t.id} depends on itself` });
    else if (!known.has(d)) reasons.push({ code: 'plan-bad-dependency', detail: `${t.id} depends on ${d}, which is not a ticket of the plan` });
  }
  const cycle = findCycle(plan);
  if (cycle) reasons.push({ code: 'plan-cycle', detail: `dependency cycle: ${cycle.join(' -> ')}` });
  for (const k of Object.keys(plan.interfaces)) if (!known.has(k)) reasons.push({ code: 'plan-ticket-unknown', detail: `interfaces.${k}: ${k} is not a ticket of the plan` });
  const cids = new Map<string, number>();
  for (const c of plan.contracts ?? []) {
    cids.set(c.id, (cids.get(c.id) ?? 0) + 1);
    if (!known.has(c.owner)) reasons.push({ code: 'plan-contract-unknown-ticket', detail: `contract ${c.id}: owner ${c.owner} is not a ticket of the plan (${[...known].join(', ')})` });
    for (const d of c.consumers) {
      if (d === c.owner) reasons.push({ code: 'plan-contract-self', detail: `contract ${c.id}: ${d} is both the owner and a consumer` });
      else if (known.has(d) === false) reasons.push({ code: 'plan-contract-unknown-ticket', detail: `contract ${c.id}: consumer ${d} is not a ticket of the plan (${[...known].join(', ')})` });
    }
  }
  for (const [id, n] of cids) if (n >= 2) reasons.push({ code: 'plan-contract-duplicate', detail: `contract ${id} appears ${n} times` });
  const depended = [...new Set(plan.tickets.flatMap((t) => t.dependsOn).filter((d) => known.has(d)))];
  for (const d of depended) {
    const text = Object.hasOwn(plan.interfaces, d) ? plan.interfaces[d] : undefined; // a ticket named `constructor` is not an inherited member
    if (text === undefined || !text.trim()) reasons.push({ code: 'plan-interface-missing', detail: `${d} is depended on by ${plan.tickets.filter((t) => t.dependsOn.includes(d)).map((t) => t.id).join(', ')} and has no interface — add interfaces.${d}` });
    else if (!interfaceNames(text).length) reasons.push({ code: 'plan-interface-no-name', detail: `interfaces.${d} holds no exact name in backticks — ONE token or \`METHOD /path\` (\`orders.status\`, \`POST /orders\`, \`OrderCreated\`), at most ${NAME_MAX} chars: "${short(text.trim())}"` });
    else {
      const by = plan.tickets.filter((t) => t.dependsOn.includes(d)).map((t) => t.id).join(', ');
      for (const e of interfaceEntries(text)) { // #682: a name alone is not frozen — its kind and its shape are
        const at = `interfaces.${d} (${by} build on it): "${short(e.line)}"`;
        if (e.names.length > 1) reasons.push({ code: 'plan-interface-multi-name', detail: `${at} holds ${e.names.length} names on one line — ONE entry per line: \`name\` — kind: <${INTERFACE_KINDS.join('|')}>; shape: <type or payload fields>` });
        if (!e.kind) reasons.push({ code: 'plan-interface-no-kind', detail: `${at} has no kind (kind received: ${received(e.kindRaw)}) — add \`kind: <${INTERFACE_KINDS.join('|')}>\`` });
        if (!e.shape) reasons.push({ code: 'plan-interface-no-shape', detail: `${at} has no shape (shape received: ${received(e.shapeRaw)}) — add \`shape: <the type, or the payload's fields>\` (e.g. \`shape: string\`, \`shape: { parcelId: string, at: ISO date }\`)` });
        if (!e.where) {
          const found = repoPathsIn(e.whereRaw ?? '');
          const why = e.whereRaw === null ? 'no where on the line' : found.length ? `${found.length} repo paths in it (${found.join(', ')}): keep the ONE the name lives in` : 'no repo path in it';
          reasons.push({ code: 'plan-interface-no-where', detail: `${at} has no where (where received: ${received(e.whereRaw)}; ${why}) — add \`where: <path of the existing code it extends>\` or \`where: new <module path>\` (e.g. \`where: src/orders/order.ts\`, \`where: new src/orders/events.ts\`; a line holding ONE repo path is read as that path): read the target repo, do not guess` });
        }
      }
    }
  }
  const pairs = new Map<string, [string, string]>(); // #682: every direct dependency, dependency first
  for (const t of plan.tickets) for (const d of t.dependsOn) if (known.has(d) && d !== t.id) pairs.set(`${d}-${t.id}`, [d, t.id]);
  const declared = new Set<string>();
  for (const entry of plan.noSharedBehaviour ?? []) {
    const pr = resolveDependencyPair(entry, plan);
    if (!pr) reasons.push({ code: 'plan-no-shared-bad', detail: `noSharedBehaviour "${entry}" is not a pair of tickets joined by a dependency (pairs: ${[...pairs.keys()].join(', ') || 'none'})` });
    else if (sharesContract(plan, pr[0], pr[1])) reasons.push({ code: 'plan-no-shared-bad', detail: `noSharedBehaviour "${entry}" contradicts a contract naming both ${pr[0]} and ${pr[1]} — keep the contract or drop the declaration` });
    else declared.add(`${pr[0]}-${pr[1]}`), declared.add(`${pr[1]}-${pr[0]}`);
  }
  for (const [label, [a, b]] of pairs) if (!sharesContract(plan, a, b) && !declared.has(label)) reasons.push({ code: 'plan-contract-missing', detail: `${label}: ${b} depends on ${a} and no contract names both — add a contract {owner, must, consumers} for the behaviour ${b} relies on, or state "noSharedBehaviour": ["${label}"] if they share none` });
  return { ok: reasons.length === 0, reasons };
}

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

/** Shape + graph in one pass (what the submit verb answers with): ALL the reasons, so one retry can fix them all. */
export function validatePlan(raw: unknown, ticketIds: string[], opts: PlanCheckOpts = {}): { ok: boolean; plan: Plan | null; reasons: PlanReason[]; normalised: PlanNormalisation[] } {
  const pre: PlanNormalisation[] = [];
  let input = raw;
  if (typeof raw === 'string') { try { input = JSON.parse(raw); } catch { input = raw; } } // an unreadable text is readPlan's to refuse
  input = normaliseTicketCase(input, ticketIds, pre);
  const { plan, reasons, normalised } = readPlan(input, opts);
  const graph = plan ? checkPlan(plan, ticketIds).reasons : [];
  const all = [...reasons, ...graph];
  return { ok: all.length === 0, plan: all.length === 0 ? plan : null, reasons: all, normalised: [...pre, ...normalised] };
}

/** sha256 of the normalised plan (tickets in the plan's order, fixed key order): the `loopPlan.hash`. */
export function planHash(plan: Plan): string {
  const norm = { version: plan.version, tickets: plan.tickets.map((t) => ({ id: t.id, title: t.title, spec: t.spec, specText: t.specText, dependsOn: t.dependsOn })), interfaces: Object.fromEntries(Object.keys(plan.interfaces).sort().map((k) => [k, plan.interfaces[k]])), ...(plan.contracts?.length ? { contracts: plan.contracts.map((c) => ({ id: c.id, owner: c.owner, must: c.must, consumers: c.consumers, trigger: c.trigger, ...(c.scope !== undefined ? { scope: c.scope } : {}) })) } : {}), ...(plan.noSharedBehaviour?.length ? { noSharedBehaviour: plan.noSharedBehaviour } : {}) };
  return createHash('sha256').update(JSON.stringify(norm)).digest('hex');
}

/** Record `plan` as the run's plan (#587): `setPlan`, per ticket `dependsOn` (+ `depsDeclared`), `spec`, the interface v1 of each depended-on ticket, and the `loopPlan` marker. Pure. Needs seatRecords=on
 *  (`[seat-records-off]`); a run that already holds a DIFFERENT loop plan is refused `[plan-already-applied]` (the same plan again is a no-op). `attempts` = submissions it took (default 1). The plan is re-checked here: a plan that does not pass is never recorded. */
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
  const checked = checkPlan(plan, ids);
  if (!checked.ok) throw new SeatRefusal('plan-invalid', checked.reasons.map((r) => `[${r.code}] ${r.detail}`).join('; '));
  let st = setPlan(state, ids, 'declare', now); // seat-records-off / plan-frozen
  for (const t of plan.tickets) st = applyTicketPatchCore(st, t.id, { dependsOn: [], spec: t.spec }, now, { specText: t.specText }); // #675: the full text rides with the reference, as `state set --spec-text` does by hand. pass 1: every ticket exists (a dependency may name a later one)
  for (const t of plan.tickets) st = applyTicketPatchCore(st, t.id, { dependsOn: t.dependsOn }, now);
  for (const [id, text] of Object.entries(plan.interfaces)) st = applyTicketPatchCore(st, id, { interface: text }, now);
  if (plan.contracts?.length) st = { ...st, contracts: plan.contracts.map((c) => ({ id: c.id, owner: c.owner, must: c.must, consumers: [...c.consumers], trigger: { ...c.trigger, ...(c.trigger.emitters ? { emitters: [...c.trigger.emitters] } : {}) }, ...(c.scope !== undefined ? { scope: c.scope } : {}) })), updatedAt: now }; // #680: rendered in the briefs, answered in every approve
  if (plan.noSharedBehaviour?.length) st = { ...st, noSharedBehaviour: [...plan.noSharedBehaviour], updatedAt: now }; // #682: listed in the closing report
  const missing = planMissing(st);
  if (missing.length) throw new SeatRefusal('plan-incomplete', `the plan leaves ${missing.length} thing(s) missing: ${missing.join('; ')}`);
  return { ...st, loopPlan: { at: now, hash, attempts }, updatedAt: now };
}
