// The daemon's side of a secret: the six calls that make, answer and end a
// request. Each one runs for a session that a daemon holds a registry for, and
// each one writes through `src/core/secrets.ts`, the ledger's only writer.
//
// Three calls come from a parent's adapter: `secret_open` (which asks the
// child's adapter for a recipient key), `secret_seal` (which records the
// sealed value the parent's adapter made) and `secret_revoke`. Two come from a
// child's adapter: `secret_request` (its own ask) and `secret_taken` (what it
// did with a grant it was handed). One answers a key request: `secret_key`.
//
// The value never passes through here. A parent's adapter seals it and sends
// the ciphertext; this module records that, hands it on, and keeps the path the
// child's adapter wrote the plaintext to.
import { keyId, isSealed, checkPublicKey } from './sealed.ts';
import { readParent } from './registry.ts';
import { heldByAdoption } from './authority.ts';
import { childOfCaller, localParentOf, writeReport } from './report.ts';
import { readRelayRecord } from './relay-records.ts';
import { freedEntry, freedNotice } from './free.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import {
  SECRET_MAX_FORWARD_HOPS, addForwardedRequest, addRequest, childRequestRefusal, confirmRevoke, declineRequest, findRequest, forwardRefusal, forwardedRequestEvent,
  grantRefusal, grantTtlRefusal, grantUntil, grantUntilWithin, liveGrant, markDelivered, markForwarded, markForwardedAnswered, markOpened, nameRefusal,
  newSecretRequestId, openRequests, pendingGrants, purposeRefusal, recordForwardedGrant, recordGrant, requestEvent, requestRevoke, revokeGrant, secretLedger, sweepSecrets, ttlRefusal,
  type ForwardedAsk, type SecretDelivery, type SecretHop, type SecretLeg, type SecretRequest, type SecretTransport,
} from './secrets.ts';
import type { CallerIdentity, ChildRecord, ParentRecord } from './types.ts';

/** The tool a child calls to ask for a value. */
export const SECRET_REQUEST_TOOL = 'secret_request';
/** The tool a parent calls to have a value sealed to a child, from its own environment or a ciphertext it already holds. */
export const SECRET_GRANT_TOOL = 'secret_grant';
/** The tool a parent calls to get the public key of a child's open request, for a card. */
export const SECRET_RECIPIENT_TOOL = 'secret_recipient';
/** The tool a parent calls to revoke one grant. */
export const SECRET_REVOKE_TOOL = 'secret_revoke';
/** The call a child's adapter makes to answer a daemon's key request. */
export const SECRET_KEY_NOTICE = 'secret_key';
/** The call a child's adapter makes once it opened a grant, or could not. */
export const SECRET_TAKEN_NOTICE = 'secret_taken';
/** The call a child's adapter makes once it deleted a revoked value, or could not. */
export const SECRET_DROPPED_NOTICE = 'secret_dropped';

/** The call an adapter makes to send a child's request one level up, to its own parent. */
export const SECRET_FORWARD_CALL = 'secret_forward';

/** Every call this module answers, so the daemon's tool gate knows them. */
export const SECRET_CALL_NAMES = [SECRET_REQUEST_TOOL, SECRET_KEY_NOTICE, SECRET_TAKEN_NOTICE, SECRET_DROPPED_NOTICE, 'secret_open', 'secret_find', 'secret_seal', 'secret_decline', SECRET_FORWARD_CALL] as const;

/** What a parent's adapter needs to seal a value, and what it may show a person. */
export interface RecipientAnswer {
  request: string;
  name: string;
  kid: string;
  publicKey: JsonWebKey;
  expiresAt: string;
}

/** The session a call's registry names, or undefined for a call about a far child. */
function callerChild(caller: CallerIdentity): { parent: ParentRecord; child: ChildRecord } | undefined {
  return childOfCaller(caller);
}

/** The child a parent's call names, by id, name or pane, in this session's registry. */
export function namedChild(parent: ParentRecord, which: string): ChildRecord {
  const named = parent.children.find((entry) => entry.id === which) ?? parent.children.filter((entry) => entry.name === which)[0] ?? parent.children.filter((entry) => entry.paneId === which)[0];
  if (!named) {
    // A child this session freed is a peer now, and a secret request is not a peer's call (issue #322).
    const freed = freedEntry(parent, which);
    if (freed) throw new Error(freedNotice(freed));
    throw new Error(`this session started no child called ${which}. Use agent_list to see the children it has.`);
  }
  return named;
}

/**
 * A child asks for a value. The daemon records the request and its recipient
 * key, and wakes the parent with a needs-input event that names the value and
 * why the child wants it. Nothing is granted, and the value is not here.
 */
