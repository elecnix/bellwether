// Tier 1: launch arguments a restart adds, removes or replays (issue #884).
// The parser, the refusals, the widening judgment, and the plan a record keeps
// are pure functions of a record and a change, so each case is a table of
// arguments and the sentence or the line it yields.
import assert from 'node:assert/strict';
import test from 'node:test';
import { addedDirs, argWords, checkArgChange, decideArgs, describeLaunchArgs, launchArgsDoctorLines, parentAllows, planTokens, spawnPlan, wideningBetween } from '../../src/core/launch-args.ts';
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
  const first = decideArgs({ kind: 'claude', name: 'worker', plan }, { add: ['--permission-mode', 'acceptEdits'] }, SELF, at);
  assert.equal(first.needsApproval, true, 'acceptEdits is wider than plan, so a self-restart asks first');
  const granted = decideArgs({ kind: 'claude', name: 'worker', plan }, { add: ['--permission-mode', 'acceptEdits'] }, { kind: 'self', who: 'itself', approved: { card: 'c1', at } }, at);
  assert.deepEqual(granted.extra, ['--verbose', '--permission-mode', 'acceptEdits']);
  const second = decideArgs({ kind: 'claude', name: 'worker', plan: granted.plan }, { add: ['--permission-mode=default'] }, SELF, at);
  assert.deepEqual(second.extra, ['--verbose', '--permission-mode', 'default'], 'the line holds the flag once, with the newest value');
  assert.deepEqual(second.plan.added, ['--permission-mode', 'default']);
});

test('a removal names a flag and takes its value with it, in both forms', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const plan: ArgPlan = { spawn: ['--permission-mode', 'bypassPermissions', '--add-dir', '/tmp/a', '--verbose'] };
  const removed = decideArgs({ kind: 'claude', name: 'worker', plan }, { remove: ['--permission-mode', '--add-dir'] }, SELF, at);
  assert.equal(removed.needsApproval, false, 'taking off a widening flag narrows the line');
  assert.deepEqual(removed.extra, ['--verbose']);
  assert.deepEqual(removed.plan.removed, ['--permission-mode', '--add-dir']);
  const equalsForm: ArgPlan = { spawn: ['--add-dir=/tmp/a', '--verbose'] };
  const off = decideArgs({ kind: 'claude', name: 'worker', plan: equalsForm }, { remove: ['--add-dir'] }, SELF, at);
  assert.deepEqual(off.extra, ['--verbose']);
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
  assert.equal(asked.needsApproval, false);
});

test('a flag Bellwether owns is refused, naming the parameter to use instead', () => {
  const at = '2026-12-23T00:00:00.000Z';
  for (const [add, says] of [
    [['--model', 'example-model'], /use model/],
    [['--resume', 'abc'], /agent_spawn with resume/],
    [['--settings=/tmp/s.json'], /harnessArgs/],
    [['--mcp-config', '/tmp/m.json'], /harnessArgs/],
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

test('a value flag without its value, a value in a removal, and a flag in both lists are refused', () => {
  const at = '2026-12-23T00:00:00.000Z';
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--permission-mode'] }, SELF, at), /--permission-mode takes a value, and add_args names none after it/);
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { add: ['bypassPermissions'] }, SELF, at), /add_args takes flags/);
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { remove: ['--permission-mode=plan'] }, SELF, at), /remove_args names a flag alone/);
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: ['--permission-mode', 'plan'] } }, { add: ['--permission-mode', 'plan'], remove: ['--permission-mode'] }, SELF, at), /named both to add and to remove/);
  assert.throws(() => decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--permission-mode', 'yolo'] }, SELF, at), /yolo is not a value --permission-mode takes that Bellwether knows/);
  assert.throws(() => decideArgs({ kind: 'pest', name: 'worker' }, { add: ['--x'] }, SELF, at), /knows no argument of the .* launch line/);
});

test('a widening is what makes the line run wider, and narrowing never is', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const defaultLine = ['--permission-mode', 'default'];
  const wide = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: defaultLine } }, { add: ['--permission-mode', 'bypassPermissions'] }, SELF, at);
  assert.equal(wide.needsApproval, true, 'a self-restart that widens waits on the operator');
  assert.deepEqual(wide.widenings, ['--permission-mode bypassPermissions']);
  assert.deepEqual(wide.plan, { spawn: defaultLine }, 'nothing was written while the card waits');
  const narrow = decideArgs({ kind: 'claude', name: 'worker', plan: { spawn: defaultLine } }, { add: ['--permission-mode', 'plan'] }, SELF, at);
  assert.equal(narrow.needsApproval, false);
  assert.deepEqual(narrow.widenings, []);
  assert.deepEqual(wideningBetween('claude', ['--permission-mode', 'bypassPermissions'], ['--permission-mode', 'plan']), [], 'narrowing');
  assert.deepEqual(wideningBetween('claude', ['--verbose'], ['--verbose', '--dangerously-skip-permissions']), ['--dangerously-skip-permissions']);
  assert.deepEqual(wideningBetween('claude', ['--verbose'], ['--add-dir', '/repo']), ['--add-dir /repo']);
  assert.deepEqual(wideningBetween('claude', ['--permission-mode', 'plan'], ['--permission-mode', 'plan', '--verbose']), [], 'an unrelated flag is no widening');
  assert.deepEqual(wideningBetween('claude', ['--permission-mode', 'plan'], []), ['--permission-mode default again'], 'dropping plan goes back to the default mode, which asks less');
});

