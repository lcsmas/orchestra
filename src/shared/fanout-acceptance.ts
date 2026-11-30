// #510 — frozen acceptance tests: the PURE half. State transitions (freeze / amend), the amend decision check, the gate's receipt and
// deliver's receipt verdict. I/O (git, gh, fs, running the command) lives in src/cli/fanout-acceptance.ts; the state schema in fanout-state.ts.
import {
  FanoutStateError,
  SeatRefusal,
  acceptanceHash,
  assertAcceptancePath,
  blankTicket,
  assertConfigMatchesRun,
  freezeAtFirstSpawn,
  planMissing,
  seatRecordsOn,
  stampDefaults,
  switchesOf,
  parseRunArgv,
  type AcceptFlow,
  type Acceptance,
  type FanoutState,
  type FreezeCheck,
  type TicketState,
} from './fanout-state.ts';
import { harnessBriefLines, type ResolvedHarness } from './fanout-harness.ts';

export const MIN_SPEC_SENTENCE = 12;

export type AcceptanceReason = 'frozen-test-changed' | 'frozen-config-changed' | 'frozen-test-failed' | 'acceptance-unproven' | 'acceptance-stale-checkout';
export type DeliverAcceptanceReason = 'frozen-test-changed' | 'frozen-config-changed' | 'frozen-test-failed' | 'acceptance-unproven' | 'acceptance-stale';

/** The gate's proof for ONE head. #512: it is keyed on CONTENT — `tree` (git tree of `head`) and `ticket` bind it to what was run; both optional so an older receipt (head-only) still parses and stays head-keyed. */
export interface Receipt { head: string; hash: string; ok: boolean; tree?: string; ticket?: string }
/** `previous` (#540) = the file holds an OLDER recorded version of a harness-only-amended set (`acceptableBytes`): accepted, the amended bytes are the ones run. */
export interface FileStatus { path: string; status: 'same' | 'previous' | 'changed' | 'missing'; /** #542: this entry is the command's runner config, not a frozen test */ config?: true }
/** What `fanout gate` prints under `acceptance` (frozen interface, #511). */
export interface GateAcceptance {
  ok: boolean;
  hash: string;
  files: FileStatus[];
  /** #542: the runner config the command names, read in the candidate checkout against the sha256 recorded at freeze (absent = the command names none) */
  config?: FileStatus;
  ran: { cmd: string; exit: number } | null;
  receipt: Receipt;
  reason?: AcceptanceReason;
  detail?: string;
  /** #540 — the files that held a previous harness-only version: the gate ran the amended bytes from `source`, not the candidate's. */
  amendedFrom?: { branch: string | null; head: string; files: string[] };
}

/** Whitespace-normalised, for matching a spec sentence inside a decision body. */
export const normaliseSentence = (s: string): string => s.replace(/\s+/g, ' ').trim();

export function parseFileList(v: string): string[] {
  const out = v.split(',').map((x) => x.trim()).filter(Boolean);
  if (out.length === 0) throw new FanoutStateError('--files needs at least one path');
  for (const p of out) assertAcceptancePath(p);
  if (new Set(out).size !== out.length) throw new FanoutStateError('--files lists a path twice');
  return out;
}

function ticketOf(state: FanoutState, id: string): TicketState | undefined {
  return state.tickets[id];
}

// ── #515: the forced flow (auto-spawned writer, gate wait, deliver pending, waiver) ─────────────────────────────

/** none = no such ticket · waived = coordinator escape recorded · frozen = tests frozen · pending = spec registered, nothing frozen, not waived (a writer is owed) ·
 *  unspecified = no spec, nothing frozen, not waived (no writer will come: `deliver` refuses until it is frozen, waived or `--no-acceptance-gate`d — #515 review M3). */
export type AcceptancePhase = 'none' | 'waived' | 'frozen' | 'pending' | 'unspecified';
export function acceptancePhase(t: TicketState | undefined): AcceptancePhase {
  if (!t) return 'none';
  if (t.acceptance) return 'frozen';
  if (t.accept?.waived) return 'waived';
  return t.spec ? 'pending' : 'unspecified';
}

