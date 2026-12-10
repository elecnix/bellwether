// Tier 2: a channel resolves on the machine where the child runs, as a route
// does (issue #574). Two machines are two Bellwether homes in one temporary
// root, joined by the fake ssh, as in far-route.test.ts and
// remote-report.test.ts. The parent's daemon runs in this process, and the
// child's machine runs this checkout's CLI for every remote command, reading
// the config file that machine's shell names.
//
// The child's machine decides what its launch line loads: its own list for
// that harness, and each entry a caller names, which crosses by name alone.
// That machine checks that a named entry can load there, and a name it cannot
// load stops the spawn before the tab opens. A child on this machine keeps the
// rule it had: this machine's list, and a named entry with no check.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { resumeChild } from '../../src/core/resume.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { launchWords, startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';

const machines = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });

interface Homes {
  childHome: string;
  /** The child's machine's HOME, where `~` resolves there. */
  childUserHome: string;
  ssh: FakeSsh;
  herdr: FakeHerdr;
  client: HerdrClient;
}

/** Each machine's config document: the parent's in this process, the child's in that machine's shell. */
interface HomesOptions {
  parentConfig?: Record<string, unknown>;
  farConfig?: Record<string, unknown>;
  /** The plugins the parent's machine's managed settings admit on --channels, or no managed settings at all when absent. */
  parentPolicy?: string[];
  /** The same for the child's machine. */
  farPolicy?: string[];
}

/** A managed settings folder that admits these plugins on --channels, or an empty folder, which admits none. */
function policyFolder(dir: string, plugins: string[] | undefined): string {
  fs.mkdirSync(dir, { recursive: true });
  if (plugins) {
    const allowedChannelPlugins = plugins.map((entry) => {
      const [plugin, marketplace] = entry.replace(/^plugin:/, '').split('@');
      return { plugin, marketplace };
    });
    fs.writeFileSync(path.join(dir, 'managed-settings.json'), JSON.stringify({ channelsEnabled: true, allowedChannelPlugins }));
  }
  return dir;
}

function channelsFor(kind: string, entries: string[]): Record<string, unknown> {
  return { harnesses: { [kind]: { channels: entries } } };
}