export async function secretRequest(ctx: { parentId: string }, args: Record<string, unknown>, caller: CallerIdentity): Promise<string> {
  const found = callerChild(caller);
  if (!found) throw new Error(`${SECRET_REQUEST_TOOL} came from a session no registry on this machine holds as a child. A request crosses to its parent's machine through the relay outbox, which this daemon writes when it holds the child's relay record.`);
  const { parent, child } = found;
  const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
  const purpose = typeof args['purpose'] === 'string' ? args['purpose'] : '';
  const refusedName = nameRefusal(name);
  if (refusedName) throw new Error(refusedName);
  const refusedPurpose = purposeRefusal(purpose);
  if (refusedPurpose) throw new Error(refusedPurpose);
  const refusedTtl = ttlRefusal(args['ttl_minutes']);
  if (refusedTtl) throw new Error(refusedTtl);
  const now = Date.now();
  const refused = childRequestRefusal(child, name, now);
  if (refused) throw new Error(refused);
  const key = args['publicKey'];
  const keyProblem = checkPublicKey(key);
  if (keyProblem) throw new Error(`the recipient key this adapter sent cannot be used: ${keyProblem}. Nothing was recorded.`);
  const jwk = key as JsonWebKey;
  const kid = typeof args['kid'] === 'string' ? args['kid'].trim() : '';
  if (!kid) throw new Error('the request carries no kid, the id of the recipient key. Nothing was recorded.');
  // The adapter names the key; this checks the name against the key rather than trusting it.
  const thumbprint = await keyId(jwk);
  if (thumbprint !== kid) throw new Error(`the request's kid ${kid} is not the thumbprint of the key it carries (${thumbprint}). Nothing was recorded.`);
  const request = addRequest(parent.id, child.id, {
    name,
    purpose,
    requestedBy: 'child',
    kid,
    publicKey: jwk,
    now,
    ...(args['ttl_minutes'] === undefined ? {} : { ttlMinutes: args['ttl_minutes'] as number }),
  });
  writeReport({
    parentId: parent.id,
    parentPaneId: parent.paneId,
    childId: child.id,
    childName: child.name,
    paneId: child.paneId,
    status: 'needs-input',
    text: requestEvent(child, request),
  });
  return [
    `Asked your parent for ${name}, as request ${request.id}, open until ${request.expiresAt}: ${request.purpose}`,
    `The value is sealed to your key ${request.kid}. When the answer comes, Bellwether writes it to a file on this machine and tells you the path; it never appears in your conversation. Carry on with what you can do meanwhile.`,
  ].join('\n');
}

/**
 * Find the newest request a child made for a name, without creating one. A
 * parent's adapter reads it to seal a value to the key the child already made,
 * and to answer by name.
 */
export function secretFind(ctx: { parentId: string }, args: Record<string, unknown>): string {
  const parent = readParent(ctx.parentId);
  if (!parent) throw new Error(`No Bellwether registry for ${ctx.parentId}.`);
  const child = namedChild(parent, String(args['child'] ?? ''));
  const requestId = typeof args['request'] === 'string' ? args['request'].trim() : '';
  const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
  const request = findRequest(child, requestId ? { request: requestId } : { name });
  if (!request) throw new Error(`${child.name} has no secret request ${requestId || `for ${name}`}.${name ? ` Ask it to call ${SECRET_REQUEST_TOOL}, or open one with ${SECRET_RECIPIENT_TOOL}.` : ''}`);
  return JSON.stringify({ ...answerFor(request), state: request.state, purpose: request.purpose });
}

