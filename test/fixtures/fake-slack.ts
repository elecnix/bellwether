// A fake Slack Web API for the packaged Slack plugins' tests. It listens on
// 127.0.0.1, answers `<base>/<method>` with a form-encoded body the way Slack
// does, checks the bearer token, and records every call, so a case can tell
// what a plugin read and that it posted nothing it should not have. Every
// channel, user and token is synthetic.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeMessage {
  ts: string;
  text?: string;
  user?: string;
  username?: string;
  thread_ts?: string;
  attachments?: unknown[];
  blocks?: unknown[];
}

export interface FakeSlackCall {
  method: string;
  params: Record<string, string>;
  token: string;
}

export interface FakeSlack {
  /** The base a plugin's BELLWETHER_SLACK_API_URL names. */
  base: string;
  calls: FakeSlackCall[];
  /** Messages per channel id. A case adds to them while the plugin runs. */
  history: Record<string, FakeMessage[]>;
  /** The token the fake accepts. */
  token: string;
  /** Answers to give before the normal one, per method: a status code with a Retry-After, or a Slack error. */
  failNext: Record<string, ({ status: 429; retryAfter: number } | { error: string })[]>;
  /** Extra methods a test answers itself. */
  handlers: Record<string, (params: Record<string, string>) => Record<string, unknown>>;
  close(): Promise<void>;
}

export async function startFakeSlack(token = 'xoxb-example-token'): Promise<FakeSlack> {
  const fake: Omit<FakeSlack, 'base' | 'close'> = { calls: [], history: {}, token, failNext: {}, handlers: {} };
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      const method = (request.url ?? '').replace(/^\/api\//, '').split('?')[0] ?? '';
      const params = Object.fromEntries(new URLSearchParams(body));
      const auth = String(request.headers['authorization'] ?? '').replace(/^Bearer /, '');
      fake.calls.push({ method, params, token: auth });
      const send = (status: number, json: Record<string, unknown>, headers: Record<string, string> = {}) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(JSON.stringify(json));
      };
      const failure = fake.failNext[method]?.shift();
      if (failure && 'status' in failure) return send(429, { ok: false, error: 'ratelimited' }, { 'retry-after': String(failure.retryAfter) });
      if (failure) return send(200, { ok: false, error: failure.error });
      if (auth !== fake.token) return send(200, { ok: false, error: 'invalid_auth' });
      const handler = fake.handlers[method];
      if (handler) return send(200, { ok: true, ...handler(params) });
      if (method === 'conversations.history') {
        const channel = params['channel'] ?? '';
        if (!(channel in fake.history)) return send(200, { ok: false, error: 'channel_not_found' });
        const oldest = Number(params['oldest'] ?? '0');
        const latest = params['latest'] ? Number(params['latest']) : Infinity;
        const all = (fake.history[channel] ?? []).filter((message) => Number(message.ts) > oldest && Number(message.ts) <= latest).sort((a, b) => Number(b.ts) - Number(a.ts));
        const limit = Math.min(Number(params['limit'] ?? '100'), 2);
        const start = Number(params['cursor'] ?? '0');
        const more = start + limit < all.length;
        return send(200, { ok: true, messages: all.slice(start, start + limit), has_more: more, response_metadata: { next_cursor: more ? String(start + limit) : '' } });
      }
      send(200, { ok: false, error: 'unknown_method' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return Object.assign(fake, {
    base: `http://127.0.0.1:${port}/api/`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
}