async function homes(t: test.TestContext, options: HomesOptions = {}): Promise<Homes> {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-chan-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const childUserHome = path.dirname(childHome);
  const parentConfig = path.join(root, 'parent-config.json');
  const farConfig = path.join(childUserHome, 'config.json');
  if (options.parentConfig) fs.writeFileSync(parentConfig, JSON.stringify(options.parentConfig));
  if (options.farConfig) fs.writeFileSync(farConfig, JSON.stringify(options.farConfig));
  // Each machine reads its own Claude Code policy (issue #714).
  const farPolicy = policyFolder(path.join(root, 'child-policy'), options.farPolicy);
  const parentPolicy = policyFolder(path.join(root, 'parent-policy'), options.parentPolicy);
  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: childUserHome, env: { BELLWETHER_CONFIG: farConfig, CLAUDE_CONFIG_DIR: path.join(childUserHome, '.claude'), BELLWETHER_CLAUDE_POLICY_DIR: farPolicy } } });

  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'], config: process.env['BELLWETHER_CONFIG'], policy: process.env['BELLWETHER_CLAUDE_POLICY_DIR'] };
  process.env['BELLWETHER_CLAUDE_POLICY_DIR'] = parentPolicy;
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');
  // The parent's own file, which a far child must never be started from.
  process.env['BELLWETHER_CONFIG'] = parentConfig;
  let herdr: FakeHerdr | undefined;
  t.after(async () => {
    await ssh.drop();
    await herdr?.stop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
    if (saved.config === undefined) delete process.env['BELLWETHER_CONFIG'];
    else process.env['BELLWETHER_CONFIG'] = saved.config;
    process.env['BELLWETHER_CLAUDE_POLICY_DIR'] = saved.policy;
    // relay-bridge starts the far machine's daemon, which waits out its idle
    // time by design, so the case stops every daemon under its root before it
    // removes the root (issue #583).
    await stopDaemonsUnder(root);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // herdr finds the harness in the typed line, says so, and reports it working.
  let started: FakeHerdr | undefined;
  started = await startFakeHerdr({
    respond: (request: RecordedRequest) => {
      if (request.method !== 'pane.send_input') return undefined;
      const paneId = String(request.params['pane_id'] ?? '');
      // The harness is the program word of the line Bellwether typed, so a
      // Claude Code child is detected as one, and a pi child as pi.
      const agent = launchWords(String(request.params['text'] ?? '')).words[0] ?? 'pi';
      const emit = (frame: unknown): void => started?.send(frame);
      setTimeout(() => emit({ event: 'pane_agent_detected', data: { pane_id: paneId, agent, workspace_id: 'w1' } }), 20);
      setTimeout(() => emit({ event: 'pane_agent_status_changed', data: { pane_id: paneId, agent, workspace_id: 'w1', agent_status: 'working' } }), 40);
      return undefined;
    },
  });
  herdr = started;
  return { childHome, childUserHome, ssh, herdr: started, client: new HerdrClient({ socketPath: started.socketPath }) };
}

/** The line Bellwether typed at the shell prompt of the child's pane. */
function typedLine(herdr: FakeHerdr): string {
  const sent = herdr.requests.filter((request) => request.method === 'pane.send_input' && Array.isArray(request.params['keys']) && (request.params['keys'] as string[]).includes('Enter'));
  assert.equal(sent.length, 1, `one launch line went into the pane: ${JSON.stringify(sent.map((request) => request.params['text']))}`);
  return String(sent[0]?.params['text'] ?? '');
}

function parent() {
  return saveParent(emptyParent('claude-code', 'channel-spawner', '/work', { workspaceId: 'w1' }));
}

const BARE_PAIR = { model: 'example-deep', provider: 'example-provider' };

test("a child on another machine loads that machine's channel list, not the parent's", async (t) => {
  const w = await homes(t, { parentConfig: channelsFor('pi', ['extension:npm:example-parent-tools']), farConfig: channelsFor('pi', ['extension:npm:example-far-tools']) });
  const holder = parent();
  const ops = remoteOps(machines);
  const { child } = await spawnChild(w.client, holder, { kind: 'pi', name: 'far-lister', host: 'child-box', ...BARE_PAIR }, undefined, {
    registerRemote: (entry, brief, settings, channels) => ops.register(holder, entry, brief, settings, channels),
  });

  const line = typedLine(w.herdr);
  assert.ok(line.includes('-e npm:example-far-tools'), `the child loads its machine's list: ${line}`);
  assert.ok(!line.includes('example-parent-tools'), `the parent's list never reaches a child on another machine: ${line}`);
  // The record says what the machine that ran the child decided.
  assert.deepEqual(child.channelPlan, { listed: ['extension:npm:example-far-tools'] });
  assert.deepEqual(readParent(holder.id)?.children[0]?.channelPlan, { listed: ['extension:npm:example-far-tools'] });
  // Nothing of the parent's list crossed to that machine.
  const register = w.ssh.remoteCalls().find((call) => call.argv[0] === 'relay-register')?.argv ?? [];
  assert.ok(!register.join(' ').includes('example-parent-tools'), register.join(' '));
});

test('a named channel the child\'s machine cannot load stops the spawn before the tab opens, and the refusal names it', async (t) => {
  const w = await homes(t, { farConfig: channelsFor('pi', []) });
  const holder = parent();
  const ops = remoteOps(machines);
  // The file exists on this machine and not under that machine's home.
  const missing = path.join(w.childUserHome, 'example-review.ts');
  await assert.rejects(
    spawnChild(w.client, holder, { kind: 'pi', name: 'far-named', host: 'child-box', addChannels: [`extension:${missing}`], ...BARE_PAIR }, undefined, {
      registerRemote: (entry, brief, settings, channels) => ops.register(holder, entry, brief, settings, channels),
      cleanupRemote: (entry) => ops.cleanup(entry),
    }),
    (error: Error) => {
      assert.match(error.message, /^far-named was not started on machine child-box: /, error.message);
      assert.match(error.message, /Install the extension there, or drop the entry from add_channels\./, error.message);
      assert.ok(error.message.includes(`extension:${missing}`), `the refusal gives the name: ${error.message}`);
      assert.ok(error.message.includes('does not exist on machine child-box'), error.message);
      return true;
    },
  );
  assert.equal(w.herdr.requests.filter((request) => request.method === 'tab.create').length, 0, 'no tab was opened');
  assert.deepEqual(readParent(holder.id)?.children, [], 'the record went with the refusal');
});

test("a named channel crosses by name to the child's machine, which resolves it there, and the record shows it", async (t) => {
  const w = await homes(t, { parentConfig: channelsFor('pi', ['extension:npm:example-parent-tools']), farConfig: channelsFor('pi', ['extension:npm:example-far-tools']) });
  // `~` is that machine's home there, so only the machine that runs the child resolves the path.
  const review = path.join(w.childUserHome, 'example-review.ts');
  fs.writeFileSync(review, 'export default function () {}\n');
  const holder = parent();
  const ops = remoteOps(machines);
  const { child } = await spawnChild(w.client, holder, { kind: 'pi', name: 'far-adder', host: 'child-box', addChannels: ['extension:~/example-review.ts'], ...BARE_PAIR }, undefined, {
    registerRemote: (entry, brief, settings, channels) => ops.register(holder, entry, brief, settings, channels),
  });

  // 1. Only the name crossed, as the caller wrote it.
  const register = w.ssh.remoteCalls().find((call) => call.argv[0] === 'relay-register')?.argv ?? [];
  const sent = JSON.parse(register[register.indexOf('--channels') + 1] ?? '{}') as { change?: { add?: string[] } };
  assert.deepEqual(sent.change?.add, ['extension:~/example-review.ts'], `the name crossed as written: ${register.join(' ')}`);
  assert.ok(!register.join(' ').includes('example-parent-tools'), register.join(' '));

  // 2. That machine resolved it, and the line loads it beside that machine's list.
  const line = typedLine(w.herdr);
  assert.ok(line.includes(`-e ${review}`), line);
  assert.ok(line.includes('-e npm:example-far-tools'), line);
  assert.ok(!line.includes('example-parent-tools'), line);

  // 3. The record shows what that machine loaded.
  assert.deepEqual(child.channelPlan, { added: [`extension:${review}`], listed: ['extension:npm:example-far-tools'] });
  assert.deepEqual(readParent(holder.id)?.children[0]?.channelPlan, child.channelPlan);
});

test('a child on this machine loads this machine\'s list, and a named channel is not checked', async (t) => {
  const w = await homes(t, { parentConfig: channelsFor('pi', ['extension:npm:example-parent-tools']), farConfig: channelsFor('pi', ['extension:npm:example-far-tools']) });
  const holder = parent();
  // The path exists nowhere, and a child here starts with it on its line as it always did.
  const missing = path.join(w.childUserHome, 'example-absent.ts');
  const { child } = await spawnChild(w.client, holder, { kind: 'pi', name: 'near', addChannels: [`extension:${missing}`], ...BARE_PAIR });
  const line = typedLine(w.herdr);
  assert.ok(line.includes('-e npm:example-parent-tools'), `a child here loads this machine's list: ${line}`);
  assert.ok(line.includes(`-e ${missing}`), line);
  assert.ok(!line.includes('example-far-tools'), line);
  assert.deepEqual(child.channelPlan, { added: [`extension:${missing}`], listed: ['extension:npm:example-parent-tools'] });
  assert.equal(w.ssh.remoteCalls().length, 0, 'nothing ran on another machine');
});

/**
 * Make the child's machine run a Bellwether from before 0.1.27: its CLI
 * refuses the channel flag and runs everything else as this checkout does.
 * The shim is the far end's own CLI, so it stands in for that install.
 */
function olderThere(w: Homes): void {
  const shim = path.join(w.ssh.dir, 'bellwether');
  const real = fs.readFileSync(shim, 'utf8');
  fs.writeFileSync(shim, `#!/bin/sh
for word in "$@"; do
  if [ "$word" = "--channels" ]; then
    echo "bellwether relay-register: unknown argument --channels; expected --child, --name, --kind, --parent, --cwd, --reads, --settings, --brief-stdin" >&2
    exit 1
  fi
done
${real.split('\n').slice(1).join('\n')}
`, { mode: 0o755 });
}

test('a child on a machine from before 0.1.27 starts without its list, and the reply says why', async (t) => {
  // That machine cannot say what its list holds, and this one's list is not
  // the answer, so the child loads only what its own line names (issue #574).
  const w = await homes(t, { parentConfig: channelsFor('pi', ['extension:npm:example-parent-tools']), farConfig: channelsFor('pi', ['extension:npm:example-far-tools']) });
  olderThere(w);
  const holder = parent();
  const ops = remoteOps(machines);
  const { child, channelNote } = await spawnChild(w.client, holder, { kind: 'pi', name: 'far-old', host: 'child-box', ...BARE_PAIR }, undefined, {
    registerRemote: (entry, brief, settings, channels) => ops.register(holder, entry, brief, settings, channels),
  });
  const line = typedLine(w.herdr);
  assert.ok(!line.includes('example-far-tools'), `that machine's list was never read: ${line}`);
  assert.ok(!line.includes('example-parent-tools'), `and this machine's list does not stand in for it: ${line}`);
  assert.match(channelNote ?? '', /machine child-box runs a Bellwether from before 0\.1\.27, so it cannot say what its channel list holds/);
  assert.equal(child.channelPlan, undefined, 'no plan was decided anywhere');
});

test('a named channel for a machine from before 0.1.27 is refused by name, with the release that brings it', async (t) => {
  const w = await homes(t, { farConfig: channelsFor('pi', []) });
  olderThere(w);
  const holder = parent();
  const ops = remoteOps(machines);
  await assert.rejects(
    spawnChild(w.client, holder, { kind: 'pi', name: 'far-old-named', host: 'child-box', addChannels: ['extension:npm:example-review'], ...BARE_PAIR }, undefined, {
      registerRemote: (entry, brief, settings, channels) => ops.register(holder, entry, brief, settings, channels),
      cleanupRemote: (entry) => ops.cleanup(entry),
    }),
    /relay-register --channels came with Bellwether 0\.1\.27/,
  );
  assert.equal(w.herdr.requests.filter((request) => request.method === 'tab.create').length, 0, 'no tab was opened');
  assert.deepEqual(readParent(holder.id)?.children, [], 'the record went with the refusal');
});

test('a Claude Code child on a machine from before 0.1.27 still loads the inbox channel this machine has enabled', async (t) => {
  // The incident this guards (issue #635): the child's machine could not read
  // its own list, so the launch named Bellwether's own server alone, and the
  // session came back online with its channel off. The parent's machine knows
  // the person has the inbox plugin on, so it names that channel itself.
  const w = await homes(t, { farConfig: channelsFor('claude', []) });
  olderThere(w);
  const settings = path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, `${JSON.stringify({ enabledPlugins: { 'your-attention@elecnix-plugins': true } })}\n`);
  t.after(() => fs.rmSync(settings, { force: true }));

  const holder = parent();
  const ops = remoteOps(machines);
  const { channelNote } = await spawnChild(w.client, holder, { kind: 'claude', name: 'far-listener', host: 'child-box' }, undefined, {
    registerRemote: (entry, brief, settings, channels) => ops.register(holder, entry, brief, settings, channels),
    cleanupRemote: (entry) => ops.cleanup(entry),
  });
  const line = typedLine(w.herdr);
  assert.match(line, /--dangerously-load-development-channels=plugin:your-attention@elecnix-plugins/, `the inbox channel is on the line: ${line}`);
  assert.match(line, /--dangerously-load-development-channels=server:bellwether/, `with Bellwether's own server beside it: ${line}`);
  assert.match(channelNote ?? '', /could not confirm it can load/, 'the reply says that machine could not confirm the entry it never named');
});

