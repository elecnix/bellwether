// Tier 2: a parent seals a value to a child, and the value never touches the
// record, the spool, a log, the event stream or a tool result. A daemon runs
// against the fake herdr, each side of the secret is the real adapter code
// (`src/integrations/secret-tools.ts`) on its own daemon connection, and the
// only file that holds the value is the one the child reads.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { bellwetherHome, registryPath, secretFilePath, spoolPath } from '../../src/core/paths.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { SecretAdapter } from '../../src/integrations/secret-tools.ts';
import { newSealKeys, sealValue } from '../../src/core/sealed.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const VALUE = 'test-sealed-value-7c1f0a94';
const NAME = 'BENCH_TOKEN';

interface Room {
  root: string;
  home: string;
  socketPath: string;
  fake: FakeHerdr;
  world: FakeWorld;
  parentId: string;
  parent: DaemonClient;
  child: DaemonClient;
  said: string[];
  parentSaid: string[];
  events: OutboxEntry[];
  parentSecrets: SecretAdapter;
  childSecrets: SecretAdapter;
  daemon: Awaited<ReturnType<typeof startDaemon>>;
}

async function room(t: test.TestContext, kids = [{ id: 'child-bench', name: 'bench', pane: 'w1:p1' }]): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-secret-');
  const world = fakeWorld('w1');
  for (const kid of kids) world.add({ pane_id: kid.pane, agent: 'pi', agent_status: 'idle', name: kid.name });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const parentSession = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('pi', parentSession, root, { paneId: 'w1:p0', workspaceId: 'w1' })).id;
  for (const kid of kids) upsertChild(parentId, childRecord(kid));
  const parent = await DaemonClient.connect({ harness: 'pi', session: parentSession, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath, accepts: ['message', 'tools'] }, { socketPath, home, spawn: false });
  const events: OutboxEntry[] = [];
  parent.onEvents((entries) => events.push(...entries));
  const child = await DaemonClient.connect({ harness: 'pi', session: 'session-child', cwd: root, host: os.hostname(), paneId: 'w1:p1', depth: 1, herdrSocket: fake.socketPath, childId: kids[0]?.id ?? 'child-bench', reportsTo: parentId, accepts: ['message', 'tools'], instance: 'instance-a' }, { socketPath, home, spawn: false });
  const said: string[] = [];
  const parentSaid: string[] = [];
  const childSecrets = new SecretAdapter({ client: child, childId: kids[0]?.id ?? 'child-bench', home, tell: (text) => void said.push(text), log: () => {} });
  childSecrets.start();
  const parentSecrets = new SecretAdapter({ client: parent, home, tell: (text) => void parentSaid.push(text), log: () => {} });
  parentSecrets.start();
  t.after(async () => {
    childSecrets.stop();
    parentSecrets.stop();
    await child.close();
    await parent.close();
    await daemon.close();
    await fake.stop();
  });
  return { root, home, socketPath, fake, world, parentId, parent, child, said, parentSaid, events, parentSecrets, childSecrets, daemon };
}

/** Another adapter process of the child's session: a new connection, a new instance, and a new secret adapter. */
async function connectChild(t: test.TestContext, space: Room, instance: string): Promise<{ client: DaemonClient; secrets: SecretAdapter; said: string[] }> {
  const client = await DaemonClient.connect({ harness: 'pi', session: 'session-child', cwd: space.root, host: os.hostname(), paneId: 'w1:p1', depth: 1, herdrSocket: space.fake.socketPath, childId: 'child-bench', reportsTo: space.parentId, accepts: ['message', 'tools'], instance }, { socketPath: space.socketPath, home: space.home, spawn: false });
  const said: string[] = [];
  const secrets = new SecretAdapter({ client, childId: 'child-bench', home: space.home, tell: (text) => void said.push(text), log: () => {} });
  secrets.start();
  t.after(async () => {
    secrets.stop();
    await client.close();
  });
  return { client, secrets, said };
}

