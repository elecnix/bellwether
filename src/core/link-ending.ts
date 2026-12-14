// How a parent's daemon stands with one machine, in the words a person reads
// (issue #432). A connection ends one of two ways: it failed, or it stopped
// because the far end closed it, which is what a daemon draining for an
// upgrade does. The relay record keeps the two in different fields, so a
// machine that works never reads as one that fails, and `last error` names a
// fault only. The phrases live here, so doctor, agent_list, the watcher's
// warning and the topology all word one ending the same way.
import type { RelayHostState } from './types.ts';

/** What a link keeps about how it last ended: a failure, or a stop with its time. */
export type LinkEnding = Pick<RelayHostState, 'lastError' | 'lastStoppedAt' | 'lastStopReason'>;

/** One ending, in the words a person reads. */
export interface Ending {
  /** True when the connection stopped rather than failed: nothing is wrong with that machine. */
  stopped: boolean;
  /** The failure, or the time and reason of the stop. */
  text: string;
}

/**
 * How a link last ended, or undefined when no attempt has finished yet. The
 * failure leads, because it is what a person must act on; the stop follows,
 * and reads as a stop with its time.
 */
export function endingOf(state: LinkEnding): Ending | undefined {
  if (state.lastError) return { stopped: false, text: state.lastError };
  if (!state.lastStoppedAt) return undefined;
  return { stopped: true, text: `stopped at ${state.lastStoppedAt}${state.lastStopReason ? ` (${state.lastStopReason})` : ''}` };
}

/**
 * A link the daemon closed because no live work needed it, as doctor's info
 * line words it: when and why it closed, then the last connection and drain,
 * which stay true after the close (issue #699).
 */
export function describeClosedLink(state: Pick<RelayHostState, 'since' | 'closedAt' | 'closedReason' | 'lastConnectedAt' | 'lastDrainAt'>): string {
  const heard = state.lastConnectedAt ? `last connected ${state.lastConnectedAt}` : 'never connected';
  return `closed at ${state.closedAt ?? state.since}, ${state.closedReason ?? 'no live work'}; ${heard}, ${state.lastDrainAt ? `last drain ${state.lastDrainAt}` : 'not drained yet'}`;
}
