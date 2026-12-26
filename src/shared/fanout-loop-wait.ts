// #977 — how a Boucle différée says what it waits for (the sidebar row, the log, the audit): pure, no fs — the renderer imports it too.
const pad = (n: number): string => String(n).padStart(2, '0');
/** `21/12 09:07` (the computer's time, or UTC for a test). */
export function shortDate(iso: string, o: { utc?: boolean } = {}): string {
  const d = new Date(iso);
  return o.utc ? `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** What a Boucle still waits for, as the sidebar says it: `21/12 09:07 + #965 fermé` — only the conditions NOT yet met (`unmet.open` = the issues read still open at the last check). */
export function waitingText(c: { notBefore: string | null; afterClosed: number[] }, unmet: { dateHeld: boolean; open: number[] }, o: { utc?: boolean } = {}): string {
  const parts: string[] = [];
  if (c.notBefore && !unmet.dateHeld) parts.push(shortDate(c.notBefore, o));
  const open = unmet.open.length ? unmet.open : [];
  if (open.length) parts.push(`${open.map((n) => `#${n}`).join(', ')} ${open.length > 1 ? 'fermés' : 'fermé'}`);
  return parts.join(' + ');
}
