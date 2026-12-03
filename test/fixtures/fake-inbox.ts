// A fake inbox for the inbox-spawner plugin's tests: the spawner side of
// your-attention's SPEC.md, "Pairing" and "Spawners". It answers
// `POST /v1/pair` and `GET /v1/pair/<id>`, opens `/v1/ws?spawner=<id>`,
// checks the sign-in and the hello the way the inbox does, acknowledges each
// step, and records every frame, so a case can send a start request and read
// what the spawner answered. Every name and token is synthetic.
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { acceptUpgrade, closeFrame, readFrames, textFrame } from './websocket.ts';

export type Frame = Record<string, unknown> & { type: string };

export interface PairRequest {
  id: string;
  name: string;
  role: string;
  hosts: string[];
  status: 'pending' | 'approved' | 'denied';
  token?: string;
  taken?: boolean;
}

export interface FakeInbox {
  url: string;
  pairs: PairRequest[];
  /** Every frame a spawner sent, in order, with the connection it came on. */
  frames: (Frame & { connection: number })[];
  /** How many sockets the spawner opened. */
  opened: number;
  approve(index?: number): void;
  deny(index?: number): void;
  /** Send a start request now, or after the next hello when no socket is open. */
  start(frame: Frame): void;
  /** Close every open socket with a code, as the inbox does. */
  closeSockets(code: number, reason?: string): void;
  /** Revoke every token: the open sockets close with 4401, and a later sign-in gets 4401. */
  revoke(): void;
  framesOf(type: string): (Frame & { connection: number })[];
  until<T>(what: string, check: () => T | undefined | false, timeoutMs?: number): Promise<T>;
  close(): Promise<void>;
}

export async function startFakeInbox(): Promise<FakeInbox> {
  const pairs: PairRequest[] = [];
  const frames: (Frame & { connection: number })[] = [];
  const open = new Map<Socket, { connection: number; hello: boolean }>();
  const revoked = new Set<string>();
  const waiting: Frame[] = [];
  let connections = 0;

  const approvedHosts = (token: string): string[] | undefined => pairs.find((pair) => pair.token === token && !revoked.has(token))?.hosts;
  const send = (socket: Socket, frame: Frame): void => {
    if (!socket.destroyed) socket.write(textFrame(JSON.stringify(frame)));
  };
  const shut = (socket: Socket, code: number, reason: string): void => {
    send(socket, { type: 'error', error: reason });
    if (!socket.destroyed) socket.end(closeFrame(code, reason));
    open.delete(socket);
  };

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake');
    const reply = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (request.method === 'POST' && url.pathname === '/v1/pair') {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      request.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { name?: string; role?: string; hosts?: string[] };
        if (parsed.role !== 'spawner' || !Array.isArray(parsed.hosts) || parsed.hosts.length < 1 || parsed.hosts.length > 16) return reply(400, { error: 'a spawner pairs with 1 to 16 hosts' });
        const pair: PairRequest = { id: `pair-example-${pairs.length + 1}`, name: String(parsed.name ?? ''), role: parsed.role, hosts: parsed.hosts, status: 'pending' };
        pairs.push(pair);
        reply(201, { id: pair.id, code: '123456' });
      });
      return;
    }
    const polled = /^\/v1\/pair\/([^/]+)$/.exec(url.pathname);
    if (request.method === 'GET' && polled) {
      const pair = pairs.find((entry) => entry.id === polled[1]);
      if (!pair) return reply(404, { error: 'no such pairing' });
      if (pair.status === 'approved' && !pair.taken) {
        pair.taken = true;
        return reply(200, { status: 'approved', token: pair.token });
      }
      return reply(200, { status: pair.status });
    }
    reply(404, { error: 'not found' });
  });

  server.on('upgrade', (request, socket: Socket) => {
    const url = new URL(request.url ?? '/', 'http://fake');
    if (url.pathname !== '/v1/ws' || !url.searchParams.get('spawner')) {
      socket.destroy();
      return;
    }
    acceptUpgrade(request, socket);
    connections += 1;
    const state = { connection: connections, hello: false };
    open.set(socket, state);
    let token = String(request.headers['authorization'] ?? '').replace(/^Bearer /, '') || undefined;
    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      const { frames: got, rest } = readFrames(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const raw of got) {
        if (raw.opcode === 8) {
          socket.end(closeFrame(1000));
          open.delete(socket);
          continue;
        }
        if (raw.opcode !== 1) continue;
        const frame = JSON.parse(raw.text) as Frame;
        frames.push({ ...frame, connection: state.connection });
        if (frame.type === 'auth' && !token) {
          token = String(frame['token'] ?? '');
          continue;
        }
        if (!state.hello) {
          const approved = token ? approvedHosts(token) : undefined;
          if (!approved) return shut(socket, 4401, 'the token is unknown or revoked');
          const hosts = Array.isArray(frame['hosts']) ? (frame['hosts'] as string[]) : [];
          if (frame.type !== 'spawner-hello' || !hosts.length || !hosts.includes(String(frame['self']))) return shut(socket, 4400, 'the first frame is not a valid hello');
          const outside = hosts.find((host) => !approved.includes(host));
          if (outside) return shut(socket, 4403, `the pairing did not approve ${outside}`);
          state.hello = true;
          for (const start of waiting.splice(0)) send(socket, start);
          continue;
        }
        if (frame.type === 'ping') send(socket, { type: 'pong' });
        else if (typeof frame['id'] === 'string' && frame.type.startsWith('start-') && frame.type !== 'start-state') send(socket, { type: 'ack', id: frame['id'] });
      }
    });
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => open.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const pick = (index: number | undefined): PairRequest => {
    const pair = index === undefined ? pairs.at(-1) : pairs[index];
    if (!pair) throw new Error('no pairing request to answer');
    return pair;
  };
  return {
    url: `http://127.0.0.1:${port}`,
    pairs,
    frames,
    get opened() {
      return connections;
    },
    approve(index) {
      const pair = pick(index);
      pair.status = 'approved';
      pair.token = `example-spawner-token-${crypto.randomBytes(4).toString('hex')}`;
    },
    deny(index) {
      pick(index).status = 'denied';
    },
    start(frame) {
      const live = [...open].find(([, state]) => state.hello);
      if (live) send(live[0], frame);
      else waiting.push(frame);
    },
    closeSockets(code, reason = '') {
      for (const socket of [...open.keys()]) shut(socket, code, reason);
    },
    revoke() {
      for (const pair of pairs) if (pair.token) revoked.add(pair.token);
      for (const socket of [...open.keys()]) shut(socket, 4401, 'the token is unknown or revoked');
    },
    framesOf(type) {
      return frames.filter((frame) => frame.type === type);
    },
    async until(what, check, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = check();
        if (value !== undefined && value !== false) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of open.keys()) socket.destroy();
        open.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
