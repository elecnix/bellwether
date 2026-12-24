// Tier 1: launch arguments a restart adds, removes or replays (issue #884).
// The parser, the refusals, and the plan a record keeps
// are pure functions of a record and a change, so each case is a table of
// arguments and the sentence or the line it yields.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addedDirs, argWords, asksLate, auditArgs, checkArgChange, crossingPlan, decideArgs, describeLaunchArgs, launchArgsDoctorLines, planTokens, resumedPlan, spawnPlan } from '../../src/core/launch-args.ts';
import { claude } from '../../src/core/harnesses/claude.ts';
import { pi } from '../../src/core/harnesses/pi.ts';
import { routeLaunch } from '../../src/core/routes.ts';
import { childArgs } from '../../src/core/spawn.ts';
import type { ArgPlan } from '../../src/core/types.ts';

const SELF = { kind: 'self' as const, who: 'itself' };
const AT = '2026-12-23T00:00:00.000Z';

/** The words that run after a change, from the plan as the record stores it and reads it back, and never from the reply. */
function lineOf(plan: ArgPlan | undefined): string[] {
  const stored = plan && (JSON.parse(JSON.stringify(plan)) as ArgPlan);
  const line = claude.launchArgs({ extra: planTokens('claude', stored), resume: ['--resume', 'abc'], files: {} });
  return line.slice(line.indexOf('--resume') + 2);
}

/** The line that runs once a restart made this change to this plan. */
function restarted(plan: ArgPlan, change: { add?: string[]; remove?: string[] }): string[] {
  const decided = decideArgs({ kind: 'claude', name: 'worker', plan }, checkArgChange(change.add, change.remove), SELF, AT);
  assert.deepEqual(decided.extra, planTokens('claude', decided.plan), 'the launch and the record agree');
  return lineOf(decided.plan);
}

/** The line that runs once a resume passed these arguments to a child with this plan. */
function resumed(plan: ArgPlan, args: string[]): string[] {
  return lineOf(resumedPlan('claude', plan, args, 'worker was not resumed:'));
}

/** The sentence a change is refused with. */
function refusal(plan: ArgPlan, change: { add?: string[]; remove?: string[] }): string {
  try {
    restarted(plan, change);
  } catch (error) {
    assert.equal((error as Error).name, 'ArgRefused');
    return (error as Error).message;
  }
  return assert.fail('the change was not refused');
}

/** The remove_args list a refusal offers, as the caller would copy it. */
function offered(message: string): string[] {
  const said = /remove_args (\[.*?"\])/.exec(message)?.[1];
  assert.ok(said, `the refusal offers a request: ${message}`);
  return JSON.parse(said) as string[];
}

test('the arguments a spawn gave are kept and replayed after a restart', () => {
  const plan = spawnPlan('claude', ['--permission-mode', 'plan', '--verbose', '--model', 'example-model']);
  assert.deepEqual(plan, { spawn: ['--permission-mode', 'plan', '--verbose'] }, 'the model is another field of the record, so the plan holds it once');
  assert.deepEqual(planTokens('claude', plan), ['--permission-mode', 'plan', '--verbose']);
  // A restart that changes nothing else launches them again.
  const kept = decideArgs({ kind: 'claude', name: 'worker', plan }, undefined, SELF, '2026-12-23T00:00:00.000Z');
  assert.deepEqual(kept.extra, ['--permission-mode', 'plan', '--verbose']);
  assert.equal(kept.plan, plan);
  // And they reach the harness's launch line after its own flags.
  const line = claude.launchArgs({ extra: kept.extra, resume: ['--resume', 'abc'], files: {} });
  assert.deepEqual(line.slice(-5), ['--resume', 'abc', '--permission-mode', 'plan', '--verbose']);
});

test('a restart adds a flag once, replacing the value the line already carried', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const plan: ArgPlan = { spawn: ['--permission-mode', 'plan', '--verbose'] };
  const granted = decideArgs({ kind: 'claude', name: 'worker', plan }, { add: ['--permission-mode', 'acceptEdits'] }, SELF, at);
  assert.deepEqual(granted.extra, ['--verbose', '--permission-mode', 'acceptEdits']);
  const second = decideArgs({ kind: 'claude', name: 'worker', plan: granted.plan }, { add: ['--permission-mode=default'] }, SELF, at);
  assert.deepEqual(second.extra, ['--verbose', '--permission-mode=default'], 'the line holds the flag once, with the newest value');
  assert.deepEqual(second.plan.added, ['--permission-mode=default']);
});

test('a removal names a flag and takes its value with it, in both forms', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const plan: ArgPlan = { spawn: ['--permission-mode', 'bypassPermissions', '--add-dir', '/tmp/a', '--verbose'] };
  const removed = decideArgs({ kind: 'claude', name: 'worker', plan }, { remove: ['--permission-mode', '--add-dir'] }, SELF, at);
  assert.deepEqual(removed.extra, ['--verbose']);
  assert.deepEqual(removed.plan.removed, ['--permission-mode', '--add-dir']);
  const equalsForm: ArgPlan = { spawn: ['--add-dir=/tmp/a', '--verbose'] };
  const off = decideArgs({ kind: 'claude', name: 'worker', plan: equalsForm }, { remove: ['--add-dir'] }, SELF, at);
  assert.deepEqual(off.extra, ['--verbose']);
});

