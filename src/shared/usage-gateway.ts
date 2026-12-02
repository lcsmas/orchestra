// #766 — behind a gateway (Dario) a served call must never read as "limit reached". Pure: the probe's HTTP status + headers in, the status the pollers cache out.
//  1. an HTTP 2xx proves the account serves: `served`, and {@link gatingWindows} never gates on the unified headers of it;
//  2. a custom base URL forwards ONE upstream subscription's headers: no bars (`data` null), the routing headers shown instead;
//  3. only a real refusal gates: a 429 (probe), or a usage-limit error of a real turn (activity.ts, untouched).
import { poolText } from './dario-pool.ts';
import { parseUsageHeaders, type AccountUsageStatus, type GatewayInfo, type UsageData, type UsageWindows } from './accounts.ts';

const DIRECT_HOST = 'api.anthropic.com';

/** True when the base URL points anywhere but Anthropic's own API (empty/unset = direct). */
export function isGatewayBaseUrl(baseUrl: string | null | undefined): boolean {
  const t = baseUrl?.trim();
  if (!t) return false;
  try {
    return new URL(t).hostname.toLowerCase() !== DIRECT_HOST;
  } catch {
    return true;
  }
}

export interface ProbeReading {
  data: UsageData | null;
  served: boolean;
  gateway: GatewayInfo | null;
  refusal: { resetsAtMs: number | null } | null;
}

// A header value shown in the UI: trimmed, control characters dropped, short.
const label = (v: string | null | undefined): string | null => {
  const t = (v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return t || null;
};

/** What a usage probe (`POST /v1/messages`, max_tokens 1) told us. Null = nothing usable (the caller reports the HTTP error / "no usage headers"). */
export function readUsageProbe(
  httpStatus: number,
  get: (name: string) => string | null | undefined,
  baseUrl: string | null | undefined,
  now: number,
): ProbeReading | null {
  const served = httpStatus >= 200 && httpStatus < 300;
  if (!isGatewayBaseUrl(baseUrl)) {
    const data = parseUsageHeaders(get);
    return data ? { data, served, gateway: null, refusal: null } : null;
  }
  const gateway: GatewayInfo = { account: label(get('x-dario-account')), routing: label(get('x-dario-routing')) };
  if (served) return { data: null, served: true, gateway, refusal: null };
  if (httpStatus !== 429) return null;
  const retryAfter = Number(get('retry-after'));
  const reset = Number(get('anthropic-ratelimit-unified-reset'));
  const resetsAtMs =
    Number.isFinite(reset) && reset > 0 ? reset * 1000 : Number.isFinite(retryAfter) && retryAfter > 0 ? now + retryAfter * 1000 : null;
  return { data: null, served: false, gateway, refusal: { resetsAtMs } };
}

/** The cached status of a probe that produced a {@link ProbeReading}. */
export function probeStatus(accountId: string, r: ProbeReading, fetchedAt: number): AccountUsageStatus {
  return {
    accountId,
    ok: true,
    data: r.data,
    errorKind: null,
    errorMessage: null,
    fetchedAt,
    ...(r.served ? { served: true } : {}),
    ...(r.gateway ? { gateway: r.gateway } : {}),
    ...(r.refusal ? { refusal: r.refusal } : {}),
  };
}

/** « via gateway · gcn-01 · paid » — what the UI shows INSTEAD of the upstream's bars; a probe refusal adds « refused (429) ». */
export function gatewayText(status: Pick<AccountUsageStatus, 'gateway' | 'refusal' | 'pool'>): string {
  const g = status.gateway;
  const head = status.pool ? poolText(status.pool) : ['via gateway', g?.account, g?.routing].filter(Boolean).join(' · '); // #766 pt 2: a Dario pool replaces the single route
  return head + (status.refusal ? ' — refused (429)' : '');
}

const NONE = { utilization: 0, resetsAt: '' };

/** The windows the limit gates (queue flush, banner, auto-resume, fleet Pause) read for an account — NEVER `status.data` directly.
 *  served ⇒ explicitly usable; a gateway 429 ⇒ a blocked window; otherwise the status's own windows. */
export function gatingWindows(status: Pick<AccountUsageStatus, 'data' | 'served' | 'refusal'> | null | undefined): UsageWindows | null {
  if (!status) return null;
  if (status.served) return { fiveHour: NONE, sevenDay: NONE, extraUtilization: null };
  if (status.refusal) {
    const at = status.refusal.resetsAtMs;
    return { fiveHour: { utilization: 100, resetsAt: at ? new Date(at).toISOString() : '' }, sevenDay: NONE, extraUtilization: null };
  }
  return status.data;
}