test('an approved card lets the widening run, and the grant is on the record', () => {
  const approved = decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--dangerously-skip-permissions'] }, { kind: 'self', who: 'itself', approved: { card: 'c1', at: '2026-12-23T01:00:00.000Z' } }, '2026-12-23T00:30:00.000Z');
  assert.equal(approved.needsApproval, false);
  assert.deepEqual(approved.extra, ['--dangerously-skip-permissions']);
  assert.deepEqual(approved.plan.changes, [{ at: '2026-12-23T00:30:00.000Z', by: 'self', who: 'itself', add: ['--dangerously-skip-permissions'], widening: true, approved: { card: 'c1', at: '2026-12-23T01:00:00.000Z' } }]);
});

test('a parent may widen its child only as far as its own line runs', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const withoutBypass = { kind: 'parent' as const, who: 'its parent', parent: { kind: 'claude', line: ['claude', '--permission-mode', 'default'] } };
  assert.throws(
    () => decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--dangerously-skip-permissions'] }, withoutBypass, at),
    /its parent's own launch line runs with --permission-mode default, and the child would run wider \(rank 5\) with --dangerously-skip-permissions/,
  );
  const withBypass = { kind: 'parent' as const, who: 'its parent', parent: { kind: 'claude', line: ['claude', '--dangerously-skip-permissions'] } };
  const allowed = decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--dangerously-skip-permissions'] }, withBypass, at);
  assert.equal(allowed.needsApproval, false);
  assert.deepEqual(allowed.extra, ['--dangerously-skip-permissions']);
  assert.equal(allowed.plan.changes?.[0]?.by, 'parent');
  // A parent of a harness that declares no widening flag asks nothing, so it limits none.
  const piParent = { kind: 'parent' as const, who: 'its parent', parent: { kind: 'pi', line: ['pi'] } };
  assert.equal(decideArgs({ kind: 'claude', name: 'worker' }, { add: ['--dangerously-skip-permissions'] }, piParent, at).needsApproval, false);
  // --add-dir needs the parent's own line to carry it.
  assert.match(parentAllows({ kind: 'claude', line: ['claude', '--permission-mode', 'acceptEdits'] }, 'claude', [], ['--add-dir', '/x']) ?? '', /does not carry --add-dir/);
});

test('agent_list and doctor name the changed arguments and a widening a restart added', () => {
  const plan: ArgPlan = {
    spawn: ['--verbose'],
    added: ['--permission-mode', 'bypassPermissions'],
    removed: ['--add-dir'],
    changes: [{ at: '2026-12-23T00:30:00.000Z', by: 'parent', who: 'its parent', add: ['--permission-mode', 'bypassPermissions'], remove: ['--add-dir'], widening: true, approved: { card: 'c9', at: '2026-12-23T01:00:00.000Z' } }],
  };
  assert.deepEqual(describeLaunchArgs([{ name: 'worker', argPlan: plan }, { name: 'plain' }]), ['worker: launch args: added --permission-mode bypassPermissions; removed --add-dir.']);
  const lines = launchArgsDoctorLines([{ id: 'p1', name: 'boss', kind: 'claude', children: [{ name: 'worker', kind: 'claude', argPlan: plan }, { name: 'gone', kind: 'claude', argPlan: plan, exitedAt: '2026-12-23T00:00:00.000Z' }] }]);
  assert.match(lines[0] ?? '', /^info {2}launch args: worker \(child of p1\) starts with added --permission-mode bypassPermissions and removed --add-dir/);
  assert.match(lines[1] ?? '', /^warn {2}launch args: worker \(child of p1\) runs with --permission-mode bypassPermissions, which the operator approved on card c9 at 2026-12-23T01:00:00.000Z, after its parent asked at/);
  assert.equal(lines.filter((line) => line.startsWith('warn')).length, 1, 'an exited child is live none');
});

test('checkArgChange refuses an empty entry and a non-list before any record is written', () => {
  assert.deepEqual(checkArgChange(['--permission-mode', 'plan'], ['--verbose']), { add: ['--permission-mode', 'plan'], remove: ['--verbose'] });
  assert.equal(checkArgChange(undefined, []), undefined);
  assert.throws(() => checkArgChange('--verbose', undefined), /add_args takes a list of arguments/);
  assert.throws(() => checkArgChange([' '], undefined), /add_args names an empty argument/);
  assert.equal(argWords({ added: ['--permission-mode', 'plan'], removed: ['--verbose'], widenings: [] }), ' The launch arguments changed: added --permission-mode plan and removed --verbose.');
});

test('a session that names a directory already on its line still gets the card, because only a card answers Claude Code Yes', () => {
  const plan = { spawn: ['--add-dir', '/srv/example'] };
  const own = decideArgs({ kind: 'claude', name: 'worker', plan }, { add: ['--add-dir', '/srv/example'] }, { kind: 'self', who: 'itself' }, '2026-12-23T00:00:00.000Z');
  assert.equal(own.needsApproval, true);
  assert.deepEqual(addedDirs(['--add-dir', '/a', '/b', '--verbose', 'x', '--add-dir=/c']), ['/a', '/b', '/c']);
});
