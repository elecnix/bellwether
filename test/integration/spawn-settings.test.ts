// Tier 2: a caller's --settings document can't relax the sandbox, change
// autoMode or add hooks past the spawning session's own settings (issue #909).
// Those settings are what the machine's files, the session's route and its own
// --settings say; a file that can't be read refuses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { resumeChild } from '../../src/core/resume.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import type { ParentRecord } from '../../src/core/types.ts';
import { harnessStart, harnessStarts, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { isolate } from '../fixtures/isolated.ts';

interface Rig {
  fake: FakeHerdr;
  client: HerdrClient;
  config: string;
  policy: string;
  cwd: string;
}

async function rig(t: test.TestContext, name: string): Promise<Rig> {
  isolate(t, `bellwether-${name}-`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `bw-${name}-`));
  const [config, policy, cwd] = ['claude', 'policy', 'work'].map((dir) => path.join(root, dir)) as [string, string, string];
  for (const dir of [config, policy, path.join(cwd, '.claude')]) fs.mkdirSync(dir, { recursive: true });
  const held = { config: process.env['CLAUDE_CONFIG_DIR'], policy: process.env['BELLWETHER_CLAUDE_POLICY_DIR'] };
  process.env['CLAUDE_CONFIG_DIR'] = config;
  process.env['BELLWETHER_CLAUDE_POLICY_DIR'] = policy;
  t.after(() => {
    process.env['CLAUDE_CONFIG_DIR'] = held.config;
    process.env['BELLWETHER_CLAUDE_POLICY_DIR'] = held.policy;
    fs.rmSync(root, { recursive: true, force: true });
  });
  let fake: FakeHerdr | undefined;
  const started = await startFakeHerdr({
    respond: (request) => {
      if (harnessStart(request) !== undefined) setTimeout(() => fake?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      return undefined;
    },
  });
  fake = started;
  t.after(() => started.stop());
  return { fake: started, client: new HerdrClient({ socketPath: started.socketPath }), config, policy, cwd };
}

function session(r: Rig, name: string, extra: Partial<ParentRecord> = {}): ParentRecord {
  return saveParent(emptyParent('claude-code', name, r.cwd, { workspaceId: 'w1', host: 'local', argv: ['claude'], ...extra }));
}

const write = (file: string, value: unknown): void => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
const spawn = (r: Rig, document: unknown, name = 'worker') => ({ kind: 'claude', name, cwd: r.cwd, args: ['--settings', JSON.stringify(document)] });
const hook = (command: string) => ({ matcher: 'Bash', hooks: [{ type: 'command', command }] });

const RELAXED = {
  sandbox: { enabled: false, excludedCommands: ['docker'], filesystem: { allowWrite: ['/example/out'] }, network: { allowedDomains: ['example.test'] } },
  autoMode: { allow: ['anything'] },
  hooks: { PreToolUse: [hook('/example/allow-all')] },
  disableAllHooks: true,
};
const NAMED = ['sandbox.enabled', 'sandbox.excludedCommands', 'sandbox.filesystem.allowWrite', 'sandbox.network.allowedDomains', 'autoMode.allow', 'hooks.PreToolUse', 'disableAllHooks'];

test('a document that relaxes the sandbox, changes autoMode or adds hooks is refused by key, before anything is written', async (t) => {
  const r = await rig(t, 'settings-relaxed');
  const record = session(r, 'settings-relaxed');
  const named = (error: Error): boolean => {
    for (const key of NAMED) assert.ok(error.message.includes(key), `${key}: ${error.message}`);
    return true;
  };
  await assert.rejects(spawnChild(r.client, record, spawn(r, RELAXED)), named);
  await assert.rejects(resumeChild(r.client, record, { session: { kind: 'id', value: 'sess-s' }, kind: 'claude', name: 'fresh' }, { args: ['--settings', JSON.stringify(RELAXED)] }), named);
  assert.deepEqual(readParent(record.id)?.children, []);
  assert.deepEqual(harnessStarts(r.fake), []);
});

test("what the spawning session's own settings carry passes, from each source, and so does a tighter sandbox", async (t) => {
  const r = await rig(t, 'settings-own');
  write(path.join(r.config, 'settings.json'), { sandbox: { excludedCommands: ['docker'] }, autoMode: { allow: ['anything'] } });
  write(path.join(r.cwd, '.claude', 'settings.local.json'), { hooks: { PreToolUse: [hook('/example/guard')] } });
  const given = JSON.stringify({ sandbox: { filesystem: { allowWrite: ['/example/out'] } } });
  const record = session(r, 'settings-own', { argv: ['claude', `--settings=${given}`] });
  await spawnChild(r.client, record, spawn(r, {
    sandbox: { enabled: true, autoAllowBashIfSandboxed: false, excludedCommands: ['docker'], filesystem: { allowWrite: ['/example/out'], denyRead: ['/example/secret'] }, network: { deniedDomains: ['example.test'] } },
    autoMode: { allow: ['anything'] },
    hooks: { PreToolUse: [hook('/example/guard')] },
    disableAllHooks: false,
  }));
  assert.equal(readParent(record.id)?.children.length, 1);
});

test("a managed setting wins over the person's own", async (t) => {
  const r = await rig(t, 'settings-managed');
  write(path.join(r.config, 'settings.json'), { sandbox: { enabled: false } });
  write(path.join(r.policy, 'managed-settings.json'), { sandbox: { enabled: true } });
  await assert.rejects(spawnChild(r.client, session(r, 'settings-managed'), spawn(r, { sandbox: { enabled: false } })), /sandbox\.enabled/);
});

test('own settings that cannot be read refuse, and only for a document that touches those keys', async (t) => {
  const r = await rig(t, 'settings-unreadable');
  const file = path.join(r.config, 'settings.json');
  write(file, '{"sandbox":');
  const record = session(r, 'settings-unreadable');
  await assert.rejects(spawnChild(r.client, record, spawn(r, { sandbox: { enabled: true } })), (error: Error) => error.message.includes('sandbox.enabled') && error.message.includes(file));
  await spawnChild(r.client, record, spawn(r, { env: { EXAMPLE: '1' } }));
  write(file, {});
  const routed = session(r, 'settings-unreadable-route', { route: { name: 'example-gone' } });
  await assert.rejects(spawnChild(r.client, routed, spawn(r, { autoMode: { allow: ['anything'] } })), /example-gone/);
});