/** #554 — is the acceptance feature (#510 frozen tests + #515 forced flow + the auto-spawned writer) ON for this run? Off = no writer is spawned, no gate / deliver / `state` asks for a frozen test. */
export const acceptanceOn = (state: FanoutState): boolean => switchesOf(state).acceptance === 'on';
export const ACCEPTANCE_OFF = 'the acceptance switch is OFF for this run (state show prints the switches): no test writer is spawned and no frozen test is asked of any ticket';
/** A refusal (exit 2 at the verbs), not a usage error: the verb is well-formed, the run just has the feature off. */
export class AcceptanceOffError extends FanoutStateError {}
export function assertAcceptanceOn(state: FanoutState, what: string): void {
  if (!acceptanceOn(state)) throw new AcceptanceOffError(`cannot ${what}: ${ACCEPTANCE_OFF}`);
}

/** How long a gate waits for the freeze by default (s): under the 10-minute ceiling of a foreground tool call. `--accept-wait <s>` overrides (0 = do not wait). */
export const GATE_WAIT_DEFAULT_SEC = 480;
export const GATE_WAIT_MAX_SEC = 3600;

/** The ONE shared branch the frozen tests are published to (outside what the target's CI runs). */
export const acceptanceBranch = (run: string): string => `acceptance/${run}`;

/** `accept-<ticket>`: a spawn name the naming policy accepts (letters, digits, . _ - only). */
export function acceptorName(ticket: string): string {
  const slug = ticket.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').replace(/\.{2,}/g, '.').slice(0, 60);
  return `accept-${slug || 'ticket'}`;
}

const withAccept = (t: TicketState, f: Partial<AcceptFlow>): AcceptFlow => ({ acceptor: null, wait: null, waived: null, ...(t.accept ?? {}), ...f });

/** The writer's brief: the spec + the ticket ONLY — never an implementer branch (the writer must derive the tests from the spec, not from the code).
 *  #538: `harness` (declared | discovered | none — fanout-harness.ts) adds the repo's integration harness + its two requirements (full-module boot, per-test execution context);
 *  absent or `none` keeps the self-contained wording byte-identical (none adds ONE line saying so); only a DECLARED harness replaces it (a FOUND one is conditional, the wording stays). */
export function acceptorBrief(o: { run: string; ticket: string; spec: string; repo: string | null; target: string; harness?: ResolvedHarness | null }): string {
  const h = o.harness ?? null;
  const withHarness = h !== null && h.source === 'declared'; // a FOUND harness is conditional (fanout-harness.ts): the self-contained wording stays
  return [
    `You write the frozen ACCEPTANCE TESTS of ticket ${o.ticket} (vague run ${o.run}). Orchestra spawned you; you never see the implementer's code, and nobody waits for you: the implementer starts at dispatch.`,
    `Spec: ${o.spec}  (read the spec and the ticket ${o.ticket} — nothing else: do NOT read any implementer branch or PR for this ticket).`,
    withHarness
      ? `Write tests that fail without the feature and pass with it, derived from the spec's sentences, as test files of your own (they import the production code by path and the repo's integration harness below; no other helper, config or fixture outside the files you freeze). Commit them in your worktree.`
      : `Write tests that fail without the feature and pass with it, derived from the spec's sentences, as self-contained files (they import the production code by path; no helper, config or fixture outside the files you freeze). Commit them in your worktree.`,
    ...(h ? harnessBriefLines(h, o.target) : []),
    `Then freeze them: \`orchestra fanout acceptance freeze ${o.ticket} --run ${o.run} --files <p1,p2,…> --run-cmd "<runner> <the same paths>"\` — a DIRECT runner call (e.g. \`node --test tests/x.test.ts\`; \`orchestra fanout acceptance --help\` lists the runners). It publishes the files to branch ${acceptanceBranch(o.run)}${o.repo ? ` of ${o.repo}` : ''} and tells the ticket's implementer and verifier the path + command.`,
    `Finish with ONE \`orchestra fanout status ${o.ticket} done --run ${o.run} "<one line>"\` (it closes your task). The loop or your coordinator is your only correspondent: no other bus message. You may freeze only ticket ${o.ticket}.`,
  ].join('\n');
}

