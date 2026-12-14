---
status: accepted
date: 2026-12-14
---

# The CLI drives the whole app with the human's authority, through one generated grammar

An agent must be able to do everything the human does in the app, without the window. We decide: every host method (`HOST_API_METHODS` and the host push subscriptions, `src/shared/host-api-split.ts`) is reachable from the `orchestra` CLI, and any caller acts with the human's authority — a worker may answer another agent's permission request, resolve a gate, change settings or delete a workspace. Two limits only: an agent never answers a permission request or question of its OWN session, and a secret is read from stdin, never from argv. Every write call leaves one line in a call journal (`orchestra log calls`); that journal, not a confirmation flag, is the guard. Window-bound methods (directory picker, voice, PTY, browser view geometry) stay human.

The CLI has one grammar, `orchestra <noun> <verb> [target] [--flags]`, generated from one registry that declares each host method's noun, verb, typed arguments and help line; a test fails when a host method has no entry. Every command takes `--json`; a command acting on a session requires its target. Old verb names (`spawn`, `send`…) keep working with a stderr hint and are removed once the host has counted zero calls to them for 14 days.

## Considered options

- **Per-position rights** (read for all, write on one's subtree, human-only methods) — rejected: the goal is an agent that can stand in for the human; a rights table per method is ~150 decisions that would block exactly that.
- **A delegated « opérateur » workspace** holding the human's authority — rejected for the same reason; the journal gives the trail it would have given.
- **A generic `orchestra call <method> '{json}'`** — rejected: complete but opaque to a model (no arguments, no help). The registry gives the same mechanical completeness with a readable surface.
- **Permanent aliases for the old names** — rejected: debt with no end; the callers (generated hooks and skills, sessions already running) are measurable and die out.
