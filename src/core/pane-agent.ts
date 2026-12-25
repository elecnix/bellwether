// What runs in the pane a session last ran in (issue #1024). herdr
// names a session only once its harness reports it, so a harness that waits at
// a startup question runs without a name, and a look for the session finds
// nothing. Every start of a session asks here about the pane its record names
// before it opens another one.
import { HerdrApiError, type HerdrClient } from './herdr-client.ts';
import { linkOf, socketOfClient } from './herdr-link.ts';
import { sessionIfWhole } from './holder.ts';
import { hostOf, LOCAL_HOST } from './machine.ts';
import { sameMachine } from './machine-identity.ts';
import { isMoving } from './move-plan.ts';
import { sameSession } from './pane-fate.ts';
import { listParents } from './registry.ts';
import { STARTUP_HOLD_MS } from './spawn.ts';
import { foregroundProgramOf, processInfoOf } from './start-check.ts';
import type { ChildRecord, ParentRecord } from './types.ts';

/** Where the pane with a recorded id is: there, under the id it has now, or gone, or unknown when herdr's answer settles neither. */
export type PanePlace = { at: 'there'; paneId: string } | { at: 'gone' } | { at: 'unknown'; why: string };

/**
 * Ask herdr where the pane with this id is. A pane somebody moves to another
 * workspace gets a new id there. `pane.list` then has only the new one, while
 * `pane.get` still finds the pane by the old one (herdr 0.9.5), so a pane
 * missing from the list proves nothing. Only `pane_not_found` says it is gone.
 */
export async function panePlace(client: HerdrClient, paneId: string, signal?: AbortSignal): Promise<PanePlace> {
  const gone = (error: unknown): boolean => error instanceof HerdrApiError && error.code === 'pane_not_found';
  try {
    // A question that fails is asked once more, since a read changes nothing.
    const pane = await client.paneGet(paneId, signal).catch((error: unknown) => (gone(error) ? Promise.reject(error) : client.paneGet(paneId, signal)));
    return { at: 'there', paneId: pane.paneId };
  } catch (error) {
    return gone(error) ? { at: 'gone' } : { at: 'unknown', why: (error as Error).message };
  }
}

/** What a start finds in the pane its session last ran in. */
export type LastPane =
  | { finds: 'free'; holds?: { paneId: string; session: string } }
  | { finds: 'session'; paneId: string }
  | { finds: 'unnamed'; paneId: string; program: string }
  | { finds: 'unknown'; why: string };

export interface LastPaneAsk {
  signal?: AbortSignal | undefined;
  /** The process of the command that asks for the start. Typed in the session's own old pane, it is that pane's foreground program while it waits. */
  commandPid?: number | undefined;
}

/** Ask herdr once more when a question fails, since a read changes nothing. An answer that the pane is gone stands. */
async function askTwice<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (paneGone(error)) throw error;
    return await ask();
  }
}

/** herdr's answer for a pane that no longer exists. */
function paneGone(error: unknown): boolean {
  return error instanceof HerdrApiError && error.code === 'pane_not_found';
}

/**
 * Look at the pane a session last ran in. It is free once it closed,
 * shows its shell, or holds a session herdr reports as another one. A program
 * herdr has no session for may be this session, still starting, so it isn't,
 * unless it is the very command that asks for the start.
 */
export async function lookAtLastPane(client: HerdrClient, recordedPane: string, session: string, { signal, commandPid }: LastPaneAsk = {}): Promise<LastPane> {
  const place = await panePlace(client, recordedPane, signal);
  if (place.at === 'gone') return { finds: 'free' };
  if (place.at === 'unknown') return { finds: 'unknown', why: place.why };
  try {
    // A harness can start or report its session between two questions, so the session is read last.
    const answer = await askTwice(() => client.request('pane.process_info', { pane_id: place.paneId }, { signal }));
    const info = processInfoOf(answer);
    if (!info) return { finds: 'unknown', why: 'herdr did not say which process has the foreground' };
    if (info.foregroundGroup === info.shellPid) return { finds: 'free' };
    // Only the group's leader counts: a harness that runs the command from its own shell tool leads the group itself.
    if (commandPid !== undefined && info.foregroundGroup === commandPid) return { finds: 'free' };
    const shown = (await askTwice(() => client.agentList(signal))).find((pane) => pane.paneId === place.paneId)?.agentSessionId;
    if (!shown) return { finds: 'unnamed', paneId: place.paneId, program: programWords(foregroundProgramOf(answer)) };
    return sameSession(shown, session) ? { finds: 'session', paneId: place.paneId } : { finds: 'free', holds: { paneId: place.paneId, session: shown } };
  } catch (error) {
    // The pane can close between the questions, and herdr then has nothing left to say about it.
    if (paneGone(error)) return { finds: 'free' };
    return { finds: 'unknown', why: (error as Error).message };
  }
}

