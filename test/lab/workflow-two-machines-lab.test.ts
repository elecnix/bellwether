// Tier 3: one workflow with a step on this machine and a step on another, in
// two real lab herdrs and two Bellwether homes joined by the fake ssh, while
// the link to the other machine refuses for a minute (issue #717, criterion 4).
// Each step starts once, the far step's result waits in that machine's relay
// outbox while the link is down and settles once when it returns, and the
// workflow ends with both results, once each.
//
// A machine without herdr or a recent pi skips the case, so CI stays green. pi
// gets a key the scripted endpoint never checks, so no account is spent.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { store } from '../../src/core/store/index.ts';
import type { WorkflowRecord } from '../../src/core/workflow-types.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon, type Daemon } from '../../src/daemon/server.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { hasHerdr, herdrBinary, startLab, type Lab } from './herdr-lab.ts';
import { piAvailability } from './harness-probe.ts';
import { startScriptedModels, type RecordedModelRequest, type ScriptedReply } from './scripted-models.ts';

const run = promisify(execFile);
const pi = await piAvailability();
const skip = !(await hasHerdr()) ? 'herdr is not on PATH' : pi.skip;

/** How long the link to the other machine refuses, as the case asks. */
const OUTAGE_MS = 60_000;

async function until<T>(probe: () => T | undefined, what: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(250);
  }
}

/** The text of every message the request carries, in the chat completions shape. */
function said(request: RecordedModelRequest): string {
  const messages = Array.isArray(request.body?.['messages']) ? (request.body['messages'] as Record<string, unknown>[]) : [];
  return messages.map((message) => (typeof message['content'] === 'string' ? message['content'] : JSON.stringify(message['content'] ?? ''))).join('\n');
}

/** Each step's model reports the result its brief names, once, then ends its turn. */
function script(request: RecordedModelRequest): ScriptedReply {
  if (!request.path.includes('/chat/completions')) return { text: 'ok' };
  const text = said(request);
  const step = /lab step (\d+)/.exec(text)?.[1];
  const messages = Array.isArray(request.body?.['messages']) ? (request.body['messages'] as Record<string, unknown>[]) : [];
  const reported = messages.some((message) => message['role'] === 'tool');
  if (!step || reported) return { text: 'reported' };
  return { tool: { name: 'parent_report', input: { status: 'done', text: `result ${step}` } } };
}

// One step on this machine and one on child-box: the same script, two machines.
const SCRIPT = `
const [here, there] = await parallel([
  () => agent('This is lab step 1. Call parent_report with status done and the text "result 1".', { harness: 'pi', name: 'lab-here' }),
  () => agent('This is lab step 2. Call parent_report with status done and the text "result 2".', { harness: 'pi', name: 'lab-there', machine: 'child-box' }),
].map((start) => start));
return [here, there];
`;

