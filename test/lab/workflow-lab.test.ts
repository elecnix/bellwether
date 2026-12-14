// Tier 3: a workflow of five steps on real pi sessions in a real herdr of the
// lab's own, against the scripted model endpoint (issue #716). A session
// starts the workflow through the daemon's tool, and once a step has started,
// the daemon closes and a new one starts on the same home and socket. The new
// daemon resumes the workflow from its journal: every step starts once, and
// the workflow ends with five results.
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
import { store } from '../../src/core/store/index.ts';
import type { WorkflowRecord } from '../../src/core/workflow-types.ts';
import { DaemonClient, drainDaemon } from '../../src/daemon/client.ts';
import { startDaemon, type Daemon } from '../../src/daemon/server.ts';
import { hasHerdr, herdrBinary, startLab } from './herdr-lab.ts';
import { piAvailability } from './harness-probe.ts';
import { startScriptedModels, type RecordedModelRequest, type ScriptedReply } from './scripted-models.ts';

const run = promisify(execFile);
const pi = await piAvailability();
const skip = !(await hasHerdr()) ? 'herdr is not on PATH' : pi.skip;

const STEPS = 5;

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

const SCRIPT = `
const results = await parallel([1, 2, 3, 4, 5], (n) => agent('This is lab step ' + n + '. Call parent_report with status done and the text "result ' + n + '".', { harness: 'pi', name: 'lab-step-' + n }));
return results;
`;

