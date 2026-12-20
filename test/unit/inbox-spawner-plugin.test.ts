// The inbox-spawner plugin's decisions that need no socket (issue #595):
// which inbox it serves, how a start request becomes a resume request, and
// which of the inbox's reasons a daemon refusal becomes.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { slug } from '../../src/core/paths.ts';
import { ensureMachineId, findInbox, InboxSpawner, refusalOf, sleep, resumeRequestOf, shortHost, machineKeyFile } from '../../plugins/inbox-spawner/spawner.js';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

function home(): string {
  const dir = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'inbox-spawner-'));
  fs.mkdirSync(path.join(dir, '.your-attention'), { mode: 0o700 });
  return dir;
}

const write = (dir: string, file: string, value: unknown) => fs.writeFileSync(path.join(dir, '.your-attention', file), JSON.stringify(value), { mode: 0o600 });

test('a sleep adds one listener while it waits and takes it off when the timer fires (issue #862)', async () => {
  const signal = new AbortController().signal;
  const waiting = sleep(50, signal);
  assert.equal(getEventListeners(signal, 'abort').length, 1, 'one listener while the sleep waits');
  await waiting;
  assert.equal(getEventListeners(signal, 'abort').length, 0, 'none once the timer fired');
  for (let n = 0; n < 50; n++) await sleep(1, signal);
  assert.equal(getEventListeners(signal, 'abort').length, 0, 'many sleeps on one signal leave none behind');
  const stop = new AbortController();
  const cut = sleep(5_000, stop.signal);
  stop.abort();
  await cut;
  assert.equal(getEventListeners(stop.signal, 'abort').length, 0, 'an abort that ends a sleep takes its listener off');
});

test('the spawner finds the inbox in your-attention order: the variable, then client.json, then server.json', () => {
  const dir = home();
  assert.equal(findInbox({}, dir), undefined, 'nothing configured, no inbox');
  write(dir, 'server.json', { url: 'http://127.0.0.1:7010', port: 7010, pid: 1 });
  assert.deepEqual(findInbox({}, dir), { url: 'http://127.0.0.1:7010', source: path.join(dir, '.your-attention', 'server.json') });
  write(dir, 'client.json', { id: 'example-client', token: 'example-agent-token', url: 'https://inbox.example.com/i/example/' });
  assert.deepEqual(findInbox({}, dir), { url: 'https://inbox.example.com/i/example', source: path.join(dir, '.your-attention', 'client.json') });
  assert.deepEqual(findInbox({ YOUR_ATTENTION_URL: 'http://example.test:9' }, dir), { url: 'http://example.test:9', source: 'YOUR_ATTENTION_URL' });
  const moved = home();
  fs.mkdirSync(path.join(moved, 'elsewhere'), { mode: 0o700 });
  fs.writeFileSync(path.join(moved, 'elsewhere', 'server.json'), JSON.stringify({ url: 'http://127.0.0.1:7011' }), { mode: 0o600 });
  assert.equal(findInbox({ YOUR_ATTENTION_HOME: path.join(moved, 'elsewhere') }, moved)?.url, 'http://127.0.0.1:7011', 'YOUR_ATTENTION_HOME moves the files');
  fs.writeFileSync(path.join(moved, 'elsewhere', 'server.json'), '{"url": "http://127.0.0.1:70', { mode: 0o600 });
  assert.equal(findInbox({ YOUR_ATTENTION_HOME: path.join(moved, 'elsewhere') }, moved), undefined, 'a file written halfway is no inbox');
});

