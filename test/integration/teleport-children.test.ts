// Tier 2: a teleported child that has children of its own takes their list with
// it (issue #817). `worker` runs here and has two children: one here, and one
// on `box`, where `worker` goes. After the teleport, `worker`'s registry on
// `box` lists both under the ids they had, sends to both, and hears from both.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { crossingFar } from '../../src/core/parent-crossing-far.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { readRelayRecord, saveRelayRecord } from '../../src/core/relay-records.ts';
import { remoteOps } from '../../src/core/remote.ts';
import type { Inbox } from '../../src/core/send.ts';
import { TeleportRefusedError, teleportChild, type TeleportDeps } from '../../src/core/teleport.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { childRecord, claudeHere, dir, harness, inHome, twoMachines, type TwoMachines } from '../fixtures/two-machines.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');

/** What each machine knows as this one: the far daemon dials it by this name. */
const HERE = os.hostname();

async function resolve(label: string) {
  if (label !== 'box') throw new Error(`herdr has no saved machine ${label}`);
  return { id: label, label, target: label, session: 'default', enabled: true };
}

/** Teach `box` this machine: a herdr that lists it, and an ssh that reaches it. */
function knowHere(w: TwoMachines): void {
  const herdr = path.join(w.root, 'box-herdr');
  fs.writeFileSync(herdr, `#!/bin/sh\necho '${JSON.stringify([{ id: HERE, label: HERE, target: HERE }])}'\n`, { mode: 0o755 });
  const file = path.join(w.ssh.dir, 'machines.json');
  const machines = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { home: string; userHome: string; env?: Record<string, string> }>;
  machines['box']!.env = { ...machines['box']!.env, HERDR_BIN_PATH: herdr };
  machines[HERE] = { home: w.here.home, userHome: w.here.user, env: { HERDR_SOCKET_PATH: w.here.herdr.socketPath } };
  fs.writeFileSync(file, JSON.stringify(machines));
  // The session the bridge from `box` reaches on this machine.
  fs.writeFileSync(path.join(w.here.user, 'herdr-sessions.json'), JSON.stringify({ default: w.here.herdr.socketPath }));
  w.writer(() => stopDaemonsUnder(w.root, w.box.home));
  w.writer(() => stopDaemonsUnder(w.root, w.here.home));
}

