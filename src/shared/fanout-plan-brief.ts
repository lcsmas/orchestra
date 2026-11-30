// #604 (ledger #613 FROZEN v1) — the brief of the single-use plan agent (`explo-plan-<run8>`, explorer role), RENDERED BY CODE from the ticket ids: no free text from the coordinator, so no order can ride in it.
// The file's shape is the JSON Schema GENERATED from the Zod schema the check runs (src/shared/fanout-plan.ts: brief and code cannot drift); the rules the CHECK enforces are the rules it states; the one thing it cannot enforce — the graph equals the tickets' own dependencies — it asks for in so many words.
import { INTERFACE_KINDS, planJsonSchemaText } from './fanout-plan.ts';

export const PLAN_AGENT_PREFIX = 'explo-plan-';

/** `explo-plan-<run8>`: the first 8 characters of the run id, kept to what the naming policy accepts. */
export function planAgentName(run: string): string {
  const slug = run.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^A-Za-z0-9]+/g, '').slice(0, 8);
  return `${PLAN_AGENT_PREFIX}${slug || 'run'}`;
}

/** The submit command the brief names (the agent's session is a child of the coordinator: its own run would be wrong, so `--run` is always given). */
export function planSubmitCommand(run: string): string {
  return `orchestra fanout plan submit <file> --run ${run}`;
}