// A channel entry's flag is the policy of the machine whose Claude Code loads
// it (issue #714). A machine with no managed settings admits no plugin on
// --channels, and Claude Code drops such an entry without a word, so the
// session comes up online and mute. The parent's own policy never decides a
// far child's flags, in either direction.
const PLUGINS = ['plugin:example-inbox@example-market', 'plugin:example-monitor@example-market'];

/** Each plugin entry's flag on a launch line: `channels` or `development`. */
function flagsOf(line: string): Record<string, string> {
  return Object.fromEntries(PLUGINS.map((entry) => [entry, line.includes(`--channels=${entry}`) ? 'channels' : line.includes(`--dangerously-load-development-channels=${entry}`) ? 'development' : 'absent']));
}

const EVERY = (flag: string): Record<string, string> => Object.fromEntries(PLUGINS.map((entry) => [entry, flag]));

test('a Claude Code child here, on a machine with no managed settings, loads both plugin entries on the development flag', async (t) => {
  const w = await homes(t, { parentConfig: channelsFor('claude', PLUGINS) });
  const holder = parent();
  await spawnChild(w.client, holder, { kind: 'claude', name: 'near-mute' });
  assert.deepEqual(flagsOf(typedLine(w.herdr)), EVERY('development'));
});

test("a far Claude Code child loads its plugin entries on the flag its own machine's policy admits, not its parent's", async (t) => {
  for (const [parentPolicy, farPolicy, expected] of [
    [PLUGINS, undefined, 'development'],
    [undefined, PLUGINS, 'channels'],
  ] as const) {
    await t.test(`parent admits ${parentPolicy ? 'both' : 'none'}, child's machine admits ${farPolicy ? 'both' : 'none'}`, async (t) => {
      const w = await homes(t, { farConfig: channelsFor('claude', PLUGINS), ...(parentPolicy ? { parentPolicy: [...parentPolicy] } : {}), ...(farPolicy ? { farPolicy: [...farPolicy] } : {}) });
      const holder = parent();
      const ops = remoteOps(machines);
      await spawnChild(w.client, holder, { kind: 'claude', name: 'far-policy', host: 'child-box' }, undefined, {
        registerRemote: (entry, brief, settings, channels) => ops.register(holder, entry, brief, settings, channels),
        cleanupRemote: (entry) => ops.cleanup(entry),
      });
      assert.deepEqual(flagsOf(typedLine(w.herdr)), EVERY(expected));
    });
  }
});

