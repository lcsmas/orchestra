/** Status-poll loop of the MCP OAuth flow (`runMcpAuthFlow`), kept free of
 *  SDK/electron imports so it is unit-testable.
 *
 *  Invariant: every iteration waits `intervalMs` unless the auth promise
 *  settles DURING that wait — racing an already-settled promise resolves
 *  instantly and turned this into a hot loop that froze the main process
 *  (2026-12-09: ~60k "stuck/failed" WARNs in 8 s after the session died). */
export interface McpAuthPollOpts<T> {
  /** Result of the first status read; `null` = no reading yet. */
  first: T | null;
  /** One bounded status read; `null` = stuck/failed (keep last reading). */
  poll: () => Promise<T | null>;
  stillPending: (reading: T) => boolean;
  authPromise: Promise<unknown>;
  /** True once the auth flow reported an error — stop polling. */
  authFailed: () => boolean;
  /** False once the session was stopped/replaced — its control requests can only fail. */
  isLive: () => boolean;
  deadline: number;
  intervalMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export async function pollMcpAuth<T>(o: McpAuthPollOpts<T>): Promise<T | null> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let authSettled = false;
  void o.authPromise.then(
    () => (authSettled = true),
    () => (authSettled = true),
  );
  let reading = o.first;
  while (
    (reading === null || o.stillPending(reading)) &&
    !o.authFailed() &&
    o.isLive() &&
    now() < o.deadline
  ) {
    const wait = sleep(o.intervalMs);
    await (authSettled ? wait : Promise.race([o.authPromise.catch(() => {}), wait]));
    if (!o.isLive()) break;
    const next = await o.poll();
    if (next !== null) reading = next;
  }
  return reading;
}
