// Tier 2: agent_spawn against the fake herdr socket, in a scratch home. The
// fake refuses an argument with a line break, the way herdr does, so a prompt
// that reaches the command line fails here as it failed in use.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { channelEntry } from '../../src/core/mcp-config.ts';
import { stablePath } from '../../src/core/stable-path.ts';
import { DIALOG_NOTIFICATIONS, cliEntry } from '../../src/core/claude-hooks.ts';
import { configPath } from '../../src/core/channel-config.ts';
import { claudeSettingsPath } from '../../src/core/paths.ts';
import { mcpConfigPath, promptPath } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool } from '../../src/integrations/tools.ts';
import { spawnBrief, spawnChild } from '../../src/core/spawn.ts';
import type { ParentRecord } from '../../src/core/types.ts';
import { startFakeHerdr, takesTypedLine, type FakeHerdr, type FakeHerdrOptions, harnessStarts, harnessStart, messagesTyped, paneWhereOpened } from '../fixtures/fake-herdr.ts';
import { FAKE_KIND } from '../fixtures/fake-harness.ts';

const brief = 'Publish the package.\n\nRun the gates first, then tag the release.\nTell the parent when it is done.';

interface Room {
  home: string;
  herdr: FakeHerdr;
  client: HerdrClient;
  parent: ParentRecord;
  close: () => Promise<void>;
}

