// Secret requests and grants on a child's record: the ledger, its state
// machine, and its bounds. This module is the only writer of a child's
// `secrets`. Every other module reads through `secretLedger`, `openRequests`
// and `findRequest`, and asks this one to change anything.
//
// What is on the record is safe to store. A request holds the name, the
// purpose, the public key and its kid. A grant holds the sealed ciphertext,
// which opens only with the key that request named, and the path where the
// child's adapter wrote the plaintext on the child's machine. The plaintext
// itself is never here: not in a record, an outbox, a spool, a log, a message
// body or a tool result.
//
// The bounds are the four the issue names. A request expires, ten minutes by
// default and never more than an hour. A grant has its own ceiling, fifteen
// minutes by default and never more than a day. A request takes one grant, or
// one decline. A revoked or expired grant loses its ciphertext here, so a
// record read later gives nothing to open.
import crypto from 'node:crypto';
import { readParent, updateChild } from './registry.ts';
import type { SealedValue } from './sealed.ts';
import type { ChildRecord, ParentRecord } from './types.ts';

/** The shape of the name a grant sets: a shell variable the child's command can read. */
export const SECRET_NAME_RULE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The longest purpose a request may give, in characters. */
export const MAX_PURPOSE_CHARS = 500;

/** A request's life when the child names no ttl. */
export const SECRET_TTL_DEFAULT_MIN = 10;
/** The shortest and longest life a request may ask for, in minutes. */
export const SECRET_TTL_MIN = 1;
export const SECRET_TTL_MAX = 60;

/** A grant's life when the parent names no ceiling. */
export const SECRET_GRANT_DEFAULT_MIN = 15;
/** The longest a grant may live, in minutes. */
export const SECRET_GRANT_MAX_MIN = 24 * 60;

/** A request of the child's, or one the parent opened to seal a value to. */
export interface SecretRequest {
  id: string;
  /** The shell variable the grant sets on the child's machine. */
  name: string;
  /** Why the child needs it, in one line. */
  purpose: string;
  /** Who opened it: the child with `secret_request`, or the parent with `secret_recipient` or `secret_grant`. */
  requestedBy: 'child' | 'parent';
  /**
   * The adapter process that made the key this request names, as its hello
   * gave it. The private half lives in that process alone, so a request whose
   * process ended can never be answered (issue #320).
   */
  instance?: string;
  /** The id of the key the answer is sealed to. */
  kid: string;
  /** The public half of that key. A record holds no private member. */
  publicKey: JsonWebKey;
  /** A label for the recipient, when the parent has one to show a person, such as the child's name. */
  recipientLabel?: string;
  madeAt: string;
  expiresAt: string;
  /**
   * `ended` is a request whose adapter process went away before an answer
   * came: the key it named went with that process, so nothing can answer it,
   * and the child may ask again (issue #320).
   */
  state: 'open' | 'granted' | 'declined' | 'revoked' | 'expired' | 'ended';
  decidedAt?: string;
  /** Who answered: `env`, `sealed`, or the name the parent's adapter gave. */
  decidedBy?: string;
  /** Why a request was declined, revoked or ended. */
  refusal?: string;
  /**
   * When the machine that holds the record handed the child's machine the
   * refusal, or its own adapter where the child runs here. A refusal the child
   * never read is handed over again on its next hello (issue #319).
   */
  refusalHandedAt?: string;
  /** When the child's adapter said it told its session, so the refusal is not handed over twice (issue #319). */
  refusalToldAt?: string;
}

