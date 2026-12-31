# Machines: one app attached to several hosts (ADR 0021)

Terms: `GLOSSARY.md` § Machines. The host and the single-machine attach transport: `hostd.md`.

## Files
| File | What |
|---|---|
| `src/shared/machines.ts` | `Machine {name, ssh, home?}`, `machineProblem` (name / ssh destination / home checks), repository keys `repoKey` / `parseRepoKey`, `MachineStatus` |
| `src/shared/machine-routes.ts` | `ROUTES`: which machine answers EVERY member of `HOST_API_METHODS` (workspace, repo, create, merge, split, gate, wait, active, local); `RESULT_KIND`, `tagWorkspace` / `tagRepo`, gate ids (`slot * 2^32 + id`) |
| `src/main/fleet-link.ts` | `createFleetLink(local)`: a `HostdClient` over every machine — routes calls, joins lists, filters and tags pushes |
| `src/main/machine-link.ts` | `createMachineLink`: tunnel + attach for one machine, both rebuilt on any loss, retried until `close()` |
| `src/main/machine-tunnel.ts` | `openSshTunnel`: reads the remote home + token over SSH, `ssh -N -L <local.sock>:<remote hostd-attach.sock>`; `ORCHESTRA_SSH`-style binary override via `opts.ssh` |

| `src/main/machines-store.ts` | the list, `<ORCHESTRA_HOME>/machines.json`, written by the local host (`listMachines` / `addMachine` / `removeMachine`, `orchestra machine list\|add\|remove`); its own file, so an older build and the store are untouched |
| `src/main/machines-app.ts` | `createAppMachines`: one machine link per entry, kept in step on the host's `machines:config` push; per-machine focus / open workspace / notifications (`<title> · <machine>`), status push `machines:status`; a removal reloads the window (the renderer remembers removed ids for good) |

`index.ts` `createClientWindow` gives the window `fleet` (forwarders, pushes, parked replay); what is this computer's own (terminals, profiles, relaunch, update strip) stays on the local link. `ORCHESTRA_SSH` replaces the ssh binary (rigs).

