// The words a message carries into a child's session, the same on every path:
// the Claude Code channel and the pi extension compose them for a session, and
// the daemon composes them for a message herdr types into a pane.
import type { InboxMessage } from '../daemon/protocol.ts';

type Headed = Pick<InboxMessage, 'id' | 'from' | 'at' | 'text'>;

/** Which message it is and who sent it, by the name the sender's own call gave. */
function header(message: Headed): string {
  return `[bellwether] Message ${message.id} from ${message.from}, sent at ${message.at}:`;
}

/** A message as a session reads it from its own adapter. */
export function sessionMessage(message: Headed): string {
  return `${header(message)}\n${message.text}`;
}

/**
 * A message as herdr types it into a pane. A harness reads the first character
 * at its prompt: Claude Code runs a line that starts with `!` in the shell and
 * one that starts with `/name` as that command, so a message sent bare could
 * execute (issue #927). The header takes the first character, and the sender's
 * text follows it byte for byte: nothing is stripped, escaped or cut.
 *
 * A bracketed paste is no protection. herdr already types this way, and Claude
 * Code 2.1.357 still ran a pasted `!echo` and a pasted `/name`.
 *
 * The header and the text share a line, so a harness that takes a line break
 * as Enter never sees the text at the start of a prompt of its own. The
 * sender's name goes on one line for the same reason. Length needs no limit
 * here: past 800 characters Claude Code reads the text as a paste, which is
 * still a message, unlike a typed `/compact` (`typedMax` in the harness entry).
 */
export function typedMessage(message: Headed): string {
  return `${header({ ...message, from: message.from.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim() })} ${message.text}`;
}
