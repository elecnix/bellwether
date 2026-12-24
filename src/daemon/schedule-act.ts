// The daemon's side of a scheduled tick (docs/design/scheduled-spawns.md,
// "Each tick"): the registry, the sessions connected here, the herdr of the
// machine a child runs on, the spawn path, the message path and the owner's
// spool. src/core/schedule-tick.ts decides; this file gives it what the daemon
// holds, so a test can hand the decision its own.
import type { SessionConnections } from '../core/running-session.ts';
import { resolveRouteOn } from '../core/routes.ts';
import { stopRefusal, type StopVerdict } from '../core/schedule-end.ts';
import { realRetireOps, type RetireOps } from '../core/retire.ts';
import type { JobRecord } from '../core/schedule-types.ts';
import { farChildrenSession, localChildrenHerdr } from '../core/herdr-link.ts';
import { HerdrClient } from '../core/herdr-client.ts';
import { hostOf, LOCAL_HOST } from '../core/machine.ts';
import type { ClientFor } from '../core/machine.ts';
import type { RemoteOps } from '../core/remote.ts';
import { childCeiling } from '../core/depth.ts';
import { childById, listParents } from '../core/registry.ts';
import { archivedRecord } from '../core/exited.ts';
import { parseWorkspaces } from '../core/workspace.ts';
import { messageChild, type Inbox } from '../core/send.ts';
import { spawnChild } from '../core/spawn.ts';
import { jobSpawnOptions } from '../core/cron-preflight.ts';
import { wordOf } from '../core/delivery.ts';
import { writeReport } from '../core/report.ts';
import type { ChildRecord, ParentRecord } from '../core/types.ts';
import type { Liveness } from '../core/ancestry.ts';
import type { ScheduleNotice } from '../core/types.ts';
import type { Store } from '../core/store/interface.ts';
import { jobBrief, resumeNotice, selfRegistry, type OwnerNotice, type SendRequest, type SpawnRequest, type TickDeps } from '../core/schedule-tick.ts';
import type { JobSelf } from '../core/schedule-types.ts';
import { spawnResume } from '../core/spawn-resume.ts';
import { locateTranscript } from '../core/harnesses/index.ts';
import { Outbox } from '../core/outbox.ts';
import fs from 'node:fs';

export interface ScheduleActOptions {
  store: Store;
  log: (line: string) => void;
  now: () => number;
  /** Every saved machine this daemon can reach. A child on this machine uses its owner's herdr instead (ownerClient). */
  clientFor: ClientFor;
  /** The client for a herdr socket an owner's record names. Tests pass their own. */
  herdrAt?: (socket: string) => HerdrClient;
  /** The daemon's way into a child's session. */
  inbox?: Inbox;
  /** The sessions connected to this daemon, for the check before a resume (issue #1023). */
  connections?: SessionConnections;
  /** The relay connections, for a child a job starts on another machine. */
  remote?: RemoteOps;
  /** The sessions connected to this daemon, and the parents whose watcher runs, as `ancestry` reads them. */
  liveness: () => Liveness;
  /** A child a parent's registry no longer lists, which the prune moved to its archive. */
  archived?: (owner: string, childId: string) => ChildRecord | undefined;
  /** Tell the owner's service that a child arrived in its registry, so its watcher follows the pane now. */
  adopted?: (owner: string, childId: string) => void;
  /** Watch the panes of a record a job holds, which no session's hello would start (issue #809). */
  holding?: (record: ParentRecord) => void;
  /**
   * Close a child of an owner as agent_stop does, without force, through the
   * owner's service whether or not the owner is connected (issue #631).
   */
  stopChild?: (owner: string, childId: string) => Promise<string>;
  /** The retirement checks the stop runs first. The real git, gh and process table by default. */
  retireOps?: RetireOps;
}

/** The deps a scheduled tick runs with: the daemon's own registry, herdr and spool. */
export function scheduleDeps(options: ScheduleActOptions): TickDeps {
  return {
    store: options.store,
    now: options.now,
    log: options.log,
    parents: () => listParents(),
    liveness: options.liveness,
    clientFor: (host, owner) => ownerClient(options, host, owner),
    archived: options.archived ?? ((owner, childId) => archivedRecord(owner, childId)),
    spawn: (request) => (request.resume ? resumeScheduled(options, request.owner, request) : startScheduled(options, request)),
    transcriptExists,
    tickUnread,
    routeRefusal: (job, name) => routeRefusal(options, job, name),
    send: (request) => pushTick(options, request),
    notify: (notice) => notifyOwner(options, notice),
    stopAgent: (owner, child) => stopScheduled(options, owner, child),
  };
}

