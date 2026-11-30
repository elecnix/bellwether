// Tier 2: a request travels up a chain of guardians. The middle parent knows
// the child's name, purpose and ciphertext, and never the value. A grant at
// any level seals to the child's key, a refusal names the guardian that
// declined, and a revocation follows the grant down to the child's file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { bellwetherHome, secretFilePath, spoolPath } from '../../src/core/paths.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { SecretAdapter } from '../../src/integrations/secret-tools.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const VALUE = 'test-chain-value-9d4b1e77';
const NAME = 'BENCH_TOKEN';

interface Room {
  root: string;
  home: string;
  socketPath: string;
  fake: FakeHerdr;
  world: FakeWorld;
  guardianId: string;
  guardian: DaemonClient;
  middle: DaemonClient;
  child: DaemonClient;
  guardianSaid: string[];
  middleSaid: string[];
  childSaid: string[];
  guardianEvents: OutboxEntry[];
  middleEvents: OutboxEntry[];
  guardianSecrets: SecretAdapter;
  middleSecrets: SecretAdapter;
  childSecrets: SecretAdapter;
}

async function room(t: test.TestContext): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-secret-chain-');
  const world = fakeWorld('w1');
  world.add({ pane_id: 'w1:p0', agent: 'pi', agent_status: 'idle', name: 'the-guardian' });
  world.add({ pane_id: 'w1:p1', agent: 'pi', agent_status: 'idle', name: 'builder' });
  world.add({ pane_id: 'w1:p2', agent: 'pi', agent_status: 'idle', name: 'bench' });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });

  const guardianId = saveParent(emptyParent('pi', 'g-session', root, { paneId: 'w1:p0' })).id;
  assert.equal(guardianId, 'pi-g-session');
  upsertChild(guardianId, childRecord({ id: 'child-builder', name: 'builder', pane: 'w1:p1', depth: 1, session: 'm-session' }));

  const middleId = 'pi-m-session';
  saveParent(emptyParent('pi', 'm-session', root, { paneId: 'w1:p1', depth: 1 }));
  upsertChild(middleId, childRecord({ id: 'child-bench', name: 'bench', pane: 'w1:p2', depth: 2, session: 'c-session' }));

  const guardian = await DaemonClient.connect({ harness: 'pi', session: 'g-session', cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath, accepts: ['message', 'tools'] }, { socketPath, home, spawn: false });

  const middle = await DaemonClient.connect({ harness: 'pi', session: 'm-session', cwd: root, host: os.hostname(), paneId: 'w1:p1', depth: 1, herdrSocket: fake.socketPath, childId: 'child-builder', reportsTo: guardianId, accepts: ['message', 'tools'] }, { socketPath, home, spawn: false });
  const child = await DaemonClient.connect({ harness: 'pi', session: 'c-session', cwd: root, host: os.hostname(), paneId: 'w1:p2', depth: 2, herdrSocket: fake.socketPath, childId: 'child-bench', reportsTo: middleId, accepts: ['message', 'tools'] }, { socketPath, home, spawn: false });

  const guardianEvents: OutboxEntry[] = [];
  const middleEvents: OutboxEntry[] = [];
  guardian.onEvents((entries) => guardianEvents.push(...entries));
  middle.onEvents((entries) => middleEvents.push(...entries));
  const guardianSaid: string[] = [];
  const middleSaid: string[] = [];
  const childSaid: string[] = [];
  const childSecrets = new SecretAdapter({ client: child, childId: 'child-bench', home, tell: (text) => void childSaid.push(text), log: () => {} });
  childSecrets.start();
  const middleSecrets = new SecretAdapter({ client: middle, home, tell: (text) => void middleSaid.push(text), log: () => {} });
  middleSecrets.start();
  const guardianSecrets = new SecretAdapter({ client: guardian, home, tell: (text) => void guardianSaid.push(text), log: () => {} });
  guardianSecrets.start();
  t.after(async () => {
    childSecrets.stop();
    middleSecrets.stop();
    guardianSecrets.stop();
    await child.close();
    await middle.close();
    await guardian.close();
    await daemon.close();
    await fake.stop();
  });
  return { root, home, socketPath, fake, world, guardianId, guardian, middle, child, guardianSaid, middleSaid, childSaid, guardianEvents, middleEvents, guardianSecrets, middleSecrets, childSecrets };
}

function childRecord(kid: { id: string; name: string; pane: string; depth: number; session: string }): ChildRecord {
  const at = new Date().toISOString();
  return { id: kid.id, name: kid.name, kind: 'pi', harness: 'pi', paneId: kid.pane, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: kid.depth, session: { kind: 'session', value: kid.session } };
}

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

const middleChild = (space: Room): ChildRecord | undefined => readParent('pi-m-session')?.children.find((entry) => entry.id === 'child-bench');
const guardianChild = (space: Room): ChildRecord | undefined => readParent(space.guardianId)?.children.find((entry) => entry.id === 'child-builder');

/** Ask, then forward one level up; returns the request id. */
async function forward(space: Room): Promise<string> {
  const asked = await space.childSecrets.run('secret_request', { name: NAME, purpose: 'run the embedding benchmark' });
  const request = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  assert.ok(request, asked);
  await until('the middle parent to hear the request', () => space.middleEvents.find((entry) => entry.text.includes(request)));
  const forwarded = await space.middleSecrets.run('secret_grant', { child: 'bench', request, forward: true });
  assert.match(forwarded, /Forwarded/);
  const event = await until('the guardian to hear the forwarded request', () => space.guardianEvents.find((entry) => entry.text.includes(request)));
  assert.match(event.text, /builder forwarded it to you/);
  assert.match(event.text, /forward true/);
  return request;
}