/** One sealed value sent for one request. */
export interface SecretGrant {
  request: string;
  name: string;
  kid: string;
  /** Where the value came from: `env` for a parent's own environment, `sealed` for a ciphertext the caller already held. */
  source: string;
  /**
   * The adapter process whose key the value was sealed to, as its hello gave
   * it. That process is the only one that can open the ciphertext, and the
   * only one that deletes the file at its ceiling (issue #320).
   */
  instance?: string;
  /**
   * The ciphertext, kept only while the grant can still be opened. A grant
   * that is revoked, expires or is opened loses it.
   */
  sealed?: SealedValue;
  grantedAt: string;
  /** The grant's ceiling: the child's adapter deletes the plaintext then. */
  until: string;
  /** When the ciphertext was pushed to the child's adapter, so a reconnect does not push it twice without cause. */
  deliveredAt?: string;
  /** When the child's adapter opened the grant and wrote the file. */
  openedAt?: string;
  /** Where the child's adapter wrote the plaintext on the child's machine. */
  path?: string;
  /** Why the child's adapter could not open it. */
  failed?: string;
  revokedAt?: string;
  /** Why the grant was revoked. */
  reason?: string;
  /**
   * When a parent asked for a revocation the child's machine has not
   * confirmed. The grant stays open until `revokedAt` lands, so the record
   * never claims a delete that did not happen (issue #321).
   */
  revokeRequestedAt?: string;
  /** Why the child's machine has not confirmed the revocation. */
  revokeFailed?: string;
  /**
   * When the adapter process closed the grant by ending: a new process of the
   * same session said hello, and the plaintext it wrote went with the old one
   * (issue #320). The file is deleted by the process that wrote it, or by the
   * new process as it starts.
   */
  endedAt?: string;
}

/** Everything a child's record keeps about secrets. */
export interface SecretLedger {
  requests: SecretRequest[];
  grants: SecretGrant[];
}

/** A child's ledger, with the two lists always there for a reader. */
export function secretLedger(child: Pick<ChildRecord, 'secrets'>): SecretLedger {
  return { requests: child.secrets?.requests ?? [], grants: child.secrets?.grants ?? [] };
}

/** The request a caller names, by id or by the name it sets. */
export function findRequest(child: Pick<ChildRecord, 'secrets'>, which: { request?: string; name?: string }): SecretRequest | undefined {
  const { requests } = secretLedger(child);
  if (which.request) return requests.find((entry) => entry.id === which.request);
  if (which.name) {
    // The newest request for a name is the one a caller means.
    return [...requests].reverse().find((entry) => entry.name === which.name);
  }
  return undefined;
}

/** Every request still waiting for an answer. */
export function openRequests(child: Pick<ChildRecord, 'secrets'>, at = new Date()): SecretRequest[] {
  return secretLedger(child).requests.filter((entry) => entry.state === 'open' && Date.parse(entry.expiresAt) > at.getTime());
}

/** The grant a record keeps for one request, and whether it can still be opened. */
export function liveGrant(child: Pick<ChildRecord, 'secrets'>, name: string, at = new Date()): SecretGrant | undefined {
  return secretLedger(child).grants.find((entry) => entry.name === name && !entry.revokedAt && !entry.endedAt && !entry.failed && Date.parse(entry.until) > at.getTime());
}

/** The record as this module alone may write it, so the ledger's fields stay readonly everywhere else. */
type Writable = { -readonly [K in keyof ChildRecord]: ChildRecord[K] };
function writable(record: ChildRecord): Writable {
  return record as Writable;
}

/** A request id: `sr_` and eight characters, short enough to quote in a message. */
export function newSecretRequestId(): string {
  return `sr_${crypto.randomBytes(6).toString('base64url').slice(0, 8)}`;
}

/** The bounds of a request's life, from the minutes a caller asked for. */
export function requestWindow(madeAt: number, ttlMinutes: number | undefined): { at: number; minutes: number } {
  const minutes = ttlMinutes ?? SECRET_TTL_DEFAULT_MIN;
  return { at: madeAt, minutes };
}

