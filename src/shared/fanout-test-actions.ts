import { FILE_LINE } from './fanout-record.ts';
// Test helper (Rule 3): `fanout record` refuses a finding with no `action`; a fixture written before it gets the old meaning — a BLOCKING / MAJOR is `fix`, a MINOR is `later` — so the older tests keep testing what they tested.
export function withActions<T>(json: T): T {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return json;
  const o = json as { findings?: unknown };
  if (typeof o.findings !== 'object' || o.findings === null || Array.isArray(o.findings)) return json;
  const findings = Object.fromEntries(Object.entries(o.findings as Record<string, unknown>).map(([id, f]) => {
    if (typeof f !== 'object' || f === null || Array.isArray(f) || 'action' in f) return [id, f];
    const sev = (f as { severity?: unknown }).severity;
    const g = f as { evidence?: unknown; text?: unknown };
    const grounded = sev === 'MINOR' || g.evidence === 'measured' || typeof g.text !== 'string' || FILE_LINE.test(g.text);
    return [id, { ...(f as object), action: sev === 'MINOR' ? 'later' : 'fix', ...(grounded ? {} : { text: `src/x.ts:1 ${String(g.text)}` }) }]; // #708 rank 5: an older fixture's blocking `fix` cites a file:line, as the rule now asks
  }));
  return { ...o, findings } as T;
}
/** `withActions` for a JSON text (a text that is not JSON is returned as it is: the test is about that refusal). */
export function withActionsText(text: string): string { try { return JSON.stringify(withActions(JSON.parse(text))); } catch { return text; } }
