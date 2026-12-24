// The daemon's side of a workflow's steps (docs/design/workflows.md): the
// spawn path, the stop path, the watcher of the workflow's own parent record,
// and the owner's spool. src/daemon/workflow-engine.ts decides; this file
// gives it what the daemon holds, so a test can hand the engine its own.
import { childCeiling } from '../core/depth.ts';
import { LOCAL_HOST } from '../core/machine.ts';
import { listParents, readParent } from '../core/registry.ts';
import { writeReport } from '../core/report.ts';
import type { Inbox } from '../core/send.ts';
import { spawnChild, type SpawnOptions } from '../core/spawn.ts';
import type { Store } from '../core/store/interface.ts';
import type { ChildRecord, OutboxEntry, ParentRecord, WorkflowNotice } from '../core/types.ts';
import type { WorkflowRecord } from '../core/workflow-types.ts';
import { parseWorkspaces } from '../core/workspace.ts';
import type { HerdrClient } from '../core/herdr-client.ts';
import { farChildrenSession, localChildrenHerdr } from '../core/herdr-link.ts';
import { ensureWorktree } from '../core/repo-base.ts';
import { placeKey } from '../core/workflows.ts';
import type { FarRoute } from '../core/routes.ts';
import type { RegisterRemote } from '../core/spawn.ts';
import { StepRefused, type EngineDeps } from './workflow-engine.ts';
import type { ParentService } from './service.ts';

/** The harness a step runs when its call names none. */
export const DEFAULT_STEP_KIND = 'claude';

export interface WorkflowHostOptions {
  store: Store;
  log: (line: string) => void;
  now: () => number;
  /** A herdr client on the socket named, which a step's spawn reaches its holder's herdr through. */
  herdrAt(socketPath: string): HerdrClient;
  /**
   * A step on another machine, which the daemon reaches by the same lookups
   * `agent_spawn` uses: herdr there, the registration that lets the child
   * report, the route lookup on that machine, and its cleanup. Absent when the
   * daemon holds no relay, and then a step that names a machine is refused.
   */
  far?: {
    clientFor(host: string, session?: string): Promise<HerdrClient>;
    /** The registration that lets the child report, for the holder the step belongs to. */
    registerRemote?: (holder: ParentRecord, ...rest: Parameters<RegisterRemote>) => ReturnType<RegisterRemote>;
    resolveRemoteRoute?: FarRoute;
    cleanupRemote?: (child: ChildRecord) => Promise<void>;
    worktree?: (host: string, ask: { cwd: string; base: string; workflow: string; place: string }) => Promise<{ dir: string; branch: string; created: boolean }>;
  };
  inbox?: Inbox;
  /** The service that watches a workflow's parent record, started when none runs. */
  holderService(holder: ParentRecord): ParentService;
  /** Stop that service once its workflow ends or its runner stops. */
  closeHolderService(holderId: string): void;
  /** Tell the service that a step arrived in its registry, so its watcher follows the pane now. */
  adopted?(holderId: string, childId: string): void;
}

/** Why an owner may not have a step started for it now: its record is gone, or a retirement is on it. */
export function ownerRefusal(ownerId: string): string | undefined {
  const owner = readParent(ownerId);
  if (!owner) return `its owner ${ownerId} has no record on this machine`;
  if (owner.holder === 'workflow') return `its owner ${ownerId} is a workflow`;
  if (!owner.childId) return undefined;
  for (const parent of listParents()) {
    const self = parent.children.find((child) => child.id === owner.childId);
    if (!self) continue;
    if (self.retireRequestedAt) return `its owner ${ownerId} is retiring`;
    if (self.exitedAt) return `its owner ${ownerId} has exited`;
  }
  return undefined;
}

/**
 * The herdr a step opens in, which src/core/herdr-link.ts chooses with the
 * workflow's record as the holder: its live steps' herdr, else the herdr the
 * record kept from its owner at the start, else the machine file. This
 * machine's default socket can reach another session's server, so a record
 * with none of the three gets a refusal rather than that default.
 */
const hostOfCall = (machine: string | undefined): string => machine ?? LOCAL_HOST;

function stepHerdrOf(options: WorkflowHostOptions, holder: ParentRecord): HerdrClient {
  const chosen = localChildrenHerdr(holder);
  if ('none' in chosen) throw new Error(`the workflow's record ${holder.id} has no herdr for a step: ${chosen.none}`);
  return options.herdrAt(chosen.socket);
}