/** Why a request's life is not the one the caller asked for, or undefined when it is. */
export function ttlRefusal(ttlMinutes: unknown): string | undefined {
  if (ttlMinutes === undefined) return undefined;
  if (typeof ttlMinutes !== 'number' || !Number.isFinite(ttlMinutes)) return 'ttl_minutes must be a number of minutes';
  if (ttlMinutes < SECRET_TTL_MIN || ttlMinutes > SECRET_TTL_MAX) return `ttl_minutes must be between ${SECRET_TTL_MIN} and ${SECRET_TTL_MAX}`;
  return undefined;
}

/** The ceiling a grant gets, from the minutes a caller asked for. */
export function grantUntil(now: number, minutes: number | undefined): number {
  const asked = minutes ?? SECRET_GRANT_DEFAULT_MIN;
  return now + Math.min(Math.max(asked, 1), SECRET_GRANT_MAX_MIN) * 60_000;
}

/** Why a grant's ceiling is not the one the caller asked for, or undefined when it is. */
export function grantTtlRefusal(minutes: unknown): string | undefined {
  if (minutes === undefined) return undefined;
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return 'ttl_minutes must be a number of minutes';
  if (minutes < 1 || minutes > SECRET_GRANT_MAX_MIN) return `ttl_minutes must be between 1 and ${SECRET_GRANT_MAX_MIN}`;
  return undefined;
}

/** Why a name cannot be a grant's variable, or undefined when it can. */
export function nameRefusal(name: string | undefined): string | undefined {
  if (!name) return 'name is required: the shell variable the child gets';
  if (!SECRET_NAME_RULE.test(name)) return `name ${JSON.stringify(name)} is not a Bellwether secret name: it must be a shell variable name, letters, digits and underscores, not starting with a digit, as in OPENAI_API_KEY`;
  return undefined;
}

/** Why a purpose cannot be kept, or undefined when it can. */
export function purposeRefusal(purpose: string): string | undefined {
  const line = purpose.replace(/\s+/g, ' ').trim();
  if (!line) return 'purpose is required: one line saying what the value is for';
  if (line.length > MAX_PURPOSE_CHARS) return `purpose is too long: it must be at most ${MAX_PURPOSE_CHARS} characters`;
  return undefined;
}

/**
 * Why a child's request cannot be opened now, or undefined when it can. The
 * child's own case: it may not ask for a name it already holds a live grant
 * for, nor for one it already has open.
 */
export function childRequestRefusal(child: ChildRecord, name: string, now: number): string | undefined {
  const live = liveGrant(child, name, new Date(now));
  if (live) return `${name} is already granted to this child until ${live.until}, under request ${live.request}. Use the grant you have, or ask your parent to revoke it first.`;
  const open = openRequests(child, new Date(now)).find((entry) => entry.name === name);
  if (open) return `${name} is already requested, as ${open.id}, and your parent has until ${open.expiresAt} to answer. Wait for that answer rather than asking again.`;
  return undefined;
}

/**
 * Why a grant cannot be recorded for a request, or undefined when it can.
 * Every refusal here is checked before anything is written.
 */
export function grantRefusal(child: ChildRecord, request: SecretRequest, kid: string, now: number): string | undefined {
  if (request.state === 'granted') return `request ${request.id} already has a grant. A request takes one answer; ask the parent to revoke it before another.`;
  if (request.state === 'declined') return `request ${request.id} was declined, so it takes no grant.`;
  if (request.state === 'revoked') return `request ${request.id} was revoked, so it takes no grant.`;
  if (request.state === 'ended') return `request ${request.id} ended when the adapter process that made its key went away, so nothing can open a value for it. Ask the child again.`;
  if (request.state === 'expired' || Date.parse(request.expiresAt) <= now) return `request ${request.id} expired at ${request.expiresAt}, so it takes no grant. Ask again.`;
  if (kid !== request.kid) return `the value is sealed to key ${kid}, and request ${request.id} names key ${request.kid}. It would not open where it is going, so nothing was recorded.`;
  const other = secretLedger(child).grants.find((entry) => entry.request === request.id);
  if (other) return `request ${request.id} already has an answer recorded, sent at ${other.grantedAt}.`;
  return undefined;
}

