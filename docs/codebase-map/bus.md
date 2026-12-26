# Fleet bus — SQLite source of truth

One SQLite database per `ORCHESTRA_HOME` at `<home>/bus.sqlite` holding every
fleet message in total order. **The bus is the source of truth; the GitHub
ledger is a projection** — see `docs/adr/0002-fleet-bus-sqlite-source-of-truth.md`.
Vocabulary (Mission / Wave / Batch / Check / Ack / Wake / Ruling / Digest) is
`GLOSSARY.md`: one English word per concept everywhere (ADR 0020), so the verbs are `send / check / ack / openGate / resolveGate`.

Schema and delivery model are lifted from [stablyai/orca](https://github.com/stablyai/orca)
(MIT), attributed at `src/main/bus.ts:6`.

**Scope as shipped (#114): the module and a boot-time open, nothing else.** No
CLI verbs, no wake, no UI pane, no shadow mirror — those are #115–#121. Nothing
reads or writes the bus yet, and nothing changes for any agent.

## Files

| File | What it is |
|---|---|
| `src/main/bus.ts` | Schema, migrations, `open()`, and the five verbs |
| `src/main/native-pin.ts` | **(#126)** The ONE generic pinned-native resolver — every `.node` loads from `app.asar.unpacked`, refusing the in-asar duplicate |
| `src/main/bus-binding.ts` | better-sqlite3-specific layer: composes `native-pin.ts` + the wrong-ABI construct gate |
| `src/main/native-pin.test.ts` | **(#126)** 7 tests: packaged path logic + the resolution-contrast must-FAIL (bare require = in-asar, pinned = refuses) |
| `src/main/better-sqlite3.d.ts` | Minimal ambient types (the package ships none) |
| `src/main/bus.test.ts` | 18 tests over a real SQLite file; each names the clause it kills |
| `scripts/build-bus-abi.mjs` | Builds both ABIs; gates each by CONSTRUCTION |
| `scripts/verify-bus-contention.mjs` | Spike #109 arm 1 + its must-FAIL control |
| `scripts/verify-native-manifest.mjs` | **(#126)** afterPack enumeration gate + its add/remove must-FAIL arms |
| `scripts/after-pack-check.cjs` | Packaged-binary gate: enumerates EVERY `.node` vs a manifest, constructs each loadable one |

## Schema (`src/main/bus.ts:99`, migration v1)

| Table | Role |
|---|---|
| `runs` | A Mission or a Vague. `parent_run_id` carries nested runs (a vague inside a mission) — our extension, not orca's. |
| `messages` | Every message. `sequence INTEGER PRIMARY KEY AUTOINCREMENT` is the **total order**. Typed `kind`, plus `run_id`, `thread_id`, `sender`, `recipient`. |
| `deliveries` | One lot handed to one reader. `acked_at IS NULL` means outstanding. |
| `cursors` | Per `(run_id, reader)` durable position. Advanced **only** by `ack()`. |
| `decision_gates` | A question parked on the bus awaiting a Ruling. |

Schema version lives in `PRAGMA user_version`; `SCHEMA_VERSION` is at
`src/main/bus.ts:91` and `migrate()` (`:228`) applies forward-only migrations. A
DB written by a **newer** Orchestra is refused rather than run against an older
schema's expectations (`:230`).

## The four non-obvious decisions

### 1. `busy_timeout` lives in the ONE `open()` helper — `src/main/bus.ts:201`

Set on **every** connection, read-only ones included, deliberately *outside* the
`if (!opts.readonly)` block. Spike #109 condition 1: without it, 10 concurrent
writers **lose 7–27% of inserts** with no error any caller would notice. Putting
it at call sites is how one connection eventually misses it.

`scripts/verify-bus-contention.mjs` re-measures this on every run, and its
`busy_timeout=0` control **must lose inserts** — a clean control fails the
script, because it would mean the rig created no contention and the passing arm
proved nothing. Measured on btrfs: must-PASS `1000/1000, 0 BUSY, 0 missing bodies` in 4/4
runs; control lost 62–397 (6–40%).

**A vacuity trap worth knowing:** better-sqlite3's constructor *already* defaults
`timeout: 5000` and applies it. So asserting `busy_timeout === 5000` passes even
with the pragma deleted. `bus.test.ts` asserts a **non-default** value (1234) on
a read-only connection instead — the only shape that can actually fail.

### 2. The unique partial index is the primitive — NOT a cursor at take time

```sql
CREATE UNIQUE INDEX idx_deliveries_outstanding
  ON deliveries(run_id, reader) WHERE acked_at IS NULL;
```

At most **one outstanding lot per (run, reader)**. `check()` (`:312`) replays an
outstanding lot's `from_seq`..`to_seq` byte-identical (spike arm 2) **and, since #774,
shows every message that arrived after it in the same view**, extending the lot's
`to_seq` to the last one shown (`BusLot.freshAbove` = what it had shown before: a
message above it is `new`, at or below it `replay` — `check` prints `new` per message
+ `newCount`, the markdown names `NEW`). So a replayed lot alone is never the whole
answer, and `ack <lot>` closes **exactly what `check` showed**: a message that arrives
after the `check` is above `to_seq` and stays pending (v410 OFF-2: two CONNECT orders
hid behind an unacked lot the agent read as « nothing new »). `--ack-previous` reads
the outstanding lot straight from `deliveries` (never through `check`, which would
extend it). Tests `bus.test.ts` (rules 1+2), `bus-verbs.test.ts`.

**The wake names what waits (#774 rule 3).** `readPendingReaders` computes `wakeSummary`
per reader (messages above the cursor = *not acked*, above what an outstanding lot
showed = *new*, oldest `created_at`); `buildWakeOrder(runs, summary)` puts
`N new message(s), M not acked, oldest at <ISO>` between the header and the
`orchestra bus check --run` lines (`isWakeOrder` / `wakeOrderRuns` / coalescing accept it;
a wake without it is unchanged). Tests `bus-wake-summary.test.ts`. `ackedThrough(db,
reader, seq)` = the receipt of one message (the cursor in its run reached it).
**A lot already shown is not re-ordered (#788 rule 2/3).** `decideWake`'s #183 bound (`REWAKE_BOUND_MS`) re-fires only while something is NEW (`wakeSummary.newCount > 0`): a lot every message of which a `check` showed (« 0 new, N not acked ») is skipped as `lot-shown` (v413 OFF-2: 338 identical wakes of one member after its run ended); no `wakeSummary` (the pure suite) keeps the bound. `buildWakeOrder` ends with `WAKE_ACK_LINE` (`orchestra bus ack <lot-id>`; `isWakeOrder` / `wakeOrderRuns` accept it). A run the loop ended is closed on the bus (`closed_at`, #437), so its members are pending for nobody. Tests `src/main/run-end-wake.test.ts`, `src/shared/fanout-run-end.test.ts`.

`check()` writes **no cursor**. Advancing at take time is the naive design the
spike's must-FAIL control used, and it permanently loses a SIGKILLed reader's
lot. Spike arm 2b probed the index directly and found it load-bearing, so
`bus.test.ts` probes it directly too (raw insert must throw
`SQLITE_CONSTRAINT_UNIQUE`, plus two positive controls proving it does not
refuse *everything*).

**The ack belongs to the reader** (#108 round-4 hardening 1): `ack()` (`:361`)
keys on `AND run_id=? AND reader=?`, so nothing can ack on a reader's behalf —
that would rebuild the lying "Delivered" the bus exists to kill.

*Known and deliberate:* the `MAX(acked_seq, excluded.acked_seq)` in `ack()`'s
cursor upsert is **unreachable** through the public API — `ack()`'s idempotence
guard and the unique index both block the only routes to a rewind. It is
defence-in-depth for a future caller (#115's CLI) reaching the upsert another
way, and `bus.test.ts` says so rather than claiming coverage it does not have.

### 3. The ABI trap — `require()` is NEVER the gate (`src/main/bus-binding.ts`)

better-sqlite3 **defers loading its native binding until the first
`new Database()`**. So `require('better-sqlite3')` **succeeds under the wrong
ABI** and returns a plausible false pass. Measured on this repo:

```
node   -e "require('better-sqlite3')"                   → prints OK
node   -e "new (require('better-sqlite3'))(':memory:')"  → NODE_MODULE_VERSION 150 … requires 127
ELECTRON_RUN_AS_NODE=1 electron -e "…new Database…"      → abi 150, construct OK
```

**Every ABI check in this repo constructs a DB** — the boot gate (`initBus()`,
`:452`), `scripts/build-bus-abi.mjs`, and the afterPack hook.

**Two builds exist in a tree that ships one.** node is ABI 127, Electron 45.8.2
is ABI 150 (33.4.11 was 130), and the binaries are mutually unusable. The AppImage ships **only**
the Electron-ABI build — main and the packaged CLI both use it, because
`ELECTRON_RUN_AS_NODE` is *also* 150 (spike condition 5). The ABI-127 copy in
`build/bus-abi/` (gitignored) is a **dev/test artifact**: `pnpm run test` runs on
system node. Electron 33's node (20.18.3) had no `--experimental-strip-types`;
45.8.2 bundles 24.24.0, but the suite stays on system node. Without it the bus unit tests
could not construct a real database at all.

`pnpm run build:bus-abi` produces both and asserts a 4-arm matrix (each runtime
constructs with its own binding, **refuses** the other's) plus the require-trap
itself.

### 4. Packaging — the `.node` must leave the asar (generalised to EVERY native module, #126)

A native `.node` cannot be `dlopen`'d from inside `app.asar`. So
`package.json` `build.asarUnpack` carries a glob **per native module**
(`**/node_modules/better-sqlite3/build/Release/*.node` AND
`**/node_modules/node-pty/build/Release/*.node`), and `vite.config.ts` keeps both
**external** so they stay runtime `require`s.

**The pin (`src/main/native-pin.ts`, #126).** `asarUnpack` COPIES rather than
moves, so a packaged app carries each `.node` (and its JS) in BOTH `app.asar` and
`app.asar.unpacked`. A BARE `require` can silently resolve the in-archive copy —
"correct only by coincidence". `requirePinnedNative(module, probeRel)` loads a
module from its UNPACKED package dir and REFUSES loudly if the pinned binary is
absent, never falling back. `bus-binding.ts` composes it for better-sqlite3;
`transport/local-pty.ts` routes node-pty through it.

**Per-module ABI (measured #126, do not re-derive):** better-sqlite3 is a raw V8
addon (`node_register_module_v127`), NODE_MODULE_VERSION-pinned, and DEFERS its
native load — so `require()` is a false green under the wrong ABI; only
CONSTRUCTING a DB proves it. node-pty@1.1.0 is **N-API** (`napi_*`), ABI-stable,
and loads its native at IMPORT time — a successful require IS its proof, and it
has no wrong-ABI to refuse. So #126's core gate is RESOLUTION (pin vs in-asar),
not ABI, for BOTH modules.

`scripts/after-pack-check.cjs` gates this — it **enumerates EVERY shipped `.node`
and asserts the set exactly equals a manifest** (`EXPECTED_NATIVE`), then
**CONSTRUCTS/loads each module that runs on this platform under the packaged
Electron runtime**, not merely checks presence. A count-only check is not enough
(two wrong sets can share a count), so the diff names both directions; an
unexpected `.node` is a new native dep nobody pinned. `scripts/verify-native-manifest.mjs`
proves the add/remove must-FAIL arms; `native-pin.test.ts` proves the
resolution-contrast arm; `verify-bus-packaged-boot.sh` §7 asserts node-pty
constructs in the real packaged AppImage.

## Boot

`startHostServices()` (`src/main/host-services.ts`, run by the daemon only since #462) calls `initBus()` — the in-app
`createMainWindow()` it used to run after (`new BrowserWindow`) is gone — and logs:

```
bus: opened /home/<user>/.orchestra/bus.sqlite (schema v1)
```

The line is emitted **after a real `new Database()` + `migrate()`** — that is the
boot gate; a `require()` would print it under the wrong ABI too.

### THE BUS NEVER BLOCKS BOOT (LEAD ruling D1, ledger #122)

The window opens **first**; the bus opens **after**; a failure is logged loudly
and broadcast on `bus:unavailable` (`:348`) for the UI to surface (#118 renders
it properly), and boot **continues**. An unread subsystem may not brick a working
app — agents, keepers and PTYs stay reachable with no bus at all. Do not "fix"
this back to a fatal pre-window open.

Reconciliation with ADR 0002: "source of truth" means messages are never
*silently* dropped, not that the app dies without the bus.

**The ordering is load-bearing, not incidental.** `initBus()` now runs alongside
a live renderer that can start agent PTYs, so when a later ticket (#115–#121)
makes a subsystem *read* the bus, that reader must tolerate `getBus() === null`.

**Gating this needs four assertions, and a window count is not enough.** Measured:
a mutant restoring `throw e` **passed** a two-arm gate that only counted
toplevels, because the window object is constructed *before* `initBus()` and
lingers as an empty shell after the throw aborts startup. The discriminator is
the `main window ready` line, logged only after the full startup sequence. So
`scripts/verify-bus-packaged-boot.sh` asserts, per arm:

| arm | window | startup | bus |
|---|---|---|---|
| binding intact | present | `main window ready` | `bus: opened … schema v1` |
| binding broken | present | `main window ready`, no `startup failed` | `bus: FAILED to open …` |

Verified in both directions: RC 0 on the fix, **RC 1 on the D1-violating mutant**.

`closeBus()` runs last in `shutdownSubsystems()`; a clean close checkpoints the
WAL back into the main file and truncates it (a crash leaves ~600 KB behind —
spike arm 3), which is hygiene, not durability.

`busPath()` (`:190`) follows `$ORCHESTRA_HOME`, so a dev instance never writes
into the real home's bus (#108 ruling Q3: one DB per home, `run_id` isolates).

## Running the gates

```bash
pnpm run build:bus-abi        # both ABIs + the 4-arm construct matrix
pnpm run test                 # bus + native-pin tests among the suite; # skipped must be 0
pnpm run test:bus-contention  # 10×100 with its must-FAIL busy_timeout=0 control
pnpm run test:native-manifest # (#126) afterPack enumeration + add/remove must-FAIL arms
npx tsc --noEmit              # the static gate (pnpm run lint is unrunnable here)
# (#126) packaged boot gate — asserts bus AND node-pty CONSTRUCT in the AppImage:
bash scripts/verify-bus-packaged-boot.sh   # needs a fresh `pnpm run build` first
```

## Not covered here

Everything past the substrate: wake/`fs.watch` (#108's réveil), the CLI verbs,
the read-only pane, shadow-mode dual-write and its promotion bar, heartbeat
staleness and escalation, fencing/generation bumps. The spike's own NOT VERIFIED
list still stands for scale (aged DB, millions of rows, retention), non-linux
platforms, network filesystems, and `synchronous=NORMAL` under host power loss.

---

## Shadow mirror (#116) — the old channel also lands in the bus

Shadow mode (ADR 0002 "coexistence until proven", #108 Q8a). The OLD peer-message
channel stays **authoritative**; the host ALSO writes each send into the bus and
records what the old channel actually did with it, so the two can be compared.
Agents change nothing. Promotion bar: 2 complete waves at 0/0/0 divergence.

### Files

| File | What |
|---|---|
| `src/shared/bus-mirror.ts` | The PURE half — outcome mapping + the divergence accumulator. No Electron imports, so it is unit- and mutation-testable directly. |
| `src/main/bus-mirror.ts` | The IMPURE half — run id, the guarded insert, the report builder. |
| `src/main/bus.ts:492` | `recordMirror` / `mirroredRowCount` (`:517`) / `mirrorRecords` (`:527`) — persistence, in the ONE schema owner. |
| `src/main/bus.ts:172` | Migration **v2**, `mirror_records`. |

### The one invariant

`mirrorDispatch()` (`src/main/bus-mirror.ts:100`) is **read-only with respect to
delivery**: it runs AFTER the old channel produced its result, returns an outcome
(never a `MessageResult`), and never throws. A bus failure LOGS and CONTINUES.

**RETIRED wiring (#441-fu):** the wrapper — `dispatchMessageRequest` — no longer calls `mirrorDispatch`: with the old channel closed there is no shadow to compare and an `--emergency` poke files nothing on the bus (the module and its counters stay, driven directly by `bus-mirror.test.ts`). It historically was a **wrapper**: `dispatchMessageRequest` (`src/main/workspaces.ts`)
called an untouched `dispatchMessageRequestUnmirrored` and returned `res` verbatim.
Deliberately not N calls inside the body: that body has twelve `return`s, and a
per-return mirror is one that silently misses the path added next — which would
surface as a permanently non-zero `missed` nobody could attribute.

### A REFUSED send is NOT mirrored (review F1 — the wave's most serious finding)

`busSend` used to be unconditional, so all four refusal shapes (empty text,
unknown target, message-yourself, inbox write failed) landed as real
`kind='dispatch'` rows — and at the time `bus.check` had no recipient filter, so a
reader was handed messages the **authoritative** channel explicitly refused,
inside the artifact ADR 0002 calls the source of truth. Old channel delivers 1,
bus asserts 5. (**#144** later added the recipient filter to `check` — see the
#144 section below; a REFUSED send is still not mirrored, and now even a mirrored
one is only handed to its actual recipient.)

It was invisible to the very instrument built to detect it: `withdrawn` is
deliberately not `missed`, so the counters read the exact **0/0/0 promotion bar**
while diverging badly. The guard is `outcome === 'withdrawn'` → skip the insert,
**fall through to `ledger.record`** (not an early `return`, which would drop the
event from the ledger). Fixing it by counting refusals as `missed` was explicitly
rejected — that breaks the promotion bar from the other side.

### Both INSERTs are ONE transaction (review F4)

A partial write left a `messages` row that `mirroredRowCount` could not see, so
the ledger scored `missed++` for a message the bus **does** hold — the counter
reporting the exact opposite of the truth, in the passing-looking direction.

### The three outcomes (`outcomeFor`, `src/shared/bus-mirror.ts:52`)

`live` (SDK turn started, PTY write, or a woken agent — `started` maps here),
`inbox` (parked durably), `withdrawn` (`ok:false`). `ok:false` is checked FIRST,
before `delivery`, so a stale field on a failed dispatch can never be recorded as
a delivery. A `withdrawn` send with no bus row is **agreement, not a miss** — the
old channel delivered nothing either.

### Divergence counters — the FROZEN inter-ticket contract (ledger #123 §Seams)

`{ mechanism, missed, duplicate, lostWake }[]`, scoped to a run, wrapped in
`BusDivergenceReport` (`src/shared/bus-mirror.ts:196`) which also carries
`busAvailable`. Three surfaces, ONE builder (`busDivergenceReport`,
`src/main/bus-mirror.ts:191`) so they cannot drift:

| Surface | Anchor |
|---|---|
| IPC `bus:divergence` | `src/main/api-handlers.ts:223` / `:476` |
| socket `/busStatus` | `src/main/hooks-server.ts:378` |
| `orchestra bus status` | `src/cli/index.ts:1170` |

The counters live in **main-process memory, not in the bus**: D1 says `getBus()`
may be null at any moment, and the counter that must record "the bus was down for
this send" cannot itself live in the bus.

`busAvailable` is printed unconditionally, and that is load-bearing — without it
an all-zero row on a healthy run and an all-zero row taken while nothing could be
written are the same observable.

`duplicate` keys on a host-minted `send_id`, never on the body: two agents sending
identical text are two SENDS. `mirror_records` deliberately carries **no unique
index** on `send_id` — a duplicate must be RECORDABLE, not refused, or the counter
could never leave zero.

### D1 consequence (LEAD reconciliation, ledger #123)

Bus down + an authoritative mechanism → the mechanism reads **OFF for the run**
(`busAvailable: false`) **and** `missed` increments. Both halves, because either
alone is unobservable: counting without saying why, or saying why while forgetting
the sends.

### Gates

`src/main/bus-mirror.test.ts` runs the **real** `dispatchMessageRequestUnmirrored`
body, extracted from source and type-stripped, against a **real** SQLite file —
`workspaces.ts` cannot be imported under `node --test` (Electron platform seam).
The stripper is narrow and asserts what it removed; an audit confirmed all 12
`return`s, 4 `await`s, 10 `if`s and every collaborator survive stripping. A
source-binding test fails loudly if the wrapper shape changes, and has its own
must-fail arm (a body that merely *mentions* `mirrorDispatch` must not satisfy it).

```bash
node --test --experimental-strip-types src/main/bus-mirror.test.ts    # 24 pass
node --test --experimental-strip-types src/shared/bus-mirror.test.ts  #  9 pass
```

**The arms call the SHIPPED `mirrorDispatch`.** Review F2 found that every earlier
reference to it here was a STRING assertion over source text while `runDispatch`
re-implemented the wrapper by hand — so the shipped try/catch, the null-bus branch
and the ledger write never executed, and a mutant throwing on `mirrorDispatch`'s
FIRST LINE left the suite at 1389 pass while production would reject every
`orchestra bus message` (`workspaces.ts:2789` is a bare, unguarded call). That mutant
now reddens 10 arms.

Mutants seen RED: throw on `mirrorDispatch`'s first line (10 arms) · the F1
withdrawn guard removed (3) · `outcomeFor` moved back outside the `try` (1) · the
F4 transaction unwrapped (1) · a second `trim().slice()` reintroduced (1) · the
duplicate detector removed (3) · `outcomeFor` collapsed to one value (4, T116.3's
own stated disproof) · the v2 migration's table renamed (C11 + 9).

### Not covered here

The run LIFECYCLE — **#134 now creates the `runs` row at the wave anchor** (see
the #134 section below); the mirror still names a run from `$ORCHESTRA_RUN_ID`
(plumbed by #134 in the agent env) or a per-boot `host-…` id in the MAIN process,
and never INSERTs into `runs` itself. `lostWake` is exposed and tested but is
INCREMENTED by the staleness sweep #117 owns — this ticket ships the counter, not
the sweep. The pane rendering these numbers is #118.

---

# The CLI verbs (#115)

`src/cli/bus-verbs.ts` (the verb bodies) + the five `case` blocks in
`src/cli/index.ts:1252-1344`. Owner of `src/cli/*` for wave B; #116 adds only
`bus-status` there.

## Why these five bypass the socket

Every other verb in `src/cli/index.ts` is an HTTP POST over the app's Unix
socket, so "Orchestra is not running" is a legitimate refusal. These five are
not: decision #108 Q2 says a message must land while the app is **down or
restarting**, and the bus is the source of truth. So `send`/`check`/`ack`/
`ask`/`gate` open `$ORCHESTRA_HOME/bus.sqlite` themselves and write it
concurrently with the app's own connection. WAL plus the mandatory
`busy_timeout` that `bus.ts open()` (`:214`) sets on *every* connection is what
makes that safe — spike #109 measured 7–27 % silent loss without it.

| Verb | Entry | Body |
|---|---|---|
| `send --type <kind> [--to] [--thread]` | `index.ts:1252` | `verbSend` `bus-verbs.ts:160` |
| `check [--ack-previous] [--markdown] [--limit]` | `index.ts:1273` | `verbCheck` `bus-verbs.ts:253` |
| `ack <lot-id>` | `index.ts:1301` | `verbAck` `bus-verbs.ts:277` |
| `ask --to <handle> <q…>` | `index.ts:1314` | `verbAsk` `bus-verbs.ts:308` |
| `gate open … / gate resolve <id> …` | `index.ts:1330` | `verbGate` `bus-verbs.ts:334` |

All five take `--run` (`$ORCHESTRA_RUN_ID`, else `default`) and `--as`
(`$ORCHESTRA_WS_ID`, else `ORCHESTRA_WS_ID_IDENTITY`) — `resolveBusIdentity`
`bus-verbs.ts:68`, refused with a message naming both sources at
`busIdentityOrFail` `index.ts:733`.

## `check` NEVER acks — the invariant the ticket turns on

`verbCheck` (`bus-verbs.ts:253`) has exactly one call to `ack`, gated on
`--ack-previous`. Nothing acks on a reader's behalf: that is the ADR's rule and
it is what makes redelivery safe, because a consumer SIGKILLed between `check`
and `ack` gets the **byte-identical** lot back (same `deliveries.id`, same
`from_seq`/`to_seq`, so the same rows — since #774 the new arrivals ride along as
`new` in the same view, the replayed rows are unchanged).

The subtle branch is `--ack-previous` **with no outstanding lot**
(`bus-verbs.ts:262`): `check` has just taken a *fresh* lot, and acking it would
ack messages the caller has not seen. The caller asked to close the *previous*
lot and there was none, so the fresh one is handed over unacked.

`check`'s stdout is JSON by default (`CheckOutput`, `bus-verbs.ts:184`) because
the réveil (#117) orders an agent to run `orchestra bus check` and parse it;
`--markdown` opts into the human render (`renderLotMarkdown` `:229`).

## `ask` writes and exits

`verbAsk` (`:308`) appends one `question` row and prints its sequence. **No
blocking wait** — an agent's Bash tool caps at 600 s, so a waiting verb would
report a false timeout. The wait is host-driven: the answer is an ordinary bus
message and #117's wake starts a turn. The kind is pinned to `question` rather
than taken from a flag, so an ask cannot be parked under a kind no reader scans.

## Runtime: the ABI seam

`openBusForVerb` (`index.ts:661`) imports `src/main/bus.ts` **dynamically, inside
the try**. Two reasons, both measured:

- A top-level import would make every `orchestra workspace peers`/`message` pay for
  better-sqlite3 and, worse, die at *load* time on an ABI mismatch — turning a
  bus-only problem into a CLI that cannot run at all.
- `require()` is **not** an ABI gate. better-sqlite3 defers the native load to
  the first `new Database()`, so a require-only probe passes under the wrong ABI
  (spike #109's headline finding). `openBusForVerb` returns only after
  `openBus()` has really constructed and migrated.

`describeBusOpenFailure` (`bus-verbs.ts:101`) converts the native
`NODE_MODULE_VERSION` error into a sentence naming the runtime and the fix, and
**carries the original error** rather than swallowing it. Measured, system node
against the Electron-ABI binding:

```
bus: cannot open …/bus.sqlite — the better-sqlite3 native binding does not match
this runtime (node ABI 127, no electron).
  The bus verbs must run under the SAME runtime as the app: the packaged CLI is
  the Electron binary itself (Orchestra.AppImage cli …, ELECTRON_RUN_AS_NODE=1) …
```

RC 1, nothing on stdout, no stack frames. It is deliberately keyed on the error
TEXT, not on `process.versions.modules`: the mismatch is between the runtime and
whichever binding actually resolved, and only the thrown error knows which.

**Exit discipline.** Nothing in `bus-verbs.ts` calls `process.exit()` — under
Electron a bare exit after an await does not terminate in that tick (issue #59).
Refusals go through `index.ts`'s `fail()` (throws `CliFailure`), injected as a
callback (`busCtx` `index.ts:686`), which also makes every verb unit-testable
with no process at all.

`vite.cli.config.ts` sets `inlineDynamicImports: true`: the published `bin` is
`dist-electron/cli.js` and nothing else, and rollup would otherwise answer the
dynamic import with a second hashed chunk the bin entry does not name.

## `ORCHESTRA_BUS_BUSY_TIMEOUT_MS`

`busyTimeoutOverride` (`index.ts:728`) lets a caller pin the CLI's
`busy_timeout` via `$ORCHESTRA_BUS_BUSY_TIMEOUT_MS`. A non-numeric value is
refused rather than silently becoming the 5000 ms default (which would make a
control arm pass while measuring the ordinary configuration); that refusal is
what `bus-verbs.test.ts` still exercises. The T115.1 contention arms in
`scripts/verify-bus-cli-verbs.mjs` no longer read this env var — they drive the
**shipped `open()`+`send()`** (`src/main/bus.ts`) directly with `busyTimeoutMs`
as an argument, in 10 concurrent short-lived processes on the real disk, the
same shape as `scripts/verify-bus-contention.mjs`. This is because looping
`runCli()` back-to-back inside one process to force overlap is impossible: it
ends in `exitAfterFlush()` (`Promise<never>`) whose only post-drain resolution
is `process.exit`, so neutralising exit to keep the loop going makes
`await runCli` never settle — every writer hangs on its first send and the
must-FAIL control passes vacuously (both arms read 10/1000). The env override
remains for anyone who does want to pin the real binary's timeout.

---

# Pane + switches (#118) — the read-only projection and the frozen flags

Appended by #118 (ledger [#123](https://github.com/lcsmas/orchestra/issues/123)).
Wave A's sections above are untouched.

## What this adds

A **read-only** pane rendering the bus (runs → waves nested, messages in total
order, pending lots per reader, open asks/gates, liveness+phase, shadow
divergence counters), and **per-mechanism switches** — `wake`, `askGate`, `liveness`
(+ the bus-v2 / Pause / relay / cap ones) — read **at wave start** and **frozen onto the run
row**. (#441: the `delivery` switch is REMOVED — bus mail cannot be turned off; a run row
frozen with a `delivery` key keeps it in the JSON but every reader ignores it, so pre-update
`delivery=OFF` rows are ordinary runs with no data migration.)

| File | What it is |
|---|---|
| `src/shared/bus-switches.ts` | The mechanisms, the freeze, the wire-name mapping, and the startup-notice wording |
| `src/shared/bus-view.ts` | The `BusSnapshot` wire shape the pane renders |
| `src/main/bus-runs.ts` | Run rows + their frozen flags; `busSwitch()` |
| `src/main/bus-settings.ts` | The LIVE switches (store-backed) — deliberately a different module from the frozen read |
| `src/shared/run-position.ts` | #432/#434 — the ONE module deciding run membership + coordination: `coordinates` (owns a run) / `runIdOf` (own run, else the DIRECT parent's) / `parentRunOf` (+ `coordinatorOf`, `memberRunOf`, `coordinatorRoleOf`, `isCoordinatorKind`, `isPlainOwnAnchor`, `COORDINATOR_HOOK_GATE`); guarded by `scripts/check-run-position-single-reader.mjs` |
| `src/main/wave-run-id.ts` | thin delegates of run-position under their old names (`nearestOrchestratorId`, `nodeOrchestrates`, `parentOrchestratorId`, `parentRunTarget`) + `walkToRootId` (retained, not the run anchor) |
| `src/main/bus-pane.ts` | The read-only IPC and the snapshot assembly |
| `src/renderer/components/BusPane.tsx` | The pane, incl. the bus-unavailable state |
| `src/renderer/components/BusSwitchSettings.tsx` | Flipping the live switches (a WRITE, deliberately not a pane channel) |

## The freeze — the one thing to understand

`startRun()` (`src/main/bus-runs.ts:91`) snapshots the live switches **once** and
writes them to `run_flags`. Everything that asks "is mechanism X on for this
run?" goes through `runFlags()` (`:166`) or `busSwitch()` (`:184`), which read
**the row**. A human flipping a switch mid-wave changes the store and **nothing
else**: the running run's row is untouched, and the next `startRun` picks the new
value up. Two runs with contradictory flags coexist in one DB by design.

**Live defaults (#258, 2026-10-08):** a live switch the human never set reads
`LIVE_SWITCH_DEFAULTS` (`src/shared/bus-switches.ts`, via `normalizeLiveSwitches` in
`getLiveSwitches`, `src/main/bus-settings.ts`) — `pause`, `dockerRelay` and (since #324, 2026-10-12) `memoryCap` ON, the rest OFF.
`DEFAULT_BUS_SWITCHES` stays all-OFF: it is the safe fallback when the switches cannot be read at all (a reader that throws, no run row, bus down) — a `store.json` that fails to parse is loaded EMPTY by `store.ts` and reads the LIVE defaults instead (the human's explicit OFFs are lost with the file; pre-existing),
and run rows keep `normalizeSwitches` (a key missing on a row was frozen OFF).

Three details that are load-bearing, each of which was a bug in an earlier draft:

- **The freeze is ONE atomic decision, keyed on the `runs`-row existence**
  (`src/main/bus-runs.ts:94`, F1). `startRun` writes `run_flags` **only when its
  own `runs` INSERT created the row** (`info.changes === 1`). Two independent
  `INSERT OR IGNORE`s were NOT atomic: a `runs` row that existed without a
  `run_flags` row (a run made by a writer predating `run_flags` — #115's CLI
  lifecycle, an older build, a partial v2) would take the `runs` ignore but WRITE
  `run_flags` at the later call, freezing a running run at then-current live
  switches and flipping `busSwitch` ON mid-wave. Now an existing run with no flags
  reads all-OFF forever, never freezable-late.
- **`startRun` reads the row BACK** (`:146`) instead of returning what it meant
  to write. Otherwise a second call *looks* like a re-freeze to its caller while
  the row says otherwise, and the two drift silently.
- **An unknown run reads all-OFF, never live** (`:166`). A mechanism firing
  because its row was missing is indistinguishable in the field from the switch
  genuinely being on.

`freezeSwitches()` (`src/shared/bus-switches.ts:131`) also implements the LEAD's
D1 reconciliation: **bus down ⇒ every mechanism freezes OFF for that run**, and
that is recorded on the row, so the run stays self-describing about why it
behaved as unadopted.

### The contract with #117

```
busSwitch(db, runId, 'wake' | 'ask_gate' | 'liveness' | …) -> boolean   // 'delivery' is an unknown name since #441: always false
```

Note `ask_gate` (snake) on the **wire** vs `askGate` (camel) as the internal TS
key. The mapping lives in exactly one place — `mechanismFromWire` /
`mechanismToWire` (`src/shared/bus-switches.ts:174`) — because N copies is how a
wire contract and an enum drift apart. Unknown run **or** unknown mechanism
returns `false`, never a throw: false leaves the old channel authoritative.

## Read-only in v1 — enforced, not promised

`BUS_PANE_IPC_CHANNELS` (`src/main/bus-pane.ts:43`) is the enumeration, and
`registerBusPaneIpc()` (`:298`) **refuses to register** any entry marked
`writes: true`. So adding a v2 write handler requires editing the table, which
turns the test red at the same moment. The switch WRITE lives on its own
`bus:setSwitches` channel registered in `src/main/index.ts`, deliberately outside
that registrar — routing it through the pane would defeat the check.

## `getBus() === null` is normal (D1)

`busSnapshot()` (`src/main/bus-pane.ts:219`) **never throws**: a missing bus, or
a query that throws, both become `available: false` carrying the DB path and the
error. The pane renders that as a loud block (`BusUnavailable`,
`src/renderer/components/BusPane.tsx:282`).

Why `available` exists at all: a down bus and a quiet bus have *identical* empty
runs/messages/gates arrays. Without the flag the pane could not tell them apart —
and "an empty pane indistinguishable from no-messages-yet" is precisely what D1
forbids. The pane's IPC is also registered **before** the open attempt
(`src/main/index.ts`), so a failed open cannot leave `bus:snapshot` unhandled and
blank the pane.

Divergence counters come from #116 through `registerBusCounterSource()`
(`:209`) — a runtime seam rather than a static import, so #118 builds before
#116 lands. An **absent** source renders as an explicit "not publishing counters"
message, never as `0/0/0`: "#116 has not landed" and "zero divergence" are the
same empty array on the wire, and showing zeros for the first would be a
fabricated measurement.

## The startup notice

`writeBusSwitchState(worktreePath, runId)` (`src/main/workspaces.ts:4656`) writes
`.orchestra/bus-switches` on **every spawn**, and
`BUS_SWITCHES_INSTRUCTION_SCRIPT` (`:4032`) cats it on SessionStart.

**It sources from the RUN ROW, never the live switches** (`runFlags(db, runId)`,
F2). The notice's own text says "frozen at wave start — a mid-wave flip does NOT
change them", and the fleet skill BRANCHES on that claim. Reading
`getLiveSwitches()` here (the pre-F2 code) made the claim false: two agents
spawned into one run on either side of a human's flip received CONTRADICTORY
notices, each asserting the opposite — the "half a fleet reads wake=on, the other
half wake=off" split the freeze exists to prevent. `runId` is the workspace's
run ANCHOR = **since #434 the run it OWNS, else its DIRECT parent's** (the "nearest orchestrator" walk below is the pre-#434 rule, kept
for its history; a plain parent owns a vague from its first spawn — see workspaces.md "#434"). It was (LEAD ruling D1, ledger #135 — this
OVERTURNED the earlier tree-root model of #118 N2): `resolveWaveRunId(ws)` calls
`runIdOf(ws, store.getWorkspace)` (`src/shared/run-position.ts`, #432; the old `nearestOrchestratorId` delegates to it), which returns `ws` if it
`coordinates` else the first coordinating ancestor (an OPS is a promoted
worktree carrying the flag — NOT `kind==='orchestrator'` alone), else `ws` (a
plain standalone spawn is its own run). The pure walk lives in
`src/main/wave-run-id.ts` (store-free, unit-tested: member→OPS not LEAD, a
capability-flag promoted worktree is the anchor, standalone→self, broken link,
cycle). `walkToRootId` is retained there for any tree-root caller but is NOT the
run anchor. `parentOrchestratorId` gives the nested `parent_run_id`. **#134 now
CREATES the run row here-adjacent** (see the #134 section).

**#433 — a row-less workspace prints no notice; the "anchors no run (standalone)" line is gone** (it was #182's). Every
top-level workspace now has a run row from birth, so the only workspace without one is a plain CHILD (its run is its parent's, #434).
`writeBusSwitchState(worktreePath, runId)` calls the pure `busSwitchNoticeDecision({runExists, frozen})`
(`src/shared/bus-switches.ts`): a run that exists → the frozen notice; no row → `null` → the notice file is removed (an
old standalone line is wiped at the next write). All three call sites (creation, reparent, adopt) start the row BEFORE the
notice write, so a transient row-less notice cannot happen (pinned by `reparent-run-binding.test.ts`). A **down bus** (D1) still falls back
to the coexistence-safe all-OFF frozen notice. `countSwitchesOn` is kept (unit-pinned) but no longer used by the notice.

The state lives in a **file, not a script constant**, for a specific reason:
`installOrchestraHooks` short-circuits on a **hash of the script bodies**, so a
value baked into a body would be written once at provision time and never
corrected.

**#142 — a re-parent re-derives the run and REWRITES this notice.** The run anchor
is derived at creation, but `attach`/`detach`/`adopt`/`demote` move the tree. On
any such op, `reconcileRunAfterReparent` (`workspaces.ts`) re-derives the anchor
and calls `writeBusSwitchState(worktreePath, newRunId)` for the new run, then
restarts the session conversation-preserving (#111) so its `$ORCHESTRA_RUN_ID` env
is re-read — or, with `--no-restart`, marks the workspace 'stale run' (the
`busRunStale` store flag; #460: no marker file any more). See `docs/codebase-map/workspaces.md`
§"Re-parenting re-derives the bus run (#142)". The pane lists stale workspaces via
`BusSnapshot.staleRunWorkspaces` (`registerStaleRunSource` seam).

Every mechanism prints in **both** states (`busSwitchNoticeLines`,
`src/shared/bus-switches.ts:204`), and in the **WIRE name** (`ask_gate` via
`mechanismToWire`, not the internal `askGate` — F4): `wake=ON — the bus is
AUTHORITATIVE…` or `wake=OFF — this mechanism is not active in this run; the bus
only COUNTS this mechanism…` (no `delivery` line and no "OLD channel" wording since #441). OFF is never encoded as silence, because an agent
cannot distinguish an OFF switch from a build without switches from a truncated
notice. A missing state file makes the script a **silent no-op** rather than a
false "all off".

`scripts/verify-bus-startup-notice.mjs` (wired as `pnpm run test:bus-notice`)
opens a real bus, seeds run rows, and asserts two notices in ONE run are
BYTE-IDENTICAL across a flip while a NEW run picks the flip up — the INVERTED
freeze gate (the pre-F2 rig asserted they DIFFER, which certified the defect).

### Who consumes the notice: the fleet protocol skill (#121)

The one reader of these notice lines is the **`verified-fanout` fleet-protocol
skill** (`~/.claude/skills/verified-fanout/SKILL.md`, canonical, git-tracked in
the user's dotfiles repo — NOT restated here; that file is the source of truth
for how a fleet coordinates). Since #470 a bundled v2 of the same name is also
written per worktree, but a personal copy SHADOWS it (measured, build-release.md). The skill has one section per mechanism, each
CONDITIONED on the switch state this notice announces, so a spawned agent obeys
**exactly one channel** per mechanism:

| Wire name (`busSwitchNoticeLines`) | `=OFF` → old channel authoritative | `=ON` → bus authoritative |
|---|---|---|
| ~~`delivery`~~ (#441: removed) | — | `send` / `check` / `ack` are the ONLY channel between agents; `orchestra bus message` is refused for every target (prints the equivalent `orchestra bus send`), only `--emergency` survives |
| `wake` | self-wakeup rule (`ScheduleWakeup`) + lead ~15-min cron | host wake (Réveil); self-wakeup retired |
| `ask_gate` | ledger §Open-questions + one-line ping | `ask` / decision gates (`gate open`/`resolve`) |
| `liveness` | lead 15-min heartbeat cron | host-derived escalation |

The lead's ~15-min cron serves BOTH `wake=OFF` (waking a sleeping fleet) and
`liveness=OFF` (staleness detection), so it is retired only when **both** `wake`
and `liveness` are ON; with exactly one ON it stays, narrowed to the OFF one.

The switch is READ, never guessed: the skill greps the notice for the literal
`- bus switch <wire>=ON …` / `=OFF …` strings this file emits. The wire names
(`ask_gate`, not the internal `askGate`) are the contract — see `F4` above and
`mechanismToWire` in `src/shared/bus-switches.ts`. Channel-INDEPENDENT rules
(delete gate, verify-landed, adversarial review, the close-out sweep, prose
rules) are unaffected by any switch and live unconditionally in the skill.

The `=ON` CLI surfaces shipped with #119/#120 and the skill names them: `send`
(`--type`/`--to`/`--thread`) / `check` / `ack` for delivery; `ask --to`, the
threaded `send --thread <ask-id>` answer, and `gate open --to` / `gate resolve
--resolution` / `gate list` for ask_gate; app-derived `escalation`/`status` rows
(no agent-side verb) for liveness. Every anchor resolves against the BUILT CLI
(`node dist-electron/cli.js --help`), not the stale installed binary. The v1
default notice still prints `=OFF` for every switch, so an agent routes to the
old channel until a run's switch is flipped — the safe coexistence default.

## Schema

`MIGRATIONS[2]` in `src/main/bus.ts:193` creates `run_flags` (a sidecar, because
SQLite has no `ADD COLUMN IF NOT EXISTS` and a re-run would throw
`duplicate column name`). **Wave B renumbering rule** (ledger #123 Q-B1): four
tickets each need DDL and `migrate()` applies **by version index**, so two
tickets claiming the same number means the later one's SQL is skipped forever on
a DB already stamped with it. Take the next free number and renumber at rebase.

## Wake-as-turn (#117)

**The host detects new bus rows and ORDERS the reader to check. It never checks
for an agent, and never acks on one's behalf.** Frozen on #108 comments 4-5.

| File | What it is |
|---|---|
| `src/shared/bus-wake.ts` | The wake DECISION — pure, no bus, no session, no Electron |
| `src/main/bus-wake.ts` | The effectful half: reads durable state, fires the turn |
| `src/shared/bus-wake.test.ts` | 11 policy tests; each names the clause it kills |
| `src/main/bus-wake.test.ts` | 10 tests of the pending predicate over a real SQLite bus |
| `src/main/bus-wake-restart.test.ts` | 6 tests: the #159 restart→orphan re-arm (mutation-proven RED pre-fix) + the wakeable-state transition log (once per transition, not per sweep). Runs on `$HOME` (btrfs), not tmpfs. |
| `src/main/bus-wake-restart-generation.test.ts` | 5 tests (#200): a COORDINATOR restart re-arms the stale in-memory FIRE-ledger latch keyed on the reader's own-run `coordinator_generation` advancing — lot arm + report-correct-seq arm + fire-once dedup + a generation-never-advances negative control + the gate-axis clause. Each clause mutation-proven RED (lot/gate clause removed, comparison→false, population→undefined, recording→undefined). Runs on `$HOME` (btrfs). |
| `src/main/bus-wake-sweep.test.ts` | 15 tests driving the sweep end to end (T117.1–T117.5, D1, Q1 two-run + restart) |
| `src/main/bus-wake-withdrawal.test.ts` | 5 tests: #172 withdrawn wake-turn rolls back the ledger mark → next sweep re-fires (mutation-proven RED pre-fix on arms 1 & 3), incl. the #162 coalesced multi-run arm + the started-path/non-order negative controls. Runs on `$HOME` (btrfs). |
| `src/main/bus-orphaned-asks.test.ts` | 6 tests: #187 `expireOrphanedAsks`/`expireAllOrphanedAsks` close a deleted asker's open asks/gates so the wake/liveness predicates read them done. Runs on `$HOME` (btrfs). |

## Why the host watches instead of the agent polling

A turn that runs a blocking `orchestra bus check` burns against the **600s Bash cap**
and reads as a hang. So the waiting lives where waiting is free — the main
process — and what reaches the agent is an ORDER, never the message body. The
order NAMES the run(s) to check (#134 D2): `buildWakeOrder` emits a header + one
`orchestra bus check --run <r>` line per run with pending mail for the reader
(`src/shared/bus-wake.ts`). The reader runs exactly those checks itself and acks
each with its own `orchestra bus ack`.

**#162 — coalesce UNSTARTED queued wake orders at DELIVERY time.** During a long
turn an ack mid-turn re-arms the ack-based re-wake (T117.2) while new mail fires a
fresh, individually-justified wake order — so identical orders pile up behind the
running turn (canary-5 '2 queued'). The fix lives in the queue enqueue path
(`sdkSend`, `src/main/agent-sdk.ts`): a fresh wake order MERGES into an unstarted
wake-order turn already queued (union of named runs) instead of appending a second
turn. Every entry in `session.queue` is unstarted by construction (the running
turn was `shift()`ed off in `promptStream`), so a STARTED turn is never touched.
The decision is the pure `coalesceWakeOrderInto(incomingText, queuedTexts)`
(`src/shared/bus-wake.ts`) — keyed on `isWakeOrder` for both sides, so ordinary
prompts and #112's duplicate-prompt guard are unaffected. This governs QUEUEING;
the engine-side ledger dedup in the sweep (which governs FIRING) is unchanged.

## `fs.watch` is NOT the mechanism — only an accelerator

The sweep (`sweepBusWake`, `src/main/bus-wake.ts:470`) is **level-triggered over
durable state**: it reads what is pending *now* and acts on that, with no memory
of which inserts it saw. Three things drive it, and they are not equals:

| Driver | `src/main/bus-wake.ts` | Role |
|---|---|---|
| Startup sweep | `startBusWake()` → `sweepBusWake()` | Fires wakes for inserts that landed while the app was closed |
| 60s interval (`SWEEP_MS`) | `SWEEP_MS` const + `setInterval` in `startBusWake()` | The guarantee — every wake is produced by this alone |
| `fs.watch` accelerator | `armBusWalWatcher()` | Latency only (spike #109 arm 4: p50 0.23ms) |

**#287 — Admission holds a due réveil of a SLEEPING FLEET member under low memory** (`sweepBusWake`, `src/main/bus-wake.ts`, right after `decideWake`'s skip handling and BEFORE the
ledger mark): the reader stays pending on the bus, the ledger and `counters` are untouched, the skip reason `held-for-memory` is logged once per transition (info), and the Admission
queue re-runs the sweep (`sweepBusWakeNow()`, guaranteed to run) when the member's turn comes; the reader is re-read via `setWakeRosterEntry` (per-reader roster seam) at decision time, and a keeper-resident reader (`setWakeKeeperResident`) is never held. See `docs/codebase-map/workspaces.md` § Admission → Wakes.

**#149 — watch the DIRECTORY, filter by the `-wal` basename** (`armBusWalWatcher()`,
`src/main/bus-wake.ts`). The accelerator targets `bus.sqlite-wal` (not
`bus.sqlite`: in WAL mode the main file is barely touched and a watch on it misses
nearly every insert), but it arms `fs.watch` on the **parent directory** and
filters events to the `bus.sqlite-wal` filename — NOT `fs.watch` on the `-wal`
file itself. An inode-pinned watch dies **silently** when SQLite recycles the WAL:
measured on btrfs (ledger #151 STEP 1, `scripts/diag-149-wal-watch.mjs`), the
`-wal` is unlinked on the last WAL-mode connection's close and recreated at a NEW
inode on the next write (32138494 → 32138511), after which an inode watch delivers
0/10 cross-process inserts while a directory watch delivers 10/10 — and the
`FSWatcher` never emits `'error'`, so a fallback-on-throw could never fire.
`wal_checkpoint(TRUNCATE)` alone does NOT recycle the inode (it truncates in
place); the trigger is any lifecycle that DELETES `-wal`. The **proven**
silent-detach path is boot-time: after a clean quit `closeBus` checkpoints `-wal`
away, so an inode `fs.watch` armed at the next boot can `ENOENT` (or bind a
stale/soon-recycled inode) and the whole session then rides the 60s sweep. Whether
the canary-3 58.84s live-session worst case was ALSO a recycle is **UNCONFIRMED** —
review-149 measured the inode stable across 2nd-connection churn (×50), 2000
inserts and every checkpoint mode while ONE persistent connection is held open, as
the app does mid-session; the app only closes the bus at quit. So the fix is
strictly safer and closes a real boot-time case, but the exact live-session
trigger is not pinned to the recycle. A directory watch is immune to all of these
because the parent directory's inode is stable. Debounced 150ms
(`WATCH_DEBOUNCE_MS`) because a `check` writes a delivery row, which itself touches
the WAL — an undebounced watcher re-enters the sweep it caused. A `null` filename
(platform-dependent) is treated as a match: a spurious idempotent sweep is cheaper
than a missed wake. Gates: `bus-wake-watcher.test.ts` (drives `armBusWalWatcher()`
end-to-end on btrfs — the recycle arm reddens if reverted to an inode watch;
`__setWatcherEnabledForTests(false)` is the must-FAIL control) + the packaged-app
latency rig (`scripts/verify-149-wake-latency.mjs`, measuring send→watcher-trigger
latency p95=274ms; the DELIVERED wake is ≈ +150ms debounce + deliver, still ≪2s).

**#330 — the watch is resilient.** `armBusWalWatcher()` now arms through the shared
`createWatcher({ name: 'bus-wake', … })` (`docs/codebase-map/watchers.md`): an `EMFILE` at
boot or a later death no longer leaves the engine on the 60 s sweep for the app's whole
life — it retries with backoff and runs ONE `sweepBusWake()` on recovery; `bus-status`
lists it under `watchers:` while degraded.

**An edge-triggered design (watch fires → wake) reads identically in every happy
path and loses every wake that lands while the app is closed.** The failure is
invisible precisely because the mechanism that would report it is the one that
is off. `bus-wake-sweep.test.ts`'s T117.3 arm is the discriminator: it inserts
with nothing armed, then requires the first sweep to fire.

## The pending predicate — `readPendingReaders` (`src/main/bus-wake.ts:221`)

Pending = **an unread lot OR an open QUESTION message addressed to the reader**.

A NULL-recipient BROADCAST pends for every reader in its own run **except its own
sender** (`ownRunRecipientSql`'s `AND sender != ?`, #168) — a sender's own
broadcast never wakes it, killing the "status after each wake" self-loop. A
DIRECTED self-note (`recipient = reader`) is unchanged (still pends). See §2 of
the #144 shared-predicate section below.

The lot half asks *"is there anything past the reader's durable cursor"*, **not**
*"is there an outstanding `deliveries` row"*. Those differ in the case that
matters: a reader that has never checked has **no delivery row at all**, so an
outstanding-row predicate reports the reader that most needs waking as quiet.

The cursor read is `cursors.acked_seq`, which **only `ack()` advances**. So
`check()` alone does not clear pending — a reader SIGKILLed between check and
ack is woken again. Keying on `deliveries.to_seq` instead would rebuild the lying
"Delivered" the bus exists to kill, one layer up.

**Open GATES do NOT wake — deferred to #119 (LEAD §Decisions D2, ledger #123
Q-B3).** The order a wake carries is `orchestra bus check`, which reads `messages`
only; a `decision_gates` row has no recipient column and there is no `gate list`
verb, so a gate can never be surfaced by the order. An earlier predicate woke on
open gates: the reader was ordered to look where the gate is invisible, acked
nothing, looped, and the shadow `counted` signal over-counted a divergence the
promotion bar reads. Gate-driven wakes move to **#119** (gates get a recipient +
a surfacing verb there). A `kind='question'` MESSAGE is different and STAYS: it
has a recipient and `check` returns it, so the order can surface it. The
must-FAIL arms (`bus-wake.test.ts` predicate + `bus-wake-sweep.test.ts` sweep)
assert an open gate → **0 pending, 0 wakes, 0 counted**, with a question message
as the same-command positive control.

## Dedup: TWO AXES, each re-armed by its own signal (#150 F1 + D-H1)

`decideWake` (`src/shared/bus-wake.ts:307`) tracks the LOT and GATE high-waters
**separately** on the ledger entry (`WakeLedgerEntry.wokeLotSeq` / `.wokeGateSeq`),
because they re-arm on different signals and their numbers are not comparable — a
`messages.sequence` and a gate id share no numbering. A reader is suppressed
(`skip 'already-woken'`) only when NEITHER axis is active; either axis being active
issues ONE coalesced order. Each axis records its own mark, and the inactive axis's
mark is **carried forward** so a lot re-arm never resets the gate mark (or gates
would spuriously re-fire).

- **LOT axis** — `lotAxisReArmed` (`:253`): re-arms when the reader's cursor **in
  the woken run** reaches `wokeLotSeq` (it obeyed the order). PER-RUN: `wokeLotSeq`
  is a global seq recorded against `wokeRunId`, cursors are per-run, so it is only
  comparable to the cursor of that same run. `readPendingReaders` supplies
  `cursorByRun` for every RELATED run (`src/main/bus-wake.ts:316`) because the woken
  run may no longer be newest-pending this sweep. Ask readers
  (`reWakeUntilAnswered`) are excluded — they keep their effectful `cursorAtWake`
  re-arm (`src/main/bus-wake.ts:549`). **#159 ORPHAN re-arm:** when `wokeRunId` is
  no longer in the reader's related set (a TOPOLOGY change — a related mail-run
  reparented/deleted, or a reparent around a restart; NOT a bare `orchestra agent restart`,
  which re-resolves `resolveWaveRunId` to the same run), `cursorByRun` has NO key for
  it, so `lotAxisReArmed` RE-ARMS (returns true) instead of reading the absent cursor
  as 0 — a stale high-water pointing at a run the reader left is not "not yet acked".
- **GATE axis** — `gateAxisReArmed` (`:281`): re-arms when the max OPEN gate id
  (`gateThroughSeq`) EXCEEDS `wokeGateSeq` — a genuinely new gate opened. NEVER the
  message cursor. A plain `>` is safe here (unlike lots) because `gateThroughSeq` is
  the max of currently-open gates, so it rises only on a new gate and a resolved
  gate drops out — no rising-before-ack shape.

**Recorded disproof (three, do not re-derive):** (1) a raw high-water
(`wokeThroughSeq >= pendingThroughSeq`, or a bare `>`) on the LOT axis: three
inserts mid-turn arrive at rising seqs (5,6,7) with the cursor UNMOVED, each passes
→ **three** wakes (T117.2). The lot re-arm keys on the CURSOR, not pending rising.
(2) The pre-#150 pure `if (previous) skip`: a reader that acked through N but held
OLDER unacked mail kept a non-empty pending set, so `pruneWakeLedger` never dropped
the entry and mail N+1 never woke it (live repro 3 msgs / 14 min, #147 C5).
(3) A SINGLE-RUN cursor compare (review-150 F1): `cursorSeq` is the cursor in the
CURRENT sweep's newest-mail run, but the recorded seq belongs to a possibly-
DIFFERENT run — acking woken run A while new mail is newest in run B reads B's
cursor (0) against A's seq and skips forever. Closed by `wokeRunId` + `cursorByRun`.
And the GATE version of the SAME class (D-H1): folding the gate into the lot's
cursor re-arm (or excluding gates entirely) starves a new gate that opens while an
earlier one is read-not-resolved — the gate axis fixes it, and its OFF-state count
is now taken (the pre-fix `skip` preceded the count branch → undercounted re-armed
gates; the rider fix makes a re-armed gate under `askGate=OFF` COUNT). Every re-arm
arm (pure + real-bus `bus-wake-sweep.test.ts`) reddens on the single-axis presence
dedup.

(4) The #159 ORPHAN starvation: when a TOPOLOGY change (a related mail-run
reparented/deleted, or a reparent around a restart) drops the ledger's `wokeRunId`
out of `getRelatedRunIds`, `cursorByRun` has no key for it; pre-fix `lotAxisReArmed`
read the absent key as cursor 0 → `0 >= wokeLotSeq` false → `already-woken` (the ONE
silent skip) every sweep, ~19 min (F-C5-3) / ~8 min (F-C6), until an OLD-CHANNEL turn
advanced a cursor in a live run.
Closed by the orphan re-arm above; regression in `bus-wake-restart.test.ts`.

**#200 COORDINATOR-RESTART re-arm — a THIRD lot/gate re-arm, keyed on the run's
`coordinator_generation`.** The FIRE `ledger` is process-global **in-memory**
(`src/main/bus-wake.ts`), so an `orchestra agent restart` of a coordinator (a SESSION
restart, not an app restart) leaves the SUPERSEDED coordinator's entry in place —
its `(wokeRunId, wokeLotSeq, lastWakeAt)`. The fresh coordinator's turn was reset,
so its cursor never reached the pre-restart high-water: the lot axis does not
re-arm (cursor), the woken run is still related (not #159-orphaned), and the #183
bound has not elapsed → it latches `already-woken` on the very mail the restart
should deliver, until the 5-min bound. Live (#200): the wake log also reported a
STALE cross-run `wokeLotSeq` (`woke 0d4e3866 through seq 15`, a 2-week-old
unrelated run) — the pre-#159 shipped build; on current master the orphan re-arm
already reports the current seq, but the LATCH survived. The durable marker of a
coordinator restart is `runs.coordinator_generation` — #128/#166 bump the run
whose anchor IS the restarting workspace (an OPS is its own anchor; verified live:
OPS run `0d4e3866` read generation 1 post-restart, the mail's mission run
`0524718f` still 0). So `coordinatorRestarted(pending, prev)`
(`src/shared/bus-wake.ts`): the reader's ANCHOR-run generation
(`ReaderPendingState.readerRunGeneration`, read for the roster `runId` =
`resolveWaveRunId(ws)` = nearest orchestrator, NOT the mail run) strictly exceeding
the entry's recorded `WakeLedgerEntry.wokeGeneration` re-arms BOTH axes (OR'd into
`lotActive`/`gateActive`). Fires exactly once: the fire records the current
generation, so `current > recorded` is false next sweep and the ordinary
cursor/gate dedup resumes. Both `undefined` (unknown generation / down bus / legacy
entry) → NO re-arm (coexistence-safe: dedup as before). **Blast radius (F1):** the
re-arm hits every reader whose ANCHOR-run generation advanced — the restarting
coordinator AND its direct members, since a member's roster `runId` IS its OPS run.
Benign — once per such reader per restart (recorded generation catches up next
sweep, idempotent, no storm), and re-delivering a stuck member's mail across an OPS
handover is desirable. A run with no coordinator replacement never bumps → no
re-arm. Regression: `bus-wake-restart-generation.test.ts`.

**Observability (#159):** the sweep now logs ONCE per reader wakeable-state
TRANSITION (a `skipState` map, `src/main/bus-wake.ts`) — entering a skip while
pending (`already-woken`/`not-wakeable`) WARNs once, recovery INFOs once — so a
silent-skip window is never again diagnosable only by elimination.

`pruneWakeLedger` (`src/shared/bus-wake.ts:383`) still drops the entry when the
pending set EMPTIES (the whole-set re-arm); the per-axis re-arms above cover the
case where OTHER pending keeps the set non-empty. Known bound: with `wake=ON` and
`askGate=OFF` a single coalesced `fire` action does not separately COUNT a
simultaneously-counted gate axis; this wave runs both switches together so the case
is not reachable (the promotion plan flips both at once).

## Two dedup ledgers: a COUNT must not arm the FIRE dedup (#153)

The sweep keeps **two** ledgers, not one (`src/main/bus-wake.ts`): `ledger` (the
FIRE dedup — only a delivered `fire` writes it, mark-before-await #112) and
`countLedger` (the COUNT dedup — only a switch-OFF `count` writes it). `decideWake`
takes BOTH prior entries (`previousFire`, `previousCount`) and each axis dedups
against the ledger it would WRITE this sweep: the FIRE ledger when its switch is ON,
the COUNT ledger when OFF (`lotPrev`/`gatePrev`, selected per axis because the two
switches flip independently).

**Why (canary-4 F-C4-1, ledger #152).** Pre-fix `ledger.set(...)` ran BEFORE the
`action.kind === 'count'` branch, so a counted (never-delivered) would-have-woken
recorded `wokeLotSeq` exactly like a real fire. But `lotAxisReArmed` re-arms only
when the reader's cursor reaches `wokeLotSeq`, and a **counted reader was never
woken → never acked → its cursor never reaches the mark**. So after a mid-process
OFF→ON flip every ON-sweep skipped it `already-woken` — the C5 eternal-sleep shape
(#150) reintroduced by the SHADOW path. With separate ledgers a counted reader has
an EMPTY fire ledger, so the first ON-sweep after new mail fires the full pending;
counts still dedup against counts, so the shadow counter measures WAKES, not 60
sweep-ticks a minute. Not a steady-state defect (an always-ON boot fires, an
always-OFF boot only counts) — every canary/tick cycle crosses the transition.

Gates (`bus-wake-sweep.test.ts`): `#153 acceptance 1` (counted under OFF, flip ON +
NEW mail → FIRES the full pending — the live repro; reddens under the pre-fix mutant
that writes the count into the fire ledger), `acceptance 2` (steady-state ON dedup
intact), `acceptance 3` (counting still counts once across N sweeps and delivers
nothing — counts dedup vs counts).

The FIRE ledger entry is written **before** the `await` on delivery (`src/main/bus-wake.ts:597`) — a
second sweep entering during that yield would otherwise see no entry and fire a
duplicate (the #112 shape). A delivery the seam *refuses* (`sdkStartAndDeliver`
returns `false`, never throws) **withdraws** the entry so the next sweep retries;
treating a refusal as success would suppress every future wake for that lot.

## Withdrawn wake-turn rolls back the ledger mark (#172)

The `false`-return withdrawal above covers only a **synchronous** refusal —
`deliverWake` resolving false in the same await. But `deliverWake`/`sdkWake`
resolve **true** the instant the wake order is QUEUED, not when the turn STARTS
(#57: 'live' means the turn started). A wake order that queues fine and is then
thrown away **unstarted** — a delivery-timeout withdrawal, a tray cancel, an
Escape, or a session-end queue-wipe (all in `agent-sdk.ts`) — leaves the ledger
marked for a wake that never ran. The reader then STARVES on `already-woken`
(cursor never advances because it never ran the `check`), zero served turns while
mail piles up. This is the wave-7 live repro (ledger #170/#172): `woke through
1107` marked the ledger, the #90-wedged turn never ran, 12 messages piled ~15 min
under the #159 transition warn until an `orchestra agent restart` cleared the wedge.

Fix, two functions in `src/main/bus-wake.ts`: `rollbackWakeForWithdrawnOrder(reader)`
deletes the reader's FIRE-ledger entry (same effect as the sync `failed` path) and
increments `counters.withdrawn` (never silent); the **gate**
`rollbackWakeForWithdrawnTurn(reader, text)` wraps it in `isWakeOrder(text)` so a
rollback fires ONLY when the withdrawn turn's text is a bus wake order. The gate
lives in `bus-wake.ts` (not as a private agent-sdk helper) so the changed RULE is
importable and the acceptance test drives the exact function agent-sdk calls — the
#132/#134 seam lesson (REVIEW-172 F1: the first cut's private helper left the wire
uncovered — reverting agent-sdk entirely still passed the suite). `agent-sdk.ts`
calls `rollbackWakeForWithdrawnTurn` at **every** unstarted-turn withdrawal seam:
`dequeueUnstartedTurn` (delivery timeout), `sdkQueueRemove` (tray cancel), and
`settleQueuedAsDropped` (session-end via
`consume`'s finally + `sdkStop`/`sdkClear`). Bounded by the WITHDRAWAL event, not
the 60s sweep. The rollback is keyed by **reader** (one `WakeLedgerEntry` per wsId),
so a **coalesced** wake order (#162: one turn, one reader, the UNION of several
runs) is re-armed for ALL its runs by the single delete — no per-run bookkeeping
(arm 3). Only the FIRE ledger is touched: a COUNTED would-have-woken was never
delivered a turn, so nothing of its can be withdrawn (touching the count ledger
would resurrect the #153 C5 starvation). A started turn is `shift()`ed off
`session.queue` before it runs, so it is never present at a withdrawal seam — the
normal path is never rolled back (#112 intact).

Gates (`bus-wake-withdrawal.test.ts`, 5 arms, mutation-proven — neutering
`rollbackWakeForWithdrawnOrder` reddens arms 1 & 3; dropping the `isWakeOrder`
gate reddens arm 2b; arm 2 stays green): `arm 1` (fire → drive the real
`rollbackWakeForWithdrawnTurn` with the fired text → next sweep re-fires; the
mutant twin with no rollback stays `already-woken` across ≥3 sweeps — the live
starvation), `arm 2` (a started/acked wake marks exactly once, no double-wake),
`arm 2b` (the gate: a NON-wake-order-text withdrawal does not roll back), `arm 3`
(a withdrawn coalesced multi-run wake re-arms every run it named).

**Accepted coverage gap (rides the PR NOT-VERIFIED):** whether agent-sdk *invokes*
the gate at each of the three sites is not reachable from any importable seam
(`./platform` dir-import blocks importing agent-sdk under the strip-types runner) —
that call-site presence stays a reviewer/manual check; the gate rule and ledger
effect are executably covered.

## Two injected seams, and why they are not just for tests

`setWakeRoster` (`:202`) and `setWakeDeliver` (`:225`), wired at
`src/main/index.ts:412` / `:432`.

Mechanically: `store.ts` and `sdk-delivery.ts` both reach imports through
extensionless paths that node's `--experimental-strip-types` runner cannot
resolve, so importing them here would make the whole module — and the pending
predicate with it — untestable under `pnpm run test`.

But the delivery seam is also **where the gate counts turns**. Counting the dedup
ledger or the pending predicate instead would count bookkeeping this module's own
code writes, so a dedup bug would move them together and every arm would stay
green (the #112 lesson: count the observable the bug does not also touch).

## The switch — COUNTED, not FIRED, and frozen PER RUN

**"The run" is a bus `run_id`, not the app process.** This distinction is the
entire content of ledger #123 Q1, and getting it wrong is invisible to every
gate in this ticket.

An earlier version cached one boolean in `startBusWake()` and reused it for every
sweep. That is correct for a single run and *cannot* be right for two: run A
frozen OFF and run B frozen ON are the normal steady state of a fleet mid-wave,
and one process-wide boolean must answer the same for both. The defect is not in
any clause a mutant could delete — it is in **which event the value binds to** —
so all 17 mutants and all of C1–C10 passed on it, and the switch-off gate arm
(`wakes == 0 && counted == 1`, within one run) was correct and blind.

So the switch is read **per sweep, keyed on the run the reader belongs to**
(`src/main/bus-wake.ts:278`), via `setWakeSwitchReader` (`:88`,
`(runId: string) => boolean`). It defaults to `() => false` (every run OFF) and
is **wired in production by #134** (`src/main/index.ts`, beside `startBusWake()`)
to `(runId) => { const db = getBus(); return db ? busSwitch(db, runId, 'wake') : false; }`
— reading the flag frozen on the run row, tolerating a null bus (D1).
`setAskGateSwitchReader` is wired the same way to `busSwitch(db, runId, 'ask_gate')`.
Before #134 these stayed the `() => false` default (never wired), so **even a run
frozen wake=ON was counted, never fired** — the defect #134 closes.
`WakeableReader.runId` (`:196`) is what carries the key; #134 sets it to
`resolveWaveRunId(ws)` (was hardcoded `'default'`).

The **freeze** is then the storage's job — the run row's flags are written **once,
at the anchor, by `startRun` (#134 — see below)** and never mutated — which is
where it belongs: freezing is a property of the run's data, not of how long this
process has been up. An app restart mid-run re-reads the same row and behaves
identically.

A switch accessor that **throws** is treated as OFF and counted, and does not
take the sweep down for other readers (`:279`): the two wrong answers are
opposite and unequal — defaulting ON fires real wakes on a flag nobody could
read.

The pending predicate is run-scoped for the same reason (`:136`). Unscoped, a
reader is reported pending for another run's traffic and ordered to
`orchestra bus check`, which — scoped to *its* run by the CLI — returns an empty lot;
nothing is acked, pending never clears, and the reader is woken on every sweep
forever.

The discriminating tests are `Q1 two runs in ONE process`, `Q1 an app RESTART …`
and `a reader is NOT woken for mail in a run it does not belong to`
(`src/main/bus-wake-sweep.test.ts`).

With the switch off `decideWake` returns `count`, **not** `skip`, and
`counters.counted` increments (`busWakeCounters`, `:109`). The distinction is the
whole point: a mechanism whose off-state is indistinguishable from the feature
being absent cannot be observed in shadow, and the switch-off gate arm would be
vacuous.

## D1 — the bus never blocks boot

`readBusDb()` returning `null` makes the sweep log nothing and return (`:254`).
Nothing is lost, because nothing was stored in an event: a bus that comes back is
reconciled by the next sweep. `startBusWake()` is deliberately **not** gated on
`initBus()` having succeeded, and `stopBusWake()` runs **before** `closeBus()`
(`src/main/index.ts:693`) so no timer can fire against a closed handle.

## The E2E — counting turns a reader's transcript would RENDER

`scripts/e2e-bus-wake.mjs` (runner: `scripts/verify-bus-wake-e2e.sh`,
`pnpm run test:bus-wake-e2e`) drives the real sweep against a real SQLite bus and
a **real structured session** through the production `sdkStartAndDeliver` path,
with a stub CLI standing in for the Claude binary. The observable is the
`user-message` AgentEvent — the transcript bubble the reader's human sees.

It is deliberately not the ledger, the predicate, or the delivery seam's return
value: all three are bookkeeping #117's own code writes, so a dedup bug moves
them together and every arm stays green. #112 burned two observables exactly this
way, both failing in the passing direction.

**Which arms discriminate** (stated, because a matrix where every arm counts as a
gate hides which ones are decoration):

| Arm | Kills |
|---|---|
| `coalesce` | the dedup guard — 3 turns instead of 1 |
| `switch_off` | the switch check — fires with the switch off |
| `fires` | a body leak — `bodyLeaks: 1` |
| `check_no_ack` | a host-side ack — 1 turn instead of 2 |
| `real_verb` | a host/CLI run-or-handle mismatch — the ONLY arm proving the order is a command that WORKS |
| `control_second` | nothing; it proves the rig CAN see turn #2, without which every "exactly 1" above would pass on a rig that renders nothing after the first |
| `ack_clears` | nothing on its own — the dedup ledger already suppresses a second wake, so it passes on a build that ignores the ack entirely |

`real_verb` obeys the order through **#115's real `verbCheck`/`verbAck`** — the
same functions the CLI binary calls — and requires the lot to carry the message
the wake was about, then the ack to clear pending *as read back through the
host's own predicate*. Identity comes from `resolveBusIdentity()` on the env
Orchestra sets, never a hand-built `{runId, handle}`: a hand-built one agrees
with the host by construction and proves nothing about whether the two meet.
The verb `ctx.bus` comes from `composeBusVerbSlice` (`src/cli/bus-verb-slice.ts`),
the SAME composer `src/cli/index.ts` uses — passing bare `bus.ts` rotted the arm
when `getRelatedRunIds` moved (#223); a new verb dependency is now a tsc error in
the composer, not silent rig drift.

Three mutants killed by it: host roster on a different run than the CLI resolves
(0 turns); host waking a handle the CLI does not resolve to
(`pendingAfterVerbAck: true`); and `check()` acking on the reader's behalf, which
surfaces as the reader's OWN ack being refused (`verbFailure` set) — the ADR's
central property, caught at the verb rather than at the predicate. Note
`check_no_ack` does **not** catch that third one: it covers a host-side ack in
the predicate, not one inside the CLI verb.

`check_no_ack` exists because a mutant reading the cursor from
`deliveries.to_seq` instead of `cursors.acked_seq` — the host treating its own
hand-off as the reader's confirmation, the exact lying "Delivered" the bus exists
to kill — **survived every other arm**. The ledger masks it everywhere else: the
reader is already marked, so "no second wake" looks identical whether pending
cleared correctly or not. That arm takes the lot, never acks, and clears the
in-memory ledger as a restart would, so durable state is what is under test.

## Running the gates (#115 CLI verbs + #117 wake)

```bash
pnpm run test                                     # includes 25 bus-verb tests; # skipped must be 0
bash scripts/e2e-contained-rig.sh node scripts/verify-bus-cli-verbs.mjs
node --test --experimental-strip-types src/shared/bus-wake.test.ts       # #117 policy
node --test --experimental-strip-types src/main/bus-wake.test.ts          # #117 predicate, real DB
node --test --experimental-strip-types src/main/bus-wake-sweep.test.ts    # #117 sweep end to end
pnpm run test:bus-wake-e2e                                                # #117 real check verb, 6 arms, contained sway rig
scripts/verify-bus-packaged-boot.sh                                       # + the #117 packaged arms
```

The cli-verbs rig is the runtime half and needs the contained sway rig: the verb
arms (T115.2–T115.6) drive **real Electron** (not `ELECTRON_RUN_AS_NODE`, which
degrades it to plain node and hides the #59 exit defect), so they need a
compositor — and no test window may reach the user's screen. Its arms: T115.1
concurrency + its must-FAIL `busy_timeout=0` control · T115.2 ack-replay across a
real SIGKILL · T115.3 app-down · T115.4 check-does-not-ack · T115.5 the ABI
matrix with its positive control · T115.6 `ask` does not block. T115.1 is the one
exception: its writers run the shipped `open()`+`send()` under plain node (ABI
127) rather than real Electron (Electron 33 rejected
`--experimental-strip-types`; 45 runs Node 24, the arm was not moved) and one process per `runCli()` cannot contend (see
`ORCHESTRA_BUS_BUSY_TIMEOUT_MS` above); the packaged Electron-ABI runtime is proven
directly by T115.5a/b/c instead.

Each arm gets its **own** `ORCHESTRA_HOME` (`freshHome`). They shared one at
first, and T115.4's reader then took a lot of five messages in an arm that sent
two — the code claim held, but the count was being asserted over state the arm
did not control.

## Not covered here

`run_id` is still an unconstrained string: no verb creates a row in `runs`, so
`messages.run_id` carries no FK (bus.ts's migration comment), and nothing SETS
`ORCHESTRA_RUN_ID` into the agent env yet — so #117's per-run wake keying runs
with the CLI's `'default'` fallback in practice (correct, not yet exercising a
plumbed run id). `--to` is a free-form handle, unvalidated in v1.

## Running the gates (#118 pane + switches)

```bash
node --test --experimental-strip-types src/main/bus-pane.test.ts
                                              # T118.4/T118.5 IN-PROCESS (F3): bundles the real
                                              #   module to CJS, stubs ipcMain in require.cache,
                                              #   and CALLS registerBusPaneIpc()/busSnapshot() —
                                              #   a throw on either's first line goes RED here
node scripts/bus-pane-render-smoke.mjs        # T118.1 — seeded values reach the HTML;
                                              #   every assertion re-run against an EMPTY
                                              #   bus and REQUIRED to fail (vacuity detector)
pnpm run test:bus-notice                      # T118.3 — inverted freeze gate: two notices in
                                              #   ONE run BYTE-IDENTICAL across a flip; new run
                                              #   picks the flip up; ON/OFF/decoy/absent arms
RIG_WAYLAND=<marker-verified> node scripts/verify-bus-pane.mjs   # (`test:bus-pane` pnpm script dropped, #265)
                                              # T118.4+T118.5 under REAL Electron: bus-down,
                                              #   seeded control arm, broken-table arm, and the
                                              #   registrar refusing a writes:true channel.
                                              #   Refuses RC=3 (not 0) without RIG_WAYLAND (F3)
RIG_WAYLAND=<marker-verified> node scripts/bus-pane-screenshot.mjs
                                              # T118.1 second half — pixels, both states
```

The two `RIG_WAYLAND` rigs **refuse to run** (RC 3) without a marker-verified
headless-sway display, and refuse if X11 `DISPLAY` is set — Electron falls back
to X11 and would reach the human's screen even with a correct `WAYLAND_DISPLAY`.

## Not covered here

Gate resolution from the UI (v2). Who calls `startRun` for a real wave — **#134
now does** (`maybeStartRunAtAnchor` at the nearest-orchestrator anchor + the agent's first spawn, `ensureParentOwnsRun` — #440: `/promote` is gone);
before it, no production caller created runs. Counter *production* is #116's; #118
only renders the frozen shape.

**Run-id surface disagreement — CLOSED by #134 (was the N2 tail, ledger #123).**
The notice keys on `resolveWaveRunId` (now the nearest-orchestrator anchor, D1),
the CLI verbs on `env.ORCHESTRA_RUN_ID` (`|| 'default'` until #433), and #116's mirror on
`ORCHESTRA_RUN_ID || host-<ts>`. #134 sets `ORCHESTRA_RUN_ID = anchor.anchorId`
into the agent env (`workspaces.ts` `extraEnv`), so all three surfaces now agree
on the wave run. The store-less CLI still writes mail with the SENDER's run
(D1a-bis/D2, rules OQ2/OQ3): the innermost-run decision is wake-side — the sweep
widens to related runs and reads the switch on the deeper of (mail,reader) run,
and the wake order NAMES each run to check — so a LEAD↔OPS message is governed and
retrieved on the OPS's (innermost) run without a send-side change. See the #134
section.

**#117 honest gaps.** The wake unit arms stop at the delivery seam — they prove
the order is handed to `sdkStartAndDeliver`, not that a turn RENDERS in the
reader's session; the E2E arm (`test:bus-wake-e2e`) closes that by counting the
rendered `user-message`, and its `real_verb` arm drives #115's real `orchestra
check`→`ack`. No human eye on the painted turn (stub CLI, not the real Claude
binary), and no live two-agent wake through a running packaged app.

## Asks + decision gates (#119) — questions and gates that wake and re-wake

Wave C, ledger #125. Adopts orca's blocking ask WITHOUT a blocking process, and
puts gate-driven wakes back into the predicate that wave-B D2 deliberately left
out (gates had no recipient and `check` could not surface them).

### Schema — `MIGRATIONS[4]`, `SCHEMA_VERSION=4` (`src/main/bus.ts`)

`ALTER TABLE decision_gates ADD COLUMN recipient TEXT` + partial index
`idx_gates_recipient(run_id, recipient) WHERE resolved_at IS NULL`. A pre-#119
gate row reads `recipient = NULL` after the backfill and wakes NOBODY (the
predicate matches an EXACT recipient) — the coexistence-safe direction.
`migrate()` applies each index exactly once (guarded by `user_version`), so the
`ADD COLUMN` never runs twice; the C11 gate seeds a faithful v<4 state by
dropping the index THEN the column (SQLite refuses to drop a column an index
references).

### Verbs (`src/main/bus.ts`, `src/cli/bus-verbs.ts`)

- `openGate(db, runId, askedBy, question, recipient=null)` — `orchestra gate open
  [--to <recipient>] <question...>`.
- `openGatesForRecipient(db, runId, recipient)` — SINGLE-run read (the CLI's
  own-run resolution: `check --run <r>` / `gate list`). Delegates to
  `openGatesForRecipientInRuns(db, [runId], recipient)`.
- `openGatesForRecipientInRuns(db, runIds, recipient)` (**#158**) — the CROSS-RUN
  widening. The wake predicate and the plain-`check` gate surface both pass the
  reader's RELATED run set (`getRelatedRunIds().ids` — own ∪ ancestors ∪
  descendants), so a gate opened in the ASKER's run with the recipient in ANOTHER
  run (an OPS→LEAD ruling ask) is visible to its recipient. Scoped to the related
  set (never a bare cross-run read), exact-recipient (NULL-recipient gates match
  nobody) — symmetric with the lot half's `relatedRunRecipientSql`. Pre-#158 the
  gate half was own-run only while mail got the #134/#144 widening, so every
  cross-run gate was invisible to its recipient: no wake, no check surface, no
  staleness (ledger #157 F-C5-1).
- `orchestra gate resolve <id> --resolution <text>` (positional ruling still
  accepted for back-compat); re-resolve REFUSED (`WHERE resolved_at IS NULL`).
  (**#158**) On a successful resolve the verb reads the gate first (`getGate`) and
  sends a `decision_gate` reply carrying the ruling to `asked_by` IN THE GATE'S
  RUN, threaded `gate:<id>`. A gate has no reply message of its own (unlike a
  `question`), so this is what re-wakes the ASKER with the resolution via the
  normal lot path — for both same-run and cross-run shapes (the gate's run is
  always the asker's own run). Not sent on an idempotent `--request-id` replay.
- `orchestra gate list` — open gates addressed to the caller, CROSS-RUN aware
  (**#158 F-R158-1**): widened to the caller's related run set via
  `openGatesForRecipientInRuns`, exactly like the `check` surface, so a recipient
  is not blind to a cross-run gate through `list` while `check` shows it.
- `check` output carries a `gates: [{id, asked_by, question, opened_at}]` array
  (always present, possibly empty) — the wake order is `orchestra bus check` and
  nothing else, so a gate-woken reader must see the gate in that one verb.

### Human-directed gates — the recipient is the USER (#161)

A gate with `recipient='human'` is a fleet question routed to the app's user
instead of another agent. **No schema change** — `'human'` is a normal recipient
string (no workspace id is a uuid collision), reserved as the shared constant
`HUMAN_GATE_RECIPIENT` (`src/shared/human-gates.ts`) so the CLI, the main read
and any doc agree on ONE spelling. `orchestra gate open --to human "<q>"` writes
it today; the human answers in the app UI (surfaces A+B — see
`docs/codebase-map/renderer-ipc-ui.md` and `structured-agent-view.md`).

- **The read** is `openGatesForRecipientAllRuns(db, 'human')` (`src/main/bus.ts`)
  — a bare cross-run read scoped only by the exact recipient. This is the ONE
  place a recipient is NOT scoped to its related run set: an agent recipient uses
  `openGatesForRecipientInRuns` (never woken by a stranger run's traffic), but the
  human is the single top of every tree and every human-directed gate is theirs.
  `src/main/human-gates.ts` projects each row into a `HumanGateView` (adds the
  asker's workspace + label from the store; `asked_by` IS the asker's ws id, NOT
  `run_id` which is the wave anchor).
- **The resolve** is `resolveGate(db, id, 'human', ruling)` + `sendGateResolutionRewake`.
  The re-wake was EXTRACTED from `verbGate` at #161 into
  `sendGateResolutionRewake(db, gate, resolvedBy, ruling)` (`src/main/bus.ts`), so
  the CLI resolve verb and the UI resolve IPC share ONE definition of "thread a
  `decision_gate` reply to `asked_by` in the gate's run and let the normal lot
  wake deliver it". A human resolve re-wakes the asker identically to an agent
  resolve. Idempotent-by-refusal: two windows racing → the first ruling stands.
- **Opening a human gate wakes NO agent**: the wake predicate matches an exact
  recipient and `'human'` is never in an agent roster, so no agent is woken for
  it — proven with an agent-gate positive control in
  `src/main/human-gates.test.ts` (8 arms over a real bus, mutation-verified:
  drop the recipient filter / the re-wake / the resolved_at-IS-NULL guard each
  redden their arm). Durable-across-restart + backfill==live come for free: the
  DB row is the source of truth, so every read rebuilds from it (a fresh
  connection after a restart returns a byte-identical open set).
- **Change detection**: gates open via the CLI (bypassing main), so
  `startHumanGatesWatcher()` (`src/main/human-gates.ts`) watches the bus DB
  directory (the #149 `-wal`-basename idiom, immune to WAL inode recycle),
  debounces, and broadcasts `human-gates:update` (diffed — a `check` touches the
  WAL too) plus `syncHumanWaits()` (#1136: a gate is a row of « T'attend »). The
  watch is the shared resilient watcher (#330, `watchers.md`: retried after EMFILE,
  one forced `reconcileHumanGates` on recovery). A UI
  resolve broadcasts immediately. Startup `reconcileHumanGates()` repairs a gate
  opened/resolved via the CLI while the app was closed.

### The wake predicate — TWO switches, ONE order (`src/main/bus-wake.ts`, `src/shared/bus-wake.ts`)

`readPendingReaders` now fills a SEPARATE gate half (`gatePending` /
`gateThroughSeq` / `gateRunIds` [**#158**, the runs the open gates sit in — the
wake order names them so the recipient's `check --run <gateRun>` surfaces the
gate]) from `openGatesForRecipientInRuns(db, related.ids, reader)` [**#158** —
was own-run `openGatesForRecipient`], kept apart from the lot/question
`pending` because it rides the **`askGate`** switch, not **`wake`** — the two
mechanisms flip independently. The sweep reads both switches per reader per run
(`readWakeSwitch` + `readAskGateSwitch`, each in its own try so one throw cannot
mask the other) and passes both to `decideWake(p, session, prev, switchOn,
askGateOn)`, which stays the ONE decision site:

```
fire  iff (pending && wake) || (gatePending && askGate)
count iff (pending || gatePending) && not fire      -- COUNTED, not FIRED
throughSeq = max high-water of only the sources that JUSTIFIED the action
```

Gate ids and message sequences share no numbering, so the ON-source-only
high-water matters: an OFF source must not raise the mark or its
counted-not-fired state is masked next sweep.

### Ask re-wake-until-answered (#108 Q15)

A `question` addressed to R is pending for R while UNANSWERED — answer = a message
threaded to it (`thread_id = CAST(question.sequence AS TEXT)`, what `send --thread
<ask-id>` writes). This is answer-based, NOT cursor-based: acking without
answering does not clear it. The re-arm is the recipient's cursor ADVANCING past
`WakeLedgerEntry.cursorAtWake` (their ack), so re-wakes are bounded by ACKS, not
sweeps — no wake storm. An answered ask clears pending and prunes normally.

#185: the #183 bounded backstop (`boundedReArmed`) REVALIDATES before it re-fires
the lot axis — a re-`check` order can only accomplish something while a message is
still UN-ACKED. `decideWake`'s bounded block keys on `unackedThroughSeq > 0` (the
newest message of ANY kind — a `question` matches the lot recipient predicate too —
still above the reader's per-run cursor). It fires NOTHING only when the reader
acked through EVERYTHING and the sole remaining pending is an answer-based
unanswered ask (`unackedThroughSeq == 0`, `pendingThroughSeq > 0`): a re-`check` is
a no-op it cannot silence, and the ask clears by ANSWER — that was the permanent
5-min storm (live repro: cursor 1688 past ask 1458, nothing un-acked). One signal
covers every re-fire case: an ordinary un-acked lot (#183 D5), a NEVER-acked ask
(the ask row is itself un-acked → no pre-#183 silent latch), and a co-pending
un-acked lot behind an already-obeyed newer ask (no cross-run starvation, review-185
— `lotAxisReArmed` also short-circuits to false under `reWakeUntilAnswered`, so the
bound is that lot's only backstop). The obeyed-ask reader still re-arms on its own
`cursorAtWake` advance (#119) when it acks new mail, and clears on answer.

### Orphaned asks/gates expire when the asker is DELETED (#187)

#185 silenced the WAKE side of an eternal ask, but the DIRTY STATE stayed: an ask
or gate whose `sender`/`asked_by` workspace was deleted (the #187 seed — a
cross-fleet ask into another mission's run, that workspace deleted at wave close)
can never be meaningfully answered, so its pending is eternal and re-fires any
future wake-engine evolution. Fix: on delete, expire the asker's open asks/gates
in **ALL** runs so the wake (`readPendingReaders`) and liveness
(`readWaitingReaders`) predicates read them done.

`expireOrphanedAsks(db, deletedWorkspaceId)` (`src/main/bus.ts`) closes both, with
NO schema change:
- **Gates**: resolved in place — `resolution='asker deleted'`
  (`ASKER_DELETED_RESOLUTION`), `resolved_by='system'`, `resolved_at=now`, guarded
  `WHERE asked_by=? AND resolved_at IS NULL` (a human's earlier ruling is never
  clobbered). Same shape `resolveGate` records, so `openGates…`/`openGateOpened`
  stop matching.
- **Questions**: a `question` has no resolution column; "answered" is DEFINED
  identically by both predicates as a threaded reply FROM the target
  (`sender = q.recipient`) back TO the asker (`recipient = q.sender`) in the
  question's run. So we SYNTHESIZE exactly that reply — one `status` row per open
  question — satisfying both. The reply is addressed to the (deleted) asker, so it
  wakes nobody. Only NON-NULL-recipient questions can pend, so a NULL-recipient one
  is already inert (and `messages.sender` is NOT NULL, so a reply for it could not
  be authored anyway).

Wired at all three delete paths — `deleteWorkspace`, `deleteWorkspaces`,
`pruneOrphanedWorkspaces` (`src/main/workspaces.ts`, via `expireBusAsksForDeleted`)
— AFTER `store.removeWorkspace`, tolerating `getBus() === null` (D1).

**Boot BACKFILL** — `expireAllOrphanedAsks(db, isLiveWorkspace)`, called after
`initBus()` in `src/main/index.ts`, closes orphans ALREADY dirty before this fix
(the prod seq 1458). It enumerates the DISTINCT askers of every open ask/gate and
expires each proven a DELETED workspace. The discriminant is deliberate: an asker
must be BOTH a well-formed workspace UUID (`WORKSPACE_ID_RE`) AND absent from the
live store. Absence ALONE is insufficient — a run-anchor / per-boot `host-…` id /
`default` is also absent yet is NOT a deleted workspace; the UUID shape excludes
those. A UUID still live in the store fails `!isLiveWorkspace`, so a running asker
is never touched.

Gates: `src/main/bus-orphaned-asks.test.ts` (6 arms on real SQLite, driving the
SHIPPED `readPendingReaders`/`readWaitingReaders` — the #185 storm shape: ack the
lot first, so the only remaining pending is the answer-based re-arm). Each names
its clause; mutants seen RED: no synthetic reply (A1+A6), no gate UPDATE (A2),
drop `resolved_at IS NULL` (A4), drop the UUID-shape discriminant (A5), unscoped
`sender` (A3+A5). A3 (living asker untouched on an unrelated peer delete) is the
negative control.

### `readWaitingReaders(db, readers): Set<string>` — the export #120 consumes

The SENDER/opener side (distinct from the recipient side above): a reader is
`waiting` when it SENT an unanswered `question` or OPENED an unresolved gate. #120
subtracts this set from its staleness candidates (an asker parked on an ask is
idle-by-design, never stale). Run-scoped; switch-independent (being `waiting` is
durable truth, not a fired mechanism).

### Gates / arms

`src/main/bus-asks-gates.test.ts` (sweep end-to-end) + additions to
`src/cli/bus-verbs.test.ts` and `src/shared/bus-wake.test.ts`. T119.1 ask re-wake
loop; T119.2 gate recipient/resolve/list/re-resolve + check surface; T119.3 the
must-FAIL gate-wake arm (pre-#119 predicate shows ZERO gate wakes) + counted-off;
T119.4 waiting excluded. Each shown RED under one mutation then GREEN.

**#158 cross-run gate** — `src/main/bus-cross-run-gate.test.ts` (sweep end-to-end
over real `startRun`-frozen run rows, production accessors) + arms in
`src/cli/bus-verbs.test.ts`. Arm1: a gate opened in the OPS run addressed to the
LEAD (a descendant of the LEAD's run) wakes the LEAD ≤2 sweeps and the wake order
names the GATE run (RED on the own-run predicate mutant); the CLI half proves both
`check --run <gateRun>` and a plain own-run `check` (related-run widening) surface
it. Arm2: an own-run gate is byte-unchanged (stays GREEN under the mutant). Arm3:
the D-H1 gate-axis dedup (`wokeGateSeq`, keyed on the GLOBAL gate id) holds across
runs. Arm4: resolve routes the ruling to the asker in the GATE run (RED when the
send is dropped, and RED-only-cross-run when routed to the resolver's run).

### Wiring (WAS deferred #117/#118/#119 — now done by #134)

`setAskGateSwitchReader` and `setWakeSwitchReader` are bound to `busSwitch` at
boot **by #134** (`src/main/index.ts`, beside `startBusWake()`):
`(runId) => { const db = getBus(); return db ? busSwitch(db, runId, 'wake'|'ask_gate') : false; }`.
Until #134 they stayed the `() => false` default, so the switches could never
fire in production even with a frozen-ON run row — see the #134 section below.

---

# Liveness + phase (#120) — host-derived staleness escalation and phase rows

Appended by #120 (ledger [#125](https://github.com/lcsmas/orchestra/issues/125)).
Earlier sections are untouched.

## What this adds

Two host-derived signals, both reusing EXISTING kinds (`escalation`, `status`) —
**no migration** (they were already in the `BusMessageKind` enum since #114):

- **Liveness**: a level-triggered sweep DERIVES staleness from the app's own
  activity signals (the status dot's sources) and writes an `escalation` message
  row to a silent member's COORDINATOR — once per silence, cleared on activity.
- **Phase**: every genuine `orchestra workspace status` note CHANGE writes a `status`
  message row, with NO timer (event-driven off the note write).

| File | What it is |
|---|---|
| `src/shared/bus-liveness.ts` | The PURE policy — `decideEscalation` (guards incl. `done-released` #160, `held` + `fleet-active` #204), `pruneEscalationLedger`, `phaseChanged`, `escalationBody`, `STALE_AFTER_MS`. No Electron/bus imports, so it is unit- and mutation-testable directly. |
| `src/main/bus-liveness-roster.ts` | `buildLivenessRoster(store, waveRunId)` — the roster mapping extracted from `index.ts` (#236) so the real silence start is driven through `sweepBusLiveness` in tests; archived workspaces are left out (no session to check on). |
| `src/main/bus-liveness.ts` | The effectful half — the sweep, the escalation/status writers, the injected roster/waiting/**released** (`readReleasedReaders`, #160; a run's own coordinator is also released by a `worker_done` in its PARENT run, where it was dispatched — #204)/switch seams, the per-tick `heldRunIds` hold read + `activeCoordinators` derivation (#204), the counters, D1 tolerance. |
| `src/shared/bus-liveness.test.ts` | Pure policy tests (incl. the 4 #160 done-released arms); each names the mutant it kills. |
| `src/main/bus-liveness-roster.test.ts` | #236: the real roster + real activity clock into the real sweep — fresh member (app up 2 h) not escalated, old member floors at app start, member with activity uses it, fresh running child shields its OPS, one-reader source pin. |
| `src/main/bus-liveness.test.ts` | Tests over a real SQLite bus (T120.1–T120.4, C4, C5, phase). #160: the pure-boolean/sweep arms PLUS **discrete SQL arms S1–S6** that call the SHIPPED `readReleasedReaders(db, keys)` over real `send()` rows — S3 kills Mutant A (drop the re-task NOT-EXISTS clause), S4 kills Mutant B (drop `wd.kind='worker_done'`), S2 is the zombie true-positive driven through the derivation. |

## The one thing to understand — bound on PROGRESS, not wall-clock (acceptance 2)

A member running an 8-minute build is ALIVE, not stale. A naive
`now - lastActivity > 10min` cannot tell a dead session from a slow one: both
look identical to a wall-clock timer once the clock ages past the bound (the
dead-vs-slow-reader trap, `~/.claude/LESSONS.md`). So `decideEscalation`
(`src/shared/bus-liveness.ts`) checks `running` (a turn IS in flight — status
`running`, no turn-end yet) BEFORE the staleness test, and skips it. The activity
clock catches the gap BETWEEN turns; the `running` flag catches an in-flight long
tool call. Guard order is load-bearing and its own test (`running is checked
BEFORE the wall-clock test`) pins it.

## The activity signal is REUSED, not a new probe (ticket boundary)

`getLastActivity(wsId)` (`src/main/hibernation-activity.ts:33`) is the same
in-memory clock the hibernation sweeper reads, fed by `noteActivity` at
`src/main/activity.ts:973` — the one funnel `applyAgentEvent` crosses for EVERY
lifecycle event, incl. tool-call START (`pretool`). The roster
(`buildLivenessRoster`, `src/main/bus-liveness-roster.ts`, wired by `index.ts` via
`setLivenessRoster`) takes each member's silence start from `idleClockOf(ws)`
(`src/main/idle-clock.ts`) = `idleClockStart` — last activity, else the app-start
floor (a relaunched app never escalates on an empty in-memory map; NOT bare
`createdAt`, which for an old workspace reads as a stall of days), **never before the
member's own `createdAt`** (a future or non-finite `createdAt`/stamp is ignored, not clamped — a clamp to `now` would blind liveness for the whole clock skew) (#236: a spawn 2 h after launch was escalated as "silent
86m" a minute in). `idleClockOf` is the ONE reader of that floor (`getAppStartedAt`
is called nowhere else) — the hibernation sweep uses it too — and a source pin in
`bus-liveness-roster.test.ts` fails on a second reader. It lives beside, not in, the
leaf `hibernation-activity.ts`, which must stay import-free (`hibernation-no-disk.test.ts`). It also feeds
`isMakingProgress`, so a fresh running child counts as progress (shields its OPS).

## Coordinator routing

A member escalates to its `parentId`, resolved to a LIVE workspace
(`index.ts` roster; a dangling/archived parent → `coordinator: null` → never
escalated, matching `parentId`'s documented dangling semantics). Single hop, not
`walkToRootId`: a worker's coordinator is OPS, an OPS's is LEAD.

## `waiting` is CONSUMED from #119, never reimplemented (seam)

Two exclusions OR together: the app-level needs-input `waiting` WorkspaceStatus
(`ws.status === 'waiting'`, in the roster), and #119's bus-level asker `waiting`
(parked on an open ask/gate). The latter arrives through the injected
`setLivenessWaiting(fn)` seam — #120 MUST NOT reimplement `readPendingReaders`
(#119 owns it). The default returns an empty set (nobody bus-waiting), the
coexistence-safe direction: a missing/failing #119 accessor never SUPPRESSES a
real stall (the app-level `waiting` still excludes needs-input members).

## `done-released` — the FINISHED exclusion (#160), TASK STATE not mail

A member whose task reached done+released is idle-and-drained ON PURPOSE, so
escalating it is the dead-vs-slow trap on the DONE axis (canary-5 F-C5-5: a
5-escalation burst fired at wave end for members that had finished and been
released, ZERO bus mail each). `decideEscalation` skips such a member as
`done-released`, checked BEFORE the staleness clock (guard order pinned by its own
test). The signal is a `doneAndReleased` boolean on `MemberLivenessState`, ORed
in the sweep with the injected `setLivenessReleased(fn)` set (symmetric to
`waiting` + `busWaiting`).

Production derivation = `readReleasedReaders` (`src/main/bus-liveness.ts`, wired in
`index.ts`): a member is released iff it **SENT a `worker_done`** in its run AND
was **not since re-tasked** (no later `dispatch` addressed to it) — a NOT-EXISTS
shape mirroring #119's open-ask predicate. **HARD CONSTRAINT: the discriminator is
POSITIVE task state (`worker_done` presence), NEVER empty-inbox / unacked mail** —
canary-5's TRUE zombie catch (dispatched, never started, ZERO mail, never sent
`worker_done`) is NOT in this set and STILL escalates (arm 2); a mid-task stall
likewise never sent `worker_done` (arm 3). The default set is empty (nobody
released), the safe over-escalate direction: a broken derivation can only
over-escalate, never hide a stall or eat a zombie. Run-scoped; switch-independent.

## Active coordinator + per-run HOLD (#204 remainder, wave #224 track A4)

Two more exclusions, both ahead of the staleness clock, from the LEAD's ruling D4
(ledger [#224](https://github.com/lcsmas/orchestra/issues/224)); review dispositions
F1–F5 are folded in below:

- **`fleet-active` (D4 i):** a coordinator with ≥1 member *making progress* is not
  stale. The sweep (`src/main/bus-liveness.ts:350`) builds `activeCoordinators` =
  the `coordinator` of every roster member for which `isMakingProgress`
  (`src/shared/bus-liveness.ts:315`) holds, and sets `fleetActive` per state.
  **"Progress" = `running` AND (an in-flight call under its ceiling, OR — with NO
  call in flight — `lastActivityAt` within `STALE_AFTER_MS`; a clockless member is
  not progress)** (F1): a WEDGED member (status stuck `running`, #90, lost Stop)
  therefore never shields its OPS, mid-call or between calls. Guard order: after the
  running/hung block, so it never masks a coordinator that is itself hung. Shields
  ONLY the coordinator, never a sibling worker. Direct members only — not transitive.
- **`held` (D4 ii):** `orchestra run hold|resume [--run <id>] [--as <handle>]`
  set/clear `runs.held_at` + `runs.held_by` (NULL = not held / holder unknown;
  **`MIGRATIONS[8]`, `SCHEMA_VERSION 7 → 8`**, `src/main/bus.ts:464`). The sweep
  reads `heldRunIds(db)` (`src/main/bus-runs.ts:370`) every tick and sets `held` on
  each member whose `runId` is in the set (`bus-liveness.ts:378`); `decideEscalation`
  skips it FIRST (after no-task / no-coordinator), hung calls included. **Unknown ⇒
  not held**: a run with no row, a NULL column, or an unreadable read (try/catch,
  logged) can only over-escalate. A run's OPS is keyed on its OWN run (an
  orchestrator is its own anchor), so holding run X silences X's workers AND X's
  OPS→LEAD escalation.
- **One escalation per silence (F2):** the sweep's ledger-prune probe
  (`decideEscalation({...state, held:false, fleetActive:false}, …)`) ignores both
  shields — they are not activity — so a worker flapping idle/running ×7 keeps ONE
  OPS→LEAD row (was `[1,1,2,2,3,3,4]`) and hold→resume does not re-fire the same
  silence.

The verb is **store-less** like `send`/`ack` (`src/cli/index.ts:1803` `case 'run'`,
body `verbRunHold` `src/cli/bus-verbs.ts:1016`, writer `setRunHold`
`src/main/bus-runs.ts:294`, reader `getRunHold` `:325`, authority `runHoldAuthority`
`:258`): it writes the bus directly, so a hold lands while the app is DOWN — the
moment an operator wants it (before a relaunch). It refuses a run with no row
(`no-run`; `default` never has one) so a typo'd hold is never accepted and inert, is
idempotent (a repeat hold keeps the ORIGINAL time and holder), and is a pure UPDATE
— never touches `run_flags` (#123 F1). `--run` beats `$ORCHESTRA_RUN_ID`; the caller
is `--as` > `$ORCHESTRA_WS_ID`.

- **Authorized (LEAD ruling D7, supersedes the F3 "accepted gap"):** only X's
  coordinator (`runs.coordinator`) or the coordinator of an ANCESTOR run
  (`parent_run_id` chain — the LEAD) may hold/resume X. Anyone else, a descendant
  run's coordinator, a sibling OPS, or a caller with no identity is `refused` and
  nothing changes; the CLI message names the coordinator and the ancestors and, with
  no identity, says to pass `--as <handle>`. Identity is compared like A6's fence
  (`isCoordinatorHandle`: case-folded, trimmed) and is caller-asserted, as on every
  bus verb — `--as` is not authentication. `no-run` is decided BEFORE authorization.
  The ancestor walk is bounded by a seen-set (malformed cycle ends).
- **Fenced (review-A4 F7 + R1 + R3):** the write runs inside A6's `fencedWrite` (verb
  `run-hold` / `run-resume`, actor = the caller, presented generation =
  `--generation` > `$ORCHESTRA_COORDINATOR_GENERATION`). The caller is fenced as the
  coordinator of the FIRST run in `[target, ...ancestors]` it coordinates
  (`fenceRunForHold`, `src/shared/bus-fencing.ts:72`, over the `chain` of
  `runHoldAuthority`): the target's own coordinator against the TARGET run; a zombie
  ANCESTOR (LEAD presenting a stale generation of ITS OWN run) against the ANCESTOR's
  run — its generation, its `fencing` switch, its `fence_events` row (R1). The switch
  is that run's frozen flag, never the caller's `$ORCHESTRA_RUN_ID` (R3). A stale
  coordinator's hold/resume is rejected (`StaleGenerationError`, one FIRED
  `fence_events` row; switch OFF = COUNTED and the write proceeds); a member
  coordinates none of the chain (A6: never fenced) and is refused by D7 instead,
  leaving no fence event.
- **Visible (F3, H1):** `orchestra bus status` prints `hold: HELD since <iso> by
  <holder>` for a held run (nothing when not held). The whole per-run part of the
  `/busStatus` reply is `busStatusRunView` (`bus-runs.ts:353`, over `runStatusView`
  `:338`), which `hooks-server.ts` calls — extracted because the Electron route is
  untestable; `bus-run-hold.test.ts` pins its shape and that the route calls it.
- `hold`/`resume` count as `--help` subcommands only under `run` (`help.ts:411`), so
  a status note is never read as a help request.

**`migrate()` re-reads `user_version` INSIDE the write txn (F5,
`src/main/bus.ts:524`)** — it read it once before `BEGIN IMMEDIATE`, so two
first-openers of an old DB both replayed the same `ALTER` and the loser threw
"duplicate column name" (pre-existing class; reviewer race rig, 6 procs, from v7:
13/60 and 11/60 lost on the unfixed build, 0/60 twice on the fix; from v4 17/60 vs
0/60). The skip path ROLLBACKs (a leaked open txn would starve every other opener).

**What the restart cascade still is (NOT fixed here):** the escalation ledger is
in-memory, so after an app relaunch every silent member of a NON-held run with an
open dispatch escalates again once the app-start floor (10 min) expires. HOLD stops
that only for runs the operator held (before or after the relaunch); `fleet-active`
only for coordinators with a progressing member at that moment. Persisting the
ledger across restarts is separate work. Also not covered (accepted gaps, F6): hold
covers the liveness sweep only (`session-watchdog.ts` boot-wedge escalation and the
#183 re-wake are untouched); it is not transitive (holding a mission run leaves its
OPS runs escalating); a running `hasTask:false` child shields its OPS; on `resume`,
members already silent >10 min escalate at the next sweep (no grace); the D7 ancestor
authority is `runs.parent_run_id`, written once by `INSERT OR IGNORE`, so a
re-parent/demote goes stale (field: 0/21 dangling parents on a live-bus copy); and a
human click on a wedged `running` member refreshes its clock (`noteActivity`), so it
shields its OPS for up to 10 min per click. D7 is advisory under `--as` spoofing
(same identity model as the fence) — accepted gaps R2/R4/R5/R6, ledger #224.

Gates: `src/shared/bus-liveness.test.ts` (#204 policy arms incl. F1 freshness),
`src/main/bus-liveness.test.ts` (fleet-active, hold, F1 wedged, F2 flap + hold→resume,
F4 sibling — all through the real sweep), `src/main/bus-run-hold.test.ts` (outcomes,
per-run scope, holder, D7 authority matrix + `runHoldAuthority`, `runStatusView`, freeze untouched, v7→v8 migration),
`src/cli/run-hold.test.ts` (the BUILT CLI in an isolated `ORCHESTRA_HOME`, verb →
bus.sqlite → sweep on a fresh connection; `--as`, `--run` vs env, D7 authority
matrix, F7 stale/live/OFF generation arms),
`src/cli/bus-status-no-run.test.ts` (the `hold:` line), `src/main/bus.test.ts` (F5:
the race made deterministic by a proxy that lets the winner migrate between the
loser's read and its `BEGIN`).

**Slot trap (hit while landing this):** tests that build an old-version DB by
opening to HEAD and hand-DROPping what later migrations added (`bus-fencing.test.ts`
T128.4, `bus-mirror.test.ts` C11) must also `DROP COLUMN held_at` AND `held_by` for
`from < 8`, or the replay throws "duplicate column name"; `bus.test.ts` T130.4
asserts a `SCHEMA_VERSION` floor (>= 7), never an absolute.

## Fleet PAUSE — host-enforced, durable on the bus (#252, ADR 0003, wave D ledger #261)

A **Pause dure** of a run (and every descendant run) is a bus state the host enforces; glossary in
`GLOSSARY.md` §Pause, rationale in `docs/adr/0003-fleet-pause-host-enforced-on-the-bus.md`. This section is the
**state + gates** half (D1a); the **host trap** (snapshot ref, Bilan de pause, interrupt, kill — D1b) is a separate
module that consumes the seams below.

- **Schema — `MIGRATIONS[9]`, `SCHEMA_VERSION 8 → 9`** (`src/main/bus.ts`): `runs` += `paused_at INTEGER`, `paused_by TEXT`,
  `pause_mode TEXT` ('hard'), `pause_trap_at INTEGER` (stamped by D1b when the trap finished; NULL = owed); table
  `pause_records(id, run_id, ws_id, paused_at, activity, snapshot_ref, dirty, killed_json, error, created_at)` — the Bilan,
  written only by D1b. **Distinct from `held_at`** (liveness-only): the two flags are independent; `run resume` lifts both.
  **Descendant runs carry NO pause column** — readers walk `parent_run_id` to the carrier.
- **Frozen switch `pause`** (`src/shared/bus-switches.ts`, wire == key, default **OFF**): read at wave start, frozen on the
  run row like the other seven. A pause counts only while the **carrier row's** frozen `pause` is ON; a stale `paused_at` on an
  OFF run is inert (`off_identity` rig arm). Runs started before this shipped have no `pause` key ⇒ OFF ⇒ `run pause` is refused.
- **Verbs** (store-less, like `run hold`; work with the app down): `orchestra run pause --hard [--run <id>] [--as <handle>]`
  (`verbRunPause` `src/cli/bus-verbs.ts:1115`, writer `setRunPause` `src/main/bus-pause.ts:195`) and `run resume`
  (`verbRunHold` with the optional `pause` deps — lifts pause **and** hold; a never-paused run prints exactly what it always
  printed). Authority = the hold rule (`runHoldAuthority`: the run's coordinator or an ancestor run's coordinator; a worker,
  a descendant's coordinator or no identity is `refused`; the human acts `--as <coordinator>` — no new identity invented),
  fenced through `fencedWrite` (`run-pause` / `run-resume`). Outcomes: `paused | already-paused | lifted | not-paused |
  no-run | refused | switch-off` — a pause on an OFF run is **refused, never accepted-and-inert**. Without `--hard` the pause is a
  **Pause douce** (#254, `docs/codebase-map/pause-trap.md` §Pause douce). `run resume` never claims a run is free while an ancestor still pauses it: it asks
  `RunPauseDeps.coverFor` (`src/cli/index.ts`) — the gates' live-tree walk (`pausedCarrierForWorkspace`) over the store the RUNNING APP writes
  (`appStoreFile()` / `offlineWaveNodes()`: `$ORCHESTRA_HOME/userData/orchestra/store.json` only when ORCHESTRA_HOME is set, else Electron's
  default `~/.config/orchestra/orchestra/store.json`; the store-less verb works with the app down), falling back to the bus run tree when that file is
  unreadable. "Lifted, but still PAUSED by run X — lift that one" on the FIRST call, also for a run re-parented after creation.
- **The one gate helper — `pauseRefusal(ws, origin)`** (`src/main/pause-gate.ts`, the twin of `sandboxPausedMessage`; decision
  `pauseRefusalWith` `src/main/bus-pause.ts`, pure half `src/shared/bus-pause.ts`). Resolves the pause **at gate time through the LIVE
  workspace tree** (`pausedCarrierForWorkspace`): the workspace and every ancestor along the store's `parentId` chain are each checked as a
  possible carrier (run id == its orchestrator's — or a run-anchoring plain parent's — workspace id), never `$ORCHESTRA_RUN_ID`. `runs.parent_run_id`
  is written by `startRun` (`INSERT OR IGNORE`) and, since #439, RE-POINTED by `repointRun` on an attach/detach of the run's coordinator (`kind` follows: mission/vague), so it is consulted ONLY as a fallback when the chain
  reaches a workspace that is gone from the store (review D1a F2). Returns `run en pause — orchestra run resume --run <carrier>` or null.
  `origin: 'human'` is **never refused and never even reads the bus**. Unknown ⇒ not paused (no row, unreadable read — logged). **Fail-open when the
  boot bus is unavailable** (review D1a F6, accepted gap): a pause the CLI wrote is then NOT enforced and the CLI still says "now PAUSED" — one WARN line
  per process says so (`onBusUnavailable`); failing closed would freeze every agent behind a broken bus. The HUMAN origin is threaded as an explicit
  `PauseOrigin` parameter (`sdkSend`'s last arg, `sdkWake`/`wakeAgentWithPrompt`/`sdkDeliver*`/`releaseInboxBlock` options); default `'auto'`.
  **`--as <coordinator>` is caller-asserted** (same identity model as `hold`, review F3 accepted gap): a worker that passes the coordinator's handle can
  pause/lift — authenticated human identity is out of #252.
- **Gates** (each asserted by a named arm of `src/main/pause-gates.test.ts` via `scripts/e2e-pause-gates.mjs`, REAL modules + real bus;
  ledger #261 row numbers): **1/2** composer = HUMAN → `sdkSend` commit-point gate `agent-sdk.ts:2954` (AUTO refused with no session/turn/
  error row/pending prompt) · **4** `recoverPendingPromptsInner` `:3546` (held *before* `keepOnlyPendingPrompts` drops the entries) ·
  **5/6/7** `dispatchRestartRequest` `restart-workspace.ts:80` (`trigger==='toolbar'` ⇒ human; refused before any stop) ·
  **11** (PTY opening brief — DELETED with the agent-PTY launcher, #233; the brief is the SDK start's opening turn, gated by rows 20/21/1) · **13** (account-migrate resume — DELETED with the PTY resume, #232; the migration starts no turn) · **14** `wakeRosterEntry` `wake-roster.ts:24` (`wakeable` — else the sweep re-fires every tick) ·
  **16** usage-limit auto-resume `prompt-queue.ts:235` (before budget, clear and re-mark) · **17** timer flush `:132` before the queue is
  cleared (“Send now” `force` = human) · **18/19** `dispatchMessageRequestUnmirrored` `workspaces.ts:3488` (parked in the inbox) ·
  **20/21** `dispatchSpawnRequest` `:1722` before the worktree exists (a human click has no `from`) · **23** inbox re-drive
  `agent-sdk.ts:1524` (`shouldRedriveInbox({paused})`) · **24** `promptStream` drain `:1289` (AUTO entries wait, polled every
  `PAUSE_DRAIN_POLL_MS`; HUMAN entries — `session.humanTurns` — go first) · **25/26/27** `watchdogTick` top-of-loop skip
  `session-watchdog.ts:550` (no gate release, no recycle, no boot-wedge escalation; nothing mutated while paused) · **WAWP**
  `wakeAgentWithPrompt` `workspaces.ts:3305`. **HUMAN, allowed, un-pauses nothing**: 3 attach, 8 model switch, 9 `/status`·`!bash`·MCP,
  10 (the terminal open — gone with the launcher, #233), 12 keystrokes, 22 tray release, 28 Fix checks / Send review (the `ENUMERATION` arm of `pause-gates-wiring.test.ts`
  pins the exact set of `'human'` origin sites — a new one is a new bypass). **TRAP (D1b)**: 29 CLI-internal scheduled turns, 30 a turn
  already running.
- **SILENCE (row 15)**: the liveness **roster** (`buildLivenessRoster(store, waveRunId, isPaused)`, `bus-liveness-roster.ts`) sets `member.paused` from the
  SAME live-tree decision the gates use (`index.ts` passes `pauseRefusal(ws,'auto') !== null`); `sweepBusLiveness` ORs it into `held`
  (`bus-liveness.ts`: `held: heldRuns.has(m.runId) || m.paused === true`). A roster built without the seam never silences by pause; an unreadable pause read
  silences nothing.
- **Lift behaviour**: since wave E (#255) `run resume` STARTS A STRUCTURED REPRISE instead of a plain lift — see `docs/codebase-map/pause-trap.md` §Reprise
  (`beginReprise`, `src/main/pause-reprise.ts`): only the coordinators are released (a `reprise` bus row each = the Bilan of their wave); every worker stays blocked until
  its coordinator runs `orchestra run release`; the pause columns clear when the whole `pause_members` roster is released. The PLAIN lift (`setRunPause(…, false)`, which clears
  EVERY pause column via `clearPauseColumns`) remains for a stale pause column on a run whose frozen `pause` switch is OFF and for verb deps without `beginReprise`.
- **Human-turn seam for D1b**: `setPauseHumanTurnObserver` / `notePauseHumanTurn` (`src/main/pause-gate.ts`) — `sdkSend` notes every HUMAN-origin send once, so the trap's turn-start observer can tell a fresh human turn from an automatic one.
- **Seams for D1b** (`src/main/bus-pause.ts`): `runsOwingPauseTrap(db)` (carriers with `pause_trap_at` NULL), `runSubtreeIds(db, carrier)`
  (the pause's member runs by `parent_run_id` — re-pointed on attach/detach since #439, but still resolve members through the live tree / `pausedCarrierForWorkspace`), `activePauseFor` (run-row walk), `pausedCarrierForWorkspace` (live tree), `getRunPause`. A lift clears `pause_trap_at` so the next pause owes a fresh trap.
- **Slot trap**: tests that build an old-version DB by hand-DROPping (`bus-fencing.test.ts` T128.4, `bus-mirror.test.ts` C11) must also
  drop the four pause columns + `pause_records` for `from < 9`, or the replay throws "duplicate column name".
- **Not done here** (by design): usage-limit auto (#256), canary (#258) — the UI (#257) is in `docs/codebase-map/pause-trap.md` §UI. `orchestra bus status` prints a `pause:` line (phase + "N/M en pause — manquent : …") only while a pause governs the run (#254; the older reply shape is unchanged when not paused). The Pause douce (#254) and the structured Reprise (#255) are in `docs/codebase-map/pause-trap.md`; while a Reprise is open `/busStatus` also carries `reprise` ("N/M repris — manquent : …" + who is still BLOCKED, #255).

Gates: `src/shared/bus-pause.test.ts`, `src/main/bus-pause.test.ts` (schema v8→v9, writer matrix, propagation, switch OFF inert, gate
decision), `src/main/bus-pause-liveness.test.ts` (row 15, the shipped roster + real sweep, incl. an orchestrator re-parented after creation), `src/cli/run-pause.test.ts` (built CLI, app down),
`src/main/pause-gates.test.ts` + `scripts/e2e-pause-gates.mjs` (24 arms incl. `hang_selftest`, scratch `ORCHESTRA_HOME`/`HOME`/`CLAUDE_CONFIG_DIR`; an arm that hangs prints `ok:false` JSON + exit 1 at `PAUSE_RIG_DEADLINE_MS`, default 75 s — never a silent exit 13),
`src/main/pause-gates-wiring.test.ts` (Electron-bound sites, HUMAN enumeration, docs).

## COUNTED, not FIRED — the `liveness` switch (C5)

Both halves gate on `busSwitch(db, runId, 'liveness')`, read PER SWEEP / PER
NOTE-CHANGE, keyed on the member's run (#118's frozen flags). While OFF, the
escalation sweep increments `counted` and the phase half increments
`countedPhase` but NEITHER writes a row — the old channel (the store's
`statusText` broadcast, untouched) stays authoritative. Ships OFF.

## D1 — the bus never blocks boot

`sweepBusLiveness` and `recordPhaseChange` both tolerate `getBus() === null`: they
return before touching any member (the C4 arm asserts `counted` stays 0, not just
`fired === 0` — a null-db sweep that FALLS THROUGH degrades `busSwitch` to false
and COUNTS the member, the "silent no-op" the D1 rule forbids). A failed
escalation write withdraws the dedup ledger mark so the next sweep retries.

## The phase change-guard is the zero control (acceptance 3)

`dispatchStatusRequest` (`src/main/workspaces.ts`) calls `recordPhaseChange` only
when `phaseChanged(ws.statusText ?? '', text)` — so an UNCHANGED re-set writes
zero rows (the positive control the counter reads zero on). `phaseChanged` is a
pure predicate in `src/shared/bus-liveness.ts` so the zero-control is
mutation-tested without importing `workspaces.ts` (which cannot load under the
strip-types runner).

## Running the gates (#120)

```bash
npx tsc --noEmit                                                          # C1
node --test --experimental-strip-types src/shared/bus-liveness.test.ts   # 14 pure
node --test --experimental-strip-types src/main/bus-liveness.test.ts     # 13 real-bus
pnpm run test                                                            # in the suite; # skipped must be 0
```

Each acceptance arm was shown RED under one mutation (running guard removed,
dedup removed, waiting guard removed, switch gate always-fire, D1 guard removed,
phase switch-gate removed), mutant-string verified live, then GREEN restored.

## Not covered here

`ORCHESTRA_RUN_ID` is still unplumbed on master (#118 N2 tail), so the roster's
`resolveWaveRunId` and the CLI's `'default'` fallback can disagree until a spawn
path exports the root id — inert while the switch is OFF (COUNTED, not fired). No
live packaged two-agent escalation through a running app (the sweep is driven by
a rig with a fake clock, not a real 10-min wall wait). #119's real `waiting`
export is wired at rebase (ledger #125 Q-C1).

---

# Fencing — coordinator generation (#128)

Appended by #128 (ledger [#131](https://github.com/lcsmas/orchestra/issues/131),
wave D). Earlier sections are untouched.

## What this adds

Every run carries a monotone `coordinator_generation`. An OPS respawn BUMPS it,
and a write (`send` / `ack` / `gate resolve`) carrying an OLDER generation is
stale — the writer is a superseded coordinator, and its write is rejected with a
TYPED error. This formalizes the manual OPS-B → OPS-B2 recovery of waves B/C
(which relied on the old coordinator *choosing* to stop writing).

Behind the same coexistence rule as v1: a NEW `fencing` switch (the FIFTH
mechanism), **COUNTED not FIRED while OFF** — a stale write still lands and the
would-have-fenced event is recorded, so the OFF state is observable. Ships OFF.

| File | What |
|---|---|
| `src/shared/bus-fencing.ts` | The PURE `decideFence` predicate (`pass`/`count`/`reject`). No SQLite/Electron. |
| `src/main/bus.ts` | `coordinatorGeneration` / `runCoordinator` (#222) / `bumpCoordinatorGeneration` / `assertCoordinatorGeneration` / `fencedWrite` / `recordFenceEvent` / `fenceEvents` / `fenceEventCounts` / `StaleGenerationError`; migration `MIGRATIONS[5]` (`runs.coordinator_generation` + `fence_events`). |
| `src/main/bus-runs.ts` | `BusRunRow.coordinator_generation` threaded through `getRun`/`listRuns`/`toRunRow`. |
| `src/shared/bus-switches.ts` | The `fencing` mechanism added to the enum/labels/wire map. |
| `src/cli/bus-verbs.ts` + `src/cli/index.ts` | `fenced(ctx, verb, write)` runs the send/ack/gate-resolve write (and, #204, `run hold|resume`) THROUGH `fencedWrite` (one IMMEDIATE tx, F1); `--generation` / `$ORCHESTRA_COORDINATOR_GENERATION`; `busSwitch(db,runId,'fencing')` read at the boundary. |
| `src/renderer/components/BusPane.tsx` | `data-run-generation` per run. |
| `src/main/bus-run-anchor.ts` | **#166 PRODUCER GATE** `shouldBumpCoordinatorGeneration(anchor, runRowExists)` — pure: bump IFF `anchorIsOrchestrator && wsId===anchorId && runRowExists` (excludes members = never fence the live anchor; excludes first-start = stays gen 0). |
| `src/main/workspaces.ts` | **#166 PRODUCER** `maybeBumpCoordinatorOnReplacement(ws)` (gate → `bumpCoordinatorGeneration`, best-effort D1); the agent-PTY launcher's replacement bump + env plumbing was deleted with it (#233); `buildSdkEnv` plumbs `ORCHESTRA_COORDINATOR_GENERATION` (gen>0 only). The `markPtyRestartPending`/`consumePtyRestartPending` pending-replacement flag and the branch-switch agent `pty:restart` are gone (#232). |
| `src/main/agent-sdk.ts` | **#166** `buildSdkEnv` plumbs `ORCHESTRA_COORDINATOR_GENERATION` (parity); `sdkRestart` bumps on both branches, non-fresh AFTER the mid-turn guard (a refused restart never bumps). |
| `src/main/restart-workspace.ts` + `src/main/api-handlers.ts` | **#166** the SDK restart (`sdkRestart` → `maybeBumpCoordinatorOnReplacement`) is the only coordinator-replacement bump since #232; the PTY restart effect and the toolbar live-PTY restart that marked/consumed a pending flag are gone. |

## Schema — `MIGRATIONS[5]`, `SCHEMA_VERSION 4 → 5`

`ALTER TABLE runs ADD COLUMN coordinator_generation INTEGER NOT NULL DEFAULT 0`
(a constant DEFAULT is legal for `ADD COLUMN`; every existing run backfills to 0)
plus the `fence_events` shadow-trail table. Next free slot after master's 4; the
schema trio #128 → #129 → #130 serializes on `MIGRATIONS`, renumbering at rebase
— never editing a merged migration (the Q-B1 index-collision trap). The C11 gate
(bus-mirror.test.ts) seeds a faithful `from<5` DB by dropping the fence_events
index+table THEN the column, or the re-run throws `duplicate column name`.

## The three-way decision (why `count` ≠ `reject`)

`decideFence(presented, current, fencingOn, writerIsCoordinator)`:
- **no generation presented** → `pass` in EITHER state (the v1 unfenced channel —
  every existing caller — must keep working: coexistence).
- **writer is not the run's coordinator** → `pass`, NO `fence_events` row (#222 — see
  the classification below).
- **presented ≥ current** → `pass` (equal = the live coordinator; above is
  impossible without a bump it performed).
- **presented < current, switch ON** → `reject` (StaleGenerationError).
- **presented < current, switch OFF** → `count` (record a `fence_events` row with
  `fired=0`, and let the write proceed — old channel authoritative).

The count/reject split is the whole point of shadow: a mechanism whose OFF-state
is indistinguishable from the feature being absent cannot be observed before
promotion.

## Coordinator-only fence — which writes are fenced (#222, ledger #224 A6)

Fencing exists to stop a ZOMBIE COORDINATOR. A restart bumps `runs.coordinator_generation`,
but every workspace of the run keeps the generation it was SPAWNED with in
`$ORCHESTRA_COORDINATOR_GENERATION` (plumbed to members too) — so after a coordinator
restart every older member presents a stale number by construction. Pre-#222 that locked
the whole fleet out (field 2026-09-29: reviewer-t11's `ack` + status `send` refused, rc=1).

**Rule.** A write is fenced (`StaleGenerationError` + `fence_events` row) IFF it presents a
generation AND its writer IS the run's coordinator (`actor == runs.coordinator`, read INSIDE
the fence tx by `fencedWrite`) AND `presented < current`. Anything else passes, with no event.

| Write | Fenced? |
|---|---|
| `send` (any kind: dispatch / status / worker_done / question …), `ack`, `gate resolve` by the run's **coordinator** presenting an old generation | **yes** — the #166 guarantee |
| the same three verbs by any **member** of the run (stale env generation) | no — never refused, no shadow event |
| `run hold` / `run resume` (#204) by the run's **coordinator** presenting an old generation | **yes** — verb `run-hold`/`run-resume`, against the first run of `[target, ...ancestors]` the actor coordinates (a zombie ancestor is fenced on ITS OWN run, R1); a member is never fenced (refused by the D7 authority check instead) |
| `check`, `ask`, `token`, `gate open/list` | never — they do not route through `fenced()` (`check` is a read + the reader's own ack; `verbAsk` → `ctx.bus.send` and `gate open` → `openGate` write directly) |
| a write to a run the writer does not coordinate (e.g. OPS `--run <LEAD run>`) | no — the OPS is a member there; its env generation belongs to ITS OWN run (pinned by a CLI arm) |
| run with no `runs` row (`default`) | never (no coordinator to identify) |

**Writer identity** = the CLI handle (`--as`, else `$ORCHESTRA_WS_ID`/`_IDENTITY`) — the same
value stamped as `messages.sender`. The zombie and its successor share ONE ws id, so only the
generation tells them apart. `--as` is a caller-supplied claim: a member passing `--as <coordinator>`
with a stale generation is fenced (fail-closed, pinned by test); a zombie coordinator passing
`--as <member>` escapes — but it could equally unset the env var, so fencing is a safety net
against an ACCIDENTAL zombie, not an auth boundary (unchanged by #222). The comparison is
case-folded + trimmed (`isCoordinatorHandle`), so `--as <UPPERCASE id>` stays fenced. Pre-existing,
unchanged: a zombie can still `ask`, `gate open`, implicit-ack via `check --ack-previous`, and emit the
gate-resolution rewake (none route through `fenced()`). Requires `runs.coordinator` == the coordinator's
ws id (only writer: `bus-run-anchor.ts` `coordinator: anchor.anchorId`); a run created otherwise is unfenced.

## Atomicity — the fence and the write are ONE transaction (review F1)

`fencedWrite(db, input, write)` takes the write as a CLOSURE and runs
read-decide-write inside one `db.transaction(...).immediate()`. Without this, a
separate fence-check then a separate write is a TOCTOU window: `fencedWrite` reads
generation G, a respawn bumps to G+1, the write then lands under the stale gen.
IMMEDIATE takes the write lock up front so no other connection can bump between
the read and the write; the inner `send`/`ack`/`resolveGate` open their own
IMMEDIATE tx (nested as a SAVEPOINT). A rejection throws INSIDE the tx (rolling it
back), so the FIRED `fence_events` row is re-recorded in an autonomous statement
in the catch — the shadow trail survives the rollback. A caller with no
enclosing write (the direct-call unit tests, the read-only pane) omits `write`
and fences-only. This window is INERT on master (nothing bumps generation, switch
OFF) but the atomic form is correct regardless of when bumping ships.

## Why the shadow counter is a bus TABLE, not main memory

#116/#117 keep their counters in main-process memory because those events happen
in-process. A fenced write happens in the CLI's OWN bus connection (the five
verbs write the DB directly), so the only place a CLI-side count survives to the
pane is the bus itself — hence `fence_events`, read by `fenceEventCounts`.

## The typed error

`StaleGenerationError` (name discriminant `'StaleGenerationError'`, carries
`runId`/`presented`/`current`). Fields are assigned explicitly, NOT via
constructor parameter properties — the `node --test --experimental-strip-types`
runner rejects those, and every bus test imports this file. The CLI's `fenced()`
wrapper catches it (via `err.name`, which survives an IPC boundary the prototype
chain does not) and routes it through `fail()` (CliFailure), so a refusal exits
cleanly under Electron (issue #59); any other error is re-thrown.

## D1 — the bus never blocks boot

The fencing read runs on an already-opened `db`: if the bus cannot open,
`openBusForVerb` fails first with a diagnosable ABI sentence, not a stack trace.
`coordinatorGeneration` on an unknown run returns 0 (never throws); a switch read
that throws is treated as OFF (counted, not fired). The pane's generation read is
inside `busSnapshot`'s existing try, so a down/broken bus renders the unavailable
state, not a crash.

## Gates (#128)

```bash
npx tsc --noEmit                                                         # C1
node --test --experimental-strip-types src/shared/bus-fencing.test.ts    #  7 pure
node --test --experimental-strip-types src/main/bus-fencing.test.ts      # 16 real-bus (primitive + fencedWrite + #222 member/coordinator)
node --test --experimental-strip-types src/cli/bus-verbs.test.ts         # +5 VERB-path arms (F2): verbSend/Ack/Gate → fenced → fencedWrite (+ #222 member arm)
node --test --experimental-strip-types src/cli/fencing-members.test.ts    # #222: BUILT CLI vs isolated home — 5 member arms + cross-run OPS→LEAD (fail on unfixed master) + zombie/UPPERCASE/control arms; rebuild the CLI first
node --test --experimental-strip-types src/main/bus-fencing-wiring.test.ts # #166 PRODUCER: pure gate + real-bus replacement flow (arms 1-3)
node --test --experimental-strip-types src/main/wave-run-anchor-wiring.test.ts # #166 source-grep for the bump/env wiring in un-importable modules
node scripts/bus-pane-render-smoke.mjs                                   # T128.2 generation visible
pnpm run test                                                            # in the suite; # skipped must be 0
```

The verb-path arms (F2) drive the SHIPPED verbs, not `fencedWrite` directly, so
they cover the fence-before-write ordering, the `err.name`→`ctx.fail` routing
(issue #59), and the atomic tx (F1). The `bus-verbs.test.ts` ctx builder carries
real `generation`/`fencingOn` — omitting them (a TS2322 invisible because
`.test.ts` is tsc-excluded) made fencing run as a no-op.

Each acceptance arm was shown RED under one mutation (decideFence → always
`pass`; `recordFenceEvent` removed; the ADD COLUMN removed; the error `name`
discriminant broken; the verb-path fence bypassed → the 5 verb arms redden; the
on-rollback fence-event re-record removed → the verbSend `fired=1` assertion
reddens), mutant-string verified live, then GREEN restored.

#222 mutants (in place, CLI rebuilt each time): drop fencing entirely → only the
zombie-coordinator arms redden (member arms stay green); drop the coordinator clause /
hard-code `writerIsCoordinator` / pass `runId` as the actor → the member arms redden;
invert the identity test → both sets redden; compare `actor` to `runId` instead of
`runs.coordinator` → only the unit arms redden (the CLI rig seeds coordinator == run id); exact
`===` instead of case-folded → the UPPERCASE `--as` arms redden; "actor coordinates ANY run" → the
cross-run OPS→LEAD arm reddens.

## Not covered here

The producer is WIRED as of #166 (see the two PRODUCER rows above): every
coordinator-REPLACEMENT relaunch (CLI/#142 restart, toolbar Restart on a live
PTY, branch switch, structured `sdkRestart`) bumps and the successor presents
`$ORCHESTRA_COORDINATOR_GENERATION`; a first start / promote / member relaunch
never bumps. The fleet skill does not yet branch on the `fencing=OFF` notice line
(inert while OFF). The live packaged two-generation refusal through a running app
(the F1b arm) runs post-release (LEAD, wave 7) — the in-repo gate is source-grep
for the un-importable wiring + the real-bus composition in
`bus-fencing-wiring.test.ts`.

---

## Dispatch capability tokens (#129) — a stale completion cannot mask a hung retry

Wave D, bus v2. Each `dispatch` mints a `dcap_<32B>` token; a worker's
`worker_done` completion carries it back, and a completion whose token belongs to
a **superseded or failed** dispatch is rejected — so a hung worker's late answer
cannot mask the retry that replaced it. `worker_done` is the ONLY completion kind
(`CAPABILITY_COMPLETION_KINDS = ['worker_done']`, `src/cli/bus-verbs.ts`);
`status` was removed (#165) — it resolves no dispatch, is the fleet's
highest-volume kind, and gating it made status unusable the moment `capability`
flipped ON. A `status` (and every non-`worker_done` kind) passes untokened even
under capability=ON; a `--cap` on a status is accepted but ignored (attribution).

### Spawn is a dispatch (#435, ADR 0012, spec #431 story 11)

`orchestra workspace spawn --task` records the task as a `dispatch` from the spawner to the new agent, minting its capability, so the child's `worker_done --cap "$(orchestra bus token)"` is accepted with no step from the parent. Written by the HOST in `dispatchSpawnRequest` (`workspaces.ts`) through `src/main/spawn-dispatch.ts` (platform-free, collaborators injected):
- **Order = the guarantee:** `createWorkspace` (the first spawn makes the parent own a run, #434, and starts the child's anchor row) → `recordSpawnDispatch` → agent start, all inside `startAfterDispatch`. The dispatch is in the run the child is a member of = the spawner's own run (`runIdOf` of both must agree, else refused), sender = spawner id, recipient = child id, body = the task verbatim; `send` + `mintCapability` are ONE `db.transaction` (no dispatch without a capability, no orphan row on a failed mint).
- **A failed write** (bus not open, run row missing/closed, mint/throw, spawner not in the store or not the run's owner) starts NO agent and removes the just-created workspace (`deleteWorkspace`); the spawn answers `{ok:false, error:"refusing to spawn: could not record the task as your dispatch (…)…"}`. A throw while gathering the inputs counts as a failed write. A teardown that itself fails answers with `id`/`branch` (kept, STOPPED, no dispatch — the error says not to restart it, delete it). A failed START after a recorded dispatch keeps the child stopped (#227) and the dispatch stays — `orchestra agent restart` re-delivers the task, never a second dispatch.
- **No dispatch:** no `from` (a human click: pinned-Linear, accès mobile), blank task, a sandbox child, and `--detached` (a parentless child is its own mission; a dispatch across unrelated runs is refused anyway, #436). The reply carries `dispatch: {runId, seq}` only when one was written; the CLI prints `Task recorded as your dispatch #<seq> to <id> (run <run>).`.
- **Later dispatch by the parent = the existing supersede rule:** both rows stay in the log, the first capability becomes `superseded`, exactly one stays `active`; a token fetched before is rejected, `orchestra bus token` after the re-dispatch returns the live one (rotate-on-retrieve, #167). Not merged, not a double dispatch.
- **Pre-acked:** the dispatch's read cursor for the child is bumped past it in the SAME transaction (the `ack()` bump, `MAX`), since the child already holds the task as its opening prompt — the wake sweep wakes nobody for it and its first `check` is empty; a LATER parent dispatch has a higher seq and wakes it as usual (pinned). Only for a brand-new child (`preAck`) AND only when no earlier unread mail is visible to it (the cursor is one high-water mark per (run, reader): a bump would hide a broadcast sent before the spawn — then the child is woken and reads both).
- **A start never runs without the dispatch:** `startWorkspaceAgentOnce` calls `ensureOwedDispatch` once the brief is owed — a child with a (live) parent and no dispatch row in its own run OR its parent's run (it may own a run by now — spawn → held → promoted → release must start) gets it written first, in the PARENT's run (no pre-ack: it may hold unread mail), a failed write REFUSES the start (kept child after a failed teardown / a spawn killed between create and write).
- **Owner-child:** a spawned child that itself spawned owns a run of its own (#434), but its capability sits in its coordinator's run. The CLI (`filedWithCoordinator`, `verbToken` in `bus-verbs.ts`; `memberRunForCaller` in `index.ts` reads the store file) files a `worker_done` addressed to the caller's DIRECT coordinator in the coordinator's run (a `status` keeps landing in the sender's own run, the coordinator woken naming it and reads it with `check --run <that run>` — what OPS → LEAD does today, pinned by the #221 E2E / bus-identity tests; LEAD ruling on #435, ledger #443; the generated comms skill §2b says so) (verified against that run's capability + switch, not fenced), and `orchestra bus token` without `--run` falls back to the coordinator's run. An explicit `--run` is honoured as named; mail to a member of the caller's own run stays in its own run; `dispatch`/gates unchanged (#436 judges them on `ownRunId`).
- Not fenced: the host write carries no coordinator generation (like `bus-mirror.ts`); the dispatch rides the spawner's live `/spawn` call.
- Tests: `src/main/spawn-dispatch.test.ts` (BUILT CLI `token`/`send`/`check` vs real bus + store; failure-injection arms) · mutants `test:spawn-dispatch-mutants` (dropped, #265) (spawn-dispatch-mutants.mjs (deleted, #265)).

### Files / symbols (all in `src/main/bus.ts`, `## Dispatch capability tokens` section)

- Migration `MIGRATIONS[6]` (renumbered from 5 at rebase onto #128, which took 5
  for fencing) + `SCHEMA_VERSION` 5→6. Two tables:
  - `dispatch_capabilities(run_id, dispatch_seq PK, token_hash, recipient, state, minted_at, resolved_at)`
    — `state` ∈ `active | superseded | failed`; **only `active` verifies**.
  - `capability_rejections(run_id PK, count)` — the durable shadow counter (C5).
- `hashCapabilityToken` (sha256 hex), `generateCapabilityToken` (`dcap_`+32B),
  `mintCapability` (supersedes the prior active cap for the SAME recipient in the
  same tx, returns the CLEAR token), `verifyCapability` (pure predicate),
  `failCapability`, `supersedeCapabilities`, `countCapabilityReject`,
  `capabilityRejectCount`, `getCapabilityByToken`.
  - **#167:** `getActiveCapabilityForRecipient` (the ONE active cap for
    `(run, recipient)`, or null) and `rotateCapabilityForRecipient` (re-mint that
    cap's token IN PLACE, return the clear token, or null) — back the `orchestra
    token` verb. See "`orchestra bus token`" below.

### The token is NEVER stored/logged/rendered in clear (T129.2)

Only the sha256 **hash** is persisted. The clear token is returned to the
dispatcher's stdout once (`send --type dispatch` prints it on line 2) and travels
back on the completion. `--cap` is extracted BEFORE the body join in
`src/cli/index.ts` so it never lands in `messages.body` — which is what the pane
renders verbatim (`bus-pane.ts toMessage`). There is no column that could carry
the clear token, so the grep-for-a-literal check holds by construction.

### COUNTED-not-FIRED (T129.3, C5) rides the `capability` switch (RULING D1)

The bus-v2 write-path mechanisms gate on their OWN switch (ledger #131 RULING D1: one per mechanism); #129 rides `capability` (OFF in shadow). `verbSend` (`src/cli/bus-verbs.ts`)
verifies a completion's token; an invalid token is **COUNTED always**
(`countCapabilityReject`) but **REJECTED only when `busSwitch(db, runId, 'capability')` is ON**. OFF ⇒ the completion lands as v1, old channel authoritative.
The seam is injected into `BusVerbCtx` as `capabilityEnabled` /
`countCapabilityReject` (index.ts wires them from `busRuns.busSwitch` and
`bus.countCapabilityReject`) so the unit suite drives both ON and OFF.

**FAIL-CLOSED (review F1):** the gate is on the KIND, not on `--cap` presence —
a `worker_done` completion with NO token is as invalid as one with a stale token
(both COUNTED, both REJECTED when ON). Gating on `if (cap && …)` would let a hung
worker bypass the whole mechanism by omitting the flag, which is the exact threat
#129 exists to stop. (Since #165 the gate applies to `worker_done` alone —
`status` is not a completion and never enters the branch.)

**Single-outstanding invariant + neutral message (review F2):** supersede-on-
redispatch enforces ≤1 `active` capability per (run, recipient), so a SECOND
concurrent dispatch to one recipient invalidates the first — including a
legitimate still-running job. Acceptable only under the wave-D "≤1 outstanding
dispatch per recipient" assumption (documented at `mintCapability`); a fan-out of
N concurrent jobs to one recipient is out of scope. The refusal is worded
neutrally ("superseded by a newer dispatch … or marked failed"), not "stale/hung".

**Failed-path caveat (review F3, LEAD ruling pending):** `failCapability` /
`supersedeCapabilities` exist and are unit-tested but have no shipped PRODUCER
yet — the "failed dispatch" half is unwired; supersede-via-redispatch is the live
path. Do not wire a new producer until the §Open-questions Q3 ruling.

### `orchestra bus token` — recipient-side token retrieval, ROTATE-ON-RETRIEVE (#167)

The token minted at dispatch prints to the **dispatcher's** stdout only, and the
DB holds solely its sha256 **hash** (T129.2) — so it is UNRECOVERABLE. Operationally
(canary-6 F-C6-2) this stranded legit workers two ways: a member never received
the relay, or its first token was **superseded** by a re-dispatch mid-task, and it
had NO shipped way to obtain a valid token, so its legitimate `worker_done` was
refused. Interim crutch: OPS manually re-relayed the latest token on every dispatch.

`orchestra bus token` (`verbToken`, `src/cli/bus-verbs.ts`; `case 'token'`,
`src/cli/index.ts`) is the shipped surface. Because the clear token cannot be
re-read from the hash, retrieval **rotates**: `rotateCapabilityForRecipient`
(`src/main/bus.ts`) finds the caller's ONE active cap for `(run, --as handle)`,
generates a fresh `dcap_<32B>`, overwrites `token_hash` **in place** for that same
`dispatch_seq`, and returns the CLEAR token. So nothing durable ever holds a clear
token — T129.2 is FULLY preserved (no new column, no schema/migration change).

- **Surface choice (rule-10 seam):** a NEW verb, NOT a field on `check`'s
  `CheckOutput` — that contract (#123) is shared with #168, and a verb keeps the
  retrieval isolated and explicit. `gate list` was rejected (wrong concept).
- **(a) is solved BY (b):** supersession is UNTOUCHED. A re-dispatch still
  supersedes the old cap (and a stale coordinator's re-dispatch still invalidates —
  fencing #128 gates the dispatch write), which is the mechanism's whole point.
  The member simply runs `orchestra bus token` AFTER a re-dispatch to get the current
  token, and completes with THAT. No supersession-semantics change was needed.
- **C1 core intact:** the pre-rotate token (the dispatcher's copy, or a superseded
  one) stops hashing to the stored value, so a `worker_done` carrying it stays
  REJECTED + COUNTED. `rotate` only ever touches an ALREADY-`active` cap (a
  `state='active'` filter on both the SELECT and the UPDATE) — it never resurrects
  a superseded row, never creates one, never touches state/seq/recipient.
- **Auth model:** the caller identity is `--as` (default `$ORCHESTRA_WS_ID`), same
  as `check`/`ack`. `--as` spoofing is not the threat #129 addresses (stale/
  superseded completions are), so no new auth is added. No active cap → a non-zero
  refusal naming the absence (never a silent empty print a member would `--cap `).
- **CAVEAT (documented):** each call rotates, so an EARLIER retrieved token is
  invalidated by a LATER one. A member retrieves once, immediately before
  `worker_done`; concurrent retrieves race, the loser's token is stale — the same
  ≤1-outstanding-per-recipient assumption the whole mechanism rests on.
- **Fleet token-discipline change:** once this ships the fleet switches from
  "worker_done carries the RELAYED token" to "recipient retrieves via `orchestra
  token`". The manual OPS re-relay crutch is retired.

**Re-dispatch policy (explicit, per #128/#129):** REFRESH-VIA-RETRIEVE, not
no-supersede-until-complete. A re-dispatch to the same recipient supersedes the
prior cap AT THE DISPATCH WRITE (which fencing #128 gates, so a stale coordinator's
re-dispatch STILL invalidates — the mechanism's whole point) and the member obtains
the refreshed token by running `orchestra bus token` again. "Current active cap" is
unambiguous: the single-outstanding invariant (`mintCapability` supersede-on-mint)
guarantees ≤1 `active` cap per (run, recipient), so `getActiveCapabilityForRecipient`
resolves exactly one. A fan-out of N concurrent dispatches to ONE recipient remains
out of scope (same wave-D assumption `mintCapability` documents).

**Four hazards closed (OPS-W7 review, arms in `bus-verbs.test.ts`, each
mutation-verified):**
1. **Single-use / re-retrieve** (`OPS-h1`): retrieve rotates the RELAYED token dead
   (rejects+counts at worker_done); the retrieved token is accepted; a SECOND
   retrieve kills the first retrieved one — the member completes with its LAST
   retrieved token. Mutant: a no-op rotate (hash unchanged) reddens it.
2. **Supersession via re-dispatch** (`acceptance 1` + `OPS-h4`): after a re-dispatch
   `token` returns the NEW cap; the pre-re-dispatch token rejects+counts; rotate
   never resurrects the superseded row. Mutant: drop the `state='active'` filter.
3. **Recipient-scoping** (`OPS-h3`): another reader's `token` never returns/reveals
   this recipient's cap (negative arm), and never rotates it. Mutant: a rotate that
   ignores the caller recipient reddens it.
4. **Stale-coordinator re-dispatch still invalidates** (`OPS-h4`): supersession is
   driven by the fencing-gated dispatch WRITE, not by retrieval — positive arm.

### The `capability` switch + pane listing (RULING D1)

`capability` is a 5th `BusMechanism` in `src/shared/bus-switches.ts` (camel key ==
snake wire, no remap), appended to `BUS_MECHANISMS` / `DEFAULT_BUS_SWITCHES` /
`BUS_MECHANISM_LABEL` / the wire map. Growing the enum is additive/store-safe
(`run_flags.flags` is JSON read back by builds that know more mechanisms). It
auto-appears in the startup notice (`busSwitchNoticeLines` iterates the list) and
the settings toggles (`BusSwitchSettings` iterates the list). It is NOT wired into
`orchestra bus status` switch-STATE (ledger #131 Q2: the shared
`BusDivergenceReport` is touched by #128/#129/#130 and must not be edited by
three tickets concurrently — one coordinated owner if the LEAD wants it there).
The capability REJECTION tally is surfaced in the PANE via `BusSnapshot`'s
additive `capabilityRejections` field (read directly from `capability_rejections`
in `bus-pane.ts busSnapshot`, rendered under "Shadow divergence") — the pane
listing that satisfies D1 without touching #116's frozen report.

### The `dockerRelay` switch (#291, wave G)

`dockerRelay` is the 9th `BusMechanism` (`src/shared/bus-switches.ts`; wire `docker_relay` — snake wire / camel key, like `ask_gate`). It gates ONE thing: whether
the member's keeper hosts the Docker relay that stamps `orchestra.ws` / `orchestra.run` on every container it creates (`session-keeper.md` → Docker relay).
Default OFF; frozen onto `run_flags.flags` at run creation; **no schema migration** (`flags` is the JSON object a later build reads back — additive, store-safe).
Read at session start by `src/main/docker-relay-switch.ts` (`busSwitch(db, runId, 'docker_relay')` against the member's `$ORCHESTRA_RUN_ID`). Like `pause` it is not
"the bus is authoritative", so `busSwitchNoticeLines` has its own wording (ON: your docker goes through a relay, don't override `DOCKER_HOST`; OFF: used directly).
Auto-appears in `orchestra bus status` flags and the Settings toggles (`BusSwitchSettings` description added). Mid-run flips never reach a running run (the freeze).

### The `memoryCap` switch (#320, wave H)

`memoryCap` is the 10th `BusMechanism` (wire `memory_cap` — snake wire / camel key). It gates ONE thing: whether a FLEET MEMBER's keeper is launched in its own kernel memory scope with a hard limit (the Plafond mémoire — `session-keeper.md` → Plafond mémoire).
**Live default ON since #324** (the packaged Q11 canary PASSED, ledger #329 — the LAST, separate commit of `memhog-canary-impl-h3-324`: `LIVE_SWITCH_DEFAULTS.memoryCap`, revert that commit alone to undo); `DEFAULT_BUS_SWITCHES.memoryCap` stays OFF (the safe fallback: a throwing reader, no run row, bus down — NOT a store.json that fails to parse, which loads empty and reads the live defaults). **Runs ALREADY open keep their frozen value** — a row frozen before the flip (or a key missing on it) reads OFF forever (`normalizeSwitches`), so their members keep launching UNCAPPED; only a run created after the flip freezes ON. **The AUTOMATIC mission re-freeze never touches `memoryCap`** (LEAD Q17 option A): the D1b wave-boundary re-freeze (a NEW OPS launched under a LEAD mission, `bus-run-anchor.ts`) takes every live setting EXCEPT the keys in `WAVE_REFREEZE_KEEPS_FROZEN` (`src/shared/bus-switches.ts`, today `memoryCap`), which keep the value the mission froze at creation — an already-open LEAD mission is never capped under its running fleet by its next OPS launch. The EXPLICIT `orchestra run refreeze` (`refreezeMissionRun`, no keep list) applies the live value of every key, `memoryCap` included: that is how an operator opts an open mission in. An OPS/vague row is never re-frozen at all, and `memoryCap` is not in `ONE_SWITCH_REFREEZABLE` either. Only a run created after the flip freezes the live default; the first member launched under an OPS that has no row yet creates that row from the live default (a new run). A session already started keeps what it started with (the switch is read at each session START). A human's choice (Settings → Switches, OFF) wins over the default. Frozen onto `run_flags.flags` at run creation; no schema migration. Read at each session START by `src/main/memory-cap-switch.ts` (`busSwitch(db, runId, 'memory_cap')` against the member's `$ORCHESTRA_RUN_ID`); the LEVELS (`capSoftGb`/`capHardGb`)
are NOT frozen — they come from the Garde mémoire settings at that moment. Not "the bus is authoritative": `busSwitchNoticeLines` has its own wording. `orchestra bus status` shows the switch row (frozen / live) AND a `memory cap:` line with the levels
and the live member-scope count. In `ONE_SWITCH_REFREEZABLE` since #379 (a paused vague may `orchestra run refreeze --only memory_cap`, like `docker_relay`).

### Gates

```bash
npx tsc --noEmit                                                    # C1
node --test --experimental-strip-types src/main/bus.test.ts        # helper + migration-from-4
node --test --experimental-strip-types src/cli/bus-verbs.test.ts   # CLI seam + COUNTED-not-FIRED
```

Mutation arms shown RED live: `verbSend` reject clause forced off (T129.1
must-FAIL goes red), `verifyCapability` `state==='active'` → `!=null` (supersede
test red), `countCapabilityReject` call dropped (T129.3 counter red).

**#167 mutation arms** (`bus.test.ts` + `bus-verbs.test.ts`), each verified to
redden its named arm: `rotateCapabilityForRecipient` returns null unconditionally
→ acceptance 1/2/3 + refusal-control red; drop the `state='active'` filter (rotate
targets a superseded row) → acceptance 1 (the discriminator) red; `verbToken`
erroneously calls `countCapabilityReject` → acceptance 1 + 3 (counter) red. The
runtime half (shipped `dist-electron/cli.js` under an isolated `ORCHESTRA_HOME`,
never the live bus) proves `token` rotates on each call and refuses with rc=1 when
no active cap exists.

---

# Liveness v2 — the PROGRESS bound (#127, hung mid-tool-call)

Appended by #127 (ledger [#131](https://github.com/lcsmas/orchestra/issues/131)),
wave D. Earlier sections untouched. **No migration** — reuses the `escalation`
kind and `send`, exactly like #120.

## The gap it closes

#120's `running` guard skips a member with a turn in flight UNCONDITIONALLY — the
anti-trap that keeps an 8-min build alive. But a session HUNG mid-tool-call
(a `pretool` fired, no `posttool`/`stop` ever follows) is `running: true` FOREVER
with its activity clock frozen at the call start, so #120 skips it too: the exact
#90 wedge class (process alive, status stuck running, no result, no exit) is
invisible to the staleness bound. #127 adds a **per-tool-class progress ceiling**
INSIDE the `running` guard: a running member whose in-flight tool call has blown
its ceiling with ZERO progress escalates like any other stall.

## Bound on PROGRESS, not elapsed (wave-8 lesson) — the dead-vs-slow trap

`hungCall` (`src/shared/bus-liveness.ts`) scans a member's `inFlightTools` LIST
and returns the MOST-OVERDUE call — one whose `now - startedAt >=` its
per-tool-class ceiling — or `null` when every in-flight call is under its ceiling
(alive). Progress is PER-CALL via **list membership**, not the shared activity
clock: a call is removed from the list only by ITS OWN `posttool` (keyed on
`toolUseId`), so a call still in the list has provably made no progress. This is
the review-127 F1 fix (see below) — the earlier single-slot design read the
global `lastActivityAt`, which a fast parallel call's posttool advances, and so
masked a hung sibling.

`toolClassCeilingMs(tool)`: `Bash` → `BASH_TOOL_CEILING_MS` (600s, matching the
Bash tool's OWN `timeout` cap enforced by the `claude` binary — a healthy Bash
call always produces a result at/before 600s); everything else (MCP `mcp__*`,
browser, WebFetch/WebSearch, custom, unknown/legacy-null) → `UNCAPPED_TOOL_CEILING_MS`
(30 min, a conservative UNBASELINED floor — these have no built-in cap and may
legitimately run long). Naming Bash explicitly keeps a NEW tool safe by default.
Each call is judged against ITS OWN class ceiling, so a hung Bash and a
legitimately-long MCP call are separated correctly side by side.

## review-127 F1 — PARALLEL tool calls (the load-bearing correctness fix)

An assistant turn issues N `tool_use` blocks at once. The first cut tracked ONE
in-flight call per workspace (`Map<wsId, InFlightTool>`), so a fast Bash call's
`posttool` cleared the whole slot and a hung MCP call beside it went untracked →
never escalated = the exact #90 wedge #127 exists to catch. The fix: a LIST keyed
by `toolUseId`. `noteToolEnd(wsId, toolUseId)` removes exactly the matching call
(an id-less legacy-hook posttool falls back to FIFO over the id-less cohort only);
a hung sibling stays. `toolUseId` is threaded end to end: the SDK path passes
`ev.toolUseId` (on both `tool-use`/`tool-result` AgentEvents); the spool hook
mines `tool_use_id` from the PreToolUse/PostToolUse payload into the jsonl line,
and `events-spool.ts` reads it. A turn BOUNDARY — turn-end
(`stop`/`stopfail`/`notify`/`session`) AND **turn-START (`submit`, #199)** —
`clearInFlightTools` drops all calls: a call cannot span a turn boundary, so any
entry surviving a boundary is a phantom whose `posttool` (or whose turn's `stop`)
was DROPPED. **#199: the turn-START clear is what fixes the false "hung mid-call"
escalation** — a dropped `posttool` whose turn's `stop` was also lost (the
coalesced-wake amplifier keeps the member `running` across turns) strands a Bash
that ages past its 600s ceiling and false-escalates against a healthy member
(wave 198, 7× incl. seq 1711 — escalated as "hung 10m" 5s before a `#187 DONE`).
A genuinely hung mid-call turn never reaches a new `submit` (it is stuck), so the
ceiling still catches it (#108 Q16 preserved). **review-199 F1 (history):** a PARKED
prompt (`sdkSend` queued behind a running turn) and a keeper REATTACH drove a `submit` MID-turn, which must
NOT clear (it would wipe a live tool of the running turn and mask a genuine hang), so `applyAgentEvent`
carried a `queuedSubmit` flag. Its only producer was the SDK-side status drive, deleted by #233 — **#378
removed the flag**: every `submit` is a real boundary (UserPromptSubmit fires at a real prompt submission)
and the arm clears unconditionally. Residual accepted-gap (N1): a phantom persists until
the NEXT genuine boundary if the member stays `running` via coalesced wakes.

## #199 residual (T6b) — a call can END without PostToolUse

The v0.5.295 residual (verifier `ca4268dd`, 17:04:07Z, ledger #198 D19) was NOT a
coalesced wake: a coalesced wake emits no event at all (`coalesceWakeOrderInto`
path in agent-sdk.ts), and the phantom was born INSIDE the running turn. The
cause, measured on CLI 2.1.284 and in the field (15/15 `hung mid-call` rows had an
`is_error` Bash at T-(600..720)s): the per-call END events of a tool call are

| Call outcome | Hook events the CLI fires | Spool line (since T6b) |
|---|---|---|
| success | PreToolUse, PostToolUse, PostToolBatch | `pretool`, `posttool`, `toolbatch` |
| failure (non-zero exit, tool error, interrupt) | PreToolUse, **PostToolUseFailure**, PostToolBatch | `pretool`, `posttool`, `toolbatch` |
| denied (hook / permission / canUseTool) | PreToolUse, PostToolBatch only | `pretool`, `toolbatch` |
| genuinely hung | PreToolUse only (its batch never resolves) | `pretool` → escalates |

Orchestra wired PostToolUse only, so a failed or denied call stayed in flight
until the turn ended. `installOrchestraHooks` now wires `POSTTOOL_HOOK_EVENTS`
(PostToolUse + PostToolUseFailure → `posttool`) and PostToolBatch → `toolbatch`;
`applyAgentEvent`'s `toolbatch` arm calls `noteToolBatchEnd` (removes exactly the
listed ids — never clear-all, a subagent's batch resolves while the parent's Agent
call runs; never FIFO). The batch also repairs a mis-mined per-call id (a WebSearch
`tool_response` nests `"tool_use_id":"srvtoolu_…"` before the real one). The
batch ids are mined with `grep -oE`: the per-call `${payload#*"tool_use_id"}`
expansion is O(n²) — the CLI logged `Slow PostToolUse hooks` up to 46.9 s on an
Edit of a big file (NOT fixed here; reported on ledger #198).
Rig: `scripts/e2e-liveness-failed-call.sh` (real installer → real hook script →
real spool reader → real `applyAgentEvent` → tracker → `decideEscalation`;
`SUBJECT_REPO=<tree>` drives another tree, `REAL_CLI=1` adds two arms on the real
`claude` CLI).

## The two existing bounds this complements (MEASURED, not assumed)

- **#90 turn-gate watchdog** (`session-watchdog.ts` `TICK_MS = 60_000`;
  `session-wedge.ts` `GATE_SILENCE_RELEASE_MS = 10min`): a 60s-poll, 10-min
  SDK-stream progress bound that RELEASES a stranded gate (or recycles the
  session). Covers structured sessions with `turnGate` held AND `queuedCount > 0`.
  It self-heals; it does NOT escalate to a coordinator, and a hung call with an
  EMPTY queue (`queuedCount <= 0`) is refused. #127 fills both gaps: a
  coordinator-visible escalation, keyed on a per-tool ceiling, with no queue
  requirement.
- **Bash 600s cap** (the SDK Bash TOOL's own `timeout` max, external): a Bash call
  self-terminates ≤600s → a posttool = progress, so it can't masquerade as hung
  past its cap. `agent-sdk.ts:2696 BASH_TIMEOUT_MS = 5min` is a DIFFERENT bound
  (the composer's `!command` bash-MODE cap), not the agent's Bash tool.

## How the in-flight calls are tracked — REUSED chokepoint, no new probe

`hibernation-activity.ts` (the dependency-free leaf that already holds
`lastActivity`) gains a `Map<wsId, InFlightTool[]>` + `noteToolStart`/
`noteToolEnd`/`clearInFlightTools`/`getInFlightTools`. Fed from the SAME
`applyAgentEvent` switch (`activity.ts`): `pretool` → `noteToolStart(id, tool,
toolUseId)` (appends), `posttool` → `noteToolEnd(id, toolUseId, tool)` (removes
exactly that call by id; when the path carries no id — the REMOTE/sandbox wire
and the legacy hook — the tool NAME scopes an id-less FIFO so a fast call cannot
clear a hung call of a DIFFERENT tool, review-127 F3), and **both turn boundaries
— `submit` (turn START, #199) AND `stop`/`stopfail`/`notify`/`session` (turn END)
→ `clearInFlightTools`**. The roster (`index.ts`) reads `getInFlightTools(ws.id)`
into `LivenessMember.inFlightTools`.

| File | #127 change |
|---|---|
| `src/main/hibernation-activity.ts` | `InFlightTool[]` tracker keyed by toolUseId + `noteToolStart`/`noteToolEnd`/`clearInFlightTools`/`getInFlightTools`; `forgetHibernationActivity` clears it. |
| `src/main/agent-sdk.ts` | (history) the SDK-side status drive threaded `ev.toolUseId` and (#199) `queuedSubmit`; deleted by #233 — no SDK-side producer remains (the `queuedSubmit` parameter itself went in #378). |
| `src/main/events-spool.ts` + hook (`workspaces.ts`) | hook mines `tool_use_id` into the jsonl; spool reads `toolUseId` and passes it to `applyAgentEvent`. |
| `src/main/activity.ts` | `applyAgentEvent(id, event, tool, transcript?, crons?, toolUseId?)`; calls start/end at pretool/posttool and `clearInFlightTools` at turn-END (`stop`/`stopfail`/`notify`/`session`) and at turn-START (`submit`, #199) — always (the review-199 F1 `queuedSubmit` gate left with its only producer, #378). |
| `src/main/liveness-dropped-posttool.test.ts` | **NEW (#199)**: drives a dropped-posttool + new-turn spool through the real tracker into the real policy (must-FAIL: phantom Bash escalates); the genuine-hang and healthy controls; source-checks pinning the unconditional submit-arm clear and the absence of `queuedSubmit`/`stopReason` parameters (#378; the mid-turn-submit arm and the producer-wiring pin went with the deleted status drive, #233). |
| `src/shared/bus-liveness.ts` | `toolClassCeilingMs`, `hungCallForMs`, `resolveStall` (shared dedup/switch, extracted so the staleness & hung paths keep ONE copy), `hungCallEscalationBody`, `InFlightToolState`; `decideEscalation`'s `running` guard now checks the progress bound. |
| `src/main/bus-liveness.ts` | roster carries `inFlightTools` (list); the hung-call body + log wording; `writeEscalation` takes the hung tool. |
| `src/shared/bus-liveness.test.ts` | pure tests: ceiling, hung, build-alive, **F1 parallel-hang + most-overdue**, boundary `>=`, switch-OFF count, dedup, body. |
| `src/main/bus-liveness.test.ts` | real-bus tests: T127.1 both arms, **F1 parallel-hang end-to-end**, T127.3 counted-not-fired. |
| `src/main/liveness-failed-call.test.ts` | **T6b**: the REAL hook script (extracted from workspaces.ts) on CLI-shaped PostToolUseFailure/PostToolBatch payloads → tracker → policy: failed, failed-with-long-sibling, denied, mis-mined WebSearch, genuine hang, subagent batch keeps the parent, no-FIFO, linear 2 MB batch; source pins on the installer wiring + `HOOKS_VERSION` + the `toolbatch` arm. |
| `scripts/e2e-liveness-failed-call.{mjs,sh}` | **T6b** real-module rig (see the #199 residual section). |
| `src/main/hibernation-activity.test.ts` | **NEW — tracker-level (review-127 F2)**: the produce-from-events seam; F1 regression (fast sibling posttool does not clear a hung parallel call), **F3 remote id-less cross-tool masking**, tool-name FIFO, no-op-match, clear-all. |

## COUNTED-not-FIRED while `liveness=OFF` (T127.3, C5)

The hung-call escalation flows through the SAME switch gate as #120's staleness
escalation (`resolveStall`): switch OFF → `count` (shadow counter increments, no
row reaches the coordinator); the old channels stay authoritative. Its test asserts
BOTH zero rows AND `counters.counted >= 1`.

## Not covered here (NOT-VERIFIED)

- No live packaged run drives a REAL hung MCP/browser call through a running app;
  the rig injects `inFlightTools` + a fake clock (same posture as #120's sweep rig).
  C6 (packaged boot) is verifier-owned; #127 adds no schema, so boot risk is nil.
- The MCP/browser ceiling (30 min) is UNBASELINED — no fleet distribution of
  longest legitimate uncapped-tool durations — chosen as a conservative floor.
- Commit-as-progress is NOT read (a git call per member per sweep is a cost); a
  real tool call emits a `posttool` (progress) so the activity clock already
  covers it. A tool that silently makes git progress while emitting no lifecycle
  event would only be caught at the ceiling — acceptable, and the safe direction.
- **REMOTE/sandbox path (review-127 F3): the wire (`EventFrame`) carries a tool
  NAME but no tool_use_id**, so remote calls use the id-less tool-name-scoped
  FIFO. This closes the CROSS-tool masking (a fast Bash cannot clear a hung MCP
  call). **Precise residual (review-127 F3-sharpened): on the REMOTE (id-less)
  path, a SAME-TOOL parallel hang masks the HUNG call specifically.** The id-less
  posttool removes the OLDEST same-tool call, and a hung call IS the oldest
  (longest in-flight), so a fast sibling's posttool drops the hung call's OWN
  escalation while the fast one lingers. Remote-only, same-tool-only; cross-tool
  is closed; NOT a regression (no pre-#127 hang detection existed). The honest fix
  is a tool_use_id on the sandbox wire — a protocol change out of #127 scope,
  **deferred to [#132](https://github.com/lcsmas/orchestra/issues/132)** (LEAD
  ruling D3(a), ledger #131 §Decisions): "Sandbox wire: carry toolUseId on remote
  tool events so progress-liveness can attribute a hung call". Remote agents are
  shadow/OFF in this wave, so it is COUNTED-not-fired regardless.

---

## Mutation receipts (#130, bus v2) — `src/main/bus-receipts.ts`

Per-message idempotency for the CLI mutations `send` / `ack` / `gate resolve`,
keyed on `(run_id, caller_fingerprint, request_id)`. v1's ack is BATCH-granular
(one ack closes a whole lot), so a retried mutation had no per-message idempotency
key — a re-run shell one-liner, a keeper replay or a network blip could
double-send or double-resolve. The receipt makes a retry a NO-OP returning the
ORIGINAL receipt.

- **Table `mutation_receipts`** — `bus.ts` migration **index 7** (after #128's
  fencing=5 and #129's capability=6; `migrate()` applies BY INDEX, so a reused
  number silently skips this SQL — the wave-B trap). Composite
  `PRIMARY KEY (run_id, caller_fingerprint, request_id)` is the whole correctness
  primitive: a retry hits the PK (`INSERT OR IGNORE`), so at most one row per
  (run, caller, request). **`run_id` is IN the key** (review #130 F1): the
  fingerprint is the caller's stable ws-id, so a key without run_id would collide
  across runs — the same handle + request_id in a different run would short-circuit
  to the wrong run's receipt. `mutation` (`send|ack|gate_resolve`) + `receipt`
  (JSON of the original return) + `created_at`.
- **`withReceipt(db, {callerFingerprint, requestId, mutation, runId, switchOn}, exec)`**
  — one transaction: lookup by the full key → a cross-verb reuse REFUSES (shape
  mismatch) BEFORE counting (so a rollback leaves no counter skew, review #130 F3);
  else COUNT the retry; if `switchOn`, return the stored receipt and DON'T run
  `exec` (FIRED); if `!switchOn`, run `exec` (v1); if absent, run `exec`, store,
  `recorded++`. Nested `.immediate()` inside `ack`/`resolveGate`/`fencedWrite`'s
  own transaction is savepoint-safe (measured, better-sqlite3@11.10.0).
- **COUNTED-not-FIRED (coexistence):** while the `receipts` switch is OFF the row
  is still RECORDED (the shadow count) but the short-circuit does NOT fire — the
  mutation re-executes, two identical `--request-id` sends → two rows (v1). Only
  ON does a replay short-circuit. Same choice `mirror_records` makes.
- **CLI wiring** (`bus-verbs.ts`): `send`/`ack`/`gate resolve` take `--request-id`;
  `runMutation()`/`runMutationOutcome()` engage the receipt ONLY when a key is
  supplied (absent = v1, byte-identical to pre-#130). Gated on the dedicated
  **`receipts`** switch (`RECEIPT_SWITCH`, ledger #131 ruling **D1** — a per-feature
  switch, NOT `delivery`), read off the run's FROZEN flags via `busSwitch`. On a
  dispatch REPLAY the send is composed OUTERMOST around #128's `fenced` and #129's
  mint is SKIPPED (`!sent.replayed`) so it does not re-hit the capability PK.
- **Counters** `busReceiptCounters()` = `{recorded, countedReplays, firedReplays}`
  for the shadow-observation deliverable (module-global, like bus-liveness).

Gates: `src/main/bus-receipts.test.ts` (core, incl. the F1 two-run arm + T130.4
from-6→v7 migration in `bus.test.ts`) + the `#130` block in
`src/cli/bus-verbs.test.ts` (CLI path, both switch arms + the dispatch-replay
seam). Each acceptance arm shown RED under one mutation (short-circuit re-runs
exec; PK drops request_id; PK drops run_id → cross-run collision; switch gate
always-fires; runMutation ignores request-id; migration index collision;
drop `!sent.replayed` → re-mint PK throw), then GREEN restored.

---

# Run lifecycle at the NEAREST-ORCHESTRATOR anchor + `ORCHESTRA_RUN_ID` (#134)

Appended by #134 (ledger [#135](https://github.com/lcsmas/orchestra/issues/135),
LEAD ruling **D1/D1a/D1b**). This is the ticket that made the #118 switch/freeze
machinery **actually reach production** — before it, `startRun` had zero callers,
so no `runs` row was ever created, every `busSwitch(runId, …)` read all-OFF, and
the freeze was vacuous.

## The gap it closed (the reproduced defect at `ba3da60`)

- `startRun` had NO production caller — only `scripts/*` rigs.
- `ORCHESTRA_RUN_ID` appeared only in `workspaces.ts` **comments**, never in
  `extraEnv`; the CLI's `resolveBusIdentity` resolved `default` for every member,
  and the mirror fell back to a per-boot `host-…`.
- `setWakeRoster` hardcoded `runId:'default'`; `setWakeSwitchReader` /
  `setAskGateSwitchReader` were never wired → `() => false` for every run.

## The anchor is the NEAREST ORCHESTRATOR (D1 — NOT the tree root)

> **#440 note:** "promoted" / "the capability flag" in this section and the paragraph above are HISTORICAL (#134 era). Since #434/#440 an OPS is a workspace with a parent that owns a run (`ownsRun`, set at its first spawn) — there is no promote verb and no flag; `orchestra workspace whoami` prints the role by position.

The topology is LEAD (long-lived orchestrator) → OPS (promoted worktree, one per
wave) → members. If the anchor were the tree root, every wave would freeze on the
LEAD's lifetime run — no per-wave flip. So `resolveWaveRunId(ws)` =
`runIdOf(ws, store.getWorkspace)` (`src/shared/run-position.ts`, pure, #432; `wave-run-id.ts` delegates):
`ws` if it `coordinates` (kind `'orchestrator'` OR the capability flag — an OPS
is a *promoted worktree*, so NEVER key on kind alone), else the first
coordinating ancestor, else `ws` (a plain standalone spawn is its own run).
`parentOrchestratorId` gives the OPS's `parent_run_id` = the LEAD's run → **nested
LEAD→OPS = two run rows.** `walkToRootId` is retained for tree-root callers but is
NOT the run anchor.

**#221 — a run-less PLAIN parent gets a mission run when it spawns a child** (written "promotes" before #440 — historic wording; a promote is now a first spawn / an attach). A
hand-made LEAD that was never promoted has no orchestrator and no run, so its promoted
OPS used to become a ROOT mission (LEAD→OPS mail refused by #155 — the LEAD's run has no
row; OPS→LEAD landed in a run the LEAD is never woken for). `parentRunOf`
(`run-position.ts`; `parentRunTarget` in `wave-run-id.ts` delegates) now resolves the child's `parent_run_id` as: first ancestor that is an
orchestrator **or already anchors a run row** (`parentOrchestratorId(ws, lookup,
anchorsRun)`), else the DIRECT parent when it resolves (`implicit`). `computeAnchorInfo`
(`bus-run-anchor.ts`, pure — `resolveAnchorInfo` in `workspaces.ts` delegates with the
store lookup + `runAnchorProbe`) carries that as `parentRunId` + `parentRunImplicit`, and
`maybeStartRunAtAnchor` starts the parent's MISSION row (coordinator = the parent, live
switches frozen) BEFORE the child's row (a parent-start failure aborts before the child →
no dangling pointer). The parent is NOT an orchestrator: its record, `canOrchestrate`,
sentinel and `resolveWaveRunId` (= itself) are untouched. Idempotent (`startRun` is
INSERT-OR-IGNORE; a 2nd child reaches the row via the run-anchoring walk); an orchestrator
parent, a run-anchoring parent, a plain member of an OPS, a top-level or dangling-parent
promote are unchanged. No schema change. Existing root-mission OPS rows are NOT migrated.

**#221 F1 (RETIRED by #441) — the plain-own-anchor exemption is gone.** The P4 gate used to skip a
**plain own-anchor** (`isPlainOwnAnchor`) for a sender without a bus route, and its mirrored row
was not filed in the parent's own run (`mirrorWouldWake`). Since every agent has a run and the
old channel is closed (#441, `shared/message-channel-gate.ts`: `message` WITHOUT `--emergency`
is refused for EVERY target and prints the equivalent `orchestra bus send --type status --to <id>
'<text>'`), `isPlainOwnAnchor`, `senderHasBusRoute` and `mirrorWouldWake` no longer exist; an
`--emergency` poke stays the PRE-#441 poke — text into the reader's session and NOTHING on the bus
(#441-fu: `dispatchMessageRequest` no longer calls `mirrorDispatch`; a stranger's emergency must not
become a `dispatch` row in the target's run, #436). `bus-mirror.ts` and its counters remain for a
caller that hands it a row, with no `host-<ts>` fallback run (no run → no row, counted `missed`).
The refusal echoes the FULL trimmed text and quotes the id (`equivalentSendCommand`). Mutants `test:old-channel-closed-mutants` (dropped, #265), rig `pnpm run test:old-channel-closed`.
(b) The reverse, parent→plain-child `send`, would have been accepted into a run the child
never reads; `/resolveHandle` now carries each workspace's wave `runId` (the CLI computes
it from `store.json` when the app is down) and `send` / `ask --to` / `gate open --to` all
canonicalize the handle and pass `toRunId` → `assertRecipientReachable` treats a row-less
recipient with `toRunId === to` (own anchor, nobody's member) like an anchored one:
unreachable → loud refusal naming `orchestra bus message`. A member (`toRunId ≠ to`), a legacy
orchestrator a child run points at, `--to human`, and an older app (no `runId`) are not
judged. Each verb names ITSELF in its unknown/ambiguous-handle refusal
(`resolveHandle(raw, candidates, verb)`). **Sandbox:** the in-container hook socket forwards
no `/resolveHandle` and there is no store, so `send`, `ask --to` and `gate open --to` all
refuse "matches no workspace" (MEASURED on master: only `send` did — `ask`/`gate open` parked
a row in the in-container bus nobody reads); `--to human` still works. ACCEPTED GAPS (first review round): a
plain P with a #221 row re-parented under an orchestrator collapses into that run (its OPS
children leave the related set); a demoted ex-orchestrator intermediate with a stale row
wins the walk (and its P4 gate opens); the field root-mission OPS row is not repaired
(a live-bus write is the LEAD's call).

## Where the run starts — `maybeStartRunAtAnchor` (`src/main/bus-run-anchor.ts`)

`startBusRunAndWriteNotice` (the workspace-creation / promote chokepoints in `workspaces.ts`; the agent-PTY launcher that
once also called it was deleted, #233) resolves `resolveAnchorInfo(ws)` = `{ anchorId, anchorIsOrchestrator,
parentRunId }` ONCE and calls `maybeStartRunAtAnchor(deps, anchor)`:

- **Fires when a workspace BECOMES an orchestrator** (spawn-as-orchestrator: the
  anchor is itself) AND **lazily** when a MEMBER launches under a pre-existing
  orchestrator whose row is missing (a LEAD/OPS promoted before this shipped). **#433:** a
  TOP-LEVEL workspace (no resolvable parent — `isParentless`: none set, or a dangling link) also owns a run from
  birth: `AnchorInfo.anchorOwnsRun = anchorIsOrchestrator || (anchorId===ws.id && isParentless)` is the gate
  `maybeStartRunAtAnchor` checks (a MISSION row, coordinator = itself, switches frozen from the live set). A plain
  workspace WITH a parent still gets NO row (its run is #434). `shouldBumpCoordinatorGeneration` is unchanged
  (keys on `anchorIsOrchestrator`).
- **App-start migration (#433).** `startRunsForParentless(deps, nodes, lookup)` (`bus-run-anchor.ts`, pure) starts the
  mission of every parentless node without a row — it never touches a session or the store, and never re-freezes
  (a parentless anchor has `parentRunId` null). `startRunsForParentlessWorkspaces()` (`workspaces.ts`) feeds it the live
  store minus archived and sandbox workspaces and refreshes each started workspace's worktree notice (only when the
  directory exists); `index.ts` calls it right after the bus opens (gated on `store.loadedFromDisk`) and BEFORE the hook
  server, i.e. before any session starts. A running session keeps its baked `ORCHESTRA_RUN_ID` (= its own id) and reaches
  the new row with no restart.
  The sweep also rewrites every live worktree's notice (an old "anchors no run" file is wiped). **Session start:**
  `buildSdkEnv` awaits `ensureTopLevelRun(ws)` (`workspaces.ts`) before it sets `ORCHESTRA_RUN_ID`, so a workspace that became
  top-level after creation (detach, unarchive, parent deleted, sandbox eject) gets its mission at its next start — it uses the
  top-level-only `startRunsForParentless([ws])`, never `maybeStartRunAtAnchor` (which would refreeze a parent mission). The
  top-level rule itself is `isTopLevel` in `src/shared/run-position.ts` (#432's single module).
- ~~`/promote` also called it via `startRunForPromoted`~~ — removed with promote/demote (#440): an OPS's own row is created at its agent's FIRST SPAWN (`ensureParentOwnsRun` → `maybeStartRunAtAnchor`, #434), not at a role switch.
- **Idempotent, freeze-once (F1):** `startRun` is INSERT-OR-IGNORE on the `runs`
  row existence; a `getRun` short-circuit skips the INSERT when the row exists.
- **`kind`** = `'mission'` for a top-level orchestrator (parentRunId null),
  `'vague'` for a nested one — the discriminator `refreezeRun` gates on.
- **D1b mission re-freeze:** when a NEW nested (OPS) run is created,
  `refreezeRun(db, parentRunId, live, WAVE_REFREEZE_KEEPS_FROZEN)` UPDATEs the parent **mission** row's flags
  to the current live switches EXCEPT the keys in `WAVE_REFREEZE_KEEPS_FROZEN` (today `memoryCap`, #324 Q17-A: they keep the
  value the mission froze — in BOTH directions, so a mission frozen ON also stays ON when a human later turns the switch OFF;
  only the explicit `orchestra run refreeze` = `refreezeMissionRun`, which passes no keep list, propagates either way)
  (SQL WHERE `kind='mission'` — the guard, so an OPS/member row is NEVER re-frozen). A mission row whose stored flags lack
  the key (frozen before the switch existed) reads OFF through `normalizeSwitches` and is re-frozen with `memoryCap:false`. Wave-boundary only (new-nested-run), never on
  a member spawn that merely reads an existing OPS row. Keeps the LEAD's own plain
  children tracking the latest flip while preserving F1 for OPS/member rows.
- **D1 — never blocks a spawn:** `getBus()` null / `startRun` throw are caught,
  logged, return null; the spawn proceeds all-OFF.

## Run close — a run closes with its coordinator (#437, ADR 0012)

`runs.closed_at` (v1 column, never written before #437) is the one marker. **Close:** archiving or deleting the workspace that is
a run's `coordinator` sets it (`closeRunsCoordinatedBy`, `src/main/bus-run-close.ts` — platform-free; wired in `workspaces.ts`
`closeRunsOf` at `archiveWorkspace` / `deleteWorkspace` / `deleteWorkspaces` / `pruneOrphanedWorkspaces`; see `workspaces.md`). Idempotent,
first closing time kept; the frozen switches and history are untouched.
**Refusal (CLI, `src/cli/bus-verbs.ts` `assertRunsOpen`):** `send`, `ask`, `gate open` and `gate resolve` fail BEFORE any write when the run
they act in (sender's `ORCHESTRA_RUN_ID`), the recipient's run (`toRunId` from `/resolveHandle`) or the recipient-as-run is closed:
`closedRunRefusalMessage` names the run and says "Nothing was written" (refused, not parked — the bus row counts do not move). `check` /
`ack` are never refused (reading old mail). Internal host producers (`sendBus` escalations, Relance, gate re-wake) are NOT guarded — they
address live agents through the workspace's own run. A member whose coordinator was closed keeps its baked run id until it restarts, so ITS
mail is refused naming the closed run; after a delete the restart gives it its own mission (the #433 sweep / `ensureTopLevelRun` see the
closed row, `INSERT OR IGNORE` leaves exactly one).
**Unarchive = REOPEN the same run** (`reopenRunsCoordinatedBy`; DECISION, ledger #443): the run's id is its coordinator's workspace id and
members' baked `ORCHESTRA_RUN_ID`, unread mail, cursors and frozen switches all key on it — a fresh run would strand all of that and could not
reuse the id. A DELETE is permanent (the id never returns). `reconcileRunClosure` (app start) + `ensureRunOpen` (session start) keep
"closed ⇔ coordinator archived or gone" true after a dropped write; at the first start of this build it closes the ~40 runs of long-gone
coordinators.
**Enumerators that skip a closed run:** `liveFleetRuns` (memory Pause candidates, memory alert, container window), `readPendingReaders`
(`bus-wake.ts`: no wake for mail or a gate sitting in a closed run), `sweepBusLiveness` (members of a closed run), the Pause carrier reads
`activePauseCarriers` / `softPausingCarriers` / `autoPausedRuns` / `memoryPausedRuns`, `memory-cap-view` (already filtered `closedAt`).
`orchestra bus status` prints `closed: CLOSED since …` (`runStatusView.closedAt`); the pane already rendered `closed`. NOT filtered: the
Pause CHAIN walks (`pauseChain`, `ancestorRunIds`) — a live child under a closed paused ancestor is a #438 question.
Tests: `src/main/bus-run-close.test.ts` (built CLI vs real bus + store.json; real enumerators); mutants `test:run-close-mutants` (dropped, #265)
(33, each guard removed → red; the archive/delete/unarchive call sites are source-pinned only — `workspaces.ts` cannot load under `node --test`).

## The FLAT-mission gap and the admin refreeze (`orchestra run refreeze`, #156)

D1b re-freezes a mission ONLY at a wave boundary — a NEW nested (OPS) run created
under it. A **FLAT orchestrator** (plain children only, never a promoted sub-OPS)
crosses that boundary NEVER, so its mission stays frozen at its first anchor
forever and can never pick up a later switch flip (live: the bloc2 orchestrator
`36773f53` froze all-OFF and could not adopt promoted delivery+wake). #156 adds the
explicit operator path:

- **CLI:** `orchestra run refreeze [--run <id>]` — resolves the run (`--run` >
  `$ORCHESTRA_RUN_ID` > `default`, same as `bus-status`) and hits the `/runRefreeze`
  socket route. Refrozen → prints the flag table + exit 0; every refusal exits
  non-zero with a diagnosable line (no stack). (`src/cli/index.ts` `case 'run'`;
  arg/outcome contract in `src/cli/run-refreeze-args.test.ts`.)
- **Store side (`dispatchRunRefreezeRequest`, `src/main/workspaces.ts`):** lives in
  main, NOT the store-less CLI, because the live-child gate needs the store's
  liveness probes — the bus cannot see a plain child's turn state. The mission run
  id **is** its coordinator ws id, so its children are `collectWorkspaceTree(runId)`
  minus the root; `hasLiveChild = anyChildLive(childIds, sdkSessionLive)` — a child is
  live only as an SDK session since #233 (no agent PTY exists; the old `isRunning`
  disjunct was the #111 PTY-only blind spot and left with the PTY). The
  predicate lives in the platform-free **`anyChildLive`
  (`src/shared/refreeze-liveness.ts`)** so a test drives the REAL predicate — a
  literal-into-the-pure-fn arm can't (REVIEW-156 MED, gate 4)
  (`src/shared/refreeze-liveness.test.ts`).
- **The gate (`refreezeMissionRun`, `src/main/bus-runs.ts`):** a typed outcome —
  `no-run` | `not-mission` (re-asserts `refreezeRun`'s `kind='mission'` guard with a
  reason) | `live-child` (refused mid-turn, the freeze invariant) | `refrozen` |
  `no-flags`. It calls **only** `refreezeRun` (a pure UPDATE), so **#134 F1 holds —
  never a late insert**; a mission with no `run_flags` row is `no-flags`, not a late
  freeze (reads all-OFF, coexistence-safe).
- **Gates:** `bus-runs.test.ts` T156.1–T156.4 drive the shipped `refreezeMissionRun`
  with mutation-proven must-fail twins (each arm reddens under its own mutation);
  `refreeze-liveness.test.ts` drives the REAL `anyChildLive` predicate (the
  live-child WIRING) — a structured no-PTY child reddens when the `sdkSessionLive`
  disjunct is dropped while the PTY arm stays green; `bus-run-anchor.test.ts` `#156`
  documents the flat-mission gap D1b leaves and that the refreeze closes it.
- **One switch on a PAUSED run (`--only docker_relay|memory_cap`, 2026-10-07; `memoryCap` added by #379/ADR 0008):** `refreezeOneSwitch`
  (`bus-runs.ts`) moves ONE allow-listed key (`ONE_SWITCH_REFREEZABLE` = `dockerRelay`, `memoryCap` —
  each read only when a member's session STARTS) to its live value on a mission OR vague row, refused unless
  `activePauseFor(run)` is set and no workspace of the run's tree (coordinator included)
  is live mid-turn; every other key stays byte-identical, no late insert. Lets a vague
  frozen before the relay existed adopt it at the next session start. Gates:
  `bus-runs.test.ts` "one-switch:" arms (5 mutants red), `run-refreeze-args.test.ts`.

## The plumbing (`src/main/index.ts`, beside `startBusWake()`)

- `extraEnv.ORCHESTRA_RUN_ID = anchor.anchorId` (the nearest-orchestrator run).
- `setWakeRoster` maps `runId: resolveWaveRunId(ws)` — each reader keyed on its
  **innermost** run (D1a roster side; was `'default'`). The liveness roster
  already used `resolveWaveRunId`.
- `setWakeSwitchReader` / `setAskGateSwitchReader` →
  `(runId) => { const db = getBus(); return db ? busSwitch(db, runId, 'wake'|'ask_gate') : false; }`.

## `orchestra bus status` (#134 addition, read-only)

`/busStatus` accepts the CLI's resolved `runId` and returns `displayRunId` +
`frozenFlags` (`runFlags(db, runId)`) + `liveFlags` (`getLiveSwitches()`),
serialized JSON. The CLI prints the run it resolved (`--run` > `$ORCHESTRA_RUN_ID`;
**no fallback — #433 removed the `default` sentinel**, a call naming no run is refused with `NO_RUN_MESSAGE`), **never** the main process's `host-…` mirror id, plus a
frozen-vs-live flag table (WIRE names). No write path. `runExists` (#206) tells a
missing run row apart from a run frozen OFF (`runFlags` reads both as all-OFF): the
CLI then prints "no such run (no row in the bus 'runs' table)" and `—` in the frozen column (#433: no "standalone" wording; a lone top-level workspace has a row, so it prints its run with the frozen switches). `runStatusView` (`bus-runs.ts`) also returns `heldAt`/`heldBy` (#204): a HELD run prints `hold: HELD since <iso> by <holder>`; not held prints nothing.

**`memory:` line (#285).** `/busStatus` also returns `memoryGuard` (the host-wide `MemoryGuardSnapshot`, `src/main/memory-guard.ts`) and the
CLI prints one line from it after `bus:` — `memory: 12.3 GB available · admission open (holds below 6.0 GB) · memory Pause none (due below
3.0 GB)`, or `admission HELD since <iso> (episode N; reopens above 7.0 GB)` / `memory Pause IN EFFECT since <iso>` / `toggle OFF`
(`formatMemoryGuardLine`, shared). Not run-scoped; absent from an older app → no line. Held starts (#286) get their own line right after it — `held starts: N held for memory, release order — <label> (spawn|restart[, coordinator], since <iso>) → …`
(`formatHeldStartsLine`, shared; fed by `/busStatus` `heldStarts`; absent when nothing is held). **`containers:` line (#293):** `containers: 3 attributed (<label> ×N · <MB>, …) · M unmeasured · K unattributed (<names>) — never touched` (`formatContainersLine`, fed by `/busStatus` `containers` + `containerLabels` = the LAST resource-monitor tick's accounting; `not sampled yet` / `Docker unavailable — not measured` / `last Docker pass is too old` are honest states, `N Docker daemon(s) did not answer` marks a partial outage; absent from an older app). Map: [resources.md](resources.md) § Memory guard.

## D1a-bis BIDIRECTIONAL innermost-run wake routing (OQ2 ruling A, wake-side)

The store-less CLI writes mail with the SENDER's run (unchanged; a socket
round-trip was rejected). The innermost-run decision lives in the wake sweep
(main, store-aware), and is BIDIRECTIONAL (D1a-bis):

- **`readPendingReaders` widens to RELATED runs** (`getRelatedRunIds`, bus-runs.ts
  — own ∪ every ANCESTOR up `parent_run_id` ∪ every DESCENDANT down, with a depth
  map): a reader is pending for mail addressed EXACTLY to it (never a null
  broadcast) in its own run OR any related run. An OPS→LEAD digest sits in the OPS
  DESCENDANT run; a LEAD→OPS ruling sits in the LEAD ANCESTOR run — both are now
  seen. A null-recipient broadcast stays own-run only (never pulled across), and
  in its own run it excludes its own sender (`AND sender != ?`, #168).
- **The wake switch is read for the GOVERNING run = the INNERMOST = the DEEPER of
  (mail run, reader run)** (`ReaderPendingState.switchRunId`, by the depth map):
  upward mail (OPS→LEAD) → the mail's (OPS) run governs; downward mail (LEAD→OPS)
  → the reader's (OPS) run governs. `pendingRunId` separately carries the run the
  mail SITS in (the retrieval + ack run). Gates (askGate) are own-run only.
- **The wake ORDER names the runs (D2, rules OQ3):** `buildWakeOrder(runIds)`
  (`src/shared/bus-wake.ts`) emits the header + one `orchestra bus check --run <r>`
  line per run with pending mail for the reader (`ReaderPendingState.pendingRunIds`,
  the full own∪related set). `isWakeOrder`/`wakeOrderRuns` recognize/extract the
  shape. `deliverWake(reader, order)` carries it. The reader runs EXACTLY those
  checks and acks each; `check`/`ack`/cursor stay per-run (one lot = one run), a
  plain `check` = own run. Without the `--run` a reader woken for cross-run mail
  would check its own run, find nothing, and loop forever (the OQ3 defect). The
  fleet-skill `wake=ON` wording lives in `~/.claude` (LEAD owns it), not this repo.

Mutation-verified (`src/main/bus-wake-run-switch.test.ts`): a switch read pinned
to the reader's run reddens the UPWARD fire arms; pinned to the mail's run reddens
the DOWNWARD fire arms; dropping the widening reddens "woken at all"; and the
ROUND-TRIP arm drives fire→check(mail run)→ack→pending-clears→not-re-woken, with
an own-run-retrieval must-FAIL that shows the permanent loop as RED.

## Gates

- `src/main/wave-run-id.test.ts` — `nearestOrchestratorId` (member→OPS not LEAD;
  capability-flag anchor; standalone→self; broken link; cycle) + `parentOrchestratorId`
  (OPS→LEAD; LEAD→null; skip-plain-wrapper). A tree-root mutant reddens 4 arms.
- `src/main/bus-run-anchor.test.ts` — G3 row-created-at-anchor (+ must-FAIL noop
  `startRun` → ABSENT), G5 member anchors on OPS + lazy-creates it (+ nearest≠tree-root
  control), G4-D1 member anchored on OPS not LEAD, **G4b** mission re-freeze at wave
  boundary (+ no-refreeze control ⇒ stale) and OPS-row byte-identity across a member
  spawn (F1), D1 null/throwing bus, idempotence; **#433:** a parentless plain workspace starts a MISSION row
  (a plain child none, a dangling-parent workspace is top-level) + the `startRunsForParentless` sweep arms.
- `src/main/bus-top-level-run.test.ts` (**#433**) — the real run-start + sweep over a real bus and a real `store.json`
  (read by the CLI's own `offlineWaveNodes`), plus the BUILT CLI: a run-less top-level `send` is refused → after the sweep
  the SAME baked env sends; the sweep touches no store bytes and re-freezes nothing; no env + no `--run` is refused on
  `send`/`run hold`/`bus-status`, `--run default` is an unknown run; `bus-status` against a stub app socket whose reply is
  the real `busStatusRunView` prints the lone workspace's run + frozen switches. Guard-removed mutants:
  top-level-run-mutants.mjs (deleted, #265) (`test:top-level-run-mutants` (dropped, #265), 14 mutants M01, M03–M15 — M02 retired as equivalent since #434 —, byte-exact restore).
- `src/main/bus-wake-run-switch.test.ts` — G7 the REAL accessor fires a frozen-ON
  run, COUNTS a frozen-OFF run, unwired-accessor arm reproduces the master defect.
- `src/main/bus-parent-run.test.ts` (**#221**) — the REAL `computeAnchorInfo` +
  `maybeStartRunAtAnchor` + `startRun` on a real bus, plus the BUILT CLI `send`/`check`
  and the real `sweepBusWake` in an isolated `ORCHESTRA_HOME`: promote under a run-less
  parent → mission+vague; run-anchoring ancestor above a plain intermediate; unchanged
  arms (orchestrator/run-anchoring/member/top-level/dangling); idempotence; D1 (down bus,
  throwing start/read); LEAD↔OPS mail+wake in BOTH directions with the OLD topology
  (master primitives) as the failing control. (the #171/#221 promote-refresh rig drove the removed promote verb; retired by #440.)
- `src/main/wave-run-anchor-wiring.test.ts` — source guards for the un-importable
  seams; `resolveWaveRunId` uses `runIdOf` not `walkToRootId`; no promote dispatcher / `startRunForPromoted` left (#440); roster mutant `'default'` reddens.
- `scripts/verify-bus-status-cli.mjs` — REAL built CLI over a fake socket: G8 wave
  run id not `host-…` (+ must-FAIL) + frozen-vs-live table.
- **G4a (D1a-bis bidirectional wake routing)** — `src/main/bus-wake-run-switch.test.ts`:
  UPWARD (OPS→LEAD digest) fired/counted; DOWNWARD (LEAD→OPS ruling) fired/counted;
  a reader's-run-switch mutant reddens the upward fire arms, a mail's-run-switch
  mutant reddens the downward ones, drop-widening reddens woken-at-all; and the
  ROUND-TRIP arm (fire→check mail run→ack→not-re-woken) with an own-run-retrieval
  must-FAIL showing the loop. All verified live.
- **G9** packaged boot + spawn-notice under real Electron — owned by VERIFY-F.

`workspaces.ts` is un-importable under `node --test` (its `./platform`
dir-import), so the seam decision is pure exports (`nearestOrchestratorId` /
`parentOrchestratorId`, wave-run-id.ts) and the effect is a platform-free function
(`maybeStartRunAtAnchor`) the integration test drives for real — never a
re-implementation.

---

# Delivery core: recipient canonicalization + the shared predicate (#144)

The first canary with `delivery=ON`/`wake=ON` (ledger #143 §Canary) found three
delivery defects. All three are fixed here; none rewrites existing rows (canary
data), and `bus-status` now FLAGS the bad rows so an operator can see them.

## 1. `send` canonicalizes `--to` to a FULL workspace id

The fleet types the 8-char handle (`orchestra bus send --to 0a5c25bb …`). Pre-#144
the bus stored `recipient='0a5c25bb'`, but the wake predicate and `check` compare
against the reader's **full uuid**, so the row never matched and the OPS was never
woken (rows 444–448). Full-uuid probes (443, 450) woke it in ~40 s — the path
worked only with full ids.

`send` now resolves `--to` (full id / 8-char prefix / workspace **name**) to the
full id BEFORE any row is written. **The bus never stores a short handle.**

| Piece | Where |
|---|---|
| Pure resolver (rules, ambiguity/unknown refusals) | `src/cli/resolve-handle.ts` `resolveHandle()` |
| Candidate fetch — socket up | `src/main/hooks-server.ts` `/resolveHandle` → `dispatchResolveHandleRequest` (`src/main/workspaces.ts`) |
| Candidate fetch — app DOWN | `src/cli/index.ts` `offlineHandleCandidates()` reads `appStoreFile()` — `<ORCHESTRA_HOME>/userData/orchestra/store.json` only when ORCHESTRA_HOME is set, else the app's default `~/.config/orchestra/orchestra/store.json` (shares `readOfflineRecords` with `offlineWaveNodes`) |
| Wired into the verb | `src/cli/index.ts` `send` case → `canonicalizeRecipientOrFail()` before `verbSend` |

**The offline-path trap:** the app relocates userData to `<ORCHESTRA_HOME>/userData` via
`app.setPath` ONLY when ORCHESTRA_HOME is set and NOT in CLI mode (`src/main/index.ts`), so
`app.getPath('userData')` is the WRONG source from inside the CLI — and in a DEFAULT install (no
ORCHESTRA_HOME) the app's store is Electron's default `~/.config/orchestra/orchestra/store.json`, not
`~/.orchestra/userData` (a stale file there). The offline reader derives the path itself
(`appStoreFile()`, the app's own rule), matching what the running app writes. An unreadable store yields `[]` → the send is
REFUSED (never a silent short-handle land).

Resolution precedence (most specific first): exact id → exact name → id prefix.
Ambiguous (two ids share a prefix, or two workspaces share a name) or unknown →
`fail()` (rc≠0) naming the candidates. A full id wins even when it is a prefix of
a longer id.

**Known adjacent gap (follow-up, NOT fixed here):** `orchestra bus message <handle>`
has the SAME short-handle miss (`message 0524718f` fails, the full id works) —
#144's scope is `send`/`check`/mirror/`bus-status`, so the message path is left
for a follow-up. The resolver is reusable there.

## 2. `check` is recipient-scoped by ONE shared predicate

Pre-#144 `check()` (`src/main/bus.ts`) built the lot from EVERY message in the run
above the reader's cursor with **no recipient filter**, so any reader could
consume any run's mail. It now filters by `ownRunRecipientSql()` — the reader's
own run: `recipient = reader OR (recipient IS NULL AND sender != reader)`.

**#168 — a sender's own broadcast is scoped OUT for itself.** The NULL-recipient
(broadcast) branch now carries `AND sender != ?`: a broadcast wakes/delivers to
every reader EXCEPT its own sender. Before, an agent whose protocol is "status
broadcast after each wake" self-looped — its own broadcast pended for it → wake →
serve → status → new broadcast → re-wake, ≥8 cycles, one turn each, zero external
mail (canary-6 rows 539→549). A DIRECTED self-note (`recipient = reader`) is on
the `recipient = ?` branch, NOT the NULL branch, so it is deliberately UNCHANGED
(still wakes/delivers) — only broadcast-includes-its-own-sender is excluded. The
fragment now binds the reader TWICE (`recipient = ?`, `sender != ?`); every call
site binds it accordingly (`check`'s two lot queries, `readPendingReaders`'s lot
+ pendingRunSet queries). Applied to BOTH the fresh-take and replay queries, so a
redelivered lot stays byte-identical.

**The predicate is ONE function, referenced at both call sites** — the classic
guard/consumer drift bug is that `check`'s scope and the wake predicate's scope
diverge (so #168's exclusion lands in ONE place and cannot drift, the #158
F-R158-1 same-lookup-two-sites precedent). `ownRunRecipientSql(alias?)` /
`relatedRunRecipientSql(alias?)` live in `src/main/bus.ts`; `check()` uses
`ownRunRecipientSql()`, and `readPendingReaders` (`src/main/bus-wake.ts`) uses
`ownRunRecipientSql('m')` + `relatedRunRecipientSql('m')`. There is no second copy
of the clause. A source-binding test (`bus.test.ts`) reddens if either file
re-inlines it; the exact fragment string is asserted in the #144 shared-predicate
test. #168 arms: `bus-wake.test.ts` (sender not self-pending, OTHER still woken,
≥3 sweeps, directed-self unchanged) + `bus.test.ts` check-parity.

## 3. The mirror lands in the parties' resolved run

`mirrorDispatch` (`src/main/bus-mirror.ts`) took its run id from the MAIN
process's env (`ORCHESTRA_RUN_ID`, absent → per-boot `host-…`), so every mirrored
row went to `host-…` (row 451), invisible to any party's `check`. It now accepts
an optional `runId` — the PARTIES' resolved run — set by the caller
(`dispatchMessageRequest` in `workspaces.ts` resolves the RECIPIENT's wave run via
`resolveWaveRunId`). Absent → the `host-…` fallback, unchanged. **Only the ROW's
run moves; the divergence ledger stays keyed on `mirrorRunId()`** (its frozen
#123 contract) — this redirects where a party's `check` finds the row, not the
aggregate counters.

## 4. `bus-status` flags short/invalid recipients

`badRecipientRows(db)` (`src/main/bus.ts`) returns every message whose recipient
is non-null and NOT a full workspace id (`isFullWorkspaceId`,
`src/shared/types.ts` — a v4 UUID test). `/busStatus` returns `badRecipientCount`
+ a capped `badRecipients` sample; `orchestra bus status` prints a WARNING block
when the count is > 0 (`printBadRecipients`, `src/cli/index.ts`), quiet on a clean
bus. No existing row is rewritten — the canary rows are left as evidence.

## Gates (#144)

- **G3** canonicalize — `src/cli/resolve-handle.test.ts` (8-char→full, name→full,
  ambiguous/unknown refused) + `src/cli/canonicalize-recipient.test.ts` (the
  offline store path). must-FAIL: dropping a resolver tier refuses / lands raw.
- **G4** shared predicate — `bus.test.ts` #144 arms (check recipient-scoped;
  replay byte-identical; the ONE-shared-function source binding). must-FAIL:
  dropping the filter folds another reader's mail into the lot.
- **G5** mirror — `bus-mirror.test.ts` #144 G5 (supplied runId → parties' run;
  absent → host fallback). must-FAIL: ignore `input.runId` → row lands `host-…`.
- **G6** CANARY REPLAY (packaged app) — owned with VERIFY-G: a member `send --to
  <8-char-OPS>` wakes its reader within one sweep; unfixed build never wakes.
- **G7** bus-status — `bus.test.ts` `badRecipientRows` flags a seeded short row,
  quiet on a clean bus. must-FAIL: invert the id test → the short row is missed.
- **The CANARY at the predicate layer** — `bus-wake.test.ts` #144: a short-handle
  recipient never wakes the full-id reader; the full id does (same command,
  positive + negative arm).

---

# `send` refuses an UNANCHORED run (#155)

The first canary with `delivery=ON`/`wake=ON` also produced ledger #152 F-C4-2b:
a ship agent sent with `$ORCHESTRA_RUN_ID=<its own ws id>` (a brief env error),
the CLI ACCEPTED it, and seq 793 landed under a `run_id` with **no row in
`runs`**. That mail is ORPHANED: `busSwitch(<unknown run>, 'wake')` safe-defaults
OFF (#123 F1), so the recipient is never woken, and the row is invisible to every
run-scoped `check` — only a reader who already knows the phantom id can retrieve
it. The v1 schema comment (`bus.ts` `MIGRATIONS[1]`) predicted this exact
"parallel universe of messages no reader is checking".

## The gate

`orchestra bus send` now REFUSES a `run_id` absent from `runs`, in the `send` case of
`src/cli/index.ts` — **after** `openBusForVerb()` (it needs the db) and **before**
`verbSend`, so no row is ever written on refusal. It reads existence via
`runExists` (surfaced from `openBusForVerb`, backed by `bus-runs.ts` `getRun`
returning null for an unknown run) and fails with `unknownRunRefusalMessage`
(`src/cli/bus-verbs.ts`), which **names the remedy**: `orchestra agent restart` to
re-derive the anchor, or correct/unset `$ORCHESTRA_RUN_ID` / pass `--run`.

**#496: `check --run <no runs row>` is refused too** (`unknownRunReadRefusalMessage`, same `runExists`): a read of a non-run used to return an empty batch = "nothing pending" (a handoff summary's run NAME hid a verdict for 23 min). The handoff opening now names the real run id + pending runs — `session-keeper.md` § Bus frame; rig `src/cli/handoff-verdict-interleave.test.ts`.

**#433: there is no `default` sentinel any more** (it was exempted here, `id.runId !== DEFAULT_RUN_ID`). A send naming
no run (no `--run`, no `$ORCHESTRA_RUN_ID`) is refused before any bus opens with `NO_RUN_MESSAGE`
(`resolveRunId` / `busIdentityOrFail`, `src/cli/bus-verbs.ts` / `index.ts`); `--run default` is just a run with no row and
hits this gate. The admin verbs (`run hold|resume|pause|release|refreeze|status`, `bus-status`) resolve their target
through `runOrFail` with the same refusal; `resolveBusIdentity` returns null when either the run or the handle is
missing, `resolveBusHandle` gives the handle alone (the `confirm` verbs key on the caller's roster, not a run id).
The two boot log lines (`bus-wake: started`, `bus-liveness: started`) no longer read a `'default'` run (#441):
they print `switch ON|OFF in N of M open run(s)` from `countOpenRuns` / `openRunSwitchCount` (`bus-runs.ts`),
each run read by its own frozen flag; the session-watchdog's default run resolver is `runIdOf` (the real run).

## Two INDEPENDENT pre-send gates, no clobber

This is a NEW gate, distinct from #142's stale-marker refusal. They run in order
and neither clobbers the other:

| Gate | Fires from | When | Message |
|---|---|---|---|
| ~~#142 `refuseIfStaleRun()`~~ | **removed by #460** (the marker file and its guard are gone; a keyed session is answered by the host) | — | — |
| #155 run-existence | the opened bus (`runExists`), after openBusForVerb | `run_id` has no `runs` row (#433: `default` is no longer exempt) | `unknownRunRefusalMessage` |
| #175 → **#436** recipient routing | `routeMail()` in `bus-verbs.ts`, inside send/ask/gate-open, before any write | the recipient's run (`toRunId`, else `--to` when it anchors a row) is NOT related to the send run (`getRelatedRunIds(recipientRun)` ∌ send run): `status`/`question` are FILED IN THE RECIPIENT'S RUN; `dispatch`, a gate and every other kind are refused; a recipient run with no row is refused | inline, names the reason + the `status`/`ask` way through |

The #142 marker gate short-circuits first, so a stale + unanchored workspace sees
#142's message, never #155's.

The #175 guard was the WRITE-side mirror of the READ predicate; **#436 turns its refusal into routing** (see "Mail between agents
with no common ancestry (#436)" below). What survives from #175: the related-run test itself (`getRelatedRunIds` — the same set `check`'s
widening and the wake sweep use), `--to human` exempt (#161 all-runs surface), and the refusal of a recipient run that has no row.

## Gates (#155)

`src/cli/send-unknown-run.test.ts` drives the BUILT `dist-electron/cli.js send`
end-to-end against a REAL bus in an isolated `ORCHESTRA_HOME`+`HOME`, and reads
`messages` back to prove no row landed on refusal (the gate is wired in
`index.ts`, not `verbSend`, so the `bus-verbs.test.ts` unit rig — which stubs
`busSwitch` and never opens a real bus — cannot reach it). No skip under
`pnpm run test`: node_modules better-sqlite3 loads at the runner's system-node
ABI. Arms:
- **must-FAIL** — unknown uuid run → refused, remedy named, 0 rows. Mutation-
  proven: removing the gate makes it rc 0 with 1 orphaned row (reddens ONLY this
  arm).
- valid anchored run (seeded via the shipped `startRun`) → accepted, 1 row.
- `default` (env unset) and explicit `--run default` → exempt, accepted.
- #142 stale-marker still refuses first (its message, not #155's) even with a
  valid run → 0 rows.

## Session identity resolved by the HOST per CLI call (#379, ADR 0008)

**The rule.** A bus verb no longer trusts the run / coordinator generation baked into its env at session start. Each local session carries a unique
`ORCHESTRA_SESSION_KEY`; on every bus call the CLI sends `{id: <workspace id>, key}` to the host's `/identity` route and the host answers the workspace's
CURRENT run + generation — **only to the key of its live session**, so a replaced session is refused (#128 kept). A promotion therefore takes effect at the
agent's next CLI call, in the same turn, with no restart (before: #171 — promote restarted the idle session, or marked a working one `bus-run-stale` and refused its sends).

| Piece | Where |
|---|---|
| Key minted per session START (local only; never for a sandbox) and put in the CLI env | `agent-sdk.ts` `ensureSessionInner` (`const sessionKey = remote ? undefined : mintSessionKey()`) → `buildSdkEnv(ws, { sessionKey })`. `buildSdkEnv` first DELETES any inherited `ORCHESTRA_SESSION_KEY` (Orchestra launched from an agent shell would hand a child another workspace's key); the probe / `/status` / `!cmd` callers pass no key. |
| Key becomes the LIVE one at a FRESH spawn only | `keeper-client.ts` `makeKeeperSpawn(…, beforeFreshSpawn)`: called right before the `spawn` frame of a fresh CLI (a throw fails that start loudly), **never on an attach** — an attach keeps the surviving CLI's own key (its hash is persisted). |
| Registry — hash at rest | `src/main/session-identity.ts` `createSessionKeyRegistry`: `<ORCHESTRA_HOME>/session-keys.json` (0600, tmp+rename, `{wsId: {sha256, issuedAt}}` — never the key; deliberately NOT a Workspace field: records are broadcast and spread-copied, a stale copy would revert the hash). Wiring + the three removal paths (`forgetSessionKey`): `session-identity-host.ts`, `workspaces.ts`. |
| The service | `resolveSessionIdentity` (pure over injected deps — **no Electron / store / bus import**, pinned by `session-identity-binding.test.ts`: it is on the #137 seam inventory as pure Node). Route `/identity` in `hooks-server.ts` (the host socket, not Electron IPC). Replies: `{ok, runId, generation|null}` · `{ok:false, code:'superseded'}` (an entry exists, wrong key) · `{ok:false, code:'unregistered'}` (no entry: the host cannot vouch). The key never appears in a reply or a log line (the registration logs the workspace id only). **Revoked at the coordinator bump** (`workspaces.ts` `maybeBumpCoordinatorOnReplacement` → `forgetSessionKey`, same tick): the replaced coordinator's key reads `unregistered` from then on, so it keeps its baked generation and the DB fence rejects it — without that, `/identity` handed it the NEW generation until the successor's spawn (unbounded after `restart --fresh`). A generation read that fails (bus down) also answers `unregistered`, never an unfenced `ok` (production wires the pure fail-closed `busGenerationReader`, pinned by the binding test). The registry reads own properties only (`Object.hasOwn`). |
| CLI side | `src/shared/session-identity.ts` `resolveHostIdentity` / `identityEnv`; `src/cli/index.ts` `settleHostIdentity()` (before the verb `switch`, for `HOST_IDENTITY_VERBS` = send/check/ack/ask/token/gate/run/bus-status; 3 s timeout) and `liveEnv()` — every former `process.env.ORCHESTRA_RUN_ID` / `…_COORDINATOR_GENERATION` read goes through it (pinned: a raw read is a failing test). A host answer overrides BOTH baked values (host `generation:null` = unfenced; never a live run with a frozen generation). **`superseded` refuses every identity verb** — `check`/`ack`/`token` included (a zombie must not eat the live session's mail). |
| Host side of a move / first spawn (was "of promote" before #440) | `workspaces.ts` `reconcileRunAfterReparent`: a LIVE session (or a keeper-DETACHED CLI — `readTrackedKeeperPid` alive, app restarted and not yet reattached) whose workspace has a registered key (`hasSessionKey`) → `decideReparentAction` → `host-resolved` (`shared/reparent-run.ts`): notice rewritten, **marker file only** (`writeStaleRunMarkerFile`), **no restart, no `busRunStale` pane state**; reported as `hostResolved` (promote/attach/detach/demote/adopt results; the CLI prints "new run in effect at the next CLI call"). A keyless live session (pre-#379 keeper) keeps the old restart / mark-stale path; a cold one stays notice-only. |

**NO FALLBACK (#460, ADR 0008 note).** A caller with no session key (a human's shell, sandbox) reads its own env. A KEYED session whose host does not answer (after `ensureHostd` started the daemon — `hostd.md`; a hung host → 3 s), answers `{}` (an app older than #379) or says `unregistered` is REFUSED with `HostCannotVouchError` → `refused: …` before any bus opens — `send`, `check`, `ack` alike. The `.orchestra/bus-run-stale` marker is no longer written or read.

**Consumers beyond the bus verbs.** `orchestra fanout acceptance freeze` (#515 M1) and `orchestra fanout review` / `state set --run-decision` (#588: `resolveCaller` in `src/shared/fanout-caller.ts`, hooks-cli-socket.md § fanout review) take the host's `ok` as the ONLY proof of the caller — `ORCHESTRA_WS_ID` alone is forgeable (measured).

**Not covered / accepted.** (0) Identity stays caller-asserted: `--as <coordinator>` from a member with a key gets the host's CURRENT generation (it passes the fence where master's stale env generation was rejected) — a member was never fenced without an env generation, `--generation`/`--as` flags already bypassed it, and the CLI writes `bus.sqlite` directly: the key is a fence against honest zombies, not an auth boundary. (1) Session-start-only effects still follow the OLD run until a restart: the Docker relay's `orchestra.run` label and the memory-cap decision of a
promoted member — `refreeze --only memory_cap` (paused vague) is the explicit lever. (2) A pre-#379 keeper-surviving CLI has no key (env fallback until its next fresh spawn).
(3) If the registry file is lost/corrupt every keyed CLI reads `unregistered` and falls back (degraded, never wrongly refused). (4) Same-uid processes can read a sibling's
`/proc/<pid>/environ`: the key is secret from Orchestra's channels (peers, whoami, spool, logs, store, bus), not from the OS user — the same property as every env secret here.

**Gates.** `src/main/session-identity.test.ts` (registry + service: superseding, hash at rest, 0600, atomic, failed write changes nothing, cross-workspace) · `src/shared/session-identity.test.ts`
(CLI resolution + marker guard) · `src/cli/bus-identity.test.ts` (the BUILT CLI vs a fake host on a real unix socket; `ORCHESTRA_TEST_CLI=<master cli.js>` is the must-FAIL run: 8/14 red on master)
· `src/main/session-identity-binding.test.ts` (source pins) · the promote-refresh rig arms H1–H8 (RETIRED by #440 — it drove the removed promote verb; a port to `attach` is tracked in the #442 stale-rig sweep; the 9 mutants it also killed keep their unit killers) ·
`scripts/e2e-keeper-session-key.mjs` (real keeper daemon: register-before-CLI, attach keeps, fresh replaces, failing registration blocks the spawn; `pnpm run test:session-key-keeper`) ·
session-identity-mutants.mjs (deleted, #265) (39 in-place mutants, `test:session-identity-mutants` (dropped, #265)) · **the real-session rig `scripts/session-identity/`** (`pnpm run test:session-identity`, ~13 s, bwrap net+pid
containment, zero tokens: real `sdkSend` → keeper → real `claude` vs the fake API, the real hooks server, the built CLI as the agent's `orchestra`): arms `same_turn` (spawn → promote [verb removed by #440: this arm and `app_closed` still call `orchestra promote` and are STALE until the #442 sweep ports them] → send in ONE turn lands in the new run, no restart, key hash = registry,
key in no file/request/output), `superseded` (old key refused by the host and the CLI after a fresh start), `app_closed` (`stopHooksServer()` → send refused by the marker, check allowed), `attach_keeps_key` (two app processes: the reattach keeps the live key), `restart_window` (a coordinator's real `sdkRestart(fresh)`: generation bumped, no successor yet — the replaced key is `unregistered`, a hand-run send with the old env is fenced by the DB, then the successor lands); `--proof` = 8
must-FAIL mutants, `--selftest` = every judge clause reddens, `--repo <tree>` = the master run (`same_turn` reds a1/b2/c/e1/e2: "stale run" refusal — the #171 symptom). Not covered: the packaged Electron app, sandbox/remote, a CLI-bundle mutant.

## Relance — a member is nudged when its Reliquats end (#427, spec #426)

**What.** A **Relance** is ONE host-triggered session turn that CARRIES ITS REASON (term in `GLOSSARY.md`): unlike a Réveil (`orchestra bus check …`, no content) it says why; unlike an Avis de tâche it comes from the host, not the CLI.
#427 is trigger 1 — a fleet member that is **idle with a dispatched, unfinished task** gets a turn when one of its **Reliquats ends** (the 2026-11-10 incident: a detached test chain finished, nothing woke the agent). The primitive
(`buildRelance` / `isRelance`) is what #428 (the asleep vague, below) reuses; nothing of #429 (human step) is here.

| Piece | Where |
|---|---|
| Pure: ends, grouping, eligibility, wording | `src/shared/relance.ts` — `observeReliquats` (fold a census into a `RelanceTrack`: an **end = a Reliquat TREE ROOT, seen ≥ `RELANCE_MIN_AGE_MS` (20 s — the age follows the PROCESS, so a server whose launcher exited keeps its age), gone from the census** — a chain's own children and a browser's renderers are never an event, and neither are the orphans of a session that was just stopped (its MCP servers / tool children read `reliquat` for a few seconds, then die: without the age they would be « ends » that wake a member out of the Veille that stopped it); an unreadable census (`'unknown'`) changes nothing; the first census is a baseline; what the host stopped is skipped), `decideRelance` (only what is PERMANENT drops the ends: no coordinator · no task · released; everything transient WAITS and keeps them: `active`, a Pause (the Reprise resumes the member — its script still ended), not wakeable yet, the 15 s `RELANCE_GROUP_MS` window; NO acknowledgement by activity — a turn's own last event is always later than an end inside it, so a member that kept working while its script ended and then ended its turn « waiting for the rig » is still told; pending ends bounded to 50), `buildRelance(reason, body)` (header `[orchestra] Relance — …`), `buildReliquatsEndedRelance` (what ended + when, what **still runs**, control chars stripped, ≤ 10 per list) |
| Sweep (effectful, everything injected) | `src/main/relance.ts` — `sweepRelance(deps)` every `RELANCE_SWEEP_MS` (5 s): per member `census → observeReliquats → decideRelance → deliver`; ends are marked consumed BEFORE the await and put back when the delivery is `failed` (retried after `RELANCE_RETRY_MS` 30 s) or `held` (retried at once; Admission re-enters `sweepRelanceNow`, which WAITS for a pass in flight instead of being dropped); per-member floor `RELANCE_MIN_GAP_MS` (2 min) between two Relances (ends in between are kept and grouped into the next); the member is re-judged on FRESH state (`deps.member`) right before its delivery; one member's delivery waits at most `RELANCE_DELIVER_WAIT_MS` (20 s) — a start that hangs does not stall the others, the member is skipped until it lands and its late result is applied; `relanceCounters()` · `startRelance` / `stopRelance` (not started ⇒ no member ever gets a turn — the control arm) |
| Census | `src/main/relance-census.ts` `censusReliquatsOf(wsId)` — the member's `memberScopes` listing, role `reliquat`, filtered by `judgeReliquat` (the Pause's own verdict: a spared / protected process is never an event); a scope that cannot be read, an own keeper listed as a Reliquat, a process that cannot be proven ⇒ `'unknown'` (never « gone »); no scope ⇒ `[]`. Needs **memory_cap** scopes: a member without a tracked scope has nothing to follow |
| Host stops are not ends | `src/main/relance-stopped.ts` + `pause-reliquats.ts` `killReliquats`: `noteHostStopped(plan.targets)` at the write-ahead point, before the first signal — the Veille's stop, the Pause dure and the explicit scope stop all go through it; `browser-reliquats.ts` `browserPass` registers its group before the SIGTERM (the monitor's 60 s tick, a Pause, a Veille). NOT registered: the memory cap's tool-process kills (done inside the keeper; the member is told by its memory notice, and the Relance may add one turn), and tell the member their own way (inbox notice / Bilan); a Relance on top would start the member the Veille just stopped |
| Roster (testable) | `src/main/relance-roster.ts` — `relanceMembers` / `relanceMember` (one, fresh) over injected deps, `relanceEnabled(env)` (kill switch): the facts the exclusions read are asserted in `relance-roster.test.ts`, not pinned by source |
| Production wiring | `src/main/relance-host.ts` — roster deps from the store (`hasCoordinator`, `hasTask: !!ws.lastTask`, `released` = `readReleasedReaders`, `paused` = `pauseRefusal(ws,'auto')`, `wakeable` = `wakeRosterEntry`, `active` = running / waiting / a prompt queued, `lastActivityAt` = `idleClockOf`); delivery = `wakeHeldForMemory(…, {site:'relance'})` (Admission: a start under low memory is HELD, not failed) then `sdkStartAndDeliver` — **the Réveil's path, so a member in Veille is lazy-started and its conversation resumed**; `index.ts` starts it after `startBusLiveness()` and stops it before `closeBus()`; `ORCHESTRA_RELANCE=0` = never started |

**Decisions / traps.** No bus switch (it ships ON; `ORCHESTRA_RELANCE=0` is the kill switch). The state is in memory: a script that ended while the app was closed leaves no baseline to diff — it is NOT announced. Only the first of a group
carries the window (ends within 15 s of the first are ONE turn; a later end is the next Relance). Ends seen while the member is active are kept and announced once it is idle (the text says « if you already dealt with this, there is nothing to do: end your turn without messaging anyone »): a member that handled the end itself costs one extra turn, a member that never saw it is not left asleep. A paused run / a member not wakeable yet KEEPS the ends (bounded to 50) and is told once it can be; `chrome_crashpad_handler` helpers are their own roots (ppid 1) and are listed beside a rig browser (noise, accepted). A script that lives < ~20 s from its first sighting is invisible (min age).

**Gates.** `src/shared/relance.test.ts` (31: observation, min age, grouping, one must-FAIL arm per exclusion, text, bounded pending) · `src/main/relance.test.ts` (26: the sweep over fakes — a turn delivered or not; a hung delivery; the Admission re-entry) · `src/main/relance-census.test.ts` (10: fake cgroup tree + REAL orphans, incl. the Veille's real stop registered, unreadable / refused / own-keeper ⇒ unknown) ·
`src/main/relance-roster.test.ts` (7: released / coordinator / task / paused / wakeable / active facts, kill switch) · `src/main/relance-wiring.test.ts` (source pins) · `scripts/relance-mutants.mjs` (42 in-place one-clause mutants of the pure, sweep, roster, host, census, `killReliquats` and `browserPass` clauses — all killed, unmutated tree green first, byte-exact restore check) · **the real-session rig `scripts/session-budget/relance.mjs`** (`pnpm run test:relance`, see `session-budget.md`): the production Relance over the real `sdkSend` → keeper → real `claude` + real Bash tool launching `setsid` scripts, against the fake API; arms basic / survivor / group / veille (Veille: session stopped while the script lives → the Relance resumes it) / solo (no coordinator ⇒ none) and the CONTROL (mechanism never started ⇒ nobody gets a turn).
Not covered: a real systemd scope (the rig feeds a fake cgroup tree from a real `/proc` session scan), `released` / `paused` / `active` on the real path (pure + sweep tests only), the packaged app.

### Vague endormie — the coordinator is nudged (#428, spec #426)

**What.** A **vague** (a run: its coordinator + the workspaces of `resolveWaveRunId`) is **asleep** when it still has unfinished dispatched tasks while NOTHING can wake anyone in it — nobody active, nobody waiting for an answer, nothing alive of theirs (a detached process in a kernel scope OR a background task their CLI session tracks), no Pause — for 10 minutes (`VAGUE_QUIET_MS`). Something alive protects it for at most one hour WITHOUT ANY AGENT ACTIVITY (`VAGUE_PROCESS_BOUND_MS`, a constant); past it the vague is declared asleep and the Relance names it. The COORDINATOR (the run's anchor) then gets ONE **Relance** per asleep EPISODE (the #427 primitive `buildRelance`, delivered by the SAME `deliverRelance`: Admission, then `sdkStartAndDeliver` — a coordinator in Veille is lazy-started). **A coordinator WITHOUT a (live) parent never gets it** (a LEAD, a promoted top-level workspace: its conversation is the human's — spec #426 US12, ruled by the maintainer): the vague is still DECLARED, the episode recorded and shown in bus-status (`nudge: 'no-parent'`) so #429 can tell the human (below, « The human step »).

| Piece | Where |
|---|---|
| Pure: the definition, the episode, the text | `src/shared/vague-endormie.ts` — `stepVague(prev, facts, census, now, bounds)` folds one look into `{state, verdict}`: `blockerOf` (cheap clauses in fixed order: no unfinished task · Pause · run on HOLD · a participant — coordinator included — active · waiting (app `waiting` status OR the bus opener of an unanswered ask/gate) · a start held for memory); then **dormant** (`!everSeen`: no participant EVER observed active — `VagueState.everSeen`, persisted — an old wave left unarchived must not re-nudge its coordinator at every launch; a vague seen on an earlier watch is judged even after a restart, a first sight after an upgrade seeds nothing); only a candidate reads the census. Live things (the TREE ROOTS of every participant's Reliquats; an unreadable scope = a process of unknown identity, never « none »; a participant's `backgroundTask` = `sdkHasBackgroundTasks`, a task the census cannot see and whose end the CLI turns into a wake): protected while `now < quietSince + processMs` (the hour counts from the LAST AGENT ACTIVITY of anyone), asleep AT the lapse (`since` = the lapse) — unless a NON-process blocker (a Pause just lifted, a member working) held it meanwhile: `blockedAt + quietMs` is then the earliest declaration; nothing alive: asleep once `max(quietSince, protectedAt) + quietMs` has passed — `protectedAt` gives a process that just ENDED its full delay (its owner's own Relance, #427, is on the way). **Episode**: `declared` once, then `nudge: owed → done` (a Relance that WAS sent stays `done` whatever happens to the coordinator's parent afterwards; `no-parent`: it has no live parent — a LEAD, a promoted top-level workspace, **or an OPS whose parent was archived / deleted** (same rule as the liveness roster); `not-wakeable`: cannot be started now, no attempt); it ENDS when the tasks are finished, the run is paused / on hold, or a MEMBER (never the coordinator — its own Relance turn would re-arm the nag) RESUMES: active / waiting / holds a start / **a turn STARTED after `declaredAt` (`Workspace.lastTurnStartAt`, persisted with the workspace)** — never the idle clock, which a click on a pane moves; the next sleep is a NEW episode after a fresh delay. `buildVagueAsleepRelance` (what remains with each task, since when, every member's last activity, what is still alive — processes, background tasks —, what to do; control chars stripped, ≤ 10 per list), `formatAsleepVaguesLines` / `AsleepVagueView` (bus-status; `relance`: sent / owed / no-parent / not-wakeable) |
| Roster (testable) | `src/main/vague-roster.ts` — `vagueFacts(deps)` / `vagueFactsOf(deps, runId)` (one vague, fresh): groups non-archived workspaces by run (a workspace that is its own run is not a member), needs a LIVE coordinator and ≥ 1 member with `lastTask`; `unfinished` = `lastTask` and not (`worker_done` and not re-tasked: `readReleasedReaders`); `active` = running or a queued prompt; `waiting` = status `waiting` or `readWaitingReaders`; `heldStart` = `livenessSilencedByAdmission` (injected by `index.ts` — `admission-wiring.test.ts` enumerates the importers of Admission); `seenThisRun` = `idle-clock.ts` `seenThisRun` (the raw activity map is read only by `idle-clock.ts`, pinned by `bus-liveness-roster.test.ts`); `lastTurnStartAt` from the workspace; `backgroundTask` = `sdkHasBackgroundTasks`; `paused` = ANY participant `pauseRefusal`; `runHeld` = `heldRunIds`; `coordinatorHasParent` = the coordinator's parent resolves to a LIVE workspace (a dangling / archived parent is nobody — the three shapes of the review: LEAD→workers, promoted top-level→workers, mixed LEAD→OPS + LEAD→direct workers, are all parentless); `coordinatorWakeable` = `wakeRosterEntry(ws).wakeable`. A bus read that fails THROWS (no verdict: a guess would hide a stalled vague or nudge a finished one). Asserted in `vague-roster.test.ts` |
| Sweep (effectful, everything injected) | `src/main/vague-endormie.ts` — `sweepVagues(deps)` every `VAGUE_SWEEP_MS` (30 s): per vague `stepVague` → on the first pass of an episode the coordinator is judged on FRESH facts (`deps.vague`: a turn it started meanwhile, an unwakeable or parentless coordinator holds the Relance back) and told; `nudgedAt` is marked AND persisted BEFORE the await (at most once across a crash) and cleared when the delivery is `failed` (back-off `RELANCE_RETRY_MS` doubling, **NO terminal state**: doubling back-off capped at `VAGUE_MAX_BACKOFF_MS` (10 min) for as long as it fails — a short outage must not silence the alarm — and a coordinator that becomes wakeable again is retried at once) or `held` (Admission re-enters `sweepVaguesNow`; own Admission site `relance-vague`); one delivery waits ≤ 20 s (a hung start freezes that run only, no duplicate while it hangs); `asleepVagues()` = the open episodes (bus-status); `bounds()` read per pass (#429 turns the quiet delay into a setting); `vagueCounters()`; **`deps.persist`: per run `{everSeen, quietHint, episode{since, declaredAt, nudgedAt}}`, loaded on the first pass (a corrupt file = start from nothing, a malformed record ignored), saved when it changes; `deps.rosterTrusted` (production: `store.loadedFromDisk`, the gate of every destructive pass of the app): an untrusted roster (store.json absent / corrupt ⇒ empty fallback) judges nobody and neither prunes nor saves** |
| Persistence | `src/main/vague-endormie-store.ts` — `createVagueFileStore(file)`: `<ORCHESTRA_HOME>/vague-endormie.json`, tmp + rename; missing file = nothing known. After a restart: an episode already nudged is NOT nudged again (even if a pane was clicked); a vague that fell asleep before / during the downtime IS declared (its `everSeen`) once the launch has settled for one delay (`notBefore`, in memory) and told once, with its TRUE « since » (`quietHint`, persisted while it is quiet: after a restart every idle clock reads the launch, a participant never observed this run is read at the hint); a wave nobody ever touched is not recorded and never nudged |
| Production wiring | `src/main/vague-endormie-host.ts` — roster deps from the store + bus, census = `censusReliquatsOf`, delivery = `relance-host.ts` `deliverRelance(…, 'relance-vague', …)`; `index.ts` starts it after `startRelanceHost()` (passing Admission's held-start predicate) and stops it before `closeBus()`; `ORCHESTRA_RELANCE=0` (the Relance family's kill switch) = never started |
| `orchestra bus status` | `hooks-server.ts` `/busStatus` returns `asleepVagues`; `src/cli/index.ts` prints `vague endormie: <coordinator> (this run) — asleep since <iso>Z (<n> ago), N unfinished tasks (names); coordinator relanced at HH:MM:SS UTC` (or `NOT told yet (Relance owed)` / `has no parent (human-facing): no Relance sent` / `cannot be started now` / `gave up`); no line for a healthy fleet or an older app |

**Decisions / traps.** A run on HOLD (`orchestra run hold`) is never asleep (deliberately parked), like a paused one. Archived workspaces are out. The delay runs from the last activity of ANYONE incl. the coordinator; an active coordinator also blocks. Hand-made workspaces under the coordinator (no `lastTask`) count as participants (their activity protects) but never as unfinished. A process that ends restarts the full 10-minute delay (so the member's own Relance, #427, wins the race). The resume signal is a real turn start, never the idle clock: `setActiveWorkspace` stamps activity on a click. Known limits (accepted): a participant waiting on an ask / gate protects without bound (the spec's wording); a member without a kernel scope (`memory_cap` off) has no census, so its detached process cannot protect (a CLI-tracked background task still does); an unreadable scope protects for one hour at most; a `ScheduleWakeup` armed in a member is invisible to the host (worst case one harmless Relance); a TOP-LEVEL coordinator is never Admission-held and never relanced anyway; a vague already asleep at the FIRST launch after the upgrade is not declared until something of it stirs; a crash between « marked » and « delivered » loses that one Relance (at most once).

**Gates.** `src/shared/vague-endormie.test.ts` (the 2026-11-10 replay at 9 / 10 min, one must-FAIL arm per clause, the process hour, the Pause-lifted floor, the episode incl. click ≠ resume, background task, dormant / everSeen, human / unwakeable coordinator) · `src/main/vague-endormie.test.ts` (the sweep observed as a turn to the coordinator or not; failed / held / hung deliveries; bounded retries; parentless / unwakeable; four RESTART arms over a shared store; corrupt store) · `src/main/vague-roster.test.ts` (every fact asserted on the real mapping, the three coordinator shapes) · `src/main/vague-endormie-store.test.ts` · `src/main/vague-endormie-wiring.test.ts` (source pins) · `src/cli/bus-status-asleep-vague.test.ts` (the built CLI against a stub socket) · `scripts/vague-mutants.mjs` (in-place one-clause mutants of the pure, sweep, persistence, store, roster and host clauses — all killed, unmutated tree green first, byte-exact restore check) · **the real-session rig `scripts/session-budget/vague-endormie.mjs`** (`pnpm run test:vague`, see `session-budget.md`): seven vagues over the real `sdkSend` → keeper → real `claude` vs the fake API + a REAL bus file; clauses `asleep` / `episode` / `delay` (measured at the delivery) / `restart` / `active` / `process` / `background` (`run_in_background`) / `human` (parentless coordinator) / `finished` / `untasked`, the CONTROL (mechanism never started ⇒ no coordinator gets a turn) and eight load-time rig mutants.
Not covered: a real systemd scope (fake cgroup tree), the packaged app, Pause / hold / held-start / bus-waiting on the real path (roster + pure + sweep tests only).

#### The human step — notification + the mark on the coordinator's row (#429, spec #426)

**What.** An asleep EPISODE (above) whose human step is **due** tells the human OUTSIDE any conversation: ONE desktop notification (`platform.notify`, click focuses the coordinator) and a persistent MARK on the coordinator's own sidebar row — « ☾ endormie » pill, sub-line « depuis HH:MM · N tâche(s) en attente » (the reader's local time, the unfinished count), a **Relancer** button, the vague's other rows dimmed (prototype variant A, branch `prototype/vague-endormie`; UI side in `renderer-ipc-ui.md` § Sidebar). **Due** (`shared/vague-human.ts` `humanStepDue`): `humanMs` (15 min) after the coordinator's Relance (`nudgedAt`); a coordinator **WITHOUT a parent** never gets the Relance, so its step starts AT THE DECLARATION; a Relance that cannot go out (owed / failing / coordinator not wakeable) leaves the vague just as asleep, so then the delay runs from the declaration. Once told (`humanAt`) it stays due: lengthening the delay later does not take a mark down. The mark ends with the episode (a MEMBER's turn started — never a click). **Nothing is ever sent to the LEAD's conversation**: the step has no send path, and the manual Relancer refuses a coordinator without a parent BEFORE any delivery (`'no-parent'`; the button is not even drawn there).

| Piece | Where |
|---|---|
| Pure: delays, due, wire shape, words | `src/shared/vague-human.ts` — `VagueDelays` (`asleepMin` 10 / `humanMin` 15, whole minutes 1…1440, `normalizeVagueDelays` per field, `vagueDelaysError` for the write), `humanStepDue`, `VagueMark` / `VagueMarks` (`rev`-stamped snapshot; `newerVagueMarks`), `markOfCoordinator` / `vagueDimClass`, `localHHMM`, `markSubLine`, `notificationOf` (French, like the prototype) |
| Sweep | `src/main/vague-endormie.ts` — `humanStep(deps, runId, nudge, now, humanMs)` runs on every pass for every open episode (even a FROZEN vague whose delivery hangs): due ⇒ `humanAt` set and **persisted BEFORE** `deps.notifyHuman` (at most once across a crash; a throwing toast keeps the mark), `counters.humanTold`; `asleepMarks()` = the open episodes with `humanAt` (`canRelance` = relance `sent` / `owed`); `publishMarks` calls `deps.onMarks` only when the set CHANGES; `relanceVagueNow(deps, runId)` = the Relancer (fresh facts, same text/delivery as the automatic Relance, answers `sent` · `held` · `pending` (start not landed within the 20 s wait — the late result still settles an owed Relance) · `failed` · `no-parent` · `not-wakeable` · `not-asleep`; the episode and the mark stay, only a resume ends them). `bounds()` now also carries `humanMs`; `VagueEpisode.humanAt` is persisted in `vague-endormie.json` (a restart neither re-notifies nor loses the mark: due-while-closed ⇒ notified ONCE at the first pass) |
| Settings | `src/main/vague-delays-setting.ts` — `getVagueDelays()` / `setVagueDelays()` over `store.vagueDelays` (raw in store.json, absent ⇒ 10 / 15); IPC `settings:vagueDelays` / `settings:setVagueDelays` (generic served table); a write validates first, persists, then asks the sweep for a pass (`setVagueDelaysChangedHook` → `sweepVaguesNow`) — read per pass, **no restart** |
| Host + IPC | `src/main/vague-endormie-host.ts` — `bounds: delaysToMs(getVagueDelays())`, `notifyHuman` → `platform.notify({ kind: 'needsInput' })`, `onMarks` → `platform.broadcast('vague:update', {rev, marks})`; `registerVagueMarksIpc()` (once at module scope in `index.ts`): pull `vague:marks`, write `vague:relance(runId)` — both outside the served table (`api-handlers.ts` omit list, kept BEFORE `'memoryBanner'` — a wiring test anchors on it) |
| Renderer | store slice `vagueMarks` (boot pull + `vague:update` push, later `rev` wins); `components/VagueMark.tsx` (`VagueRowBadge`, `VagueRowNote`), `components/VagueEndormieSettings.tsx` (⚙ Settings, group Fleet; two minute fields, inline refusal), `vague-endormie.css` |

**Gates.** `src/shared/vague-human.test.ts` (12: due per clause incl. the parentless / owed / sticky arms, the settings normaliser + validator, dim / mark-of-coordinator, `rev`, words in a non-UTC zone) · `src/main/vague-endormie.test.ts` (human step over fakes: 15 min after the Relance not before, one notification in 17 h, ends on a member's resume, a click does not end it, parentless at the declaration, owed / unwakeable, both delays live, restart ×2, persisted before the toast, hung delivery, Relancer ×5) · `src/main/vague-endormie-wiring.test.ts` (host / IPC / preload / store / Sidebar / no send path) · `scripts/vague-mutants.mjs` (+45 `hs-*` one-clause mutants) · **the built-app rig `scripts/e2e-vague-human.sh`** (`pnpm run test:vague-human`; L1 organic with the real Settings dialog + sweep, L2 restart + real resumes, L3m must-FAIL copy; screenshots + a yellow-pixel probe).
Not covered: the OS toast itself (the rig's private bus has no notification daemon: the log line written just before `platform.notify` and `humanAt` on disk are the evidence), the phone (out of scope), a coordinator-less vague ("workspaces the human drives directly").

# Mail between agents with no common ancestry (#436, spec #431 stories 24-26, ADR 0012)

**Rule.** A `status` or an `ask` (`question`) from ANY agent to ANY other is accepted, **filed in the RECIPIENT's run** and wakes it — plain
`orchestra bus send --to <handle>` / `orchestra bus ask --to <handle>`, no `--run`. A `dispatch`, a decision gate (`gate open --to`) and every other
kind (`worker_done`, `escalation`, `handoff`, …) to an agent OUTSIDE the sender's related runs is REFUSED with a message naming the reason
("outside your related runs … only a coordinator gives or withdraws the right to act", or "only a status or an ask reaches …") and the way through.

| Piece | Where |
|---|---|
| Routing + refusals (ONE function for send / ask / gate open) | `src/cli/bus-verbs.ts` `routeMail(ctx, verb, kind, to, toRunId)` → returns the ctx the WRITE uses: the sender's own when the recipient's run is related (or unknown), else `{…ctx, id.runId = recipientRun, generation null, fencingOn false}` (the sender coordinates nothing there). `CROSS_RUN_KINDS = ['status','question']`. |
| "Related runs" | `getRelatedRunIds(recipientRun).ids ∋ ctx.id.runId` = the tree line through the sender's run (own ∪ ancestors ∪ descendants — what ADR 0012 calls own/member/coordinated runs, plus the in-fleet reach that already existed). Sibling vagues are NOT related. The sender is judged by its OWN run (`ctx.ownRunId` = host-resolved/baked `$ORCHESTRA_RUN_ID`, set in `busCtx`), never the overridable `--run`/`--as`: a stranger claiming the recipient's run cannot dispatch or open a gate (review M1; mutants M11/M12). |
| Recipient's run | `toRunId` from `/resolveHandle` (host) or the offline store (`runIdOf`, `src/cli/index.ts`); absent (older app) → `--to` itself when it anchors a `runs` row; neither → not judged, filed in the sender's run as before. |
| No-row refusal | an UNRELATED recipient whose run has no row is refused (`has no row on the bus yet`): the wake sweep reads a switch off the run row, nothing would wake it (#155/#221). A top-level agent has its row from birth (#433), so this is a not-yet-started run. |
| Cross-run ANSWER | the ask sits in the recipient's run, the reply (`send --thread <ask-seq> --to <asker>`) in the ASKER's — the only run it reads. `ANSWER_RUN_SQL` (`src/main/bus-wake.ts`) lets such a reply clear the ask: reply in the question's run OR in a run OUTSIDE the reader's related set. Without it the recipient is re-woken forever (#185). In-fleet "answered" is byte-identical (only a reply in the question's own run clears). `readWaitingReaders` (the asker's "waiting" = parked on its own open ask, read by liveness #120 and the Vague endormie) has the mirror arm: an open ask filed in a run OUTSIDE the asker's related set counts, closed by any reply of the target. NOT extended to `bus.ts` `expireOrphanedAsks` (a deleted asker's cross-run answered ask still gets one harmless synthetic reply into a run nobody reads). |
| Unchanged | inside an existing fleet run (related runs) mail is filed in the SENDER's run exactly as before (OPS→LEAD digest in the OPS run, LEAD→OPS dispatch in the LEAD run, capability minted). |

**Tests.** `src/main/mail-between-strangers.test.ts` — the BUILT CLI against a real bus + a real `store.json` (no app), then the real wake sweep
(`sweepBusWake` + the roster derived with `runIdOf`, per-run frozen switches) counting turns delivered at the wake seam: two parentless agents
(status + ask + cross-run answer, both directions), outsider / sibling-vague member → member of a vague, dispatch / gate / other kinds refused
with the reason (0 rows, 0 gates, 0 capabilities), no-row recipient refused, in-fleet unchanged (rows in the sender's run, dispatch still mints,
"answered" semantics pinned). `src/cli/bus-verbs.test.ts` carries the unit-level `#436` arms (replacing the #175/#221 must-FAIL arms).
Mutants: `test:mail-strangers-mutants` (dropped, #265) (mail-strangers-mutants.mjs (deleted, #265), 12 guards, byte-exact restore).


### #439 — attach / detach: re-pointed runs and mail that follows the agent

`src/main/bus-reparent-run.ts` (platform-free, BusDb only; called by `reconcileRunAfterReparent` for every moved agent, noop branch included).
`repointRun(db, runId, newParent|null)` — `parent_run_id` + `kind` follow the coordinator's position; refused (`refused-closed` / `refused-no-parent-row` /
`refused-cycle`) rather than ever pointing at a closed run (#437), a missing row or a descendant. `forwardUnreadMail(db, reader, fromRuns, toRun)` — in ONE
immediate transaction: the reader's UNREAD directed mail (`recipient = reader`, past its cursor in that run; an unacked outstanding lot counts as unread)
is COPIED into the run it checks now (fresh `sequence`s so no old cursor in `toRun` hides them; sender / kind / body / thread / time kept; a `dispatch`
copy also copies its `dispatch_capabilities` row), the cursor in each source run advances past the copied rows and its outstanding delivery is closed —
a second call, or the agent coming back, finds nothing (**delivered once**). Run-wide broadcasts (recipient NULL) stay in the run left; a CLOSED
destination copies nothing. `rederiveRunOnBus` composes row start → re-point → forward from the pre-move `relatedRunsOf` snapshot (`getRelatedRunIds`: own ∪
ancestors ∪ descendants via `parent_run_id`) minus the post-move set. The mover's open gates / unanswered asks are NOT re-filed (re-filing strands the asker's rewake / the reply threads to the copy's sequence): a move is REFUSED while one would be stranded (`openExchangesOf` + `moveRefusalFor`, see workspaces.md §#439); `forwardMailToOthers` forwards the mail the moved subtree filed for recipients left behind; a lot already shown replays (at-least-once). Tests: `bus-reparent-run.test.ts`; mutants `test:attach-any-agent-mutants` (dropped, #265).

## A recorded reviewer's `worker_done` waits for its record (#589, `seatRecords=on`)

`verbSend` (`src/cli/bus-verbs.ts`) asks `ctx.completionRefusal?.(sender, runId)` for a `worker_done` BEFORE the capability check and the write: `fanoutCompletionRefusal` (`src/cli/fanout-record.ts`, wired in `busCtx`, `index.ts`) reads `<ORCHESTRA_HOME>/fanout/<runId>/state.json` — the run the completion is filed in = the coordinator's — and `reviewerDoneRefusal` (`src/shared/fanout-record.ts`) refuses with `[record-missing] … run: orchestra fanout record <ticket> --head <sha> --verdict approve|changes-requested --json <file|->` while the sender is a ticket's recorded reviewer (`TicketState.review.reviewer.id`, #588) with no `reviews[]` entry on the head it was last briefed on (`reviewHeadOf`: its latest brief, else `review.head`, else the ticket's). A reviewer woken on a new head is held again until it records THAT head. Nothing is written to the bus. Switch off, no state, an unreadable state, a status/ask, a merged|dropped ticket, anyone but the recorded reviewer: no refusal (a completion the hook cannot judge is never blocked). `--as <other handle>` does not shed it: the caller's own workspace id (`$ORCHESTRA_WS_ID`) is asked too. Pinned: `src/cli/fanout-record.test.ts` (real SQLite bus), mutants `pnpm run test:fanout-record-mutants`.


## A turn stopped by an API error (#789)

The CLI fires **no `Stop` / `StopFailure` hook** for a turn an API error ended (spool of ws 9d460e5f, 2026-12-03: seq 597–600 = 4 `submit`, 0 `stop`; three `emit error event` 05:16–05:21Z, then 29 h of silence), so the dot stayed `running`, and `decideEscalation`'s `running` guard (no in-flight call ⇒ alive) skipped it forever.

- **Settle**: the `result is_error` branch of `consume()` (`src/main/agent-sdk.ts`) calls `settleErroredTurn` (`activity.ts`, running → idle, stop reason `error`; never for a 429 — the usage-limit path owns that) and feeds the host.
- **Policy** `src/shared/turn-error-retry.ts` (`isTransientTurnError`: 5xx / 408 / 529 / malformed-or-empty 200 / network, never 429 or 4xx; `RETRY_BACKOFF_MS` 30 s, 2 min, 10 min; `foldIncident`); **host** `src/shared/turn-error-host.ts` (injected clock / timers / resend / escalate / journal — the dummy session and the mutant rig drive the same code); **real collaborators** `src/main/turn-error-retry.ts` (bus `escalation` row to the coordinator, 60 s re-escalation sweep, `<ORCHESTRA_HOME>/turn-errors.jsonl`: `turn-retry` / `retry-failed` / `turn-errored` / `errored-escalation` / `recovered` / `gateway-incident`), wired in `index.ts` (`configureTurnErrorRetry`, `startTurnErrorRetry`) and `agent-sdk.ts` (resend = the ordinary automatic `sdkSend`, so a Pause refuses it; `sdkSend`'s first statement `noteExternalSend` — a human / wake / peer turn supersedes the pending retry and clears ERRORED).
- **Errored**: after the 3rd failed retry the session is ERRORED — escalated at once, then every 30 min; `orchestra workspace peers` prints `errored since HH:MM:SSZ (API error)` (`PeerInfo.errored`).
- **Liveness**: `MemberLivenessState.erroredSince` (roster → sweep → `decideEscalation`) — an errored member is never `running` / `fleet-active`, its silence runs from the error, not from the activity stamp.
- **Gateway incident**: transient errors of one account across ≥ 2 sessions = ONE incident (toast + journal: account, count, first, last), a new one after a 30-min gap.
- Rig: `pnpm run test:turn-error-retry-mutants` (33 mutants + 2 equivalent); tests `src/shared/turn-error-retry.test.ts`, `src/main/turn-error-retry.test.ts`.

## The Avis de fin de boucle is an ordinary `status` mail (#1014)

A Boucle's end is told to its launcher (the Boucle's live parent) by ONE `status` row from the Boucle to the parent, filed in the PARENT's run (`runIdOf(parent)`, `postEndNotice` in `src/main/fanout-end-notice-host.ts`) — not a Relance, not a `worker_done`, no new kind: the Réveil delivers it like any status to an idle reader. The Boucle's own run is closed (`closeRunsCoordinatedBy`) by the same end, which does not touch the parent's. Rules, sender points, once-per-end mark and journal: `docs/codebase-map/git.md` § #1014.