/** The program in a pane, by its name and pid. */
function programWords(program: { pid: number; name?: string } | undefined): string {
  if (!program) return 'a program';
  return program.name ? `${program.name} (process ${program.pid})` : `a program herdr didn't name (process ${program.pid})`;
}

/**
 * Why a session must not start now, or undefined when its last pane is free.
 * The words never say that the session runs there, because herdr didn't.
 */
export async function lastPaneRefusal(client: HerdrClient, recordedPane: string | undefined, session: string, ask: LastPaneAsk = {}): Promise<string | undefined> {
  if (!recordedPane) return undefined;
  const look = await lookAtLastPane(client, recordedPane, session, ask);
  if (look.finds === 'free') return undefined;
  if (look.finds === 'session') return `session ${session} already runs in pane ${look.paneId}, so Bellwether started nothing: a second copy would share its session.`;
  if (look.finds === 'unnamed') {
    const now = look.paneId === recordedPane ? '' : ` (now ${look.paneId})`;
    return `${look.program} runs in pane ${recordedPane}${now}, where session ${session} last ran, and herdr has named no session there yet, so Bellwether started nothing. Look at it with \`herdr pane read ${look.paneId} --source visible\`: it may be this session, waiting at a question. A new start goes through once that program has quit, the pane has closed or herdr names another session there.`;
  }
  return `herdr could not say what runs in pane ${recordedPane}, where session ${session} last ran, so Bellwether started nothing: ${look.why.replace(/[.\s]+$/, '')}. Try again once herdr answers.`;
}

/** The pane that may still hold a session, by its record. After a failed start only the failure names it, and none does once that pane closed. */
export function lastPaneOf(record: ParentRecord): string | undefined {
  return record.paneId ?? record.restartFailed?.mayStillRun;
}

/** What a session's own record said when a start looked at its pane, so a failure writes only on a record nothing changed since. */
export interface LookedRecord {
  id: string;
  paneId?: string | undefined;
  disconnectedAt?: string | undefined;
  failedAt?: string | undefined;
}

/** `lastPaneRefusal` for a start that holds no record of the session: it reads the session's own records on this machine. */
export async function lookAtOwnRecords(client: HerdrClient, harness: string, session: string, signal?: AbortSignal): Promise<{ refused?: string; looked: LookedRecord[] }> {
  const looked: LookedRecord[] = [];
  for (const record of listParents()) {
    const holder = sessionIfWhole(record);
    if (holder?.harness !== harness || !sameSession(session, holder.session) || !sameMachine(record)) continue;
    const refused = await lastPaneRefusal(client, lastPaneOf(record), holder.session, { signal });
    if (refused) return { refused, looked };
    looked.push({ id: record.id, paneId: record.paneId, disconnectedAt: record.disconnectedAt, failedAt: record.restartFailed?.at });
  }
  return { looked };
}

/**
 * Why a child must not start again now, or undefined when its last pane is
 * free. After a failed start that is the pane the failure names. A child whose
 * record has it running also stays as it is while its pane holds another named
 * session, because Bellwether can't tell which of the two the child is.
 */
