// What a child's turns leave on its record: when its status last changed and
// when it was last busy, the number herdr gave its last finished turn and the
// pane that turn ran in, the turn the parent last heard about, the
// conversation file a reader opens, and the Bellwether tools its harness
// loads (step 6 of docs/design-matrix.md). This module is the only writer of
// those fields. Every other module reads them and changes them only through
// the transitions below. `test/unit/turn-owner.test.ts` fails on a write
// anywhere else, and `ChildRecord` declares each field `readonly`, so the
// typecheck fails on a write through any alias too.
//
// The rule this module holds: a pane a child crossed into starts fresh, and
// nothing there counts as a turn until the child works there (issue #271).
// herdr numbers turns per pane, so a turn number means nothing without its
// pane: `completionPane` names the pane `completionSeq` came from,
// `turnNotified` names the pane of the turn the parent heard about, and
// `turnBaseline` says where counting starts in a pane the child crossed into
// before it finished a turn there. The classifier reads them with `seqHere`
// and `seedFor`.
//
// The fields stay flat on the child record, where older daemons that take
// over the same registry read them.
//
//   field                means                                  set by                         cleared by
//   statusChangedAt      when lastStatus last changed           firstTurn, statusChanged       never
//   lastBusyAt           when the child last showed activity    firstTurn, busyAt, turnNumbered never
//                                                               given a time
//   completionSeq        herdr's number for the last turn       firstTurn, turnNumbered,       never
//                        that finished                          turnsAlreadyDone
//   completionPane       the pane that numbered it              turnNumbered                   never
//   stateChangeSeq       herdr's number for the last status     stateSeqSeen                   stateSeqSeen without one
//                        change
//   turnNotified         the last turn the parent heard about,  firstTurn, turnsAlreadyDone,   turnTold, when no turn was told
//                        with its pane                          turnTold
//   turnBaseline         where counting starts in a pane the    turnTold                       turnTold, once a turn there is told
//                        child crossed into
//   inactiveNotifiedFor  the quiet period the inactivity        inactiveNoticed                never
//                        notice went out for
//   inactiveNotices      how many inactivity notices that       inactiveNoticed                never
//                        quiet period has sent
//   inactiveKind        the clock those notices count from     inactiveNoticed                never
//   transcript           the conversation file on this          firstTurn, transcriptFound     transcriptLeft
//                        machine
//   handle               the signing handle injected at the      firstTurn, transcriptFound     never
//                        transcript's start (issue #798)
//   transcriptMissing    why there is none yet                  firstTurn, transcriptFound     transcriptFound with a path,
//                                                                                              transcriptLeft
//   toolSource           which Bellwether tools the child's     toolsChosen                    never
//                        harness loads, from its launch
//   turnFailed           the last turn that ended on a provider  turnFailed                     never
//                        or authentication error, as its
//                        transcript recorded it
//   stuckCall            the tool call the last stuck event     stuckCallTold                  never
//                        named (issue #693)
//   judgedFar            the pane the child's own machine        judgedFarFrom, judgedFarEnded  never; it counts only
//                        judges it in, with its epoch (#693)                                    while it names the pane
//   farReleased          the highest epoch that machine          judgedFarEnded                 never
//                        handed judging back in
//
// Which path calls which transition:
//
//   spawn.ts            firstTurn, toolsChosen, transcriptFound, statusChanged, busyAt
//   resume.ts           firstTurn, statusChanged, busyAt, toolsChosen, transcriptFound
//   restart.ts          firstTurn (a far restart's record), statusChanged, busyAt, toolsChosen,
//                       transcriptFound
//   adopt.ts            firstTurn, statusChanged, busyAt, turnsAlreadyDone (backInPane)
//   teleport.ts         statusChanged
//   carry.ts            transcriptLeft: the file belongs to the source machine
//   recover-crossing.ts transcriptLeft, transcriptFound
//   watcher.ts          statusChanged, busyAt, turnNumbered, stateSeqSeen, turnTold, inactiveNoticed,
//                       transcriptFound, stuckCallTold, judgedFarFrom, judgedFarEnded
//   tools.ts            transcriptFound
//   free.ts             firstTurn
import { harnessNamed } from './harnesses/index.ts';
import type { ToolSource } from './tool-source.ts';
import type { TurnError } from './transcript.ts';
import type { ChildRecord } from './types.ts';

