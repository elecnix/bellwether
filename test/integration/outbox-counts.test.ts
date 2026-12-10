// Tier 2: `bellwether doctor`'s outbox counts (issue #427, face 3), against a
// real daemon that lists its sessions. The one unread number becomes three
// counts, each with the age of its oldest entry: delivered and unread, what
// nobody delivered while a parent is attached, and what waits for a parent no
// session runs. An entry a newer state superseded counts on its own.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DaemonClient } from '../../src/daemon/client.ts';
import { parentId } from '../../src/core/paths.ts';
import type { OutboxEntry } from '../../src/core/types.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { tree } from '../fixtures/tree.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

interface Space {
  root: string;
  home: string;
  socket: string;
  herdr: string;
  track<T extends { close(): Promise<void> }>(client: T): T;
}

function space(t: { after: (fn: () => Promise<void>) => void }): Space {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-count-'));
  // The removal runs after every hook this case registers, so a client it closes last cannot reopen a daemon (issue #468).
  tree(t, root);
  const home = path.join(root, '.bellwether');
  fs.mkdirSync(home, { recursive: true });
  const clients: { close(): Promise<void> }[] = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await stopDaemonsUnder(root, home);
  });
  return {
    root,
    home,
    socket: path.join(home, 'daemon.sock'),
    herdr: path.join(root, 'no-herdr.sock'),
    track: <T extends { close(): Promise<void> }>(client: T): T => {
      clients.push(client);
      return client;
    },
  };
}

function parent(session: string, herdr: string) {
  return { harness: 'pi' as const, session, cwd: '/tmp', host: 'machine', depth: 0, herdrSocket: herdr };
}

/** One outbox file, as the daemon leaves it on disk, in this case's home rather than the preload's. */
function writeOutbox(machine: Space, id: string, entries: Partial<OutboxEntry>[]): void {
  const file = path.join(machine.home, 'outbox', `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const full = entries.map((entry, index) => ({
    receipt: `bw-${id}-${index}`,
    childId: entry.childId ?? 'c1',
    name: entry.name ?? 'kid',
    kind: 'pi',
    paneId: 'w1:p2',
    event: entry.event ?? 'idle',
    text: entry.text ?? 'a line',
    at: entry.at ?? new Date(Date.now() - HOUR).toISOString(),
    read: entry.read ?? false,
    ...(entry.deliveredAt ? { deliveredAt: entry.deliveredAt } : {}),
    ...(entry.supersededBy ? { supersededBy: entry.supersededBy } : {}),
  }));
  fs.writeFileSync(file, `${JSON.stringify(full, null, 2)}\n`);
}

/** Run doctor on this case's home, with a herdr that lists no machine. */
function doctor(machine: Space, herdrSocket: string, bin: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, BELLWETHER_HOME: machine.home, BELLWETHER_DAEMON_SOCKET: machine.socket, HERDR_SOCKET_PATH: herdrSocket, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'doctor'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test("doctor splits the outbox into delivered-and-unread, undelivered with a parent attached, and undelivered with no parent, each with an age", async (t) => {
  const machine = space(t);
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const bin = path.join(machine.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'herdr'), "#!/bin/sh\nprintf '%s\\n' '[]'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });

  // A parent whose session is connected to the daemon now.
  const live = parentId('pi', 'sess-live');
  machine.track(await DaemonClient.connect(parent('sess-live', machine.herdr), { home: machine.home, socketPath: machine.socket }));

  // Twelve events a `bellwether watch` parent was given 25 days ago and never stamped read.
  writeOutbox(machine, 'cli-bootstrap', Array.from({ length: 12 }, () => ({ read: false, deliveredAt: new Date(Date.now() - 25 * DAY).toISOString() })));
  // Two events nobody delivered, for the connected parent.
  writeOutbox(machine, live, [{ childId: 'c-live1', at: new Date(Date.now() - 9 * HOUR).toISOString() }, { childId: 'c-live2', at: new Date(Date.now() - 2 * HOUR).toISOString() }]);
  // One event for a parent no session runs, and the false null: read, no delivery time, and a newer state named.
  writeOutbox(machine, 'pi-sess-gone', [{ childId: 'c-gone', at: new Date(Date.now() - 9 * DAY).toISOString() }, { childId: 'c-null', read: true, supersededBy: 'bw-8304337dc25d', at: new Date(Date.now() - 3 * HOUR).toISOString() }]);

  const report = await doctor(machine, herdr.socketPath, bin);
  const lines = report.stdout.split('\n').filter((line) => line.includes('outbox:'));
  assert.equal(lines.length, 4, report.stdout);
  assert.match(lines[0] ?? '', new RegExp(`^ {2}warn {2}outbox: 12 delivered and unread, which a parent that never stamps a read leaves, the oldest delivery \\S+, 25 days old, in cli-bootstrap$`), lines.join('\n'));
  assert.match(lines[1] ?? '', new RegExp(`^ {2}info {2}outbox: 2 undelivered, and a parent session is connected, the oldest event \\S+, 9 hours old, in ${live}$`), lines.join('\n'));
  assert.match(lines[2] ?? '', /^ {2}warn {2}outbox: 1 undelivered, and no parent session is connected, the oldest event \S+, 9 days old, in pi-sess-gone$/, lines.join('\n'));
  // The false null counts as superseded and stays out of the three, so the away count is one, not two.
  assert.match(lines[3] ?? '', /^ {2}info {2}outbox: 1 entry superseded by a newer state, and left out of these counts$/, lines.join('\n'));
  // The number that mixed these facts is gone from the state line.
  assert.doesNotMatch(report.stdout, /holding \d+ unread events/);
});

test('a home with nothing waiting gets one line naming its outbox files', async (t) => {
  const machine = space(t);
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const bin = path.join(machine.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'herdr'), "#!/bin/sh\nprintf '%s\\n' '[]'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  writeOutbox(machine, 'pi-settled', [{ read: true, deliveredAt: new Date(Date.now() - HOUR).toISOString() }]);
  const report = await doctor(machine, herdr.socketPath, bin);
  assert.match(report.stdout, /^ {2}ok {4}outbox: nothing waits, in 1 outbox file, and 1 read entry$/m, report.stdout);
  assert.doesNotMatch(report.stdout, /delivered and unread, from a parent/);
});