test('a workflow of five real pi steps ends with five results across a daemon swap, each step started once', { skip, timeout: 420_000 }, async (t) => {
  // Short names keep the daemon's socket path under the Unix limit inside the test's temporary root.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wfl-'));
  const home = path.join(root, 'h');
  const agent = path.join(root, 'pi-agent');
  const work = path.join(root, 'work');
  for (const dir of [home, agent, work]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socket = path.join(home, 'daemon.sock');
  const models = await startScriptedModels({ text: 'ok' }, { script });
  const piConfig = (dir: string): void => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { 'example-lab': { baseUrl: `${models.url}/v1`, api: 'openai-completions', apiKey: 'test-key-from-the-lab', models: [{ id: 'example-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'example-lab', defaultModel: 'example-model' }));
  };
  piConfig(agent);
  // The machine's caps allow the five steps at once. The file sits beside the
  // config document BELLWETHER_CONFIG names, as the daemon looks for it.
  const caps = path.join(root, 'workflows.json');
  fs.writeFileSync(caps, JSON.stringify({ maxSteps: STEPS, maxConcurrent: STEPS, wallMinutes: 30 }));
  // Every lab pane inherits the herdr server's environment, so the steps find
  // this home, this socket and this pi configuration.
  const saved = Object.fromEntries(['BELLWETHER_HOME', 'BELLWETHER_DAEMON_SOCKET', 'BELLWETHER_CONFIG', 'PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { BELLWETHER_HOME: home, BELLWETHER_DAEMON_SOCKET: socket, BELLWETHER_CONFIG: path.join(root, 'config.json'), PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1' });
  const lab = await startLab();
  // A pane's pi reads its configuration under the lab's home, whatever this process's PI_CODING_AGENT_DIR says.
  piConfig(path.join(lab.root, '.pi', 'agent'));
  // herdr reports a pi session through its integration, which the lab's own config root lacks.
  await run(herdrBinary(), ['--session', lab.session, 'integration', 'install', 'pi'], { env: { ...process.env, HOME: lab.root, XDG_CONFIG_HOME: path.join(lab.root, 'config') }, timeout: 30_000 }).catch((error: unknown) => console.log(`herdr integration install pi: ${(error as Error).message}`));
  const daemons: Daemon[] = [];
  const logged: string[] = [];
  const log = (message: string): void => {
    logged.push(`${new Date().toISOString()} ${message}`);
  };
  /** What a failure prints: the journal, the record and the daemon's log. */
  const explain = (error: unknown): never => {
    console.log(`record: ${JSON.stringify(store().workflow(id ?? ''))}`);
    console.log(`journal:\n${(id ? store().journal(id) : []).map((entry) => JSON.stringify(entry)).join('\n')}`);
    console.log(`daemon log:\n${logged.slice(-80).join('\n')}`);
    console.log(`model requests: ${models.requests.length}`);
    for (const request of models.requests) {
      const messages = Array.isArray(request.body?.['messages']) ? (request.body['messages'] as Record<string, unknown>[]) : [];
      for (const message of messages) if (message['role'] === 'tool') console.log(`tool result: ${JSON.stringify(message['content']).slice(0, 400)}`);
    }
    throw error;
  };
  let id: string | undefined;
  let owner: DaemonClient | undefined;
  t.after(async () => {
    await owner?.close();
    for (const daemon of daemons) await daemon.close().catch(() => undefined);
    // A daemon a step's adapter started after the drain runs detached on the lab's home.
    await drainDaemon(socket).catch(() => undefined);
    await lab.stop();
    await models.stop();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  // A fresh lab has no workspace, and a step with none named opens in the active one.
  const created = (await new HerdrClient({ socketPath: lab.socketPath }).request('workspace.create', { cwd: work, label: 'workflow-lab', focus: true })) as { workspace?: { workspace_id?: string } };
  assert.ok(created.workspace?.workspace_id, 'the lab created a workspace');
  daemons.push(await startDaemon({ socketPath: socket, home, pruneEveryMs: false, log }));
  owner = await DaemonClient.connect({ harness: 'claude-code', session: `workflow-lab-${path.basename(root)}`, cwd: work, host: 'local', depth: 0, herdrSocket: lab.socketPath }, { home, socketPath: socket });
  const started = await owner.tool('workflow_start', { script: SCRIPT, label: 'lab', max_steps: STEPS, max_concurrent: STEPS });
  id = /workflow (wf_[0-9a-f]+)/.exec(started)?.[1];
  assert.ok(id, started);
  const wf = id;
  const journal = (): ReturnType<ReturnType<typeof store>['journal']> => store().journal(wf);

  // The swap comes once a step runs and before every step has settled.
  await until(() => (journal().some((entry) => entry.type === 'spawned') ? true : undefined), 'a step to start', 180_000).catch(explain);
  const settledBefore = journal().filter((entry) => entry.type === 'settle').length;
  assert.ok(settledBefore < STEPS, `the swap came after ${settledBefore} of ${STEPS} steps settled`);
  // The swap is a hand-over, as an upgrade makes one: the daemon drains, a
  // call in flight still gets its answer, and a call after the drain began
  // is answered with a retry that the caller's client sends to the next one.
  const first = daemons.shift() as Daemon;
  await drainDaemon(socket);
  await first.whenClosed();
  try {
    daemons.push(await startDaemon({ socketPath: socket, home, pruneEveryMs: false, log }));
  } catch (error) {
    // A step's adapter reconnected first and started the next daemon, as after a real drain.
    log(`the next daemon was already running: ${(error as Error).message}`);
  }

  const ended = await until(() => {
    const record = store().workflow(wf);
    return record?.workflowState === 'ended' ? record : undefined;
  }, 'the workflow to end', 300_000).catch(explain);
  const end = (ended as WorkflowRecord).end;
  assert.equal(end?.outcome, 'done', JSON.stringify(end));
  const results = end?.result as unknown[];
  assert.equal(results.length, STEPS);
  try {
    for (let n = 1; n <= STEPS; n += 1) assert.match(String(results[n - 1]), new RegExp(`result ${n}`));
  } catch (error) {
    explain(error);
  }
  const spawned = journal().filter((entry) => entry.type === 'spawned');
  assert.equal(spawned.length, STEPS, `each step started once: ${spawned.map((entry) => `call ${entry.place.call} attempt ${entry.place.attempt}`).join(', ')}`);
  assert.ok(spawned.every((entry) => entry.place.attempt === 1), 'no step needed a second attempt');
  console.log(`workflow ${wf}: ${settledBefore} of ${STEPS} settled at the swap, ended ${end?.outcome}`);
});
