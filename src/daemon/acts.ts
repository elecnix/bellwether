// What a drain waits for. A daemon that hands over closes only once the acts
// it runs have settled, or once the grace runs out, so the next daemon never
// starts beside a retirement, a restart or a freeing cut in the middle. The
// table below says which requests act, and the dispatch in server.ts reads it,
// so no branch counts for itself except one the table calls `self`. The
// compiler refuses a request type the table leaves out.
import type { REQUEST_TYPES } from './protocol.ts';

/**
 * - `act`: it changes a record, a pane, a session or a file, or waits on an
 *   act that does. A drain waits until it has answered. A type that acts under
 *   one operation and reads under another, such as `cron`, is an act.
 * - `self`: an act that starts with a wait a drain must not sit through, so its
 *   handler counts the act alone. A relay message may wait for a session to
 *   connect, and no session can connect to a daemon that drains.
 * - `read`: it answers from what this daemon holds, and its client asks the
 *   next daemon again.
 * - `push`: a word from a peer, such as a receipt, a heartbeat, a goodbye or
 *   the drain itself, which would otherwise wait for its own end. What a push
 *   writes, it writes before anything else runs, so a drain cannot cut it.
 * - `open`: it opens a connection's standing with this daemon, such as a hello
 *   or a subscription. The client opens it again with the next daemon, which
 *   repeats whatever a drain cut, and one that counted for as long as it stays
 *   open would hold every drain to its full grace.
 */
export type RequestDuty = 'act' | 'self' | 'read' | 'push' | 'open';

export const REQUEST_DUTY: Record<(typeof REQUEST_TYPES)[number], RequestDuty> = {
  observe: 'open',
  hello: 'open',
  gateway: 'push',
  call: 'act',
  receipt: 'push',
  bye: 'push',
  drain: 'push',
  watch: 'open',
  report: 'act',
  knowledge: 'act',
  'knowledge-put': 'act',
  'knowledge-consult': 'act',
  adopt: 'act',
  'relay-subscribe': 'open',
  'relay-ack': 'push',
  'relay-forward': 'act',
  'relay-read': 'read',
  'relay-adopt': 'act',
  // With `register` it can write a relay record, before anything else runs, so a drain cannot cut the write.
  'relay-confirm': 'read',
  'relay-status': 'read',
  sessions: 'read',
  ancestry: 'read',
  'message-ack': 'push',
  'compact-ack': 'push',
  'relay-message': 'self',
  'relay-message-again': 'self',
  'relay-restart': 'act',
  'relay-restart-again': 'act',
  'relay-compact': 'act',
  'relay-knowledge-resume': 'act',
  'relay-retire': 'act',
  resume: 'act',
  'relay-free': 'act',
  'relay-peer': 'act',
  'relay-thresholds': 'act',
  'relay-answer': 'act',
  'relay-ping': 'read',
  'relay-give': 'act',
  'relay-secret-open': 'act',
  'relay-secret': 'act',
  'relay-secret-revoke': 'act',
  'crossing-copy': 'act',
  'crossing-take': 'act',
  'crossing-tell': 'act',
  'crossing-tree': 'act',
  'watch-ack': 'push',
  'relay-watch': 'act',
  'relay-depth': 'act',
  'relay-departure': 'act',
  'relay-gateways': 'read',
  'relay-search-handles': 'read',
  'watch-remove': 'act',
  cron: 'act',
  'relay-register': 'act',
  'relay-cleanup': 'act',
  'plugin-hello': 'open',
  'plugin-tools': 'push',
  'tool-result': 'push',
  message: 'act',
  heartbeat: 'push',
  'plugin-grant': 'act',
  'plugin-revoke': 'act',
  'resume-request': 'act',
};

/** The acts a daemon runs now. */
export class ActCount {
  private count = 0;

  get running(): number {
    return this.count;
  }

  /** Run an act, counted until it settles, whether it answers or throws. */
  async acting<T>(work: () => Promise<T> | T): Promise<T> {
    this.count += 1;
    try {
      return await work();
    } finally {
      this.count -= 1;
    }
  }
}
