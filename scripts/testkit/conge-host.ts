// The HOST PROCESS of worker-release.test.ts (#350): the product's own modules, started as `startHostServices` starts the ones a Congé needs, over a
// scratch home. Bundled by the test (electron stubbed) and run as a child, so « restart the daemon host » is a real process restart.
// Never imported by the app.
import { ipcMain } from 'electron';
import { initPlatform } from '../../src/main/platform';
import { store } from '../../src/main/store';
import '../../src/main/api-handlers';
import { recordHostChannels } from '../../src/main/host-method-table';
import { registerPauseUiIpc } from '../../src/main/pause-ui-host';
import { getBus, initBus } from '../../src/main/bus.ts';
import { busSwitch } from '../../src/main/bus-runs.ts';
import { getHookSocketPath, startHooksServer } from '../../src/main/hooks-server';
import { registerSessionKey } from '../../src/main/session-identity-host';
import { setWakeDeliver, setWakeRoster, setWakeRosterEntry, setWakeSwitchReader, startBusWake } from '../../src/main/bus-wake';
import { wakeRosterEntry } from '../../src/main/wake-roster';
import { startEventsSpool } from '../../src/main/events-spool';
import { registerSdkDelivery, type SdkDelivery } from '../../src/main/sdk-delivery';
import { setHibernationLeftoverPort } from '../../src/main/hibernation.ts';
import { startWorkerReleaseSweeper } from '../../src/main/worker-release.ts';
import { sweepAutoWorkerRelease } from '../../src/main/worker-release-auto.ts';
import { deps as congeAutoDeps, startWorkerReleaseAuto } from '../../src/main/worker-release-auto-host.ts';
import { noAgentRunner } from '../../src/main/noagent.ts';
import { startPauseTrap } from '../../src/main/pause-trap';
import { buildPauseTrapDeps } from '../../src/main/pause-trap-host';
import { keeperSocketPath } from '../../src/main/keeper-client';
import { mintSessionKey } from '../../src/main/session-identity';
import { addRepoByPath, createWorkspace, startRunsForOwnerWorkspaces, startRunsForParentlessWorkspaces, ensureParentOwnsRun } from '../../src/main/workspaces';
import type { Workspace } from '../../src/shared/types';

const dir = process.env.CONGE_RIG_DIR!;
const background = new Set<string>();
const wakes: Array<{ id: string; text: string }> = [];
const reliquats = new Set<string>();
let stopDelayMs = 0;
const reliquatStops: string[] = [];

type Spec = { name: string; parent?: string; agent?: boolean; noAgent?: boolean; sandbox?: boolean };

/** Workspaces through the product's own creation path: an `agent` spec carries the marks an agent spawn leaves. */
async function setup(a: { repo: string; specs: Spec[] }): Promise<Record<string, { id: string; key: string; worktreePath: string }>> {
  await store.setBusSwitches({ wake: true, pause: true });
  await addRepoByPath(a.repo);
  const made: Record<string, { id: string; key: string; worktreePath: string }> = {};
  for (const s of a.specs) {
    const parentId = s.parent ? made[s.parent]!.id : undefined;
    const ws = await createWorkspace(
      { repoPath: a.repo, branch: s.name, ...(parentId ? { parentId } : {}) },
      'spawned',
      s.agent ? { namedBy: parentId ?? 'detached-spawner', exactName: true, ...(s.noAgent ? { noAgent: { runCommand: 'sleep 60' } } : {}) } : undefined,
    );
    if (s.sandbox) await store.upsertWorkspace({ ...ws, host: { kind: 'sandbox', endpoint: 'ws://unused' } });
    const key = mintSessionKey();
    registerSessionKey(ws.id, key);
    made[s.name] = { id: ws.id, key, worktreePath: ws.worktreePath };
    await startRunsForParentlessWorkspaces();
    if (parentId) await ensureParentOwnsRun(ws);
    await startRunsForOwnerWorkspaces();
  }
  return made;
}