/** The bus status the host posts to the ticket's implementer and verifier when the freeze lands. */
export function frozenStatusText(o: { run: string; ticket: string; files: string[]; runCmd: string; branch: string; head: string }): string {
  return `acceptance tests of ${o.ticket} are FROZEN @ ${o.head.slice(0, 12)} on ${o.branch}: ${o.files.join(', ')}. Run: ${o.runCmd}. Implementer: \`git fetch origin ${o.branch} && git checkout origin/${o.branch} -- ${o.files.join(' ')}\` (copy unchanged; do not edit). Verifier: \`fanout gate --ticket ${o.ticket} --run ${o.run} --cwd <checkout>\` runs them (a gate that waited resumes now).`;
}

/** Who the freeze status goes to: the ticket's implementer and verifier, de-duplicated, never the writer itself. */
export function frozenRecipients(t: TicketState, writer: string | null): string[] {
  return [...new Set([t.implementer, t.verifier].filter((x): x is string => !!x && x !== writer))];
}

/** A claim (`acceptor.id` null, no error) older than this is a spawn that never settled (the app died mid-spawn): it is re-claimable. */
export const CLAIM_STALE_SEC = 300;
export function claimIsStale(a: { id: string | null; error?: string; at: string }, nowIso: string): boolean {
  return a.id === null && !a.error && Date.parse(nowIso) - Date.parse(a.at) > CLAIM_STALE_SEC * 1000;
}

/** Claim the ticket's writer slot (id null = spawn in flight). Throws when a live writer already exists / the tests are frozen / waived / no spec.
 *  A failed or stale claim is retaken; `replace` (the coordinator's `acceptance spawn --replace`: its writer died, was archived…) retakes a settled one too. */
export function claimAcceptor(state0: FanoutState, id: string, name: string, now: string, o: { replace?: boolean } = {}): FanoutState {
  const state = stampDefaults(state0); // #559: before the claim — the writer spawn is the spawn that must not read as a legacy run
  assertAcceptanceOn(state, `claim a writer for ${id}`); // #554: the spawn is ABSENT with the switch off — the host's only door is this claim
  if (seatRecordsOn(state)) { // #587: the writer spawn is a spawn — the plan and the interfaces hold first
    const missing = planMissing(state);
    if (missing.length) throw new SeatRefusal('plan-incomplete', `${id}: cannot spawn its acceptance writer — ${missing.length} thing(s) missing from the plan: ${missing.join('; ')}`);
  }
  const t = state.tickets[id];
  if (!t) throw new FanoutStateError(`ticket ${id} is not in the fanout state`);
  if (!t.spec) throw new FanoutStateError(`${id}: no spec registered (\`state set ${id} --spec <file|url|ledger section>\`) — the writer's brief is the spec`);
  if (t.acceptance) throw new FanoutStateError(`${id}: acceptance tests are already frozen`);
  if (t.accept?.waived) throw new FanoutStateError(`${id}: acceptance is waived (${t.accept.waived.decision})`);
  const a = t.accept?.acceptor;
  if (a && !a.error && !o.replace && !claimIsStale(a, now)) throw new FanoutStateError(`${id}: a writer was already spawned (${a.name}${a.id ? ` ${a.id}` : ', spawn in flight'})`);
  return freezeAtFirstSpawn({ ...state, tickets: { ...state.tickets, [id]: { ...t, accept: withAccept(t, { acceptor: { id: null, name, at: now } }), updatedAt: now } }, updatedAt: now }, now); // #554: a writer spawn is a spawn of the run
}
/** Record the spawn's outcome: the writer's id, or the error (the slot stays retryable). */
export function settleAcceptor(state: FanoutState, id: string, r: { id: string } | { error: string }, now: string): FanoutState {
  const t = state.tickets[id];
  const a = t?.accept?.acceptor;
  if (!t || !a) return state;
  const acceptor = 'id' in r ? { id: r.id, name: a.name, at: now } : { id: null, name: a.name, at: a.at, error: r.error.slice(0, 500) };
  return { ...state, tickets: { ...state.tickets, [id]: { ...t, accept: withAccept(t, { acceptor }), updatedAt: now } }, updatedAt: now };
}