test('a removal takes off a flag an earlier restart added', () => {
  const at = '2026-12-23T00:00:00.000Z';
  for (const add of [['--dangerously-skip-permissions'], ['--add-dir', '/work/a'], ['--add-dir=/work/a']]) {
    const flag = (add[0] as string).split('=')[0] as string;
    const granted = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--verbose'] } }, { add: [...add, '--max-turns', '5'] }, SELF, at);
    const off = decideArgs({ kind: 'claude', name: 'worker', plan: granted.plan }, { remove: [flag] }, SELF, at);
    assert.deepEqual(off.extra, ['--verbose', '--max-turns', '5'], `${add.join(' ')} is off the line, and the other added flag stays`);
    assert.deepEqual(off.plan.added, ['--max-turns', '5'], `${add.join(' ')} is off the plan`);
  }
});

test('a removal of a flag a restart changed does not bring the value of the spawn back', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const changed = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--permission-mode', 'plan', '--verbose'] } }, { add: ['--permission-mode', 'acceptEdits'] }, SELF, at);
  const off = decideArgs({ kind: 'claude', name: 'worker', plan: changed.plan }, { remove: ['--permission-mode'] }, SELF, at);
  assert.deepEqual(off.extra, ['--verbose']);
  assert.equal(off.plan.added, undefined);
});

test('a resume does not bring back a flag that a restart added and another removed', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const granted = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--verbose'] } }, { add: ['--dangerously-skip-permissions'] }, SELF, at);
  const off = decideArgs({ kind: 'claude', name: 'worker', plan: granted.plan }, { remove: ['--dangerously-skip-permissions'] }, SELF, at);
  assert.deepEqual(planTokens('claude', resumedPlan('claude', off.plan, [], 'worker was not resumed:')), ['--verbose'], 'a resume that names no argument');
  assert.deepEqual(planTokens('claude', resumedPlan('claude', off.plan, ['--max-turns', '5'], 'worker was not resumed:')), ['--verbose', '--max-turns', '5'], 'a resume that names another flag');
});

test('a removal takes every value of a flag that takes a list, and leaves no bare argument', () => {
  const at = '2026-12-23T00:00:00.000Z';
  for (const [flag, given] of [
    ['--add-dir', ['--add-dir', '/work/a', '/work/b']],
    ['--add-dir', ['--add-dir=/work/a', '--add-dir', '/work/b', '/work/c']],
    ['--allowedTools', ['--allowedTools', 'Read', 'Bash(git log:*)', 'Edit']],
    ['--disallowed-tools', ['--disallowed-tools', 'Write', 'Edit']],
    ['--mcp-config', ['--mcp-config', '/work/one.json', '/work/two.json']],
  ] as const) {
    const off = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: [...given, '--verbose'] } }, { remove: [flag] }, SELF, at);
    assert.deepEqual(off.extra, ['--verbose'], given.join(' '));
    // The last flag on the line, and a line that ends its flags with --.
    assert.deepEqual(decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--verbose', ...given] } }, { remove: [flag] }, SELF, at).extra, ['--verbose'], given.join(' '));
    assert.deepEqual(decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: [...given, '--', 'hello'] } }, { remove: [flag] }, SELF, at).extra, ['--', 'hello'], given.join(' '));
  }
  // The --flag=value form holds its one value, so a word after it is not the flag's.
  const joined = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--add-dir=/work/a', 'hello'] } }, { remove: ['--add-dir'] }, SELF, at);
  assert.deepEqual(joined.extra, ['hello']);
  // A restart that replaces the list takes the whole of it too.
  const replaced = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--add-dir', '/work/a', '/work/b', '--verbose'] } }, { add: ['--add-dir', '/work/c'] }, SELF, at);
  assert.deepEqual(replaced.extra, ['--verbose', '--add-dir', '/work/c']);
});

test('a flag with no word in doubt after it comes off by its name alone', () => {
  for (const given of [['--example-flag', '--verbose'], ['--verbose', '--example-flag'], ['--example-flag=word', '--verbose']]) {
    assert.deepEqual(restarted({ spawn: given }, { remove: ['--example-flag'] }), ['--verbose'], given.join(' '));
  }
});

test('a resume that replaces a stored flag whose values Bellwether cannot count is refused, and says what works', () => {
  const lead = 'worker was not resumed:';
  for (const plan of [{ spawn: ['--example-flag', 'word'] }, { added: ['--example-flag', 'word'] }] as ArgPlan[]) {
    assert.throws(() => resumedPlan('claude', plan, ['--example-flag=other'], lead), /^ArgRefused: worker was not resumed: the record holds --example-flag word, .*Drop --example-flag from args.*remove_args \["--example-flag word"\]/, JSON.stringify(plan));
  }
  // What the refusal says works: the resume without the flag, then the restart that names the words.
  const plan = resumedPlan('claude', { spawn: ['--example-flag', 'word'] }, ['--verbose'], lead) as ArgPlan;
  assert.deepEqual(restarted(plan, { remove: ['--example-flag word'], add: ['--example-flag=other'] }), ['--verbose', '--example-flag=other']);
  // The words a resume names need no count: they go on the line as given.
  assert.deepEqual(resumed({ added: ['--example-flag'] }, ['--example-flag', 'word']), ['--example-flag', 'word']);
  assert.deepEqual(resumed({ spawn: ['--verbose'] }, ['--example-flag', 'word']), ['--verbose', '--example-flag', 'word']);
});

