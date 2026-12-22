// Two records of one parent for one session in one pane. Each is a holder of
// the pane, so every act on it is refused and doctor fails its authority check,
// although no two parents disagree. Before 0.1.46 an adoption passed over a
// child this parent had spawned or relaunched and made a second record, and a
// restart of the first one then moved it onto the second one's pane.
//
// The daemon joins such a pair at its start, and a restart joins the pair it
// would otherwise make. Only one parent's own records are joined, both live, on
// this machine, in one pane, on one session. Two parents that hold one pane
// still disagree, and src/core/authority.ts still refuses to pick one.
//
// The record that stays is the one whose id the running harness carries: the
// last one Bellwether launched. With no launch on either, it is the older one,
// which has the longer history. It takes what the other one holds that nobody
// has read: messages, briefs, events, reports and answered dialogs, and the
// jobs and watches that name the other id.
//
// The order makes a crash safe. The record write that drops the other child is
// last, so a daemon that stops before it finds the pair again at its next start.
import fs from 'node:fs';
import { lastCarriedId } from './authority.ts';
import { briefsOf } from './brief-history.ts';
import { deliveryJoined } from './delivery.ts';
import { hostOf, LOCAL_HOST } from './machine.ts';
import { sameSession } from './pane-fate.ts';
import { promptPath } from './paths.ts';
import { listParents, mutateParent, readParent } from './registry.ts';
import { retirementPending } from './retire.ts';
import { jobsFollow } from './schedules.ts';
import { secretLedger } from './secrets.ts';
import { store } from './store/index.ts';
import type { ChildBrief, ChildRecord, ParentRecord } from './types.ts';
import { watchesFollow } from './watches.ts';

/** Whether two records of one parent stand for one run: both live here, in one pane, on one session. */
export function sameRun(a: ChildRecord, b: ChildRecord): boolean {
  if (a.id === b.id || a.exitedAt || b.exitedAt || a.replacedBy || b.replacedBy) return false;
  if (hostOf(a) !== LOCAL_HOST || hostOf(b) !== LOCAL_HOST) return false;
  return Boolean(a.paneId) && a.paneId === b.paneId && sameSession(a.session?.value, b.session?.value ?? '');
}

/** The record of a pair that stays, then the one that goes. */
export function whichStays(a: ChildRecord, b: ChildRecord): [ChildRecord, ChildRecord] {
  const at = (child: ChildRecord): number => Date.parse(lastCarriedId(child) ?? '') || 0;
  if (at(a) !== at(b)) return at(a) > at(b) ? [a, b] : [b, a];
  return Date.parse(b.startedAt) < Date.parse(a.startedAt) ? [b, a] : [a, b];
}

/** What an act in progress on either record still needs, which a join would lose. */
export function joinRefusal(stays: ChildRecord, goes: ChildRecord, now = Date.now()): string | undefined {
  for (const child of [stays, goes]) if (child.moving) return `${child.name} (child ${child.id}) is crossing to another machine`;
  const who = `${goes.name} (child ${goes.id})`;
  if (goes.teleportRequest) return `${who} waits on a teleport`;
  if (goes.restartRequestedAt && !(goes.restartedAt && goes.restartedAt >= goes.restartRequestedAt)) return `${who} waits on a restart`;
  if (retirementPending(goes)) return `${who} waits on its retirement`;
  if (secretLedger(goes).grants.some((grant) => !grant.revokedAt && !grant.failed && Date.parse(grant.until) > now)) return `${who} holds a live secret grant`;
  return undefined;
}

/** The briefs of the record that goes, numbered after the ones that stay, each with its text under the child that stays. */
function carriedBriefs(stays: ChildRecord, goes: ChildRecord): { briefs: ChildBrief[]; numbers: Map<number, number> } {
  const own = briefsOf(stays);
  const numbers = new Map<number, number>();
  let last = Math.max(0, ...own.map((brief) => brief.n));
  const briefs = briefsOf(goes).map((brief) => {
    const n = ++last;
    numbers.set(brief.n, n);
    const file = promptPath(stays.id, n);
    if (!fs.existsSync(brief.file)) return { ...brief, n };
    fs.copyFileSync(brief.file, file);
    fs.chmodSync(file, 0o600);
    return { ...brief, n, file };
  });
  return { briefs, numbers };
}

