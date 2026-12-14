// What `cron_add` checks before it writes a job (docs/design/scheduled-spawns.md,
// "The tools", issue #630). A job's spawn arguments are `agent_spawn`'s, by the
// table below, and they pass through the same preflight `agent_spawn` runs, so
// a job and a spawn refuse one call in the same words. Only the schedule's own
// refusals are new here: a name already taken, a change of machine or kind
// under a live agent, and the end, the period and the ten-job limit that
// src/core/schedules.ts already checks.
import path from 'node:path';
import type { HerdrClient } from './herdr-client.ts';
import { LOCAL_HOST } from './machine.ts';
import type { EndpointFor } from './move-endpoint.ts';
import { checkDraft, findJob, JOB_ACTIVE_LIMIT, JOB_NAME, jobsOf, ScheduleRefused } from './schedules.ts';
import type { JobDraft, JobRecord, JobSchedule, JobSpawn } from './schedule-types.ts';
import { spawnPreflight, type SpawnHooks, type SpawnOptions } from './spawn.ts';
import type { Store } from './store/interface.ts';
import type { ParentRecord } from './types.ts';
import { CRON_SPAWN_ARGS } from './tool-names.ts';

/** The table lives in tool-names.ts, which the tool definitions load; each field is the job spawn's. */
export { CRON_SPAWN_ARGS };
// A field the job's spawn does not have fails the typecheck here.
export const CRON_FIELDS_ARE_SPAWN: (typeof CRON_SPAWN_ARGS)[number]['field'] extends keyof JobSpawn ? true : never = true;

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** The job's spawn, from a `cron_add` call's `agent_spawn` arguments. */
export function jobSpawnFrom(args: Record<string, unknown>): JobSpawn {
  const kind = text(args['kind']);
  const cwd = text(args['cwd']);
  if (!kind) throw new ScheduleRefused('cron_add needs kind, the harness each tick starts, as agent_spawn takes it.');
  if (!cwd) throw new ScheduleRefused('cron_add needs cwd, the absolute directory each agent starts in, as agent_spawn takes it.');
  if (!path.isAbsolute(cwd)) throw new ScheduleRefused(`cron_add needs cwd as an absolute path, and ${JSON.stringify(cwd)} is relative: a job runs long after the session that made it has moved.`);
  const spawn: Record<string, string> = {};
  for (const { arg, field } of CRON_SPAWN_ARGS) {
    const value = text(args[arg]);
    if (value !== undefined) spawn[field] = value;
  }
  // A job on this machine names no machine, so the record and the tick read one form.
  if (spawn['machine'] === LOCAL_HOST) delete spawn['machine'];
  return spawn as unknown as JobSpawn;
}

/** The job's schedule, from `cron` with an optional `zone`, or `every`. */
export function jobScheduleFrom(args: Record<string, unknown>): JobSchedule {
  const cron = text(args['cron']);
  const every = text(args['every']);
  if (Boolean(cron) === Boolean(every)) throw new ScheduleRefused('cron_add takes one of cron, a five-field expression such as "0 7 * * 1-5", or every, an interval such as "15m", and not both.');
  if (every) return { every };
  return { cron: cron as string, zone: text(args['zone']) ?? 'UTC' };
}

/**
 * The options a tick spawns with, from the job's spawn: the one mapping both
 * `cron_add`'s preflight and the tick use, so the preflight checks the spawn
 * the tick will make.
 */
export function jobSpawnOptions(spec: JobSpawn, name: string, extra: Pick<SpawnOptions, 'prompt' | 'maxDepth' | 'spawnerCeiling'> = {}): SpawnOptions {
  return {
    kind: spec.kind,
    name,
    cwd: spec.cwd,
    host: spec.machine ?? LOCAL_HOST,
    // The directory existed before the job did, so retirement leaves it alone: the child names a worktree it makes itself.
    ownsWorktree: false,
    ...extra,
    ...(spec.via === undefined ? {} : { via: spec.via }),
    ...(spec.model === undefined || spec.model === null ? {} : { model: spec.model }),
    ...(spec.provider === undefined ? {} : { provider: spec.provider }),
    ...(spec.keyFile === undefined ? {} : { keyFile: spec.keyFile }),
    ...(spec.workspace === undefined ? {} : { workspace: spec.workspace }),
    ...(spec.workspaceLabel === undefined ? {} : { workspaceLabel: spec.workspaceLabel }),
  };
}