/** The brief: the tickets, the schema, the rules, the one command. Deterministic; the same ids give the same text. */
/** #682 — a target repository the host checked out for the plan agent to READ (absolute path, read-only by convention). */
export interface PlanCheckout { repo: string; path: string; /** #723 — the commit the checkout is at (absent = the host reads the checkout's HEAD) */ sha?: string }
/** A repo slug the brief may name: `owner/name`, from what the host validated — never free text. */
export const PLAN_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function renderPlanBrief(tickets: string[], opts: { run?: string; checkouts?: PlanCheckout[] } = {}): string {
  const run = opts.run ?? '<run>';
  const code = opts.checkouts?.length
    ? ['Code to READ (the target repositor' + (opts.checkouts.length > 1 ? 'ies' : 'y') + ', checked out for you, read-only):', ...opts.checkouts.map((c) => `- ${c.repo} → ${c.path}`)]
    : ['Code to READ: the target repository is your working directory (read-only for you).'];
  return [
    `You write the PLAN of run ${run}: one JSON file, then you end. You change no repository file and write no code.`,
    '',
    `Tickets (${tickets.length}):`,
    ...tickets.map((id) => `- ${id}`),
    '',
    ...code,
    '',
    'Read each ticket (its text is where its id points: the issue, the ticket, the spec file). THEN READ THE CODE the tickets name — open those files and the ones they extend (Read, Grep) in the paths above — BEFORE you write any interface: a name, a payload or a file you did not find there or in a ticket is a guess, and a guess is refused. Then write the file. Its shape is this JSON Schema (strict: a key it does not list is refused; generated from the code that checks the file):',
    '```json',
    planJsonSchemaText(),
    '```',
    'A filled interface (a LIST of entries per depended-on ticket; `shape` is free text for the reader, everything else is checked):',
    '```',
    '"interfaces": { "NMC-1": [',
    '  { "name": "parcels.state", "kind": "column", "shape": "enum(\'created\'|\'returned_to_sender\')", "where": { "path": "app/src/main/kotlin/parcels/Parcel.kt", "new": false } },',
    '  { "name": "ParcelReturnedToSender", "kind": "event", "shape": "{ parcelId: string, at: ISO date }", "where": { "path": "app/src/main/kotlin/parcels/ParcelEvents.kt", "new": true } } ] }',
    '```',
    'A filled contract (a behaviour one ticket owns and another relies on):',
    '```',
    '"contracts": [ { "id": "c1", "owner": "NMC-1", "must": "every path that sets parcels.state to returned_to_sender dispatches ParcelReturnedToSender through markParcelReturnedToSender", "consumers": ["NMC-2"], "trigger": { "kind": "state", "name": "parcels.state = returned_to_sender", "read": ["ReturnedToSender", "returned_to_sender"] }, "scope": "supplier parcels" } ]',
    '```',
    '',
    'Rules (code checks every one, in two passes: the SHAPE above, then the MEANING below; the run does not start on a plan that fails — each refusal names the JSON path, the rule and the value received):',
    '1. Every ticket above appears once, and no other.',
    '2. dependsOn is what the tickets themselves declare (their own "Blocked by" / "Depends on" / "after"): copy it, do not invent or drop an edge. Every id is a ticket of the plan. No cycle. [] = none.',
    `3. \`interfaces\` has a key for EVERY ticket another one depends on: the entries its dependents build against — a column \`orders.status\`, a route \`POST /orders\`, an event \`OrderCreated\`, a query, a mutation. \`name\` = ONE token (or \`METHOD /path\`, ≤ 80 chars), unique per ticket; \`kind\` = ${INTERFACE_KINDS.join('|')}; \`where.path\` = the repo-relative FILE the name lives in. Paths are checked against the target's file tree (git ls-tree of the base commit; any layout, any language): \`new:false\` → the file MUST exist there (a path you did not see in the code is refused); \`new:true\` → the file this ticket CREATES: it must NOT exist, its directory must exist or be created by another \`new:true\` entry of the plan, and two tickets never create the same file.`,
    '4. `specText` is the ticket\'s whole description copied VERBATIM from where `spec` points (every sentence, every acceptance criterion line `- [ ] …`; no summary, no rewording): code records it as the ticket text the reviewer is held to, and refuses an empty one or one shorter than the title.',
    '5. `contracts`: write ONE contract for every sentence of a ticket that names ANOTHER ticket\'s behaviour ("a later manual trigger gets the same effect", "reacts to the state whatever its trigger", "the digest lists every parcel"): `owner` = the ticket that must provide that behaviour, `must` = the behaviour as one sentence (what every path does, not how), `consumers` = the tickets whose text relies on it — each depends, directly or through others, on the owner. Code renders each contract to the owner, the consumers and their reviewers, and no approve passes without answering it. EVERY contract names its `trigger`: what sets it off. PREFER a state (`{"kind":"state","name":"<the column / field value the owner writes>","read":["<symbol>",…]}`): it holds on every path; its `read` lists the LITERAL symbols a consumer\'s code contains where it uses the state (any one matches: write each spelling — `ReturnedToSender`, `returned_to_sender` — never a pattern), and give `scope` (the entities it covers, copied from the criteria): an evidence line (±3) that holds none of them is refused. An EVENT trigger (`{"kind":"event","name":…,"emitters":[{"path","line"}]}`) is allowed only if you grep the code and list every place that emits it TODAY: each `path` must exist in the tree and each `line` must be inside that file (an event other code already emits fires for cases the ticket never meant; an event the owner creates is no trigger of today: name the state it writes). EVERY dependency needs a contract: for each pair of tickets joined by a dependency (A depended on by B) some contract must name both, or the plan states `"noSharedBehaviour": ["A-B"]` (the pair share nothing: say so on purpose, the closing report lists it).',
    '6. Nothing else: any other key (decisions, notes, order…) is refused. No instruction to wait, to sequence or to hold.',
    '',
    'Write the file under $TMPDIR (scratch only: your role edits no repository file, and a run decision is blocked), or pipe the JSON to `submit -`.',
    `Submit: \`${planSubmitCommand(run)}\`. It answers at once. Accepted → you are done: end your session. Refused → it lists only what is still wrong (shape errors first, then meaning; each with its JSON path, the rule and the value received): fix it, submit again, up to 3 correction rounds. A refusal after the 3rd ends the run.`,
  ].join('\n');
}