test('a flag a resume repeats runs once, with the later value', () => {
  assert.deepEqual(resumed({ added: ['--max-turns', '5'] }, ['--max-turns', '6']), ['--max-turns', '6'], 'after a restart added it');
  assert.deepEqual(resumed({ spawn: ['--max-turns', '5', '--verbose'] }, ['--max-turns=6']), ['--verbose', '--max-turns=6'], 'after the spawn gave it');
  assert.deepEqual(resumed({ spawn: ['--max-turns', '4'], added: ['--max-turns=5'] }, ['--max-turns', '6']), ['--max-turns', '6'], 'after both');
  assert.deepEqual(resumed({ added: ['--max-turns', '5'] }, ['--max-turns', '6', '--effort', 'high', '--', 'hello']), ['--max-turns', '6', '--effort', 'high', '--', 'hello'], 'and every other word stays once');
  assert.deepEqual(resumed({ spawn: ['--verbose'] }, ['--verbose']), ['--verbose'], 'a flag with no value');
});

test('a repeatable flag keeps every value a resume adds', () => {
  assert.deepEqual(resumed({ added: ['--add-dir', '/work/a'] }, ['--add-dir', '/work/b', '/work/c']), ['--add-dir', '/work/a', '--add-dir', '/work/b', '/work/c'], 'after a restart added it');
  assert.deepEqual(resumed({ spawn: ['--add-dir', '/work/a'] }, ['--add-dir', '/work/b']), ['--add-dir', '/work/a', '--add-dir', '/work/b'], 'after the spawn gave it');
  assert.deepEqual(resumed({ added: ['--plugin-dir', '/work/a'] }, ['--plugin-dir', '/work/b']), ['--plugin-dir', '/work/a', '--plugin-dir', '/work/b']);
  // Bellwether merges each settings document into the child's own file, so an earlier one still counts.
  assert.deepEqual(resumed({ added: ['--settings', '{"a":1}'] }, ['--settings={"b":2}']), ['--settings', '{"a":1}', '--settings={"b":2}']);
});

test('a removal that names the flag with its value takes exactly those words, for a flag Bellwether knows or not', () => {
  for (const flag of ['--effort', '--example-flag']) {
    for (const plan of [{ spawn: ['--verbose', flag, 'high', '--max-turns', '5'] }, { spawn: ['--verbose', '--max-turns', '5'], added: [flag, 'high'] }] as ArgPlan[]) {
      assert.deepEqual(restarted(plan, { remove: [`${flag} high`] }), ['--verbose', '--max-turns', '5'], JSON.stringify(plan));
    }
  }
  assert.deepEqual(restarted({ spawn: ['--example-flag', 'one', 'two', '--verbose'] }, { remove: ['--example-flag one two'] }), ['--verbose'], 'several values');
  assert.deepEqual(restarted({ spawn: ['--example-flag', 'a word with spaces', '--verbose'] }, { remove: ['--example-flag a word with spaces'] }), ['--verbose'], 'one word that holds spaces');
  assert.deepEqual(restarted({ spawn: ['--add-dir', '/a', '--add-dir', '/b'] }, { remove: ['--add-dir /a'] }), ['--add-dir', '/b'], 'one of two, and the other stays');
  assert.deepEqual(restarted({ spawn: ['--example-flag', 'x', '--verbose', '--example-flag', 'x'] }, { remove: ['--example-flag x'] }), ['--verbose'], 'every occurrence');
  assert.deepEqual(restarted({ spawn: ['--verbose', '--', '--example-flag', 'x'], added: ['--example-flag', 'x'] }, { remove: ['--example-flag x'] }), ['--verbose', '--', '--example-flag', 'x'], 'never a word after --');
});

test('words a restart removed stay off through later restarts and resumes, and the spawn does not bring its own value back', () => {
  const replaced = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--effort', 'low', '--verbose'] } }, { add: ['--effort', 'high'] }, SELF, AT).plan;
  const off = decideArgs({ kind: 'claude', name: 'worker', plan: replaced }, { remove: ['--effort high'] }, SELF, AT);
  assert.deepEqual(lineOf(off.plan), ['--verbose'], 'neither the added value nor the one it replaced');
  assert.deepEqual(off.plan.removed, ['--effort high'], 'the record names the words');
  assert.deepEqual(restarted(off.plan, { add: ['--max-turns', '5'] }), ['--verbose', '--max-turns', '5']);
  assert.deepEqual(resumed(off.plan, ['--max-turns', '5']), ['--verbose', '--max-turns', '5']);
  const back = resumedPlan('claude', off.plan, ['--effort', 'high'], 'worker was not resumed:');
  assert.deepEqual(lineOf(back), ['--verbose', '--effort', 'high'], 'a resume that names it brings it back');
  assert.equal(back?.removed, undefined);
  // The other values of a repeatable flag stay through a resume that adds one.
  const one = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--add-dir', '/a', '--add-dir', '/b'] } }, { remove: ['--add-dir /a'] }, SELF, AT).plan;
  assert.deepEqual(resumed(one, ['--add-dir', '/c']), ['--add-dir', '/b', '--add-dir', '/c']);
});

