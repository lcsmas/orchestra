/**
 * #741 (#724 attempt 12B) — the skills a member of a run the LOOP leads may see. A skill whose text points at verified-fanout, a ledger or a raw `orchestra send` teaches the coordinator-led protocol the loop replaced
 * (`delegate-or-do`: "the mechanics are verified-fanout"). Judged by CONTENT (name + description + body), never by a list of names: the bench image ships user skills Orchestra has never heard of.
 * Pure; the directory scan that feeds it is agent-sdk.ts (`loopMemberSkillNames`), the install-time twin is `genericSkillsFor` (workspaces.ts).
 */
export const FANOUT_POINTER = /verified-fanout|\bledger\b|\borchestra send\b/i;

export interface SkillText { name: string; description: string; body: string }

/** True when the skill's own text sends its reader to verified-fanout, a ledger or `orchestra send`. */
export const pointsAtFanout = (s: SkillText): boolean => FANOUT_POINTER.test(`${s.name}\n${s.description}\n${s.body}`);

/** The names a loop member keeps: every skill that does not point at verified-fanout / a ledger / a raw send. */
export const loopMemberSkillNames = (all: SkillText[]): string[] => all.filter((s) => !pointsAtFanout(s)).map((s) => s.name);
