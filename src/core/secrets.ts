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

/** The most times one request may be forwarded up the chain of guardians. */
export const SECRET_MAX_FORWARD_HOPS = 3;

/** One leg of the way down from a guardian to the child that asked. */
export interface SecretLeg {
  /** The registry that holds the child at this leg. */
  parentId: string;
  childId: string;
  /** The machine that child runs on. */
  host: string;
}

/** One guardian that forwarded a request, and the guardian it went to. */
export interface SecretHop {
  /** The forwarding session, by the child id its own spawn gave it. */
  by: string;
  /** The name that session goes by, when its parent's record or its own relay record holds one. */
  byName: string;
  /** The guardian it went to, by that session's registry id. */
  to: string;
  at: string;
}

/**
 * What a guardian's daemon sends one level up. It carries the child's original
 * recipient key, so a grant anywhere on the chain seals to the child only.
 */
export interface ForwardedAsk {
  request: string;
  name: string;
  purpose: string;
  kid: string;
  publicKey: JsonWebKey;
  /** The request's deadline at this hop: never later than the first one. */
  expiresAt: string;
  /** The first request's expiry, carried up the chain so no hop can pass it. */
  originExpiresAt: string;
  /** The way down from the forwarding session's registry to the child that asked. */
  route: SecretLeg[];
  /** Every hop so far, oldest first. */
  chain: SecretHop[];
  /** How many more times this request may be forwarded. */
  hopsLeft: number;
  /** The child that asked, for the event and for every record on the chain. */
  chainOrigin: { parentId: string; childId: string; childName: string };
}

/** A request of the child's, or one the parent opened to seal a value to. */
export interface SecretRequest {
  id: string;
  /** The shell variable the grant sets on the child's machine. */
  name: string;
  /** Why the child needs it, in one line. */
  purpose: string;
  /**
   * Who opened it: the child with `secret_request`, the parent with
   * `secret_recipient` or `secret_grant`, or a guardian that forwarded it up
   * the chain.
   */
  requestedBy: 'child' | 'parent' | 'forwarded';
  /** The id of the key the answer is sealed to. */
  kid: string;
  /** The public half of that key. A record holds no private member. */
  publicKey: JsonWebKey;
  /** A label for the recipient, when the parent has one to show a person, such as the child's name. */
  recipientLabel?: string;
  madeAt: string;
  expiresAt: string;
  state: 'open' | 'forwarded' | 'granted' | 'declined' | 'revoked' | 'expired';
  decidedAt?: string;
  /** Who answered: `env`, `sealed`, or the name the parent's adapter gave. */
  decidedBy?: string;
  /** Why a request was declined or revoked. */
  refusal?: string;
  /** The child that asked, once a guardian above the direct parent holds the request. */
  chainOrigin?: { parentId: string; childId: string; childName: string };
  /** The way from the record that holds this request down to the child that asked. */
  route?: SecretLeg[];
  /** Every guardian that forwarded this request, oldest first. */
  chain?: SecretHop[];
  /** How many more times this request may be forwarded. */
  hopsLeft?: number;
  /** The first request's expiry, kept on every copy so no hop can widen it. */
  originExpiresAt?: string;
  /** The guardian that answered, when an answer crossed down from above. */
  answeredBy?: { id: string; name: string; at: string };
  /** The guardian that declined, when a refusal crossed down from above. */
  refusedBy?: { id: string; name: string; at: string };
}

/** One sealed value sent for one request. */
export interface SecretGrant {
  request: string;
  name: string;
  kid: string;
  /** Where the value came from: `env` for a parent's own environment, `sealed` for a ciphertext the caller already held. */
  source: string;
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
  /** The registry of the guardian that answered a forwarded request. */
  grantedBy?: string;
  /** The name that guardian goes by, for the child and for doctor. */
  grantedByName?: string;
  /**
   * The child id of the forwarding session under the guardian that answered,
   * whose relay record carries this child's receipt back up the chain.
   */
  viaChild?: string;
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
  return secretLedger(child).grants.find((entry) => entry.name === name && !entry.revokedAt && !entry.failed && Date.parse(entry.until) > at.getTime());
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
  const open = secretLedger(child).requests.find((entry) => (entry.state === 'open' || entry.state === 'forwarded') && entry.name === name && Date.parse(entry.expiresAt) > now);
  if (open) return `${name} is already requested, as ${open.id}, and your parent has until ${open.expiresAt} to answer. Wait for that answer rather than asking again.`;
  return undefined;
}

/**
 * Why a grant cannot be recorded for a request, or undefined when it can.
 * Every refusal here is checked before anything is written.
 */