test("a far Claude Code child resumes with its plugin entries on the flag its own machine's policy admits, not its parent's", async (t) => {
  for (const [parentPolicy, farPolicy, expected] of [
    [PLUGINS, undefined, 'development'],
    [undefined, PLUGINS, 'channels'],
  ] as const) {
    await t.test(`parent admits ${parentPolicy ? 'both' : 'none'}, child's machine admits ${farPolicy ? 'both' : 'none'}`, async (t) => {
      const w = await homes(t, { farConfig: channelsFor('claude', PLUGINS), ...(parentPolicy ? { parentPolicy: [...parentPolicy] } : {}), ...(farPolicy ? { farPolicy: [...farPolicy] } : {}) });
      const holder = parent();
      const at = new Date(Date.now() - 3_600_000).toISOString();
      upsertChild(holder.id, {
        id: 'child-far-resume',
        name: 'far-resume',
        kind: 'claude',
        harness: 'claude-code',
        paneId: 'w1:p9',
        host: 'child-box',
        startedAt: at,
        lastStatus: 'unknown',
        statusChangedAt: at,
        lastBusyAt: at,
        session: { kind: 'id', value: 'example-session' },
        depth: 1,
        exitedAt: at,
      });
      const ops = remoteOps(machines);
      const record = readParent(holder.id)!;
      await resumeChild(w.client, record, { child: record.children[0] }, {
        registerRemote: (entry, brief, settings, channels) => ops.register(record, entry, brief, settings, channels),
      });
      assert.deepEqual(flagsOf(typedLine(w.herdr)), EVERY(expected));
    });
  }
});

