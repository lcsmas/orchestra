// #934 — the CLI never reaches a host that is not the one its ORCHESTRA_HOME names. The leak: a test/rig sets a scratch ORCHESTRA_HOME but inherits the agent's ORCHESTRA_SOCK (the LIVE
// host, `env-before-pointer-file`), so its calls land in the real host and the real call journal (5 `archiveWorkspace abc`, 2026-12-15). The host's socket name is the hash of its home,
// so a socket named for another home than ORCHESTRA_HOME is not this process's host. No ORCHESTRA_HOME = the default home: nothing to compare (a shell means the live host).
import { homeHash, homeHashOfSocket } from './host-socket-name.ts';

export function foreignHostSocketRefusal(env: Readonly<Record<string, string | undefined>>): string | null {
  const sock = env.ORCHESTRA_SOCK?.trim();
  const home = env.ORCHESTRA_HOME?.trim();
  if (!sock || !home) return null;
  const named = homeHashOfSocket(sock);
  if (!named || named === homeHash(home)) return null;
  return `refusing to connect: ORCHESTRA_SOCK (${sock}) is the socket of another Orchestra home than ORCHESTRA_HOME (${home}) — a test or rig that inherited the live socket would act on the real host. Unset ORCHESTRA_SOCK, or point it at this home's own host (#934)`;
}