async function room(options: FakeHerdrOptions = {}): Promise<Room> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-spawn-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  let herdr: FakeHerdr | undefined;
  // A harness at its prompt takes the line herdr types, and herdr reports the
  // turn. A start's typed brief settles only on that turn (issue #459).
  const herdrNow = await startFakeHerdr({
    ...options,
    respond: (request) => {
      if (takesTypedLine(request, (pane) => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: pane ?? 'w1:p1', agent_status: 'working' } }))) return undefined;
      return options.respond?.(request);
    },
  });
  herdr = herdrNow;
  const parent = saveParent(emptyParent('pi', `spawn-${path.basename(home)}`, home, { workspaceId: 'w1' }));
  return {
    home,
    herdr,
    client: new HerdrClient({ socketPath: herdr.socketPath }),
    parent,
    close: async () => {
      await herdr.stop();
      if (previous === undefined) delete process.env['BELLWETHER_HOME'];
      else process.env['BELLWETHER_HOME'] = previous;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

function startArgs(herdr: FakeHerdr): string[] {
  const start = harnessStarts(herdr)[0];
  assert.ok(start, 'herdr was never asked to start the agent');
  return start.args as string[];
}

test('a multi-line prompt stays in a private file, and Claude Code starts with no brief on its command line', async () => {
  // The child reaches its prompt with no dialog, and herdr reports it idle,
  // which is what lets the spawn return.
  let herdr: FakeHerdr | undefined;
  const space = await room({
    respond: (request) => {
      if (harnessStart(request) !== undefined) setTimeout(() => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      return undefined;
    },
  });
  herdr = space.herdr;
  try {
    const { child } = await spawnChild(space.client, space.parent, { kind: 'claude', name: 'npm-publish', prompt: brief });
    const file = promptPath(child.id);
    const args = startArgs(space.herdr);
    // The brief arrives after the start, as a message (issue #162), so the launch line names neither it nor its file.
    assert.ok(!args.some((arg) => arg.includes(file) || arg.startsWith('@')), `the launch line points at the brief: ${JSON.stringify(args)}`);
    assert.ok(!args.some((arg) => arg.includes('Publish the package')), 'the prompt text reached the command line');
    // No daemon carries this call, so the brief is typed, whole, and the record says why.
    assert.deepEqual(messagesTyped(space.herdr, child.paneId), [spawnBrief(brief)]);
    const delivery = readParent(space.parent.id)?.children.find((entry) => entry.id === child.id)?.briefs?.[0]?.delivery;
    assert.equal(delivery?.path, 'keystrokes');
    assert.match(delivery?.reason ?? '', /no Bellwether daemon carries this call/);
    assert.equal(fs.readFileSync(file, 'utf8'), spawnBrief(brief));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  } finally {
    await space.close();
  }
});

test('Pi and a harness with no adapter start with no brief on the launch line, and get it typed when no session takes it', async () => {
  const space = await room();
  try {
    const { child: pi } = await spawnChild(space.client, space.parent, { kind: 'pi', name: 'pi-child', prompt: brief });
    assert.ok(!startArgs(space.herdr).some((arg) => arg.includes(promptPath(pi.id))), 'pi was pointed at its brief file');
    assert.deepEqual(messagesTyped(space.herdr, pi.paneId), [spawnBrief(brief)]);
    space.herdr.requests.length = 0;
    const { child: other } = await spawnChild(space.client, readParent(space.parent.id) ?? space.parent, { kind: FAKE_KIND, name: 'other-child', prompt: brief });
    assert.deepEqual(startArgs(space.herdr), [`--mcp-config=${mcpConfigPath(other.id)}`]);
    assert.deepEqual(messagesTyped(space.herdr, other.paneId), [spawnBrief(brief)]);
    const delivery = readParent(space.parent.id)?.children.find((entry) => entry.id === other.id)?.briefs?.[0]?.delivery;
    assert.equal(delivery?.path, 'keystrokes');
    assert.match(delivery?.reason ?? '', /fake-agent is a test harness with no inbound path/);
  } finally {
    await space.close();
  }
});

test('a spawn herdr refuses leaves no record, no tab and no brief behind', async () => {
  const space = await room({
    respond: (request) => (harnessStart(request) !== undefined ? { error: { code: 'agent_start_failed', message: 'no such agent kind' } } : paneWhereOpened(request)),
  });
  try {
    await assert.rejects(spawnChild(space.client, space.parent, { kind: 'claude', name: 'ghost', prompt: brief }), /no such agent kind/);
    assert.deepEqual(readParent(space.parent.id)?.children, []);
    assert.deepEqual(space.herdr.requests.filter((request) => request.method.endsWith('.close')).map((request) => [request.method, request.params]), [['pane.close', { pane_id: 'w1:p1' }]]);
    const prompts = path.join(space.home, 'prompts');
    assert.deepEqual(fs.existsSync(prompts) ? fs.readdirSync(prompts) : [], []);
  } finally {
    await space.close();
  }
});

test('a hook that refuses just before the record leaves no record and no tab, and one that allows sees the record it guards', async () => {
  const space = await room();
  try {
    await assert.rejects(
      spawnChild(space.client, space.parent, { kind: 'claude', name: 'over-budget', prompt: brief }, undefined, {
        beforeRecord: () => {
          throw new Error('the workflow has started 2 steps, its budget of 2');
        },
      }),
      /its budget of 2/,
    );
    assert.deepEqual(readParent(space.parent.id)?.children, [], 'no record');
    assert.equal(space.herdr.requests.some((request) => request.method === 'tab.create'), false, 'no tab');
    const prompts = path.join(space.home, 'prompts');
    assert.deepEqual(fs.existsSync(prompts) ? fs.readdirSync(prompts) : [], [], 'no brief');
    let seen: string | undefined;
    const allowed = spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'within-budget', prompt: brief }, undefined, {
      beforeRecord: (child) => {
        seen = child.name;
        assert.deepEqual(readParent(space.parent.id)?.children, [], 'the hook runs before the record lands');
      },
    });
    await allowed.catch(() => undefined);
    assert.equal(seen, 'within-budget');
  } finally {
    await space.close();
  }
});

/** The tab environment herdr was asked for, which is what the child's shell inherits. */
function tabEnv(herdr: FakeHerdr): Record<string, string> {
  const create = herdr.requests.find((request) => request.method === 'tab.create');
  assert.ok(create, 'herdr was never asked for a tab');
  return create.params['env'] as Record<string, string>;
}

/** The --mcp-config argument, in the equals form that keeps the flag to one value. */
function mcpArgument(args: string[]): string | undefined {
  return args.find((arg) => arg.startsWith('--mcp-config='))?.slice('--mcp-config='.length);
}

function idleOnStart(): { options: FakeHerdrOptions; bind: (herdr: FakeHerdr) => void } {
  let herdr: FakeHerdr | undefined;
  return {
    options: {
      respond: (request) => {
        if (harnessStart(request) !== undefined) setTimeout(() => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
        return undefined;
      },
    },
    bind: (next) => {
      herdr = next;
    },
  };
}

test('a Claude Code spawn hands the child its own MCP server through a private --mcp-config file', async () => {
  const idle = idleOnStart();
  const space = await room(idle.options);
  idle.bind(space.herdr);
  try {
    const { child } = await spawnChild(space.client, space.parent, { kind: 'claude', name: 'reporter', prompt: brief });
    const file = mcpConfigPath(child.id);
    const args = startArgs(space.herdr);
    assert.equal(mcpArgument(args), file, `no --mcp-config=${file} in ${JSON.stringify(args)}`);
    assert.ok(args.includes('--dangerously-load-development-channels=server:bellwether'), 'the channel flag is still there');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);

    // The file names the packaged server, and nothing else.
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers: Record<string, { command: string; args: string[]; env?: unknown }> };
    assert.deepEqual(Object.keys(config), ['mcpServers']);
    assert.deepEqual(Object.keys(config.mcpServers), ['bellwether']);
    const server = config.mcpServers['bellwether'];
    assert.ok(server);
    // The Node and entry that outlive a brew upgrade (issue #266).
    assert.equal(server.command, stablePath(process.execPath));
    assert.equal(server.env, undefined, 'no identity rides in a process environment');
    const entry = server.args.find((arg) => /integrations[\\/]claude[\\/]channel\.(ts|js)$/.test(arg));
    assert.ok(entry && fs.existsSync(entry), `the packaged channel entry is missing from ${JSON.stringify(server.args)}`);
    assert.equal(entry, stablePath(channelEntry()));

    // The server names its child by the record the daemon holds, and that id
    // is the one the tab's environment carries.
    assert.deepEqual(server.args.slice(server.args.indexOf('--child'), server.args.indexOf('--child') + 2), ['--child', child.id]);
    assert.equal(tabEnv(space.herdr)['BELLWETHER_CHILD'], child.id);
    assert.ok(readParent(space.parent.id)?.children.some((entry) => entry.id === child.id));
  } finally {
    await space.close();
  }
});