/**
 * Open a request on a child's record, with the recipient key it names. The
 * caller has already refused a duplicate; this writes the request alone.
 */
export function addRequest(parentId: string, childId: string, input: {
  id?: string;
  name: string;
  purpose: string;
  requestedBy: 'child' | 'parent';
  instance?: string;
  kid: string;
  publicKey: JsonWebKey;
  recipientLabel?: string;
  now: number;
  ttlMinutes?: number;
}): SecretRequest {
  // The ledger enforces its own bounds, whatever a caller checked first.
  const ttlProblem = ttlRefusal(input.ttlMinutes);
  if (ttlProblem) throw new Error(ttlProblem);
  const window = requestWindow(input.now, input.ttlMinutes);
  const request: SecretRequest = {
    id: input.id ?? newSecretRequestId(),
    name: input.name,
    purpose: input.purpose.replace(/\s+/g, ' ').trim(),
    requestedBy: input.requestedBy,
    ...(input.instance ? { instance: input.instance } : {}),
    kid: input.kid,
    publicKey: { kty: 'RSA', n: input.publicKey.n, e: input.publicKey.e },
    ...(input.recipientLabel ? { recipientLabel: input.recipientLabel } : {}),
    madeAt: new Date(window.at).toISOString(),
    expiresAt: new Date(window.at + window.minutes * 60_000).toISOString(),
    state: 'open',
  };
  write(parentId, childId, (ledger) => {
    ledger.requests.push(request);
  });
  return request;
}

/**
 * Record that the child's machine holds a refusal now, so nothing hands it
 * over again: its own adapter took the push, or the machine that runs the
 * child kept it for the child's next connection (issue #319).
 */
export function refusalHanded(parentId: string, childId: string, requestId: string, at: number): SecretRequest | undefined {
  return write(parentId, childId, (ledger) => {
    const request = ledger.requests.find((entry) => entry.id === requestId);
    if (!request || request.refusalHandedAt) return;
    request.refusalHandedAt = new Date(at).toISOString();
  })?.requests.find((entry) => entry.id === requestId);
}

/**
 * Record that the child's adapter put a refusal in front of its session, so a
 * reconnect never repeats it (issue #319).
 */
export function refusalTold(parentId: string, childId: string, requestId: string, at: number): SecretRequest | undefined {
  return write(parentId, childId, (ledger) => {
    const request = ledger.requests.find((entry) => entry.id === requestId);
    if (!request) return;
    if (!request.refusalHandedAt) request.refusalHandedAt = new Date(at).toISOString();
    if (!request.refusalToldAt) request.refusalToldAt = new Date(at).toISOString();
  })?.requests.find((entry) => entry.id === requestId);
}

/**
 * The refusals a child's adapter was never told: a decline or an ending that
 * happened while it had no connection. Its next hello hands each one over once
 * (issue #319). Removed from the ledger once every adapter that comes back
 * hears it, so the ledger keeps no reason for a session to hear twice.
 */
export function refusalsToTell(child: Pick<ChildRecord, 'secrets'>): SecretRequest[] {
  return secretLedger(child).requests.filter((entry) => (entry.state === 'declined' || entry.state === 'ended') && !entry.refusalToldAt);
}

/**
 * Close what an adapter process held when a new process of the same session
 * says hello. The private keys went with the old process, so no request it
 * made can be answered, and no grant it opened can be kept: the ciphertext of
 * a grant it was handed no longer opens, and the file it wrote has no timer
 * left to delete it. The new process deletes the file as it starts.
 *
 * Only a process the record already names changes anything: a request or
 * grant whose instance is unstated comes from an adapter too old to name one
 * (issue #320).
 */
