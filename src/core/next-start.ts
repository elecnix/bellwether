// How an adopted session gains a Bellwether adapter at its next start (issue
// #149). A running harness loads neither a new MCP server nor a new extension,
// so Bellwether cannot put an adapter into the session the parent adopted.
// What it can do is say when one arrives: the session's next start, which is a
// different pane entry, or the same line the harness would run to resume it.
// The line comes from the harness entry, so no kind is named here.
import { harnessFor } from './harnesses/index.ts';
import type { HarnessSession } from './harnesses/types.ts';
import { shellQuote } from './routes.ts';

/** What an adopted session that holds no adapter can do about it, and why. */
export interface NextStart {
  /** The line the person starts the session with in its pane, which keeps the child and its pane. */
  line?: string;
  /** Why Bellwether has no such line: the harness session herdr never reported, or an adapter file this machine lacks. */
  gap?: string;
}

/** A word of a line, in quotes only when the shell would read it as more than one. */
function word(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : shellQuote(value);
}

/**
 * The line that starts a session of `kind` again in its own pane with a
 * Bellwether adapter, and why there is none when there is none.
 */
export function nextStart(kind: string, session: HarnessSession | undefined, paneId: string): NextStart {
  const entry = harnessFor(kind);
  if (!entry) return { gap: `Bellwether knows no ${kind} harness` };
  if (!entry.resume) return { gap: `${entry.label} cannot reopen a session, so no line resumes it` };
  if (!entry.adoption.can) return { gap: `a ${entry.label} session takes its Bellwether server only from a spawn` };
  const adapter = entry.adoption.adapterArgs;
  if (!adapter) return { gap: `Bellwether has no start line for ${entry.label}` };
  if (!session) return { gap: `herdr reported no harness session in pane ${paneId}, so no line can name the session to resume` };
  try {
    return { line: [entry.kind, ...entry.resume.args(session), ...adapter(session)].map(word).join(' ') };
  } catch (error) {
    return { gap: (error as Error).message.trim().replace(/\.$/, '') };
  }
}

/** The command a session with no adapter runs in its shell to report, since a tool is what it lacks. */
export function shellReportLine(childId: string): string {
  return `bellwether report --child ${childId} --status done --text "<what it did>"`;
}

/**
 * The command a session with no adapter runs in its own shell to adopt a pane
 * it started, since a tool is what it lacks: the child id it reports under is
 * what proves which session asks (issue #575).
 */
export function shellAdoptLine(childId: string): string {
  return `bellwether adopt <pane> --child ${childId}`;
}