test("a start becomes a resume request for the session's registry id, as the person's act, for its host, and with no text of its own", () => {
  const start = { type: 'start', id: 's_example1', key: 'c1:2', card: 'c1', agent: 'claude:8d93-example', harness: 'claude', session: '8d93-example', host: 'example-self', origin: {}, by: 'person', why: 'answer', at: 1 };
  const request = resumeRequestOf(start);
  assert.ok(request && !('refused' in request));
  assert.equal(request.key, 'inbox:c1:2');
  assert.equal(request.to, `session:claude-code-${slug('8d93-example')}`);
  assert.equal(request.by, 'person');
  assert.equal(request.card, 'c1');
  assert.equal(request.host, 'example-self', 'the host the start names, after the spawner checked it');
  assert.equal(request.text, '', 'the inbox delivers the answer itself once the session connects');
  const pi = resumeRequestOf({ ...start, harness: 'pi', session: '01a0e499-7d56-72d0', why: 'command' });
  assert.ok(pi && !('refused' in pi));
  assert.equal(pi.to, `session:pi-${slug('01a0e499-7d56-72d0')}`);
  assert.equal(pi.text, '');
  const noHost = resumeRequestOf({ ...start, host: undefined });
  assert.ok(noHost && !('refused' in noHost));
  assert.equal(noHost.host, undefined, 'a start with no host carries none');
  assert.deepEqual(resumeRequestOf({ ...start, harness: 'codex' }), { refused: { reason: 'harness missing', detail: 'this spawner starts claude and pi sessions, and codex is neither' } });
  assert.deepEqual(resumeRequestOf({ ...start, session: '../etc' }), { refused: { reason: 'not allowed', detail: 'the session id is not one a harness takes' } });
  assert.deepEqual(resumeRequestOf({ ...start, by: 'agent' }), { refused: { reason: 'not allowed', detail: 'this spawner starts a session only when the person asks' } });
});

test("a daemon refusal keeps the reason it starts with, and names a gone transcript and another machine's session as the inbox's reasons", () => {
  assert.deepEqual(refusalOf('already live: herdr shows the session of writer in a pane now'), { reason: 'already live', detail: 'herdr shows the session of writer in a pane now' });
  assert.deepEqual(refusalOf('machine busy: this machine\'s band is high (load 9)'), { reason: 'machine busy', detail: "this machine's band is high (load 9)" });
  assert.equal(refusalOf('no such agent: nothing on this machine answers to session:claude-code-x').reason, 'no such agent');
  assert.equal(refusalOf('worktree unrecoverable: abc1234').reason, 'worktree unrecoverable');
  assert.equal(refusalOf('not allowed: session claude-code-x names claude-code session x, and its session file is gone (/example/x.jsonl does not exist), so there is nothing to resume.').reason, 'transcript gone');
  assert.deepEqual(refusalOf('consulted now: a knowledge consultation reads writer now'), { reason: 'consulted now', detail: 'a knowledge consultation reads writer now' });
  assert.deepEqual(refusalOf('not allowed: writer ran on machine example-far, whose own daemon resumes it there'), { reason: 'no such agent', detail: 'writer ran on machine example-far, whose own daemon resumes it there' }, 'another machine passes the request to its spawner');
  assert.equal(refusalOf('not allowed: the visibility of plugin inbox-spawner does not include session:x').reason, 'not allowed', 'an authority refusal ends the request');
  assert.deepEqual(refusalOf('no parent record: example-parent freed child c1'), { reason: 'no parent record', detail: 'example-parent freed child c1' }, 'a reason outside the inbox list goes as given');
  assert.equal(refusalOf(`not allowed: ${'x'.repeat(900)}`).detail.length, 500);
});

test('the sentences the plugin reads are the ones the daemon writes', () => {
  const read = (file: string) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'src', ...file.split('/')), 'utf8');
  assert.match(read('core/session-resume.ts'), /its session file is gone/);
  assert.match(read('daemon/resume-service.ts'), /refuse\('not allowed', `\$\{[\w.]+\.name\} ran on machine \$\{hostOf\([\w.]+\)\}, whose own daemon resumes it there`\)/);
});

test("a host is the machine name up to its first dot, as a card's origin gives it", () => {
  assert.equal(shortHost('hawthorne.example.lan'), 'hawthorne');
  assert.equal(shortHost('example-self'), 'example-self');
  assert.equal(shortHost(''), 'localhost');
});

