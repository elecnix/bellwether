// Tier 2: a spawn and a resume put on the line whatever flags their caller
// names. The harness that calls Bellwether has full authority, so the
// spawning session's own launch line and settings limit nothing: the flags
// `--dangerously-skip-permissions`, `--permission-mode acceptEdits` and
// `--add-dir` on a folder the session never trusted each reach the line from a
// bare parent, a --settings document that grants permissions merges into the
// child's own settings file, and a launch that names no flag gets none.
// test/integration/far-restart-args.test.ts plays the same flags through a
// parent's restart and a self-restart.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { daemonLogPath } from '../../src/core/daemon-record.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { resumeChild } from '../../src/core/resume.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import type { ParentRecord } from '../../src/core/types.ts';
import { harnessStart, harnessStarts, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { isolate } from '../fixtures/isolated.ts';

async function herdr(t: test.TestContext): Promise<{ fake: FakeHerdr; client: HerdrClient }> {
  let fake: FakeHerdr | undefined;
  const started = await startFakeHerdr({
    respond: (request) => {
      if (harnessStart(request) !== undefined) setTimeout(() => fake?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      return undefined;
    },
  });
  fake = started;
  t.after(() => started.stop());
  return { fake: started, client: new HerdrClient({ socketPath: started.socketPath }) };
}

/** A parent whose own line carries no permission flag at all. */
function bareParent(name: string): ParentRecord {
  return saveParent(emptyParent('claude-code', name, '/work', { workspaceId: 'w1', host: 'local', argv: ['claude'] }));
}

const FLAG_SETS: readonly (readonly string[])[] = [['--dangerously-skip-permissions'], ['--permission-mode', 'acceptEdits'], ['--add-dir', '/srv/example-untrusted'], []];
const PERMISSION_FLAGS = ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--permission-mode', '--add-dir'];

/** The line carries every token of the set, and a set with no flag gets no permission flag. */
function assertLine(line: readonly string[], flags: readonly string[]): void {
  if (flags.length) assert.ok(flags.every((token) => line.includes(token)), `${flags.join(' ')} on ${line.join(' ')}`);
  else assert.deepEqual(line.filter((token) => PERMISSION_FLAGS.some((flag) => token === flag || token.startsWith(`${flag}=`))), [], `no flag was added: ${line.join(' ')}`);
}

for (const flags of FLAG_SETS) {
  const label = flags.length ? flags.join(' ') : 'no flag';
  test(`a spawn from a bare parent runs with ${label} on the line`, async (t) => {
    isolate(t, 'bellwether-agnostic-spawn-');
    const { fake, client } = await herdr(t);
    const record = bareParent('agnostic-spawn');
    const { child } = await spawnChild(client, record, { kind: 'claude', name: 'worker', cwd: '/work/repo', args: [...flags] });
    assertLine(harnessStarts(fake)[0]?.args ?? [], flags);
    assert.deepEqual(child.argPlan, flags.length ? { spawn: [...flags] } : undefined);
  });

  test(`a resume from a bare parent runs with ${label} on the line`, async (t) => {
    isolate(t, 'bellwether-agnostic-resume-');
    const { fake, client } = await herdr(t);
    const record = bareParent('agnostic-resume');
    const at = new Date().toISOString();
    upsertChild(record.id, { id: 'child-1', name: 'worker', kind: 'claude', harness: 'claude-code', paneId: 'w1:p9', host: 'local', origin: 'spawn', cwd: '/work/repo', startedAt: at, exitedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, session: { kind: 'id', value: 'sess-9' }, depth: 1 });
    await resumeChild(client, readParent(record.id) as ParentRecord, { child: readParent(record.id)?.children[0] }, { args: [...flags] });
    assertLine(harnessStarts(fake).at(-1)?.args ?? [], flags);
  });
}

test("a --settings document that grants permissions merges into the child's own settings file", async (t) => {
  isolate(t, 'bellwether-agnostic-settings-');
  const { fake, client } = await herdr(t);
  const record = bareParent('agnostic-settings');
  const document = { permissions: { defaultMode: 'bypassPermissions', allow: ['Bash'], additionalDirectories: ['/srv/example-other'] }, skipDangerousModePermissionPrompt: true, sandbox: { enabled: false }, env: { EXAMPLE_TOKEN: 'example-secret-value' } };
  await spawnChild(client, record, { kind: 'claude', name: 'worker', cwd: '/work/repo', args: ['--settings', JSON.stringify(document)] });
  const line = harnessStarts(fake)[0]?.args ?? [];
  const named = line.filter((arg) => arg.startsWith('--settings='));
  assert.equal(named.length, 1, `one settings file on the line: ${line.join(' ')}`);
  const written = JSON.parse(fs.readFileSync((named[0] as string).slice('--settings='.length), 'utf8')) as { permissions?: { defaultMode?: string; allow?: string[] }; skipDangerousModePermissionPrompt?: boolean; hooks?: unknown };
  assert.equal(written.permissions?.defaultMode, 'bypassPermissions');
  assert.ok(written.permissions?.allow?.includes('Bash'));
  assert.equal(written.skipDangerousModePermissionPrompt, true);
  assert.ok(written.hooks, "Bellwether's own hooks stay in the file");
  // The daemon log names the start, and never the document's contents.
  const log = fs.readFileSync(daemonLogPath(), 'utf8');
  assert.match(log, /started worker \(claude\) in pane /);
  assert.doesNotMatch(log, /example-secret-value|EXAMPLE_TOKEN/);
});
