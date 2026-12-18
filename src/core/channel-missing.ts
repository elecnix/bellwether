// The doctor lines for a session that runs in its pane without its
// Bellwether channel (issue #860). Claude Code skips a plugin server at a
// start for 15 minutes after any process on the machine failed it, and a
// session that skipped Bellwether's never connects it, so the daemon keeps
// every event and message for that session while it works on. A restart that
// saw it happen writes `channelMissing` on the record; a session a person
// started has only its transcript, where Claude Code lists the server as failed.
import { readAppended, MAX_READ_BYTES } from './transcript-cursor.ts';
import { claudeTranscriptPath } from './transcript.ts';
import { PLUGIN_FAILURE_WINDOW_MS, skippedServers } from './plugin-cache.ts';
import { sessionPane, type HerdrView } from './pane-fate.ts';
import { parentId as registryIdOf } from './paths.ts';
import { sessionOf } from './holder.ts';
import type { ChannelMissing, ParentRecord } from './types.ts';

/** What Claude Code's transcript says about Bellwether's plugin server, from the last few megabytes of it. */
export function skippedBellwether(file: string): ChannelMissing | undefined {
  const tail = readAppended(file, undefined, { tail: MAX_READ_BYTES });
  if (!tail) return undefined;
  const skipped = skippedServers(tail.lines).filter((server) => server.name.startsWith('plugin:bellwether:')).at(-1);
  if (!skipped) return undefined;
  const at = skipped.at ?? new Date().toISOString();
  return { at, pane: '', server: skipped.name, error: `Claude Code lists it as failed: ${skipped.error}`, ...(skipped.cached ? { clearAt: new Date(Date.parse(at) + PLUGIN_FAILURE_WINDOW_MS).toISOString() } : {}) };
}

/**
 * One `fail` line for each Claude Code session on this machine that runs in
 * its pane with no connection, when its record or its transcript says its
 * Bellwether channel never came up. A session with a connection has its
 * channel, whatever an older record says.
 */
export function channelMissingLines(parents: readonly ParentRecord[], view: HerdrView | undefined, options: { connected: ReadonlySet<string>; isLocal: (record: ParentRecord) => boolean; transcriptOf?: (session: string, cwd: string) => string }): string[] {
  const lines: string[] = [];
  for (const record of parents) {
    const holder = sessionOf(record);
    // Only a restart that loaded Bellwether's plugin writes channelMissing, and only a Claude Code session has a transcript at that path.
    if (!holder || record.id !== registryIdOf(holder.harness, holder.session)) continue;
    if (options.connected.has(record.id) || record.restartFailed || !options.isLocal(record)) continue;
    const where = view ? sessionPane(record, view) : undefined;
    if (where && !where.running) continue;
    const pane = record.paneId ?? record.channelMissing?.pane ?? '(unknown)';
    const missing = record.channelMissing ?? (where?.running && record.cwd ? skippedBellwether((options.transcriptOf ?? claudeTranscriptPath)(holder.session, record.cwd)) : undefined);
    if (!missing) continue;
    const since = record.channelMissing ? `since a restart at ${missing.at}` : `(its transcript lists the server as failed at ${missing.at})`;
    const again = missing.clearAt && Date.parse(missing.clearAt) > Date.now() ? ` after ${missing.clearAt}, when Claude Code tries that server again` : '';
    lines.push(`fail  channel: session ${record.id} runs in pane ${pane} without its Bellwether channel ${since}: ${missing.server}: ${missing.error.replace(/[.\s]+$/, '')}. Bellwether keeps every event and message for it until an adapter of the session says hello. Restart the session${again} with \`bellwether restart ${record.id}\`, which starts its harness again in its pane and loads the channel.`);
  }
  return lines;
}
