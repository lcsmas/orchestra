// #775 — the host's read of the forge's OWN status (the public githubstatus API, no token): is GitHub Actions in a declared outage? Pure over an injected `fetch`, so a test never touches the network.
// `down` = the « Actions » component is `major_outage` or `partial_outage` (a `degraded_performance` is slow, not down). A failed read THROWS: the loop reads that as unknown, never as an outage (fanout-loop-ci-missing.ts).
import type { ForgeStatus } from './fanout-loop-ports.ts';

export const GITHUB_STATUS_URL = 'https://www.githubstatus.com/api/v2/components.json';
export type StatusFetch = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export function createGithubStatus(f: StatusFetch = (url, init) => fetch(url, init), timeoutMs = 10_000): () => Promise<ForgeStatus> {
  return async () => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await f(GITHUB_STATUS_URL, { signal: ac.signal });
      if (!r.ok) throw new Error(`githubstatus answered ${r.status}`);
      const body = (await r.json()) as { components?: Array<{ name?: string; status?: string }> };
      const actions = (body.components ?? []).find((c) => c.name === 'Actions');
      if (!actions || typeof actions.status !== 'string') throw new Error('githubstatus has no « Actions » component');
      return { down: actions.status === 'major_outage' || actions.status === 'partial_outage', detail: `Actions: ${actions.status}` };
    } finally { clearTimeout(timer); }
  };
}
