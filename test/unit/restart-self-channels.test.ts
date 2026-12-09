// A session that is also a child restarts itself as that child: the channel
// change it asks for is checked against the same record the restart then
// launches from. Before this, a self-restart that resolved to the session's
// own parent record checked a removal against that record, refused an entry
// the child record had put on the launch line, and the next restart, which
// read the child record, still named it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { resolveRestartTarget, runAgentRestart } from '../../src/core/restart.ts';
import type { HerdrClient } from '../../src/core/herdr-client.ts';
import type { ChildRecord } from '../../src/core/types.ts';

const EXTRA = 'extension:git:github.com/example/schedule-tools';

/** A herdr client the self-restart never reaches: every call fails the test. */
const client = new Proxy({}, { get: (_target, name) => () => { throw new Error(`the self-restart called herdr ${String(name)}`); } }) as unknown as HerdrClient;

function scratch(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-self-channels-'));
  process.env['BELLWETHER_HOME'] = home;
  process.env['PI_CODING_AGENT_DIR'] = path.join(home, 'pi-agent');
  return home;
}

/**
 * A supervisor with one pi child, whose record carries the extension an
 * earlier restart added, and the child's own parent record, which a session
 * gets once it connects. The child record names the pane the child ran in
 * before, and the session's own record the pane it runs in now.
 */
function world(home: string): { own: string; child: ChildRecord } {
  const transcript = path.join(home, 'session.jsonl');
  fs.writeFileSync(transcript, '');
  const at = new Date().toISOString();
  const child: ChildRecord = {
    id: 'c-runner', name: 'loop-runner', kind: 'pi', harness: 'pi', paneId: 'w1:pOld', host: 'local', cwd: home,
    startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1,
    session: { kind: 'path', value: transcript }, briefs: [],
    channels: [EXTRA], channelPlan: { added: [EXTRA] },
  };
  saveParent({ ...emptyParent('claude-code', 'supervisor-session', home, { host: 'local', paneId: 'w1:pSup' }), children: [child] });
  const own = emptyParent('pi', transcript, home, { host: 'local', paneId: 'w1:pNew', depth: 1 });
  saveParent(own);
  return { own: own.id, child };
}

test('a session that is a child, calling without a target, resolves to its child record, found by its session', async () => {
  const home = scratch();
  const { own, child } = world(home);
  const target = await resolveRestartTarget(client, own, { paneId: 'w1:pNew' });
  assert.equal(target.kind, 'child', 'the session restarts as the child its supervisor holds');
  assert.equal(target.kind === 'child' ? target.child.id : undefined, child.id);
  assert.equal(target.kind === 'child' ? target.self : undefined, true);
});

test('a self-restart removes an extension the child record put on the launch line', async () => {
  const home = scratch();
  const { own, child } = world(home);
  const deferred: string[] = [];
  const reply = await runAgentRestart(client, own, { paneId: 'w1:pNew' }, { defer: (key) => void deferred.push(key), hold: () => undefined }, undefined, undefined, { channels: { remove: [EXTRA] } });
  assert.match(reply, new RegExp(`removed ${EXTRA}`), 'the reply names the removal');
  assert.doesNotMatch(reply, /The launch line names -e git:github\.com\/example\/schedule-tools/, 'the launch line no longer names it');
  assert.deepEqual(deferred, [`child:${child.id}`], 'the act is queued for the child record');
  assert.equal(readParent(own)?.restartRequestedAt, undefined, 'the session\'s own parent record holds no request');
});