/** The parent asks for, or reuses, a request for a child, and gets the key to seal to. */
export async function secretOpen(ctx: { parentId: string; secretTransport?: SecretTransport }, args: Record<string, unknown>): Promise<string> {
  const parent = readParent(ctx.parentId);
  if (!parent) throw new Error(`No Bellwether registry for ${ctx.parentId}.`);
  const child = namedChild(parent, String(args['child'] ?? ''));
  const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
  const refusedName = nameRefusal(name);
  if (refusedName) throw new Error(refusedName);
  const purpose = typeof args['purpose'] === 'string' && args['purpose'].trim() ? args['purpose'] : `a value this session seals for ${child.name}`;
  const refusedPurpose = purposeRefusal(purpose);
  if (refusedPurpose) throw new Error(refusedPurpose);
  const refusedTtl = ttlRefusal(args['ttl_minutes']);
  if (refusedTtl) throw new Error(refusedTtl);
  const now = Date.now();
  const transport = ctx.secretTransport;
  if (!transport) throw new Error('this daemon cannot reach a child\'s adapter, so no key can be made for the value. Nothing was recorded.');
  // Only a process that loaded Bellwether at its start can hold a key outside
  // the model, and Bellwether never types into an adopted child's pane to put
  // one there, so an adopted child takes no sealed value.
  if (heldByAdoption(child)) throw new Error(`${child.name} is an adopted session: Bellwether did not start it, and its adapter cannot make a key for a value. Nothing was recorded. Its turns still report, and agent_send reaches it as it did.`);
  const open = openRequests(child, new Date(now)).find((entry) => entry.name === name);
  if (open) return JSON.stringify(answerFor(open));
  const live = liveGrant(child, name, new Date(now));
  if (live) throw new Error(`${child.name} already holds ${name} until ${live.until}, under request ${live.request}. Revoke it with ${SECRET_REVOKE_TOOL} before sealing another.`);
  const request = newSecretRequestId();
  const key = await transport.askKey(hostOfChild(child), parent.id, child.id, { request, name });
  const keyProblem = checkPublicKey(key.publicKey);
  if (keyProblem) throw new Error(`${child.name}'s adapter answered with a key that cannot be used: ${keyProblem}. Nothing was recorded.`);
  const recorded = addRequest(parent.id, child.id, {
    id: request,
    name,
    purpose,
    requestedBy: 'parent',
    kid: key.kid,
    publicKey: key.publicKey,
    recipientLabel: `${child.name}, request ${request}`,
    now,
    ...(args['ttl_minutes'] === undefined ? {} : { ttlMinutes: args['ttl_minutes'] as number }),
  });
  return JSON.stringify(answerFor(recorded));
}

function answerFor(request: SecretRequest): RecipientAnswer {
  return { request: request.id, name: request.name, kid: request.kid, publicKey: request.publicKey, expiresAt: request.expiresAt };
}

/**
 * Send a child's request one level up, to the session that is this session's
 * own parent. The request keeps the child's name, purpose, recipient key and
 * expiry, so a guardian above can seal to the child alone. A guardian that
 * forwards changes nothing else: one request still takes one answer.
 */
export async function secretForward(ctx: { parentId: string; secretTransport?: SecretTransport }, args: Record<string, unknown>, caller: CallerIdentity): Promise<string> {
  const parent = readParent(ctx.parentId);
  if (!parent) throw new Error(`No Bellwether registry for ${ctx.parentId}.`);
  const requestId = typeof args['request'] === 'string' ? args['request'].trim() : '';
  const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
  const child = args['child'] ? namedChild(parent, String(args['child'])) : parent.children.find((entry) => findRequest(entry, requestId ? { request: requestId } : { name })) ?? undefined;
  if (!child) throw new Error(`${SECRET_FORWARD_CALL} needs child, or a request that one of this session's children holds.`);
  const request = findRequest(child, requestId ? { request: requestId } : { name });
  if (!request) throw new Error(`${child.name} has no secret request ${requestId || name}.`);
  const refusal = forwardRefusal(request, Date.now());
  if (refusal) throw new Error(refusal);
  const transport = ctx.secretTransport;
  if (!transport) throw new Error('this daemon cannot reach a session above it, so the request cannot be forwarded. Nothing was changed.');
  if (!caller.childId) throw new Error('only a session that is itself a child of another session can forward a request up the chain. This session is the top of its tree, so it must grant the request or decline it.');

  const named = caller.reportsTo ? readParent(caller.reportsTo) : undefined;
  const ownRecord = named?.children.find((entry) => entry.id === caller.childId);
  const own = named && ownRecord ? { parent: named, child: ownRecord } : caller.reportsTo ? undefined : localParentOf(caller.childId);
  const relay = own ? undefined : readRelayRecord(caller.childId);
  if (!own && !relay) throw new Error(`this session (child ${caller.childId}) has no parent on this machine and no relay record for one on another machine, so it is the top of the tree. Grant the request or decline it; there is no guardian above.`);
  const up = own ? { parentId: own.parent.id, childId: own.child.id } : { parentId: relay!.parentId, childId: relay!.childId };
  const byName = own?.child.name ?? relay?.name ?? caller.childId;
  const now = Date.now();
  const hop: SecretHop = { by: caller.childId, byName, to: up.parentId, at: new Date(now).toISOString() };
  const chainOrigin = request.chainOrigin ?? { parentId: parent.id, childId: child.id, childName: child.name };
  const route: SecretLeg[] = [{ parentId: parent.id, childId: child.id, host: hostOfChild(child) }, ...(request.route ?? [])];
  const chain = [...(request.chain ?? []), hop];
  const hopsLeft = Math.max(0, Math.min(request.hopsLeft ?? SECRET_MAX_FORWARD_HOPS, SECRET_MAX_FORWARD_HOPS) - 1);
  const ask: ForwardedAsk = {
    request: request.id,
    name: request.name,
    purpose: request.purpose,
    kid: request.kid,
    publicKey: request.publicKey,
    expiresAt: request.expiresAt,
    originExpiresAt: request.originExpiresAt ?? request.expiresAt,
    route,
    chain,
    hopsLeft,
    chainOrigin,
  };
  const answer = await transport.forward(up, ask);
  if (!answer.forwarded) throw new Error(`the request could not be forwarded: ${answer.reason ?? 'the guardian above could not be told'}. Nothing was changed.`);
  markForwarded(parent.id, child.id, request.id, hop, route, chainOrigin, now);
  return [
    `Forwarded ${chainOrigin.childName}'s request ${request.id} for ${request.name} to ${up.parentId}, as ${byName}.`,
    `It keeps ${chainOrigin.childName}'s key ${request.kid} and its deadline ${request.expiresAt}, with ${hopsLeft} hop${hopsLeft === 1 ? '' : 's'} left. ${hopsLeft === 0 ? 'That was the last hop, so the guardian there must grant it or decline it.' : 'That session now has the request and must act on it.'}`,
  ].join('\n');
}