export function workflowHost(options: WorkflowHostOptions): Omit<EngineDeps, 'runner' | 'restartDelay' | 'takeHints'> {
  const stepHerdr = (holder: ParentRecord): HerdrClient => stepHerdrOf(options, holder);
  return {
    store: options.store,
    log: options.log,
    now: options.now,
    spawnStep: async (holder, call, beforeRecord) => {
      const depth = childCeiling(holder, undefined);
      // A step that asks for a worktree builds it on its machine from the commit the workflow recorded at its start (issue #717).
      let cwd = call.cwd;
      let ownsWorktree = false;
      if (call.isolation === 'worktree') {
        const workflow = holder.workflowId ? options.store.workflow(holder.workflowId) : undefined;
        if (!workflow?.base) throw new StepRefused(`the workflow's directory ${workflow?.cwd ?? holder.cwd} was not in a git repository when the workflow started, so a step cannot build a worktree from its base`);
        const ask = { cwd: call.cwd, base: workflow.base.commit, workflow: workflow.id, place: placeKey(call.place) };
        try {
          const made = hostOfCall(call.machine) === LOCAL_HOST ? ensureWorktree(ask) : await (options.far as NonNullable<WorkflowHostOptions['far']>).worktree?.(call.machine as string, ask) ?? (() => { throw new StepRefused(`the step ${call.name} asks for a worktree on machine ${call.machine}, and this daemon holds no way to build one there`); })();
          cwd = made.dir;
          ownsWorktree = true;
          options.log(`workflow ${holder.workflowId}: built step ${call.name} a worktree ${made.dir}${made.created ? '' : ' (the one its earlier attempt made)'}`);
        } catch (error) {
          if (error instanceof StepRefused) throw error;
          throw new StepRefused(`the step ${call.name} could not get a worktree: ${(error as Error).message}`);
        }
      }
      const spawnOptions: SpawnOptions = {
        kind: call.harness ?? DEFAULT_STEP_KIND,
        name: call.name,
        cwd,
        prompt: call.prompt,
        host: call.machine ?? LOCAL_HOST,
        maxDepth: depth.ceiling,
        spawnerCeiling: depth.spawnerCeiling,
        // A step's own worktree is the workflow's to remove under the usual proofs; any other directory existed before the step (issue #717).
        ownsWorktree,
        builtWorktree: ownsWorktree,
        ...(call.via === undefined ? {} : { via: call.via }),
        ...(call.model === undefined ? {} : { model: call.model }),
      };
      const host = call.machine ?? LOCAL_HOST;
      const far = options.far;
      if (host !== LOCAL_HOST && !far) throw new Error(`the step ${spawnOptions.name} was placed on machine ${host}, and this daemon holds no relay to it`);
      // On this machine src/core/herdr-link.ts places the step; on another, agent_spawn's own lookup decides which session there holds its children (issue #504).
      const client = host === LOCAL_HOST ? stepHerdr(holder) : await (far as NonNullable<typeof far>).clientFor(host, farChildrenSession(holder, host));
      const { child } = await spawnChild(client, holder, spawnOptions, undefined, {
        beforeRecord,
        forget: (childId) => options.holderService(holder).forget?.(childId),
        ...(options.inbox ? { inbox: options.inbox } : {}),
        from: `Bellwether, for the workflow ${holder.workflowId ?? holder.id}`,
        ...(host === LOCAL_HOST
          ? { localWorkspaces: async () => parseWorkspaces(await client.workspaceList()) }
          : { ...(far?.registerRemote ? { registerRemote: ((...rest: Parameters<RegisterRemote>) => (far.registerRemote as NonNullable<typeof far.registerRemote>)(holder, ...rest)) } : {}), ...(far?.resolveRemoteRoute ? { resolveRemoteRoute: far.resolveRemoteRoute } : {}), ...(far?.cleanupRemote ? { cleanupRemote: far.cleanupRemote } : {}) }),
      });
      options.adopted?.(holder.id, child.id);
      options.log(`workflow ${holder.workflowId}: started step ${child.name} (${child.id}) in pane ${child.paneId}`);
      return child;
    },
    stopStep: async (holder, child) => {
      await options.holderService(holder).tool('agent_stop', { child: child.id, force: true }, {});
    },
    ownerRefusal,
    watchSteps: (holderId, onEntries) => {
      const holder = options.store.parent(holderId);
      if (!holder) return () => undefined;
      const service = options.holderService(holder);
      service.onEvents((entries: OutboxEntry[]) => {
        options.log(`workflow ${holder.workflowId}: step events ${entries.map((entry) => `${entry.name} ${entry.event}`).join(', ')}`);
        onEntries(entries);
        // The workflow is the one reader of its steps' events, and it has read them.
        service.markRead(entries.map((entry) => entry.receipt));
      });
      // Events a daemon held for the record before it stopped reach the workflow now.
      const waiting = service.pending();
      if (waiting.length) queueMicrotask(() => {
        options.log(`workflow ${holder.workflowId}: step events held for it ${waiting.map((entry) => `${entry.name} ${entry.event}`).join(', ')}`);
        onEntries(waiting);
        service.markRead(waiting.map((entry) => entry.receipt));
      });
      return () => options.closeHolderService(holderId);
    },
    notifyOwner: (record: WorkflowRecord, receipt: string, text: string) => {
      const end = record.end;
      const notice: WorkflowNotice = { workflow: record.id, name: record.name ?? record.id, outcome: end?.outcome ?? 'failed' };
      writeReport({ parentId: record.ownerId, childId: `workflow:${record.id}`, childName: `workflow ${notice.name}`, status: end?.outcome === 'done' ? 'done' : 'needs-input', text, receipt, workflow: notice });
      options.log(`workflow ${record.id}: ended ${notice.outcome}, and its owner has the notice in its spool`);
    },
    ownerPlace: (ownerId) => {
      const owner = readParent(ownerId);
      if (!owner) return undefined;
      // The steps start beside the owner's children here, wherever herdr-link.ts puts those.
      const seat = localChildrenHerdr(owner);
      return { host: owner.host ?? LOCAL_HOST, depth: owner.depth ?? 0, ...('socket' in seat ? { herdr: seat.socket } : {}) };
    },
  };
}
