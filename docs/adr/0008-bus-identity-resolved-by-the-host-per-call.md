---
status: accepted
date: 2026-10-16
---

# A session's bus identity is resolved by the host on every CLI call, not frozen in its environment

Today `orchestra` reads its run (`ORCHESTRA_RUN_ID`) and coordinator generation from env vars baked when the session starts (`buildSdkEnv`). Promoting a working agent (`orchestra promote`) creates its new run, but the live session keeps the old one: sends are refused behind a `bus-run-stale` marker until a restart the host refuses mid-turn ([#171](https://github.com/lcsmas/orchestra/issues/171)). Every new OPS hit this: spawned, promoted, then unable to talk until its first turn ended. We make the host the authority instead: each session gets a unique session key at start; on every bus call the CLI sends its workspace id + session key and the host answers with the current run and generation — but only to the live session of that workspace, so a superseded session is still fenced (#128). A promotion therefore takes effect on the agent's next CLI call, in the same turn. Decided with the maintainer in a grilling session (2026-10-16).

## Considered options

- **`orchestra spawn --orchestrator`** (the #171 alternative: anchor the run before the session starts) — rejected: it fixes only the spawn-then-promote case, adds a CLI flag, and leaves live promotion broken.
- **Look up only the run per call, keep the generation from env** — rejected: mixing a live value with a frozen one recreates the stale-state class; the session key gives both from one rule.
- **Auto-restart the promoted agent at its next turn boundary** — rejected: still a window where the agent acts on the wrong run.

## Consequences

- ~~While the host is unreachable the CLI falls back to the env values, refuses sends when the `bus-run-stale` marker exists, and always allows `check`/`ack`.~~ **Removed by [#460](https://github.com/lcsmas/orchestra/issues/460) (ADR 0013):** the fleet host runs in a daemon that answers whenever sessions live, and a CLI verb with no host running starts it first (`ensureHostd`). A keyed session the host cannot vouch for (no answer after the start, an older host, no registered key) is REFUSED — `send`, `check`, `ack` and the vouched fanout verbs alike — never read from its baked env. Session keys persist (`session-keys.json`), so a cold daemon vouches. Only a caller with no session key (a human's shell) reads its own env. Grep gate: `scripts/check-no-bus-run-stale.mjs`.
- The `bus-run-stale` marker file is no longer written or read (a leftover file from an older build is ignored); the `busRunStale` pane flag stays for a session the host cannot answer.
- `memory_cap` joins `dockerRelay` on the allow-list of switches a paused vague may re-freeze explicitly (`orchestra run refreeze --only memory_cap`); vague runs are otherwise still never re-frozen.
