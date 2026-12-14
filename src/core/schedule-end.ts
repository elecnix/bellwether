// The end of a scheduled job (docs/design/scheduled-spawns.md, "Ending a job",
// issue #631). A job ends at its until: its running agent gets one last
// message, and an hour later the daemon stops that agent if it still runs.
// The stop takes the ordinary retirement path with its proofs and never
// forces: an agent whose work a person calling agent_stop would be refused
// over stays running, the job stays ended, and the owner hears which check
// refused. Each step writes the record before it acts, so a daemon that stops
// between two of them finishes the end at its next pass.
import { endJob, groupJobs, JOB_STOP_DELAY_MS, jobsOf, recordStop, untilOf } from './schedules.ts';
import { currentChild, holderRecordOf, lastMessage, lastMessageId, readLiveness, selfRegistry, type TickDeps } from './schedule-tick.ts';
import type { JobRecord, JobStop } from './schedule-types.ts';
import type { ChildRecord, ParentRecord } from './types.ts';
import { hostOf, LOCAL_HOST } from './machine.ts';
import { workChecks, type RetireOps } from './retire.ts';

/** What a pass did for one job's end. */
export type EndAction = 'none' | 'ended' | 'told' | JobStop['outcome'];

export interface EndOutcome {
  action: EndAction;
  evidence?: string;
}

/** What the stop answers: closed, or left running with the check that refused. */
export interface StopVerdict {
  outcome: 'stopped' | 'left';
  /** The check that refused, for an agent left running. */
  reason?: string;
  /** What the stop said, for the log. */
  text: string;
}

/**
 * One pass over one job's end: end a job its until has passed, send a last
 * message the end owes, or take the stop that is due. Anything else does
 * nothing, so the clock can call this for every job on every pass.
 */
export async function settleEnd(deps: TickDeps, job: JobRecord, now: number): Promise<EndOutcome> {
  const owner = deps.parents().find((record) => record.id === job.owner);
  if (job.state !== 'ended') {
    if (untilOf(job) > now) return { action: 'none' };
    return endAtUntil(deps, job, owner, now);
  }
  const holder = holderRecordOf(deps, job, owner);
  if (!job.stopDueAt || !holder) return { action: 'none' };
  if (Date.parse(job.stopDueAt) <= now) return stopDue(deps, job, holder, now);
  return tellOwed(deps, job, holder);
}

/**
 * The until has passed: tell the owner, end the job, then send the last
 * message. The notice goes first under a receipt the until fixes, so a daemon
 * that stops before the end is written tells the owner once all the same.
 */
async function endAtUntil(deps: TickDeps, job: JobRecord, owner: ParentRecord | undefined, now: number): Promise<EndOutcome> {
  const verdict = job.current ? await readLiveness(deps, owner, job) : undefined;
  // An agent other jobs of its group still tick gets no last message and no stop.
  const shared = job.group ? groupJobs(deps.store, job.group).some((each) => each.id !== job.id && each.state === 'active' && untilOf(each) > now) : false;
  // A live agent and one the tick cannot read both get the stop, which reads again before it acts. The job stops only an agent it started.
  const running = !shared && job.current && job.current.tick > 0 && verdict && verdict.act !== 'spawn' ? verdict.child : undefined;
  const reachable = !shared && verdict?.act === 'deliver' ? verdict.child : undefined;
  const stopAt = new Date(now + JOB_STOP_DELAY_MS).toISOString();
  const about = running
    ? `Its agent ${running.name} (${running.id}) ${reachable ? 'gets the last message' : 'could not be reached for the last message'}, and Bellwether stops it at ${stopAt} unless its work is unfinished.`
    : 'It had no running agent.';
  deps.notify({ job, ...(running ? { childId: running.id } : {}), kind: 'ended', text: `Job ${job.name} (${job.id}) ended at its until, ${job.until}. ${about} cron_add with the name ${job.name}, replace: true and a later until brings it back with its agent.`, receipt: `schedule-ended:${job.id}:${job.until}` });
  const ended = endJob(deps.store, job.id, 'until', now, reachable ? lastMessageId(job) : undefined, running ? { stopChild: running.id } : {});
  const holder = holderRecordOf(deps, job, owner);
  if (reachable && holder) await sendLast(deps, ended, holder, reachable);
  deps.log?.(`schedule: job ${ended.name} ended at its until${running ? `, and stops ${running.id} at ${ended.stopDueAt}` : ''}`);
  return { action: 'ended', evidence: verdict?.evidence ?? 'the job had no agent' };
}

