// A live child that cannot report (issue #552). A daemon restart can leave a
// child whose adapter predates the new daemon, so its hello is refused, or
// whose Bellwether server never says hello again, so no connection of its
// session offers parent_report. Its parent then sees silence that looks like a
// child with nothing to say. The daemon judges each child once a grace has
// passed, writes the finding on the record and in the parent's spool, and the
// parent hears it once per run. These are the pure parts: which child the
// daemon judges, and the words the parent, the child and doctor read.
import { heldByAdoption } from './authority.ts';
import { harnessFor } from './harnesses/index.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { isMoving } from './move-plan.ts';
import type { ChildMute, ChildRecord } from './types.ts';

/**
 * How long after a daemon starts, or after a child's connection is refused
 * or closes, the daemon waits before it calls the child mute. A session's
 * adapter reconnects within seconds of a daemon start, and a restarted
 * harness starts its server within its first seconds, so a minute leaves
 * neither case looking mute.
 */
export const MUTE_GRACE_MS = 60_000;

/**
 * Whether the daemon judges this child now: a child on this machine that has
 * not exited, whose harness reports through a Bellwether adapter, and that no
 * start, restart, crossing or known missing adapter explains. An adopted child
 * that held no adapter from the start carries `noAdapter`, which its parent
 * already read at the adoption (issue #149). A child whose harness starts its
 * server on demand is never judged by its connections.
 */
export function judgedForMute(child: ChildRecord, now: number): 'judge' | 'later' | 'skip' {
  if (child.exitedAt || child.mute || hostOf(child) !== LOCAL_HOST) return 'skip';
  if (child.noAdapter && heldByAdoption(child)) return 'skip';
  const reports = harnessFor(child.kind)?.reports;
  if (!reports || reports.via === 'none') return 'skip';
  // A harness that starts the child's server only for a tool call leaves no
  // connection between calls, so the absence of one says nothing: its tools,
  // parent_report among them, were listed when the session was created, and a
  // failed start of the server shows in that call's own answer (docs/pest.md).
  if (harnessFor(child.kind)?.runs?.adapter === 'on-demand') return 'skip';
  const starting = child.startingUntil !== undefined && Date.parse(child.startingUntil) > now;
  if (starting || child.closing || child.restartRequestedAt || isMoving(child, now)) return 'later';
  return 'judge';
}

/** The text a parent reads once, naming the child and what it lost. */
export function muteText(child: Pick<ChildRecord, 'id' | 'name'>, mute: ChildMute, typedOnly: boolean): string {
  const lost = mute.lost.length ? mute.lost.join(', ') : 'parent_report';
  return [
    `${child.name} (child ${child.id}) cannot report: ${mute.why}. Its session no longer offers ${lost}, so its silence does not mean it has nothing to say.${typedOnly ? ' A message from you reaches it only typed into its pane.' : ''}`,
    `agent_restart ${child.name} starts its harness again in its pane with this machine's adapter, which restores them. Until then, agent_read shows its turns, and it can report from its shell with \`bellwether report --child ${child.id}\`.`,
  ].join('\n');
}

/**
 * What a refused hello adds to its refusal, so the child reads what restores
 * its channel rather than what the daemon needs (issue #552). The refusal's
 * own text stays first, because an older caller matches it.
 */
export function refusedHelloRemedy(daemonVersion: string, childId: string | undefined): string {
  const child = childId ?? '<your child id>';
  return `. This Bellwether adapter predates this daemon (Bellwether ${daemonVersion}), so parent_report cannot reach your parent. Restarting your harness in its pane loads the adapter this machine has installed and restores it: your parent can do that with agent_restart. Until then, report from your shell with \`bellwether report --child ${child} --status done --text <what you did>\`.`;
}

/** The one line doctor prints for a child that cannot report. */
export function muteDoctorLine(entry: { parentId: string; childId: string; name: string; mute: ChildMute }): string {
  return `mute: ${entry.name} (child ${entry.childId}) of session ${entry.parentId} cannot report since ${entry.mute.at}: ${entry.mute.why}. agent_restart from its parent restores parent_report.`;
}