export function endEarlierInstance(parentId: string, childId: string, instance: string, at: number): { ended: boolean } {
  const child = childOf(parentId, childId);
  if (!child) return { ended: false };
  const earlier = (held: { instance?: string }): boolean => held.instance !== undefined && held.instance !== instance;
  const requests = secretLedger(child).requests.filter((entry) => entry.state === 'open' && earlier(entry));
  const grants = secretLedger(child).grants.filter((entry) => !entry.revokedAt && !entry.endedAt && earlier(entry) && (entry.openedAt !== undefined || entry.deliveredAt !== undefined));
  if (!requests.length && !grants.length) return { ended: false };
  write(parentId, childId, (ledger) => {
    for (const request of ledger.requests) {
      if (request.state !== 'open' || !earlier(request)) continue;
      request.state = 'ended';
      request.decidedAt = new Date(at).toISOString();
      request.refusal = reasonFor(request.instance, instance);
    }
    for (const grant of ledger.grants) {
      if (grant.revokedAt || grant.endedAt || !earlier(grant)) continue;
      if (grant.openedAt === undefined && grant.deliveredAt === undefined) continue;
      grant.endedAt = new Date(at).toISOString();
      grant.reason = reasonFor(grant.instance, instance);
      // The new process holds no key that opens it, so the daemon keeps no copy.
      delete grant.sealed;
    }
  });
  return { ended: true };
}

/** Why the record ended what an earlier adapter process held, in one line a parent reads. */
export function reasonFor(earlier: string | undefined, now: string): string {
  return `the Bellwether process that made it (${earlier ?? 'an unnamed process'}) ended, and this session now runs process ${now}`;
}

/** Record the public key a child's adapter answered a parent's request with. */
export function keyForRequest(parentId: string, childId: string, requestId: string, key: { kid: string; publicKey: JsonWebKey }): SecretRequest | undefined {
  const ledger = write(parentId, childId, (current) => {
    const request = current.requests.find((entry) => entry.id === requestId);
    if (!request) return;
    request.kid = key.kid;
    request.publicKey = { kty: 'RSA', n: key.publicKey.n, e: key.publicKey.e };
  });
  return ledger?.requests.find((entry) => entry.id === requestId);
}

/**
 * Record one grant against one request. The caller has already run
 * `grantRefusal`; this writes the sealed value and moves the request to
 * `granted`.
 */
export function recordGrant(parentId: string, childId: string, input: {
  request: SecretRequest;
  kid: string;
  sealed: SealedValue;
  source: string;
  until: number;
  by: string;
  at: number;
  instance?: string;
}): SecretGrant {
  const grant: SecretGrant = {
    request: input.request.id,
    name: input.request.name,
    kid: input.kid,
    // The key belongs to the request's adapter process, and a grant from a
    // parent's environment is opened by the same one (issue #320).
    ...(input.instance ? { instance: input.instance } : {}),
    source: input.source,
    sealed: input.sealed,
    grantedAt: new Date(input.at).toISOString(),
    until: new Date(input.until).toISOString(),
  };
  write(parentId, childId, (ledger) => {
    ledger.grants.push(grant);
    const request = ledger.requests.find((entry) => entry.id === input.request.id);
    if (request) {
      request.state = 'granted';
      request.decidedAt = grant.grantedAt;
      request.decidedBy = input.by;
    }
  });
  return grant;
}

/** Record that a parent declined a request, with its reason. */
export function declineRequest(parentId: string, childId: string, requestId: string, reason: string, by: string, at: number): SecretRequest | undefined {
  return write(parentId, childId, (ledger) => {
    const request = ledger.requests.find((entry) => entry.id === requestId);
    if (!request) return;
    request.state = 'declined';
    request.decidedAt = new Date(at).toISOString();
    request.decidedBy = by;
    request.refusal = reason;
  })?.requests.find((entry) => entry.id === requestId);
}