/** The parent hands a sealed value, or a refusal, for one request. */
export async function secretSeal(ctx: { parentId: string; secretTransport?: SecretTransport }, args: Record<string, unknown>, caller: CallerIdentity = {}): Promise<string> {
  const parent = readParent(ctx.parentId);
  if (!parent) throw new Error(`No Bellwether registry for ${ctx.parentId}.`);
  const requestId = typeof args['request'] === 'string' ? args['request'].trim() : '';
  if (!requestId) throw new Error(`${SECRET_GRANT_TOOL} needs request, the id of the request to answer.`);
  // A request may be named by the child instead, which finds its newest request.
  const child = args['child'] ? namedChild(parent, String(args['child'])) : parent.children.find((entry) => findRequest(entry, { request: requestId })) ?? undefined;
  if (!child) throw new Error(`no child of this session holds request ${requestId}.`);
  const request = findRequest(child, { request: requestId });
  if (!request) throw new Error(`${child.name} has no secret request ${requestId}.`);
  const now = Date.now();
  const transport = ctx.secretTransport;
  if (!transport) throw new Error('this daemon cannot reach a child\'s adapter, so nothing can be delivered. Nothing was recorded.');
  const by = typeof args['source'] === 'string' && args['source'] ? args['source'] : 'sealed';
  const guardian = guardianNameOf(caller, parent);
  const route = request.route;
  const crossed = route ? { by: parent.id, byName: guardian, viaChild: child.id, ...(request.chain ? { chain: request.chain } : {}) } : {};

  if (args['decline'] === true) {
    const reason = typeof args['reason'] === 'string' && args['reason'].trim() ? args['reason'].trim() : 'your parent declined it';
    const refused = request.state === 'open' ? undefined : `request ${request.id} was already ${request.state}, so there is nothing to decline.`;
    if (refused) throw new Error(refused);
    declineRequest(parent.id, child.id, request.id, reason, by, now, route ? { id: parent.id, name: guardian } : undefined);
    const delivery: SecretDelivery = { request: request.id, name: request.name, kid: request.kid, decline: true, reason, ...crossed };
    const answer = route ? await transport.deliverRoute(route, delivery, { childId: child.id, host: hostOfChild(child) }) : await transport.deliver(hostOfChild(child), parent.id, child.id, delivery);
    return `Declined ${child.name}'s request ${request.id} for ${request.name}: ${reason}.${route ? ` ${guardian} declined it, and the child learns which guardian did.` : ''}${answer.delivered ? ' The child was told.' : ` The child's adapter is not connected, so it will read the refusal when it reconnects: ${answer.reason}`}`;
  }

  const kid = typeof args['kid'] === 'string' ? args['kid'].trim() : '';
  if (!kid) throw new Error('the grant carries no kid. It must name the key its value was sealed to, the kid the request recorded.');
  if (!isSealed(args['sealed'])) throw new Error(`the grant's sealed value is not in the RSA-OAEP-256+A256GCM format. Bellwether records ciphertext only, never a plain value: seal the value to the request's key instead of pasting it.`);
  const ttlProblem = grantTtlRefusal(args['ttl_minutes']);
  if (ttlProblem) throw new Error(ttlProblem);
  const refused = grantRefusal(child, request, kid, now);
  if (refused) throw new Error(refused);
  const minutes = typeof args['ttl_minutes'] === 'number' ? (args['ttl_minutes'] as number) : undefined;
  const until = route ? grantUntilWithin(now, minutes, request) : grantUntil(now, minutes);
  const grant = route
    ? recordForwardedGrant(parent.id, child.id, { request, kid, sealed: args['sealed'], until, by: parent.id, byName: guardian, viaChild: child.id, chain: request.chain ?? [] }, now)
    : recordGrant(parent.id, child.id, { request, kid, sealed: args['sealed'], source: by, until, by, at: now });
  const delivery: SecretDelivery = { request: request.id, name: request.name, kid, sealed: grant.sealed, until: grant.until, ...crossed };
  const answer = route ? await transport.deliverRoute(route, delivery, { childId: child.id, host: hostOfChild(child) }) : await transport.deliver(hostOfChild(child), parent.id, child.id, delivery);
  if (answer.delivered) markDelivered(parent.id, child.id, request.id, now);
  return [
    `Granted ${child.name} ${request.name}${route ? ` for ${request.chainOrigin?.childName ?? 'the child below'}` : ''}, sealed to key ${kid}, under request ${request.id} until ${grant.until}.${route ? ` ${guardian} is the guardian that answered, and every record on the chain names it.` : ''}`,
    answer.delivered
      ? 'The ciphertext went to the child\'s adapter, which opens it with the key it made for this request and writes the value to a file on its machine. The value is not on this record, in this conversation or in any log.'
      : `The ciphertext is on this record until it can be delivered, because ${answer.reason ?? 'its adapter is not connected'}. A later connection is handed it once.`,
  ].join('\n');
}