test('a spawn loads the user-level channel list, and the record says which entries the list gave it', async (t) => {
  const idle = idleOnStart();
  const space = await room(idle.options);
  idle.bind(space.herdr);
  try {
    // The file a person writes, or `bellwether channels add` writes for them (issues #561, #572).
    const config = configPath();
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, `${JSON.stringify({ harnesses: { claude: { channels: ['server:example-inbox'] } } }, null, 2)}\n`);
    t.after(() => fs.rmSync(config, { force: true }));
    const { child } = await spawnChild(space.client, space.parent, { kind: 'claude', name: 'reporter', prompt: brief });
    const args = startArgs(space.herdr);
    assert.deepEqual(
      args.filter((arg) => arg.startsWith('--dangerously-load-development-channels=')),
      ['--dangerously-load-development-channels=server:example-inbox', '--dangerously-load-development-channels=server:bellwether'],
      'the entry the list gives comes first, and Bellwether\'s own server stays last',
    );
    const record = readParent(space.parent.id)?.children.find((entry) => entry.id === child.id);
    assert.deepEqual(record?.channelPlan?.listed, ['server:example-inbox'], 'the record tells the entry the list gave from the ones the session names itself');
  } finally {
    await space.close();
  }
});

test('a Claude Code spawn gives the child its own settings, whose Notification hook reports a dialog and nothing else', async () => {
  const idle = idleOnStart();
  const space = await room(idle.options);
  idle.bind(space.herdr);
  try {
    const { child } = await spawnChild(space.client, space.parent, { kind: 'claude', name: 'asker', prompt: brief });
    const file = claudeSettingsPath(child.id);
    const args = startArgs(space.herdr);
    // The equals form, like --mcp-config, so the flag keeps one value.
    assert.ok(args.includes(`--settings=${file}`), `no --settings=${file} in ${JSON.stringify(args)}`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);

    // One hook, on Notification, for the dialog types only. No PermissionRequest
    // or PreToolUse hook, which could answer a permission question.
    const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as { hooks: Record<string, { matcher: string; hooks: { type: string; command: string }[] }[]> };
    // Beside the hook, the read set the launch decides: the Bellwether home, which holds the brief.
    assert.deepEqual(Object.keys(settings).sort(), ['hooks', 'permissions', 'sandbox']);
    assert.deepEqual(Object.keys(settings.hooks), ['Notification']);
    const [entry] = settings.hooks['Notification'] ?? [];
    assert.ok(entry);
    assert.deepEqual(entry.matcher.split('|').sort(), [...DIALOG_NOTIFICATIONS].sort());
    assert.equal(entry.matcher.includes('idle_prompt'), false, 'a finished turn is not a dialog');
    const command = entry.hooks[0]?.command ?? '';
    assert.ok(command.includes(`'${stablePath(cliEntry())}' 'claude-hook' '--child' '${child.id}'`), command);
    assert.ok(command.startsWith(`'${stablePath(process.execPath)}'`), command);
  } finally {
    await space.close();
  }
});

test('a Pi spawn gets no MCP config, because its extension is its adapter', async () => {
  const space = await room();
  try {
    const { child } = await spawnChild(space.client, space.parent, { kind: 'pi', name: 'pi-child', prompt: brief });
    assert.equal(mcpArgument(startArgs(space.herdr)), undefined);
    assert.equal(fs.existsSync(mcpConfigPath(child.id)), false);
  } finally {
    await space.close();
  }
});

