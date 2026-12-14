// What the reply to a retirement or a stop says about the jobs that will bring
// the leaving agent back (issue #809). Neither act is refused: the flag exists
// for the stop nobody planned.
import type { Store } from './store/interface.ts';

export interface Leaving {
  childId?: string;
  /** The harness session, which names a session that is no Bellwether child. */
  session?: string;
}

/** A sentence naming each `respawn` job whose current agent leaves, or nothing. */
export function respawnLine(store: Store, leaving: Leaving): string {
  const jobs = store.jobs().filter((job) => job.state !== 'ended' && job.respawn && job.current && (job.current.childId === leaving.childId || (job.current.root === true && leaving.session !== undefined && job.self?.session === leaving.session)));
  if (!jobs.length) return '';
  const names = jobs.map((job) => `${job.name} (next due ${job.nextDueAt})`).join(', ');
  return `The scheduled job${jobs.length === 1 ? '' : 's'} ${names} ${jobs.length === 1 ? 'has' : 'have'} respawn, so a replacement starts at the next tick. End ${jobs.length === 1 ? 'it' : 'them'} with cron_remove first when nothing should come back.`;
}
