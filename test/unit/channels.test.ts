// Tier 1: the channels a launch names, decided from what the target's record
// keeps, what its session reported, and the user's list (issue #561). These
// are the decisions a spawn, a resume and a restart share, so a case here does
// not need herdr or a daemon. The plan is what makes a later launch keep a
// channel a restart added, and drop one a restart removed, without reading a
// session's own report as its own choice.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChannelRefused, checkChannelChange, describeChannels, launchChannels } from '../../src/core/channels.ts';
import { piExtensionEntries, piSourceIsBellwether } from '../../src/core/pi-extension.ts';

const CLAUDE_OWN = 'server:bellwether';
const CLAUDE_PLUGIN = 'plugin:bellwether@elecnix-plugins';

/** Every entry a Claude Code launch names, Bellwether's own last. */
const claude = (input: { list?: string[]; reported?: string[]; plan?: Parameters<typeof launchChannels>[0]['plan']; change?: { add?: string[]; remove?: string[] } }): ReturnType<typeof launchChannels> => launchChannels({ kind: 'claude', list: input.list ?? [], ...(input.reported ? { reported: input.reported } : {}), ...(input.plan ? { plan: input.plan } : {}), ...(input.change ? { change: input.change } : {}) });

test('a user list with one channel and a session that reported another loads both, and a restart of that session keeps both', () => {
  const first = claude({ list: ['server:example-inbox'], reported: [CLAUDE_OWN, 'server:example-standup'] });
  assert.deepEqual(first.channels, ['server:example-standup', 'server:example-inbox', CLAUDE_OWN], 'the session\'s own channel, the list\'s, and Bellwether\'s server once each');

  // The session reports back what its line carried, its list entries included.
  const second = claude({ list: ['server:example-inbox'], reported: first.channels, plan: first.plan });
  assert.deepEqual(second.channels, first.channels, 'a restart of that session keeps both');

  // And a list entry the person takes away goes away, because the plan says the list gave it.
  const third = claude({ list: [], reported: second.channels, plan: second.plan });
  assert.deepEqual(third.channels, ['server:example-standup', CLAUDE_OWN], 'the entry the list gave leaves, and the one the session\'s own line named stays');
});

test('a restart that adds a channel keeps it, and one that removes a channel drops that entry and leaves the rest', () => {
  const added = claude({ list: ['server:example-inbox'], reported: ['server:example-standup', CLAUDE_OWN], change: { add: ['plugin:example-inbox@example-owner'] } });
  assert.deepEqual(added.channels, ['server:example-standup', 'server:example-inbox', 'plugin:example-inbox@example-owner', CLAUDE_OWN]);
  assert.deepEqual(added.added, ['plugin:example-inbox@example-owner']);
  assert.deepEqual(added.plan.added, ['plugin:example-inbox@example-owner'], 'the record keeps what the restart added');

  const removed = claude({ list: [], reported: added.channels, plan: added.plan, change: { remove: ['server:example-inbox'] } });
  assert.deepEqual(removed.channels, ['server:example-standup', 'plugin:example-inbox@example-owner', CLAUDE_OWN], 'the removed entry goes and the rest stay');
  assert.deepEqual(removed.removed, ['server:example-inbox']);

  // A later restart, naming no change, still leaves it out.
  const later = claude({ list: [], reported: removed.channels, plan: removed.plan });
  assert.deepEqual(later.channels, ['server:example-standup', 'plugin:example-inbox@example-owner', CLAUDE_OWN]);
  assert.deepEqual(later.plan.removed, ['server:example-inbox'], 'the removal stays on the record');
});

test('an entry that duplicates or contradicts Bellwether\'s own is refused with a sentence', () => {
  assert.throws(
    () => claude({ change: { add: [CLAUDE_OWN] } }),
    (error: unknown) => error instanceof ChannelRefused && /names Bellwether itself, and Bellwether puts `server:bellwether` on every Claude Code child's launch line/.test(error.message),
    'the child\'s own server entry is refused, by name',
  );
  assert.throws(
    () => claude({ change: { add: [CLAUDE_PLUGIN] } }),
    /a second copy loads the same adapter twice/,
    'the Bellwether plugin is refused too, because a child turns it off',
  );
  assert.throws(() => claude({ change: { remove: [CLAUDE_OWN] } }), /carries this session's events and messages/, 'removing Bellwether\'s own channel is refused');
  assert.throws(() => claude({ change: { add: ['server:example-a'], remove: ['server:example-a'] } }), /named both to add and to remove/, 'one entry named both ways is refused');
});

