// #723 — the SHAPE of the plan's interfaces and contract triggers: one Zod schema, the single source of the plan check, the stored state and the JSON Schema the plan brief embeds.
// Leaf module (imports only zod): fanout-state.ts stores these objects, fanout-plan.ts composes the whole plan from them. No prose is read here — a plan is fields, not a sentence.
import { z } from 'zod';

/** What an interface entry says it IS: the kinds a dependent can build against (a table column, a field, an event, a function, a route; a query / mutation of an API). */
export const INTERFACE_KINDS = ['field', 'column', 'event', 'function', 'route', 'query', 'mutation'] as const;
export type InterfaceKind = (typeof INTERFACE_KINDS)[number];
export const NAME_MAX = 80;
export const SHAPE_MAX = 2000;
export const PATH_MAX = 300;
export const TRIGGER_NAME_MAX = 200;
export const READ_SYMBOL_MAX = 120;
export const READ_MAX = 8;
export const ENTRIES_MAX = 100;
export const EMITTERS_MAX = 40;
export const LINE_MAX = 10_000_000;

const HTTP_METHOD = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
/** Placeholders and filler that are one token but no name. */
const NOT_A_NAME = new Set(['it', 'this', 'that', 'the', 'thing', 'things', 'stuff', 'todo', 'tbd', 'tba', 'fixme', 'wip', 'none', 'na', 'n/a', 'name', 'names', 'foo', 'bar', 'baz', 'xxx', 'etc']);
/** A name is ONE token — an identifier / column / route / event (`orders.status`, `OrderCreated`, `/orders/:id`) — or `METHOD /path` (`POST /orders`): ≤ 80 chars, a letter in it, not a placeholder. */
export function isExactName(span: string): boolean {
  const n = span.trim();
  if (n.length < 2 || n.length > NAME_MAX || !/[A-Za-z]/.test(n) || /[\x00-\x1f\x7f]/.test(n)) return false;
  if (NOT_A_NAME.has(n.toLowerCase())) return false;
  const parts = n.split(/\s+/);
  if (parts.length === 1) return true;
  return parts.length === 2 && HTTP_METHOD.test(parts[0]) && parts[1].startsWith('/');
}
/** A shape is documentary free text on one line: a letter in it, not a placeholder. */
export const isShapeText = (s: string): boolean => s.trim().length >= 2 && /[A-Za-z]/.test(s) && !NOT_A_NAME.has(s.trim().toLowerCase());

/** A repo-relative path, for ANY codebase: no leading `/`, no `.` / `..` segment, no `\`, no trailing `/`, no control character. Whether it EXISTS is the tree's to say (the meaning pass), never a guess about `src/`. */
export const REPO_PATH_RE = /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*\/\/)[^\\\x00-\x1f\x7f]*[^/\\\x00-\x1f\x7f]$/;
export const RepoPathSchema = z.string().min(1).max(PATH_MAX).regex(REPO_PATH_RE, { message: 'must be a repo-relative path: no leading "/", no "." or ".." segment, no "\\", no trailing "/", no ":line" (a line goes in "line")' }).describe('repo-relative path, e.g. "app/src/main/kotlin/Parcel.kt"');
const PRINTABLE_LINE = /^[^\x00-\x1f\x7f]+$/;

export const InterfaceNameSchema = z.string().trim().min(2).max(NAME_MAX)
  .regex(/^(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/[^\s\x00-\x1f\x7f]*|[^\s\x00-\x1f\x7f]+)$/, { message: 'must be ONE token (an identifier, column, route or event) or "METHOD /path"' })
  .refine((n) => isExactName(n), { message: 'must be an exact name (a letter in it, not a placeholder such as "tbd")' })
  .describe('the exact name: ONE token (orders.status, OrderCreated) or "METHOD /path" (POST /orders)');

/** `where` of an interface entry: the file the name lives in. `new: false` = it exists in the base tree; `new: true` = this plan's ticket creates it. */
export const InterfaceWhereSchema = z.strictObject({
  path: RepoPathSchema,
  new: z.boolean().describe('false = the file exists in the base tree; true = the owner ticket creates it (it must NOT exist yet)'),
});

export const InterfaceEntrySchema = z.strictObject({
  name: InterfaceNameSchema,
  kind: z.enum(INTERFACE_KINDS).describe('what the name is'),
  shape: z.string().trim().min(2).max(SHAPE_MAX).regex(PRINTABLE_LINE, { message: 'must be one printable line' }).refine(isShapeText, { message: 'must say the type or payload (a letter in it, not a placeholder)' }).describe('documentary free text: the type, or the payload fields'),
  where: InterfaceWhereSchema,
});
export type InterfaceEntry = z.output<typeof InterfaceEntrySchema>;
/** The interface of ONE ticket: its entries (at least one). Stored in the state as `iface.entries`. */
export const InterfaceEntriesSchema = z.array(InterfaceEntrySchema).min(1).max(ENTRIES_MAX);