/** The fields this module owns, which the ownership gate reads. */
export const TURN_FIELDS = ['statusChangedAt', 'lastBusyAt', 'completionSeq', 'completionPane', 'stateChangeSeq', 'turnNotified', 'turnBaseline', 'inactiveNotifiedFor', 'inactiveNotices', 'inactiveKind', 'transcript', 'handle', 'transcriptMissing', 'toolSource', 'turnFailed', 'stuckCall', 'judgedFar', 'farReleased'] as const;
export type TurnField = (typeof TURN_FIELDS)[number];

type Writable = { -readonly [K in TurnField]: ChildRecord[K] };
function writable(record: ChildRecord): Writable {
  return record as unknown as Writable;
}

/** What a look for a session's conversation file found: its path, or why there is none. */
export interface Found {
  path?: string | undefined;
  missing?: string | undefined;
}

/**
 * The turn fields of a new record. An adopted pane's finished turns are not
 * news, so `done` marks the last of them told, and the first event is the
 * end of the next turn, as for a spawned child.
 */
export function firstTurn(start: { at: string; transcript?: Found | undefined; done?: { paneId: string; seq: number | undefined }; signingHandle?: (file: string) => string | undefined }): Pick<ChildRecord, TurnField> {
  const seq = start.done?.seq;
  const handle = start.transcript?.path && start.signingHandle ? start.signingHandle(start.transcript.path) : undefined;
  return {
    statusChangedAt: start.at,
    lastBusyAt: start.at,
    ...(seq === undefined ? {} : { completionSeq: seq, turnNotified: { paneId: start.done?.paneId ?? '', seq } }),
    ...(start.transcript?.path ? { transcript: start.transcript.path } : start.transcript?.missing ? { transcriptMissing: start.transcript.missing } : {}),
    ...(handle ? { handle } : {}),
  };
}

/** The status on the record changed at `at`. */
export function statusChanged(record: ChildRecord, at: string): void {
  writable(record).statusChangedAt = at;
}

/** The child showed activity at `at`: a turn, a report, or a change in its conversation or screen. */
export function busyAt(record: ChildRecord, at: string): void {
  writable(record).lastBusyAt = at;
}

/**
 * herdr numbered a finished turn in the pane the record names. With `at`,
 * the turn counts as activity too.
 */
export function turnNumbered(record: ChildRecord, seq: number, at?: string): void {
  const entry = writable(record);
  entry.completionSeq = seq;
  entry.completionPane = record.paneId;
  if (at) entry.lastBusyAt = at;
}

/**
 * The turns a pane finished before this parent watched it, as at an
 * adoption or an adopted session's return to its pane: the last of them is
 * told, so it is never announced.
 */
export function turnsAlreadyDone(record: ChildRecord, seq: number | undefined): void {
  if (seq === undefined) return;
  const entry = writable(record);
  entry.completionSeq = seq;
  entry.turnNotified = { paneId: record.paneId, seq };
}

/** herdr's number for the status change on the record, or none when the event carried none. */
export function stateSeqSeen(record: ChildRecord, seq: number | undefined): void {
  if (seq === undefined) delete writable(record).stateChangeSeq;
  else writable(record).stateChangeSeq = seq;
}

/**
 * What the parent has heard about the child's turns in `paneId`, from the
 * watcher's classifier state. In a pane the child crossed into, the record
 * keeps where counting starts until a turn there is told (issue #271).
 */
export function turnTold(record: ChildRecord, paneId: string, told: { crossing: boolean; seq: number | undefined; baseline: ChildRecord['turnBaseline'] }): void {
  const entry = writable(record);
  if (told.crossing) {
    if (told.seq !== undefined) entry.turnNotified = { paneId, seq: told.seq };
    if (told.baseline) entry.turnBaseline = told.baseline;
    else delete entry.turnBaseline;
    return;
  }
  if (told.seq === undefined) {
    delete entry.turnNotified;
    return;
  }
  entry.turnNotified = { paneId, seq: told.seq };
  delete entry.turnBaseline;
}

