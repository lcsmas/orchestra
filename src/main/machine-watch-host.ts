// The host's timer for `machine-watch.ts`: one pass at a time, about every minute. With no link nothing is asked of any machine.
import { store } from './store';
import { orchestraHome } from './platform';
import { scoped } from './logger';
import { readMachines } from './machines-store';
import { patchLink, readFamily } from './machine-family';
import { postEndNotice } from './fanout-end-notice-host';
import { MACHINE_WATCH_EVERY_MS, watchPass } from './machine-watch';

const log = scoped('machines');
let timer: NodeJS.Timeout | null = null;
let busy = false;

export function startMachineWatch(): void {
  if (timer) return;
  const pass = (): void => {
    if (busy) return;
    busy = true;
    void watchPass({
      machines: () => readMachines(orchestraHome()),
      links: () => readFamily(orchestraHome()),
      parentLive: (id) => {
        const w = store.getWorkspace(id);
        return !!w && !w.archived;
      },
      post: postEndNotice,
      patch: (link, patch) => patchLink(orchestraHome(), link, patch),
      log: (l) => log.info(l),
    })
      .catch((e) => log.warn('machine watch failed', e))
      .finally(() => (busy = false));
  };
  timer = setInterval(pass, MACHINE_WATCH_EVERY_MS);
  timer.unref();
  setTimeout(pass, 5_000).unref();
}

export function stopMachineWatch(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
