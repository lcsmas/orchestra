---
status: accepted
date: 2026-12-09
---

# The bot slack receives its mentions over Socket Mode from the laptop, with no server

A demande slack (#811) has to travel from Slack to the owner's Orchestra. Orca does it through its own cloud, which queues a request for 24 h while the computer sleeps and answers in the thread; that service is closed (`docs/research/orca-slack-bot-811.md`). Orchestra has no server.

We decide: in v1, each owner's Orchestra opens a Socket Mode connection to Slack itself, from a separate process that talks to main over a private channel (the Accès mobile shape, ADR 0006). There is no public URL and no server to run. A demande sent while the laptop sleeps or the app is closed is lost, and nobody answers "offline" in the thread; the owner accepted this for a single-user bot.

## Considered options

- **An always-on server of our own** that receives events, queues them and answers "offline" — rejected for v1: a host to run and secure for one user. It stays the upgrade path: only the separate process changes.
- **Events API over HTTPS with Slack's Delayed Events** (hourly retries for 24 h) — rejected: it still needs a public endpoint, so a server.
- **Orca Cloud** — unavailable: closed, and its model runs a teammate's request on the owner's computer, the opposite of #811.

## Consequences

- One Slack app per owner; two Orchestra instances connected with the same tokens split the events between them at random (Slack sends each event to one of up to 10 connections), so the dev instance must not hold the owner's tokens.
- The owner check is the only guard on what runs, since sessions run in the default `bypassPermissions` mode.