/** The symbols a consumer's code must contain at the line its `contractEvidence` cites (ANY one of them, literal, case-sensitive): spellings of the same thing (`ReturnedToSender`, `returned_to_sender`) are separate symbols. Never a regular expression. */
export const ReadSymbolSchema = z.string().min(1).max(READ_SYMBOL_MAX).regex(/^[^\s\x00-\x1f\x7f]+$/, { message: 'must be ONE literal symbol (an identifier, a column, a path:line): no space, not a pattern' });
export const ReadSchema = z.array(ReadSymbolSchema).min(1).max(READ_MAX).describe('literal symbols; the consumer line must contain at least one');

export const EmitterSchema = z.strictObject({
  path: RepoPathSchema,
  line: z.number().int().min(1).max(LINE_MAX).describe('the line where it is emitted today'),
});
export type Emitter = z.output<typeof EmitterSchema>;

const triggerName = z.string().trim().min(1).max(TRIGGER_NAME_MAX).regex(PRINTABLE_LINE, { message: 'must be one printable line' });
/** Rule 2 — what sets a contract off: a STATE (a column / field value the owner writes: preferred) or an EVENT other code may already emit, with the places that emit it TODAY. `minEmitters` 0 = the stored form of a migrated contract. */
export const triggerSchema = (minEmitters: 0 | 1) => z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('state'), name: triggerName.describe('the column / field value the owner writes'), read: ReadSchema.optional() }),
  z.strictObject({ kind: z.literal('event'), name: triggerName.describe('the event'), emitters: z.array(EmitterSchema).min(minEmitters).max(EMITTERS_MAX).describe('every place that emits it today'), read: ReadSchema.optional() }),
]);
export const TriggerSchema = triggerSchema(1);
export type ContractTrigger = z.output<ReturnType<typeof triggerSchema>>;

// ── refusals with a JSON path ────────────────────────────────────────────────────────────────────────────────────────
/** `interfaces.NMC-6146[0].where.path`: object keys joined by `.`, array indexes in `[]`. */
export function fmtPath(path: ReadonlyArray<PropertyKey>): string {
  let out = '';
  for (const k of path) out += typeof k === 'number' ? `[${k}]` : out ? `.${String(k)}` : String(k);
  return out || '(the plan)';
}
/** The value of `raw` at `path`: `undefined` = absent. */
export function valueAt(raw: unknown, path: ReadonlyArray<PropertyKey>): unknown {
  let v: unknown = raw;
  for (const k of path) { if (typeof v !== 'object' || v === null) return undefined; v = (v as Record<string, unknown>)[String(k)]; }
  return v;
}
/** The value as a refusal quotes it back: the exact JSON received (cut at 200), or `(absent)`. */
export function receivedText(v: unknown): string {
  if (v === undefined) return '(absent)';
  let s: string;
  try { s = JSON.stringify(v) ?? String(v); } catch { s = String(v); }
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}
export interface ShapeIssue { path: string; rule: string; received: string }
/** The issues of a failed parse, each with its JSON path, the rule it broke and the value received. */
export function shapeIssues(error: z.ZodError, raw: unknown): ShapeIssue[] {
  const out: ShapeIssue[] = [];
  for (const i of error.issues) {
    if (i.code === 'unrecognized_keys') { for (const k of i.keys) out.push({ path: fmtPath([...i.path, k]), rule: `unknown key "${k}" — the object is strict, any key beyond its schema is refused`, received: receivedText(valueAt(raw, [...i.path, k])) }); continue; }
    if (i.code === 'invalid_key') { out.push({ path: fmtPath(i.path), rule: 'the key is not a valid id', received: receivedText(i.path[i.path.length - 1]) }); continue; }
    out.push({ path: fmtPath(i.path), rule: i.message.replace(/^Invalid input: /, ''), received: receivedText(valueAt(raw, i.path)) });
  }
  return out;
}

/** One entry as the briefs show it (deterministic): `name` — kind: <kind>; shape: <shape>; where: [new ]<path>. Generated from the object, never parsed back. */
export const renderInterfaceEntry = (e: InterfaceEntry): string => `\`${e.name}\` — kind: ${e.kind}; shape: ${e.shape}; where: ${e.where.new ? 'new ' : ''}${e.where.path}`;
export const renderInterfaceEntries = (entries: readonly InterfaceEntry[]): string => entries.map(renderInterfaceEntry).join('\n');