/** Coordinator-only escape for a ticket that cannot have acceptance tests (with or without a registered spec). Refused once tests are frozen. */
export function waiveInto(state: FanoutState, id: string, w: { decision: string; reason: string; now: string }): FanoutState {
  assertAcceptanceOn(state, `waive acceptance for ${id}`);
  const t = state.tickets[id];
  if (!t) throw new FanoutStateError(`ticket ${id} is not in the fanout state`);
  if (t.acceptance) throw new FanoutStateError(`${id}: acceptance tests are frozen — there is nothing to waive (amend them with a ledger decision)`);
  if (t.accept?.waived) throw new FanoutStateError(`${id}: already waived (${t.accept.waived.decision})`);
  if (!w.reason.trim()) throw new FanoutStateError('a waiver needs --reason');
  return { ...state, tickets: { ...state.tickets, [id]: { ...t, accept: withAccept(t, { wait: null, waived: { decision: w.decision, reason: w.reason.trim(), at: w.now } }), updatedAt: w.now } }, updatedAt: w.now };
}

/** `deliver --no-acceptance-gate` leaves its trace on the ticket (a coordinator escape is never silent): the same record a waiver writes, with the bypass as the decision. */
export function bypassInto(state: FanoutState, id: string, b: { head: string; now: string }): FanoutState {
  const t = state.tickets[id];
  if (!t || t.acceptance || t.accept?.waived) return state;
  return { ...state, tickets: { ...state.tickets, [id]: { ...t, accept: withAccept(t, { wait: null, waived: { decision: 'deliver --no-acceptance-gate', reason: `merged without frozen acceptance tests at ${b.head.slice(0, 12)}`, at: b.now } }), updatedAt: b.now } }, updatedAt: b.now };
}

/** The gate's wait window for a ticket pending its freeze: reuse a still-open window (a concurrent gate), else open a new one of `boundSec`. */
export function openWait(state: FanoutState, id: string, boundSec: number, nowMs: number): { state: FanoutState; wait: NonNullable<AcceptFlow['wait']> } {
  const t = state.tickets[id];
  if (!t) throw new FanoutStateError(`ticket ${id} is not in the fanout state`);
  const cur = t.accept?.wait;
  if (cur && Date.parse(cur.deadline) > nowMs) return { state, wait: cur };
  const wait = { since: new Date(nowMs).toISOString(), deadline: new Date(nowMs + boundSec * 1000).toISOString(), boundSec };
  return { state: { ...state, tickets: { ...state.tickets, [id]: { ...t, accept: withAccept(t, { wait }) } } }, wait };
}

/** Record the frozen set on `id` (creating the ticket, like `state set`). Refused when one is already frozen: that is an amend. */
export function freezeInto(
  state: FanoutState, id: string,
  f: { files: Record<string, string>; run: string; config?: Acceptance['config']; source: Acceptance['source']; now: string; freezeCheck?: FreezeCheck },
): FanoutState {
  assertAcceptanceOn(state, `freeze tests for ${id}`);
  const cur = ticketOf(state, id);
  if (cur?.acceptance) throw new FanoutStateError(`${id}: acceptance tests are already frozen (hash ${cur.acceptance.hash.slice(0, 12)}) — change them with \`orchestra fanout acceptance amend\` (coordinator, ledger decision)`);
  if (Object.keys(f.files).length === 0) throw new FanoutStateError('no files to freeze');
  parseRunArgv(f.run, Object.keys(f.files));
  assertConfigMatchesRun(f.run, Object.keys(f.files), f.config, id);
  const acceptance: Acceptance = { files: f.files, hash: acceptanceHash(f.files, f.run, f.config), run: f.run, ...(f.config ? { config: f.config } : {}), source: f.source, frozenAt: f.now, amendments: [], ...(f.freezeCheck ? { freezeCheck: f.freezeCheck } : {}) };
  const base: TicketState = cur ?? blankTicket(f.now);
  return { ...state, tickets: { ...state.tickets, [id]: { ...base, acceptance, ...(base.accept?.wait ? { accept: { ...base.accept, wait: null } } : {}), updatedAt: f.now } }, updatedAt: f.now };
}

