# hostd — the daemon as host: what an attached app answers (#843)

> Owner of the transport, the API split and `attachHostdClient`: #457 (this file gains its sections at CONNECT). This section is #843's: the **host → client** call.

The daemon (windowless host) owns the hooks socket, the store, the bus and the session keys; the **panels** (`WebContentsView`s, the loopback CDP proxy, the agent-browser daemon, profiles) stay in the app, because they need a window. An agent reaches them through the HOST: `orchestra browser` → hooks `/browser` → `dispatchBrowserRequest` (`src/main/browser-cdp-host.ts`) → the panel. With a daemon the last hop crosses a socket.

## The call: `requestClient` (`src/main/hostd-reverse-call.ts`)
- `requestClient(method, payload, {timeoutMs})` — async reply from the ONE attached app. Frames ride the client's NDJSON line, told apart by key: `{rq, method, payload}` host→client, `{rp, result|error}` client→host (the client→host call frames are `{id, method, args}`). Electron-free.
- It fails with a `ClientCallError`: `no-client` (message = `OPEN_ORCHESTRA_MESSAGE`, « open Orchestra », story 29 — immediate, no wait), `timeout` (late reply is dropped), `detached` (socket closed with a call in flight), `client-error` (the app's handler threw).
- **One provider, newest wins**: `attachClientLink(write)` returns `{deliver(frame), detach()}`; a second attach replaces the first and fails its calls `detached` (a reconnect can beat the host's view of the old socket closing). `onClientLinkChange` tells watchers.
- App side: `answerHostRequest(frame, handlers, write)`. The table the app serves is `browserHostRequestHandlers` (browser-cdp-host.ts): `browser.call`, `browser.tabSource`.
- **Transport gap until #457 lands**: the transport must (host) feed every client frame to `handle.deliver` and call `detach` on close, (client) hand every frame it does not know to `answerHostRequest(frame, browserHostRequestHandlers, write)`. Tested over a plain Unix socket in `browser-forward.test.ts`.

## `/browser` through the daemon
- `routeBrowserRequest` (`src/main/browser-request-route.ts`, Electron-free; `dispatchBrowserRequest` wires the real deps): **the host verifies `{id, key}`** (ADR 0008, no env fallback), checks the workspace is live, then either serves the panel here (`panelsHere()` = `bp.hasPanelHost()`: the process has a window → app-host) or forwards `{wsId, op?, shotDir?}` — the VERIFIED id only, never the key — to the app (`BROWSER_CALL_METHOD`). Timeouts 30 s (tabs op 12 s: under the CLI's 45 s / 15 s); `ORCHESTRA_BROWSER_FORWARD_TIMEOUT_MS` overrides for rigs.
- The app's handler (`serveForwardedBrowserCall` → `servePanelCall`) is the former body of `dispatchBrowserRequest`. The reply (`binary`, loopback `wsUrl`, `env`) is JSON; the CLI runs on the same machine and talks to the app's proxy directly.
- The app has no store: after the proxy comes up it relies on the panel teardown disposing the endpoint (`endpoints.get(id) !== pending`) instead of the archived check the host does BEFORE forwarding.

## Tab memory (#394) through the daemon
Samplers (Resources page, 60 s monitor, `bus-status`) read one synchronous `BrowserTabSource` (`browser-tab-memory.ts`). `followBrowserTabSource` (`browser-tab-source-remote.ts`, started by `startHooksServer`, inert when the process owns its panels) pulls `browser.tabSource` (tabs + renderer pids + the app's UI pids) every 3 s while an app is attached and installs a source over the cached copy. **No app, a copy older than 10 s, or an app with no panel module ⇒ no source ⇒ `undefined` = « no panel »** — never an empty view or 0 MB. The renderer pids are read from the daemon's own `/proc` (same machine).

## Tests / rigs
`src/main/browser-forward.test.ts` (one test per criterion, real socket) and `pnpm run test:browser-forward-mutants` (16 mutants, `scripts/browser-forward-mutants.mjs`). The packaged-app rigs `e2e-browser-cli.sh` / `e2e-browser-profiles.sh` still run with the app as host; a daemon-as-host arm needs #457's daemon.
