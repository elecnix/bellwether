// Tier 1: the channels a launch names, decided from what the target's record
// keeps, what its session reported, and the user's list (issue #561). These
// are the decisions a spawn, a resume and a restart share, so a case here does
// not need herdr or a daemon. The plan is what makes a later launch keep a
// channel a restart added, and drop one a restart removed, without reading a
// session's own report as its own choice.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ChannelRefused, addChannelEntry, checkChannelChange, describeChannels, launchChannels, readChannelList, removeChannelEntry } from '../../src/core/channels.ts';
import { piExtensionEntries, piSourceIsBellwether } from '../../src/core/pi-extension.ts';
import { isolate } from '../fixtures/isolated.ts';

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

test('a pi extension source written relative is skipped at launch and said by doctor, and one a session reported becomes absolute', (t) => {
  // The user list names one directory for every session, so a relative source
  // cannot mean one thing. It skips the launch, and doctor names it (issue #561).
  assert.deepEqual(launchChannels({ kind: 'pi', list: ['extension:./review.ts'] }).channels, [], 'a launch never fails on a line a person wrote by hand');
  const { home } = isolate(t, 'bellwether-channels-unit-');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'channels.txt'), 'extension:./review.ts\n');
  const list = readChannelList(home);
  assert.ok(describeChannels(list).some((line) => line.startsWith('fail') && /extension:\.\/review\.ts/.test(line) && /is a relative path/.test(line)), describeChannels(list).join('\n'));
  assert.throws(
    () => launchChannels({ kind: 'pi', list: [], change: { add: ['extension:./review.ts'] } }),
    /is a relative path, and pi reads it from the directory it runs in/,
    'a change this call names is refused instead',
  );
  const reported = launchChannels({ kind: 'pi', list: [], reported: ['extension:review.ts'], cwd: '/work/repo' });
  assert.deepEqual(reported.channels, ['extension:/work/repo/review.ts'], 'what a session reported resolves against the directory pi ran in');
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

test('the user list reads one entry per line, keeps a line it cannot use aside, and writes back what a person wrote', (t) => {
  const { home } = isolate(t, 'bellwether-channels-');
  const file = path.join(home, 'channels.txt');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file, '# channels every session loads\n\nserver:example-inbox\nnot an entry\nserver:example-inbox\n');
  const list = readChannelList(home);
  assert.deepEqual(list.entries, ['server:example-inbox'], 'the comments, the blank line and the repeat say nothing, and the entry is once');
  assert.equal(list.bad.length, 1, 'the line that names no entry is kept aside');
  assert.equal(list.missing, false);

  const lines = describeChannels(list);
  assert.ok(lines.some((line) => line.includes(`channels: ${file} loads server:example-inbox into every session`)), lines.join('\n'));
  assert.ok(lines.some((line) => line.startsWith('fail') && line.includes('line 4')), 'doctor fails on the line a person must fix');

  const added = addChannelEntry('plugin:example-inbox@example-owner', home);
  assert.equal(added.changed, true);
  assert.deepEqual(added.entries, ['server:example-inbox', 'plugin:example-inbox@example-owner']);
  assert.match(fs.readFileSync(file, 'utf8'), /not an entry/, 'the line a person wrote stays where it is');

  assert.throws(() => addChannelEntry('server:bellwether', home), /names Bellwether itself/, 'the command refuses Bellwether\'s own entry');
  assert.throws(() => addChannelEntry('nonsense', home), /is not a channel entry any harness Bellwether starts loads/);
  assert.throws(() => removeChannelEntry('server:example-absent', home), /lists no server:example-absent/);
  removeChannelEntry('server:example-inbox', home);
  assert.deepEqual(readChannelList(home).entries, ['plugin:example-inbox@example-owner']);
});

test('a list that does not exist says which file it would have read', (t) => {
  const { home } = isolate(t, 'bellwether-channels-');
  const list = readChannelList(home);
  assert.equal(list.missing, true);
  assert.deepEqual(list.entries, []);
  assert.match(describeChannels(list)[0] ?? '', new RegExp(`^info {2}channels: ${path.join(home, 'channels.txt')} does not exist`));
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
