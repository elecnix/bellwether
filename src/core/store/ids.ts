// The names the daemon gives what it stores: a receipt for an outbox entry or
// a report, and a child id. Both are random, so a retry that carries one again
// is recognised as the same call rather than as a second one.
import crypto from 'node:crypto';

export function newReceipt(): string {
  return `bw-${crypto.randomBytes(6).toString('hex')}`;
}

export function newChildId(): string {
  return crypto.randomBytes(8).toString('hex');
}