/** Let pushes already written reach the adapter and its answers reach the daemon. */
async function settle(ms = 300): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function childRecord(kid: { id: string; name: string; pane: string }): ChildRecord {
  const at = new Date().toISOString();
  return { id: kid.id, name: kid.name, kind: 'pi', harness: 'pi', paneId: kid.pane, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/** The allow-list a parent reads, with this one name on it. */
function allow(t: test.TestContext, names = [NAME]): string {
  const file = path.join(bellwetherHome(), '..', 'secrets.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ names }));
  process.env['BELLWETHER_SECRETS'] = file;
  t.after(() => {
    delete process.env['BELLWETHER_SECRETS'];
    fs.rmSync(file, { force: true });
  });
  return file;
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const bench = (space: Room): ChildRecord | undefined => readParent(space.parentId)?.children.find((entry) => entry.id === 'child-bench');

test('a child asks, a parent seals a value from its environment, and the child reads a path', async (t) => {
  const space = await room(t);
  allow(t);
  process.env[NAME] = VALUE;
  t.after(() => delete process.env[NAME]);

  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench' });
  const request = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  assert.ok(request, asked);
  assert.match(asked, /never appears in your conversation/);

  // The parent hears about it as a request for input, quoting no value.
  const event = await until('the parent event', () => space.events.find((entry) => entry.text.includes(request)));
  assert.equal(event.event, 'report');
  assert.ok(event.text.includes('run the bench'));
  assert.ok(event.text.includes('Answer with secret_grant'));

  const granted = await space.parentSecrets.run('secret_grant', { child: 'bench', request, source: 'env' });
  assert.match(granted, new RegExp(`sealed to key`));

  const told = await until('the child to hear the path', () => space.said.find((text) => text.includes(NAME) && text.includes('request ' + request)));
  assert.match(told, /never paste it into this conversation/);
  const file = secretFilePath('child-bench', NAME);
  assert.ok(told.includes(file), told);
  assert.equal(fs.readFileSync(file, 'utf8'), VALUE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const opened = await until('the record to say it was opened', () => {
    const grant = bench(space)?.secrets?.grants.find((entry) => entry.request === request);
    return grant?.openedAt ? grant : undefined;
  });
  assert.equal(opened.path, file);
  assert.equal(opened.sealed, undefined, 'the ciphertext stays on the record once the value is open');

  // agent_list names the seal and the path, and never the value.
  const listed = await space.parent.tool('agent_list', {});
  assert.match(listed, /Secrets:/);
  assert.ok(listed.includes(file), listed);
  assert.ok(!listed.includes(VALUE));

  // Nothing on the record, in the spool, in the event stream or in either tool's answer is the value.
  const leaked = leak(space);
  assert.deepEqual(leaked, [], `the value leaked into ${leaked.join(', ')}`);
});

test('a value cannot be sealed to an adopted session, which has no adapter that can make a key', async (t) => {
  const space = await room(t);
  const record = readParent(space.parentId);
  const found = record?.children[0];
  assert.ok(record && found);
  record.children[0] = { ...found, origin: 'adopt' };
  saveParent(record);
  await assert.rejects(() => space.parentSecrets.run('secret_recipient', { child: 'bench', name: NAME }), /is an adopted session: Bellwether did not start it, and its adapter cannot make a key/);
  assert.equal(bench(space)?.secrets?.requests.length ?? 0, 0);
});

test('a value a session may not read from its environment is refused, and nothing is recorded', async (t) => {
  const space = await room(t);
  allow(t, []);
  process.env[NAME] = VALUE;
  t.after(() => delete process.env[NAME]);
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench' });
  const request = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  await assert.rejects(() => space.parentSecrets.run('secret_grant', { child: 'bench', request, source: 'env' }), /allow-list, which is empty/);
  assert.equal(bench(space)?.secrets?.grants.length, 0);
  assert.equal(bench(space)?.secrets?.requests[0]?.state, 'open');
});

test('a grant sealed to another key is refused before anything is recorded', async (t) => {
  const space = await room(t);
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench' });
  const request = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  assert.ok(request);
  const other = await newSealKeys();
  const sealed = await sealValue(other.publicKey, VALUE);
  await assert.rejects(
    () => space.parent.tool('secret_seal', { request, kid: other.kid, sealed, source: 'sealed' }),
    /sealed to key .*names key/,
  );
  assert.equal(bench(space)?.secrets?.grants.length, 0);
});

test('a plain value pasted as a grant is refused, and nothing is saved', async (t) => {
  const space = await room(t);
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench' });
  const request = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  assert.ok(request);
  await assert.rejects(() => space.parent.tool('secret_seal', { request, kid: 'kid', sealed: { value: VALUE }, source: 'sealed' }), /not in the RSA-OAEP-256\+A256GCM format/);
  assert.equal(fs.readFileSync(registryPath(space.parentId), 'utf8').includes(VALUE), false);
});

test('a request past its expiry takes no grant', async (t) => {
  const space = await room(t);
  allow(t);
  process.env[NAME] = VALUE;
  t.after(() => delete process.env[NAME]);
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench', ttl_minutes: 1 });
  const request = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  assert.ok(request);
  // Move the record's clock past the request's one minute.
  const record = readParent(space.parentId);
  const found = record?.children[0];
  assert.ok(record && found);
  record.children[0] = { ...found, secrets: { ...found.secrets!, requests: found.secrets!.requests.map((entry) => ({ ...entry, expiresAt: new Date(Date.now() - 1000).toISOString() })) } };
  saveParent(record);
  await assert.rejects(() => space.parentSecrets.run('secret_grant', { child: 'bench', request, source: 'env' }), /expired at/);
});

test('a revoked grant drops its ciphertext and deletes the child\'s file', async (t) => {
  const space = await room(t);
  allow(t);
  process.env[NAME] = VALUE;
  t.after(() => delete process.env[NAME]);
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench' });
  const request = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  assert.ok(request);
  await space.parentSecrets.run('secret_grant', { child: 'bench', request, source: 'env' });
  const file = secretFilePath('child-bench', NAME);
  await until('the file', () => fs.existsSync(file));
  const answer = await space.parentSecrets.run('secret_revoke', { child: 'bench', request, reason: 'the bench is done' });
  assert.match(answer, /Revoked/);
  await until('the file to go', () => !fs.existsSync(file));
  const grant = bench(space)?.secrets?.grants.find((entry) => entry.request === request);
  assert.ok(grant?.revokedAt);
  assert.equal(grant.sealed, undefined);
  assert.deepEqual(leak(space), []);
});

test('a request nobody answered leaves nothing to open, and the record says it expired', async (t) => {
  const space = await room(t);
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench', ttl_minutes: 1 });
  assert.match(asked, /open until/);
  // The daemon's sweep runs on its idle tick; this asks for it by waiting on a grant whose request is gone.
  const record = readParent(space.parentId);
  const found = record?.children[0];
  assert.ok(record && found);
  record.children[0] = { ...found, secrets: { ...found.secrets!, requests: found.secrets!.requests.map((entry) => ({ ...entry, expiresAt: new Date(Date.now() - 1000).toISOString() })) } };
  saveParent(record);
  const request = found.secrets?.requests[0]?.id;
  await assert.rejects(() => space.parent.tool('secret_seal', { request, kid: 'kid', sealed: { alg: 'RSA-OAEP-256+A256GCM', key: 'a', iv: 'b', data: 'c' } }), /expired at/);
  assert.equal(bench(space)?.secrets?.grants.length, 0);
});

test('a refusal made while the child\'s adapter is away reaches it on its next connection, once (issue #319)', async (t) => {
  const space = await room(t);
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench' });
  const request = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  assert.ok(request);
  // The child's adapter goes away, as a session does between two processes.
  space.childSecrets.stop();
  await space.child.close();
  await until('the daemon to see the child leave', () => space.daemon.connections() === 1);

  const declined = await space.parentSecrets.run('secret_grant', { child: 'bench', request, decline: true, reason: 'not for this run' });
  assert.match(declined, /the record holds the refusal for the child's next connection/);
  const waiting = bench(space)?.secrets?.requests.find((entry) => entry.id === request);
  assert.equal(waiting?.state, 'declined');
  assert.equal(waiting?.refusalToldAt, undefined, 'no adapter was told yet');
  assert.ok((await space.parent.tool('agent_list', {})).includes(`the refusal of request ${request} for ${NAME} has not reached the child's adapter`), 'agent_list names the refusal still on its way');

  const next = await connectChild(t, space, 'instance-b');
  const told = await until('the next adapter to hear the refusal', () => next.said.find((text) => text.includes(`declined request ${request}`)));
  assert.match(told, /not for this run/);
  await until('the record to say the child was told', () => bench(space)?.secrets?.requests.find((entry) => entry.id === request)?.refusalToldAt);

  // One more connection hears nothing: the refusal was told once.
  next.secrets.stop();
  await next.client.close();
  await until('the daemon to see the child leave', () => space.daemon.connections() === 1);
  const third = await connectChild(t, space, 'instance-c');
  await settle();
  assert.deepEqual(third.said.filter((text) => text.includes(request)), []);
});

test('a new adapter process ends the requests and grants the earlier one held, and its file goes (issue #320)', async (t) => {
  const space = await room(t);
  allow(t);
  process.env[NAME] = VALUE;
  t.after(() => delete process.env[NAME]);
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench' });
  const granted = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  assert.ok(granted);
  await space.parentSecrets.run('secret_grant', { child: 'bench', request: granted, source: 'env' });
  const file = secretFilePath('child-bench', NAME);
  await until('the record to say it was opened', () => bench(space)?.secrets?.grants.find((entry) => entry.request === granted)?.openedAt);
  const other = await space.childSecrets.run('secret_request', { name: 'BENCH_OTHER', purpose: 'the second half of the bench' });
  const waiting = /request (sr_[A-Za-z0-9_-]+)/.exec(other)?.[1];
  assert.ok(waiting);
  assert.equal(bench(space)?.secrets?.requests.find((entry) => entry.id === waiting)?.instance, 'instance-a', 'the request names the process that holds its key');
  assert.equal(bench(space)?.secrets?.grants.find((entry) => entry.request === granted)?.instance, 'instance-a', 'the grant names the process that opened it');

  // The process dies without stopping: its connection closes, and its file stays.
  await space.child.close();
  await until('the daemon to see the child leave', () => space.daemon.connections() === 1);
  assert.ok(fs.existsSync(file));

  const next = await connectChild(t, space, 'instance-b');
  await until('the earlier file to go', () => !fs.existsSync(file));
  const ended = await until('the grant to end', () => bench(space)?.secrets?.grants.find((entry) => entry.request === granted && entry.endedAt));
  assert.match(ended.reason ?? '', /process .* ended/);
  assert.equal(liveGrantOf(space, NAME), undefined);
  const request = bench(space)?.secrets?.requests.find((entry) => entry.id === waiting);
  assert.equal(request?.state, 'ended');
  assert.match(request?.refusal ?? '', /process .* ended/);
  await until('the session to hear the request ended', () => next.said.find((text) => text.includes(waiting) && /ended/.test(text)));
  await until('the session to hear the value is gone', () => next.said.find((text) => text.includes(NAME) && text.includes('went with the Bellwether process')));
  await until('the record to say the child was told', () => bench(space)?.secrets?.requests.find((entry) => entry.id === waiting)?.refusalToldAt);

  // The child may ask again: nothing it held still counts as granted.
  assert.match(await next.secrets.run('secret_request', { name: NAME, purpose: 'run the bench again' }), /Asked your parent/);
  assert.deepEqual(leak(space), []);
});

test('the same adapter process reconnecting ends nothing it holds', async (t) => {
  const space = await room(t);
  allow(t);
  process.env[NAME] = VALUE;
  t.after(() => delete process.env[NAME]);
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the bench' });
  const granted = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  await space.parentSecrets.run('secret_grant', { child: 'bench', request: granted, source: 'env' });
  await until('the record to say it was opened', () => bench(space)?.secrets?.grants.find((entry) => entry.request === granted)?.openedAt);
  // A second connection from the same process, as a hand-over between daemons makes.
  const again = await DaemonClient.connect({ harness: 'pi', session: 'session-child', cwd: space.root, host: os.hostname(), paneId: 'w1:p1', depth: 1, herdrSocket: space.fake.socketPath, childId: 'child-bench', reportsTo: space.parentId, accepts: ['message', 'tools'], instance: 'instance-a' }, { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => again.close());
  await settle();
  const grant = bench(space)?.secrets?.grants.find((entry) => entry.request === granted);
  assert.equal(grant?.endedAt, undefined);
  assert.ok(fs.existsSync(secretFilePath('child-bench', NAME)));
});

const liveGrantOf = (space: Room, name: string) => bench(space)?.secrets?.grants.find((entry) => entry.name === name && !entry.endedAt && !entry.revokedAt);

/** Every file, event, spool line and tool answer that holds the plaintext, apart from the child's own file. */
function leak(space: Room): string[] {
  const allowed = path.resolve(secretFilePath('child-bench', NAME));
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      // A socket is not readable text, and the daemon's own directory holds one.
      else if (!entry.isFile() || path.resolve(file) === allowed) continue;
      else {
        let text: string;
        try {
          text = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        if (text.includes(VALUE)) found.push(file);
      }
    }
  };
  walk(space.home);
  for (const event of space.events) if (JSON.stringify(event).includes(VALUE)) found.push(`event ${event.receipt}`);
  if (space.parentSaid.some((text) => text.includes(VALUE))) found.push('a parent tool answer');
  if (space.said.some((text) => text.includes(VALUE))) found.push('a child tool answer');
  if (fs.existsSync(spoolPath(space.parentId)) && fs.readFileSync(spoolPath(space.parentId), 'utf8').includes(VALUE)) found.push('the spool');
  return found;
}