export async function childPaneRefusal(client: HerdrClient, child: ChildRecord, session: string, signal?: AbortSignal): Promise<string | undefined> {
  const recorded = child.restartFailed?.mayStillRun || child.paneId;
  if (!recorded) return undefined;
  const look = await lookAtLastPane(client, recorded, session, { signal });
  const now = 'paneId' in look && look.paneId !== recorded ? ` (now ${look.paneId})` : '';
  switch (look.finds) {
    case 'free':
      if (child.exitedAt || !look.holds) return undefined;
      return `herdr names session ${look.holds.session} in pane ${look.holds.paneId}, and the record of ${child.name} has it running there with session ${session}. Bellwether can't tell which of the two is this child, so it started nothing and left the record as it was.`;
    case 'session':
      return `session ${session} already runs in pane ${look.paneId}, so Bellwether started nothing: a second copy would share its session.`;
    case 'unnamed':
      return `${look.program} runs in pane ${recorded}${now}, where ${child.name} last ran, and herdr names no session there. It may be this child, so Bellwether started nothing. A new start goes through once that program has quit or the pane has closed.`;
    case 'unknown':
      return `herdr could not say what runs in pane ${recorded}, where ${child.name} last ran, so Bellwether started nothing: ${look.why.replace(/[.\s]+$/, '')}. Try again once herdr answers.`;
  }
}

/** `childPaneRefusal` for a restart, which quits the harness in the child's own pane itself: it asks only about a pane that a failed start left open. */
export async function openPaneRefusal(herdr: () => Promise<HerdrClient>, child: ChildRecord, session: string, signal?: AbortSignal): Promise<string | undefined> {
  const open = child.restartFailed?.mayStillRun;
  if (!open) return undefined;
  let client: HerdrClient;
  try {
    client = await herdr();
  } catch (error) {
    return `Bellwether could not ask herdr there about pane ${open}, which the last failed start left open: ${(error as Error).message}`;
  }
  // The start kept the child's own pane, and the restart itself quits a harness that herdr recognizes there.
  if (open === child.paneId && (await client.agentList(signal).catch(() => [])).some((pane) => pane.paneId === open && pane.agent === child.kind)) return undefined;
  return childPaneRefusal(client, child, session, signal);
}

/** How long after its start a child's pane can show its shell because the harness hasn't come up yet. */
const START_GRACE_MS = STARTUP_HOLD_MS;

/** Whether a start, a restart or a crossing of this child is under way, so its pane says nothing about its session yet. */
function betweenRuns(child: ChildRecord, now = Date.now()): boolean {
  if (child.restartInDoubt || child.adoptInDoubt || isMoving(child, now)) return true;
  if ([child.closing?.until, child.startingUntil].some((until) => until && Date.parse(until) > now)) return true;
  return now - Date.parse(child.resumedAt ?? child.startedAt) < START_GRACE_MS;
}

/** Whether a child's record says it runs though nothing does: its pane has closed, or shows its shell. Only a clear answer counts. */
async function endedUnrecorded(client: HerdrClient, parent: ParentRecord, child: ChildRecord, session: string, signal?: AbortSignal): Promise<boolean> {
  if (betweenRuns(child)) return false;
  const herdr = linkOf(child, parent);
  if (herdr && herdr !== socketOfClient(client)) return false;
  const pane = child.restartFailed?.mayStillRun || child.paneId;
  if (!pane) return true;
  const look = await lookAtLastPane(client, pane, session, { signal });
  return look.finds === 'free' && !look.holds;
}

/** A running child on this machine whose record names a session. */
export interface NamingChild {
  parent: ParentRecord;
  child: ChildRecord;
}

/**
 * The first child whose record names the session as running, in any registry
 * but `own`, and whose pane doesn't show that it ended (issue #1024). Nobody
 * records the end of a child whose parent is away, so the record alone would
 * refuse the session for good.
 */
export async function runningChildNaming(client: HerdrClient, session: string, { own, signal }: { own?: string; signal?: AbortSignal | undefined } = {}): Promise<NamingChild | undefined> {
  for (const parent of listParents()) {
    if (parent.id === own) continue;
    for (const child of parent.children) {
      if (child.exitedAt || hostOf(child) !== LOCAL_HOST || !sameSession(child.session?.value, session)) continue;
      if (!(await endedUnrecorded(client, parent, child, session, signal))) return { parent, child };
    }
  }
  return undefined;
}

/** What a start says when a running child's record names the session, which says nothing of whether the session runs (issue #1028). */
export function childNamingText({ parent, child }: NamingChild, session: string): string {
  return `the record of ${child.name} (child ${child.id}) still names session ${session}, so Bellwether did not start it without that child id. That record has the child running in pane ${child.paneId || '(none)'}, which says nothing of whether that session runs. Its parent, session ${parent.id}, acts on the child.`;
}