test('a flag named alone with a word in doubt after it is refused, and the request the refusal shows works', () => {
  for (const [spawn, words] of [
    [['--example-flag', 'high', '--verbose'], '--example-flag high'],
    [['--example-flag', 'one', 'two', '--verbose'], '--example-flag one two'],
    [['--example-flag', '', '--verbose'], '--example-flag ""'],
    [['--example-flag', 'it costs $5 "now"', '--verbose'], '--example-flag it costs $5 "now"'],
    [['--debug', 'hooks', '--verbose'], '--debug hooks'],
    [['--example-flag', '-1', '--verbose'], '--example-flag -1'],
  ] as const) {
    const plan: ArgPlan = { spawn: [...spawn] };
    const message = refusal(plan, { remove: [spawn[0]] });
    assert.ok(message.includes(`worker's launch line has ${words}`), `it quotes the words on the line: ${message}`);
    assert.deepEqual(offered(message), [words]);
    assert.deepEqual(restarted(plan, { remove: offered(message) }), ['--verbose'], 'following the refusal takes every word off');
    assert.deepEqual(lineOf(plan), [...spawn], 'the refusal took nothing off');
  }
  assert.match(refusal({ spawn: ['--example-flag', 'high'] }, { remove: ['--example-flag'] }), /--remove-arg="--example-flag high"/);
  assert.match(refusal({ spawn: ['--example-flag', "$5 isn't"] }, { remove: ['--example-flag'] }), /--remove-arg='--example-flag \$5 isn'\\''t'/, 'a shell reads the words as they are');
});

test('a removal that would leave one of the values behind is refused, and the request it shows works', () => {
  for (const [spawn, asked, words] of [
    [['--example-flag', 'one', 'two', '--verbose'], '--example-flag one', '--example-flag one two'],
    [['--add-dir', '/a', '/b', '--verbose'], '--add-dir /a', '--add-dir /a /b'],
    [['--effort', 'high', '--verbose'], '--effort low', '--effort high'],
    [['--example-flag', 'one', '--verbose'], '--example-flag one --verbose two', '--example-flag one'],
    [['--example-flag=high', '--verbose'], '--example-flag low', '--example-flag=high'],
  ] as const) {
    const plan: ArgPlan = { spawn: [...spawn] };
    const message = refusal(plan, { remove: [asked] });
    assert.deepEqual(offered(message), [words], message);
    assert.deepEqual(restarted(plan, { remove: offered(message) }), ['--verbose']);
  }
  assert.match(refusal({ spawn: ['--verbose'] }, { remove: ['--effort high'] }), /--effort high is not on worker's launch line, so a restart has nothing to remove/);
});

test('a removal that reaches into the next argument never leaves that argument its value', () => {
  const plan: ArgPlan = { spawn: ['--example-flag', 'one', '--other-flag', 'two'] };
  assert.deepEqual(offered(refusal(plan, { remove: ['--example-flag one --other-flag'] })), ['--example-flag one']);
  assert.deepEqual(restarted(plan, { remove: ['--example-flag one --other-flag two'] }), []);
});

test('a removal that stops at the next known flag is refused, because the value of that flag would run as a prompt', () => {
  const plan: ArgPlan = { spawn: ['--effort', 'low', '--system-prompt', 'high'] };
  const message = refusal(plan, { remove: ['--effort low --system-prompt'] });
  assert.ok(message.includes("worker's launch line has --effort low"), message);
  assert.deepEqual(offered(message), ['--effort low']);
  assert.deepEqual(lineOf(plan), ['--effort', 'low', '--system-prompt', 'high'], 'the refusal took nothing off');
  assert.deepEqual(restarted(plan, { remove: offered(message) }), ['--system-prompt', 'high'], 'the request it shows works');
});

test('a removal that names two whole arguments takes both off', () => {
  assert.deepEqual(restarted({ spawn: ['--effort', 'low', '--system-prompt', 'high'] }, { remove: ['--effort low --system-prompt high'] }), []);
});

test('a value named apart from its flag is refused with the one entry that works', () => {
  const plan: ArgPlan = { spawn: ['--example-flag', 'high', '--verbose'] };
  const message = refusal(plan, { remove: ['--example-flag', 'high'] });
  assert.deepEqual(offered(message), ['--example-flag high']);
  assert.deepEqual(restarted(plan, { remove: offered(message) }), ['--verbose']);
});

test('a restart replaces a value it cannot count once the caller names the words to take off', () => {
  const plan: ArgPlan = { spawn: ['--example-flag', 'high', '--verbose'] };
  const message = refusal(plan, { add: ['--example-flag=low'] });
  assert.deepEqual(offered(message), ['--example-flag high']);
  assert.deepEqual(restarted(plan, { add: ['--example-flag=low'], remove: offered(message) }), ['--verbose', '--example-flag=low']);
  assert.match(refusal(plan, { add: ['--example-flag', 'low'] }), /pass it as one entry, --example-flag=low/, 'a value of a flag Bellwether does not know');
  assert.match(refusal(plan, { add: ['--example-flag low'] }), /pass it as one entry, --example-flag=low/);
});

test('a flag=value argument is stored as one word and comes off as one, however the caller names it', () => {
  for (const flag of ['--effort', '--example-flag']) {
    const added = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--verbose'] } }, { add: [`${flag}=high`] }, SELF, AT).plan;
    assert.deepEqual(added.added, [`${flag}=high`]);
    assert.deepEqual(lineOf(added), ['--verbose', `${flag}=high`]);
    for (const named of [`${flag}=high`, `${flag} high`, flag]) assert.deepEqual(restarted(added, { remove: [named] }), ['--verbose'], named);
    // A record from before 0.1.48 holds the same argument as two words.
    assert.deepEqual(restarted({ added: [flag, 'high'] }, { remove: [`${flag}=high`] }), [], 'two words, named as one');
  }
});

test('a restart removes and replaces --effort by its name, and the value goes with it', () => {
  const plan: ArgPlan = { spawn: ['--effort', 'high', '--verbose'] };
  assert.deepEqual(restarted(plan, { remove: ['--effort'] }), ['--verbose']);
  assert.deepEqual(restarted(plan, { add: ['--effort', 'low'] }), ['--verbose', '--effort', 'low']);
});

test('the Claude Code entry declares every flag that `claude --help` 2.1.357 prints with a required value', () => {
  const help = fs.readFileSync(new URL('../fixtures/claude-help-2.1.357.txt', import.meta.url), 'utf8');
  const printed = [...help.matchAll(/^ {2}(-[^\s,]+(?:, -[^\s,]+)*) (<[^>]+>|\[[^\]]+\])/gm)].map((match) => ({ flags: (match[1] as string).split(', '), value: match[2] as string }));
  const required = printed.filter((one) => one.value.startsWith('<'));
  assert.ok(required.length > 30, `the help parses: ${required.length} flags`);
  const spec = claude.arguments;
  assert.deepEqual(required.flatMap((one) => one.flags).filter((flag) => !spec?.values.includes(flag)), [], 'flags the entry lacks');
  assert.deepEqual(required.filter((one) => one.value.endsWith('...>')).flatMap((one) => one.flags).filter((flag) => !spec?.lists?.includes(flag)), [], 'lists the entry lacks');
  // The word after a flag with an optional value may be a prompt, so the entry leaves it out and the caller names it.
  const optional = printed.filter((one) => one.value.startsWith('[')).flatMap((one) => one.flags);
  assert.ok(optional.includes('--debug') && optional.includes('--worktree'));
  assert.deepEqual(optional.filter((flag) => spec?.values.includes(flag) && !spec.owned[flag]), []);
});

test('the reply to removing --permission-mode says Claude Code can restore the mode, and names the one to set', () => {
  const plan: ArgPlan = { spawn: ['--permission-mode', 'acceptEdits', '--verbose'] };
  for (const named of ['--permission-mode', '--permission-mode acceptEdits']) {
    const decided = decideArgs({ kind: 'claude', name: 'worker', plan }, { remove: [named] }, SELF, AT);
    assert.deepEqual(lineOf(decided.plan), ['--verbose']);
    assert.match(argWords(decided), /removed --permission-mode.*Claude Code can restore accept-edits mode from its own session record.*--permission-mode=default/);
  }
  assert.doesNotMatch(argWords(decideArgs({ kind: 'claude', name: 'worker', plan }, { remove: ['--verbose'] }, SELF, AT)), /session record/);
  assert.doesNotMatch(argWords(decideArgs({ kind: 'claude', name: 'worker', plan }, { add: ['--permission-mode=default'] }, SELF, AT)), /session record/, 'a restart that sets the mode leaves nothing to say');
});

test('a flag that a restart or a resume adds goes ahead of the -- that ends the flags', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const plan: ArgPlan = { spawn: ['--verbose', '--', 'hello'] };
  assert.deepEqual(decideArgs({ kind: 'claude', name: 'worker', plan }, { add: ['--max-turns', '5'] }, SELF, at).extra, ['--verbose', '--max-turns', '5', '--', 'hello']);
  assert.deepEqual(planTokens('claude', resumedPlan('claude', plan, ['--max-turns', '5'], 'worker was not resumed:')), ['--verbose', '--max-turns', '5', '--', 'hello']);
});

