// Slack Web API — the ONLY place the bot's token is used to talk to Slack (#813). Nothing here logs a header, a URL with a
// credential or a response body: an error is reduced to Slack's own error code (`channel_not_found`, `ratelimited` …).

export interface SlackApiResult {
  ok: boolean;
  error?: string;
  [k: string]: unknown;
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
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify(body),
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
          return json && typeof json === 'object' ? json : { ok: false, error: 'bad-response' };
        } catch {
          return { ok: false, error: `http-${res.status}` };
        }
      }
    },
  };
}