/** Replace the frozen set (D3): appends `{at, decision, specSentence, hashBefore, hashAfter}`. A no-op amend is refused. */
export function amendInto(
  state: FanoutState, id: string,
  a: { files: Record<string, string>; decision: string; specSentence: string; bodySha256: string; source: Acceptance['source']; run?: string; config?: Acceptance['config']; now: string },
): FanoutState {
  assertAcceptanceOn(state, `amend the tests of ${id}`);
  const cur = ticketOf(state, id);
  if (!cur) throw new FanoutStateError(`ticket ${id} is not in the fanout state`);
  const acc = cur.acceptance;
  if (!acc) throw new FanoutStateError(`${id}: no frozen acceptance tests to amend — freeze first (\`orchestra fanout acceptance freeze\`)`);
  const run = a.run ?? acc.run;
  assertConfigMatchesRun(run, Object.keys(a.files), a.config, id); // #542: an amend re-records the runner config's bytes from the target tip (a changed config is accepted HERE, under a decision)
  const hashAfter = acceptanceHash(a.files, run, a.config);
  if (hashAfter === acc.hash) throw new FanoutStateError(`${id}: the amendment changes nothing (same files, same command: hash ${acc.hash.slice(0, 12)})`);
  // one decision = one comment, however its URL is spelled (issues/pull, case, number): keyed on lower-cased repo + NUMERIC comment id (`-0900` ≡ `-900`)
  const key = (u: string): string => { const m = /^repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(decisionApiPath(u) ?? ''); return m ? `${m[1].toLowerCase()}#${Number(m[2])}` : u.toLowerCase(); };
  if (acc.amendments.some((m) => m.kind !== 'harness-only' && key(m.decision) === key(a.decision))) throw new FanoutStateError(`${id}: this decision already authorised an amendment (${a.decision}) — one decision, one amendment: record a new ledger decision`);
  parseRunArgv(run, Object.keys(a.files));
  const { config: _oldConfig, ...accRest } = acc; // the amended set carries ITS config (or none), never the old one
  const next: Acceptance = {
    ...accRest, files: a.files, hash: hashAfter, run, ...(a.config ? { config: a.config } : {}), source: a.source,
    amendments: [...acc.amendments, { at: a.now, decision: a.decision, specSentence: a.specSentence, bodySha256: a.bodySha256, hashBefore: acc.hash, hashAfter, ...(run !== acc.run ? { runAfter: run } : {}), ...(a.config ? { configAfter: a.config } : {}) }],
  };
  return { ...state, tickets: { ...state.tickets, [id]: { ...cur, acceptance: next, updatedAt: a.now } }, updatedAt: a.now };
}

/** #540 — the bytes a candidate may still hold for each frozen path: the CURRENT sha256 plus the versions before it, back through an UNBROKEN chain of harness-only amendments
 *  (the assertions are proven identical along the chain; a decision amend ends it — a candidate older than that changed the assertions and must re-copy). */
export function acceptableBytes(acc: Acceptance): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {};
  for (const [p, h] of Object.entries(acc.files)) out[p] = new Set([h]);
  for (let i = acc.amendments.length - 1; i >= 0; i--) {
    const m = acc.amendments[i];
    if (m.kind !== 'harness-only') break;
    for (const [p, h] of Object.entries(m.filesBefore)) out[p]?.add(h);
  }
  return out;
}