/**
 * The parent revokes a grant, and the child's adapter deletes the file. A
 * value the child never opened leaves no file anywhere, so that case ends
 * here. A value the adapter wrote must be deleted on its own machine, and this
 * waits for that machine to say so: a revoke that never landed leaves the
 * grant open and the record names why (issue #321). A grant a guardian above
 * this level made is a mirror, so the revoke deletes the file here and tells
 * that guardian, which closes its own record.
 */
export async function secretRevoke(ctx: { parentId: string; secretTransport?: SecretTransport }, args: Record<string, unknown>, caller: CallerIdentity): Promise<string> {
  const parent = readParent(ctx.parentId);
  if (!parent) throw new Error(`No Bellwether registry for ${ctx.parentId}.`);
  const requestId = typeof args['request'] === 'string' ? args['request'].trim() : '';
  const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
  const child = args['child'] ? namedChild(parent, String(args['child'])) : parent.children.find((entry) => findRequest(entry, requestId ? { request: requestId } : { name })) ?? undefined;
  if (!child) throw new Error(`${SECRET_REVOKE_TOOL} needs child, or a request that one of this session's children holds.`);
  const request = findRequest(child, requestId ? { request: requestId } : { name });
  if (!request) throw new Error(`${child.name} has no secret request ${requestId || name}.`);
  const grant = secretLedger(child).grants.find((entry) => entry.request === request.id);
  if (!grant) throw new Error(`${child.name} has no grant under request ${request.id}. There is nothing to revoke.`);
  if (grant.revokedAt) return `${request.name} was already revoked at ${grant.revokedAt}.`;
  const reason = typeof args['reason'] === 'string' && args['reason'].trim() ? args['reason'].trim() : `revoked by ${whoAsked(caller)}`;
  const now = Date.now();
  const transport = ctx.secretTransport;

  // This level holds a mirror of a grant made above it. It can delete the
  // child's file, and it tells that guardian, which closes the record it kept.
  if (grant.grantedBy && grant.grantedBy !== parent.id) {
    const guardian = grant.grantedByName ?? grant.grantedBy;
    const tell = (notice: { request: string; outcome: 'dropped' | 'failed'; reason?: string }): void => {
      if (transport && grant.viaChild) transport.learnUp(grant.grantedBy!, grant.viaChild, { secretDropped: notice });
    };
    if (!grant.openedAt) {
      revokeGrant(parent.id, child.id, request.id, reason, now);
      tell({ request: request.id, outcome: 'dropped' });
      return `Revoked ${child.name}'s grant for ${request.name} under request ${request.id}: ${reason}. No machine wrote a file for it, and ${guardian} is told so its record closes.`;
    }
    if (!transport) {
      requestRevoke(parent.id, child.id, request.id, reason, "this daemon cannot reach the child's adapter", now);
      return `Revocation of ${request.name} for ${child.name} could not be delivered: this daemon cannot reach the child's adapter. The grant at ${guardian} stays open, and secret_revoke asks again when a link exists.`;
    }
    let answer: { dropped: boolean; reason?: string };
    try {
      answer = await transport.revoke(hostOfChild(child), parent.id, child.id, request.id, request.name, reason);
    } catch (error) {
      answer = { dropped: false, reason: (error as Error).message };
    }
    if (!answer.dropped) {
      const failure = answer.reason ?? "the child's adapter did not confirm the delete";
      requestRevoke(parent.id, child.id, request.id, reason, failure, now);
      tell({ request: request.id, outcome: 'failed', reason: failure });
      return `Revocation of ${request.name} for ${child.name} did not reach its machine: ${failure}. The grant at ${guardian} stays open and the record says why.`;
    }
    confirmRevoke(parent.id, child.id, request.id, now);
    tell({ request: request.id, outcome: 'dropped' });
    return `Revoked ${child.name}'s grant for ${request.name} under request ${request.id}: ${reason}. The value's file is deleted, and ${guardian} is told so its record closes.`;
  }

  // The guardian that answered a forwarded request owns its record, and the
  // route takes the delete down to the child that asked.
  if (request.route) {
    if (!transport) {
      requestRevoke(parent.id, child.id, request.id, reason, "this daemon cannot reach the machine below", now);
      return `Revocation of ${request.name} for ${child.name} could not be delivered: this daemon cannot reach the machine below. The grant stays open, and secret_revoke asks again when a link exists.`;
    }
    let answer: { dropped: boolean; reason?: string };
    try {
      answer = await transport.revokeRoute(request.route, request.id, request.name, reason, { childId: child.id, host: hostOfChild(child) });
    } catch (error) {
      answer = { dropped: false, reason: (error as Error).message };
    }
    if (!answer.dropped) {
      const failure = answer.reason ?? "the child's adapter did not confirm the delete";
      requestRevoke(parent.id, child.id, request.id, reason, failure, now);
      return `Revocation of ${request.name} for ${child.name} did not reach its machine: ${failure}. The grant stays open and the record says why; secret_revoke asks again, and the child's next connection repeats the delete.`;
    }
    confirmRevoke(parent.id, child.id, request.id, now);
    return `Revoked ${child.name}'s grant for ${request.name} under request ${request.id}: ${reason}. The ciphertext is gone from the record, and the child's file is deleted down the chain.`;
  }

  // Nothing the child can read: no adapter ever opened this grant, or its
  // open failed. There is no file to delete, so the record closes it here, and
  // a push still goes out where an adapter may hold a stale copy.
  if (!grant.openedAt) {
    revokeGrant(parent.id, child.id, request.id, reason, now);
    if (transport) await transport.revoke(hostOfChild(child), parent.id, child.id, request.id, request.name, reason).catch(() => ({ dropped: false }));
    return `Revoked ${child.name}'s grant for ${request.name} under request ${request.id}: ${reason}. The ciphertext is gone from the record, and no machine wrote a file for it.`;
  }

  const where = grant.path ? `the file at ${grant.path}` : 'the file the adapter wrote';
  if (!transport) {
    requestRevoke(parent.id, child.id, request.id, reason, "this daemon cannot reach the child's adapter", now);
    return `Revocation of ${request.name} for ${child.name} could not be delivered: this daemon cannot reach the child's adapter. The file at ${grant.path ?? 'the path its adapter recorded'} stays until the grant's ceiling, which is ${grant.until}. The grant stays open, and secret_revoke asks again when a link exists.`;
  }
  let answer: { dropped: boolean; reason?: string };
  try {
    answer = await transport.revoke(hostOfChild(child), parent.id, child.id, request.id, request.name, reason);
  } catch (error) {
    answer = { dropped: false, reason: (error as Error).message };
  }
  if (!answer.dropped) {
    const failure = answer.reason ?? "the child's adapter did not confirm the delete";
    requestRevoke(parent.id, child.id, request.id, reason, failure, now);
    return `Revocation of ${request.name} for ${child.name} did not reach its machine: ${failure}. The file at ${grant.path ?? 'the path its adapter recorded'} stays until the grant's ceiling, which is ${grant.until}. The grant stays open and the record says why; secret_revoke asks again, and the child's next connection repeats the delete.`;
  }
  confirmRevoke(parent.id, child.id, request.id, now);
  return `Revoked ${child.name}'s grant for ${request.name} under request ${request.id}: ${reason}. The ciphertext is gone from the record, and ${where} is deleted on ${hostOfChild(child) === LOCAL_HOST ? 'this machine' : `machine ${hostOfChild(child)}`}.`;
}

