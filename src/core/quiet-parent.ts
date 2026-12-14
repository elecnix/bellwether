// The quiet pass: the exits nothing else records, for a parent session that is
// not connected (issue #428). A service and its watcher live only while the
// parent holds a connection, so with none nothing subscribes to its children's
// panes and no event says a pane went away. This pass compares those records
// against one `pane.list` for this machine, at the daemon's start and again
// each time a session's last connection closes, and records the exit the
// record would otherwise keep reading as a live child.
import { localChildrenHerdr } from './herdr-link.ts';
import type { HerdrClient } from './herdr-client.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { listParents } from './registry.ts';
import type { ReapDeps, RetireOps } from './retire.ts';
import type { ChildRecord } from './types.ts';
import { Watcher, herdrPanes, type MissingExit } from './watcher.ts';

export interface QuietReconcileOptions {
  /**
   * The herdr at a socket a parent's record names. Each parent's children live
   * in the herdr of that parent's last hello, so its pane list is the only
   * answer this pass reads for them, never the session the machine file
   * records (#751).
   */
  clientAt: (socket: string) => HerdrClient;
  /**
   * Whether a session is connected for a parent now, asked again with no await
   * between that answer and the records it lets this pass write.
   */
  connected: (parentId: string) => boolean;
  log?: (message: string) => void;
  now?: () => number;
  /** git, gh and the process table, for the retirement an exit starts. Tests pass a fake. */
  retireOps?: RetireOps;
  /** Ask the daemon on another machine to retire a worktree there, over the relay (issue #242). Absent without a relay. */
  retireFar?: ReapDeps['retireFar'];
}

/**
 * Record the exit of every child whose parent has no connection here and whose
 * pane this machine's herdr no longer lists. One `pane.list` serves every such
 * parent, and a read that fails records nothing, because an empty answer would
 * read as every child having exited. The records are the ones read before that
 * ask, so a resume or a restart that wrote one since is left to that act.
 *
 * A child on another machine is left to that machine's daemon: this machine's
 * herdr knows nothing of a pane there, and asking its herdr would need a relay
 * round trip this pass does not make.
 */
export async function reconcileQuietParents(options: QuietReconcileOptions): Promise<MissingExit[]> {
  const quiet = listParents().filter((parent) => !options.connected(parent.id) && parent.children.some(localLive));
  if (!quiet.length) return [];
  // One pane list per herdr, shared by the parents that said hello from it.
  const lists = new Map<string, Promise<Set<string> | undefined>>();
  const panesAt = (socket: string): Promise<Set<string> | undefined> => {
    let list = lists.get(socket);
    if (!list) {
      list = herdrPanes(options.clientAt(socket)).catch((error: unknown) => {
        options.log?.(`could not list the panes of herdr ${socket} to record the exits of an unconnected session's children: ${(error as Error).message}`);
        return undefined;
      });
      lists.set(socket, list);
    }
    return list;
  };
  const exits: MissingExit[] = [];
  for (const parent of quiet) {
    // The herdr that holds this parent's children here, by the one rule (src/core/herdr-link.ts).
    const held = localChildrenHerdr(parent);
    if ('none' in held) {
      options.log?.(`the exits of session ${parent.id}'s children here wait: ${held.none}`);
      continue;
    }
    const live = await panesAt(held.socket);
    if (!live) continue;
    // Asked and acted on with no await between them, so a session that greets
    // meanwhile either reads the entry with its hello or was connected first
    // and is skipped. The watcher built here records the exit and is never
    // started, so it subscribes to nothing.
    if (options.connected(parent.id)) continue;
    const watcher = new Watcher({
      client: options.clientAt(held.socket),
      parentId: parent.id,
      onEntries: () => {},
      ...(options.log ? { log: options.log } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.retireOps ? { retireOps: options.retireOps } : {}),
      ...(options.retireFar ? { retireFar: options.retireFar } : {}),
    });
    exits.push(...watcher.recordMissingExits(live, parent.children));
  }
  return exits;
}

/** A child this machine's herdr may still list: live, with a pane, and running here. */
function localLive(child: ChildRecord): boolean {
  return !child.exitedAt && Boolean(child.paneId) && hostOf(child) === LOCAL_HOST;
}

/**
 * What `bellwether doctor` says about a parent whose session is not connected
 * (issue #428). Its children have no watcher, so this daemon records an exit
 * only in a quiet pass, which runs when the daemon starts and when a session's
 * last connection closes.
 */
export function quietParentNote(): string {
  return ', and its session is not connected, so a child that exits is recorded only when the daemon starts or a session leaves';
}
