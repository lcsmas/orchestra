// #456 — the host lock FILE bound to this home: `<ORCHESTRA_HOME>/host.lock` + the fixed hooks socket. The logic is shared/host-lock-io.ts (testable on a scratch dir).
import path from 'node:path';
import { createHostLock, ownHostIdentity } from '../shared/host-lock-io';
import { hostSocketPath } from './hooks-server';
import { orchestraHome } from './platform';

export const hostLockPath = (): string => path.join(orchestraHome(), 'host.lock');
export { ownHostIdentity };
export const { readHostLockRecord, judgeHostLock, takeHostLock, releaseHostLock } = createHostLock({ lockPath: hostLockPath, socketPath: hostSocketPath });