/** Revoke a request's grant, dropping its ciphertext here. */
export function revokeGrant(parentId: string, childId: string, requestId: string, reason: string, at: number): { request?: SecretRequest; grant?: SecretGrant } {
  let found: { request?: SecretRequest; grant?: SecretGrant } = {};
  write(parentId, childId, (ledger) => {
    const request = ledger.requests.find((entry) => entry.id === requestId);
    const grant = ledger.grants.find((entry) => entry.request === requestId);
    if (request) {
      request.state = 'revoked';
      request.decidedAt = new Date(at).toISOString();
      request.refusal = reason;
    }
    if (grant && !grant.revokedAt) {
      grant.revokedAt = new Date(at).toISOString();
      grant.reason = reason;
      // Revoked here means gone everywhere: the daemon needs no copy to open later.
      delete grant.sealed;
    }
    found = { ...(request ? { request } : {}), ...(grant ? { grant } : {}) };
  });
  return found;
}

/**
 * Record that a parent asked for a revocation the child's machine has not
 * confirmed. The grant stays open and keeps whatever a reader needs to see
 * why: the path, the reason the delete failed, and when it was asked for.
 */
export function requestRevoke(parentId: string, childId: string, requestId: string, reason: string, failure: string, at: number): SecretGrant | undefined {
  return write(parentId, childId, (ledger) => {
    const grant = ledger.grants.find((entry) => entry.request === requestId);
    if (!grant || grant.revokedAt) return;
    grant.revokeRequestedAt = grant.revokeRequestedAt ?? new Date(at).toISOString();
    grant.revokeFailed = failure;
    grant.reason = reason;
  })?.grants.find((entry) => entry.request === requestId);
}

/**
 * Record that the child's machine deleted the value, or that it never held a
 * file: the grant ends, its ciphertext goes, and the failure clears.
 */
export function confirmRevoke(parentId: string, childId: string, requestId: string, at: number): SecretGrant | undefined {
  return write(parentId, childId, (ledger) => {
    const grant = ledger.grants.find((entry) => entry.request === requestId);
    if (!grant) return;
    if (!grant.revokedAt) grant.revokedAt = new Date(at).toISOString();
    delete grant.sealed;
    delete grant.revokeFailed;
    const request = ledger.requests.find((entry) => entry.id === requestId);
    if (request && request.state !== 'revoked') {
      request.state = 'revoked';
      request.decidedAt = grant.revokedAt;
    }
  })?.grants.find((entry) => entry.request === requestId);
}

/** Record what the child's adapter did with a grant: opened it at a path, or could not open it. */
export function markOpened(parentId: string, childId: string, requestId: string, outcome: { path?: string; kid?: string; failed?: string }, at: number): SecretGrant | undefined {
  return write(parentId, childId, (ledger) => {
    const grant = ledger.grants.find((entry) => entry.request === requestId);
    if (!grant || grant.revokedAt) return;
    // A second delivery of a grant the adapter already opened says nothing new,
    // and must not turn a written value into a failure on the record.
    if (grant.openedAt && outcome.failed) return;
    if (outcome.failed) {
      grant.failed = outcome.failed;
      return;
    }
    grant.openedAt = new Date(at).toISOString();
    if (outcome.path) grant.path = outcome.path;
    if (outcome.kid) grant.kid = outcome.kid;
    // Once it is open, the daemon needs no ciphertext: only the child's own file can be opened again.
    delete grant.sealed;
  })?.grants.find((entry) => entry.request === requestId);
}

/** Record that the ciphertext went to the child's adapter, so a reconnect does not push it again unasked. */
export function markDelivered(parentId: string, childId: string, requestId: string, at: number): void {
  write(parentId, childId, (ledger) => {
    const grant = ledger.grants.find((entry) => entry.request === requestId);
    if (grant && !grant.deliveredAt) grant.deliveredAt = new Date(at).toISOString();
  });
}

