// Measured mountinfo shapes for the keyring rig's hidden-world proof (shared by the unit and driver tests; not a test file).
// #780 — the shapes are a function of the UID: the driver reads `process.getuid()`, so a test that spawns it must feed it the fixtures of the uid it really runs as (a CI runner is 1001, this machine 1000).
import { humanRuntimeDir } from './keyring-rig-world.ts';

export interface MountinfoFixtures { HOST_MI: string; HIDDEN_MI: string; SELF_BIND_MI: string; REBIND_ON_HIDE_MI: string }
export function mountinfoFixtures(uid: number): MountinfoFixtures {
  const HUMAN = humanRuntimeDir(uid);
  /** the host: exactly ONE mount at the runtime dir (real values from this machine, trimmed) */
  const HOST_MI = `472 50 0:64 / ${HUMAN} rw,nosuid,nodev,relatime shared:223 - tmpfs tmpfs rw,seclabel,size=3241904k,nr_inodes=810476,mode=700,uid=${uid},gid=${uid},inode64
473 472 0:85 / ${HUMAN}/doc rw,nosuid,nodev,relatime shared:889 - fuse.portal portal rw,user_id=${uid},group_id=${uid}
`;
  /** the rig's hidden world (bwrap --tmpfs over it): the inherited real mount, then a FRESH private tmpfs stacked on it (measured with the rig's own bwrap shape) */
  const HIDDEN_MI = `1372 1369 0:64 / ${HUMAN} rw,nosuid,nodev,relatime master:223 - tmpfs tmpfs rw,seclabel,size=3241904k,nr_inodes=810476,mode=700,uid=${uid},gid=${uid},inode64
1373 1372 0:85 / ${HUMAN}/doc rw,nosuid,nodev,relatime master:889 - fuse.portal portal rw,user_id=${uid},group_id=${uid}
1392 1372 0:89 / ${HUMAN} rw,nosuid,nodev,relatime - tmpfs tmpfs rw,seclabel,mode=755,uid=${uid},gid=${uid},inode64
`;

  /** (a) `mount --bind P P` inside a private namespace: 2 mounts, private untagged tmpfs on top — but the SAME device as the real mount (round-6 MAJOR, real format) */
  const SELF_BIND_MI = `472 50 0:64 / ${HUMAN} rw,nosuid,nodev,relatime shared:223 - tmpfs tmpfs rw,seclabel,size=3241904k,nr_inodes=810476,mode=700,uid=${uid},gid=${uid},inode64
1500 472 0:64 / ${HUMAN} rw,nosuid,nodev,relatime - tmpfs tmpfs rw,seclabel,size=3241904k,nr_inodes=810476,mode=700,uid=${uid},gid=${uid},inode64
`;

  /** (b) host + a hide + a RE-BIND of the real dir at the same point: the re-bind becomes the topmost mount and exposes it (3 mounts) */
  const REBIND_ON_HIDE_MI = `${HIDDEN_MI}1500 1392 0:64 / ${HUMAN} rw,nosuid,nodev,relatime - tmpfs tmpfs rw,seclabel,size=3241904k,nr_inodes=810476,mode=700,uid=${uid},gid=${uid},inode64
`;
  return { HOST_MI, HIDDEN_MI, SELF_BIND_MI, REBIND_ON_HIDE_MI };
}
  /** the fixtures of the author's machine (uid 1000): what the PURE checks are tested with, the uid being an argument there */
export const { HOST_MI, HIDDEN_MI, SELF_BIND_MI, REBIND_ON_HIDE_MI } = mountinfoFixtures(1000);