test('the machine key gives one id, kept at the your-attention home and shared with the agent client', () => {
  const dir = home();
  const options = { env: { YOUR_ATTENTION_HOME: dir }, home: dir };
  const id = ensureMachineId(options);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(ensureMachineId(options), id, 'a second call answers the same id');
  const file = machineKeyFile(options);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('machine-key')), ['machine-key'], 'the mint links its key into place and leaves no temporary file');
});

test('a machine key another client is still writing is read once its bytes land, not reported corrupt', async () => {
  const dir = home();
  const options = { env: { YOUR_ATTENTION_HOME: dir }, home: dir };
  const file = machineKeyFile(options);
  // Empty file at first, as a concurrent `wx` create leaves it; the PEM lands
  // 30 ms later.
  fs.writeFileSync(file, '');
  const pem = String(crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
  // Another process finishes the write, as a concurrent client does: a timer
  // in this process cannot fire while the reader waits.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => require("node:fs").writeFileSync(process.env.KEY_FILE, process.env.KEY_PEM), 30)'], {
    env: { ...process.env, KEY_FILE: file, KEY_PEM: pem },
    stdio: 'ignore',
  });
  try {
    const id = ensureMachineId(options);
    assert.match(id, /^[0-9a-f]{32}$/, 'the reader returns the winner\'s id');
  } finally {
    child.unref();
  }
});

test('a start whose card names the machine id reaches the spawner although the host was renamed', async () => {
  const dir = home();
  const id = '0123456789abcdef0123456789abcdef';
  const frames: Record<string, unknown>[] = [];
  const spawner = new InboxSpawner({
    stateDir: dir,
    env: { YOUR_ATTENTION_HOME: dir },
    home: dir,
    hostname: 'MacBookPro-de-Nicolas-6181',
    machineId: id,
    machines: () => [],
    resume: async () => ({ outcome: 'resumed', paneId: 'w1:p2' }),
    status: () => {},
    signal: new AbortController().signal,
    WebSocket: globalThis.WebSocket,
  });
  // What a hello does: the approved machine ids are what a start may name.
  const pairing = { url: 'http://inbox.test', token: 't', id: 's1', hosts: ['MacBookPro-de-Nicolas-6181'], machines: [{ host: 'MacBookPro-de-Nicolas-6181', id }] };
  assert.deepEqual(spawner.helloMachines(pairing), [{ host: 'MacBookPro-de-Nicolas-6181', id }]);
  spawner.hosts = ['MacBookPro-de-Nicolas-6181'];
  spawner.machineIds = spawner.helloMachines(pairing);
  spawner.send = (frame: unknown) => void frames.push(frame as Record<string, unknown>);
  await spawner.handleStart({ type: 'start', id: 's_a', key: 'c1:1', card: 'c1', agent: 'claude:8d93', harness: 'claude', session: '8d93', host: 'MacBookPro-de-Nicolas-6097', machine: id, by: 'person', why: 'answer', at: 1 });
  const types = frames.map((frame) => frame['type']);
  assert.ok(types.includes('start-started'), types.join(', '));
  assert.ok(!types.includes('start-refused'), 'the renamed host does not matter when the id matches');

  const wrong = new InboxSpawner({ stateDir: dir, env: { YOUR_ATTENTION_HOME: dir }, home: dir, hostname: 'MacBookPro-de-Nicolas-6181', machineId: 'ffffffffffffffffffffffffffffffff', machines: () => [], resume: async () => ({ outcome: 'resumed' }), status: () => {}, signal: new AbortController().signal, WebSocket: globalThis.WebSocket });
  wrong.hosts = ['MacBookPro-de-Nicolas-6181'];
  wrong.machineIds = spawner.machineIds;
  const refused: Record<string, unknown>[] = [];
  wrong.send = (frame: unknown) => void refused.push(frame as Record<string, unknown>);
  await wrong.handleStart({ type: 'start', id: 's_b', key: 'c2:1', card: 'c2', agent: 'claude:8d93', harness: 'claude', session: '8d93', host: 'MacBookPro-de-Nicolas-6097', machine: 'ffffffffffffffffffffffffffffffff', by: 'person', why: 'answer', at: 2 });
  assert.equal(refused.find((frame) => frame['type'] === 'start-refused')?.['reason'], 'not allowed');
});

