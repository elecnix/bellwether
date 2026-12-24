// What a failed start leaves on a root session's own record: the one writer of
// the pane its harness may still run in, for a restart, a `bellwether resume`
// and a start as somebody's child (issue #1024). `lastPaneOf` in pane-agent.ts
// reads it before the next start. A child's record gets the same from
// `runFailedToStart` in incarnation.ts.
import { mutateParent } from './registry.ts';
import type { LookedRecord } from './pane-agent.ts';
import type { ParentRecord, RestartFailure } from './types.ts';

/** Write a root session's failed start. The pane it had before has closed or was found free, so the record names it no longer. */
export function rootStartFailed(parentRecord: ParentRecord, failure: RestartFailure, leftPane?: string): void {
  delete parentRecord.paneId;
  parentRecord.restartFailed = { ...failure, ...(leftPane ? { mayStillRun: leftPane } : {}) };
}

/**
 * A start of a root session as somebody's child failed and left its pane open.
 * The child record goes, so the session's own records take the pane. A record
 * that changed since the look keeps what it says, because the session came
 * back or another start wrote it.
 */
export function childStartLeftPane(looked: readonly LookedRecord[], failure: Omit<RestartFailure, 'oldPane' | 'reopen'>, leftPane: string): void {
  for (const before of looked) {
    mutateParent(before.id, (parentRecord) => {
      if (parentRecord.paneId !== before.paneId || parentRecord.disconnectedAt !== before.disconnectedAt || parentRecord.restartFailed?.at !== before.failedAt || parentRecord.releasedAt) return;
      rootStartFailed(parentRecord, { ...failure, oldPane: parentRecord.paneId ?? parentRecord.restartFailed?.oldPane ?? '', reopen: `\`bellwether resume ${parentRecord.id}\``, start: true }, leftPane);
    });
  }
}

/**
 * A service starts for a root session. Its restart failure is over, since the
 * session came back by hand, unless it left the session a notice, which the
 * session's read clears, or an open pane. A service also starts without a
 * hello, for a scheduled job, so only the session's own hello settles that one.
 */
export function failureSettles(parentRecord: ParentRecord, by: 'service' | 'hello'): void {
  if (!parentRecord.restartFailed || parentRecord.restartNotice) return;
  if (by === 'service' && parentRecord.restartFailed.mayStillRun) return;
  delete parentRecord.restartFailed;
}