/** #540 — record a harness-only amend: new bytes for the SAME paths and the SAME command; the caller proved the assertion statements identical (`assertionsHash`). A no-op is refused. */
export function amendHarnessInto(
  state: FanoutState, id: string,
  a: { files: Record<string, string>; reason: string; assertionsHash: string; source: Acceptance['source']; now: string; lines?: { added: number; removed: number; reorderOnly?: true } },
): FanoutState {
  assertAcceptanceOn(state, `amend the tests of ${id}`);
  const cur = ticketOf(state, id);
  const acc = cur?.acceptance;
  if (!cur || !acc) throw new FanoutStateError(`${id}: no frozen acceptance tests to amend — freeze first (\`orchestra fanout acceptance freeze\`)`);
  if (Object.keys(a.files).sort().join('\0') !== Object.keys(acc.files).sort().join('\0')) throw new FanoutStateError(`${id}: a harness-only amend keeps the frozen file set (${Object.keys(acc.files).join(', ')}): another set changes what is asserted — use the decision amend`);
  const reason = a.reason.trim();
  if (!reason || reason.length > 300 || /[\r\n\0]/.test(reason)) throw new FanoutStateError('--reason must be one short line (≤ 300 chars): why the harness had to change');
  const hashAfter = acceptanceHash(a.files, acc.run, acc.config); // #542: the runner config recorded at freeze stays part of the identity (a config-only change is a decision amend)
  if (hashAfter === acc.hash) throw new FanoutStateError(`${id}: the amendment changes nothing (same files, same command: hash ${acc.hash.slice(0, 12)})`);
  const next: Acceptance = {
    ...acc, files: a.files, hash: hashAfter, source: a.source,
    amendments: [...acc.amendments, { kind: 'harness-only', at: a.now, reason, assertionsHash: a.assertionsHash, filesBefore: acc.files, hashBefore: acc.hash, hashAfter, ...(a.lines ? { lines: a.lines } : {}) }],
  };
  return { ...state, tickets: { ...state.tickets, [id]: { ...cur, acceptance: next, updatedAt: a.now } }, updatedAt: a.now };
}

/** The bus status the host posts to the implementer / verifier when a harness-only amend lands (#540): no manual copy needed. */
export function amendedStatusText(o: { run: string; ticket: string; files: string[]; branch: string; head: string; reason: string }): string {
  return `acceptance tests of ${o.ticket}: HARNESS-ONLY amend @ ${o.head.slice(0, 12)} on ${o.branch} (${o.files.join(', ')}) — ${o.reason}. NOTHING to copy: the assertions are byte-identical; \`fanout gate\` / \`deliver\` accept a candidate still holding the previous recorded bytes and run the amended ones from ${o.branch}. A receipt gated before this amend is acceptance-stale: re-gate (verifier).`;
}

/** `https://github.com/<o>/<r>/(issues|pull)/<n>#issuecomment-<id>` → the API path of that comment. null = not a ledger comment URL. */
export function decisionApiPath(url: string): string | null {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/\d+#issuecomment-(\d+)$/.exec(url.trim());
  return m ? `repos/${m[1]}/${m[2]}/issues/comments/${m[3]}` : null;
}

/** Does the (gh-read) decision body contain the spec sentence? Whitespace-normalised, sentence ≥ MIN_SPEC_SENTENCE chars. */
export function decisionNamesSentence(body: string, sentence: string): { ok: true } | { ok: false; why: string } {
  const s = normaliseSentence(sentence);
  if (s.length < MIN_SPEC_SENTENCE) return { ok: false, why: `--spec-sentence is ${s.length} chars after whitespace normalisation (min ${MIN_SPEC_SENTENCE}): quote the spec sentence that justifies the change` };
  // a quoted sentence (`> …` per line, markdown) still counts: strip the quote markers before matching
  if (!normaliseSentence(body.replace(/^[ \t]*>+[ \t]?/gm, '')).includes(s)) return { ok: false, why: 'the decision comment does not contain the spec sentence (whitespace-normalised): the decision must quote it' };
  return { ok: true };
}

