// A fake Slack Web API for the packaged Slack plugins' tests. It listens on
// 127.0.0.1, answers `<base>/<method>` with a form-encoded body the way Slack
// does, checks the bearer token, and records every call, so a case can tell
// what a plugin read and that it posted nothing it should not have. Every
// channel, user and token is synthetic.
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { acceptUpgrade, readFrames, textFrame } from './websocket.ts';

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
  /** The app-level token `apps.connections.open` takes. */
  appToken: string;
  /** The bot's own user id, which `auth.test` answers. */
  botUser: string;
  /** The direct-message channels `conversations.list` answers, each with its other member. */
  ims: { id: string; user: string }[];
  /** The Socket Mode connections open now, and the envelope ids each client acknowledged. */
  sockets: Set<Socket>;
  acks: string[];
  /** How many Socket Mode connections opened, ever. */
  opened: number;
  /** How many of the next Socket Mode connections open and never say hello. */
  silent: number;
  /** Send one Events API event over every open Socket Mode connection. */
  sendEvent(event: Record<string, unknown>): void;
  /** Close every Socket Mode connection from the server's side. */
  dropSockets(): void;
  close(): Promise<void>;
}

export async function startFakeSlack(token = 'xoxb-example-token', appToken = 'xapp-example-token'): Promise<FakeSlack> {
  const sockets = new Set<Socket>();
  const fake: Omit<FakeSlack, 'base' | 'close' | 'sendEvent' | 'dropSockets'> = { calls: [], history: {}, token, failNext: {}, handlers: {}, appToken, botUser: 'UEXAMPLEBOT', ims: [], sockets, acks: [], opened: 0, silent: 0 };
  let port = 0;
  let envelopes = 0;
  let posted = 1_800_000_000;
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
      if (method === 'apps.connections.open') return auth === fake.appToken ? send(200, { ok: true, url: `ws://127.0.0.1:${port}/socket` }) : send(200, { ok: false, error: 'invalid_auth' });
      if (auth !== fake.token) return send(200, { ok: false, error: 'invalid_auth' });
      const handler = fake.handlers[method];
      if (handler) return send(200, { ok: true, ...handler(params) });
      if (method === 'auth.test') return send(200, { ok: true, user_id: fake.botUser });
      if (method === 'conversations.list') return send(200, { ok: true, channels: fake.ims, response_metadata: { next_cursor: '' } });
      if (method === 'reactions.add') return send(200, { ok: true });
      if (method === 'chat.postMessage') return send(200, { ok: true, channel: params['channel'], ts: `${(posted += 1)}.000100` });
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
  server.on('upgrade', (request, socket: Socket) => {
    acceptUpgrade(request, socket);
    sockets.add(socket);
    fake.opened += 1;
    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      const { frames, rest } = readFrames(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const frame of frames) {
        if (frame.opcode === 8) {
          socket.end(Buffer.from([0x88, 0]));
          sockets.delete(socket);
        } else if (frame.opcode === 1) {
          try {
            const ack = JSON.parse(frame.text) as { envelope_id?: string };
            if (ack.envelope_id) fake.acks.push(ack.envelope_id);
          } catch {
            // Not an acknowledgement.
          }
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
    if (fake.silent > 0) fake.silent -= 1;
    else socket.write(textFrame(JSON.stringify({ type: 'hello', num_connections: sockets.size })));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  return Object.assign(fake, {
    base: `http://127.0.0.1:${port}/api/`,
    sendEvent(event: Record<string, unknown>) {
      envelopes += 1;
      const frame = textFrame(JSON.stringify({ envelope_id: `env-example-${envelopes}`, type: 'events_api', payload: { event } }));
      for (const socket of sockets) socket.write(frame);
    },
    dropSockets() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
}
