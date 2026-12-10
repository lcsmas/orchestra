// Slack Web API — the ONLY place the bot's token is used to talk to Slack (#813). Nothing here logs a header, a URL with a
// credential or a response body: an error is reduced to Slack's own error code (`channel_not_found`, `ratelimited` …) plus the
// validation words of `response_metadata.messages` (`missing required field: ts`), which name an argument and never a credential.
//
// Every call is a FORM body: `conversations.replies` / `.history` list only `application/x-www-form-urlencoded` and Slack drops the
// arguments of a JSON body there (`invalid_arguments`, `slack read` before this fix); every method accepts a form.

export interface SlackApiResult {
  ok: boolean;
  error?: string;
  /** Slack's validation words for a failed call, e.g. `missing required field: ts` — absent when Slack gave none. */
  detail?: string;
  [k: string]: unknown;
}

/** A form body as Slack reads it: strings as they are, numbers / booleans as text, objects as JSON, absent values left out. */
export function encodeSlackForm(body: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined || v === null) continue;
    p.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  return p.toString();
}

/** `invalid_arguments` is useless alone: name the method, Slack's words and — without them — the argument NAMES that were sent (never values). */
export function slackErrorText(method: string, r: SlackApiResult, sent: Record<string, unknown>): string {
  const code = String(r.error ?? 'no messages');
  const args = Object.keys(sent).filter((k) => sent[k] !== undefined && sent[k] !== null).join(', ');
  return r.detail ? `${code} — ${method}: ${r.detail}` : `${code} — ${method}(${args})`;
}

function detailOf(json: SlackApiResult): string | undefined {
  const meta = json.response_metadata as { messages?: unknown } | undefined;
  if (!meta || !Array.isArray(meta.messages)) return undefined;
  const text = meta.messages.filter((m): m is string => typeof m === 'string').map((m) => m.replace(/^\[(?:ERROR|WARN)\]\s*/, '')).join('; ');
  return text ? text.slice(0, 200) : undefined;
}

export interface SlackApi {
  call(method: string, body: Record<string, unknown>, opts?: { token?: 'bot' | 'app' }): Promise<SlackApiResult>;
}

export interface SlackApiDeps {
  botToken: string;
  appToken: string;
  /** `https://slack.com/api` unless the test-only override was forwarded by main. */
  base?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_RATE_RETRIES = 3;

export function createSlackApi(d: SlackApiDeps): SlackApi {
  const base = (d.base ?? 'https://slack.com/api').replace(/\/+$/, '');
  const doFetch = d.fetchImpl ?? fetch;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return {
    async call(method, body, opts) {
      const token = opts?.token === 'app' ? d.appToken : d.botToken;
      for (let attempt = 0; ; attempt++) {
        let res: Response;
        try {
          res = await doFetch(`${base}/${method}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
            body: encodeSlackForm(body),
            signal: AbortSignal.timeout(20_000),
          });
        } catch (e) {
          return { ok: false, error: `network:${(e as { name?: string }).name ?? 'error'}` };
        }
        if (res.status === 429 && attempt < MAX_RATE_RETRIES) {
          const wait = Math.min(Math.max(Number(res.headers.get('retry-after')) || 1, 1), 30);
          await sleep(wait * 1000);
          continue;
        }
        if (res.status === 429) return { ok: false, error: 'ratelimited' };
        try {
          const json = (await res.json()) as SlackApiResult;
          if (!json || typeof json !== 'object') return { ok: false, error: 'bad-response' };
          const detail = json.ok ? undefined : detailOf(json);
          return detail ? { ...json, detail } : json;
        } catch {
          return { ok: false, error: `http-${res.status}` };
        }
      }
    },
  };
}