/** Reports nobody read yet reach a child by its id, then by its name: one that names neither of the staying child's goes again under its id. */
function carryReports(parent: ParentRecord, stays: ChildRecord, goes: ChildRecord): void {
  if (stays.name === goes.name) return;
  for (const report of store().reportsSince(parent.id, store().reportCursor(parent.id))?.reports ?? []) {
    if (report.childId !== goes.id || report.peer || report.gift) continue;
    const { seq, ...rest } = report;
    store().appendReport({ ...rest, childId: stays.id, childName: stays.name, receipt: `joined-${seq}-${goes.id}` });
  }
}

/** Join one record into another of the same parent. Returns the reason when an act in progress forbids it, with nothing written. */
export function joinDuplicate(parentId: string, staysId: string, goesId: string, log?: (message: string) => void): string | undefined {
  const parent = readParent(parentId);
  const stays = parent?.children.find((entry) => entry.id === staysId);
  const goes = parent?.children.find((entry) => entry.id === goesId);
  if (!parent || !stays || !goes) return `the registry of ${parentId} no longer holds both records`;
  if (!sameRun(stays, goes)) return `children ${staysId} and ${goesId} do not stand for one session in one pane`;
  const refused = joinRefusal(stays, goes);
  if (refused) return refused;
  const { briefs, numbers } = carriedBriefs(stays, goes);
  carryReports(parent, stays, goes);
  store().readdressOutbox(parentId, goesId, { id: stays.id, name: stays.name });
  jobsFollow(store(), goesId, stays.id);
  watchesFollow(store(), goesId, stays.id);
  mutateParent(parentId, (kept) => {
    const entry = kept.children.find((each) => each.id === staysId);
    const gone = kept.children.find((each) => each.id === goesId);
    if (!entry || !gone) return;
    deliveryJoined(entry, gone, briefs, numbers);
    if (gone.lastReport && (!entry.lastReport || gone.lastReport.at > entry.lastReport.at)) entry.lastReport = gone.lastReport;
    if (gone.decisions?.length) entry.decisions = [...(entry.decisions ?? []), ...gone.decisions].sort((a, b) => a.at.localeCompare(b.at));
    if (gone.depthRequests?.length) entry.depthRequests = [...(entry.depthRequests ?? []), ...gone.depthRequests];
    if (gone.departures?.length) entry.departures = [...(entry.departures ?? []), ...gone.departures];
    kept.children = kept.children.filter((each) => each.id !== goesId);
  });
  log?.(`duplicates: parent ${parentId} held session ${stays.session?.value} in pane ${stays.paneId} under two records; child ${goesId} (${goes.name}) joined child ${staysId} (${stays.name}), with its unread messages, briefs and events`);
  return undefined;
}

/** Join every pair the registries on this machine hold, at the daemon's start, before any service reads them. */
export function joinDuplicates(log?: (message: string) => void): number {
  let joined = 0;
  for (const { id } of listParents()) {
    const left = new Set<string>();
    for (;;) {
      const children = readParent(id)?.children ?? [];
      const pair = children.flatMap((a, index) => children.slice(index + 1).filter((b) => sameRun(a, b)).map((b) => whichStays(a, b))).find(([stays, goes]) => !left.has(`${stays.id} ${goes.id}`));
      if (!pair) break;
      const [stays, goes] = pair;
      const refused = joinDuplicate(id, stays.id, goes.id, log);
      if (!refused) joined += 1;
      else {
        left.add(`${stays.id} ${goes.id}`);
        log?.(`duplicates: child ${goes.id} was not joined into child ${stays.id} of parent ${id}: ${refused}. The next daemon start tries again`);
      }
    }
  }
  return joined;
}