/** The last message, once: a push whose id the child already holds is not sent again. */
async function sendLast(deps: TickDeps, job: JobRecord, owner: ParentRecord, child: ChildRecord): Promise<boolean> {
  const id = lastMessageId(job);
  try {
    const registryId = selfRegistry(deps.parents(), job);
    await deps.send({ job, owner, child, ...(registryId ? { registryId } : {}), text: lastMessage(job, `it reached its end, ${job.until}. An hour from now Bellwether stops you, unless your work is unfinished`), id });
    return true;
  } catch (error) {
    deps.log?.(`schedule: job ${job.name} could not send its last message to ${child.id}: ${(error as Error).message}`);
    return false;
  }
}

/**
 * A daemon that stopped between the end and the push left the id with no
 * message. The child's record shows which: the message is there, or it is not
 * and goes now, under the same id.
 */
async function tellOwed(deps: TickDeps, job: JobRecord, owner: ParentRecord): Promise<EndOutcome> {
  if (job.unreadTick !== lastMessageId(job)) return { action: 'none' };
  const child = owner.children.find((entry) => entry.id === job.stopChild);
  if (!child) return { action: 'none' };
  if ((child.messages ?? []).some((message) => message.id === job.unreadTick)) return { action: 'none' };
  const verdict = await readLiveness(deps, owner, job);
  if (verdict.act !== 'deliver' || !verdict.child) return { action: 'none', evidence: verdict.evidence };
  return (await sendLast(deps, job, owner, verdict.child)) ? { action: 'told' } : { action: 'none' };
}

/** The hour has passed: stop the agent through the retirement path, or record that it had ended or was left. */
async function stopDue(deps: TickDeps, job: JobRecord, owner: ParentRecord, now: number): Promise<EndOutcome> {
  const childId = job.stopChild as string;
  const at = new Date(now).toISOString();
  const named = { ...job, current: job.current ?? { childId, spawnedAt: at, tick: 0 } };
  const verdict = await readLiveness(deps, owner, named);
  const child = currentChild(owner, named);
  const receipt = `schedule-stopped:${job.id}:${job.endedAt}`;
  if (verdict.act === 'spawn' || !child) {
    // A daemon that stopped the agent and then stopped itself lands here too, and the receipt keeps the owner's event to one.
    deps.notify({ job, childId, kind: 'stopped', text: `Job ${job.name} (${job.id}) had nothing to stop an hour after it ended at its until: its agent ${child ? `${child.name} (${childId})` : childId} had ended.`, receipt });
    recordStop(deps.store, job.id, { at, childId, outcome: 'gone', reason: verdict.evidence });
    return { action: 'gone', evidence: verdict.evidence };
  }
  if (!deps.stopAgent) return { action: 'none', evidence: 'this daemon has no stop path' };
  const result = await deps.stopAgent(owner, child).catch((error: unknown): StopVerdict => ({ outcome: 'left', reason: (error as Error).message.replace(/[.\s]+$/, ''), text: (error as Error).message }));
  // The owner hears first, under a receipt the end fixes, then the record settles, so a repeat of this pass tells nobody twice.
  deps.notify({ job, childId, kind: 'stopped', text: stopNotice(job, child, result), receipt });
  recordStop(deps.store, job.id, { at, childId, outcome: result.outcome, ...(result.reason ? { reason: result.reason } : {}) });
  deps.log?.(`schedule: job ${job.name} ${result.outcome === 'stopped' ? 'stopped' : 'left running'} ${childId}: ${result.text}`);
  return { action: result.outcome, ...(result.reason ? { evidence: result.reason } : {}) };
}

