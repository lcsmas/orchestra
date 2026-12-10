// #847 — TEST STAND-IN of the daemon entry (`runHostd`, #456 v1), used ONLY through HOST_ROLE_ENTRY by scripts/host-role/*.test.mjs: it proves the rigs' hostd plumbing (role env, witness, stop arm)
// on a tree that has no src/main/hostd.ts. It serves the hooks socket + pointer file and starts the one host service the rigs measure that the rig itself does not re-seat (the Relance sweep);
// a run through it is recorded as `rig=<id>+standin`, never as the daemon's record.
import { startHooksServer } from '../../src/main/hooks-server.ts';
import { startRelanceHost } from '../../src/main/relance-host.ts';

export async function runHostd(): Promise<void> {
  await startHooksServer();
  startRelanceHost();
  process.once('SIGTERM', () => process.exit(0)); // a clean daemon stop that EXITS 0: the worst case for a rig (a green exit code with no verdict)
}