/**
 * The herdr that holds an owner's children on a machine, by the one rule in
 * src/core/herdr-link.ts: beside its live children there, else beside its
 * last hello here, else the machine file's session. With none of the three,
 * it is the daemon's own client for this machine.
 */
export async function ownerClient(options: Pick<ScheduleActOptions, 'clientFor' | 'herdrAt'>, host: string, owner: ParentRecord): Promise<HerdrClient> {
  if (host !== LOCAL_HOST) return options.clientFor(host, farChildrenSession(owner, host));
  const held = localChildrenHerdr(owner);
  // With no child, no hello and no machine file entry, the daemon's own client for this machine decides: it reads the file at each call, or says what is unset.
  if ('none' in held) return options.clientFor(host);
  return options.herdrAt ? options.herdrAt(held.socket) : new HerdrClient({ socketPath: held.socket });
}

/**
 * The owner's record, which a child of a scheduled job hangs from. A session
 * that has not connected since the daemon started still has its file, and its
 * child's reports wait in its spool until it comes back.
 */
function ownerRecord(owner: string): ParentRecord | undefined {
  return listParents().find((record) => record.id === owner);
}

/**
 * Whether the job's route still resolves where its agent runs: this machine's
 * routes file, or the far machine's through the relay. A job that names no
 * route starts bare, which no file can take away.
 */