/** What the owner reads about the stop: one event, whichever way it went. */
export function stopNotice(job: JobRecord, child: ChildRecord, result: StopVerdict): string {
  const who = `${child.name} (${child.id})`;
  if (result.outcome === 'stopped') return `Job ${job.name} (${job.id}) stopped its agent ${who}, an hour after the job ended at its until.`;
  return [
    `Job ${job.name} (${job.id}) left its agent ${who} running, an hour after the job ended at its until, because ${result.reason ?? 'the stop was refused'}.`,
    'The job stays ended. Stop the agent yourself with agent_stop when you want it gone.',
  ].join(' ');
}

/**
 * Why the stop after a job's until must leave its agent running, or undefined
 * when the stop may close it (issue #631). The checks are the ones a person's
 * agent_stop would be refused over or would lose work to: a turn in progress,
 * uncommitted changes, a stash, commits on no remote, and an open pull
 * request. A directory git does not know holds no work the stop could lose.
 */
export async function stopRefusal(child: ChildRecord, ops: RetireOps): Promise<string | undefined> {
  if (child.lastStatus === 'working' || child.lastStatus === 'blocked') return `it is ${child.lastStatus}, and the stop never forces`;
  if (hostOf(child) !== LOCAL_HOST) return `it runs on machine ${hostOf(child)}, whose worktree this daemon cannot judge`;
  const dir = child.cwd;
  if (!dir || !ops.dirExists(dir)) return undefined;
  const facts = await ops.inspect(dir);
  if ('error' in facts) return undefined;
  const dirty = await ops.dirty(facts.worktree);
  if (dirty.length) return `its worktree ${facts.worktree} has ${dirty.length} uncommitted path(s): ${dirty.slice(0, 5).map((line) => line.trim()).join(', ')}`;
  // A main worktree's branch is the repository's, not the agent's, so its changes are all the stop judges there.
  if (facts.main || !facts.branch) return undefined;
  const checks = await workChecks(ops, { ...facts, branch: facts.branch });
  if (checks.failing.length) return checks.failing.join('; ');
  const open = await ops.openPullRequest?.(facts.repo, facts.worktree, facts.branch);
  if (open !== undefined) return `pull request #${open} from branch ${facts.branch} is still open`;
  return undefined;
}

/**
 * The owner's retirement ends its jobs (issue #631): each one active or paused
 * ends by `retire`, and its running agent gets the last message. No stop
 * follows, because the retirement's children answer decides what becomes of
 * the agent, and after it the agent belongs to its new holder.
 */
export async function endOwnedJobs(deps: TickDeps, owner: string, now: number): Promise<string[]> {
  const record = deps.parents().find((entry) => entry.id === owner);
  const ended: string[] = [];
  for (const job of jobsOf(deps.store, owner)) {
    // A job the session set for itself with respawn outlives it (issue #809).
    if (job.state === 'ended' || (job.group && job.respawn)) continue;
    const verdict = record && job.current ? await readLiveness(deps, record, job) : undefined;
    // The retiring session needs no message from its own job.
    const itself = job.current?.childId === owner || job.current?.childId === record?.childId;
    const child = verdict?.act === 'deliver' && !itself ? verdict.child : undefined;
    const written = endJob(deps.store, job.id, 'retire', now, child ? lastMessageId(job) : undefined);
    ended.push(job.id);
    if (child && record) {
      await deps.send({ job: written, owner: record, child, text: lastMessage(written, 'the session that owned it retired'), id: lastMessageId(job) }).catch((error: Error) => deps.log?.(`schedule: job ${job.name} could not tell ${child.id} it ended: ${error.message}`));
    }
    deps.log?.(`schedule: job ${job.name} ended with the retirement of its owner ${owner}`);
  }
  return ended;
}
