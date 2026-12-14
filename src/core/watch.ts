// The watch thresholds: how closely the watcher follows one child. A parent
// sets them at a spawn or an adoption, and changes them on a live child with
// the watch field of agent_patch. The child record keeps them, the classifier reads them on its
// next pass, and nothing restarts.
//
// A turn end is not one of these. The idle event already fires on herdr's own
// turn signal about five seconds after each turn ends, so a parent that wants
// to hear every turn end has it, and these thresholds change nothing about
// that. They are the backstops for the turns that raise no event: stuck for a
// child that went quiet in the middle of a turn, and inactive for a child
// whose screen moved in no way at all.
import { MAX_INACTIVE_MS, MIN_INACTIVE_MS, inactiveMsOf, resolveInactiveMs } from './inactivity.ts';
import { updateChild } from './registry.ts';
import type { ChildRecord } from './types.ts';
import { AGENT_PATCH_TOOL } from './tool-names.ts';

/** The tool, and its field, a parent calls to change a live child's thresholds. */
export const WATCH_FIELD = `${AGENT_PATCH_TOOL} watch`;

/** How long a working child may be quiet before it counts as stuck, when nothing set a threshold. */
export const DEFAULT_STUCK_MS = 10 * 60_000;

/** The shortest stuck threshold: a zero would fire on every pass. There is no way to switch it off. */
export const MIN_STUCK_MS = 1_000;

/**
 * Turn a call's minutes into a stored stuck threshold. Leaving the value out
 * gives undefined, so the child keeps whichever threshold it has. A zero,
 * negative or tiny value is clamped to the floor, and nothing yields no
 * threshold at all: a parent is always told eventually.
 */
export function resolveStuckMs(minutes: number): number {
  return Math.max(MIN_STUCK_MS, Math.round(minutes * 60_000));
}

/** The stuck threshold a child's record asks for, bounded again on read as the inactivity one is. */
export function stuckMsOf(child: Pick<ChildRecord, 'stuckMs'>): number {
  const stored = child.stuckMs;
  if (stored === undefined || !Number.isFinite(stored)) return DEFAULT_STUCK_MS;
  return Math.max(MIN_STUCK_MS, stored);
}

/** The thresholds a child's record holds, in the words the tools use. */
export function formatThreshold(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000} min`;
  return `${Math.round(ms / 1_000)} s`;
}

export function watchLine(child: Pick<ChildRecord, 'stuckMs' | 'inactiveMs'>): string {
  return `stuck after ${formatThreshold(stuckMsOf(child))}, inactive after ${formatThreshold(inactiveMsOf(child))}`;
}

/** Whether a child's thresholds differ from the defaults, so a list names it. */
export function watchedClosely(child: ChildRecord): boolean {
  return child.stuckMs !== undefined || (child.inactiveMs !== undefined && inactiveMsOf(child) !== inactiveMsOf({}));
}

/**
 * The children a parent changed the thresholds of, one line each, for
 * agent_list. A child at the defaults is left out: a list of every child at
 * five minutes would bury the ones a parent is watching closely.
 */
export function describeWatch(children: readonly ChildRecord[]): string[] {
  return children.filter(watchedClosely).map((child) => `${child.name}: ${watchLine(child)}${child.exitedAt ? ', kept for when it runs again' : ''}.`);
}

/**
 * A number of minutes from a call: undefined when the call left it out, which
 * keeps the threshold, and null when the call cleared it, which restores the
 * default. Anything else is refused.
 */
function minutesArg(args: Record<string, unknown>, name: string): number | null | undefined {
  const value = args[name];
  if (value === undefined || value === null) return value;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${WATCH_FIELD} takes ${name} as a finite number of minutes, or null for the default, and got ${JSON.stringify(value)}. Nothing changed.`);
  }
  return value;
}

/** Refuse a threshold that is not a number of minutes, before anything is written. */
export function checkWatch(args: Record<string, unknown>): void {
  minutesArg(args, 'stuck_minutes');
  minutesArg(args, 'inactive_minutes');
}

/**
 * Change one child's thresholds, and say what they are now. A value the
 * record cannot hold is clamped to its bound, and the reply states the bound
 * that held, so a parent that asked for nothing hears that it still gets told.
 * A call with no threshold changes nothing and reports the current ones, and
 * a threshold sent as null goes back to its default.
 */
export function changeWatch(parentId: string, child: ChildRecord, args: Record<string, unknown>): string {
  const stuckAsked = minutesArg(args, 'stuck_minutes');
  const inactiveAsked = minutesArg(args, 'inactive_minutes');
  const notes: string[] = [];
  const was = watchLine(child);
  let stuckMs = child.stuckMs;
  let inactiveMs = child.inactiveMs;
  if (stuckAsked === null) stuckMs = undefined;
  else if (stuckAsked !== undefined) {
    const wanted = Math.round(stuckAsked * 60_000);
    stuckMs = resolveStuckMs(stuckAsked);
    if (wanted < MIN_STUCK_MS) notes.push(`stuck_minutes has a floor of ${formatThreshold(MIN_STUCK_MS)}, so a child that goes quiet is reported once it has been quiet that long. It cannot be turned off.`);
  }
  if (inactiveAsked === null) inactiveMs = undefined;
  else if (inactiveAsked !== undefined) {
    const wanted = Math.round(inactiveAsked * 60_000);
    inactiveMs = resolveInactiveMs(inactiveAsked);
    if (wanted < MIN_INACTIVE_MS) notes.push(`inactive_minutes has a floor of ${formatThreshold(MIN_INACTIVE_MS)}, so you are told at that point however low the value, and nothing turns the notice off.`);
    if (wanted > MAX_INACTIVE_MS) notes.push(`inactive_minutes is capped at ${formatThreshold(MAX_INACTIVE_MS)}, so a child that shows no activity is reported after that.`);
  }
  const changed = stuckMs !== child.stuckMs || inactiveMs !== child.inactiveMs;
  if (changed) {
    updateChild(parentId, child.id, (entry) => {
      if (stuckMs === undefined) delete entry.stuckMs;
      else entry.stuckMs = stuckMs;
      if (inactiveMs === undefined) delete entry.inactiveMs;
      else entry.inactiveMs = inactiveMs;
    });
  }
  const now = watchLine({ stuckMs, inactiveMs });
  const head = changed
    ? `${child.name} is now watched with ${now}. It was ${was}. The thresholds are on the child's record, so the next watcher pass reads them and a daemon that starts again keeps them; nothing restarts.`
    : `${child.name} is watched with ${now}. Nothing changed: pass stuck_minutes or inactive_minutes in the watch field to change them, or null to restore a default.`;
  const stopped = child.exitedAt ? ` ${child.name} exited, so the thresholds apply when it runs again.` : '';
  return [head + stopped, ...notes].join('\n');
}