test('a removal of a flag the line does not carry is refused with a sentence', () => {
  const plan: ArgPlan = { spawn: ['--verbose'] };
  assert.throws(
    () => decideArgs({ kind: 'claude', name: 'worker', plan }, { remove: ['--permission-mode'] }, SELF, '2026-12-23T00:00:00.000Z'),
    /--permission-mode is not on worker's launch line, so a restart has nothing to remove/,
  );
  // A flag the adapter reported on the session's own line is on the line.
  const asked = decideArgs({ kind: 'claude', name: 'worker', plan, argv: ['claude', '--dangerously-skip-permissions'] }, { remove: ['--dangerously-skip-permissions'] }, SELF, '2026-12-23T00:00:00.000Z');
  assert.deepEqual(asked.plan.removed, ['--dangerously-skip-permissions']);
});

test('a flag Bellwether owns is refused, naming the parameter to use instead', () => {
  const at = '2026-12-23T00:00:00.000Z';
  for (const [add, says] of [
    [['--model', 'example-model'], /use model/],
    [['--resume', 'abc'], /agent_spawn with resume/],
    [['--channels=server:x'], /add_channels and remove_channels/],
    [['--dangerously-load-development-channels=server:x'], /add_channels and remove_channels/],
  ] as const) {
    assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { add: [...add] }, SELF, at), says, `${add.join(' ')} is refused`);
  }
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { remove: ['--model'] }, SELF, at), /use model/);
  // pi's flags are refused by its own entry.
  assert.throws(() => decideArgs({ kind: 'pi', name: 'worker' }, { add: ['--provider', 'example-provider'] }, SELF, at), /use provider/);
  assert.throws(() => decideArgs({ kind: 'pi', name: 'worker' }, { remove: ['-e'] }, { kind: 'self', who: 'itself' }, at), /add_channels and remove_channels/);
});