function whoAsked(caller: CallerIdentity): string {
  return caller.childId ? `child ${caller.childId}` : 'the parent session';
}

/**
 * The name the session that answered a forwarded request goes by: its own
 * name as a child below its parent, when a record here or on another machine
 * holds one, and its session id for a root.
 */
function guardianNameOf(caller: CallerIdentity, parent: ParentRecord): string {
  if (caller.childId) {
    const named = caller.reportsTo ? readParent(caller.reportsTo) : undefined;
    const own = named?.children.some((entry) => entry.id === caller.childId) ? { child: named!.children.find((entry) => entry.id === caller.childId)! } : localParentOf(caller.childId);
    if (own?.child.name) return own.child.name;
    const relay = readRelayRecord(caller.childId);
    if (relay?.name) return relay.name;
  }
  return caller.session ?? parent.session ?? parent.id;
}

/** A child's adapter answers the key request a daemon pushed to it. */
export function secretKey(ctx: { secretTransport?: SecretTransport }, args: Record<string, unknown>, caller: CallerIdentity): string {
  const nonce = typeof args['nonce'] === 'string' ? args['nonce'] : '';
  const kid = typeof args['kid'] === 'string' ? args['kid'] : '';
  const publicKey = args['publicKey'];
  if (!nonce || !kid) throw new Error('a key answer needs both nonce and kid.');
  const problem = checkPublicKey(publicKey);
  if (problem) throw new Error(`the key answer carries no usable public key: ${problem}`);
  if (!ctx.secretTransport) throw new Error('this daemon is not waiting for a key.');
  return ctx.secretTransport.answerKey(caller, { nonce, kid, publicKey: publicKey as JsonWebKey });
}