const ops: Record<string, (a: any) => unknown> = { // eslint-disable-line @typescript-eslint/no-explicit-any
  setup,
  ws: (a: { id: string }): Workspace | null => store.getWorkspace(a.id) ?? null,
  wakes: () => wakes,
  /** #351: one pass of the automatic Congé with the product's own wiring, at `now`. */
  autoSweep: (a: { now: number }) => sweepAutoWorkerRelease({ ...congeAutoDeps, now: () => a.now }),
  register: (a: { id: string; key: string }) => registerSessionKey(a.id, a.key),
  patch: async (a: { id: string; patch: Partial<Workspace> }) => store.upsertWorkspace({ ...store.getWorkspace(a.id)!, ...a.patch }),
  background: (a: { id: string; on: boolean }) => void (a.on ? background.add(a.id) : background.delete(a.id)),
  reliquats: (a: { id: string }) => void reliquats.add(a.id),
  slowStop: (a: { ms: number }) => void (stopDelayMs = a.ms),
  reliquatStops: () => reliquatStops,
  /** The Reliquat delay in minutes, below the setting's floor so a test need not wait one. */
  reliquatWait: (a: { min: number }) => {
    const read = Object.getPrototypeOf(store).getMemoryGuardSettings.bind(store);
    store.getMemoryGuardSettings = () => ({ ...read(), reliquatWaitMin: a.min });
  },
  keeperSocket: (a: { id: string }) => keeperSocketPath(a.id),
  noagentStart: (a: { id: string }) => noAgentRunner().start(a.id),
  noagentStop: (a: { id: string }) => noAgentRunner().stop(a.id, 500),
};

async function main(): Promise<void> {
  initPlatform({
    kind: 'electron',
    broadcast() {},
    broadcastPtyData: () => false,
    canBroadcast: () => true,
    isFocused: () => false,
    notify() {},
    getUserDataDir: () => `${process.env.ORCHESTRA_HOME}/userData`,
    getLogsDir: () => `${dir}/logs`,
    getAppVersion: () => '0.0.0',
    getAppMetrics: () => [],
    isEncryptionAvailable: () => false,
    getSecretBackend: () => null,
  } as never);
  await store.load();
  initBus();
  recordHostChannels(ipcMain, () => registerPauseUiIpc()); // `run pause|resume` of the grammar answer from these, as in the daemon
  await startHooksServer();
  setWakeRoster(() => store.workspaces.map(wakeRosterEntry));
  setWakeRosterEntry((id) => (store.getWorkspace(id) ? wakeRosterEntry(store.getWorkspace(id)!) : null));
  setWakeSwitchReader((runId) => busSwitch(getBus()!, runId, 'wake'));
  setWakeDeliver(async (id, text) => (wakes.push({ id, text }), true));
  startEventsSpool();
  startBusWake();
  registerSdkDelivery({ hasSession: () => false, hasBackgroundTask: (id: string) => background.has(id), stop: () => new Promise<void>((ok) => setTimeout(ok, stopDelayMs)) } as unknown as SdkDelivery);
  setHibernationLeftoverPort({
    census: async (wsId) => (reliquats.has(wsId) ? 1 : 0),
    stop: async (wsId) => {
      reliquatStops.push(wsId);
      reliquats.delete(wsId);
      return null;
    },
    tell: async () => true,
  });
  startPauseTrap(buildPauseTrapDeps()); // a Pause's roster and its Reprise read the live tree this registers
  startWorkerReleaseAuto(); // as `startHostServices`: before the sweeper
  startWorkerReleaseSweeper();
  process.on('message', (m: { n: number; op: string; args: unknown }) => {
    void Promise.resolve()
      .then(() => ops[m.op]!(m.args))
      .then(
        (result) => process.send!({ n: m.n, result: result ?? null }),
        (e) => process.send!({ n: m.n, error: e instanceof Error ? (e.stack ?? e.message) : String(e) }),
      );
  });
  process.send!({ n: 0, result: { sock: getHookSocketPath() } });
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