test('a channel the launch line does not name cannot be removed, and the sentence says so', () => {
  assert.throws(
    () => claude({ reported: ['server:example-standup', CLAUDE_OWN], change: { remove: ['server:example-absent'] } }),
    /server:example-absent is not on this Claude Code session's launch line, so a restart has nothing to remove/,
  );
  // What pi cannot do: an extension its own settings load, which no launch flag switches off.
  assert.throws(
    () => launchChannels({ kind: 'pi', list: [], change: { remove: ['extension:npm:example-tools'] } }),
    /is not on this pi session's launch line, so a restart has nothing to remove\. An extension pi's own settings list, in `extensions` or in a package it installed, loads in every pi session whatever its launch line names/,
    'a removal names what pi cannot reach, so nobody reads it as done',
  );
  const pi = launchChannels({ kind: 'pi', list: [], reported: ['extension:builtin:mcp'], change: { remove: ['extension:builtin:mcp'] } });
  assert.deepEqual(pi.channels, [], 'an extension the launch line named comes off');
  assert.deepEqual(pi.plan.removed, ['extension:builtin:mcp']);
});

test('a harness whose launch takes no channel refuses a change to one, and loads none', () => {
  const plain = launchChannels({ kind: 'codex', list: ['server:example-inbox'] });
  assert.deepEqual(plain.channels, [], 'a codex launch names no channel');
  assert.throws(() => launchChannels({ kind: 'codex', list: [], change: { add: ['server:example-inbox'] } }), /takes no channel on its launch line/);
});

test('a pi child loads the extension entries and says what a removal cannot reach', () => {
  const launched = launchChannels({ kind: 'pi', list: ['extension:builtin:mcp'], reported: ['extension:npm:example-tools'] });
  assert.deepEqual(launched.channels, ['extension:npm:example-tools', 'extension:builtin:mcp'], 'the session\'s own extension and the list\'s');

  assert.throws(
    () => launchChannels({ kind: 'pi', list: [], change: { add: ['server:example-inbox'] } }),
    /is not a pi entry, which reads as `extension:<source>`, such as `extension:builtin:mcp`/,
    'a Claude Code entry is refused for a pi target, with the form pi takes',
  );
  assert.throws(
    () => launchChannels({ kind: 'pi', list: [], change: { add: ['extension:npm:@elecnix/bellwether'] } }),
    /names Bellwether itself/,
    'Bellwether\'s own pi package is refused',
  );
  assert.equal(piSourceIsBellwether('npm:@elecnix/bellwether'), true);
  assert.equal(piSourceIsBellwether('npm:@elecnix/bellwether@0.1.24'), true);
  assert.equal(piSourceIsBellwether('git:github.com/elecnix/bellwether'), true);
  assert.equal(piSourceIsBellwether('builtin:mcp'), false);
  assert.equal(piSourceIsBellwether('npm:example-tools'), false);
});

test('pi reports the extensions its own command line named, less Bellwether\'s own copy', () => {
  const own = '/opt/bellwether/dist/integrations/pi/extension.js';
  // The tab names the extension it started, as a spawn's does.
  process.env['BELLWETHER_PI_EXTENSION'] = own;
  assert.deepEqual(
    piExtensionEntries(['pi', '-e', own, '--extension', 'builtin:mcp', '--extension=npm:example-tools', '--approve', 'prompt text'], '/work/repo'),
    ['extension:builtin:mcp', 'extension:npm:example-tools'],
    'each -e source once, the prompt after --approve is not one, and Bellwether\'s own copy is left out',
  );
  assert.deepEqual(piExtensionEntries(['pi', '-e', 'review.ts'], '/work/repo'), ['extension:/work/repo/review.ts'], 'a relative source becomes absolute');
  assert.deepEqual(piExtensionEntries(['pi', '-e', 'review.ts']), [], 'with no directory to resolve it against, nothing is recorded');
  assert.deepEqual(piExtensionEntries(['pi', '--', '-e', 'builtin:mcp']), [], 'nothing after -- is a flag');
  delete process.env['BELLWETHER_PI_EXTENSION'];
});

test('a change names one entry once, and a list that is not a list is refused', () => {
  assert.deepEqual(checkChannelChange(['server:example-a'], undefined), { add: ['server:example-a'] });
  assert.deepEqual(checkChannelChange(undefined, ['server:example-a', 'server:example-a']), { remove: ['server:example-a'] });
  assert.equal(checkChannelChange(undefined, undefined), undefined);
  assert.equal(checkChannelChange([], []), undefined);
  assert.throws(() => checkChannelChange('server:example-a', undefined), /takes a list of channel entries/);
  assert.throws(() => checkChannelChange(['  '], undefined), /names an empty channel entry/);
  assert.throws(() => checkChannelChange(['server:example-a'], ['server:example-a']), /named both to add and to remove/);
});