test('a grant at the guardian reaches the child, and the middle parent never holds the value', async (t) => {
  const space = await room(t);
  allow(t);
  process.env[NAME] = VALUE;
  t.after(() => delete process.env[NAME]);
  const request = await forward(space);

  // The middle parent cannot answer the forwarded request itself.
  await assert.rejects(() => space.middleSecrets.run('secret_grant', { child: 'bench', request, source: 'env' }), /already forwarded|was forwarded/);

  const granted = await space.guardianSecrets.run('secret_grant', { child: 'builder', request, source: 'env' });
  assert.match(granted, /Granted builder BENCH_TOKEN for bench/);
  assert.match(granted, /g-session is the guardian that answered/);

  const told = await until('the child to hear the path', () => space.childSaid.find((text) => text.includes(NAME) && text.includes(request)));
  const file = secretFilePath('child-bench', NAME);
  assert.ok(told.includes(file), told);
  assert.match(told, /g-session granted/);
  assert.equal(fs.readFileSync(file, 'utf8'), VALUE);

  // The middle parent's adapter was never handed the value, and no file below
  // the Bellwether home holds it apart from the child's own 0600 file.
  assert.ok(!space.middleSaid.some((text) => text.includes(VALUE)), 'the middle parent was told the value');
  assert.deepEqual(leak(space), [], `the value leaked into ${leak(space).join(', ')}`);

  // Every record names the hop and the level that answered.
  const above = guardianChild(space)?.secrets;
  const askedBelow = middleChild(space)?.secrets;
  assert.equal(above?.requests[0]?.state, 'granted');
  assert.equal(above?.requests[0]?.answeredBy?.id, space.guardianId);
  assert.equal(above?.requests[0]?.chain?.length, 1);
  assert.equal(above?.requests[0]?.hopsLeft, 2);
  assert.equal(above?.grants[0]?.grantedBy, space.guardianId);
  assert.equal(askedBelow?.requests[0]?.state, 'granted');
  assert.equal(askedBelow?.grants[0]?.grantedBy, space.guardianId);
  assert.equal(askedBelow?.grants[0]?.viaChild, 'child-builder');
  assert.equal(askedBelow?.grants[0]?.path, file);
  assert.equal(askedBelow?.grants[0]?.sealed, undefined, 'the child opened it');

  // A revocation at the level that granted reaches the child's file.
  const revoked = await space.guardianSecrets.run('secret_revoke', { child: 'builder', request, reason: 'the benchmark is done' });
  assert.match(revoked, /Revoked/);
  await until('the file to go', () => !fs.existsSync(file));
  assert.ok(guardianChild(space)?.secrets?.grants[0]?.revokedAt);
  assert.ok(middleChild(space)?.secrets?.grants[0]?.revokedAt);
});

test('a guardian that declines stops the chain, and the child learns which one', async (t) => {
  const space = await room(t);
  const request = await forward(space);
  const declined = await space.guardianSecrets.run('secret_grant', { child: 'builder', request, decline: true, reason: 'that variable is not for this task' });
  assert.match(declined, /g-session declined it/);
  const told = await until('the child to hear the refusal', () => space.childSaid.find((text) => text.includes(request) && /declined/.test(text)));
  assert.match(told, /g-session declined/);
  assert.match(told, /not for this task/);
  const below = middleChild(space)?.secrets;
  assert.equal(below?.requests[0]?.state, 'declined');
  assert.equal(below?.requests[0]?.refusedBy?.name, 'g-session');
  assert.equal(guardianChild(space)?.secrets?.requests[0]?.state, 'declined');
});

test('the top of a tree cannot forward further, and the refusal gives the reason', async (t) => {
  const space = await room(t);
  const request = await forward(space);
  await assert.rejects(() => space.guardianSecrets.run('secret_grant', { child: 'builder', request, forward: true }), /top of its tree|top of the tree/);
  // The request is still open at the guardian, so it can still grant or decline it.
  assert.equal(guardianChild(space)?.secrets?.requests[0]?.state, 'open');
});

test('the child\'s own parent can revoke a grant the guardian made', async (t) => {
  const space = await room(t);
  allow(t);
  process.env[NAME] = VALUE;
  t.after(() => delete process.env[NAME]);
  const request = await forward(space);
  await space.guardianSecrets.run('secret_grant', { child: 'builder', request, source: 'env' });
  const file = secretFilePath('child-bench', NAME);
  await until('the file', () => fs.existsSync(file));
  const revoked = await space.middleSecrets.run('secret_revoke', { child: 'bench', request, reason: 'the child asked me to take it back' });
  assert.match(revoked, /g-session is told/);
  await until('the file to go', () => !fs.existsSync(file));
  await until('the guardian record to close', () => Boolean(guardianChild(space)?.secrets?.grants[0]?.revokedAt));
  assert.ok(middleChild(space)?.secrets?.grants[0]?.revokedAt);
});

/** Every file, event, spool line and tool answer that holds the plaintext, apart from the child's own file. */
function leak(space: Room): string[] {
  const allowed = path.resolve(secretFilePath('child-bench', NAME));
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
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
  for (const event of [...space.guardianEvents, ...space.middleEvents]) if (JSON.stringify(event).includes(VALUE)) found.push(`event ${event.receipt}`);
  if (space.guardianSaid.some((text) => text.includes(VALUE))) found.push('a guardian tool answer');
  if (space.middleSaid.some((text) => text.includes(VALUE))) found.push('a middle tool answer');
  if (space.childSaid.some((text) => text.includes(VALUE))) found.push('a child tool answer');
  for (const parent of ['pi-g-session', 'pi-m-session']) {
    if (fs.existsSync(spoolPath(parent)) && fs.readFileSync(spoolPath(parent), 'utf8').includes(VALUE)) found.push(`the spool of ${parent}`);
  }
  return found;
}