test("a --settings goes on the plan as inline JSON, and a --mcp-config passes beside Bellwether's own", (t) => {
  const at = '2026-12-23T00:00:00.000Z';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-args-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ theme: 'example' }));
  const servers = path.join(dir, 'mcp.json');
  fs.writeFileSync(servers, JSON.stringify({ mcpServers: { example: { command: 'true' } } }));
  const read = decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--settings', file, '--mcp-config', servers] }, SELF, at);
  assert.deepEqual(read.extra, ['--settings', '{"theme":"example"}', '--mcp-config', servers], 'the document is read where the caller named it');
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { add: [`--settings=${path.join(dir, 'missing.json')}`] }, SELF, at), /cannot be read.*Pass a readable JSON object, or drop it from add_args\./);
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--settings', '{"theme":'] }, SELF, at), /^ArgRefused: add_args's --settings is inline JSON that is not JSON/);
  // A server in the config that would take the place of Bellwether's own is refused by name.
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--mcp-config', JSON.stringify({ mcpServers: { bellwether: { command: 'bellwether' } } })] }, SELF, at), /--mcp-config declares the server "bellwether", which would replace Bellwether's own.*names of their own/);
});

test('a value flag without its value, a value in a removal, and a flag in both lists are refused', () => {
  const at = '2026-12-23T00:00:00.000Z';
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--permission-mode'] }, SELF, at), /--permission-mode takes a value, and add_args names none after it/);
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { add: ['bypassPermissions'] }, SELF, at), /add_args takes flags/);
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { remove: ['--model example-model'] }, SELF, at), /use model/);
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--permission-mode', 'plan'] } }, { add: ['--permission-mode', 'plan'], remove: ['--permission-mode'] }, SELF, at), /named both to add and to remove/);
  // Bellwether doesn't judge a value: the harness reads it, and says so when it takes none such.
  assert.deepEqual(decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--permission-mode', 'example-mode'] }, SELF, at).extra, ['--permission-mode', 'example-mode']);
  assert.throws(() => decideArgs({ kind: 'pest', name: 'worker' }, { add: ['--x'] }, SELF, at), /knows no argument of the .* launch line/);
});

test('agent_list and doctor name the changed arguments, and judge none of them', () => {
  const plan: ArgPlan = {
    spawn: ['--verbose'],
    added: ['--permission-mode', 'bypassPermissions'],
    removed: ['--add-dir'],
    changes: [{ at: '2026-12-23T00:30:00.000Z', by: 'parent', who: 'its parent', add: ['--permission-mode', 'bypassPermissions'], remove: ['--add-dir'] }],
  };
  assert.deepEqual(describeLaunchArgs([{ name: 'worker', argPlan: plan }, { name: 'plain' }]), ['worker: launch args: added --permission-mode bypassPermissions; removed --add-dir.']);
  const lines = launchArgsDoctorLines([{ id: 'p1', name: 'boss', children: [{ name: 'worker', argPlan: plan }] }]);
  assert.match(lines[0] ?? '', /^info {2}launch args: worker \(child of p1\) starts with added --permission-mode bypassPermissions and removed --add-dir/);
  assert.equal(lines.filter((line) => !line.startsWith('info')).length, 0, 'no line warns about what the flags allow');
});

test('checkArgChange refuses an empty entry and a non-list before any record is written', () => {
  assert.deepEqual(checkArgChange(['--permission-mode', 'plan'], ['--verbose']), { add: ['--permission-mode', 'plan'], remove: ['--verbose'] });
  assert.equal(checkArgChange(undefined, []), undefined);
  assert.throws(() => checkArgChange('--verbose', undefined), /add_args takes a list of arguments/);
  assert.throws(() => checkArgChange([' '], undefined), /add_args names an empty argument/);
  assert.equal(argWords({ added: ['--permission-mode', 'plan'], removed: ['--verbose'] }), ' The launch arguments changed: added --permission-mode plan and removed --verbose.');
});

test('a restart that widens runs at once for any caller, with no card and no ceiling, and the record says who asked and what changed', () => {
  const at = '2026-12-23T21:00:00.000Z';
  for (const who of [{ kind: 'self', who: 'itself' }, { kind: 'parent', who: 'its parent' }, { kind: 'other', who: 'another session' }] as const) {
    for (const add of [['--dangerously-skip-permissions'], ['--permission-mode', 'acceptEdits'], ['--add-dir', '/untrusted']]) {
      const decided = decideArgs({ kind: 'claude', name: 'worker', argv: ['claude', '--permission-mode', 'default'] }, { add }, who, at);
      assert.deepEqual(decided.extra, add, `${who.kind} adds ${add.join(' ')}`);
      assert.deepEqual(decided.plan.changes, [{ at, by: who.kind, who: who.who, add }], 'the record keeps who asked and what was added, and no permission state');
      assert.equal('needsApproval' in decided, false, 'nothing waits on the operator');
    }
  }
});