test('one workflow runs a step on each machine while the link drops for a minute, and both results settle once', { skip, timeout: 900_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wfmt-'));
  const hereHome = path.join(root, 'h-here');
  const thereHome = path.join(root, 'h-there');
  const hereAgent = path.join(root, 'pi-here');
  const thereAgent = path.join(root, 'pi-there');
  const work = path.join(root, 'work');
  for (const dir of [hereHome, thereHome, hereAgent, thereAgent, work]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const models = await startScriptedModels({ text: 'ok' }, { script });
  const piConfig = (dir: string): void => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { 'example-lab': { baseUrl: `${models.url}/v1`, api: 'openai-completions', apiKey: 'test-key-from-the-lab', models: [{ id: 'example-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'example-lab', defaultModel: 'example-model' }));
  };
  piConfig(hereAgent);
  piConfig(thereAgent);
  // Cleanup is registered before anything starts, so a failure can leave no herdr server behind.
  const labs: Lab[] = [];
  let labFailed = false;
  t.after(async () => {
    for (const lab of labs) await lab.stop().catch(() => undefined);
    // A failed setup keeps its roots, so the next reader can see what the remote side got.
    if (!labFailed) fs.rmSync(root, { recursive: true, force: true });
    else console.log(`kept the failed lab root ${root}`);
  });
  labs.push(await startLab());
  labs.push(await startLab());
  const here = labs[0] as Lab;
  const there = labs[1] as Lab;
  // The far machine's herdr, as the bridge shim finds it: a real server in its own lab root.
  fs.writeFileSync(path.join(there.root, 'herdr-sessions.json'), JSON.stringify({ [there.session]: there.socketPath }));
  // Two machines, two homes, one filesystem: the fake ssh runs the remote
  // command with that machine's HOME, XDG and pi configuration.
  const ssh: FakeSsh = installFakeSsh(t, root, {
    'child-box': { home: thereHome, userHome: there.root, env: { XDG_CONFIG_HOME: path.join(there.root, 'config'), XDG_STATE_HOME: path.join(there.root, 'state'), XDG_RUNTIME_DIR: path.join(there.root, 'run'), PI_CODING_AGENT_DIR: thereAgent, PI_OFFLINE: '1' } },
  });
  // The parent's herdr, in its own lab root, saves the machine, as a person's does. Its
  // remote half runs through the fake ssh, with the other machine's HOME and XDG.
  const liveConfig = path.join(String(process.env['HOME']), '.config', 'herdr');
  const liveBefore = fs.existsSync(liveConfig) ? fs.readdirSync(liveConfig).sort().join('\n') : '(none)';
  const machineEnv = { ...process.env, HOME: here.root, XDG_CONFIG_HOME: path.join(here.root, 'config'), XDG_STATE_HOME: path.join(here.root, 'state'), XDG_RUNTIME_DIR: path.join(here.root, 'run') };
  try {
    await run(herdrBinary(), ['--session', here.session, 'machine', 'add', 'child-box', '--label', 'child-box', '--remote-session', there.session], { env: machineEnv, timeout: 120_000 });
  } catch (error) {
    labFailed = true;
    const failure = error as Error & { stdout?: string; stderr?: string };
    console.log(`herdr machine add child-box --label child-box --remote-session ${there.session} failed: ${failure.message}`);
    console.log(`stdout: ${failure.stdout ?? ''}\nstderr: ${failure.stderr ?? ''}`);
    console.log(`lab roots: ${here.root} ${there.root}; parent HOME ${here.root}, child HOME ${there.root}`);
    console.log(`child sessions file ${path.join(there.root, 'herdr-sessions.json')}: ${fs.existsSync(path.join(there.root, 'herdr-sessions.json')) ? fs.readFileSync(path.join(there.root, 'herdr-sessions.json'), 'utf8') : '(missing)'}; the child session is ${there.session} at ${there.socketPath}`);
    console.log(`ssh calls: ${JSON.stringify(ssh.calls())}`);
    console.log(`ssh events: ${JSON.stringify(ssh.events().slice(-20))}`);
    throw error;
  }
  const machines = await run(herdrBinary(), ['--session', here.session, 'machine', 'list', '--json'], { env: machineEnv, timeout: 30_000 });
  assert.match(machines.stdout, /child-box/, 'the parent herdr saved child-box');
  // herdr wrote only under the lab roots: the live configuration is untouched.
  const liveAfter = fs.existsSync(liveConfig) ? fs.readdirSync(liveConfig).sort().join('\n') : '(none)';
  assert.equal(liveAfter, liveBefore, 'herdr wrote nothing under the live configuration');
  const caps = path.join(root, 'workflows.json');
  fs.writeFileSync(caps, JSON.stringify({ maxSteps: 4, maxConcurrent: 4, wallMinutes: 30 }));
  const saved = Object.fromEntries(['BELLWETHER_HOME', 'BELLWETHER_DAEMON_SOCKET', 'BELLWETHER_CONFIG', 'PI_CODING_AGENT_DIR', 'PI_OFFLINE', 'HOME', 'XDG_CONFIG_HOME'].map((key) => [key, process.env[key]]));
  const socket = path.join(hereHome, 'daemon.sock');
  Object.assign(process.env, { BELLWETHER_HOME: hereHome, BELLWETHER_DAEMON_SOCKET: socket, BELLWETHER_CONFIG: path.join(root, 'config.json'), PI_CODING_AGENT_DIR: hereAgent, PI_OFFLINE: '1', HOME: here.root, XDG_CONFIG_HOME: path.join(here.root, 'config') });
  piConfig(path.join(here.root, '.pi', 'agent'));
  piConfig(path.join(there.root, '.pi', 'agent'));
  for (const lab of [here, there]) {
    // herdr reports a pi session through its integration, which a lab's own config root lacks.
    await run(herdrBinary(), ['--session', lab.session, 'integration', 'install', 'pi'], { env: { ...process.env, HOME: lab.root, XDG_CONFIG_HOME: path.join(lab.root, 'config') }, timeout: 30_000 }).catch((error: unknown) => console.log(`herdr integration install pi: ${(error as Error).message}`));
  }
  const daemons: Daemon[] = [];
  const logged: string[] = [];
  const log = (message: string): void => {
    logged.push(`${new Date().toISOString()} ${message}`);
  };
  let id: string | undefined;
  let owner: DaemonClient | undefined;
  t.after(async () => {
    await owner?.close().catch(() => undefined);
    for (const daemon of daemons) await daemon.close().catch(() => undefined);
    await models.stop();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // A fresh lab has no workspace, and a step with none named opens in the active one.
  const created = (await new HerdrClient({ socketPath: here.socketPath }).request('workspace.create', { cwd: work, label: 'two-machines', focus: true })) as { workspace?: { workspace_id?: string } };
  assert.ok(created.workspace?.workspace_id, 'the lab created a workspace');
  daemons.push(await startDaemon({ socketPath: socket, home: hereHome, pruneEveryMs: false, log, herdr: () => new HerdrClient({ socketPath: here.socketPath }) }));
  owner = await DaemonClient.connect({ harness: 'claude-code', session: `two-machines-${path.basename(root)}`, cwd: work, host: 'local', depth: 0, herdrSocket: here.socketPath }, { home: hereHome, socketPath: socket });
  const started = await owner.tool('workflow_start', { script: SCRIPT, label: 'two-machines' });
  id = /workflow (wf_[0-9a-f]+)/.exec(started)?.[1];
  assert.ok(id, started);
  const wf = id;
  const journal = (): ReturnType<ReturnType<typeof store>['journal']> => store().journal(wf);

  // Both steps start before the outage, so the far step's report is what the link carries when it returns.
  await until(() => (journal().filter((entry) => entry.type === 'spawned').length >= 2 ? true : undefined), 'both steps to start', 240_000);
  // The link to the other machine refuses for a minute, and its open connections drop.
  ssh.plan(['refuse']);
  await ssh.drop();
  await delay(OUTAGE_MS);
  ssh.plan([]);

  const ended = await until(() => {
    const record = store().workflow(wf);
    return record?.workflowState === 'ended' ? record : undefined;
  }, 'the workflow to end', 420_000);
  const end = (ended as WorkflowRecord).end;
  assert.equal(end?.outcome, 'done', JSON.stringify(end));
  const results = end?.result as unknown[];
  assert.equal(results.length, 2);
  assert.match(String(results[0]), /result 1/);
  assert.match(String(results[1]), /result 2/);
  const spawned = journal().filter((entry) => entry.type === 'spawned');
  assert.equal(spawned.length, 2, `each step started once: ${spawned.map((entry) => `call ${entry.place.call}`).join(', ')}`);
  assert.equal(journal().filter((entry) => entry.type === 'settle').length, 2, 'each result settled once');
  console.log(`workflow ${wf}: both steps started once across a ${OUTAGE_MS / 1000} s outage, ended ${end?.outcome}`);
});
