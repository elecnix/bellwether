// A stand-in for the inbox a widening card goes to (issue #884): an HTTP server
// that answers `GET /v1/cards/<id>` for the daemon's read-back, and a
// `your-attention` command whose `post`, `watch` and `ack` talk to it. A case
// changes a card or answers it through `card()` and `answer()`, and `wake()`
// prints an answer line on the watch stream, whatever the server holds.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export interface FakeCardInbox {
  url: string;
  token: string;
  /** The `your-attention` command to run. */
  bin: string;
  /** The environment that points Bellwether at this inbox and command. */
  env: NodeJS.ProcessEnv;
  /** The card the inbox holds, to change in place. */
  card(id: string): Record<string, unknown>;
  /** The ids of the posted cards, oldest first. */
  posted(): string[];
  /** Store an answer that picks `choice`, and wake the watch. */
  answer(id: string, choice: string, comment?: string): void;
  /** Replace the answer the read-back returns. */
  stored(id: string, answer: Record<string, unknown>): void;
  /** Print one line on the watch stream. */
  wake(line: unknown): void;
  /** How the read-back fails from now on. */
  breakReads(how: 'status' | 'hang' | 'garbage'): void;
  acked: string[];
  close(): Promise<void>;
}

const SCRIPT = `#!/usr/bin/env node
const http = require('node:http');
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => rest.flatMap((value, at) => (value === name ? [rest[at + 1]] : []));
const base = process.env.FAKE_INBOX_URL;
const send = async (path, body) => (await fetch(base + path, { method: 'POST', body: JSON.stringify(body) })).text();
if (command === 'post') {
  send('/fake/post', { agent: flag('--agent')[0], title: flag('--title')[0], text: flag('--text')[0], options: flag('--option'), priority: flag('--priority')[0] }).then((id) => console.log(id));
} else if (command === 'ack') {
  send('/fake/ack', { id: rest[0] });
} else if (command === 'watch') {
  http.get(base + '/fake/watch', (res) => res.pipe(process.stdout));
}
`;

export async function fakeCardInbox(dir: string): Promise<FakeCardInbox> {
  const cards = new Map<string, { card: Record<string, unknown>; answer?: Record<string, unknown> }>();
  const watchers = new Set<http.ServerResponse>();
  const backlog: string[] = [];
  const acked: string[] = [];
  const token = 'fake-agent-token';
  let broken: 'status' | 'hang' | 'garbage' | undefined;
  const wake = (line: unknown): void => {
    const text = `${JSON.stringify(line)}\n`;
    backlog.push(text);
    for (const res of watchers) res.write(text);
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      const url = req.url ?? '';
      if (url === '/fake/watch') {
        watchers.add(res);
        res.writeHead(200);
        res.flushHeaders();
        for (const line of backlog) res.write(line);
        return;
      }
      if (url === '/fake/post') {
        const sent = JSON.parse(body) as { agent: string; title: string; text: string; options: string[]; priority: string };
        const id = `card-${cards.size + 1}`;
        const options = sent.options.map((label, i) => ({ id: `o${i + 1}`, label }));
        cards.set(id, { card: { id, agent: sent.agent, kind: 'ask', deliver: 'stream', replies: [], createdAt: Date.now(), updatedAt: Date.now(), title: sent.title, text: sent.text, options, priority: sent.priority, version: 1 } });
        return void res.end(id);
      }
      if (url === '/fake/ack') {
        acked.push((JSON.parse(body) as { id: string }).id);
        return void res.end('ok');
      }
      const id = /^\/v1\/cards\/([^/?]+)$/.exec(url)?.[1];
      const held = id ? cards.get(id) : undefined;
      if (broken === 'hang') return;
      if (broken === 'garbage') return void res.end('not json');
      if (broken === 'status' || req.headers.authorization !== `Bearer ${token}` || !held) {
        res.writeHead(403);
        return void res.end('{}');
      }
      res.end(JSON.stringify(held));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const bin = path.join(dir, 'your-attention');
  fs.writeFileSync(bin, SCRIPT, { mode: 0o755 });
  const held = (id: string) => {
    const found = cards.get(id);
    if (!found) throw new Error(`the fake inbox holds no card ${id}`);
    return found;
  };
  return {
    url,
    token,
    bin,
    env: { ...process.env, BELLWETHER_YOUR_ATTENTION: bin, FAKE_INBOX_URL: url, YOUR_ATTENTION_URL: url, YOUR_ATTENTION_TOKEN: token },
    card: (id) => held(id).card,
    posted: () => [...cards.keys()],
    answer: (id, choice, comment = '') => {
      held(id).answer = { card: id, version: held(id).card['version'], values: { choice }, comment };
      wake({ type: 'answer', card: held(id).card, answer: held(id).answer });
    },
    stored: (id, answer) => (held(id).answer = answer),
    wake,
    breakReads: (how) => (broken = how),
    acked,
    close: async () => {
      for (const res of watchers) res.end();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