test('a failed Claude Code spawn removes its MCP config with its brief', async () => {
  const space = await room({
    respond: (request) => (harnessStart(request) !== undefined ? { error: { code: 'agent_start_failed', message: 'no such agent kind' } } : undefined),
  });
  try {
    await assert.rejects(spawnChild(space.client, space.parent, { kind: 'claude', name: 'ghost', prompt: brief }), /no such agent kind/);
    for (const name of ['mcp', 'claude-settings']) {
      const dir = path.join(space.home, name);
      assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [], `${name} kept a file`);
    }
  } finally {
    await space.close();
  }
});

// The spawn says whose worktree the child runs in (issues #341 and #328). A
// directory that existed before the child did is the child's to retire only
// when the spawn says so, and the reply says what retirement will remove.
test('owns_worktree records the claim, and the reply says what retirement will remove', async () => {
  const space = await room();
  try {
    const context = { client: space.client, clientFor: async () => space.client, parentId: space.parent.id, watcher: new Watcher({ client: space.client, parentId: space.parent.id, onEntries: () => {} }) };
    const builder = path.join(space.home, 'builder');
    fs.mkdirSync(builder, { recursive: true });
    const claimed = await runBellwetherTool(context, 'agent_spawn', { kind: FAKE_KIND, name: 'builder', cwd: builder, owns_worktree: true }, {});
    const child = readParent(space.parent.id)?.children.find((entry) => entry.name === 'builder');
    assert.equal(child?.ownsWorktree, true);
    assert.match(claimed, new RegExp(`Retirement will remove its worktree ${builder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} and its branch once it exits, if its work is merged, on a remote branch or in a merged pull request\\.`));

    const guest = path.join(space.home, 'guest');
    fs.mkdirSync(guest, { recursive: true });
    const plain = await runBellwetherTool(context, 'agent_spawn', { kind: FAKE_KIND, name: 'guest', cwd: guest }, {});
    assert.equal(readParent(space.parent.id)?.children.find((entry) => entry.name === 'guest')?.ownsWorktree, undefined);
    assert.doesNotMatch(plain, /Retirement will remove/);
  } finally {
    await space.close();
  }
});

test('a Claude Code spawn loads the inbox channel this machine has enabled, whether or not any list names it', async (t) => {
  const idle = idleOnStart();
  const space = await room(idle.options);
  idle.bind(space.herdr);
  try {
    // Claude Code's own record: the person turned the inbox plugin on for the
    // user scope, and no channel list names it anywhere (issue #635).
    const configDir = process.env['CLAUDE_CONFIG_DIR'];
    assert.ok(configDir, 'the test run gives Claude Code a config directory of its own');
    fs.mkdirSync(configDir, { recursive: true });
    const settings = path.join(configDir, 'settings.json');
    fs.writeFileSync(settings, `${JSON.stringify({ enabledPlugins: { 'your-attention@elecnix-plugins': true } }, null, 2)}\n`);
    t.after(() => fs.rmSync(settings, { force: true }));

    const { child } = await spawnChild(space.client, space.parent, { kind: 'claude', name: 'listener', prompt: brief });
    const args = startArgs(space.herdr);
    assert.deepEqual(
      args.filter((arg) => arg.startsWith('--dangerously-load-development-channels=')),
      ['--dangerously-load-development-channels=plugin:your-attention@elecnix-plugins', '--dangerously-load-development-channels=server:bellwether'],
      `the inbox channel rides beside Bellwether's own server: ${JSON.stringify(args)}`,
    );
    assert.equal(readParent(space.parent.id)?.children.find((entry) => entry.id === child.id)?.channelPlan, undefined, 'the launch decided nothing to keep: the plugin is read again at each launch');

    // A person who turns it off gets a line that names Bellwether's server
    // alone, as before.
    fs.writeFileSync(settings, `${JSON.stringify({ enabledPlugins: { 'your-attention@elecnix-plugins': false } }, null, 2)}\n`);
    await spawnChild(space.client, readParent(space.parent.id) ?? space.parent, { kind: 'claude', name: 'deaf', prompt: brief });
    assert.deepEqual(
      (harnessStarts(space.herdr).at(-1)?.args ?? []).filter((arg) => arg.startsWith('--dangerously-load-development-channels=')),
      ['--dangerously-load-development-channels=server:bellwether'],
      'no inbox channel when the plugin is off',
    );
  } finally {
    await space.close();
  }
});
