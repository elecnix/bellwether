// Tier 1: launch arguments a restart adds, removes or replays (issue #884).
// The parser, the refusals, and the plan a record keeps
// are pure functions of a record and a change, so each case is a table of
// arguments and the sentence or the line it yields.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addedDirs, argWords, asksLate, auditArgs, checkArgChange, decideArgs, describeLaunchArgs, launchArgsDoctorLines, planTokens, resumedPlan, spawnPlan } from '../../src/core/launch-args.ts';
import { claude } from '../../src/core/harnesses/claude.ts';
import type { ArgPlan } from '../../src/core/types.ts';

const SELF = { kind: 'self' as const, who: 'itself' };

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
  assert.deepEqual(second.extra, ['--verbose', '--permission-mode', 'default'], 'the line holds the flag once, with the newest value');
  assert.deepEqual(second.plan.added, ['--permission-mode', 'default']);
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

test('a change to a flag whose values Bellwether cannot count is refused by name, and takes nothing off', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const plan: ArgPlan = { spawn: ['--example-flag', 'word', '--verbose'] };
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker', plan }, { remove: ['--example-flag'] }, SELF, at), /^ArgRefused: --example-flag is followed by "word" on worker's launch line, and Bellwether does not know whether that word is its value/);
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker', plan }, { add: ['--example-flag'] }, SELF, at), /^ArgRefused: --example-flag is followed by "word"/);
  // With no word after it, or with its value after =, nothing is in doubt.
  for (const given of [['--example-flag', '--verbose'], ['--verbose', '--example-flag'], ['--example-flag=word', '--verbose']]) {
    assert.deepEqual(decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: given } }, { remove: ['--example-flag'] }, SELF, at).extra, ['--verbose'], given.join(' '));
  }
});

test('a resume that repeats a flag whose values Bellwether cannot count is refused by name', () => {
  const lead = 'worker was not resumed:';
  const says = /^ArgRefused: worker was not resumed: --example-flag is followed by "word" in args, and Bellwether does not know whether that word is its value/;
  assert.throws(() => resumedPlan('claude', { added: ['--example-flag'] }, ['--example-flag', 'word'], lead), says, 'a restart added the flag');
  assert.throws(() => resumedPlan('claude', { spawn: ['--example-flag', 'word'], removed: ['--example-flag'] }, ['--example-flag=other'], lead), /^ArgRefused: worker was not resumed: --example-flag is followed by "word" in the arguments its spawn gave/, 'a restart removed the flag');
  // The value after = leaves nothing in doubt, and neither does a flag no restart touched.
  assert.deepEqual(planTokens('claude', resumedPlan('claude', { added: ['--example-flag'] }, ['--example-flag=word'], lead)), ['--example-flag', '--example-flag=word']);
  assert.deepEqual(planTokens('claude', resumedPlan('claude', { spawn: ['--verbose'] }, ['--example-flag', 'word'], lead)), ['--verbose', '--example-flag', 'word']);
});

test('a resume that repeats an added flag puts every other word on the line once', () => {
  const plan = resumedPlan('claude', { added: ['--max-turns', '5'] }, ['--max-turns', '6', '--example-flag', 'word', '--', 'hello'], 'worker was not resumed:');
  assert.deepEqual(plan?.added, ['--max-turns', '5', '--max-turns', '6']);
  assert.deepEqual(planTokens('claude', plan), ['--example-flag', 'word', '--max-turns', '5', '--max-turns', '6', '--', 'hello']);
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
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { remove: ['--permission-mode=plan'] }, SELF, at), /remove_args names a flag alone/);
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
