// The scheduled-job tools a session calls (docs/scheduled-spawns.md, issue
// #630): cron_add, cron_list and cron_remove. The daemon runs them, because
// only it holds the job store, the registry and the clock. Every write goes
// through src/core/schedules.ts, and every refusal comes before one.
import { LOCAL_HOST } from '../core/machine.ts';
import { cronPreflight, jobScheduleFrom, jobSpawnFrom, scheduleText } from '../core/cron-preflight.ts';
import { childCeiling } from '../core/depth.ts';
import type { HerdrClient } from '../core/herdr-client.ts';
import { moveEndpoints, type EndpointFor } from '../core/move-endpoint.ts';
import { readParent } from '../core/registry.ts';
import { currentChild, lastMessage, lastMessageId, operatorNotice, readLiveness, type TickDeps } from '../core/schedule-tick.ts';
import { holderOf } from '../core/holder.ts';
import { underJobLock } from '../core/schedule-lock.ts';
import { addJob, allJobs, endJob, findJob, jobById, jobsOf, replaceJob, resumeJob, ScheduleRefused, SPAWN_PAUSE_LIMIT } from '../core/schedules.ts';
import type { JobDraft, JobRecord } from '../core/schedule-types.ts';
import type { SpawnHooks } from '../core/spawn.ts';
import type { CallerIdentity, ParentRecord } from '../core/types.ts';

/** What the daemon lends the cron tools: the tick's own view of the machine, and the clock to wake. */
export interface ScheduleHooks {
  /** The registry, the sessions connected here, herdr, and the send and notice paths, as a tick reads them. */
  deps: () => TickDeps;
  /** Wake the clock, so a job added or replaced is timed from its new due time. */
  wake: () => void;
}

