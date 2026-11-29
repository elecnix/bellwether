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
import { childOfCaller, writeReport } from './report.ts';
import { freedEntry, freedNotice } from './free.ts';
import { LOCAL_HOST } from './machine.ts';
import {
  addRequest, childRequestRefusal, confirmRevoke, declineRequest, endEarlierInstance, findRequest, grantRefusal, grantTtlRefusal, grantUntil, liveGrant, markDelivered, markOpened, nameRefusal,
  newSecretRequestId, openRequests, pendingGrants, purposeRefusal, recordGrant, refusalHanded, refusalTold, refusalsToTell, requestEvent, requestRevoke, revokeGrant, secretLedger, sweepSecrets, ttlRefusal,
  type SecretDelivery, type SecretRequest, type SecretTransport,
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

/** Every call this module answers, so the daemon's tool gate knows them. */
export const SECRET_CALL_NAMES = [SECRET_REQUEST_TOOL, SECRET_KEY_NOTICE, SECRET_TAKEN_NOTICE, SECRET_DROPPED_NOTICE, 'secret_open', 'secret_find', 'secret_seal', 'secret_decline'] as const;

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
    ...(caller.instance ? { instance: caller.instance } : {}),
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
    ...(key.instance ? { instance: key.instance } : {}),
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

/** The parent hands a sealed value, or a refusal, for one request. */
export async function secretSeal(ctx: { parentId: string; secretTransport?: SecretTransport }, args: Record<string, unknown>): Promise<string> {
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

  if (args['decline'] === true) {
    const reason = typeof args['reason'] === 'string' && args['reason'].trim() ? args['reason'].trim() : 'your parent declined it';
    const refused = request.state === 'open' ? undefined : `request ${request.id} was already ${request.state}, so there is nothing to decline.`;
    if (refused) throw new Error(refused);
    declineRequest(parent.id, child.id, request.id, reason, by, now);
    const answer = await transport.deliver(hostOfChild(child), parent.id, child.id, { request: request.id, name: request.name, kid: request.kid, decline: true, reason });
    // The refusal is handed over once: the record holds it for the child's
    // next connection, either here or on the machine that runs the child
    // (issue #319), so a session that was away still hears why.
    if (answer.delivered) refusalHanded(parent.id, child.id, request.id, now);
    return `Declined ${child.name}'s request ${request.id} for ${request.name}: ${reason}.${answer.delivered ? ' The child was told, or its machine holds the refusal for its next connection.' : ` Nothing could be handed over, so the record holds the refusal for the child's next connection: ${answer.reason}`}`;
  }

  const kid = typeof args['kid'] === 'string' ? args['kid'].trim() : '';
  if (!kid) throw new Error('the grant carries no kid. It must name the key its value was sealed to, the kid the request recorded.');
  if (!isSealed(args['sealed'])) throw new Error(`the grant's sealed value is not in the RSA-OAEP-256+A256GCM format. Bellwether records ciphertext only, never a plain value: seal the value to the request's key instead of pasting it.`);
  const ttlProblem = grantTtlRefusal(args['ttl_minutes']);
  if (ttlProblem) throw new Error(ttlProblem);
  const refused = grantRefusal(child, request, kid, now);
  if (refused) throw new Error(refused);
  const until = grantUntil(now, typeof args['ttl_minutes'] === 'number' ? (args['ttl_minutes'] as number) : undefined);
  const grant = recordGrant(parent.id, child.id, { request, kid, sealed: args['sealed'], source: by, until, by, at: now, ...(request.instance ? { instance: request.instance } : {}) });
  const answer = await transport.deliver(hostOfChild(child), parent.id, child.id, { request: request.id, name: request.name, kid, sealed: grant.sealed, until: grant.until });
  if (answer.delivered) markDelivered(parent.id, child.id, request.id, now);
  return [
    `Granted ${child.name} ${request.name}, sealed to key ${kid}, under request ${request.id} until ${grant.until}.`,
    answer.delivered
      ? 'The ciphertext went to its adapter, which opens it with the key it made for this request and writes the value to a file on its machine. The value is not on this record, in this conversation or in any log.'
      : `The ciphertext is on the child's record until it can be delivered, because ${answer.reason ?? 'its adapter is not connected'}. A later connection is handed it once.`,
  ].join('\n');
}

/**
 * The parent revokes a grant, and the child's adapter deletes the file. A
 * value the child never opened leaves no file anywhere, so that case ends
 * here. A value the adapter wrote must be deleted on its own machine, and this
 * waits for that machine to say so: a revoke that never landed leaves the
 * grant open and the record names why (issue #321).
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
export function secretTaken(ctx: { parentId: string }, args: Record<string, unknown>, caller: CallerIdentity): string {
  const found = callerChild(caller);
  if (!found) return 'This daemon holds no registry for that child on this machine; the machine that holds its record keeps the outcome.';
  const requestId = typeof args['request'] === 'string' ? args['request'].trim() : '';
  if (!requestId) throw new Error('secret_taken needs request.');
  const failed = typeof args['failed'] === 'string' && args['failed'].trim() ? args['failed'].trim() : undefined;
  const path = typeof args['path'] === 'string' && args['path'].trim() ? args['path'].trim() : undefined;
  // A declined or ended request has no value to open, so the adapter's report
  // is the news that its session was told: the record keeps the refusal from
  // going out again (issue #319).
  const request = findRequest(found.child, { request: requestId });
  if (request && (request.state === 'declined' || request.state === 'ended')) {
    refusalTold(found.parent.id, found.child.id, requestId, Date.now());
    return `Recorded that the refusal of request ${requestId} reached its session.`;
  }
  markOpened(found.parent.id, found.child.id, requestId, { ...(failed ? { failed } : {}), ...(path ? { path } : {}), ...(typeof args['kid'] === 'string' && args['kid'] ? { kid: args['kid'] as string } : {}) }, Date.now());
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
  if (outcome === 'dropped') {
    confirmRevoke(found.parent.id, found.child.id, request, Date.now());
    return `Recorded that the value for request ${request} is deleted.`;
  }
  const grant = secretLedger(found.child).grants.find((entry) => entry.request === request);
  requestRevoke(found.parent.id, found.child.id, request, grant?.reason ?? 'revoked by the parent', reason ?? 'the adapter could not delete the file', Date.now());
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
    grant.sealed ? [{ request: grant.request, name: grant.name, kid: grant.kid, sealed: grant.sealed, until: grant.until }] : []
  ));
}

/**
 * The refusals a child's adapter was never told, as the daemon hands them over
 * on the child's hello: a decline the parent made while the child was away, a
 * request the record ended when its process went away, and a grant the
 * parent revoked before it was ever opened. Each goes once, and the adapter
 * answers that its session was told (issue #319).
 */
export function refusalsToReplay(child: ChildRecord): SecretDelivery[] {
  return refusalsToTell(child).map((request) => ({
    request: request.id,
    name: request.name,
    kid: request.kid,
    decline: true,
    ...(request.state === 'ended' ? { ended: true } : {}),
    ...(request.refusal ? { reason: request.refusal } : {}),
  }));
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
export function acceptSecretRequestFromAfar(parentId: string, childId: string, host: string, ask: { request: string; name: string; purpose: string; ttlMinutes?: number; kid: string; publicKey: JsonWebKey; instance?: string }): { answer?: string; refused?: string } {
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
    ...(ask.instance ? { instance: ask.instance } : {}),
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

/** What a child's adapter did with a grant, reported from the machine it runs on. */
export function learnSecretTaken(parentId: string, childId: string, taken: { request: string; kid?: string; path?: string; failed?: string }, at: number): boolean {
  const parent = readParent(parentId);
  const child = parent?.children.find((entry) => entry.id === childId);
  if (!child) return false;
  const request = findRequest(child, { request: taken.request });
  if (request && (request.state === 'declined' || request.state === 'ended')) return Boolean(refusalTold(parentId, childId, taken.request, at));
  return Boolean(markOpened(parentId, childId, taken.request, { ...(taken.path ? { path: taken.path } : {}), ...(taken.kid ? { kid: taken.kid } : {}), ...(taken.failed ? { failed: taken.failed } : {}) }, at));
}

/**
 * End what an earlier adapter process of a child held, when a new one says
 * hello on the parent's machine: the record stops claiming a request waits for
 * an answer nothing can give, and a grant it opened stops counting as live
 * (issue #320). The child's adapter reports its own hello to the machine that
 * runs it, which asks this over the relay, so a far child takes the same end.
 */
export function endHeldByEarlierInstance(parentId: string, childId: string, instance: string, at: number): boolean {
  const { ended } = endEarlierInstance(parentId, childId, instance, at);
  return ended;
}
