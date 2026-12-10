// #462 (B7) — what the app role does INSTEAD of hosting the fleet: find the daemon, start it through the #460 helper when none
// answers, attach, and show the fleet live — or show ONE line. It starts no host service itself (grep gate: scripts/check-no-app-host-start.mjs).
// Ports are injected: the real ones are in app-client-ports.ts; docs/codebase-map/hostd.md § B7.

/** What the first attach returns: the host's own count of what it serves (live = its mechanisms run and a keeper/workspace roster is read). */
export interface FleetView { live: boolean; workspaces: number; hostPid?: number }

export interface AppClientPorts {
  /** True when a host answers on the (stable) host socket. */
  probeHost(): Promise<boolean>;
  /** The #460 helper: ask the unit manager to start the daemon. `ok` = the start was accepted (not that the host answers yet). */
  startDaemon(): Promise<{ ok: boolean; detail?: string }>;
  /** The first attach (#457's transport): resolves with the host's fleet view. */
  attach(): Promise<FleetView>;
  /** The command the human can run by hand — named in the one-line prompt. */
  manualStartHint: string;
  sleep?(ms: number): Promise<void>;
}

export type AppBootOutcome =
  | { kind: 'attached'; fleet: FleetView; startedDaemon: boolean }
  | { kind: 'prompt'; line: string };

export interface AppBootOptions { waitMs?: number; pollMs?: number }

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

export async function bootAppAsClient(ports: AppClientPorts, opts: AppBootOptions = {}): Promise<AppBootOutcome> {
  const sleep = ports.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const prompt = (why: string): AppBootOutcome => ({ kind: 'prompt', line: oneLine(`Orchestra's fleet host is not running (${why}) — start it with: ${ports.manualStartHint}`) });
  const waitMs = opts.waitMs ?? 10_000;
  const pollMs = opts.pollMs ?? 250;
  const t0 = Date.now();
  let startedDaemon = false;
  if (!(await ports.probeHost().catch(() => false))) {
    const s = await ports.startDaemon().catch((e) => ({ ok: false, detail: e instanceof Error ? e.message : String(e) }));
    if (!s.ok) return prompt(s.detail ?? 'the helper refused');
    startedDaemon = true;
  }
  // A daemon this boot just started may answer the socket a beat before its fleet is live: keep trying for the wait window. One already running gets one try.
  let last = 'no answer';
  for (;;) {
    if (await ports.probeHost().catch(() => false)) {
      try {
        const fleet = await ports.attach();
        if (fleet.live) return { kind: 'attached', fleet, startedDaemon };
        last = 'it answered but serves no live fleet';
      } catch (e) { last = `attach failed: ${e instanceof Error ? e.message : String(e)}`; }
    }
    if (!startedDaemon || Date.now() - t0 >= waitMs) return prompt(startedDaemon ? `${last} after ${Math.round((Date.now() - t0) / 1000)} s` : last);
    await sleep(pollMs);
  }
}