/** A copy of what another record says was told, for a watcher that holds the record in memory. */
export function toldAs(record: ChildRecord, source: Pick<ChildRecord, 'turnNotified' | 'turnBaseline'> | undefined): void {
  const entry = writable(record);
  entry.turnNotified = source?.turnNotified;
  entry.turnBaseline = source?.turnBaseline;
}

/**
 * An inactivity notice went out for the quiet period that started at `since`,
 * which has now sent `notices` of them, on the `kind` of clock. Written before
 * the notice is offered, so a daemon that starts again cannot send the same
 * one twice.
 */
export function inactiveNoticed(record: ChildRecord, since: string, notices: number, kind: 'activity' | 'call'): void {
  const entry = writable(record);
  entry.inactiveNotifiedFor = since;
  entry.inactiveNotices = notices;
  entry.inactiveKind = kind;
}

/**
 * A look for the conversation file of the run's session on this machine. A
 * path replaces any reason. Without one, a record that already holds a file
 * of the same session keeps it, and a record without one says why. With
 * `newSession`, the file the record holds belongs to the session before, so
 * the reason goes on beside it until the new file appears.
 */
export function transcriptFound(record: ChildRecord, found: Found, newSession = false): void {
  const entry = writable(record);
  if (newSession) delete entry.handle;
  if (found.path) {
    entry.transcript = found.path;
    const handle = (!newSession && record.handle) || harnessNamed(record.harness)?.conversation.signingHandle?.(found.path);
    if (handle) entry.handle = handle;
    delete entry.transcriptMissing;
  } else if (record.transcript && !newSession) delete entry.transcriptMissing;
  else if (found.missing) entry.transcriptMissing = found.missing;
}

/** The run left this machine, so its conversation file is on another disk. */
export function transcriptLeft(record: ChildRecord): void {
  const entry = writable(record);
  delete entry.transcript;
  delete entry.transcriptMissing;
}

/**
 * The last turn of the child ended on an error its provider returned. The
 * watcher writes it when it reads the failed turn from the transcript, before
 * the idle event that carries it, so `agent_list` never calls such a child
 * healthy (#401). A later turn that finishes says nothing here: the record
 * keeps what went wrong last.
 */
export function turnFailed(record: ChildRecord, failure: TurnError | undefined): void {
  const entry = writable(record);
  if (failure) entry.turnFailed = failure;
  else delete entry.turnFailed;
}

/**
 * A stuck event named the tool call `id`. Written before the event is offered,
 * so a daemon that starts again does not tell the same call twice (issue #693).
 */
export function stuckCallTold(record: ChildRecord, id: string): void {
  writable(record).stuckCall = id;
}

/**
 * The child's own machine said it judges the child in `paneId` (issue #693),
 * counting after turn `after`. The record keeps the pane, so a child that runs in another pane later is
 * judged here again until that machine says so for the new one.
 */
export function judgedFarFrom(record: ChildRecord, paneId: string, at: string, after: number | undefined, epoch: number, covers?: ('blocked' | 'exited')[]): void {
  writable(record).judgedFar = { paneId, since: at, ...(after === undefined ? {} : { after }), epoch, ...(covers?.length ? { covers } : {}) };
}

/**
 * The child's own machine handed judging back for `epoch` (issue #693): the
 * parent judges the child again from its next turn, unless it already holds
 * a later epoch, and an announcement from this epoch takes nothing back.
 */
export function judgedFarEnded(record: ChildRecord, epoch: number): void {
  const entry = writable(record);
  if (entry.judgedFar && (entry.judgedFar.epoch ?? 1) <= epoch) delete entry.judgedFar;
  entry.farReleased = Math.max(entry.farReleased ?? 0, epoch);
}

/** The Bellwether tools a launch gives the child's harness, as `tool-source.ts` chose them. */
export function toolsChosen(record: ChildRecord, source: ToolSource | undefined): void {
  if (source) writable(record).toolSource = source;
}
