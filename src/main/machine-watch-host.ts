// The host's side of `machine-watch.ts`: its ports. With no link nothing is asked of any machine.
import { store } from './store';
import { orchestraHome } from './platform';
import { scoped } from './logger';
import { readMachines } from './machines-store';
import { patchLink, readFamily } from './machine-family';
import { postEndNotice } from './fanout-end-notice-host';
import { createMachineWatch } from './machine-watch';

const log = scoped('machines');
let watch: { stop(): void } | null = null;

export function startMachineWatch(): void {
  watch ??= createMachineWatch({
    machines: () => readMachines(orchestraHome()),
    links: () => readFamily(orchestraHome()),
    parentLive: (id) => {
      const w = store.getWorkspace(id);
      return !!w && !w.archived;
    },
    post: postEndNotice,
    patch: (link, patch) => patchLink(orchestraHome(), link, patch),
    log: (l) => log.info(l),
  });
}

export function stopMachineWatch(): void {
  watch?.stop();
  watch = null;
}
