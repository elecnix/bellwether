// Tier 2: a daemon reaches a herdr only through the session its own machine
// file names. herdr keeps the machines it can reach over SSH in its client
// state under the user's home, which a scratch BELLWETHER_HOME does not move,
// so a daemon that asked herdr for them with no machine file read the
// operator's own list. These cases give the daemon a fake herdr that records
// each call, and a relay link to a far machine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { machineConfigPath } from '../../src/core/machine-file.ts';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';

const PARENT_ID = 'claude-code-the-parent';
const HOST = 'child-box';

interface Room {
  links: RelayLinks;
  /** Each argument list the fake herdr ran with, one per line. */
  calls: () => string[];
}

function childRecord(): ChildRecord {
  const at = new Date().toISOString();
  return { id: 'c0ffee00c0ffee01', name: 'first-mate', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', host: HOST, startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/** A daemon home with a child on another machine, a fake herdr that lists that machine, and an ssh that never connects. */
function room(t: test.TestContext): Room {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-scratch-herdr-'));
  const log = path.join(root, 'herdr-calls');
  const herdr = path.join(root, 'herdr');
  fs.writeFileSync(herdr, `#!/bin/sh\necho "$*" >> '${log}'\nif [ "$1" = machine ]; then echo '[{"id":"m1","label":"${HOST}","target":"${HOST}","session":"s1","enabled":true}]'; fi\n`, { mode: 0o755 });
  const ssh = path.join(root, 'ssh');
  fs.writeFileSync(ssh, '#!/bin/sh\nexit 255\n', { mode: 0o755 });
  const saved = process.env['HERDR_BIN_PATH'];
  process.env['HERDR_BIN_PATH'] = herdr;
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, childRecord());
  const links = new RelayLinks({ ssh, initialDelayMs: 60_000, maxDelayMs: 60_000, readTimeoutMs: 5_000, heartbeatMs: 1_000 });
  t.after(() => {
    links.stop();
    if (saved === undefined) delete process.env['HERDR_BIN_PATH'];
    else process.env['HERDR_BIN_PATH'] = saved;
    fs.rmSync(machineConfigPath(), { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { links, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}

async function firstAttempt(links: RelayLinks): Promise<string> {
  links.start(() => ({ refused: 'this case takes no reports' }));
  links.sync();
  const deadline = Date.now() + 20_000;
  for (;;) {
    const error = links.state(HOST)?.lastError;
    if (error) return error;
    if (Date.now() > deadline) throw new Error(`the link to ${HOST} never reported an attempt: ${JSON.stringify(links.state(HOST))}`);
    await delay(25);
  }
}

test('a daemon whose machine file names no herdr asks no herdr for its saved machines, and says why it cannot reach a far one', async (t) => {
  const w = room(t);
  assert.equal(fs.existsSync(machineConfigPath()), false, 'the scratch home has no machine file');
  const error = await firstAttempt(w.links);
  assert.deepEqual(w.calls().filter((call) => call.startsWith('machine')), [], 'herdr was never asked for the saved machines of the home it runs under');
  assert.match(error, /names no herdr/, error);
  assert.ok(error.includes(machineConfigPath()), error);
  assert.match(error, /bellwether machine herdr --session/, error);
});

test('a daemon whose machine file names a herdr asks it for the machines it saved', async (t) => {
  const w = room(t);
  fs.mkdirSync(path.dirname(machineConfigPath()), { recursive: true });
  fs.writeFileSync(machineConfigPath(), JSON.stringify({ herdr: { session: 'lab' } }));
  const error = await firstAttempt(w.links);
  const asked = w.calls().filter((call) => call.startsWith('machine'));
  assert.ok(asked.length > 0 && asked.every((call) => call === 'machine list --json'), JSON.stringify(asked));
  assert.doesNotMatch(error, /could not be resolved/, 'herdr named the machine, so the attempt reached ssh');
});