## Choosing the machine (T2)
- **From a shell:** `orchestra --machine <name> <command…>` — the flag is honoured wherever it stands before `--`, or the command is refused with nothing run (older verbs ignore unknown flags: `hostd stop --machine x` stopped the local host); every fleet role but the coordinator is refused it and `machine update` — by the CLI (`machineRefusal`, reads `.orchestra/role`, sees the real argv) and by the role guard (`ORCH_MACHINE`, `role-guard.ts`, whose pattern a quoted argument before the flag escapes). (`src/cli/remote-machine.ts`) runs the command with that machine's own CLI over ssh (`<ORCHESTRA_HOME>/bin/orchestra`, the one its host writes at each start — `hostCliWord`; never `~/.local/bin`, which may hold a foreign leftover; `machine update` checks that it answers). Nothing of the calling session is sent: over there the caller is the human, and paths are that machine's. A loop is started with `orchestra --machine <name> workspace spawn --no-agent … --repo <path there>` from the workspace it must show under (`--detached` records no link).
- **In the window:** « + New » shows a machine picker (`MachinePicker`) when a machine is configured. A repository is typed as a path and sent as its key (`addRepo('<machine>:<path>')`, route `repo`); a scratch session goes through `createScratchOnMachine` (the app's own channel `machines:createScratch`, `FleetLink.onMachine`). The « + » of a remote repository already creates there.

## A family across machines
- **Store:** `<ORCHESTRA_HOME>/machine-family.json` on the Local machine (`machine-family.ts`, links `{machine, childId, parentId, branch}`); host methods `listMachineFamily` / `setMachineParent` (`machine-attach.ts` `fileUnder`), verbs `orchestra machine family` / `machine nest`.
- **Shown:** `fleet-link.ts` `present` sets a Remote row's `parentId` while the linked local parent is live (archived / deleted / unknown = top level, link kept); a `parentId` sent by a Remote machine that names a local row is dropped. The sidebar tree does the rest (mark, count, state roll-up, grey when the machine is off).
- **Recorded:** `orchestra --machine <m> workspace spawn …` from a workspace (not `--detached`) files what was spawned under the caller (`launcherOfSpawn` / `spawned`, `remote-machine.ts`). `workspace attach <id> <parent>` / `detach <id>`: an id the host does not hold is looked up on the machines (`attachElsewhere`, `machine-lookup.ts`); in the window, `setWorkspaceParent` across machines writes the link (`reparentAcross`).
- **End notice:** the far machine has no parent to tell, so the Local host looks (`machine-watch.ts`, started by `startHostServices`, ~60 s, app closed or not): one ssh per machine holding a link (`workspace list` + `workspace output` per linked row). A Boucle whose journal has an `end` (not exit 4, a pause), one stopped with no end on record for 15 looks (a crash, a reaped or refused run never reaches the board), a plain command seen ended twice, or a loop archived / deleted while running → ONE `status` mail to the parent (`postEndNotice`); `told` names WHICH end, so a later one is told too. Everything read there is untrusted data (integers checked, words flattened and cut, the reason quoted as the machine's). A machine that does not answer says nothing (logged once); an end older than the link and never seen running is marked without a mail.
- A row whose parent is on another machine is nobody's child for the chime and the unseen mark (`hasLiveParent`): no one else is told of its turns.
- **No authority:** nothing local cascades to a linked child (archive / delete walk the local store), and a Pause counts its own machine only (`agentsUnder`).

## Updating a machine (T3)
`orchestra machine update <name> [--to x.y.z]` (`src/main/machine-update.ts`, host method `updateMachine`, default = this computer's version). The checksums are read HERE from the GitHub release first; then ONE `sh -s` script over ssh: find the AppImage in the unit's `ExecStart` (refused if it is not an AppImage or the unit is not `KillMode=process`), download next to it, check the sha256, keep `.previous`, `mv`, `reset-failed` + `restart` (a crashing build uses up the unit's start limit), wait (wall clock) for the host to report the version — else put the previous file back and say whether the old host answers or is DOWN. The script is one function parsed whole, ignores HUP / PIPE (a cut link never leaves a swap unchecked), takes a `flock`, and never overwrites `.previous` while `.unverified` exists, and a return copies it back without consuming it. Refused: a unit Orchestra did not write, a machine that is this computer, a host that does not answer unless `--to` names the version. No unit yet: the AppImage goes to `~/Applications/orchestra/` and `hostd install` runs. Older than what runs there is refused unless `--to` names it. Nothing is automatic; the banner gives the command.

## Rules to keep
- **A machine that is off is not an error** (it may stop itself when idle): `isMachineOff` turns ssh's « nobody there » answers into a calm banner; a refusal or a broken set-up (key, host key, no host running) stays a warning. The app log says a change, not every retry.
- **Each machine link attaches as its own client** (`<clientId>:<machine>`): a « machine » that is this computer, or two entries for one host, is refused instead of evicting the link already there (they would take it back without end).
- A `machines.json` that does not parse, or holds an invalid entry, is never written over (`machine add` / `remove` refuse).
- **No machine configured = today's app**: `createFleetLink` passes every call and push straight to the local link until a first `setMachine` (`fleet-link.test.ts`).
- **A new host method needs a route** (`machine-routes.test.ts`): first argument a workspace id → `workspace`; a repository path → `repo`; a list of everything → `merge` (+ a `join` case if it is not an array).
- **The trust rule** (`fleet-link.ts` header): an id the Local machine holds stays local; a Remote machine's rows, pushes, keys and parked requests naming an id that is not its own are dropped; gate ids outside `[1, 2^32)` are dropped; its `outputFile` paths are keyed `<machine>:<path>` and never opened here. A new push channel is DROPPED unless handled in `onRemotePush` / `SNAPSHOTS`.
- A machine link beats (`heartbeatMs`, announced as `beatMs` in the hello); the remote host drops a client silent for three beats, so a vanished laptop stops counting as attached (notifications queue instead of being lost). A client that announced none (the local app) is never dropped.
- A Remote machine's requests to the app (`{rq, …}`) are answered « refused »; its `host:open` is dropped.
- Merged calls wait 4 s for a machine, then use its last answer: a dead link never holds the local list.
- The attach client's own reconnect is not used for a machine (its token changes at each host start): `machine-link.ts` rebuilds.
- `machine` on `Workspace` / `RepoEntry` is added by the app and never stored.

## What the window shows
`components/Machines.tsx`: `MachineMark` on each row and repository header of a Remote machine (and on its Pause card and panel), `MachinesBanner` (unreachable, or another version — `bannerCopy`, `shared/machines.ts`). Rows of an unreachable machine are greyed (`machine-down`) and stay listed. A machine that comes back has its folded conversations read again (`store.ts` `onMachinesStatus`). Its workspaces have no Browser pane (that browser is this computer's) and a dropped non-image file is refused (its path means nothing there).
