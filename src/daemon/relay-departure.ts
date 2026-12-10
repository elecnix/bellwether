// The far side of a parent's agent_stop of a child on this machine (issue #717).
// A workflow stays on its owner's machine, so the workflows a far child owns are
// in this daemon's store, and the parent's daemon cannot list or stop them. The
// parent asks in three phases over one request. `check` runs the checks a local
// agent_stop runs, stops nothing, and marks the owner for the bound the parent
// sends. `stop` runs only once every local check that can refuse the parent's
// stop has passed, lists the workflows again, and stops them. `release` clears
// the mark when the stop never reached its write.
import { ownerIdsOfSession, runningWorkflowsOfSession, workflowDepartureRefusal, type DepartureAnswer, type DepartureAsk } from '../core/workflow-departure.ts';
import type { RelayRecord } from '../core/relay-records.ts';
import type { Store } from '../core/store/interface.ts';

/** What the check needs of the daemon. */
export interface DepartureDeps {
  store: Store;
  relayRecord(childId: string): RelayRecord | undefined;
  /** Stop the workflows by id, each with its steps. */
  stopOwned(ids: readonly string[], reason: string): Promise<void>;
  /** Mark the owners until the bound, so no workflow starts for them. */
  hold(ownerIds: readonly string[], ms: number): void;
  /** Whether every owner still holds its mark. */
  held(ownerId: string): boolean;
  /** Clear the mark a check set. */
  release(ownerIds: readonly string[]): void;
}

export async function answerDeparture(deps: DepartureDeps, ask: DepartureAsk): Promise<DepartureAnswer> {
  const record = deps.relayRecord(ask.childId);
  if (!record || record.parentId !== ask.parentId || record.retiredAt) return { clear: true, phase: ask.phase === 'stop' ? 'stop' : ask.phase === 'check' ? 'check' : 'release', ...(ask.phase === 'stop' ? { stopped: [] } : ask.phase === 'check' ? { wouldStop: [] } : {}) } as DepartureAnswer;
  const ownerIds = ownerIdsOfSession(record.session, [ask.childId]);
  const running = runningWorkflowsOfSession(deps.store, record.session, [ask.childId]);
  const refused = workflowDepartureRefusal(record.name, running, ask.workflows, 'agent_stop');
  if (refused) return { refused };
  if (ask.phase === 'release') {
    deps.release(ownerIds);
    return { clear: true, phase: 'release' };
  }
  if (ask.phase === 'check') {
    // The mark goes on before the answer, so a start that lands while the parent runs its own checks meets it.
    deps.hold(ownerIds, ask.holdMs as number);
    return { clear: true, phase: 'check', wouldStop: running };
  }
  // stop: the parent calls it only after every check that can refuse its stop passed.
  if (!ownerIds.every((ownerId) => deps.held(ownerId))) {
    return { refused: `${record.name}'s departure check expired before the stop reached this machine, so nothing was written. Call agent_stop again.` };
  }
  const again = runningWorkflowsOfSession(deps.store, record.session, [ask.childId]);
  if (again.length) await deps.stopOwned(again.map((workflow) => workflow.id), `its owner ${record.name} was stopped`);
  deps.release(ownerIds);
  return { clear: true, phase: 'stop', stopped: again };
}
