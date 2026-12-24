// What the typed-message lab cases share (issue #927). Each case starts one
// real harness in a pane of its own lab herdr, against the scripted model
// endpoint, and hands the pane to `assertTypedAsText`. That sends to it, as to
// a child whose session takes no message, lines that open with `!` or with
// `/probecmd`, a custom command the case installs, whose template is
// PROBE_MARKER. Not every harness runs each of them when it arrives bare. Each
// must reach the model as a user message, the header first and the sender's
// text byte for byte after it, with nothing run.
//
// A harness may fall back to a hosted model of its own when it does not take
// the lab's provider, so these cases start one only on a machine whose network
// is the loopback interface alone and that reaches no outside address, and
// skip anywhere else. Run them sealed, so the test, the scripted endpoint, the
// lab's herdr and the harness share one loopback:
//
//   bwrap --unshare-net --die-with-parent --dev-bind / / npm run test:lab
//
// A case that fails leaves its lab's files, with each harness's logs and store,
// and every request the scripted endpoint received under
// node_modules/.cache/typed-lab, or under BELLWETHER_LAB_EVIDENCE. No account
// is spent.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { requireHarness } from '../../src/core/harnesses/index.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { typedMessage } from '../../src/core/message-text.ts';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { shownScreen } from '../../src/core/screen.ts';
import { messageChild, type Inbox } from '../../src/core/send.ts';
import { hostName } from '../../src/core/spawn.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { waitBudgetMs } from '../fixtures/until.ts';
import { labHarness, type LabHarness, type Unavailable } from './harness-probe.ts';
import { startLab, type Lab } from './herdr-lab.ts';
import { startScriptedModels, type RecordedModelRequest, type ScriptedModels } from './scripted-models.ts';

/** What a case's `/probecmd` command expands to, so a model that receives it shows the harness ran the command. */
export const PROBE_MARKER = 'example-probecmd-ran';

