// #723 — test fixtures: an interface as ENTRIES (the state's form), and the text the briefs render from them. Not used by the product code.
import { renderInterfaceEntries, type InterfaceEntry } from './fanout-plan-schema.ts';

/** One column entry per name, in one file: the smallest valid interface. */
export const ifaceEntries = (...names: string[]): InterfaceEntry[] => names.map((name) => ({ name, kind: 'column', shape: 'varchar', where: { path: 'db/schema.sql', new: false } }));
/** The JSON text `state set --interface` takes. */
export const iface = (...names: string[]): string => JSON.stringify(ifaceEntries(...names));
/** What a brief prints for it. */
export const ifaceText = (...names: string[]): string => renderInterfaceEntries(ifaceEntries(...names));