test("a hello keeps this machine's machine id after a Bonjour rename, under the label the pairing approved", () => {
  const dir = home();
  const id = '0123456789abcdef0123456789abcdef';
  const spawner = new InboxSpawner({
    stateDir: dir,
    env: { YOUR_ATTENTION_HOME: dir },
    home: dir,
    // macOS appended a number to the name after a collision, and a restart paired for the old one.
    hostname: 'MacBookPro-de-Nicolas-7177',
    machineId: id,
    machines: () => [],
    resume: async () => ({ outcome: 'resumed' }),
    status: () => {},
    signal: new AbortController().signal,
    WebSocket: globalThis.WebSocket,
  });
  const pairing = { url: 'http://inbox.test', token: 't', id: 's1', hosts: ['MacBookPro-de-Nicolas-6344', 'hawthorne'], machines: [{ host: 'MacBookPro-de-Nicolas-6344', id }] };
  assert.deepEqual(spawner.helloMachines(pairing), [{ host: 'MacBookPro-de-Nicolas-6344', id }], 'the id rides under the label the person approved');
  assert.deepEqual(spawner.helloHosts(pairing), ['MacBookPro-de-Nicolas-6344'], 'the approved label stands in for the name today, so the id is not dropped from the hello');
  assert.deepEqual(spawner.helloMachines({ ...pairing, machines: [{ host: 'MacBookPro-de-Nicolas-6344', id: 'ffffffffffffffffffffffffffffffff' }] }), [], 'a machine id the pairing did not approve is left out');
  const sibling = new InboxSpawner({ stateDir: dir, env: { YOUR_ATTENTION_HOME: dir }, home: dir, hostname: 'MacBookPro-de-Nicolas-7177', machineId: id, machines: () => ['hawthorne'], resume: async () => ({ outcome: 'resumed' }), status: () => {}, signal: new AbortController().signal, WebSocket: globalThis.WebSocket });
  assert.deepEqual(sibling.helloHosts({ ...pairing, hosts: ['hawthorne'], machines: [{ host: 'MacBookPro-de-Nicolas-6344', id }] }), ['hawthorne'], 'a label outside the approved hosts is never sent');
});

test('the spawner keeps its pairing when the inbox answers at another address with the same id', async () => {
  const dir = home();
  const answers: Record<string, unknown> = { 'http://127.0.0.1:4815': { id: 'db9abc9cda69f5b8' }, 'http://192.168.2.165:4815': { id: 'other' } };
  const fetch = async (url: URL | RequestInfo, _init?: RequestInit) => {
    const body = answers[new URL(String(url)).origin];
    return new Response(JSON.stringify(body ?? {}), { status: body === undefined ? 500 : 200, headers: { 'content-type': 'application/json' } });
  };
  const spawner = new InboxSpawner({
    stateDir: dir,
    env: { YOUR_ATTENTION_HOME: dir },
    home: dir,
    machineId: '0123456789abcdef0123456789abcdef',
    machines: () => [],
    fetch,
    resume: async () => ({ outcome: 'resumed' }),
    status: () => {},
    signal: new AbortController().signal,
    WebSocket: globalThis.WebSocket,
  });
  const pairing = { url: 'http://192.168.2.165:4815', token: 't', id: 's1', hosts: ['hawthorne'], inbox: 'db9abc9cda69f5b8' };
  assert.equal(await spawner.sameInbox(pairing, 'http://127.0.0.1:4815'), true, 'a restart moved the address of the same inbox');
  assert.equal(await spawner.sameInbox({ ...pairing, inbox: undefined }, 'http://127.0.0.1:4815'), false, 'a pairing made before the id was kept asks again');
  assert.equal(await spawner.sameInbox(pairing, 'http://192.168.2.165:4815'), false, 'another inbox at the old address is not this one');
});