/** A child's adapter reports what it did with a grant. */
export function secretTaken(ctx: { parentId: string; secretTransport?: SecretTransport }, args: Record<string, unknown>, caller: CallerIdentity): string {
  const found = callerChild(caller);
  if (!found) return 'This daemon holds no registry for that child on this machine; the machine that holds its record keeps the outcome.';
  const requestId = typeof args['request'] === 'string' ? args['request'].trim() : '';
  if (!requestId) throw new Error('secret_taken needs request.');
  const failed = typeof args['failed'] === 'string' && args['failed'].trim() ? args['failed'].trim() : undefined;
  const path = typeof args['path'] === 'string' && args['path'].trim() ? args['path'].trim() : undefined;
  const kid = typeof args['kid'] === 'string' && args['kid'] ? (args['kid'] as string) : undefined;
  const grant = markOpened(found.parent.id, found.child.id, requestId, { ...(failed ? { failed } : {}), ...(path ? { path } : {}), ...(kid ? { kid } : {}) }, Date.now());
  // A grant a guardian above this level made keeps its record up there, so the
  // receipt crosses back along the chain the forward built.
  if (grant?.grantedBy && grant.grantedBy !== found.parent.id && grant.viaChild) {
    ctx.secretTransport?.learnUp(grant.grantedBy, grant.viaChild, { secretTaken: { request: requestId, ...(kid ? { kid } : {}), ...(path ? { path } : {}), ...(failed ? { failed } : {}) } });
  }
  return failed ? `Recorded that request ${requestId} could not be opened: ${failed}` : `Recorded that request ${requestId} was opened${path ? ` at ${path}` : ''}.`;
}

/**
 * The child's adapter reports that it deleted a revoked value, or could not.
 * A caller waiting on that machine takes the answer; with none waiting, the
 * outcome goes on the record, which is what a replayed revoke after a
 * reconnect needs.
 */
export function secretDropped(ctx: { parentId: string; secretTransport?: SecretTransport }, args: Record<string, unknown>, caller: CallerIdentity): string {
  const request = typeof args['request'] === 'string' ? args['request'].trim() : '';
  if (!request) throw new Error('secret_dropped needs request.');
  const outcome = args['outcome'] === 'failed' ? 'failed' : 'dropped';
  const reason = typeof args['reason'] === 'string' && args['reason'].trim() ? (args['reason'] as string).trim() : undefined;
  if (ctx.secretTransport?.answerDropped(caller, { request, outcome, ...(reason ? { reason } : {}) }) === true) return 'The waiting revocation takes that answer.';
  const found = callerChild(caller);
  if (!found) return 'This daemon holds no registry for that child on this machine; the machine that keeps its record writes the outcome.';
  const grant = secretLedger(found.child).grants.find((entry) => entry.request === request);
  if (outcome === 'dropped') {
    const closed = confirmRevoke(found.parent.id, found.child.id, request, Date.now());
    if (closed?.grantedBy && closed.grantedBy !== found.parent.id && closed.viaChild) {
      ctx.secretTransport?.learnUp(closed.grantedBy, closed.viaChild, { secretDropped: { request, outcome: 'dropped' } });
    }
    return `Recorded that the value for request ${request} is deleted.`;
  }
  requestRevoke(found.parent.id, found.child.id, request, grant?.reason ?? 'revoked by the parent', reason ?? 'the adapter could not delete the file', Date.now());
  if (grant?.grantedBy && grant.grantedBy !== found.parent.id && grant.viaChild) {
    ctx.secretTransport?.learnUp(grant.grantedBy, grant.viaChild, { secretDropped: { request, outcome: 'failed', ...(reason ? { reason } : {}) } });
  }
  return `Recorded that request ${request}'s file could not be deleted: ${reason ?? 'no reason given'}`;
}

/**
 * What a child's next hello is handed: the grants that were recorded and not
 * opened. A grant whose value was sealed to a key from an adapter process that
 * has since ended fails on the adapter side, which reports it, and the record
 * says why rather than holding a ciphertext nothing can open.
 */