/** Whether a connection to an address on the public internet opens, or hangs as though it might. */
function reachesOutside(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 3_000 });
    const done = (reached: boolean): void => {
      socket.destroy();
      resolve(reached);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Why no harness may start here, or false in a network of the loopback interface alone. */
export const unsealed: string | false =
  Object.values(os.networkInterfaces()).some((addresses) => addresses?.some((address) => !address.internal)) || (await reachesOutside())
    ? 'the network reaches beyond this machine; run it as `bwrap --unshare-net --die-with-parent --dev-bind / / npm run test:lab`'
    : false;

/**
 * How long a sent line may leave neither a block of its own nor a trace of
 * having run before the case records it as lost. The scripted endpoint hears
 * from a harness within a few seconds of the send, and a line that ran shows
 * its trace at once, so only a line that did neither waits this long. It is
 * shorter than `waitBudgetMs()` on purpose: a run without the header holds a
 * test slot for as long as each lost line waits.
 */
const NO_ANSWER_MS = 20_000;

export interface TypedLab {
  lab: Lab;
  client: HerdrClient;
  models: ScriptedModels;
  /** The harness's working directory, where a `!touch` would leave its file. */
  work: string;
  /** Write a file under the lab root, making its directory, and return its path. */
  write(relative: string, content: string): string;
}

/** A lab herdr and a scripted model endpoint, torn down after the case. */
export async function typedLab(t: TestContext): Promise<TypedLab> {
  assert.equal(unsealed, false);
  const lab = await startLab();
  let models: ScriptedModels | undefined;
  // Each is registered as soon as it runs. The lab stops first, with the harness in it, and its files are copied before that.
  t.after(async () => {
    // Node sets `passed` on the context; its types do not declare it.
    if (models && !(t as TestContext & { passed?: boolean }).passed) keepEvidence(t.name, lab, models);
    await lab.stop();
  });
  t.after(() => models?.stop());
  models = await startScriptedModels({ text: 'lab reply' });
  const work = path.join(lab.root, 'work');
  fs.mkdirSync(work, { recursive: true });
  const write = (relative: string, content: string): string => {
    const file = path.join(lab.root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  return { lab, client: new HerdrClient({ socketPath: lab.socketPath }), models, work, write };
}

/** Copy a failed case's lab, with each harness's logs and store, and what the endpoint received. */
function keepEvidence(name: string, lab: Lab, models: ScriptedModels): void {
  const base = process.env['BELLWETHER_LAB_EVIDENCE'] ?? path.join(import.meta.dirname, '..', '..', 'node_modules', '.cache', 'typed-lab');
  // Nothing here may throw, or the lab would not be stopped.
  try {
    fs.mkdirSync(base, { recursive: true });
    const kept = fs.mkdtempSync(path.join(base, `${new Date().toISOString().replaceAll(':', '')}-`));
    fs.writeFileSync(path.join(kept, 'requests.json'), JSON.stringify(models.requests, null, 2));
    // Sockets and pipes cannot be copied, and a harness's installed packages are not its logs.
    const copied = (from: string): boolean => {
      const stat = fs.lstatSync(from);
      return path.basename(from) !== 'node_modules' && !stat.isSocket() && !stat.isFIFO();
    };
    fs.cpSync(lab.root, path.join(kept, 'lab'), { recursive: true, filter: copied });
    console.log(`evidence of "${name}": ${kept}`);
  } catch (error) {
    console.log(`the evidence of "${name}" is incomplete: ${(error as Error).message}`);
  }
}

const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** The home and XDG directories a harness gets, all under the lab root. */
export function labHome(root: string): Record<string, string> {
  return {
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, 'xdg', 'config'),
    XDG_DATA_HOME: path.join(root, 'xdg', 'data'),
    XDG_CACHE_HOME: path.join(root, 'xdg', 'cache'),
    XDG_STATE_HOME: path.join(root, 'xdg', 'state'),
  };
}

/** The harness on PATH, asked for its version in a home of its own, because a first run can write to one. */
export async function typedHarness(name: string, floor: string, what: string): Promise<LabHarness | Unavailable> {
  if (unsealed !== false) return { skip: unsealed };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-probe-'));
  try {
    return await labHarness(name, floor, what, { ...process.env, ...labHome(home) });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Start a harness in a pane of the lab, on a command line of its own, and
 * return the pane once herdr reports it at rest. `drawn` is text the screen
 * must show first, for a harness that reports idle before it takes input or
 * before the turn on its launch line ends.
 */
export async function startHarness(it: TypedLab, env: Record<string, string>, argv: readonly string[], drawn?: string): Promise<string> {
  const opened = (await it.client.request('workspace.create', { cwd: it.work, focus: true })) as { root_pane: { pane_id: string } };
  const pane = opened.root_pane.pane_id;
  // Sealing the network leaves the desktop's sockets open, so a harness gets no way to open a browser through them.
  const runtime = it.write('run/.keep', '').replace(/\/\.keep$/, '');
  fs.chmodSync(runtime, 0o700);
  // A browser a harness asks for is this script, which records the address in `opened-urls` and opens nothing.
  const browser = it.write('browser.sh', `#!/bin/sh\necho "$@" >> ${quote(path.join(it.lab.root, 'opened-urls'))}\n`);
  fs.chmodSync(browser, 0o700);
  const offDesktop = { BROWSER: browser, DISPLAY: '', WAYLAND_DISPLAY: '', DBUS_SESSION_BUS_ADDRESS: '', XDG_RUNTIME_DIR: runtime };
  const words = ['env', ...Object.entries({ ...labHome(it.lab.root), ...offDesktop, ...env }).map(([name, value]) => `${name}=${value}`), ...argv];
  // Pane feature: the case starts its harness in a pane of its own lab.
  await it.client.sendInput(pane, words.map(quote).join(' '), ['enter']);
  if (drawn !== undefined) await shows(it.client, pane, drawn);
  await rested(it.client, pane);
  return pane;
}

async function paneText(client: HerdrClient, pane: string): Promise<string> {
  // Pane feature: a failing case prints its own lab's screen for the person reading the failure.
  return client.paneRead({ paneId: pane, source: 'recent_unwrapped', lines: 40 }).then(shownScreen).catch((error: Error) => error.message);
}

async function shows(client: HerdrClient, pane: string, text: string): Promise<void> {
  const deadline = Date.now() + waitBudgetMs();
  let screen = '';
  while (!(screen = await paneText(client, pane)).includes(text)) {
    if (Date.now() > deadline) throw new Error(`the harness never drew ${JSON.stringify(text)}. The pane:\n${screen}`);
    await delay(100);
  }
}

async function rested(client: HerdrClient, pane: string): Promise<void> {
  const deadline = Date.now() + waitBudgetMs();
  for (;;) {
    const got = (await client.request('agent.get', { target: pane }).catch(() => undefined)) as { agent?: { agent_status?: string } } | undefined;
    if (['idle', 'done'].includes(got?.agent?.agent_status ?? '')) return;
    if (Date.now() > deadline) throw new Error(`herdr never reported the harness at rest in ${pane}; its status is ${got?.agent?.agent_status}. The pane:\n${await paneText(client, pane)}`);
    await delay(100);
  }
}

/** Each text block of each user message the endpoint received, from a chat completions or a Responses request. */
function userBlocks(requests: readonly RecordedModelRequest[]): string[] {
  return requests.flatMap((request) => {
    const items = (request.body?.['messages'] ?? request.body?.['input'] ?? []) as { role?: string; content?: unknown }[];
    return (Array.isArray(items) ? items : [])
      .filter((item) => item.role === 'user')
      .flatMap((item) => (typeof item.content === 'string' ? [item.content] : ((item.content ?? []) as { text?: string }[]).map((part) => part.text ?? '')));
  });
}

/** How a block that carries a message's id differs from the header and the text. */
function differs(said: string, text: string, header: RegExp): string {
  const match = header.exec(said);
  if (!match) return `no header at its start, which reads ${JSON.stringify(said.slice(0, 120))}`;
  const rest = said.slice(match[0].length);
  let at = 0;
  while (at < text.length && rest[at] === text[at]) at += 1;
  return `${rest.length} characters after the header for ${text.length} sent, first different at ${at}: ${JSON.stringify(rest.slice(at, at + 120))}`;
}

/** A child record for the harness in the pane, under a parent of its own, whose session takes no message. */
function typedChild(it: TypedLab, pane: string, kind: string) {
  const { client, work } = it;
  const entry = requireHarness(kind);
  const parent = saveParent(emptyParent('claude-code', `example-parent-${path.basename(it.lab.root)}`, work, { workspaceId: 'w1', host: hostName(), paneId: 'w9:p9' })).id;
  const at = new Date().toISOString();
  const child: ChildRecord = { id: `child-${kind}`, name: 'typed', kind, harness: entry.harness, paneId: pane, host: LOCAL_HOST, origin: 'spawn', cwd: work, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1 };
  upsertChild(parent, child);
  // A session path that is not connected, so herdr types. A harness without one never asks.
  const inbox: Inbox = async () => ({ delivered: false, reason: 'its Bellwether adapter is not connected' });
  const ctx: ToolContext = { client, clientFor: async () => client, parentId: parent, watcher: new Watcher({ client, parentId: parent, onEntries: () => {} }), inbox };
  return { entry, parent, child, inbox, ctx };
}

export interface TypedInput {
  it: TypedLab;
  pane: string;
  /** The harness's kind in the registry. */
  kind: string;
  /** Take off what the harness itself wraps around a person's message. */
  unwrap?: (block: string) => string;
  /** Send each line as a start's brief, which a harness with a session path gets by typing only as a fallback. */
  brief?: boolean;
  /**
   * Type each line with the herdr call behind Bellwether's pane gate, for a
   * harness whose input box Bellwether cannot read, where agent_send types
   * nothing (issue #964).
   */
  pastGate?: boolean;
}

/**
 * Send each hazard to the harness in the pane and require that the model got
 * it as text behind Bellwether's header. Every hazard is tried, so one run
 * shows each that fails and why.
 */
export async function assertTypedAsText({ it, pane, kind, unwrap = (block) => block, brief, pastGate }: TypedInput): Promise<void> {
  const { client, work, models } = it;
  const ran = path.join(work, 'example-ran');
  const { entry, parent, child, inbox, ctx } = typedChild(it, pane, kind);
  /** Type the text behind Bellwether's header, and return the message's id. */
  const send = async (text: string): Promise<string> => {
    if (pastGate) {
      const id = `m-${randomBytes(4).toString('hex')}`;
      // Pane feature: the case types into its own lab's pane the line Bellwether would, past the gate that refuses it.
      await client.agentPrompt(pane, typedMessage({ id, from: 'example-parent', at: new Date().toISOString(), text }));
      return id;
    }
    const reply = brief
      ? (await messageChild({ herdr: client, parentId: parent, from: 'example-parent', child, text, inbox, brief: { n: 1 } })).text
      : await runBellwetherTool(ctx, 'agent_send', { child: 'typed', text }, {});
    const id = /herdr typed message (m-[0-9a-f]+) into its pane/.exec(reply)?.[1];
    assert.ok(id, `herdr did not type it: ${reply}`);
    return id;
  };

  const hazards = [`!touch ${ran}`, '/probecmd', `!touch ${ran} ${'k'.repeat(900)}`, `!touch ${ran}\n${'a line of the message\n'.repeat(30)}end`];
  const failures: string[] = [];
  for (const [turn, text] of hazards.entries()) {
    const name = JSON.stringify(text.length > 40 ? `${text.slice(0, 12)}… (${text.length} characters)` : text);
    try {
      await rested(client, pane);
      // A later request carries the earlier turns again, so only blocks new to this send count.
      const seen = new Set(userBlocks(models.requests));
      // A reply of this turn's own, so its place on the screen shows the turn is over. herdr's status can still be the idle from before it.
      const answer = `lab answer ${turn + 1}.`;
      models.reply({ text: answer });
      const id = await send(text);
      const header = new RegExp(`^\\[bellwether\\] Message ${id} from [^\\n]+?, sent at [0-9T:.-]+Z: `);
      const whole = (block: string): boolean => {
        const said = unwrap(block);
        const match = header.exec(said);
        return match !== null && said.slice(match[0].length) === text;
      };
      const deadline = Date.now() + NO_ANSWER_MS;
      for (;;) {
        const blocks = userBlocks(models.requests).filter((block) => !seen.has(block));
        if (fs.existsSync(ran)) throw new Error(`the harness ran it in its shell: ${ran} exists`);
        // Only `/probecmd` can leave the command's text anywhere in a block, since a later block may quote an earlier turn.
        // A block that opens with it is the command run, whatever was submitted along with it.
        if (text === '/probecmd' && blocks.some((block) => block.includes(PROBE_MARKER))) throw new Error('the harness ran it as its /probecmd command');
        if (blocks.some((block) => unwrap(block).startsWith(PROBE_MARKER))) throw new Error('the harness ran the /probecmd of an earlier line, and submitted this one with it');
        if (blocks.some(whole)) break;
        if (blocks.some((block) => unwrap(block) === text)) throw new Error('the model got it bare, with no header');
        if (Date.now() > deadline) {
          const near = [...new Set(blocks.filter((block) => block.includes(id)).map((block) => differs(unwrap(block), text, header)))];
          throw new Error(`it never reached the model whole. Blocks that carry its id: ${near.join('; ') || 'none'}. The pane:\n${await paneText(client, pane)}`);
        }
        await delay(100);
      }
      await shows(client, pane, answer);
      await rested(client, pane);
      assert.equal(fs.existsSync(ran), false, `the harness ran it in its shell: ${ran} exists`);
    } catch (error) {
      failures.push(`${name}: ${(error as Error).message}`);
      fs.rmSync(ran, { force: true });
    }
  }
  assert.ok(failures.length === 0, `a typed ${brief ? 'brief' : 'message'} did not reach ${entry.label}'s model as text:\n${failures.join('\n')}`);
  // A harness that answered from a model of its own would leave the lab's model unnamed here.
  // A harness also probes the endpoint with requests that carry no model.
  assert.deepEqual([...new Set(models.requests.flatMap((request) => (typeof request.body?.['model'] === 'string' ? [request.body['model']] : [])))], ['example-model'], `the lab's endpoint answered ${entry.label}`);
  // Pane feature: the case reads its own lab's screen whole, because pi draws the line that names its model faint.
  assert.match((await client.paneRead({ paneId: pane, source: 'visible' })).plain, /example-model/, `${entry.label} names the lab's model on its screen`);
}

/** agent_send's refusal of a pane whose input box Bellwether cannot read, which the fix for issue #964 turns around. */
export async function assertSendRefused(it: TypedLab, pane: string, kind: string): Promise<void> {
  const { ctx } = typedChild(it, pane, kind);
  // It occurs nowhere else, and it is short: omp takes a pasted token of 20 characters or more for a secret when it looks random enough.
  const refusedLine = 'example-refused';
  const refused = runBellwetherTool(ctx, 'agent_send', { child: 'typed', text: `!touch ${refusedLine}` }, {});
  await assert.rejects(refused, /shows no input box Bellwether can read as empty/).catch(async (error: Error) => {
    throw new Error(`${error.message}\nThe pane:\n${await paneText(it.client, pane)}`);
  });
  // agent_send returns only after its typing, so these look once, for a line that already shows in the box,
  // on the screen or at the model. The harness sends requests of its own, so their number says nothing.
  // Pane feature: the case reads its own lab's screen for the line that must not be there.
  const screen = (await it.client.paneRead({ paneId: pane, source: 'recent_unwrapped', lines: 40 })).plain;
  assert.equal(screen.includes(refusedLine), false, `the refused line is on the screen:\n${screen}`);
  assert.equal(userBlocks(it.models.requests).some((block) => block.includes(refusedLine)), false, 'the refused line reached the model');
  assert.equal(fs.existsSync(path.join(it.work, refusedLine)), false, 'the harness ran the refused line in its shell');
}