async function routeRefusal(options: ScheduleActOptions, job: JobRecord, name: string): Promise<string | undefined> {
  const { spawn } = job;
  if (!spawn.via) return undefined;
  const host = spawn.machine ?? LOCAL_HOST;
  const far = options.remote ? (where: string, ask: Parameters<NonNullable<RemoteOps['route']>>[1]) => options.remote!.route(where, ask) : undefined;
  try {
    await resolveRouteOn(host, { name, kind: spawn.kind, via: spawn.via, ...(spawn.model ? { model: spawn.model } : {}), ...(spawn.keyFile ? { keyFile: spawn.keyFile } : {}) }, far);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * The stop an hour after a job's until: the checks first, then agent_stop
 * without force. A check that refuses leaves the agent running and names
 * itself, because a timer never destroys work a person's agent_stop would
 * have been refused over.
 */
async function stopScheduled(options: ScheduleActOptions, owner: ParentRecord, child: ChildRecord): Promise<StopVerdict> {
  const refusal = await stopRefusal(child, options.retireOps ?? realRetireOps());
  if (refusal) return { outcome: 'left', reason: refusal, text: refusal };
  if (!options.stopChild) return { outcome: 'left', reason: 'this daemon has no stop path', text: 'no stop path' };
  const text = await options.stopChild(owner.id, child.id);
  return { outcome: 'stopped', text };
}

/** Step 4, ended: the spawn path, on the owner's behalf. */
async function startScheduled(options: ScheduleActOptions, request: SpawnRequest): Promise<{ childId: string; session?: string }> {
  const { job, owner, tick, name } = request;
  const record = ownerRecord(owner.id);
  if (!record) throw new Error(`this machine holds no registry for ${owner.id}, so its job's child has no parent to report to`);
  options.holding?.(record);
  const depth = childCeiling(record, undefined);
  const host = job.spawn.machine ?? LOCAL_HOST;
  // The one mapping cron_add's preflight checks, so the tick starts the spawn that was checked.
  const spawnOptions = jobSpawnOptions(job.spawn, name, { prompt: jobBrief(job, tick), maxDepth: depth.ceiling, spawnerCeiling: depth.spawnerCeiling });
  const client = await ownerClient(options, host, record);
  const { child } = await spawnChild(client, record, spawnOptions, undefined, {
    ...(options.remote
      ? {
          registerRemote: (target: ChildRecord, brief?: string, settings?: Parameters<NonNullable<RemoteOps['register']>>[3], channels?: Parameters<NonNullable<RemoteOps['register']>>[4]) => options.remote!.register(record, target, brief, settings, channels),
          resolveRemoteRoute: (where: string, ask: Parameters<NonNullable<RemoteOps['route']>>[1]) => options.remote!.route(where, ask),
          cleanupRemote: (target: ChildRecord) => options.remote!.cleanup(target),
        }
      : {}),
    ...(options.inbox ? { inbox: options.inbox } : {}),
    from: `Bellwether, at the scheduled job ${job.name}`,
    localWorkspaces: async () => parseWorkspaces(await ownerClient(options, LOCAL_HOST, record).then((local) => local.workspaceList())),
  });
  options.adopted?.(record.id, child.id);
  options.log(`schedule: job ${job.name} started ${child.name} (${child.id}) at tick ${tick}, in pane ${child.paneId}`);
  return { childId: child.id, ...(child.session ? { session: child.session.value } : {}) };
}

/**
 * Step 4, alive: one message through the `agent_send` path. A `self` job's
 * agent reads its tick as a `schedule` event in its own spool (issue #809).
 */
async function pushTick(options: ScheduleActOptions, request: SendRequest): Promise<string> {
  const { job, owner, child, text, id, registryId } = request;
  if (registryId) {
    writeReport({ parentId: registryId, childId: `job:${job.id}`, childName: `job ${job.name}`, status: 'progress', text, receipt: `schedule-tick:${id}`, schedule: { job: job.id, name: job.name, kind: 'tick' } });
    options.adopted?.(registryId, '');
    options.log(`schedule: job ${job.name} put tick ${id} in the spool of ${registryId}`);
    return 'held';
  }
  if (!child) throw new Error('the job has no child to send to');
  const record = ownerRecord(owner.id);
  const held = record ? childById(record, child.id) : undefined;
  if (!held) throw new Error(`${child.name} is not in ${owner.id}'s registry any more`);
  const client: HerdrClient = await ownerClient(options, hostOf(held), record!);
  const outcome = await messageChild({
    herdr: client,
    parentId: record!.id,
    from: `Bellwether, at the scheduled job ${job.name}`,
    child: held,
    text,
    id,
    ...(options.inbox ? { inbox: options.inbox } : {}),
  });
  const word = wordOf(outcome.message);
  options.log(`schedule: job ${job.name} sent a tick to ${held.name} as ${outcome.message.id}, ${word}`);
  return word;
}

/** A replacement that resumes the session that set the job, under the record that holds it. */
async function resumeScheduled(options: ScheduleActOptions, record: ParentRecord, request: SpawnRequest): Promise<{ childId: string; session?: string }> {
  options.holding?.(record);
  const { job, name, tick, resume } = request;
  const self = resume as JobSelf;
  const known = record.children.find((child) => child.session?.value === self.session);
  const result = await spawnResume(
    (host) => ownerClient(options, host, record),
    record.id,
    {
      target: known?.id ?? self.session,
      kind: self.kind,
      name,
      cwd: self.cwd,
      prompt: resumeNotice(job, tick),
      ...(job.spawn.via ? { via: job.spawn.via } : {}),
      ...(job.spawn.model ? { model: job.spawn.model } : {}),
      ...(job.spawn.keyFile ? { keyFile: job.spawn.keyFile } : {}),
      ...(options.inbox ? { inbox: options.inbox } : {}),
      connections: options.connections,
      from: `Bellwether, at the scheduled job ${job.name}`,
    },
  );
  const child = result.child;
  options.adopted?.(record.id, child.id);
  options.log(`schedule: job ${job.name} resumed ${self.session} as ${child.name} (${child.id}) at tick ${tick}${result.action === 'resumed' && result.recordedModel ? `. ${result.recordedModel}` : ''}`);
  return { childId: child.id, session: self.session };
}

/** Whether a tick message the job put in a session's spool still waits for its model. */
export function tickUnread(registryId: string, job: JobRecord): boolean {
  return Outbox.load(registryId).unreadFor(`job:${job.id}`).some((entry) => entry.event === 'schedule');
}

/** Whether the transcript of the session that set a job is still on this machine. */
export function transcriptExists(self: JobSelf): boolean {
  const found = locateTranscript(self.harness, self.session, self.cwd).path;
  return Boolean(found && fs.existsSync(found));
}

/**
 * Step 4, held or paused: one notice to the owner's spool, keyed by its
 * receipt so a daemon that stops between the notice and the record it writes
 * next offers the same line once. A session that is not connected reads it
 * when it comes back.
 */
function notifyOwner(options: ScheduleActOptions, notice: OwnerNotice): void {
  const schedule: ScheduleNotice = { job: notice.job.id, name: notice.job.name, kind: notice.kind };
  writeReport({
    parentId: selfRegistry(listParents(), notice.job) ?? notice.job.owner,
    childId: `job:${notice.job.id}`,
    childName: `job ${notice.job.name}`,
    status: 'progress',
    text: notice.text,
    receipt: notice.receipt,
    schedule,
  });
  options.log(`schedule: job ${notice.job.name} is ${notice.kind}${notice.childId ? ` around ${notice.childId}` : ''}, and its owner has the notice in its spool`);
}
