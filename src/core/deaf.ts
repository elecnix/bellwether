// A live child whose Bellwether channel drops every message (issue #837).
// Claude Code takes a channel notification only when the session registered
// the channel and its feature flag allows it, and it drops one otherwise
// without a word to the server. A start proves the drop when the adapter
// received two copies of the brief, the model read neither, and a typed copy
// started a turn. The record keeps that finding for the run, so no later
// message goes into the same channel and comes back reported as delivered.
// These are the words a parent, a message's reason and doctor read.
import type { ChildDeaf, ChildRecord } from './types.ts';

/** What can make Claude Code drop a session's channel messages, for a reader who has to find which. */
const CAUSES = "Claude Code drops a channel message when the session's settings file lacks what Bellwether wrote there, such as a second --settings that replaced it, when its feature-flag client is off, when it runs on a third-party provider, or when an organization policy blocks channels";

/** The reason a message to a deaf child records for taking the pane. */
export function deafReason(deaf: ChildDeaf): string {
  return `its Bellwether channel drops its messages: ${deaf.why.replace(/[.\s]+$/, '')}`;
}

/** The sentence a start's reply adds once it finds the channel deaf. */
export function deafNote(child: Pick<ChildRecord, 'name'>, deaf: ChildDeaf): string {
  return `${child.name}'s Bellwether channel drops its messages: ${deaf.why.replace(/[.\s]+$/, '')}. ${CAUSES}. Bellwether types every later message to ${child.name} into its pane, through the pane gate, until a restart starts a new run, and bellwether doctor names it.`;
}

/** The one line doctor prints for a live child whose channel drops its messages. */
export function deafDoctorLine(entry: { parentId: string; childId: string; name: string; deaf: ChildDeaf }): string {
  return `deaf: ${entry.name} (child ${entry.childId}) of session ${entry.parentId} has a Bellwether channel that drops its messages since ${entry.deaf.at}: ${entry.deaf.why.replace(/[.\s]+$/, '')}. ${CAUSES}. Remove the cause and agent_restart it from its parent.`;
}
