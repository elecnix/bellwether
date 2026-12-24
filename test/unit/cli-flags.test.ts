// Tier 1: what `bellwether spawn --args` makes of the command line. Each
// --args is one argv token for the child harness, repeated flags accumulate in
// the order the caller gave them, and the command builds the `agent_spawn`
// input the tool call takes with the same array (issue #624).
import assert from 'node:assert/strict';
import test from 'node:test';
import { harnessArgs, parseArgs, restartToolInput, spawnToolInput } from '../../src/cli/flags.ts';

test('a repeated --args accumulates in the order the caller gave it', () => {
  const { flags } = parseArgs(['spawn', '--name', 'probe', '--args', '-e', '--args', '/opt/ext.ts', '--args', '--no-approve']);
  assert.deepEqual(spawnToolInput(flags)['args'], ['-e', '/opt/ext.ts', '--no-approve']);
});

test('--args takes the next word verbatim, even one that begins with dashes', () => {
  const { flags } = parseArgs(['--args', '--no-approve']);
  assert.deepEqual(flags['args'], ['--no-approve']);
});

test('a value holding a space is one argument when it begins with no dash or holds an equals', () => {
  assert.deepEqual(harnessArgs(parseArgs(['--args', 'be brief']).flags), ['be brief']);
  assert.deepEqual(harnessArgs(parseArgs(['--args', '--append-system-prompt=be brief']).flags), ['--append-system-prompt=be brief']);
});

test('an --args with no word after it is refused, and says to repeat the flag', () => {
  assert.throws(() => parseArgs(['--args']), /--args needs a value.*repeat/);
});

test('a dash word holding a space is refused, because it is several arguments glued together', () => {
  const { flags } = parseArgs(['spawn', '--name', 'probe', '--args', '-e /opt/ext.ts']);
  assert.throws(() => spawnToolInput(flags), (error: Error) => /one argument per flag/.test(error.message) && /--args -e --args PATH/.test(error.message));
});

test('a spawn with no --args passes no array, as a tool call without one does', () => {
  const { flags } = parseArgs(['spawn', '--name', 'probe']);
  assert.equal(spawnToolInput(flags)['args'], undefined);
});

test('the input names the name the command was given, and the other spawn flags as the tool takes them', () => {
  const { flags } = parseArgs(['spawn', '--kind', 'claude', '--name', 'probe', '--cwd', '/work', '--model', 'example-large', '--provider', 'example-cloud', '--machine', 'box', '--stuck-minutes', '7', '--focus', '--workspace', 'new']);
  const input = spawnToolInput(flags);
  assert.deepEqual({ ...input, args: undefined }, {
    kind: 'claude',
    name: 'probe',
    cwd: '/work',
    prompt: undefined,
    model: 'example-large',
    provider: 'example-cloud',
    machine: 'box',
    focus: true,
    stuck_minutes: 7,
    inactive_minutes: undefined,
    max_depth: undefined,
    workspace: 'new',
    workspace_label: undefined,
    args: undefined,
  });
});

test('restart passes the nudge by default, --no-nudge turns it off, and --nudge-text names its words', () => {
  assert.deepEqual(restartToolInput(parseArgs(['restart', 'worker']).positional.slice(1), parseArgs(['restart', 'worker']).flags), { target: 'worker' });
  // --no-nudge takes no value, so the word after it stays the target.
  const off = parseArgs(['restart', '--no-nudge', 'worker']);
  assert.deepEqual(restartToolInput(off.positional.slice(1), off.flags), { target: 'worker', nudge: false });
  const worded = parseArgs(['restart', 'worker', '--nudge-text', 'Run the tests again.']);
  assert.deepEqual(restartToolInput(worded.positional.slice(1), worded.flags), { target: 'worker', nudge_text: 'Run the tests again.' });
  const channels = parseArgs(['restart', 'worker', '--add-channel', 'server:a,server:b', '--remove-channel', 'server:c']);
  assert.deepEqual(restartToolInput(channels.positional.slice(1), channels.flags), { target: 'worker', add_channels: ['server:a', 'server:b'], remove_channels: ['server:c'] });
  assert.throws(() => restartToolInput([], parseArgs(['restart']).flags), /restart needs a target/);
});

test('--args, --add-arg and --remove-arg take their value after = as well as in the next word', () => {
  for (const key of ['args', 'add-arg', 'remove-arg']) {
    const { flags, positional } = parseArgs([`--${key}=--permission-mode=acceptEdits`, `--${key}`, '--verbose', 'worker']);
    assert.deepEqual(flags[key], ['--permission-mode=acceptEdits', '--verbose'], key);
    assert.deepEqual(positional, ['worker']);
    assert.equal(flags[`${key}=--permission-mode=acceptEdits`], undefined, 'nothing lands under a key that no reader asks for');
  }
  assert.deepEqual(harnessArgs(parseArgs(['--args=--dangerously-skip-permissions']).flags), ['--dangerously-skip-permissions']);
  assert.throws(() => parseArgs(['--args=']), /--args needs a value/);
});
