// A session's own launch line, which limits what it may give a child: a
// parent's widening restart, a spawn and a resume with args all read it here
// (src/core/launch-args.ts).
import { kindOfHarness } from './harnesses/index.ts';
import { sessionIfWhole } from './holder.ts';
import { planTokens } from './launch-args.ts';
import { localParentOf } from './report.ts';
import type { ParentRecord } from './types.ts';

/**
 * The command line the session's adapter reported at its hello, or, when it
 * reported none, what Bellwether's record would launch. A session that is
 * itself a child keeps that record in its parent's registry. A session with
 * neither reads as a line with no argument, which widens nothing.
 */
export function ownLine(record: ParentRecord): { kind: string; line: readonly string[] } {
  const held = record.childId ? localParentOf(record.childId)?.child : undefined;
  // A workflow's or a job's own record holds no session, and it gives its children no arguments.
  const kind = held?.kind ?? kindOfHarness(sessionIfWhole(record)?.harness ?? 'claude-code');
  return { kind, line: record.argv ?? held?.argv ?? planTokens(kind, held?.argPlan ?? record.argPlan) };
}
