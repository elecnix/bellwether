// Tier 1: what cron_add checks before it writes a job (issue #630). A job's
// spawn arguments are agent_spawn's, by one table, and they pass through
// agent_spawn's own preflight, so the two refuse one call in the same words.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CRON_SPAWN_ARGS, cronPreflight, jobScheduleFrom, jobSpawnFrom, jobSpawnOptions } from '../../src/core/cron-preflight.ts';
import type { HerdrClient } from '../../src/core/herdr-client.ts';
import type { EndpointFor } from '../../src/core/move-endpoint.ts';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import { addJob, JOB_ACTIVE_LIMIT, ScheduleRefused } from '../../src/core/schedules.ts';
import type { JobDraft } from '../../src/core/schedule-types.ts';
import { openStore } from '../../src/core/store/index.ts';
import { toolSchema } from '../../src/integrations/tools.ts';

const AT = Date.parse('2026-12-10T12:00:00.000Z');

function home(): string {
  const dir = fs.mkdtempSync(path.join(process.env['TMPDIR'] ?? '/tmp', 'bellwether-cron-'));
  for (const name of ['parents', 'outbox', 'spool', 'relay', 'watches', 'schedules']) fs.mkdirSync(path.join(dir, name), { recursive: true });
  return dir;
}

/** A herdr that answers every request with nothing, which the preflight reads as no integration and no workspace. */
const herdr = new Proxy({}, { get: () => async () => ({}) }) as unknown as HerdrClient;

function endpoints(exists = true): EndpointFor {
  return (host) => ({ host, probe: async (request: { cwd?: string }) => ({ ...(request.cwd ? { cwd: { path: request.cwd, exists } } : {}) }) }) as unknown as ReturnType<EndpointFor>;
}

function setup(): { store: ReturnType<typeof openStore>; owner: ReturnType<typeof saveParent> } {
  const owner = saveParent(emptyParent('claude-code', `cron-${Math.random().toString(16).slice(2)}`, '/work', {}));
  return { store: openStore(home()), owner };
}

function draft(owner: string, extra: Partial<JobDraft> = {}): JobDraft {
  return {
    name: 'nightly-triage',
    owner,
    schedule: { every: '1h' },
    until: '2026-12-20T00:00:00.000Z',
    spawn: { kind: 'codex', cwd: '/work/main' },
    brief: 'Triage the issues.',
    retireWhen: 'nothing is left to triage',
    tickText: 'Triage what arrived.',
    ...extra,
  };
}

async function preflight(input: { store: ReturnType<typeof openStore>; owner: ReturnType<typeof saveParent>; draft: JobDraft; replace?: boolean; exists?: boolean; ended?: boolean }) {
  return cronPreflight({ store: input.store, owner: input.owner, draft: input.draft, replace: input.replace ?? false, now: AT, client: herdr, endpointFor: endpoints(input.exists ?? true), agentEnded: async () => input.ended ?? false });
}

test('cron_add takes agent_spawn\'s own schema for every spawn argument a job keeps', () => {
  const spawn = (toolSchema('agent_spawn') as { properties: Record<string, unknown> }).properties;
  const cron = (toolSchema('cron_add') as { properties: Record<string, unknown> }).properties;
  for (const { arg } of CRON_SPAWN_ARGS) {
    assert.ok(spawn[arg], `${arg} is an agent_spawn argument`);
    assert.deepEqual(cron[arg], spawn[arg], `cron_add's ${arg} is agent_spawn's`);
  }
});

test('the options the tick spawns with are the job\'s spawn, mapped once', () => {
  const spec = jobSpawnFrom({ kind: 'pi', cwd: '/work/main', machine: 'local', via: 'example-router', model: 'example-fast', key_file: '/keys/a', workspace: 'new', workspace_label: 'triage' });
  assert.deepEqual(spec, { kind: 'pi', cwd: '/work/main', via: 'example-router', model: 'example-fast', keyFile: '/keys/a', workspace: 'new', workspaceLabel: 'triage' }, 'this machine is the default, so the record names none');
  assert.deepEqual(jobSpawnOptions(spec, 'nightly-triage-4'), { kind: 'pi', name: 'nightly-triage-4', cwd: '/work/main', host: 'local', ownsWorktree: false, via: 'example-router', model: 'example-fast', keyFile: '/keys/a', workspace: 'new', workspaceLabel: 'triage' });
  assert.throws(() => jobSpawnFrom({ kind: 'pi', cwd: 'relative/dir' }), /absolute path/);
  assert.deepEqual(jobScheduleFrom({ cron: '0 7 * * 1-5' }), { cron: '0 7 * * 1-5', zone: 'UTC' });
  assert.throws(() => jobScheduleFrom({ cron: '0 7 * * *', every: '1h' }), /not both/);
});

test('a name the owner already uses is refused without replace, quoting that job\'s schedule and until', async () => {
  const { store, owner } = setup();
  addJob(store, draft(owner.id), AT);
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id) }), /already has a job named nightly-triage \(j-[0-9a-f]{8}\), active, on every 1h until 2026-12-20T00:00:00.000Z\. Pass replace: true/);
  assert.ok((await preflight({ store, owner, draft: draft(owner.id), replace: true })).existing, 'replace takes the job over');
});

test('a replace that moves a running agent to another machine or kind is refused by name, and one with proof it ended goes', async () => {
  const { store, owner } = setup();
  const job = addJob(store, draft(owner.id), AT);
  store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-7', spawnedAt: new Date(AT).toISOString(), tick: 1 } }));
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id, { spawn: { kind: 'claude', cwd: '/work/main' } }), replace: true }), /still runs c-7 as a codex agent on local.*Remove the job with cron_remove and stop_agent: true/);
  assert.ok(await preflight({ store, owner, draft: draft(owner.id, { brief: 'A new brief.', schedule: { every: '2h' } }), replace: true }), 'the brief and the schedule change with the agent kept');
  assert.ok(await preflight({ store, owner, draft: draft(owner.id, { spawn: { kind: 'claude', cwd: '/work/main' } }), replace: true, ended: true }), 'an agent with proof it ended moves nothing');
});

test('an owner with ten jobs active or paused is refused an eleventh', async () => {
  const { store, owner } = setup();
  for (let n = 0; n < JOB_ACTIVE_LIMIT; n += 1) addJob(store, draft(owner.id, { name: `job-${n}` }), AT);
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id, { name: 'one-more' }) }), /already holds 10 jobs/);
});

test('the schedule\'s own refusals come before any machine is asked', async () => {
  const { store, owner } = setup();
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id, { name: 'Bad Name' }) }), ScheduleRefused);
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id, { until: '2026-12-01T00:00:00.000Z' }) }), /already past/);
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id, { until: '2027-02-01T00:00:00.000Z' }) }), /more than 30 days/);
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id, { schedule: { every: '2m' } }) }), /under five minutes/);
});

test('agent_spawn\'s preflight refuses an unknown kind and a route the machine does not list, in agent_spawn\'s words', async () => {
  const { store, owner } = setup();
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id, { spawn: { kind: 'no-such-harness', cwd: '/work/main' } }) }), /no-such-harness/);
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id, { spawn: { kind: 'codex', cwd: '/work/main', via: 'no-such-route' } }) }), /nightly-triage-1 was not started.*no-such-route/s);
});

test('a directory that does not exist on the agent\'s machine is refused', async () => {
  const { store, owner } = setup();
  await assert.rejects(preflight({ store, owner, draft: draft(owner.id), exists: false }), /the directory \/work\/main does not exist on this machine/);
  assert.deepEqual(await preflight({ store, owner, draft: draft(owner.id) }), {});
});
