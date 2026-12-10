// A pane herdr moved gets a new id, but the processes inside keep the
// HERDR_PANE_ID they started with (issue #788). A call from such a session
// names the old id while the child's record holds the new one, and the two
// still name one herdr terminal. This module settles that before a tool
// routes the call: it asks herdr whether the caller's pane and the record's
// pane are the same terminal, and gives the call the record's current id.
import { HerdrApiError, type HerdrPane } from './herdr-client.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { paneOpened } from './incarnation.ts';
import { localParentOf } from './report.ts';
import { updateChild } from './registry.ts';
import type { CallerIdentity, ChildRecord, ParentRecord } from './types.ts';

/** The one herdr question this module asks: the pane an id resolves to now. */
export interface PaneLookup {
  paneGet(paneId: string): Promise<HerdrPane>;
}

/** The pane an id resolves to, or undefined when herdr no longer has it. */
async function paneOrNone(lookup: PaneLookup, paneId: string): Promise<HerdrPane | undefined> {
  try {
    return await lookup.paneGet(paneId);
  } catch (error) {
    if (error instanceof HerdrApiError && error.code === 'pane_not_found') return undefined;
    throw error;
  }
}

/**
 * The caller, with its pane id replaced by the one herdr reports for that
 * pane when the child's record names the same terminal. Two panes that
 * resolve to different terminals, or an id herdr cannot place, leave the
 * caller as it was, so the pane check refuses it. A record whose own id no
 * longer resolves is matched by the session herdr reports in the pane, and
 * then takes that pane's id.
 */
export async function settleCallerPane(caller: CallerIdentity, lookupFor: (child: ChildRecord, parent: ParentRecord) => Promise<PaneLookup | undefined>): Promise<CallerIdentity> {
  if (!caller.childId || !caller.paneId) return caller;
  const found = localParentOf(caller.childId);
  if (!found) return caller;
  const { parent, child } = found;
  if (hostOf(child) !== LOCAL_HOST || !child.paneId || child.paneId === caller.paneId) return caller;
  // Pane ids repeat across herdr sessions, so only the child's own herdr answers.
  const lookup = await lookupFor(child, parent).catch(() => undefined);
  if (!lookup) return caller;
  const mine = await paneOrNone(lookup, caller.paneId).catch(() => undefined);
  if (!mine) return caller;
  const recorded = await paneOrNone(lookup, child.paneId).catch(() => undefined);
  const same = recorded ? recorded.terminalId === mine.terminalId : mine.agentSessionId !== undefined && mine.agentSessionId === child.session?.value;
  if (!same) return caller;
  if (mine.paneId !== child.paneId) {
    const was = child.paneId;
    updateChild(parent.id, child.id, (entry) => {
      if (entry.paneId === was) paneOpened(entry, { paneId: mine.paneId, tabId: mine.tabId });
    });
  }
  return { ...caller, paneId: mine.paneId };
}