export function grantsToReplay(child: ChildRecord): SecretDelivery[] {
  return pendingGrants(child).flatMap((grant) => (
    grant.sealed ? [{ request: grant.request, name: grant.name, kid: grant.kid, sealed: grant.sealed, until: grant.until, ...(grant.grantedBy ? { by: grant.grantedBy } : {}), ...(grant.grantedByName ? { byName: grant.grantedByName } : {}), ...(grant.viaChild ? { viaChild: grant.viaChild } : {}) }] : []
  ));
}

/** The grants a parent's daemon hands to a child's adapter from this machine. */
export function hostOfChild(child: ChildRecord): string {
  return child.host ?? LOCAL_HOST;
}

/**
 * A child's request that crossed from the machine it runs on, through that
 * machine's relay outbox. The daemon there holds only the relay record, so
 * this daemon, which holds the child's record, writes the request here and
 * wakes the parent. The answer goes back as the relay acknowledgement.
 */
export function acceptSecretRequestFromAfar(parentId: string, childId: string, host: string, ask: { request: string; name: string; purpose: string; ttlMinutes?: number; kid: string; publicKey: JsonWebKey }): { answer?: string; refused?: string } {
  const parent = readParent(parentId);
  const child = parent?.children.find((entry) => entry.id === childId);
  if (!parent || !child) return { refused: `this machine holds no child ${childId} of parent ${parentId}` };
  const refusedName = nameRefusal(ask.name);
  if (refusedName) return { refused: refusedName };
  const refusedPurpose = purposeRefusal(ask.purpose);
  if (refusedPurpose) return { refused: refusedPurpose };
  const refusedTtl = ttlRefusal(ask.ttlMinutes);
  if (refusedTtl) return { refused: refusedTtl };
  const problem = checkPublicKey(ask.publicKey);
  if (problem) return { refused: `the recipient key cannot be used: ${problem}` };
  const now = Date.now();
  const refused = childRequestRefusal(child, ask.name, now);
  if (refused) return { refused };
  if (secretLedger(child).requests.some((entry) => entry.id === ask.request)) return { answer: `The request ${ask.request} was already recorded.` };
  const request = addRequest(parent.id, child.id, {
    id: ask.request,
    name: ask.name,
    purpose: ask.purpose,
    requestedBy: 'child',
    kid: ask.kid,
    publicKey: ask.publicKey,
    now,
    ...(ask.ttlMinutes === undefined ? {} : { ttlMinutes: ask.ttlMinutes }),
  });
  writeReport({
    parentId: parent.id,
    parentPaneId: parent.paneId,
    childId: child.id,
    childName: child.name,
    paneId: child.paneId,
    status: 'needs-input',
    text: requestEvent(child, request),
  });
  return { answer: `The parent was told: request ${request.id} for ${request.name}, open until ${request.expiresAt}.` };
}

/**
 * A request a session here forwarded one level up, which arrived through this
 * machine's relay outbox. The daemon that holds the forwarding session's
 * record writes the request on it and wakes the guardian. Nothing about the
 * value crosses: only the child's name, purpose, key and expiry.
 */
export function acceptSecretForward(parentId: string, childId: string, ask: ForwardedAsk): { answer?: string; refused?: string } {
  const parent = readParent(parentId);
  const child = parent?.children.find((entry) => entry.id === childId);
  if (!parent || !child) return { refused: `this machine holds no child ${childId} of parent ${parentId}` };
  if (secretLedger(child).requests.some((entry) => entry.id === ask.request)) return { answer: `The request ${ask.request} was already recorded.` };
  try {
    const request = addForwardedRequest(parent.id, child.id, ask);
    writeReport({
      parentId: parent.id,
      parentPaneId: parent.paneId,
      childId: child.id,
      childName: child.name,
      paneId: child.paneId,
      status: 'needs-input',
      text: forwardedRequestEvent(child, request),
    });
    return { answer: `The parent was told: request ${request.id} for ${request.name}, forwarded by ${child.name}, open until ${request.expiresAt}.` };
  } catch (error) {
    return { refused: (error as Error).message };
  }
}

/** What a child's adapter did with a grant, reported from the machine it runs on. */
export function learnSecretTaken(parentId: string, childId: string, taken: { request: string; kid?: string; path?: string; failed?: string }, at: number): boolean {
  const parent = readParent(parentId);
  if (!parent?.children.some((entry) => entry.id === childId)) return false;
  return Boolean(markOpened(parentId, childId, taken.request, { ...(taken.path ? { path: taken.path } : {}), ...(taken.kid ? { kid: taken.kid } : {}), ...(taken.failed ? { failed: taken.failed } : {}) }, at));
}
