// #680 — cross-ticket contracts: a behaviour one ticket OWNS and others rely on, written in the plan and answered by every reviewer's approve. Pure.
import { effectiveSpec, type ContractRecord, type FanoutState } from './fanout-state.ts';
import { criteriaLines } from './fanout-criteria.ts';

/** The contracts `ticket` is part of, in plan order, with its part. */
export function contractsOf(state: FanoutState, ticket: string): Array<{ c: ContractRecord; role: 'owner' | 'consumer' }> {
  return (state.contracts ?? []).flatMap((c): Array<{ c: ContractRecord; role: 'owner' | 'consumer' }> => (c.owner === ticket ? [{ c, role: 'owner' }] : c.consumers.includes(ticket) ? [{ c, role: 'consumer' }] : []));
}

/** `## Contracts of the run` body for `ticket`'s brief (its owner / consumer / reviewer): '' when the ticket is part of none — nothing is printed. */
export function renderContracts(state: FanoutState, ticket: string): string {
  const mine = contractsOf(state, ticket);
  if (!mine.length) return '';
  const lines = mine.map(({ c, role }) => `- ${c.id}: ${c.owner} MUST — ${c.must} (consumers: ${c.consumers.join(', ')})${c.scope ? ` — scope: ${c.scope}` : ''}${c.trigger ? ` — trigger: ${c.trigger.kind} ${c.trigger.name}${c.trigger.read?.length ? ` (a consumer's code must read it: ${c.trigger.read.join(' | ')})` : ''}${c.trigger.kind === 'event' && c.trigger.emitters.length ? ` (emitted today at ${c.trigger.emitters.map((e) => `${e.path}:${e.line}`).join(', ')}: a consumer reads those sites, not only the owner's)` : ''}` : ''} — ${ticket} is ${role === 'owner' ? 'the OWNER: it provides this on every path' : 'a CONSUMER: it relies on it and must reach it through the owner, never copy it'}`);
  return `Contracts of the run (written in the plan; every approve answers each one the ticket is part of):\n${lines.join('\n')}`;
}

/** The last answer recorded for contract `id` by `ticket`'s reviews: met | unmet | null (none recorded). */
export function lastContractAnswer(state: FanoutState, ticket: string, id: string): 'met' | 'unmet' | null {
  const rs = state.tickets[ticket]?.reviews ?? [];
  for (let k = rs.length - 1; k >= 0; k--) { const a = rs[k].contracts?.[id]; if (a) return a; }
  return null;
}

// ── #708 (R-A) — the owner's "preserved behaviour" criteria, answered by the reviewer of every CONSUMER on the integrated head
/** An acceptance criterion that states behaviour the owner KEEPS ("as today", "unchanged", "still", « comme aujourd'hui »). */
export const PRESERVED_CRITERION = /\b(?:as today|as it does today|unchanged|still)\b|n['’]est pas touch[ée]|comme aujourd['’]hui/i;
export interface OwnerCriterion { /** `<owner>#<n>`: the key of the reviewer's answer */ key: string; owner: string; n: number; text: string; contract: string }
/** The owner criteria `ticket` (a consumer of a contract) must answer: each preserved-behaviour criterion of each owner, once, in plan order. Read from the owner's captured ticket text by code. */
export function ownerCriteriaOf(state: FanoutState, ticket: string): OwnerCriterion[] {
  const out: OwnerCriterion[] = [];
  for (const { c, role } of contractsOf(state, ticket)) {
    if (role !== 'consumer' || !state.tickets[c.owner]) continue;
    criteriaLines(effectiveSpec(state, state.tickets[c.owner]).specText).forEach((text, k) => {
      const key = `${c.owner}#${k + 1}`;
      if (PRESERVED_CRITERION.test(text) && !out.some((x) => x.key === key)) out.push({ key, owner: c.owner, n: k + 1, text, contract: c.id });
    });
  }
  return out;
}

/** R-B: the first `<path>:<line>[-<line>]` of an evidence line. */
export function evidenceCitation(line: string): { path: string; from: number; to: number } | null {
  const m = /(?:^|[\s"'`(\[,])([\w@./\-\[\]]+\.[A-Za-z0-9]{1,8}):([1-9][0-9]*)(?:-([1-9][0-9]*))?/.exec(line);
  if (!m) return null;
  const from = Number(m[2]);
  return { path: m[1], from, to: m[3] ? Math.max(from, Number(m[3])) : from };
}
/** R-B: why `evidence` does not show the consumer reading the contract's `trigger.read` on the head (null = it does). #723: `read` = literal symbols, ANY one of them in the cited lines ±3. `textOnHead` = the file's text on the head the reviewer read (null = unreadable). The cited lines ±3 are tested. */
export function evidenceReadGap(read: readonly string[], evidence: string, textOnHead: ((path: string) => string | null) | undefined): string | null {
  const cite = evidenceCitation(evidence);
  if (!cite) return `cite the line as <file:line> (got “${evidence.slice(0, 80)}”)`;
  const text = textOnHead?.(cite.path) ?? null;
  if (text === null) return `${cite.path} could not be read on the head (not fetched, or not a file there)`;
  const lines = text.split('\n');
  const near = lines.slice(Math.max(0, cite.from - 1 - 3), Math.min(lines.length, cite.to + 3)).join('\n');
  return read.some((sym) => near.includes(sym)) ? null : `${cite.path}:${cite.from} (±3 lines) holds none of ${read.map((x) => JSON.stringify(x)).join(', ')} — cite the line where the consumer code READS it`;
}
