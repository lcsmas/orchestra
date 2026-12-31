---
status: accepted
date: 2026-12-31
---

# One app, several machines: the app attaches to each machine's host over SSH

The human wants loops on a second computer (memory: 7 or 8 implementers fill the first one) and wants to see and drive them in the same sidebar, and to have them go on when the first computer is closed. Since ADR 0013 a machine's fleet is run by one windowless host, and the app is only its client over a 0600 unix socket with a token.

Every Remote machine runs the same Orchestra host. The app keeps its Local machine link and adds one per Remote machine: `ssh -L` forwards that host's attach socket to a local one and the token is read over SSH. **No port is opened**; who holds the SSH key to a machine holds its agents (they run in `bypassPermissions`, ADR 0006).

The merge is in the app (`src/main/fleet-link.ts`):
- each call goes to the machine that owns what it names; every host method is classified (`src/shared/machine-routes.ts`, a test refuses an unclassified one);
- a repository of a Remote machine is keyed `<machine>:<path>`, so two machines holding the same path stay apart; `machine` is added to what a Remote machine sends and is never stored — no store changes;
- a Remote machine is **not trusted to act on this computer**: its host's requests (browser, opening a page or a file, sign-in) are refused and only a listed set of pushes is passed on;
- with no machine configured every call and push goes through the Local machine link untouched.

Decided with the user on 2026-12-31: a workspace and its whole run live on one machine; a Pause covers one machine (a control for all machines is separate, later); agents of a Remote machine do not drive the browser here; updating a Remote machine is one command and nothing is automatic.

`orchestra --machine <name> …` runs that machine's CLI over SSH. Nothing of the calling session goes with it: over there the caller is the **human** (no self-approval refusal, no paused-run refusal), and nothing records which agent asked. Every fleet role but the coordinator is refused it, and `machine update`: by the CLI itself (it reads the worktree's role and sees the real arguments) and by the role guard. Neither is a sandbox: who holds the SSH key can reach the machine without the CLI.

**A workspace's family crosses the machines** (2026-12-31). A workspace of a Remote machine launched from a workspace here shows under it, with its machine's mark, and counts in it like a local child. The link is kept on the Local machine only (`machine-family.json`): the other machine never gets an id of this one, and a `parentId` it sends can only name a row of its own. The link is a **display fact and a notice address**, no authority: a run stays on one machine, a Pause covers one machine, an archive or delete here never reaches over there. A parent that is archived, deleted or unknown leaves the row at the top level; nothing is lost. The end of a linked loop is told to its parent by the Local host, which looks over ssh (nothing is pushed from the other machine to this one).

## Considered options

- **The sandbox path** (a container and a shim over WebSocket): only the agent process moves; the loop stays on the Local machine and stops with it. It is paused and needs a network port.
- **The local host relaying the remote one**: its mechanisms (wake, memory guard, Pause) would read remote agents as local ones.
- **A TCP port on the tailnet** (`tailscale serve`): the tailnet is shared with colleagues; one token between them and every agent is not enough when SSH already exists.
- **Streaming the remote window** (VNC, waypipe): two apps, not one list.

## Consequences

- Agents of two machines share no bus: they cannot message each other, and a Boucle started on another machine cannot mail its launcher itself: the Local host looks for its end (see above).
- The two machines may run different builds; the attach protocol number is the gate (#846), and a method the older side lacks fails on its own.
- A silent SSH cut leaves the remote host holding the old link: the app's identity in the hello takes it back (`isSameClient`).
