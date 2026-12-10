// The host's half of `orchestra browser` (#395, #843): `{id, key}` is verified HERE (ADR 0008), then the call is served by the panel in this
// process or — when the host is the daemon and the panel lives in the attached app — forwarded to that app for the verified workspace
// only. Electron-free on purpose: browser-cdp-host.ts wires the real panel / store / session keys, the tests wire the same deps.
import { ClientCallError, requestClient } from './hostd-reverse-call.ts';
import type { AgentTabView } from '../shared/browser-agent-tabs.ts';

export type BrowserReply =
  | { ok: true; binary: string; wsUrl: string; env: Record<string, string> }
  | { ok: true; tabs: AgentTabView[] }
  | { ok: false; code: 'superseded' | 'unregistered' | 'unknown-workspace' | 'unavailable'; error: string };

/** What crosses to the app: the VERIFIED workspace id and the CLI's two optional fields — never the session key, never a second workspace. */
export interface BrowserPanelCall {
  wsId: string;
  op?: 'tabs';
  shotDir?: string;
  /** Host clock (same machine) after which the host has stopped waiting: the app refuses a call it only reaches later (a frozen app must not resurrect an archived workspace's panel). */
  expiresAt?: number;
}

/** The method the app answers (browser-cdp-host.ts `browserHostRequestHandlers`). */
export const BROWSER_CALL_METHOD = 'browser.call';

/** CLI waits 45 s for a `/browser` call and 15 s for the `tabs` op: the host gives up before its caller does. */
export const BROWSER_FORWARD_TIMEOUT_MS = 30_000;
export const BROWSER_FORWARD_TABS_TIMEOUT_MS = 12_000;

export interface BrowserRouteDeps {
  verify(id: string, key: string): 'ok' | 'superseded' | 'unregistered';
  workspaceState(id: string): 'live' | 'archived' | 'unknown';
  /** True = this process owns the panel (app-host); false = the panel is in the attached app (daemon). */
  panelsHere(): boolean;
  servePanel(call: BrowserPanelCall): Promise<BrowserReply>;
  /** Defaults to {@link requestClient}; a test or rig narrows the timeout through the env, never the code path. */
  request?: typeof requestClient;
  timeoutMs?(call: BrowserPanelCall): number;
}

const envTimeout = (): number | null => {
  const n = Number(process.env.ORCHESTRA_BROWSER_FORWARD_TIMEOUT_MS);
  return n > 0 ? n : null;
};

const unavailable = (error: string): BrowserReply => ({ ok: false, code: 'unavailable', error });

function isReply(v: unknown): v is BrowserReply {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  if (r.ok === false) return typeof r.error === 'string' && typeof r.code === 'string';
  if (r.ok !== true) return false;
  return Array.isArray(r.tabs) || (typeof r.binary === 'string' && typeof r.wsUrl === 'string' && !!r.env && typeof r.env === 'object');
}

/** `{id, key, op?, shotDir?}` → the panel's answer for workspace `id` only: no key, a stale key or a key of another workspace is REFUSED. */
export async function routeBrowserRequest(msg: Record<string, unknown>, deps: BrowserRouteDeps): Promise<BrowserReply> {
  const id = typeof msg.id === 'string' ? msg.id.trim() : '';
  const key = typeof msg.key === 'string' ? msg.key.trim() : '';
  if (!id || !key) {
    return { ok: false, code: 'unregistered', error: 'orchestra browser needs a live Orchestra session (no session key in this shell) — run it from the agent\'s own terminal' };
  }
  const verdict = deps.verify(id, key);
  if (verdict === 'superseded') {
    return { ok: false, code: 'superseded', error: 'this session was replaced by a newer one for the same workspace — it may not drive the browser panel' };
  }
  if (verdict === 'unregistered') {
    return { ok: false, code: 'unregistered', error: 'the host cannot vouch for this session (it holds no session key for the workspace) — restart the workspace session' };
  }
  const state = deps.workspaceState(id);
  if (state === 'unknown') return { ok: false, code: 'unknown-workspace', error: `unknown workspace ${id}` };
  // An archived workspace has no panel any more (destroyPanel): a late call from a leftover shell must not resurrect one.
  if (state === 'archived') return { ok: false, code: 'unknown-workspace', error: `workspace ${id} is archived` };
  const call: BrowserPanelCall = {
    wsId: id,
    ...(msg.op === 'tabs' ? { op: 'tabs' as const } : {}),
    ...(typeof msg.shotDir === 'string' ? { shotDir: msg.shotDir } : {}),
  };
  if (deps.panelsHere()) return deps.servePanel(call);
  try {
    const timeoutMs = envTimeout() ?? deps.timeoutMs?.(call) ?? (call.op === 'tabs' ? BROWSER_FORWARD_TABS_TIMEOUT_MS : BROWSER_FORWARD_TIMEOUT_MS);
    const reply = await (deps.request ?? requestClient)(BROWSER_CALL_METHOD, { ...call, expiresAt: Date.now() + timeoutMs }, { timeoutMs });
    return isReply(reply) ? reply : unavailable('the Orchestra app answered the browser call with something that is not a browser reply — update the app');
  } catch (e) {
    if (e instanceof ClientCallError) return unavailable(e.code === 'client-error' ? `the Orchestra app could not serve the browser call: ${e.message}` : e.message);
    return unavailable(e instanceof Error ? e.message : String(e));
  }
}

/** The app's handler of {@link BROWSER_CALL_METHOD}: serves exactly the workspace the host vouched for. */
export function serveForwardedBrowserCall(payload: unknown, servePanel: (call: BrowserPanelCall) => Promise<BrowserReply>): Promise<BrowserReply> {
  const p = (payload ?? {}) as Record<string, unknown>;
  const wsId = typeof p.wsId === 'string' ? p.wsId.trim() : '';
  if (!wsId) return Promise.resolve(unavailable('the host sent a browser call without a workspace'));
  const expiresAt = typeof p.expiresAt === 'number' ? p.expiresAt : undefined;
  if (expiresAt !== undefined && Date.now() > expiresAt) return Promise.resolve(unavailable('the host stopped waiting for this browser call before the app reached it'));
  return servePanel({
    wsId,
    ...(p.op === 'tabs' ? { op: 'tabs' as const } : {}),
    ...(typeof p.shotDir === 'string' ? { shotDir: p.shotDir } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  });
}