/**
 * The grants a child's adapter must still be handed: recorded, not opened,
 * not revoked, not past its ceiling, and whose ciphertext is still here.
 */
export function pendingGrants(child: Pick<ChildRecord, 'secrets'>, at = new Date()): SecretGrant[] {
  return secretLedger(child).grants.filter((grant) => grant.sealed !== undefined && !grant.openedAt && !grant.revokedAt && !grant.endedAt && !grant.failed && Date.parse(grant.until) > at.getTime());
}

/**
 * Close what the clock closed: an open request past its expiry, and a grant
 * past its ceiling, each losing its ciphertext. Returns whether anything
 * changed, so a caller can skip a write.
 */
export function sweepSecrets(parentId: string, childId: string, at: number): boolean {
  const child = childOf(parentId, childId);
  if (!child) return false;
  const expired = secretLedger(child).requests.some((entry) => entry.state === 'open' && Date.parse(entry.expiresAt) <= at);
  const ended = secretLedger(child).grants.some((grant) => grant.sealed !== undefined && Date.parse(grant.until) <= at);
  if (!expired && !ended) return false;
  write(parentId, childId, (ledger) => {
    for (const request of ledger.requests) {
      if (request.state === 'open' && Date.parse(request.expiresAt) <= at) {
        request.state = 'expired';
        request.decidedAt = new Date(at).toISOString();
      }
    }
    for (const grant of ledger.grants) {
      if (grant.sealed !== undefined && Date.parse(grant.until) <= at) delete grant.sealed;
    }
  });
  return true;
}

/** The lines `agent_list` and `bellwether doctor` print for a child's secrets. */
export function describeSecrets(child: ChildRecord, at = new Date()): string[] {
  const lines: string[] = [];
  for (const request of openRequests(child, at)) {
    lines.push(`${child.name}: secret request ${request.id} for ${request.name} is open until ${request.expiresAt}: ${request.purpose}`);
  }
  for (const request of secretLedger(child).requests) {
    if (!request.refusalToldAt && (request.state === 'declined' || request.state === 'ended')) {
      lines.push(`${child.name}: the refusal of request ${request.id} for ${request.name} has not reached the child's adapter: it reads it on its next connection`);
    }
    if (request.state === 'ended') lines.push(`${child.name}: request ${request.id} for ${request.name} ended: ${request.refusal ?? 'the process that made its key ended'}`);
  }
  for (const grant of secretLedger(child).grants) {
    if (grant.revokeRequestedAt && !grant.revokedAt) {
      lines.push(`fail  ${child.name}: the value for ${grant.name}${grant.path ? ` at ${grant.path}` : ''} could not be deleted: ${grant.revokeFailed ?? 'the child\'s machine has not confirmed it'}; the grant stays open until its adapter confirms, and secret_revoke asks again`);
      continue;
    }
    if (grant.revokedAt) {
      lines.push(`${child.name}: the grant for ${grant.name} was revoked at ${grant.revokedAt}: ${grant.reason ?? 'no reason given'}`);
      continue;
    }
    if (grant.endedAt) {
      lines.push(`${child.name}: the grant for ${grant.name} ended at ${grant.endedAt}: ${grant.reason ?? 'the process that opened it ended'}`);
      continue;
    }
    if (Date.parse(grant.until) <= at.getTime()) continue;
    const where = grant.path ? `, at ${grant.path}` : grant.openedAt ? '' : ', not opened yet';
    lines.push(`${child.name}: ${grant.name} is granted until ${grant.until}${where}`);
  }
  return lines;
}

/** A child's record, from the registry this daemon writes. */
function childOf(parentId: string, childId: string): ChildRecord | undefined {
  return readParent(parentId)?.children.find((entry) => entry.id === childId);
}

