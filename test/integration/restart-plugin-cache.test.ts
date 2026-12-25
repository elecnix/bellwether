// Tier 2: a parent restart and Claude Code's cache of a failed plugin server
// (issue #860). For 15 minutes after any process on the machine failed to
// connect a plugin server, Claude Code skips that server at every start, and a
// session that skipped Bellwether's never hears from it. A restart reads
// Claude Code's MCP logs before it quits the harness, waits out the window
// when it may, refuses when its caller is waiting, watches for the session's
// hello after the start, and starts the session once more when the transcript
// shows the skip. Each case runs in its own root.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { bellwetherHome, parentId as registryId } from '../../src/core/paths.ts';
import { emptyParent, mutateParent, readParent, saveParent } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import { channelWords, restartNoticeTold, restartParent, type RestartHooks } from '../../src/core/restart.ts';
import { channelMissingLines } from '../../src/core/channel-missing.ts';
import { herdrView } from '../../src/core/pane-fate.ts';
import { claudeMcpLogRoot, mcpLogDir, PLUGIN_FAILURE_WINDOW_MS } from '../../src/core/plugin-cache.ts';
import { claudeTranscriptPath } from '../../src/core/transcript.ts';
import { CLAUDE_PLUGIN_CHANNEL } from '../../src/core/harnesses/claude.ts';
import { startFakeHerdr, harnessStarts } from '../fixtures/fake-herdr.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const SESSION = 'plugin-cache-session';
const PANE = 'w1:p7';
const SKIP = 'Skipping connection (recent failure cached; retries automatically in 15 min, or edit the plugin config to retry now)';

/** A Claude Code session running at its prompt in its pane, with Bellwether's plugin installed for Claude Code. */
async function rig(t: test.TestContext): Promise<{ client: HerdrClient; fake: Awaited<ReturnType<typeof startFakeHerdr>>; parentId: string; cwd: string }> {
  isolate(t, 'bellwether-plugin-cache-');
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  const cwd = path.join(bellwetherHome(), 'folders', 'ops');
  fs.mkdirSync(cwd, { recursive: true });
  saveParent(emptyParent('claude-code', SESSION, cwd, { workspaceId: 'w1', host: hostName(), paneId: PANE, channels: [CLAUDE_PLUGIN_CHANNEL] }));
  world.add({ pane_id: PANE, tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd, screen: CLAUDE_EMPTY });
  const config = process.env['CLAUDE_CONFIG_DIR'] as string;
  const install = path.join(config, 'plugins', 'cache', 'elecnix-plugins', 'bellwether', '0.0.0');
  fs.mkdirSync(path.join(install, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(install, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'bellwether', mcpServers: { bellwether: { command: 'node', args: ['channel.js'] } } }));
  fs.writeFileSync(path.join(config, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { [CLAUDE_PLUGIN_CHANNEL.slice('plugin:'.length)]: [{ installPath: install, version: '0.0.0' }] } }));
  return { client: new HerdrClient({ socketPath: fake.socketPath }), fake, parentId: registryId('claude-code', SESSION), cwd };
}

/** The log Claude Code writes when a headless run elsewhere failed Bellwether's plugin server at `failedAt`. */
function failedElsewhere(failedAt: number): void {
  const dir = path.join(claudeMcpLogRoot(), '-private-tmp', mcpLogDir('plugin:bellwether:bellwether'));
  fs.mkdirSync(dir, { recursive: true });
  const line = (debug: string): string => JSON.stringify({ debug, timestamp: new Date(failedAt).toISOString(), sessionId: 'headless-run', cwd: os.tmpdir() });
  fs.writeFileSync(path.join(dir, `${new Date(failedAt).toISOString().replace(/[:.]/g, '-')}.jsonl`), `${line('Starting connection with timeout of 30000ms')}\n${line('Connection failed (ENOENT): Executable not found in $PATH: "node"')}\n`);
}