/**
 * Make the child's machine run a Bellwether from 0.1.27 to 0.1.35: it decides
 * the entries but does not say which of them its policy admits.
 */
function undecidingThere(w: Homes): void {
  const shim = path.join(w.ssh.dir, 'bellwether');
  const real = path.join(w.ssh.dir, 'bellwether-current');
  fs.renameSync(shim, real);
  const strip = 'let s="";process.stdin.on("data",(c)=>{s+=c});process.stdin.on("end",()=>{process.stdout.write(s.split("\\n").map((l)=>{try{const o=JSON.parse(l);if(o&&o.channels)delete o.channels.admitted;return JSON.stringify(o)}catch{return l}}).join("\\n"))})';
  fs.writeFileSync(shim, `#!/bin/sh\nif [ "$1" = "relay-register" ]; then\n  "${real}" "$@" | node -e '${strip}'\n  exit $?\nfi\nexec "${real}" "$@"\n`, { mode: 0o755 });
}

test('a far machine that does not say what its policy admits gets every entry on the development flag, whatever the parent admits, and the reply says why', async (t) => {
  const w = await homes(t, { farConfig: channelsFor('claude', PLUGINS), parentPolicy: [...PLUGINS], farPolicy: [...PLUGINS] });
  undecidingThere(w);
  const holder = parent();
  const ops = remoteOps(machines);
  const { channelNote } = await spawnChild(w.client, holder, { kind: 'claude', name: 'far-undecided', host: 'child-box' }, undefined, {
    registerRemote: (entry, brief, settings, channels) => ops.register(holder, entry, brief, settings, channels),
    cleanupRemote: (entry) => ops.cleanup(entry),
  });
  assert.deepEqual(flagsOf(typedLine(w.herdr)), EVERY('development'));
  assert.match(channelNote ?? '', /Machine child-box did not say which channel entries its Claude Code policy admits on --channels/, channelNote);
});