/** Gate-side verdict from the facts read in the candidate checkout (D1/D2). Pure: the I/O already happened. */
export function decideGateAcceptance(acc: Acceptance, facts: {
  cwdGiven: boolean; cwdHead: string | null; head: string; dirty: string[]; files: FileStatus[]; run: () => { cmd: string; exit: number };
  /** #512 — tree of the checkout's HEAD (null = unread) and the ticket the gate was asked about: both go into the receipt. */
  cwdTree?: string | null; ticket?: string;
  /** #542 — the runner config the frozen command names, read in the checkout against the sha256 recorded at freeze (absent = the command names none). */
  config?: FileStatus;
  /** #540 — files holding a previous harness-only version are run with the amended bytes: set when those bytes could not be obtained + proven (⇒ acceptance-unproven). */
  overlayError?: string;
}): GateAcceptance {
  const receipt = (ok: boolean): Receipt => ({ head: facts.head, hash: acc.hash, ok, ...(facts.cwdTree ? { tree: facts.cwdTree } : {}), ...(facts.ticket ? { ticket: facts.ticket } : {}) });
  const refuse = (reason: AcceptanceReason, detail: string, files: FileStatus[] = facts.files, ran: GateAcceptance['ran'] = null): GateAcceptance =>
    ({ ok: false, hash: acc.hash, files, ...(facts.config && files.length ? { config: facts.config } : {}), ran, receipt: receipt(false), reason, detail });
  if (!facts.cwdGiven) return refuse('acceptance-unproven', 'this ticket has frozen acceptance tests: pass --cwd <the candidate checkout> (they are run and hashed there)', []);
  if (!facts.cwdHead) return refuse('acceptance-unproven', '--cwd is not the root of a git checkout (git rev-parse HEAD / --show-toplevel): the head it holds cannot be proven', []);
  if (facts.cwdHead !== facts.head) return refuse('acceptance-stale-checkout', `--cwd is at ${facts.cwdHead.slice(0, 12)}, not --head ${facts.head.slice(0, 12)}: check out the verified head`, []);
  if (facts.dirty.length) return refuse('acceptance-stale-checkout', `--cwd has uncommitted changes to tracked files (${facts.dirty.slice(0, 5).join(', ')}): the run would not be of --head`, []);
  const bad = facts.files.filter((f) => f.status !== 'same' && f.status !== 'previous');
  if (bad.length) return refuse('frozen-test-changed', `frozen test file(s) differ from the frozen bytes at ${facts.head.slice(0, 12)}: ${bad.slice(0, 8).map((f) => `${f.path} (${f.status})`).join(', ')}`);
  // #542: the runner config is NOT a frozen test but it decides what runs (testMatch, setupFiles, moduleNameMapper…): a candidate whose copy differs from the bytes recorded at freeze is REFUSED, never run.
  // A legitimate config change is accepted by the coordinator with `acceptance amend` (a ledger decision), which re-records it.
  if (facts.config && facts.config.status !== 'same') return refuse('frozen-config-changed', `the runner config ${facts.config.path} (named by the frozen command) ${facts.config.status === 'missing' ? 'is missing or not a regular tracked file at' : 'differs from the bytes recorded at freeze in'} ${facts.head.slice(0, 12)}: if the candidate's diff edits it, revert that edit; if its diff does not touch it, the candidate sits on a base whose config differs (a stale base: rebase onto the target) — and if the target itself moved the config after the freeze, the coordinator re-records it with \`acceptance amend\` (ledger decision)`);
  const prev = facts.files.filter((f) => f.status === 'previous').map((f) => f.path);
  if (prev.length && facts.overlayError) return refuse('acceptance-unproven', facts.overlayError);
  const ran = facts.run(); // only after the bytes are proven: a changed test is never executed
  if (ran.exit !== 0) return refuse('frozen-test-failed', `\`${ran.cmd}\` exited ${ran.exit}`, facts.files, ran);
  return { ok: true, hash: acc.hash, files: facts.files, ...(facts.config ? { config: facts.config } : {}), ran, receipt: receipt(true), ...(prev.length ? { amendedFrom: { branch: acc.source.branch, head: acc.source.head, files: prev }, detail: `${prev.join(', ')} held a previous recorded (harness-only) version: the amended bytes were run from ${acc.source.branch ?? acc.source.head.slice(0, 12)}` } : {}) };
}