/** What the tool layer passes in, so this module never imports it back. */
export interface CronCall {
  parentId: string;
  caller: CallerIdentity;
  schedules: ScheduleHooks;
  clientFor: (host: string) => Promise<HerdrClient>;
  endpointFor?: EndpointFor;
  spawnHooks: SpawnHooks;
  /** Stop and retire a child of this session, as agent_stop does. */
  stop: (childId: string) => Promise<string>;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

function ownerOf(parentId: string): ParentRecord {
  const owner = readParent(parentId);
  if (!owner) throw new Error(`No Bellwether registry for ${parentId}, so this session has no record its jobs' agents could report to.`);
  return owner;
}

/** `cron_add`: refuse before any write, then add the job, or replace the one of that name. */
export async function cronAdd(call: CronCall, args: Record<string, unknown>): Promise<string> {
  const deps = call.schedules.deps();
  const now = deps.now();
  const owner = ownerOf(call.parentId);
  const name = text(args['name']) ?? '';
  const until = text(args['until']);
  if (!until) throw new ScheduleRefused('cron_add needs until, when the job ends, as an ISO time at most 30 days ahead: a job with no end is refused.');
  const draft: JobDraft = {
    name,
    owner: owner.id,
    schedule: jobScheduleFrom(args),
    until,
    spawn: jobSpawnFrom(args),
    brief: required(args, 'brief', 'the task each new agent starts with'),
    retireWhen: required(args, 'retire_when', 'the condition under which the agent retires itself'),
    tickText: required(args, 'tick_text', 'what each tick message asks of a running agent'),
  };
  const host = draft.spawn.machine ?? LOCAL_HOST;
  // The machine resolves first, as agent_spawn's does, so a name it does not know leaves nothing behind.
  const client = await call.clientFor(host);
  const depth = childCeiling(owner, undefined, call.caller);
  const { existing } = await cronPreflight({
    store: deps.store,
    owner,
    draft,
    replace: args['replace'] === true,
    now,
    client,
    endpointFor: call.endpointFor ?? moveEndpoints(),
    hooks: call.spawnHooks,
    depth,
    agentEnded: async (job) => (await readLiveness(deps, owner, job)).act === 'spawn',
  });
  // A replace waits for a tick, an end or a stop that holds the job, so it never reactivates a job half way through its stop (issue #631).
  const job = existing ? await underJobLock(existing, 'replaced', async () => replaceJob(deps.store, existing.id, draft, now)) : addJob(deps.store, draft, now);
  call.schedules.wake();
  const where = host === LOCAL_HOST ? 'this machine' : `machine ${host}`;
  const lines = [
    `${existing ? 'Replaced' : 'Scheduled'} job ${job.name} (${job.id}): ${scheduleText(job.schedule)}, until ${job.until}. Its next tick is due at ${job.nextDueAt}.`,
    `Each tick messages the running agent, or starts a ${job.spawn.kind} agent named ${job.name}-<tick> on ${where} once the last has ended. The agents are this session's children, so their reports reach you.`,
  ];
  if (existing?.current) lines.push(`The job keeps its agent ${existing.current.childId}, which the next tick messages while it runs.`);
  if (existing && existing.state !== 'active') lines.push(`The job was ${existing.state}, and is active again.`);
  return lines.join('\n');
}

function required(args: Record<string, unknown>, key: string, what: string): string {
  const value = text(args[key]);
  if (!value) throw new ScheduleRefused(`cron_add needs ${key}, ${what}.`);
  return value;
}

/** `cron_list`: the caller's jobs, read from the store and the registry, without a look at herdr. */
export async function cronList(call: CronCall): Promise<string> {
  const deps = call.schedules.deps();
  const owner = ownerOf(call.parentId);
  const jobs = jobsOf(deps.store, owner.id);
  if (!jobs.length) return 'This session has no scheduled job. cron_add schedules one.';
  const blocks: string[] = [];
  for (const job of jobs) blocks.push(await jobLines(deps, owner, job, deps.now()));
  return blocks.join('\n\n');
}

/** One job as cron_list shows it. */
export async function jobLines(deps: TickDeps, owner: ParentRecord, job: JobRecord, now: number): Promise<string> {
  const lines = [`${job.name} (${job.id}): ${job.state}, ${scheduleText(job.schedule)}, until ${job.until}${job.state === 'ended' ? `, ended ${job.endedAt ?? ''} by ${job.endedBy ?? 'its end'}` : `, next due ${job.nextDueAt}`}.`];
  const child = currentChild(owner, job);
  if (job.current) {
    const verdict = await readLiveness(deps, owner, job, false);
    const ran = Math.max(0, Math.round((now - Date.parse(job.current.spawnedAt)) / 60_000));
    const report = child?.lastReport ? `, last report ${child.lastReport.at}` : ', no report yet';
    lines.push(`  agent: ${child?.name ?? job.current.childId} (${job.current.childId}), started at tick ${job.current.tick}, ${ran} min ago${report}; ${verdict.evidence}.`);
  } else lines.push('  agent: none yet; the next tick starts one.');
  const last = job.history.at(-1);
  if (last) lines.push(`  last tick: ${last.tick} at ${last.at}, ${last.action}${last.evidence ? `: ${last.evidence}` : ''}.`);
  lines.push(`  coalesced ${job.coalesced}, spawns in a row without a report ${job.spawnsWithoutReport} of ${SPAWN_PAUSE_LIMIT}.`);
  if (job.state === 'paused') lines.push(`  ${pausedReason(owner, job)}`);
  return lines.join('\n');
}

/** Why a job paused, in one sentence, with its last three agents by name. */
export function pausedReason(owner: ParentRecord, job: JobRecord): string {
  const started = job.history.filter((entry) => (entry.action === 'spawned' || entry.action === 'adopted') && entry.childId).slice(-SPAWN_PAUSE_LIMIT);
  const names = started.map((entry) => owner.children.find((child) => child.id === entry.childId)?.name ?? entry.childId).join(', ');
  return `Paused because its last ${SPAWN_PAUSE_LIMIT} agents (${names || 'none recorded'}) ended without a parent_report. Resume it with cron_add, the name ${job.name} and replace: true.`;
}

/** `cron_remove`: end the job, tell its running agent, and stop that agent on request. */
export async function cronRemove(call: CronCall, args: Record<string, unknown>): Promise<string> {
  const deps = call.schedules.deps();
  const owner = ownerOf(call.parentId);
  const target = text(args['name']);
  if (!target) throw new ScheduleRefused('cron_remove needs name, the job to end, by name or id.');
  const job = findJob(deps.store, target, owner.id) ?? ownJob(deps, owner, target);
  if (!job) throw new ScheduleRefused(`This session has no job ${JSON.stringify(target)}. cron_list names its jobs.`);
  const outcome = await endWithLastMessage(deps, owner, job, 'remove', 'its owner removed it with cron_remove');
  const lines = [`Ended job ${job.name} (${job.id}). No tick fires for it again, and cron_list keeps it readable.`, outcome.told];
  if (args['stop_agent'] === true) {
    if (outcome.childId) lines.push(await call.stop(outcome.childId));
    else lines.push('stop_agent had no running agent to stop.');
  }
  return lines.join('\n');
}

function ownJob(deps: TickDeps, owner: ParentRecord, id: string): JobRecord | undefined {
  const job = jobById(deps.store, id);
  return job?.owner === owner.id ? job : undefined;
}

/**
 * End a job and send its running agent the last message. The record ends
 * first and keeps the message's id, so no tick fires between the two, and a
 * repeat of the message names the same id. A job whose agent the registry
 * does not show running sends nothing.
 */
export async function endWithLastMessage(deps: TickDeps, owner: ParentRecord, job: JobRecord, by: 'remove', why: string): Promise<{ told: string; childId?: string }> {
  const verdict = job.current ? await readLiveness(deps, owner, job) : undefined;
  const child = verdict?.act === 'deliver' ? verdict.child : undefined;
  const ended = endJob(deps.store, job.id, by, deps.now(), child ? lastMessageId(job) : undefined);
  if (!child) {
    const live = verdict?.act === 'hold' ? verdict.child : undefined;
    return { told: job.current ? `Its agent ${job.current.childId} got no last message: ${verdict?.evidence ?? 'no agent'}.` : 'It had no agent to tell.', ...(live ? { childId: live.id } : {}) };
  }
  try {
    const word = await deps.send({ job: ended, owner, child, text: lastMessage(ended, why), id: lastMessageId(job) });
    return { told: `Its agent ${child.name} (${child.id}) got the last message, as ${word}.`, childId: child.id };
  } catch (error) {
    return { told: `Its agent ${child.name} (${child.id}) did not get the last message: ${(error as Error).message}`, childId: child.id };
  }
}

/** What a person's `bellwether cron` needs of the daemon: the tick's view, and a stop on the owner's behalf. */
export interface CronOperator {
  deps: TickDeps;
  /** Stop a child of an owner as agent_stop does, or say why it cannot. */
  stop: (owner: string, childId: string) => Promise<string>;
  wake: () => void;
}

/**
 * `bellwether cron list|remove|resume`: a person acts on any job on this
 * machine. An end or a resume tells the job's owner, in its own channel,
 * that the command line did it and which command.
 */
/** Who holds an owner's record, for `bellwether cron list`: a session's harness and folder, or a workflow. */
function ownerText(owner: ParentRecord): string {
  const holder = holderOf(owner);
  return holder.kind === 'session' ? `${holder.harness} in ${owner.cwd}` : `workflow ${holder.workflowId}`;
}

export async function cronForOperator(operator: CronOperator, ask: { op: 'list' | 'remove' | 'resume'; job?: string; stopAgent?: boolean; by: string }): Promise<string> {
  const { deps } = operator;
  const parents = deps.parents();
  if (ask.op === 'list') {
    const jobs = allJobsOf(deps);
    if (!jobs.length) return 'This machine has no scheduled job.';
    const blocks: string[] = [];
    for (const job of jobs) {
      const owner = parents.find((record) => record.id === job.owner);
      const head = `owner ${job.owner}${owner ? ` (${ownerText(owner)})` : ""}`;
      blocks.push(owner ? `${await jobLines(deps, owner, job, deps.now())}\n  ${head}` : `${job.name} (${job.id}): ${job.state}, ${scheduleText(job.schedule)}, until ${job.until}.\n  ${head}, whose registry this machine no longer holds.`);
    }
    return blocks.join('\n\n');
  }
  const target = ask.job as string;
  const matches = allJobsOf(deps).filter((job) => job.id === target || job.name === target);
  if (!matches.length) throw new ScheduleRefused(`this machine has no job ${JSON.stringify(target)}; \`bellwether cron list\` names them.`);
  if (matches.length > 1) throw new ScheduleRefused(`${matches.length} owners have a job named ${target} (${matches.map((job) => job.id).join(', ')}); name it by id.`);
  const job = matches[0] as JobRecord;
  const owner = parents.find((record) => record.id === job.owner);
  if (ask.op === 'resume') {
    const resumed = resumeJob(deps.store, job.id, deps.now());
    operator.wake();
    const text = `Resumed job ${resumed.name} (${resumed.id}): its next tick is due at ${resumed.nextDueAt}, and its count of spawns without a report starts again at 0.`;
    tellOwner(deps, resumed, 'resumed', operatorNotice(resumed, 'resumed', text), ask.by);
    return text;
  }
  if (!owner) {
    endJob(deps.store, job.id, 'remove', deps.now());
    return `Ended job ${job.name} (${job.id}). Its owner's registry is gone from this machine, so no agent was told or stopped.`;
  }
  const outcome = await endWithLastMessage(deps, owner, job, 'remove', 'a person on this machine removed it with `bellwether cron remove`');
  const lines = [`Ended job ${job.name} (${job.id}).`, outcome.told];
  if (ask.stopAgent) lines.push(outcome.childId ? await operator.stop(owner.id, outcome.childId) : '--stop-agent had no running agent to stop.');
  const ended = jobById(deps.store, job.id) ?? job;
  tellOwner(deps, ended, 'ended', operatorNotice(ended, 'ended', lines.slice(1).join(' ')), ask.by);
  return lines.join('\n');
}

function allJobsOf(deps: TickDeps): JobRecord[] {
  return allJobs(deps.store);
}

/** One notice in the owner's channel, keyed by the act and its time, so a repeat of the same write is offered once. */
function tellOwner(deps: TickDeps, job: JobRecord, kind: 'ended' | 'resumed', text: string, by: string): void {
  deps.notify({ job, kind, text: `${text} (${by})`, receipt: `schedule-${kind}:${job.id}:${deps.now()}` });
}