test('the directories --add-dir names are read in every form', () => {
  assert.deepEqual(addedDirs(['--add-dir', '/a', '/b', '--verbose', 'x', '--add-dir=/c']), ['/a', '/b', '/c']);
  for (const line of [['--add-dir', '/a'], ['--dangerously-skip-permissions'], ['--permission-mode', 'bypassPermissions'], ['--permission-mode=bypassPermissions']]) assert.equal(asksLate(line), true, line.join(' '));
  for (const line of [[], ['--permission-mode', 'acceptEdits'], ['--verbose']]) assert.equal(asksLate(line), false, line.join(' '));
});

test('the audit words keep a caller-supplied document out of the log, as its byte length and hash', () => {
  const document = JSON.stringify({ env: { EXAMPLE_TOKEN: 'example-secret-value' } });
  for (const args of [['--settings', document], [`--settings=${document}`], ['--mcp-config', document, '--verbose']]) {
    const words = auditArgs(args);
    assert.doesNotMatch(words, /example-secret-value|EXAMPLE_TOKEN/, words);
    assert.match(words, new RegExp(`--(settings|mcp-config) <inline document, ${Buffer.byteLength(document)} bytes, sha256 [0-9a-f]{12}>`), words);
  }
  // A path is not a document, and passes as it is.
  assert.equal(auditArgs(['--settings=/srv/example/settings.json', '--permission-mode', 'acceptEdits']), '--settings=/srv/example/settings.json --permission-mode acceptEdits');
  assert.equal(auditArgs([]), 'none');
});

/** The words after Bellwether's own on the line of a pi child that restarts with this plan, as the record stores it. */
function piLine(plan: ArgPlan | undefined): string[] {
  const stored = plan && (JSON.parse(JSON.stringify(plan)) as ArgPlan);
  const line = childArgs('pi', { args: planTokens('pi', stored) }, {}, { resume: ['--session', '/sessions/one.jsonl'] });
  return line.slice(line.indexOf('--session') + 2);
}

function piRestart(plan: ArgPlan, change: { add?: string[]; remove?: string[] }): ArgPlan {
  return decideArgs({ kind: 'pi', name: 'worker', plan }, checkArgChange(change.add, change.remove), SELF, AT).plan;
}

test('a restart of a pi child puts a flag=value argument on the line as two words', () => {
  const plan = piRestart({ spawn: ['--verbose'] }, { add: ['--thinking=low'] });
  assert.deepEqual(plan.added, ['--thinking', 'low'], 'the record holds two words');
  assert.deepEqual(piLine(plan), ['--verbose', '--thinking', 'low']);
  assert.deepEqual(piLine(piRestart({}, { add: ['--append-system-prompt=a=b c'] })), ['--append-system-prompt', 'a=b c'], 'only the first equals sign parts them');
  // The change replaces and removes the argument, whichever form each side has.
  assert.deepEqual(piLine(piRestart(plan, { add: ['--thinking=high'] })), ['--verbose', '--thinking', 'high']);
  for (const named of ['--thinking=low', '--thinking low', '--thinking']) assert.deepEqual(piLine(piRestart(plan, { remove: [named] })), ['--verbose'], named);
});

test('a pi child whose record holds flag=value as one word comes back with two words', () => {
  for (const plan of [{ added: ['--thinking=low'] }, { spawn: ['--thinking=low'] }] as ArgPlan[]) {
    assert.deepEqual(piLine(plan), ['--thinking', 'low'], 'a restart that changes nothing');
    assert.deepEqual(decideArgs({ kind: 'pi', name: 'worker', plan }, undefined, SELF, AT).plan, 'added' in plan ? { added: ['--thinking', 'low'] } : { spawn: ['--thinking', 'low'] }, 'the plan that crosses to another machine');
    assert.deepEqual(piLine(piRestart(plan, { add: ['--verbose'] })), ['--thinking', 'low', '--verbose']);
    assert.deepEqual(piLine(piRestart(plan, { remove: ['--thinking'] })), []);
    assert.deepEqual(piLine(resumedPlan('pi', plan, ['--thinking=high'], 'worker was not resumed:')), ['--thinking', 'high']);
  }
});

test('a spawn and a resume of a pi child put flag=value on the line as two words', () => {
  assert.deepEqual(childArgs('pi', { args: ['--thinking=low', '--', '--mode=text'] }).slice(-4), ['--thinking', 'low', '--', '--mode=text'], 'nothing after -- is a flag');
  assert.deepEqual(spawnPlan('pi', ['--thinking=low']), { spawn: ['--thinking', 'low'] });
  // Claude Code reads both forms, and keeps the one it was given.
  assert.deepEqual(childArgs('claude', { args: ['--effort=low'] }).slice(-1), ['--effort=low']);
});

