// Whether ssh ever reached a machine, and what doctor says about one it could
// not (issue #511). A release gate stopped because a laptop was switched off,
// and its absence read like a fault: the machine the fleet cannot read has no
// wrong answer to find, so it warns, and only a machine that answers and is
// wrong fails. The wording and the test of what counts as unreachable live
// here, so doctor and its cases agree on both.

/**
 * What ssh prints when it never reached the far end: a connect that failed, a
 * name it could not resolve, or a host that answered nothing before the ssh
 * handshake. None of these says anything about the machine's own answer, so
 * doctor cannot find a fault there.
 *
 * Both halves must hold. ssh exits with 255 when its own connect fails, and a
 * far command can also exit 255 with its own words, so a line about a
 * connection is not enough on its own: `EXIT_255_NOTE` in `ssh.ts` keeps those
 * two apart. A public-key refusal is left out on purpose: ssh reached that
 * machine and it answered, and a key it does not accept is a fault an operator
 * can fix (issue #245). So is a link that went down after the handshake, which
 * a person or a daemon may have closed.
 */
export function sshNeverConnected(text: string): boolean {
  const sshFailed = /\bexited with 255\b/.test(text);
  const neverConnected =
    /connect to host .* port \d+: (No route to host|Connection refused|Connection timed out|Host is down|Network is unreachable)/i.test(text) ||
    /Could not resolve hostname/i.test(text) ||
    /Connection timed out during banner exchange/i.test(text);
  return sshFailed && neverConnected;
}

/** What the relay recorded about one machine, as `~/.bellwether/relay/hosts.json` keeps it. */
export interface MachineRecord {
  lastConnectedAt?: string;
  lastError?: string;
}

/**
 * The detail doctor gives about a machine it cannot reach: when the relay last
 * saw it, and the error the line is about.
 *
 * The error is the one the caller judged and decided on, never a field it reads
 * back later. The relay record has a second writer, its own retry, so a field
 * read after the judgement can hold a newer attempt's wording, and the line
 * would then quote an error nobody weighed (issues #550, #568). The caller names
 * the field, because a relay line quotes what the relay recorded, while a move
 * line quotes the probe it ran itself.
 */
export function machineReachDetail(lastSeen: string | undefined, error: string | undefined, field: 'last error' | 'error', attempt?: { at?: string }): string {
  const seen = lastSeen ? `last seen ${lastSeen}` : 'never seen by the relay';
  // When the relay last tried is a separate time from when it last saw the machine, and neither stands in for the other (issue #514).
  // A move line judges its own probe and passes no attempt.
  const tried = attempt ? `, ${attemptClause(attempt.at)}` : '';
  return `${seen}${tried}, ${error ? `${field} ${error}` : 'and no error recorded'}`;
}

/**
 * When the relay last tried a machine, from the live link. An attempt is what
 * this daemon is doing now, so it lives in the link's memory and never in
 * `relay/hosts.json`: a daemon that restarted has not tried until its first
 * attempt ends, and says so rather than quote one an earlier daemon made
 * (issue #514).
 */
export function attemptClause(lastAttemptAt: string | undefined): string {
  return lastAttemptAt ? `last tried ${lastAttemptAt}` : 'not tried since this daemon started';
}
