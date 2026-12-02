// @ts-check
// The Slack Web API calls the packaged Slack plugins make. A token comes from
// the plugin's `init` frame, which a preset filled, and goes only in the
// Authorization header of a request to the API base: Slack's own, unless the
// daemon's environment names another in BELLWETHER_SLACK_API_URL, as a test's
// fake Slack does.

/** A Slack answer that is not `ok`, or an HTTP status that is not 2xx. */
export class SlackError extends Error {
  /** @param {string} method @param {string} code @param {{ retryAfterMs?: number, needed?: string }} [extra] */
  constructor(method, code, extra = {}) {
    super(`Slack refused ${method}: ${code}${extra.needed ? ` (the token needs ${extra.needed})` : ''}`);
    this.method = method;
    this.code = code;
    this.retryAfterMs = extra.retryAfterMs;
    this.needed = extra.needed;
  }
}

/** The codes no retry fixes until someone changes the token. */
export const AUTH_CODES = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'missing_scope', 'not_allowed_token_type']);

/** @param {NodeJS.ProcessEnv} [env] */
export function slackApiBase(env = process.env) {
  const base = env['BELLWETHER_SLACK_API_URL'] || 'https://slack.com/api/';
  return base.endsWith('/') ? base : `${base}/`;
}

/**
 * @typedef {{ token: string, base?: string, fetch?: (url: string, init: RequestInit) => Promise<Response>, signal?: AbortSignal }} SlackOptions
 * @typedef {(method: string, params: Record<string, string>) => Promise<any>} SlackCall
 */

/**
 * One Web API call, form-encoded. A 429 becomes a SlackError with code
 * `ratelimited` and the wait Slack asked for.
 * @param {string} method
 * @param {Record<string, string>} params
 * @param {SlackOptions} options
 * @returns {Promise<any>}
 */
export async function slackCall(method, params, options) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const response = await fetcher(`${options.base ?? slackApiBase()}${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: new URLSearchParams(params).toString(),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (response.status === 429) {
    const seconds = Number(response.headers.get('retry-after') ?? '');
    throw new SlackError(method, 'ratelimited', { retryAfterMs: (Number.isFinite(seconds) && seconds > 0 ? seconds : 30) * 1000 });
  }
  if (!response.ok) throw new SlackError(method, `http_${response.status}`);
  /** @type {any} */
  const body = await response.json();
  if (!body || body.ok !== true) throw new SlackError(method, String(body?.error ?? 'unknown_error'), body?.needed ? { needed: String(body.needed) } : {});
  return body;
}

/**
 * A call bound to a token, which waits out a rate limit and tries again, up
 * to five times, telling `onWait` each time.
 * @param {SlackOptions & { onWait?: (method: string, ms: number) => void, sleep?: (ms: number) => Promise<void> }} options
 * @returns {SlackCall}
 */
export function slackClient(options) {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  return async (method, params) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await slackCall(method, params, options);
      } catch (error) {
        if (!(error instanceof SlackError) || error.code !== 'ratelimited' || attempt >= 4) throw error;
        options.onWait?.(method, error.retryAfterMs ?? 30_000);
        await sleep(error.retryAfterMs ?? 30_000);
      }
    }
  };
}

/** A Slack timestamp, `1733130000.000100`, as an ISO time. @param {string} ts */
export function tsToIso(ts) {
  const seconds = Number(ts);
  return new Date(Number.isFinite(seconds) ? Math.round(seconds * 1000) : Date.now()).toISOString();
}

/** A time in milliseconds as a Slack timestamp. @param {number} ms */
export function msToTs(ms) {
  return `${Math.floor(ms / 1000)}.000000`;
}