/** A receipt file: the gate's `acceptance.receipt` itself, or the whole gate JSON line (its `acceptance.receipt`). */
export function parseReceipt(text: string): { ok: true; receipt: Receipt } | { ok: false; error: string } {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, error: 'receipt is not valid JSON' }; }
  const o = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null;
  const r = ((o?.acceptance as Record<string, unknown> | undefined)?.receipt ?? o) as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || typeof r.head !== 'string' || !/^[0-9a-f]{40}$/.test(r.head) || typeof r.hash !== 'string' || !/^[0-9a-f]{64}$/.test(r.hash) || typeof r.ok !== 'boolean') {
    return { ok: false, error: 'receipt must be {"head":"<40-hex>","hash":"<sha256>","ok":true|false} (the gate\'s acceptance.receipt)' };
  }
  if (r.tree !== undefined && (typeof r.tree !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(r.tree))) return { ok: false, error: 'receipt "tree" must be a full hex git tree sha' };
  if (r.ticket !== undefined && (typeof r.ticket !== 'string' || !r.ticket)) return { ok: false, error: 'receipt "ticket" must be a non-empty string' };
  return { ok: true, receipt: { head: r.head, hash: r.hash, ok: r.ok, ...(r.tree !== undefined ? { tree: r.tree as string } : {}), ...(r.ticket !== undefined ? { ticket: r.ticket as string } : {}) } };
}

/** Deliver-side verdict on the receipt alone (the gh byte re-read is separate). `receipt` null = none given.
 *  #512: the receipt speaks about CONTENT — it holds for `verifiedHead` when it was issued for that sha OR for a head with the same git tree (`headTree` = the tree of
 *  `verifiedHead` as GitHub reports it; null = unread ⇒ sha-keyed) and, when it names a ticket, for THIS ticket. A changed frozen set / command (hash) stays `acceptance-stale`. */
export function decideDeliverReceipt(acc: Acceptance, receipt: Receipt | null, verifiedHead: string, ctx: { headTree?: string | null; ticket?: string } = {}): { ok: true } | { ok: false; reason: DeliverAcceptanceReason; detail: string } {
  if (!receipt) return { ok: false, reason: 'acceptance-unproven', detail: "this ticket has frozen acceptance tests: pass --acceptance <receipt.json> (the gate's acceptance.receipt for this head)" };
  if (receipt.ticket !== undefined && ctx.ticket !== undefined && receipt.ticket !== ctx.ticket) return { ok: false, reason: 'acceptance-stale', detail: `the receipt is for ticket ${receipt.ticket}, not ${ctx.ticket}: a verdict is bound to the ticket it was issued for` };
  if (receipt.head !== verifiedHead && !(receipt.tree && ctx.headTree && receipt.tree === ctx.headTree)) {
    return { ok: false, reason: 'acceptance-stale', detail: `the receipt is for head ${receipt.head.slice(0, 12)}${receipt.tree ? ` (tree ${receipt.tree.slice(0, 12)})` : ''}, not the verified head ${verifiedHead.slice(0, 12)}${ctx.headTree ? ` (tree ${ctx.headTree.slice(0, 12)})` : ''}: the content differs — re-run \`fanout gate\` on this head` };
  }
  if (receipt.hash !== acc.hash) return { ok: false, reason: 'acceptance-stale', detail: `the receipt is for frozen set ${receipt.hash.slice(0, 12)} but the state's is ${acc.hash.slice(0, 12)} (amended since): re-run \`fanout gate\`` };
  if (!receipt.ok) return { ok: false, reason: 'frozen-test-failed', detail: 'the gate receipt says the frozen tests did not pass (ok:false)' };
  return { ok: true };
}