/** `worker` here, with `mate` beside it and `scout` on box, each in an idle pane. */
function crew(w: TwoMachines): string {
  claudeHere(w, dir(w.here.user, 'src', 'repo'));
  const cwd = dir(w.here.user, 'src', 'repo');
  const tree = saveParent({ ...emptyParent('claude-code', 'sess-1', cwd), childId: 'child-worker' }).id;
  w.here.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'mate', agent_status: 'idle', screen: CLAUDE_EMPTY, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-mate' } });
  upsertChild(tree, childRecord({ id: 'child-mate', name: 'mate', paneId: 'w1:p7', tabId: 'w1:t7', cwd, depth: 2, session: { kind: 'id', value: 'sess-mate' } }));
  w.box.world.add({ pane_id: 'w9:p7', tab_id: 'w9:t7', agent: 'claude', name: 'scout', agent_status: 'idle', screen: CLAUDE_EMPTY, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-scout' } });
  upsertChild(tree, childRecord({ id: 'child-scout', name: 'scout', paneId: 'w9:p7', tabId: 'w9:t7', host: 'box', cwd: w.box.user, depth: 2, session: { kind: 'id', value: 'sess-scout' } }));
  inHome(w.box.home, () => saveRelayRecord({ schema: 1, childId: 'child-scout', name: 'scout', kind: 'claude', parentId: tree, registeredAt: new Date().toISOString(), paneId: 'w9:p7' }));
  return tree;
}

function deps(w: TwoMachines): TeleportDeps {
  const remote = remoteOps(resolve);
  const inbox: Inbox = async () => ({ delivered: false, reason: 'no session in this case' });
  inbox.turnWaitMs = 100;
  return { ...w.deps, registerRemote: (child, brief, settings, channels) => remote.register({ id: w.parentId }, child, brief, settings, channels), resolveRemoteRoute: (host, request) => remote.route(host, request), tree: { far: crossingFar({ resolve }), resolve }, inbox, by: w.parentId, from: 'your parent' };
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

/**
 * A login shell that puts the system directories ahead of the PATH it was
 * given, as path_helper does from /etc/zprofile on macOS. `box`'s daemon starts
 * detached and reads ssh from its login shell, so under this shell a machine
 * file that doesn't name the fake ssh leaves that daemon with the real one,
 * on Linux as on a Mac.
 */
function systemFirstShell(t: test.TestContext, root: string): void {
  const shell = path.join(root, 'path-helper-shell');
  fs.writeFileSync(shell, '#!/bin/sh\n[ "$1" = -l ] && shift\nPATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH\nexport PATH\nexec /bin/sh "$@"\n', { mode: 0o755 });
  const before = process.env['SHELL'];
  process.env['SHELL'] = shell;
  t.after(() => {
    if (before === undefined) delete process.env['SHELL'];
    else process.env['SHELL'] = before;
  });
}

test('a teleported child keeps its own children: it sends to both and hears from both', async (t) => {
  const w = await twoMachines(t);
  systemFirstShell(t, w.root);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  knowHere(w);
  const tree = crew(w);

  await teleportChild(deps(w), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') });

  assert.ok(readParent(tree)?.releasedAt, 'this machine no longer serves the list');
  const there = inHome(w.box.home, () => readParent(tree))!;
  assert.deepEqual(there.children.map((child) => [child.id, child.host]).sort(), [['child-mate', HERE], ['child-scout', LOCAL_HOST]]);
  assert.equal(there.childId, 'child-worker');
  assert.equal(readRelayRecord('child-mate')?.parentId, tree, 'mate, which stayed here, reports through a relay record now');
  assert.equal(inHome(w.box.home, () => readRelayRecord('child-scout')), undefined, 'scout runs on the machine that serves the list, so it needs none');

  const socketPath = path.join(w.box.home, 'daemon.sock');
  const worker = await DaemonClient.connect({ harness: 'claude-code', session: 'sess-1', cwd: path.join(w.box.user, 'repo'), host: 'box', paneId: 'w9:p1', childId: 'child-worker', depth: 1, herdrSocket: w.box.herdr.socketPath }, { socketPath, home: w.box.home, spawn: false });
  t.after(() => worker.close());
  await worker.tool('agent_send', { child: 'scout', text: 'Start the survey.' });
  await worker.tool('agent_send', { child: 'mate', text: 'Start the port.' });
  const prompted = (machine: TwoMachines['here'], text: string) => machine.herdr.requests.some((request) => request.method === 'agent.prompt' && String(request.params['text']).includes(text));
  await until('the message to reach scout on box', () => prompted(w.box, 'Start the survey.'));
  await until('the message to reach mate here', () => prompted(w.here, 'Start the port.'));

  const report = (machine: TwoMachines['here'], child: string, text: string) =>
    promisify(execFile)(process.execPath, [CLI, 'report', '--child', child, '--status', 'done', '--text', text], { env: { ...process.env, HOME: machine.user, BELLWETHER_HOME: machine.home, BELLWETHER_DAEMON_SOCKET: path.join(machine.home, 'daemon.sock'), HERDR_SOCKET_PATH: machine.herdr.socketPath } });
  await report(w.box, 'child-scout', 'survey finished');
  await report(w.here, 'child-mate', 'port finished');
  const spool = path.join(w.box.home, 'spool', `${tree.replaceAll(':', '_')}.jsonl`);
  await until('both reports in the list on box', () => {
    const text = fs.existsSync(spool) ? fs.readFileSync(spool, 'utf8') : fs.readdirSync(path.dirname(spool)).map((name) => fs.readFileSync(path.join(path.dirname(spool), name), 'utf8')).join('');
    return text.includes('survey finished') && text.includes('port finished');
  });
});

test('a destination that cannot contact a child machine refuses before anything moves, naming the child', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  knowHere(w);
  const tree = crew(w);
  upsertChild(tree, childRecord({ id: 'child-scout', name: 'scout', host: 'example-elsewhere', depth: 2, session: { kind: 'id', value: 'sess-scout' } }));

  await assert.rejects(teleportChild(deps(w), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') }), (error: Error) => error instanceof TeleportRefusedError && /cannot contact machine example-elsewhere/.test(error.message) && /scout \(child child-scout\)/.test(error.message));

  assert.equal(readParent(tree)?.releasedAt, undefined);
  assert.ok(w.here.world.panes.has('w1:p3'), 'the source tab stays');
});