test('a far launch checks each entry it names on the machine that would load it, and a local one does not (issue #574)', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-channels-unit-'));
  const missing = path.join(scratch, 'example-review.ts');
  const far = (): ReturnType<typeof launchChannels> => launchChannels({ kind: 'pi', machine: 'child-box', list: [], change: { add: [`extension:${missing}`] } });
  assert.throws(far, (error: Error) => error instanceof ChannelRefused && /does not exist on machine child-box/.test(error.message), 'that machine cannot load a path its disk lacks');
  // The same entry on this machine goes on the line as it always did.
  assert.deepEqual(launchChannels({ kind: 'pi', list: [], change: { add: [`extension:${missing}`] } }).channels, [`extension:${missing}`]);
  fs.writeFileSync(missing, 'export default function () {}\n');
  assert.deepEqual(far().channels, [`extension:${missing}`], 'a file that machine has loads there');
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('a Claude Code entry must be one that machine defines or has installed, and a scope it cannot read refuses nothing', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-channels-claude-'));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(scratch, '.claude') };
  const previous = { config: process.env['CLAUDE_CONFIG_DIR'] };
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  process.env['CLAUDE_CONFIG_DIR'] = env.CLAUDE_CONFIG_DIR;
  try {
    // With no state file, Bellwether cannot judge what that machine has, so it starts the child as it is.
    assert.deepEqual(launchChannels({ kind: 'claude', machine: 'child-box', list: [], change: { add: ['server:example-inbox'] } }).channels, ['server:example-inbox', CLAUDE_OWN]);
    // A state file it can read says whether the name is there.
    fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), JSON.stringify({ mcpServers: {} }));
    assert.throws(() => launchChannels({ kind: 'claude', machine: 'child-box', list: [], change: { add: ['server:example-inbox'] } }), (error: Error) => error instanceof ChannelRefused && /names no server Claude Code on machine child-box knows/.test(error.message) && /claude mcp add example-inbox/.test(error.message));
    assert.throws(() => launchChannels({ kind: 'claude', machine: 'child-box', list: [], change: { add: ['plugin:example-tools@example-market'] } }), /machine child-box has not installed/);
    fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), JSON.stringify({ mcpServers: { 'example-inbox': { command: 'example-inbox-server', args: [] } } }));
    assert.deepEqual(launchChannels({ kind: 'claude', machine: 'child-box', list: [], change: { add: ['server:example-inbox'] } }).channels, ['server:example-inbox', CLAUDE_OWN], 'a server that machine defines loads there');
  } finally {
    if (previous.config === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
    else process.env['CLAUDE_CONFIG_DIR'] = previous.config;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('agent_list names what the last launch decided, and a child with no plan is left out', () => {
  const child = (name: string, plan?: { added?: string[]; removed?: string[]; listed?: string[] }) => ({ name, channelPlan: plan }) as never;
  assert.deepEqual(describeChannels([child('plain'), child('kept', { listed: ['server:example-inbox'] }), child('asked', { added: ['extension:/work/review.ts'], removed: ['server:example-old'] })]), ['kept: from the list on the machine that ran it server:example-inbox.', 'asked: added extension:/work/review.ts; removed server:example-old.']);
});

test('a pi launch skips an extension pi\'s own settings load, and says so, and a removal still finds it', () => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-pi-settings-'));
  const before = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  try {
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: ['git:github.com/example/schedule-tools', { source: 'npm:example-tools@1.2.0' }], extensions: ['/opt/example/review.ts'] }));
    const entry = 'extension:git:github.com/example/schedule-tools';
    const settings = path.join(agentDir, 'settings.json');

    // The entry an earlier restart added, which the session's line then reported.
    const restart = launchChannels({ kind: 'pi', list: [], reported: [entry], plan: { added: [entry] } });
    assert.deepEqual(restart.channels, [], 'the line leaves out the extension pi loads on its own');
    assert.match(restart.note ?? '', new RegExp(`${entry} is not on the launch line: pi's settings in ${settings} already load it`), 'the reply says why');
    assert.deepEqual(restart.plan.added, [entry], 'the record keeps the add, so the line names it again once pi\'s settings drop it');

    const forms = launchChannels({ kind: 'pi', list: ['extension:npm:example-tools', 'extension:/opt/example/review.ts', 'extension:builtin:mcp'], change: { add: ['extension:https://github.com/example/schedule-tools.git'] } });
    assert.deepEqual(forms.channels, ['extension:builtin:mcp'], 'a package by another version, a listed path and a git source in URL form all match what pi loads');

    const removed = launchChannels({ kind: 'pi', list: [], reported: [entry], plan: { added: [entry] }, change: { remove: [entry] } });
    assert.deepEqual(removed.removed, [entry], 'a removal finds an entry the record holds');
    assert.deepEqual(removed.plan.added ?? [], [], 'and the record drops it');
  } finally {
    if (before === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = before;
  }
});