export function grantRefusal(child: ChildRecord, request: SecretRequest, kid: string, now: number): string | undefined {
  if (request.state === 'forwarded') return `request ${request.id} was forwarded to ${request.chain?.at(-1)?.to ?? 'a guardian above you'}. Only that guardian or a higher one can answer it now, so this level cannot grant it.`;
  if (request.state === 'granted') return `request ${request.id} already has a grant. A request takes one answer; ask the parent to revoke it before another.`;
  if (request.state === 'declined') return `request ${request.id} was declined, so it takes no grant.`;
  if (request.state === 'revoked') return `request ${request.id} was revoked, so it takes no grant.`;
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
 * Why a guardian cannot forward a request, or undefined when it can. A hop
 * cannot rename the value, give it a later deadline, or pass the hop limit.
 */
export function forwardRefusal(request: SecretRequest, now: number): string | undefined {
  if (request.state === 'forwarded') return `request ${request.id} was already forwarded to ${request.chain?.at(-1)?.to ?? 'a guardian above you'}. Only that guardian or a higher one can answer it now.`;
  if (request.state !== 'open') return `request ${request.id} is ${request.state}, so it cannot be forwarded.`;
  if (Date.parse(request.expiresAt) <= now) return `request ${request.id} expired at ${request.expiresAt}, so it cannot be forwarded.`;
  const left = request.hopsLeft ?? SECRET_MAX_FORWARD_HOPS;
  if (left <= 0) return `request ${request.id} reached the chain's limit of ${SECRET_MAX_FORWARD_HOPS} hops at ${request.expiresAt}, so it cannot go higher. Grant it here, or decline it so the child learns why.`;
  return undefined;
}

/**
 * Write a request one level up, on the record of the session that forwarded
 * it. It keeps the child's name, purpose, recipient key and expiry, so a grant
 * at this level or above seals to the child alone. A second copy of the same
 * request returns the one already here, so a retried relay changes nothing.
 */
export function addForwardedRequest(parentId: string, childId: string, ask: ForwardedAsk, now = Date.now()): SecretRequest {
  const existing = secretLedger(childOf(parentId, childId) ?? { secrets: undefined }).requests.find((entry) => entry.id === ask.request);
  if (existing) return existing;
  if (!ask.name || nameRefusal(ask.name)) throw new Error(nameRefusal(ask.name) ?? 'a forwarded request needs a name');
  if (Date.parse(ask.expiresAt) <= now) throw new Error(`request ${ask.request} expired at ${ask.expiresAt}, so it cannot be forwarded.`);
  if (Date.parse(ask.expiresAt) > Date.parse(ask.originExpiresAt)) throw new Error(`the request's deadline cannot move from ${ask.originExpiresAt} to a later ${ask.expiresAt}. A guardian may shorten a request, never widen it.`);
  const request: SecretRequest = {
    id: ask.request,
    name: ask.name,
    purpose: ask.purpose.replace(/\s+/g, ' ').trim(),
    requestedBy: 'forwarded',
    kid: ask.kid,
    publicKey: { kty: 'RSA', n: ask.publicKey.n, e: ask.publicKey.e },
    recipientLabel: `${ask.chainOrigin.childName}, request ${ask.request}`,
    madeAt: new Date(now).toISOString(),
    expiresAt: ask.expiresAt,
    originExpiresAt: ask.originExpiresAt,
    state: 'open',
    chainOrigin: { ...ask.chainOrigin },
    route: ask.route.map((leg) => ({ ...leg })),
    chain: ask.chain.map((hop) => ({ ...hop })),
    hopsLeft: Math.max(0, Math.min(ask.hopsLeft, SECRET_MAX_FORWARD_HOPS)),
  };
  write(parentId, childId, (ledger) => {
    ledger.requests.push(request);
  });
  return request;
}

/**
 * Mark a request as gone one level up, with the hop that carried it. Its
 * expiry does not move, and its name does not change.
 */
export function markForwarded(parentId: string, childId: string, requestId: string, hop: SecretHop, route: SecretLeg[], chainOrigin: { parentId: string; childId: string; childName: string }, now = Date.now()): SecretRequest | undefined {
  return write(parentId, childId, (ledger) => {
    const request = ledger.requests.find((entry) => entry.id === requestId);
    // An answer that crossed down while the forward was being sent wins: it
    // already wrote a terminal state, and a hop must not reopen the request.
    if (!request || request.state !== 'open') return;
    request.state = 'forwarded';
    request.decidedAt = new Date(now).toISOString();
    request.decidedBy = hop.byName;
    request.chain = [...(request.chain ?? []), { ...hop }];
    request.hopsLeft = Math.max(0, Math.min(request.hopsLeft ?? SECRET_MAX_FORWARD_HOPS, SECRET_MAX_FORWARD_HOPS) - 1);
    request.route = route.map((leg) => ({ ...leg }));
    request.chainOrigin = { ...chainOrigin };
    request.originExpiresAt = request.originExpiresAt ?? request.expiresAt;
  })?.requests.find((entry) => entry.id === requestId);
}

/**
 * Record on a lower copy that a guardian above answered it. The copy keeps the
 * guardian's name, the answer and the whole chain, without any ciphertext.
 */
export function markForwardedAnswered(parentId: string, childId: string, requestId: string, answer: {
  state: 'granted' | 'declined' | 'revoked';
  by: string;
  name: string;
  at: number;
  reason?: string;
  chain?: SecretHop[];
}): SecretRequest | undefined {
  return write(parentId, childId, (ledger) => {
    const request = ledger.requests.find((entry) => entry.id === requestId);
    if (!request) return;
    request.state = answer.state;
    request.decidedAt = new Date(answer.at).toISOString();
    request.decidedBy = answer.name;
    if (answer.chain) request.chain = answer.chain.map((hop) => ({ ...hop }));
    if (answer.state === 'granted') request.answeredBy = { id: answer.by, name: answer.name, at: request.decidedAt };
    else {
      request.refusedBy = { id: answer.by, name: answer.name, at: request.decidedAt };
      if (answer.reason) request.refusal = answer.reason;
    }
  })?.requests.find((entry) => entry.id === requestId);
}

/**
 * Record a sealed grant that a guardian above sent down. The ciphertext stays
 * here only until the child's adapter opens it, so a reconnect is handed it
 * once. The grant names the guardian that answered, so doctor and the child
 * can say which level granted it.
 */
export function recordForwardedGrant(parentId: string, childId: string, input: {
  request: SecretRequest;
  kid: string;
  sealed: SealedValue;
  until: number;
  by: string;
  byName: string;
  viaChild: string;
  chain: SecretHop[];
}, at: number): SecretGrant {
  const grant: SecretGrant = {
    request: input.request.id,
    name: input.request.name,
    kid: input.kid,
    source: 'forwarded',
    sealed: input.sealed,
    grantedAt: new Date(at).toISOString(),
    until: new Date(input.until).toISOString(),
    grantedBy: input.by,
    grantedByName: input.byName,
    viaChild: input.viaChild,
  };
  write(parentId, childId, (ledger) => {
    ledger.grants.push(grant);
    const request = ledger.requests.find((entry) => entry.id === input.request.id);
    if (request) {
      request.state = 'granted';
      request.decidedAt = grant.grantedAt;
      request.decidedBy = input.byName;
      request.answeredBy = { id: input.by, name: input.byName, at: grant.grantedAt };
      request.chain = input.chain.map((hop) => ({ ...hop }));
    }
  });
  return grant;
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
}): SecretGrant {
  const grant: SecretGrant = {
    request: input.request.id,
    name: input.request.name,
    kid: input.kid,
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

/** Record that a parent declined a request, with its reason and, above the direct parent, the guardian that did. */
export function declineRequest(parentId: string, childId: string, requestId: string, reason: string, by: string, at: number, refusedBy?: { id: string; name: string }): SecretRequest | undefined {
  return write(parentId, childId, (ledger) => {
    const request = ledger.requests.find((entry) => entry.id === requestId);
    if (!request) return;
    request.state = 'declined';
    request.decidedAt = new Date(at).toISOString();
    request.decidedBy = by;
    request.refusal = reason;
    if (refusedBy) request.refusedBy = { ...refusedBy, at: request.decidedAt };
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
  return secretLedger(child).grants.filter((grant) => grant.sealed !== undefined && !grant.openedAt && !grant.revokedAt && !grant.failed && Date.parse(grant.until) > at.getTime());
}

/**
 * Close what the clock closed: an open request past its expiry, and a grant
 * past its ceiling, each losing its ciphertext. Returns whether anything
 * changed, so a caller can skip a write.
 */
export function sweepSecrets(parentId: string, childId: string, at: number): boolean {
  const child = childOf(parentId, childId);
  if (!child) return false;
  const expired = secretLedger(child).requests.some((entry) => (entry.state === 'open' || entry.state === 'forwarded') && Date.parse(entry.expiresAt) <= at);
  const ended = secretLedger(child).grants.some((grant) => grant.sealed !== undefined && Date.parse(grant.until) <= at);
  if (!expired && !ended) return false;
  write(parentId, childId, (ledger) => {
    for (const request of ledger.requests) {
      if ((request.state === 'open' || request.state === 'forwarded') && Date.parse(request.expiresAt) <= at) {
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
    if (request.state !== 'forwarded' || Date.parse(request.expiresAt) <= at.getTime()) continue;
    const last = request.chain?.at(-1);
    const left = request.hopsLeft ?? 0;
    lines.push(`${child.name}: secret request ${request.id} for ${request.name} was forwarded${last ? ` by ${last.byName} to ${last.to}` : ''} at ${last?.at ?? request.decidedAt}, and waits there until ${request.expiresAt}; ${left} hop${left === 1 ? '' : 's'} left`);
  }
  for (const grant of secretLedger(child).grants) {
    const by = grant.grantedBy ? ` granted by ${grant.grantedByName ?? grant.grantedBy}` : '';
    if (grant.revokeRequestedAt && !grant.revokedAt) {
      lines.push(`fail  ${child.name}: the value for ${grant.name}${grant.path ? ` at ${grant.path}` : ''} could not be deleted: ${grant.revokeFailed ?? 'the child\'s machine has not confirmed it'}; the grant stays open until its adapter confirms, and secret_revoke asks again`);
      continue;
    }
    if (grant.revokedAt) {
      lines.push(`${child.name}: the grant for ${grant.name}${by} was revoked at ${grant.revokedAt}: ${grant.reason ?? 'no reason given'}`);
      continue;
    }
    if (Date.parse(grant.until) <= at.getTime()) continue;
    const where = grant.path ? `, at ${grant.path}` : grant.openedAt ? '' : ', not opened yet';
    lines.push(`${child.name}: ${grant.name} is granted until ${grant.until}${where}${by}`);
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
  const live = (request: SecretRequest): boolean => (request.state === 'open' || request.state === 'forwarded') && Date.parse(request.expiresAt) > at;
  const needed = (grant: SecretGrant): boolean => grant.sealed !== undefined && !grant.revokedAt && Date.parse(grant.until) > at;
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

/**
 * The event a guardian reads for a request that a session below it forwarded.
 * It names the child that asked, the session that forwarded, and the limits
 * the guardian may not pass.
 */
export function forwardedRequestEvent(child: Pick<ChildRecord, 'name'>, request: SecretRequest): string {
  const origin = request.chainOrigin?.childName ?? request.recipientLabel?.split(',')[0] ?? 'a child below you';
  const left = request.hopsLeft ?? 0;
  return [
    `${origin} asks for the secret ${request.name}: ${request.purpose}`,
    `${child.name} forwarded it to you, and request ${request.id} is open here until ${request.expiresAt}. The value is sealed to ${origin}'s key ${request.kid}, so only that child can open it; you see ciphertext. ${left} hop${left === 1 ? '' : 's'} left, and the name and deadline cannot change.`,
    `Answer with secret_grant child ${child.name} request ${request.id} source env, forward it with secret_grant child ${child.name} request ${request.id} forward true, or decline with secret_grant child ${child.name} request ${request.id} decline true.`,
  ].join('\n');
}

/** The ceiling a grant gets from a guardian, never past the request it answers. */
export function grantUntilWithin(now: number, minutes: number | undefined, request: SecretRequest): number {
  return Math.min(grantUntil(now, minutes), Date.parse(request.expiresAt));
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
  kid: string;
  /** The ciphertext. Absent on a decline. */
  sealed?: SealedValue;
  /** The grant's ceiling, when one is granted. */
  until?: string;
  /** Set when the parent refused the request. */
  decline?: boolean;
  /** Why the parent refused, or why a grant was revoked. */
  reason?: string;
  /** The registry of the guardian that answered, when a forwarded request crossed down. */
  by?: string;
  /** The name that guardian goes by, so the child can say which level answered. */
  byName?: string;
  /** The child id of the forwarding session under the guardian, whose relay record carries the receipt back. */
  viaChild?: string;
  /** Every hop the request crossed, oldest first, so each record can name the whole chain. */
  chain?: SecretHop[];
}

/** The transport a daemon needs to reach a child's adapter, on this machine or another. */
export interface SecretTransport {
  /** Ask a child's adapter for a fresh recipient key. */
  askKey(host: string, parentId: string, childId: string, ask: SecretAsk): Promise<{ kid: string; publicKey: JsonWebKey }>;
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
  /** Ask the guardian above a forwarding session to take the request. */
  forward(up: { parentId: string; childId: string }, ask: ForwardedAsk): Promise<{ forwarded: boolean; reason?: string }>;
  /** Hand an answer down a route a forward built, to the child that asked. The top is the child record the request sits on. */
  deliverRoute(route: readonly SecretLeg[], delivery: SecretDelivery, top: { childId: string; host: string }): Promise<{ delivered: boolean; reason?: string }>;
  /** Ask for a value's deletion along a route a forward built. */
  revokeRoute(route: readonly SecretLeg[], request: string, name: string, reason: string, top: { childId: string; host: string }): Promise<{ dropped: boolean; reason?: string }>;
  /** Tell the level that granted a forwarded request what the child's adapter did, or that a lower level closed it. */
  learnUp(by: string, childId: string, notice: { secretTaken?: { request: string; kid?: string; path?: string; failed?: string }; secretDropped?: { request: string; outcome: 'dropped' | 'failed'; reason?: string } }): void;
}
