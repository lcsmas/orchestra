// #458 — the `clients:` line of `orchestra bus-status`: who is attached, and the requests parked with nobody to answer them.
export interface ParkedRequestView {
  wsId: string;
  requests: number;
  label?: string;
}

/** `clients: desktop, phone` — or, with none attached, the parked requests and what to do. Pure; one line per fact. */
export function formatClientsLine(clients: readonly string[], parked: readonly ParkedRequestView[], unreachable: readonly ParkedRequestView[] = []): string {
  if (clients.length > 0) {
    const base = `clients: ${clients.join(', ')} — a permission request goes to a connected client`;
    if (unreachable.length === 0) return base;
    return `${base}; Slack cannot reach: ${unreachable.map((p) => `${p.label ?? p.wsId} (${p.requests})`).join(', ')} (no Slack thread) — answer from Orchestra or the phone`;
  }
  if (parked.length === 0) return 'clients: none attached (open Orchestra, the phone or Slack) — no request is parked';
  const list = parked.map((p) => `${p.label ?? p.wsId} (${p.requests})`).join(', ');
  return `clients: none attached — PARKED, waiting for a client to answer: ${list} — open Orchestra (nothing is denied)`;
}
