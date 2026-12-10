// The far side of a parent's agent_stop of a child on this machine (issue #717).
// A workflow stays on its owner's machine, so the workflows a far child owns are
// in this daemon's store, and the parent's daemon cannot list or stop them. Before
// agent_stop closes anything there, the parent asks this daemon one question, the
// departure check, which runs the checks a local agent_stop runs: it refuses when
// the child owns running workflows and the caller named no disposition, and it
// stops them when the caller named `stop`. A clear answer also holds the owner
// for a bounded time, so no workflow starts between the answer and the tab's end.
import { ownerIdsOfSession, runningWorkflowsOfSession, workflowDepartureRefusal, type DepartureAnswer, type DepartureAsk } from '../core/workflow-departure.ts';
import type { RelayRecord } from '../core/relay-records.ts';
import type { Store } from '../core/store/interface.ts';

/** How long a clear answer holds the owner: a stop closes the tab at once, so two minutes is generous, and a stop that fails later leaves nothing held. */
export const FAR_DEPARTURE_HOLD_MS = 120_000;

/** What the check needs of the daemon. */
export interface DepartureDeps {
  store: Store;
  relayRecord(childId: string): RelayRecord | undefined;
  /** Stop the workflows by id, each with its steps. */
  stopOwned(ids: readonly string[], reason: string): Promise<void>;
  /** Hold the owners for a bounded time, so no workflow starts for them. */
  hold(ownerIds: readonly string[], ms: number): void;
}

export async function answerDeparture(deps: DepartureDeps, ask: DepartureAsk): Promise<DepartureAnswer> {
  const record = deps.relayRecord(ask.childId);
  if (!record || record.parentId !== ask.parentId || record.retiredAt) return { clear: true, stopped: [] };
  const running = runningWorkflowsOfSession(deps.store, record.session, [ask.childId]);
  const refused = workflowDepartureRefusal(record.name, running, ask.workflows, 'agent_stop');
  if (refused) return { refused };
  const ownerIds = ownerIdsOfSession(record.session, [ask.childId]);
  // Held before the stop, so a start that lands while the workflows stop is refused too.
  deps.hold(ownerIds, FAR_DEPARTURE_HOLD_MS);
  if (running.length) await deps.stopOwned(running.map((workflow) => workflow.id), `its owner ${record.name} was stopped`);
  return { clear: true, stopped: running };
}
