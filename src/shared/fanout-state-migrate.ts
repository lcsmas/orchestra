// #723 — the ONE place a version-1 state file is read as it was: interfaces stored as TEXT, a contract trigger's `read` as a regexp and its `emitters` as strings, the plan step's final refusal named `plan-refused-twice`.
// `parseState` runs it at load (and `readState` / `updateState` rewrite the file as version 2): no other code path reads prose. Pure, lossless where the old form allowed it, and LOUD where it did not (every conversion is a note).
import { INTERFACE_KINDS, REPO_PATH_RE, SHAPE_MAX, isExactName, isShapeText, type InterfaceEntry } from './fanout-plan-schema.ts';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What a text interface of a version-1 state becomes. A line holding an exact name in backticks converts when its kind, shape and where are all readable; the text that does not convert whole is kept as ONE documentary entry (`legacy-interface`), never dropped. */
export function legacyEntries(text: string): { entries: InterfaceEntry[]; documentary: boolean } {
  const entries: InterfaceEntry[] = [];
  let failed = false;
  for (const line of text.split('\n')) {
    const name = [...line.matchAll(/`([^`\n]{2,200})`/g)].map((m) => m[1].trim()).find((n) => isExactName(n));
    if (!name) continue; // prose: the old reader ignored it too
    const kind = /\bkind:\s*([A-Za-z]+)/.exec(line)?.[1]?.toLowerCase();
    const wm = /(?:;\s*|\s)where:\s*(\S.*?)\s*$/.exec(line);
    const shape = /\bshape:\s*(\S.*?)\s*$/.exec(wm ? line.slice(0, wm.index) : line)?.[1]?.replace(/;\s*$/, '').trim();
    const isNew = !!wm && /^new\b/i.test(wm[1]);
    const where = wm?.[1].replace(/^new\b\s*:?\s*/i, '').replace(/:\d+(?:-\d+)?$/, '');
    if (!kind || !(INTERFACE_KINDS as readonly string[]).includes(kind) || !shape || !isShapeText(shape) || shape.length > SHAPE_MAX || !where || !REPO_PATH_RE.test(where) || /\s/.test(where)) { failed = true; break; }
    entries.push({ name, kind: kind as InterfaceEntry['kind'], shape, where: { path: where, new: isNew } });
  }
  if (!failed && entries.length) return { entries, documentary: false };
  const flat = text.replace(/\s+/g, ' ').trim();
  return { entries: [{ name: 'legacy-interface', kind: 'field', shape: (isShapeText(flat) ? flat : `legacy text: ${flat}`).slice(0, SHAPE_MAX), where: { path: '(legacy text)', new: false } }], documentary: true };
}

/** A version-1 `read` regexp that is only an alternation of literal symbols becomes that list; anything with regexp syntax left is null (the check is dropped, said in a note). */
export function legacyRead(re: string): string[] | null {
  const parts = re.split('|').map((a) => a.replace(/\\b/g, '').replace(/\\([./\-:#])/g, '$1').trim());
  if (!parts.length || parts.some((a) => !a || !/^[^\s\x00-\x1f\x7f()[\]{}*+?^$|\\]+$/.test(a) || a.length > 120)) return null;
  return [...new Set(parts)].slice(0, 8);
}

/** A version-1 emitter `path:line` (or `path:from-to`) becomes `{path, line}` (the first line); `new <path>` (no emit site today) has no `{path, line}` form and is dropped. */
export function legacyEmitter(x: unknown): { path: string; line: number } | null {
  if (typeof x !== 'string') return null;
  const m = /^(\S+?):([1-9][0-9]*)(?:-[1-9][0-9]*)?$/.exec(x.trim());
  return m && REPO_PATH_RE.test(m[1]) ? { path: m[1], line: Number(m[2]) } : null;
}

/** Version 1 → 2. `raw` is not mutated; what cannot be read here is left as it is for the strict parse to refuse by name. */
export function migrateStateV1(raw: Record<string, unknown>): { raw: Record<string, unknown>; notes: string[] } {
  const notes: string[] = [];
  const out: Record<string, unknown> = { ...raw, version: 2 };
  if (isObj(raw.planRefusal) && raw.planRefusal.code === 'plan-refused-twice') { out.planRefusal = { ...raw.planRefusal, code: 'plan-refused-final' }; notes.push('planRefusal plan-refused-twice → plan-refused-final'); }
  if (isObj(raw.tickets)) {
    const tickets: Record<string, unknown> = {};
    for (const [id, t] of Object.entries(raw.tickets)) {
      if (!isObj(t) || !isObj(t.iface) || typeof t.iface.text !== 'string') { tickets[id] = t; continue; }
      const cur = legacyEntries(t.iface.text);
      if (cur.documentary) notes.push(`${id}: interface v${String(t.iface.version)} is free text with no readable entry — kept as one documentary entry (rewrite it with \`state set ${id} --interface <entries json> --interface-reason …\`)`);
      const history = Array.isArray(t.iface.history) ? t.iface.history.map((h) => { if (!isObj(h) || typeof h.text !== 'string') return h; const { text, ...rest } = h; return { ...rest, entries: legacyEntries(text).entries }; }) : t.iface.history;
      const { text: _text, ...rest } = t.iface;
      tickets[id] = { ...t, iface: { ...rest, entries: cur.entries, history } };
      notes.push(`${id}: interface v${String(t.iface.version)} → ${cur.entries.length} entr${cur.entries.length === 1 ? 'y' : 'ies'}`);
    }
    out.tickets = tickets;
  }
  if (Array.isArray(raw.contracts)) {
    out.contracts = raw.contracts.map((c) => {
      if (!isObj(c) || !isObj(c.trigger)) return c;
      const trig: Record<string, unknown> = { ...c.trigger };
      if (typeof trig.read === 'string') {
        const syms = legacyRead(trig.read);
        if (syms) { trig.read = syms; notes.push(`contract ${String(c.id)}: trigger.read /${String(c.trigger.read)}/ → ${syms.length} symbol(s)`); }
        else { delete trig.read; notes.push(`contract ${String(c.id)}: trigger.read /${String(c.trigger.read)}/ is a real regexp, not a list of symbols — dropped (no evidence check on this contract; set a symbol list in a new plan)`); }
      }
      if (Array.isArray(trig.emitters)) {
        const kept = trig.emitters.map(legacyEmitter).filter((e): e is { path: string; line: number } => e !== null);
        if (kept.length !== trig.emitters.length) notes.push(`contract ${String(c.id)}: ${trig.emitters.length - kept.length} emitter(s) with no {path, line} form (new <path>) dropped`);
        trig.emitters = kept;
      }
      return { ...c, trigger: trig };
    });
  }
  return { raw: out, notes };
}
