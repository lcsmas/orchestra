# hostd — the app attached to the daemon (#457, B2a; ADR 0013, spec #448)

An app started while the daemon (`ORCHESTRA_ROLE=hostd`, #456) runs is its **only client** on one NDJSON Unix socket `<ORCHESTRA_HOME>/hostd-attach.sock` (0600).
Verify `file:line` against live source — anchors drift.

## Wire (`src/shared/hostd-protocol.ts`, pure)
- app → daemon first line `hello {protocol, pid, appVersion, hostPid}`; daemon → `helloAck` or `refused {reason: client-attached|protocol|not-hello, message, holderPid}`.
- `req {id, m, args}` → `res {id, ok, result|error}`; `push {ch, args}` = every `platform.broadcast` of the host, same channel names as ever.
- `HOSTD_LINE_MAX` = 96 MiB per line (a 32 MB PDF is ~43 MB of base64; the hooks routes cap at 1 MiB — `hook-body-cap.ts`). `createLineReader` never buffers an over-cap line: it is refused BY ID (`reqIdOfPrefix`) and the link stays up.
- #846 seam: `attachHostdClient({helloLine, checkReply, onDaemonBuild})` and `createAttachServer({answerHello})` let `src/shared/hostd-handshake.ts` own the first line (build + protocol); no host call is forwarded unless the reply is ok; `onDaemonBuild(null)` on disconnect.

- #843 seam: `createAttachServer({onAttach(write), onClientFrame, onDetach})` and `attachHostdClient({onUnknownFrame})` carry the reverse-call frames (`{rq}` daemon → app, `{rp}` app → daemon). The lock: a hello from the SAME pid replaces its own stale socket (a reconnecting app is never refused), another pid is refused.

- Security (#843 point): the socket is created under umask 077 + chmod 0600, and every hello must carry the daemon's token (`hostd-attach.token`, 0600, fresh random per daemon start, written by `hostd-host.ts`); a missing/wrong token is `refused: auth` before anything is served (also checked on an injected #846 hello). A refused socket can run no request. `hostd.parked` (`PARKED_METHOD`): the app pulls what is parked after each `did-finish-load` (the attach-time replay lands before a window listens).

## Split (`src/shared/host-api-split.ts`)
`HOST_API_METHODS` (forwarded) / `FRONTEND_ONLY_API_METHODS` (ptyWrite/ptyResize, 17 `browser*`, voice, bloc guard, dialogs, openExternal, revealLogs, getAppVersion, openSelfTuneReport, terminal starts) + push lists. `HOST_REGISTRAR_CHANNELS` = the 20 members whose channel is owned by a registrar (bus-pane, pause-ui-host, memory-banner, vague-endormie, app-update, claude-code-update, watchers, `bus:setSwitches`, `bus:resolveHumanGate`). Pinned by `host-api-split.test.ts` (a new `OrchestraAPI` member in neither list fails).

## Daemon side
- `index.ts`: `hostdIpc = captureIpcHandle(ipcMain)` at module top (daemon role only) → every registration (METHOD_IPC_CHANNELS loop, registrars, inline bus handlers) lands in a map; `startHostdAttachServer(handlers)` after `startHooksServer()`.
- `hostd-server.ts` (`createAttachServer`): one client, second attach refused with the holder's pid; probes before unlinking a socket (a live listener is never stolen); `parked()` re-raised right behind the ack (`hostd-host.ts parkedPushes` = `sdkLiveAnswerables` as `agent:event`; the renderer fold de-dupes by requestId).
- `hostd-methods.ts`: `buildHostMethods`, `missingHostMethods` (warned at start).

## App side (client)
- `index.ts`: `maybeClient` (socket present) → no Electron single-instance lock (the daemon holds it; the client lock is the socket's); `attachHostdClient` in `whenReady`; refused → error box + exit; no daemon behind a stale file → host as ever. `createClientWindow`: `installForwarders` replaces each host channel's handler with `client.call(member, args)`, terminals (Run script / nvim / account login PTY) answer a stub message, pushes re-sent on the same channel, `hostd:link` (`onHostLink`, `HostLinkBanner`) carries attached / reconnecting / refused; a reattach reloads the window (every slice re-pulled). Quit never touches host state.
- `hostd-client.ts`: backoff reconnect (250 ms → 2 s), `call` fails fast while down, `restarted` = daemon pid changed.

## Not here
Focus / notifications (#842), the browser through the host (#843), parked-request persistence across a daemon restart (#458), PTY streams.

## Tests
`src/main/hostd-transport.test.ts` (real registrars + api-handlers + store/bus + real socket, with must-FAIL arms), `hostd-wiring.test.ts`, `src/shared/host-api-split.test.ts`.

## Criteria tests (#457)
1. src/shared/host-api-split.test.ts::#457 C1 — every OrchestraAPI member is in HOST_API_METHODS or FRONTEND_ONLY_API_METHODS (+ must-FAIL arm: a new member in neither list)
2. src/main/hostd-transport.test.ts::#457 C2 — the ~20 host channels answer through the transport; bus pane + Pause banner read REAL state (+ must-FAIL: no bus → « not open »)
3. src/main/hostd-transport.test.ts::#457 C3 — sidebar + live status of a member during a réveil reach the attached app (+ must-FAIL: no push subscription)
4. src/main/hostd-transport.test.ts::#457 C4 — streamed events, permission/AskUserQuestion reply, interrupt, rewind, 30 MB PDF send (+ must-FAIL: over-cap line refused by id)
5. src/main/hostd-transport.test.ts::#457 C5 — daemon restart: same client reattaches, parked request re-raised (+ must-FAIL: no reconnect); pre-review test: `hostd.parked` pull after window load
6. src/main/hostd-transport.test.ts::#457 C6 — second app refused, first keeps working (+ must-FAIL arm); token/0600 test for the socket
7. each claim above carries its must-FAIL arm in the same file.

NOT verified: no packaged-app / headless-sway drive (the app role's `createClientWindow`, `did-finish-load` replay and window reload are pinned by hostd-wiring.test.ts source checks only); interactive terminals are stubbed while attached; #846 / #843 / #458 modules are bound through seams (not on any branch yet).