test('a pi flag that Bellwether does not know stays one word, so its value never runs as a prompt', () => {
  // pi hands --name=value to its extensions, and --verbose takes no value, so `true` alone would be a prompt.
  for (const token of ['--example-flag=low', '--example-flag=-5', '--example-flag=', '--verbose=true']) assert.deepEqual(piLine(piRestart({}, { add: [token] })), [token]);
  const added = piRestart({}, { add: ['--example-flag=low'] });
  assert.deepEqual(piLine(piRestart(added, { add: ['--example-flag=high'] })), ['--example-flag=high']);
  assert.deepEqual(piLine(piRestart(added, { remove: ['--example-flag'] })), []);
  assert.deepEqual(piLine(resumedPlan('pi', added, ['--example-flag=high'], 'worker was not resumed:')), ['--example-flag=high']);
  // A stored plan whose restart took the flag off or replaced it.
  assert.deepEqual(piLine({ spawn: ['--example-flag=low'], removed: ['--example-flag'] }), []);
  assert.deepEqual(piLine({ spawn: ['--example-flag=low'], added: ['--example-flag=high'] }), ['--example-flag=high']);
  // A flag of pi's own takes the next word whatever it starts with.
  assert.deepEqual(piLine(piRestart({}, { add: ['--append-system-prompt=- be brief'] })), ['--append-system-prompt', '- be brief']);
});

test('the refusal of a flag and value joined by a space recommends the entries that harness reads, and they work', () => {
  const said = (kind: string, add: string[]): string => {
    try {
      decideArgs({ kind, name: 'worker' }, { add }, SELF, AT);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('the change was taken');
  };
  const message = said('pi', ['--thinking low']);
  assert.match(message, /To add it, pass --thinking and low as two entries\.$/);
  assert.doesNotMatch(message, /--thinking=low/);
  assert.deepEqual(piLine(piRestart({}, { add: ['--thinking', 'low'] })), ['--thinking', 'low']);
  assert.doesNotMatch(said('pi', ['--thinking']), /--thinking=/, 'nor for a value that is missing');
  assert.match(said('claude', ['--effort low']), /pass it as one entry, --effort=low/);
  // Bellwether cannot tell whether a flag it does not know takes a value, so it goes in as one entry, which pi hands to its extensions.
  assert.match(said('pi', ['--example-flag low']), /pass it as one entry, --example-flag=low/);
});

test('the pi entry declares every flag that `pi --help` 1.7.0 prints with a required value', () => {
  const help = fs.readFileSync(new URL('../fixtures/pi-help-1.7.0.txt', import.meta.url), 'utf8');
  const required = [...help.matchAll(/^ {2}(-[^\s,]+(?:, -[^\s,]+)*) <[^>]+>/gm)].flatMap((match) => (match[1] as string).split(', '));
  assert.ok(required.length > 20, `the help parses: ${required.length} flags`);
  assert.deepEqual(required.filter((flag) => !pi.arguments?.values.includes(flag)), []);
});

test('what a restart decided crosses to an older daemon as a line it launches word for word', () => {
  // A daemon from before 0.1.48 launches `spawn` as it is when a plan names nothing added or removed. It
  // knows neither --name nor --exclude-tools as a flag with a value, and it drops an added word that repeats.
  for (const [spawn, change] of [
    [['--name', 'work', '--verbose'], { remove: ['--name'] }],
    [['--name', 'work', '--verbose'], { add: ['--name', 'play'] }],
    [['--exclude-tools=bash'], { add: ['--verbose'], remove: ['--exclude-tools'] }],
    [['--verbose'], { add: ['--name=high', '--thinking=high'] }],
    [['--verbose'], { add: ['--append-system-prompt= be brief'] }],
  ] as [string[], { add?: string[]; remove?: string[] }][]) {
    const plan = piRestart({ spawn }, change);
    const crossed = crossingPlan('pi', plan);
    assert.deepEqual(crossed, { spawn: piLine(plan), changes: plan.changes }, JSON.stringify(change));
  }
  const plain: ArgPlan = { spawn: ['--verbose'] };
  assert.equal(crossingPlan('pi', plain), plain, 'a plan no restart changed crosses as the record holds it');
});

test("a route's own arguments for pi go on the line as two words", () => {
  const { argv } = routeLaunch({ launcher: ['example-router'], harnessArgs: { pi: ['--thinking=low'] } } as unknown as Parameters<typeof routeLaunch>[0], { name: 'example' }, 'pi', ['--approve']);
  assert.deepEqual(argv, ['example-router', 'pi', '--thinking', 'low', '--approve']);
});

test('an added value that looks like a flag takes no flag of that name off the line', () => {
  const plan: ArgPlan = { spawn: ['--verbose'] };
  assert.deepEqual(piLine(piRestart(plan, { add: ['--append-system-prompt=--verbose'] })), ['--verbose', '--append-system-prompt', '--verbose'], 'a restart');
  assert.deepEqual(piLine(resumedPlan('pi', plan, ['--append-system-prompt=--verbose'], 'worker was not resumed:')), ['--verbose', '--append-system-prompt', '--verbose'], 'a resume');
  assert.deepEqual(restarted({ spawn: ['--verbose'] }, { add: ['--append-system-prompt', '--verbose'] }), ['--verbose', '--append-system-prompt', '--verbose'], 'a harness that reads both forms');
});