function write(parentId: string, childId: string, change: (ledger: SecretLedger, child: ChildRecord) => ChildRecord | void): SecretLedger | undefined {
  let ledger: SecretLedger | undefined;
  updateChild(parentId, childId, (child) => {
    const current: SecretLedger = { requests: [...(child.secrets?.requests ?? [])], grants: [...(child.secrets?.grants ?? [])] };
    const kept = change(current, child);
    const next = kept && 'secrets' in kept ? (kept.secrets ?? current) : current;
    const entry = writable(child);
    entry.secrets = pruneLedger(next);
    ledger = entry.secrets;
  });
  return ledger;
}

/** Keep the ledger small: the newest 20 of each, and never a live one. */
export function pruneLedger(ledger: SecretLedger, at = Date.now()): SecretLedger {
  const live = (request: SecretRequest): boolean => request.state === 'open' && Date.parse(request.expiresAt) > at;
  const needed = (grant: SecretGrant): boolean => grant.sealed !== undefined && !grant.revokedAt && !grant.endedAt && Date.parse(grant.until) > at;
  const requests = ledger.requests.filter((entry, index) => live(entry) || index >= ledger.requests.length - 20);
  const grants = ledger.grants.filter((entry, index) => needed(entry) || index >= ledger.grants.length - 20);
  return { requests, grants };
}

/** The event a parent reads for a child's request. */
export function requestEvent(child: Pick<ChildRecord, 'name'>, request: SecretRequest): string {
  return [
    `${child.name} asks for the secret ${request.name}: ${request.purpose}`,
    `Request ${request.id}, open until ${request.expiresAt}. Answer with secret_grant child ${child.name} request ${request.id} source env, or decline with secret_grant child ${child.name} request ${request.id} decline true.`,
  ].join('\n');
}

/** What a daemon asks a child's adapter for, when a parent wants to seal a value to it. */
export interface SecretAsk {
  /** The request the key will answer. */
  request: string;
  name: string;
}

/** What a daemon hands a child's adapter: a sealed value, or a refusal of the request. */
export interface SecretDelivery {
  request: string;
  name: string;
  /** The key the value was sealed to. A refusal names it too, though it carries no ciphertext. */
  kid: string;
  /** The ciphertext. Absent on a decline. */
  sealed?: SealedValue;
  /** The grant's ceiling, when one is granted. */
  until?: string;
  /** Set when the parent refused the request. */
  decline?: boolean;
  /** Why the parent refused, why a grant was revoked, or why the record ended it. */
  reason?: string;
  /**
   * Set on a refusal the record ended rather than the parent declined: the
   * adapter process that made the request's key went away, and a new one of
   * the same session said hello (issue #320).
   */
  ended?: boolean;
}

/** The transport a daemon needs to reach a child's adapter, on this machine or another. */
export interface SecretTransport {
  /** Ask a child's adapter for a fresh recipient key. */
  askKey(host: string, parentId: string, childId: string, ask: SecretAsk): Promise<{ kid: string; publicKey: JsonWebKey; instance?: string }>;
  /** Hand a sealed grant, or a decline, to the child's adapter. */
  deliver(host: string, parentId: string, childId: string, delivery: SecretDelivery): Promise<{ delivered: boolean; reason?: string }>;
  /**
   * Tell the child's adapter to drop a value, and answer with what it did.
   * A machine that never confirms answers `dropped: false`, so the record can
   * say so rather than claim a delete that did not happen (issue #321).
   */
  revoke(host: string, parentId: string, childId: string, request: string, name: string, reason: string): Promise<{ dropped: boolean; reason?: string }>;
  /** Answer a key request a daemon pushed to this adapter. */
  answerKey(caller: { childId?: string; paneId?: string }, answer: { nonce: string; kid: string; publicKey: JsonWebKey }): string;
  /** Take a child adapter's report of a delete it performed, and say whether a caller waited for it. */
  answerDropped(caller: { childId?: string; paneId?: string }, answer: { request: string; outcome: 'dropped' | 'failed'; reason?: string }): boolean;
}
