// ADR 0021 — the host's binding of machine-attach-core.ts.
import { store } from './store';
import { orchestraHome, platform } from './platform';
import { readMachines } from './machines-store';
import { readFamily, setFamily } from './machine-family';
import { findOnMachines } from './machine-lookup';
import * as core from './machine-attach-core';
import { MACHINES_CONFIG_CHANNEL } from './machines-app';
import type { MachineChild } from '../shared/machines';

const deps = (): core.AttachDeps => ({
  machines: () => readMachines(orchestraHome()),
  links: () => readFamily(orchestraHome()),
  workspace: (id) => store.getWorkspace(id),
  localBranch: (ref) => store.workspaces.some((w) => w.branch === ref),
  save: (link) => {
    const links = setFamily(orchestraHome(), link);
    platform.broadcast(MACHINES_CONFIG_CHANNEL);
    return links;
  },
  find: findOnMachines,
});

export const fileUnder = (machine: string, childId: string, parentId: string | null, branch?: string | null): MachineChild[] => core.fileUnder(deps(), machine, childId, parentId, branch);
export const attachElsewhere = (ref: string, parentId: string) => core.attachElsewhere(deps(), ref, parentId);
