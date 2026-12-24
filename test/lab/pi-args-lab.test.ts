// Tier 3: a flag with its value on the line of a real pi child, in a real herdr
// of the lab's own, against the scripted model endpoint (issue #933). pi reads
// a flag and its value as two words, and exits on `--thinking=low`. One child
// starts with the flag in that form, and a restart gives it to another. Each
// must still run afterwards, with both words among the arguments its own adapter reports.
//
// A machine without herdr or a recent pi skips the case, so CI stays green.
// pi gets a key the endpoint never checks, so no account is spent.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { listParents } from '../../src/core/registry.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { DaemonClient, drainDaemon } from '../../src/daemon/client.ts';
import { startDaemon, type Daemon } from '../../src/daemon/server.ts';
import { hasHerdr, herdrBinary, startLab, type Lab } from './herdr-lab.ts';
import { piAvailability } from './harness-probe.ts';
import { startScriptedModels } from './scripted-models.ts';

const run = promisify(execFile);
const pi = await piAvailability();
const skip = !(await hasHerdr()) ? 'herdr is not on PATH' : pi.skip;

test('a pi child starts and restarts with --thinking=low, and runs with it as two words', { skip, timeout: 300_000 }, async (t) => {
  // Short names keep the daemon's socket path under the Unix limit inside the test's temporary root.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pia-'));
  const home = path.join(root, 'h');
  const agent = path.join(root, 'pi-agent');
  const work = path.join(root, 'work');
  for (const dir of [home, agent, work]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socket = path.join(home, 'daemon.sock');
  const models = await startScriptedModels({ text: 'ok' });
  const piConfig = (dir: string): void => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { 'example-lab': { baseUrl: `${models.url}/v1`, api: 'openai-completions', apiKey: 'test-key-from-the-lab', models: [{ id: 'example-model', reasoning: true, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'example-lab', defaultModel: 'example-model' }));
  };
  piConfig(agent);
  // Every lab pane inherits the herdr server's environment, so the children find this home, this socket and this pi configuration.
  const saved = Object.fromEntries(['BELLWETHER_HOME', 'BELLWETHER_DAEMON_SOCKET', 'BELLWETHER_CONFIG', 'PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { BELLWETHER_HOME: home, BELLWETHER_DAEMON_SOCKET: socket, BELLWETHER_CONFIG: path.join(root, 'config.json'), PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1' });
  const logged: string[] = [];
  let lab: Lab | undefined;
  let daemon: Daemon | undefined;
  let owner: DaemonClient | undefined;
  t.after(async () => {
    await owner?.close();
    await daemon?.close().catch(() => undefined);
    await drainDaemon(socket).catch(() => undefined);
    await lab?.stop();
    await models.stop();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  // The lab starts after the cleanup is registered, so a herdr that fails to start leaves nothing behind.
  const started = await startLab();
  lab = started;
  piConfig(path.join(started.root, '.pi', 'agent'));
  // herdr reports a pi session through its integration, which a restart needs.
  await run(herdrBinary(), ['--session', started.session, 'integration', 'install', 'pi'], { env: { ...process.env, HOME: started.root, XDG_CONFIG_HOME: path.join(started.root, 'config') }, timeout: 30_000 });
  const herdr = new HerdrClient({ socketPath: started.socketPath });
  const created = (await herdr.request('workspace.create', { cwd: work, label: 'pi-args-lab', focus: true })) as { workspace?: { workspace_id?: string } };
  assert.ok(created.workspace?.workspace_id, 'the lab created a workspace');
  daemon = await startDaemon({ socketPath: socket, home, pruneEveryMs: false, log: (message) => void logged.push(message) });
  owner = await DaemonClient.connect({ harness: 'claude-code', session: `pi-args-${path.basename(root)}`, cwd: work, host: 'local', depth: 0, herdrSocket: started.socketPath }, { home, socketPath: socket });
  const tool = owner.tool.bind(owner);

  const child = (name: string): ChildRecord | undefined => listParents().flatMap((parent) => parent.children).find((one) => one.name === name);
  const until = async (what: string, check: () => boolean | Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 90_000;
    while (!(await check())) {
      if (Date.now() > deadline) {
        console.log(`daemon log:\n${logged.slice(-40).join('\n')}`);
        throw new Error(`timed out waiting for ${what}`);
      }
      await delay(250);
    }
  };
  /**
   * The arguments of the pi that runs in a child's pane now. pi writes over the
   * command line that ps and herdr show, so they come from its adapter's hello,
   * and herdr says whether pi still holds the pane.
   */
  const running = async (name: string): Promise<string[] | undefined> => {
    const pane = (await herdr.agentList()).find((one) => one.paneId === child(name)?.paneId);
    return pane?.agent === 'pi' && child(name)?.exitedAt === undefined ? child(name)?.argv : undefined;
  };
  const settled = (name: string): Promise<void> => until(`${name} to end its turn`, async () => (await herdr.agentList()).some((pane) => pane.paneId === child(name)?.paneId && ['idle', 'done'].includes(pane.agentStatus) && pane.agentSessionId !== undefined));
  const thinks = (line: string[] | undefined): string[] => (line ?? []).slice((line ?? []).indexOf('--thinking')).slice(0, 2);

  await tool('agent_spawn', { kind: 'pi', name: 'started', cwd: work, prompt: 'Say ok.', args: ['--thinking=low'] });
  await settled('started');
  const first = await running('started');
  assert.deepEqual(thinks(first), ['--thinking', 'low'], `the spawned pi runs: ${first?.join(' ')}`);

  await tool('agent_spawn', { kind: 'pi', name: 'restarted', cwd: work, prompt: 'Say ok.' });
  await settled('restarted');
  assert.ok(!(await running('restarted'))?.includes('--thinking'), 'the second child starts without the flag');
  const reply = await tool('agent_restart', { child: 'restarted', add_args: ['--thinking=low'], nudge: false });
  assert.match(reply, /added --thinking low/, reply);
  await until('the restarted pi to say hello', () => Boolean(child('restarted')?.restartedAt));
  await settled('restarted');
  const second = await running('restarted');
  assert.deepEqual(thinks(second), ['--thinking', 'low'], `the restarted pi runs: ${second?.join(' ')}`);
  assert.deepEqual(child('restarted')?.argPlan?.added, ['--thinking', 'low']);
  console.log(`pi ${pi.skip === false ? pi.version : ''}: spawned ${first?.slice(-4).join(' ')} | restarted ${second?.slice(-4).join(' ')}`);
});