export interface CronPreflightInput {
  store: Store;
  /** The owner's registry record, which the job's children hang from. */
  owner: ParentRecord;
  draft: JobDraft;
  /** A target job without respawn starts nothing, so no spawn is checked. */
  spawnless?: boolean;
  /** `replace: true`: the call replaces the owner's job of that name. */
  replace: boolean;
  now: number;
  /** The herdr of the machine the job's agents run on. */
  client: HerdrClient;
  /** That machine's probe, which says whether the directory exists there. */
  endpointFor: EndpointFor;
  /** The route lookup and the workspaces, as `agent_spawn` takes them. */
  hooks?: SpawnHooks;
  /** The caller's depth ceiling, as agent_spawn computes it, which the first tick's child would take. */
  depth?: { ceiling: number; spawnerCeiling: number };
  /** Whether the job's current agent has proof that it ended, for a replace that changes machine or kind. */
  agentEnded?: (job: JobRecord) => Promise<boolean>;
}

/** What the preflight found: the job a replace takes over, when there is one. */
export interface CronPreflight {
  existing?: JobRecord;
}

/**
 * Every refusal `cron_add` gives, before anything is written. The schedule's
 * own checks come first, so a call with a bad end or period hears of it before
 * any machine is asked, then `agent_spawn`'s preflight, then the directory.
 */
export async function cronPreflight(input: CronPreflightInput): Promise<CronPreflight> {
  const { store, draft, now } = input;
  if (!JOB_NAME.test(draft.name)) throw new ScheduleRefused(`a job name is 1 to 32 characters, lowercase letters, digits and dashes, and ${JSON.stringify(draft.name)} is not one.`);
  const existing = findJob(store, draft.name, draft.owner);
  if (existing && !input.replace) {
    throw new ScheduleRefused(`this session already has a job named ${draft.name} (${existing.id}), ${existing.state}, on ${scheduleText(existing.schedule)} until ${existing.until}. Pass replace: true to replace it, or give the new job another name.`);
  }
  if (!existing) {
    const held = jobsOf(store, draft.owner).filter((job) => job.state !== 'ended');
    if (held.length >= JOB_ACTIVE_LIMIT) throw new ScheduleRefused(`this session already holds ${JOB_ACTIVE_LIMIT} jobs that are active or paused (${held.map((job) => job.name).join(', ')}), so end one with cron_remove before adding another.`);
  }
  checkDraft(draft, now);
  if (existing && existing.target !== draft.target) throw new ScheduleRefused(`job ${draft.name} targets ${existing.target ?? 'agents it starts itself'}, and a replace cannot change that. Remove the job with cron_remove, then add it again.`);
  if (input.spawnless) return existing ? { existing } : {};
  if (existing?.current && movesAgent(existing.spawn, draft.spawn) && !(await input.agentEnded?.(existing))) {
    throw new ScheduleRefused(`job ${draft.name} still runs ${existing.current.childId} as a ${existing.spawn.kind} agent on ${existing.spawn.machine ?? LOCAL_HOST}, and this replace would move it to a ${draft.spawn.kind} agent on ${draft.spawn.machine ?? LOCAL_HOST}. Remove the job with cron_remove and stop_agent: true, then add it again. A replace that keeps the machine and the kind may change the schedule, the until, the brief, the tick text and the retire condition with the agent kept.`);
  }
  // agent_spawn's own checks, on the child the first tick would start.
  await spawnPreflight(input.client, input.owner, jobSpawnOptions(draft.spawn, `${draft.name}-1`, input.depth ? { maxDepth: input.depth.ceiling, spawnerCeiling: input.depth.spawnerCeiling } : {}), undefined, input.hooks ?? {});
  const host = draft.spawn.machine ?? LOCAL_HOST;
  const probe = await input.endpointFor(host).probe({ harnesses: [], cwd: draft.spawn.cwd });
  if (probe.cwd && !probe.cwd.exists) throw new ScheduleRefused(`the directory ${draft.spawn.cwd} does not exist on ${host === LOCAL_HOST ? 'this machine' : `machine ${host}`}, so every tick's agent would fail to start. Create it there first, or pass the cwd each agent should start in.`);
  return existing ? { existing } : {};
}

/** Whether a replace moves the job's agent to another machine or harness. */
function movesAgent(before: JobSpawn, after: JobSpawn): boolean {
  return (before.machine ?? LOCAL_HOST) !== (after.machine ?? LOCAL_HOST) || before.kind !== after.kind;
}

/** A schedule as `cron_list` and the refusals say it. */
export function scheduleText(schedule: JobSchedule): string {
  return 'every' in schedule ? `every ${schedule.every}` : `"${schedule.cron}" in ${schedule.zone}`;
}