/** The entry Claude Code writes into a session's transcript when it skipped Bellwether's server at the start. */
function skippedInTranscript(cwd: string, at: number): void {
  const file = claudeTranscriptPath(SESSION, cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ type: 'attachment', timestamp: new Date(at).toISOString(), attachment: { type: 'deferred_tools_delta', failedMcpServers: [{ name: 'plugin:bellwether:bellwether', error: SKIP }] } })}\n`);
}

function hooks(sessionHello: RestartHooks['sessionHello']): RestartHooks {
  return { sessionHello, sessionWaitMs: 1_500, quitTimeoutMs: 2_000, shellTimeoutMs: 2_000, sessionReportMs: 200, redrawMs: 10, startupTimeoutMs: 2_000 };
}

test('a deferred restart waits out a failure another process cached, then starts the session with its channel', async (t) => {
  const { client, fake, parentId } = await rig(t);
  failedElsewhere(Date.now() - PLUGIN_FAILURE_WINDOW_MS + 1_000);
  const startedBefore = Date.now();
  const outcome = await restartParent(client, parentId, hooks(async () => true), { waitForPlugins: true });
  assert.ok(outcome.pluginWait, 'the restart waited');
  assert.equal(outcome.pluginWait.server, 'plugin:bellwether:bellwether');
  assert.ok(Date.now() - startedBefore >= 1_000, 'no start came before the window ended');
  assert.equal(harnessStarts(fake).length, 1);
  assert.deepEqual(outcome.channel, { connected: true });
  assert.match(channelWords(outcome), /first waited .* because Claude Code skips plugin:bellwether:bellwether at a start for 15 minutes/);
});

test('a restart a caller waits on refuses inside the window, and closes and starts nothing', async (t) => {
  const { client, fake, parentId } = await rig(t);
  failedElsewhere(Date.now() - 60_000);
  await assert.rejects(restartParent(client, parentId, hooks(async () => true), {}), /was not restarted, and nothing was closed: Claude Code skips plugin:bellwether:bellwether at a start until .*Executable not found.*Restart it after/);
  assert.equal(harnessStarts(fake).length, 0);
  assert.equal(fake.requests.filter((request) => request.method === 'pane.send_input' || request.method === 'pane.close').length, 0, 'no key reached the pane');
});

test('a start Claude Code skipped Bellwether in goes once more after the window, and the second hello counts', async (t) => {
  const { client, fake, parentId, cwd } = await rig(t);
  let hellos = 0;
  const sessionHello: RestartHooks['sessionHello'] = (_id, signal) => {
    hellos += 1;
    // The first start's session skips the server: its transcript says so and its adapter never connects.
    if (hellos === 1) {
      setTimeout(() => skippedInTranscript(cwd, Date.now() - PLUGIN_FAILURE_WINDOW_MS + 1_500), 100);
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }));
    }
    return Promise.resolve(true);
  };
  const outcome = await restartParent(client, parentId, hooks(sessionHello), { waitForPlugins: true });
  assert.equal(hellos, 2);
  assert.equal(harnessStarts(fake).length, 2, 'the session started twice');
  assert.equal(outcome.channel?.connected, true);
  assert.match(channelWords(outcome), /skipped Bellwether's server at the first start, in pane w1:p7 .*recent failure cached.*its adapter said hello/);
  assert.equal(readParent(parentId)?.channelMissing, undefined);
});

/** Folders a record can name while Claude Code keeps the session under `cwd`: one a resume moved it to, and a link to `cwd`. */
const OTHER_FOLDERS: Record<string, (cwd: string) => string> = {
  'another folder than the session began in': (cwd) => {
    const moved = `${cwd}-moved`;
    fs.mkdirSync(moved);
    return moved;
  },
  'its folder through a symbolic link': (cwd) => {
    const link = `${cwd}-link`;
    fs.symlinkSync(cwd, link);
    return link;
  },
};

for (const [name, folderOf] of Object.entries(OTHER_FOLDERS)) {
  test(`a session whose record names ${name} starts once more after Claude Code skipped Bellwether`, async (t) => {
    const { client, fake, parentId, cwd } = await rig(t);
    // The session ran before, so its file stands already.
    skippedInTranscript(cwd, Date.now() + PLUGIN_FAILURE_WINDOW_MS);
    const recorded = folderOf(cwd);
    mutateParent(parentId, (record) => void (record.cwd = recorded));
    let hellos = 0;
    const sessionHello: RestartHooks['sessionHello'] = (_id, signal) => {
      hellos += 1;
      if (hellos > 1) return Promise.resolve(true);
      setTimeout(() => skippedInTranscript(cwd, Date.now() - PLUGIN_FAILURE_WINDOW_MS + 1_500), 100);
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }));
    };
    const outcome = await restartParent(client, parentId, hooks(sessionHello), { waitForPlugins: true });
    assert.equal(harnessStarts(fake).length, 2, 'the session started twice');
    assert.equal(outcome.channel?.connected, true);
  });

  test(`doctor names a session without its channel whose record names ${name}`, async (t) => {
    const { client, parentId, cwd } = await rig(t);
    skippedInTranscript(cwd, Date.now());
    const recorded = folderOf(cwd);
    mutateParent(parentId, (record) => void (record.cwd = recorded));
    const record = readParent(parentId);
    assert.ok(record);
    const lines = channelMissingLines([record], await herdrView(client, await client.paneList()), { connected: new Set(), isLocal: () => true });
    assert.equal(lines.length, 1);
    assert.match(lines[0] as string, /its transcript lists the server as failed/);
  });
}

for (const leaves of [true, false]) test(`a second start repeats ${leaves ? 'the route its session left, and never calls that model a recorded one' : 'that its model came from the record'}, also to a session that read the first notice`, async (t) => {
  const { client, fake, parentId, cwd } = await rig(t);
  mutateParent(parentId, (record) => {
    if (leaves) record.route = { name: 'example-router', tier: 'example-deep' };
    else record.bareModel = 'example-model-a';
  });
  let hellos = 0;
  const sessionHello: RestartHooks['sessionHello'] = (_id, signal) => {
    hellos += 1;
    if (hellos > 1) return Promise.resolve(true);
    setTimeout(() => skippedInTranscript(cwd, Date.now() - PLUGIN_FAILURE_WINDOW_MS + 4_000), 100);
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }));
  };
  // A person reconnects the server while the second start waits out the window, and that hello takes the first notice.
  const waits: (string | undefined)[] = [];
  const log = (line: string): void => {
    if (!/ waits until /.test(line)) return;
    waits.push(readParent(parentId)?.restartNotice?.text);
    restartNoticeTold(parentId);
  };
  await restartParent(client, parentId, { ...hooks(sessionHello), log }, { waitForPlugins: true, tellsSession: true, nudge: 'Carry on.', ...(leaves ? { change: { via: 'none' } } : {}) });
  assert.equal(harnessStarts(fake).length, 2, 'the session started twice');
  assert.equal(waits.length, 1, 'only the second start waited');
  const notice = readParent(parentId)?.restartNotice;
  assert.equal(notice?.text, waits[0], 'the second notice says what the first one said');
  assert.equal(notice?.toldAt, undefined, 'and waits for the session to read it');
  if (leaves) assert.doesNotMatch(notice?.text ?? '', /came from its Bellwether record/, 'the model came from leaving the route');
  assert.match(notice?.text ?? '', leaves ? /it ran on route example-router at tier example-deep[^]*Carry on\.$/ : /^This session started on model example-model-a\. That model came from its Bellwether record[^]*Carry on\.$/);
});

test('a skip that outlives the second start goes on the record, the reply and doctor', async (t) => {
  const { client, fake, parentId, cwd } = await rig(t);
  const sessionHello: RestartHooks['sessionHello'] = (_id, signal) => {
    setTimeout(() => skippedInTranscript(cwd, Date.now() - PLUGIN_FAILURE_WINDOW_MS + 1_000), 100);
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }));
  };
  const outcome = await restartParent(client, parentId, hooks(sessionHello), { waitForPlugins: true });
  assert.equal(harnessStarts(fake).length, 2, 'one start again, and no more');
  assert.equal(outcome.channel?.connected, false);
  const missing = readParent(parentId)?.channelMissing;
  assert.equal(missing?.server, 'plugin:bellwether:bellwether');
  assert.match(missing?.error ?? '', /recent failure cached/);
  assert.match(channelWords(outcome), /came back without its Bellwether channel: plugin:bellwether:bellwether: Claude Code lists it as failed/);
  const record = readParent(parentId);
  assert.ok(record);
  const lines = channelMissingLines([record], undefined, { connected: new Set(), isLocal: () => true });
  assert.equal(lines.length, 1);
  assert.match(lines[0] as string, /^fail {2}channel: session .* runs in pane w1:p\d+ without its Bellwether channel since a restart at .*bellwether restart/);
  assert.deepEqual(channelMissingLines([record], undefined, { connected: new Set([parentId]), isLocal: () => true }), [], 'a connected session has its channel');
});
