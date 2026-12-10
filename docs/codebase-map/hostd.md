# Fleet host daemon (ADR 0013, spec #448) — the switch (#461)

Only the **switch** section exists on this branch; #456 (boot / lock / socket), #457 (attach), #458, #460 (systemd unit) add their own sections here.

## Which host runs: `fleetHost`
- `src/shared/fleet-host.ts` — `FleetHost = 'app' | 'daemon'`, `normalizeFleetHost` (absent / malformed ⇒ the default).
- `src/shared/fleet-host-default.ts` — `DEFAULT_FLEET_HOST`, **one code line in its own file**: the flip is one commit touching only this file (criterion 4, pinned by `host-switch-evidence.test.ts`). Revert that commit = back to the app as default.
- `src/main/store.ts` — `fleetHost?` field, `getFleetHost()` / `setFleetHost()`. An explicit value in `store.json` always wins over the default.

## The go / no-go (evidence before the flip)
- `src/shared/host-switch-evidence.ts` — pure `judgeHostSwitch(records)`: GO needs (1) the 4 composed rigs (`canary:pause`, `test:relance`, `test:vague`, `test:composed-night`) green under BOTH `HOST_ROLE=app` and `hostd` (#847), (2) one real wave ON the daemon (`host: daemon`) with run id, who chose it, wall time, réveil count, `orchestra bus-status` before + after, (3) one rollback started FROM the daemon (`hostBefore`) after which the app is host and every keeper keeps (workspace, pid, start time). Missing = PENDING, red / mismatch = NO-GO. `readKeeperIdentities` reads keepers from `/proc` (`parseKeeperArgv` + `parseProcIdentity`).
- `scripts/host-switch-evidence.mjs` — `keepers | rig | wave | rollback | judge` over `docs/evidence/461-host-switch.jsonl` (`EVIDENCE=` overrides). `judge` exits 0 GO · 1 NO-GO · 2 PENDING.
- `scripts/hostd-rollback-drill.sh` — the rollback, run once by the human (stops the live unit). Never run by an agent.
- Order: rigs → real small wave (chosen by Lucas; the LEAD never changes host mid-wave, the swap is between waves) → rollback tried once → `judge` GO → flip commit stays; otherwise drop it.
- Tests: `src/shared/host-switch-evidence.test.ts` (one per criterion, through the CLI; criterion 3 on real keeper-shaped `/proc` processes).
