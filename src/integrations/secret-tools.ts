// A session's side of a secret: the four tools its model calls, and the three
// pushes a daemon sends it. It runs in the adapter's process, which is the only
// place the private key and the plaintext ever exist.
//
// A child asks with `secret_request`. The adapter makes a fresh RSA-OAEP pair
// for that one request, keeps the private half in memory, and sends only the
// public half with the request. When the daemon hands back a sealed value, the
// adapter opens it with that key, writes the plaintext to a 0600 file under the
// child's secrets directory, drops the key, and tells the session the path. The
// value never enters the conversation, and a transcript that leaks tomorrow
// holds a path and a ciphertext that no longer opens.
//
// A parent grants with `secret_grant`. With `source: "env"` the adapter reads
// the value from its own environment, after the operator's allow-list names it,
// seals it to the key the request recorded, and sends only the ciphertext. A
// value the model pasted never travels: the daemon records ciphertext only.
//
// This file is shared by the pi extension and the Claude Code channel server.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bellwetherHome, secretFilePath, secretsDir } from '../core/paths.ts';
import { isSealed, newSealKeys, openSealed, sealValue } from '../core/sealed.ts';
import { SECRET_GRANT_TOOL, SECRET_RECIPIENT_TOOL, SECRET_REQUEST_TOOL, SECRET_REVOKE_TOOL } from '../core/tool-names.ts';
import type { RecipientAnswer } from '../core/secret-actions.ts';
import { SECRET_GRANT_MAX_MIN, SECRET_TTL_MAX, SECRET_TTL_MIN, SECRET_NAME_RULE } from '../core/secret-limits.ts';
import { allowRefusal, secretsFile } from '../core/secret-allow.ts';
import type { DaemonClient, SecretKeyAsk, SecretRevoke } from '../daemon/client.ts';
import type { SecretDelivery } from '../core/secrets.ts';

/**
 * An id for one adapter process, made once as it starts and sent in its hello.
 * The private key that opens a grant lives in that process alone, so the daemon
 * keeps the id with each request and grant, and a new process of the same
 * session ends what the earlier one held (issue #320).
 */
export function newAdapterInstance(): string {
  return `ai_${crypto.randomBytes(8).toString('hex')}`;
}

/** The tools this module runs in the adapter, rather than handing to the daemon. */
export const SECRET_MODEL_TOOLS: readonly string[] = [SECRET_REQUEST_TOOL, SECRET_GRANT_TOOL, SECRET_RECIPIENT_TOOL, SECRET_REVOKE_TOOL];

/** Whether one tool call is the adapter's to run. An older adapter never asks, and forwards the call to the daemon, which names the release that brought it. */
export function isSecretTool(name: string): boolean {
  return SECRET_MODEL_TOOLS.includes(name);
}

export interface SecretAdapterOptions {
  client: DaemonClient;
  /** The child id this session's spawn gave it, when it is a child. */
  childId?: string;
  /** This process's environment: where a parent's grant reads its value. */
  env?: NodeJS.ProcessEnv;
  /** Put a message in the session without typing into its pane. */
  tell: (text: string) => void | Promise<void>;
  log: (message: string) => void;
  /** The secrets directory's parent, for tests. */
  home?: string;
  /** How a sealed value is opened, for a case that holds one open while a revoke arrives. */
  open?: (privateKey: CryptoKey, sealed: NonNullable<SecretDelivery['sealed']>) => Promise<string>;
}

interface HeldKey {
  privateKey: CryptoKey;
  madeAt: number;
}

interface HeldValue {
  path: string;
  until: number;
  timer?: NodeJS.Timeout;
}

/** How long a key the daemon never answered with is kept before it is dropped. */
const KEY_TTL_MS = 60 * 60_000;

export class SecretAdapter {
  private readonly client: DaemonClient;
  private readonly childId: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly tell: (text: string) => void | Promise<void>;
  private readonly log: (message: string) => void;
  private readonly home: string;
  private readonly opener: (privateKey: CryptoKey, sealed: NonNullable<SecretDelivery['sealed']>) => Promise<string>;
  private readonly keys = new Map<string, HeldKey>();
  private readonly values = new Map<string, HeldValue>();
  /** Request ids the daemon told this process to revoke, so a value still opening never becomes visible (issue #321). */
  private readonly revoked = new Set<string>();
  /** Grant and revoke pushes run in the order they arrived, never two at once. */
  private queue: Promise<void> = Promise.resolve();
  private readonly stops: (() => void)[] = [];
  private readonly swept = new Set<string>();

  constructor(options: SecretAdapterOptions) {
    this.client = options.client;
    this.childId = options.childId;
    this.env = options.env ?? process.env;
    this.tell = options.tell;
    this.log = options.log;
    this.home = options.home ?? bellwetherHome();
    this.opener = options.open ?? openSealed;
  }

  /** The requests whose value this process holds on disk. */
  held(): string[] {
    return [...this.values.keys()];
  }

  /**
   * Listen for the daemon's three pushes. A child only: a session that is no
   * child of a spawn gets no key request, and a grant has nowhere to go.
   */
  start(): void {
    this.stops.push(this.client.onSecretKey((ask) => void this.makeKey(ask).catch((error: Error) => this.log(`could not make a key: ${error.message}`))));
    // A grant and a revoke share one queue. Before issue #321 the grant handler
    // ran unawaited, so a revoke that arrived while the ciphertext was opening
    // found nothing to delete, and the value was written afterwards.
    this.stops.push(this.client.onSecretGrant((delivery) => this.enqueue(() => this.takeGrant(delivery))));
    this.stops.push(this.client.onSecretRevoke((revoke) => {
      // Recorded as the push arrives, not when its turn in the queue comes:
      // a value still opening must see the revocation before it writes.
      this.revoked.add(revoke.request);
      this.enqueue(() => this.drop(revoke));
    }));
    if (this.childId) this.clearEarlierFiles();
  }

  /** Run one push handler after the last one, whatever either of them awaits. */
  private enqueue(job: () => Promise<void>): void {
    this.queue = this.queue.then(job, job).catch((error: Error) => this.log(`secret push failed: ${error.message}`));
  }

  /**
   * Stop listening, and delete the files this process wrote. The timer that
   * would have deleted each one belongs to this process, so nothing else can
   * do it once the process ends (issue #320).
   */
  stop(): void {
    for (const stop of this.stops.splice(0)) stop();
    for (const [request, value] of this.values) {
      if (value.timer) clearTimeout(value.timer);
      try {
        fs.rmSync(value.path, { force: true });
      } catch (error) {
        this.log(`could not remove ${value.path} as the process ended: ${(error as Error).message}`);
      }
      this.log(`removed the value for request ${request} at ${value.path}, because the process that wrote it is ending`);
    }
    this.values.clear();
    this.keys.clear();
  }

  /** Run one of the four model tools. */
  async run(name: string, args: Record<string, unknown>): Promise<string> {
    if (name === SECRET_REQUEST_TOOL) return this.request(args);
    if (name === SECRET_GRANT_TOOL) return this.grant(args);
    if (name === SECRET_RECIPIENT_TOOL) return this.recipient(args);
    if (name === SECRET_REVOKE_TOOL) return this.client.tool(SECRET_REVOKE_TOOL, args);
    throw new Error(`Bellwether does not run ${name} here`);
  }

  /** The child asks its parent for a value, with a key it makes now. */
  private async request(args: Record<string, unknown>): Promise<string> {
    if (!this.childId) throw new Error(`${SECRET_REQUEST_TOOL} is a child's tool, and this session is no Bellwether child: its environment carries no BELLWETHER_CHILD.`);
    const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
    if (!SECRET_NAME_RULE.test(name)) throw new Error(`name ${JSON.stringify(name)} is not a shell variable name. Use a name such as OPENAI_API_KEY.`);
    const ttl = typeof args['ttl_minutes'] === 'number' ? (args['ttl_minutes'] as number) : undefined;
    if (ttl !== undefined && (ttl < SECRET_TTL_MIN || ttl > SECRET_TTL_MAX)) throw new Error(`ttl_minutes must be between ${SECRET_TTL_MIN} and ${SECRET_TTL_MAX}.`);
    const keys = await newSealKeys();
    this.keys.set(keys.kid, { privateKey: keys.privateKey, madeAt: Date.now() });
    try {
      return await this.client.tool(SECRET_REQUEST_TOOL, { name, purpose: String(args['purpose'] ?? ''), kid: keys.kid, publicKey: keys.publicKey, ...(ttl === undefined ? {} : { ttl_minutes: ttl }) });
    } catch (error) {
      this.keys.delete(keys.kid);
      throw error;
    }
  }

  /** The parent hands the child a value, sealed to the key its request names. */
  private async grant(args: Record<string, unknown>): Promise<string> {
    const child = typeof args['child'] === 'string' ? args['child'].trim() : '';
    if (!child) throw new Error(`${SECRET_GRANT_TOOL} needs child, the child the value is for.`);
    const requestId = typeof args['request'] === 'string' ? args['request'].trim() : '';
    const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
    const ttl = typeof args['ttl_minutes'] === 'number' ? (args['ttl_minutes'] as number) : undefined;
    if (ttl !== undefined && (ttl < 1 || ttl > SECRET_GRANT_MAX_MIN)) throw new Error(`ttl_minutes must be between 1 and ${SECRET_GRANT_MAX_MIN}.`);

    if (args['decline'] === true) {
      // A refusal may name the request, or the value the child asked for.
      const found = requestId ? { request: requestId } : await this.find(child, name);
      return this.client.tool('secret_decline', { request: found.request, decline: true, reason: String(args['reason'] ?? ''), source: 'parent' });
    }

    // A ciphertext the caller already holds, as a card answer gives. It crosses
    // this session once, and the record keeps it until the child opens it.
    if (args['sealed'] !== undefined) {
      const kid = typeof args['kid'] === 'string' ? args['kid'].trim() : '';
      if (!kid) throw new Error('a sealed grant needs kid, the id of the key it was sealed to.');
      if (!isSealed(args['sealed'])) throw new Error('sealed is not a RSA-OAEP-256+A256GCM value. Bellwether records ciphertext only, so a plain value never travels this way.');
      const request = requestId || (await this.find(child, name)).request;
      return this.client.tool('secret_seal', { request, kid, sealed: args['sealed'], source: 'sealed', ...(ttl === undefined ? {} : { ttl_minutes: ttl }) });
    }

    // From this session's own environment: the value is read here and sealed
    // here, so it never enters the model's context or this conversation. The
    // request names the variable, so a caller that passes only the request id
    // is not asked for the name again.
    if (!requestId && !name) throw new Error(`${SECRET_GRANT_TOOL} needs request, or name, to know which value to seal and for whom.`);
    const recipient = requestId ? await this.find(child, name, requestId) : await this.open(child, name);
    const granted = recipient.name;
    if (!SECRET_NAME_RULE.test(granted)) throw new Error(`name ${JSON.stringify(granted)} is not a shell variable name.`);
    const refused = allowRefusal(granted, this.allowListPath());
    if (refused) throw new Error(refused);
    const value = this.env[granted];
    if (value === undefined || value === '') throw new Error(`this session's environment carries no ${granted}, so there is nothing to seal. Nothing was recorded.`);
    if (recipient.state && recipient.state !== 'open') throw new Error(`${child}'s request ${recipient.request} was already ${recipient.state}, so it takes no grant.`);
    const sealed = await sealValue(recipient.publicKey, value);
    // The value lived in this process's memory for one seal, and goes no further.
    const answer = await this.client.tool('secret_seal', { request: recipient.request, kid: recipient.kid, sealed, source: 'env', ...(ttl === undefined ? {} : { ttl_minutes: ttl }) });
    return `${answer}\n\nThe value was read from this session's environment and sealed here. This conversation holds the name and the ciphertext only.`;
  }

  /** The parent gets the key of a request, to seal a value somewhere else, such as on a card. */
  private async recipient(args: Record<string, unknown>): Promise<string> {
    const child = typeof args['child'] === 'string' ? args['child'].trim() : '';
    const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
    if (!child || !name) throw new Error(`${SECRET_RECIPIENT_TOOL} needs child and name.`);
    const answer = JSON.parse(await this.client.tool('secret_open', { child, name, ...(typeof args['purpose'] === 'string' ? { purpose: args['purpose'] } : {}), ...(typeof args['ttl_minutes'] === 'number' ? { ttl_minutes: args['ttl_minutes'] } : {}) })) as RecipientAnswer;
    return [
      `Request ${answer.request} is open for ${child}'s ${answer.name}, until ${answer.expiresAt}.`,
      `Its key is ${answer.kid}. The public JWK, which is safe to show a person or put on a card, is ${JSON.stringify(answer.publicKey)}.`,
      'Have the value sealed to that key, then pass the ciphertext to secret_grant as sealed with this kid. Never paste the value itself: this session records ciphertext only.',
    ].join('\n');
  }

  /** The newest request a child holds for a name, from the daemon's record. */
  private async find(child: string, name: string, request?: string): Promise<RecipientAnswer & { state?: string }> {
    if (!name && !request) throw new Error(`${SECRET_GRANT_TOOL} needs request, or name, to know which answer to give.`);
    return JSON.parse(await this.client.tool('secret_find', { child, ...(request ? { request } : {}), ...(name ? { name } : {}) })) as RecipientAnswer & { state?: string };
  }

  /** Open a request for a parent that grants without one, which asks the child's adapter to make its key. */
  private async open(child: string, name: string): Promise<RecipientAnswer & { state?: string }> {
    return JSON.parse(await this.client.tool('secret_open', { child, name })) as RecipientAnswer & { state?: string };
  }

  /** The child's adapter makes one key, keeps the private half, and answers with the public one. */
  private async makeKey(ask: SecretKeyAsk): Promise<void> {
    if (!this.childId) return;
    const keys = await newSealKeys();
    this.keys.set(keys.kid, { privateKey: keys.privateKey, madeAt: Date.now() });
    await this.client.tool('secret_key', { nonce: ask.nonce, kid: keys.kid, publicKey: keys.publicKey });
  }

  /** Open a sealed value, write it where the child can read it, and say so without quoting it. */
  private async takeGrant(delivery: SecretDelivery): Promise<void> {
    if (!this.childId) return;
    if (delivery.decline) {
      // A refusal is handed over until an adapter says its session was told,
      // so this process may be the first to hear a decline made while an
      // earlier one was away (issue #319). An ending is not a refusal to
      // repeat: the process that made the key is the one that ended.
      const ended = delivery.ended === true;
      await this.client.tool('secret_taken', { request: delivery.request, failed: ended ? 'the process that made its key ended' : 'the parent declined it' }).catch(() => {});
      await this.say(
        ended
          ? `Bellwether ended request ${delivery.request} for ${delivery.name}: the Bellwether process that made its key is gone, so no answer could open. Ask again if the work still needs it.`
          : `Your parent declined request ${delivery.request} for ${delivery.name}${delivery.reason ? `: ${delivery.reason}` : '.'} You can ask again with a different purpose only if the work still needs it.`,
      );
      return;
    }
    const kid = delivery.kid ?? '';
    const held = kid ? this.keys.get(kid) : undefined;
    if (!held) {
      const why = `this adapter holds no key ${kid}: the request was made by an earlier Bellwether process of this session, or the grant was sealed to another key`;
      await this.client.tool('secret_taken', { request: delivery.request, kid, failed: why }).catch(() => {});
      await this.say(`Bellwether could not open the value for ${delivery.name} under request ${delivery.request}: ${why}. Ask again.`);
      return;
    }
    if (!delivery.sealed) {
      await this.client.tool('secret_taken', { request: delivery.request, kid, failed: 'the grant carried no ciphertext' }).catch(() => {});
      return;
    }
    let value: string;
    try {
      value = await this.opener(held.privateKey, delivery.sealed);
    } catch {
      await this.client.tool('secret_taken', { request: delivery.request, kid, failed: 'the ciphertext did not open with the key this request made' }).catch(() => {});
      await this.say(`Bellwether could not open the value for ${delivery.name}: the ciphertext does not match the key request ${delivery.request} made. Nothing was written. Ask again.`);
      return;
    }
    // One grant, one open: the key that opened it is gone whatever happens next.
    this.keys.delete(kid);
    // A revoke arrived while this value was opening. Opening it is done, but
    // writing it would leave a value the parent already took back.
    if (this.revoked.has(delivery.request)) {
      await this.client.tool('secret_dropped', { request: delivery.request, outcome: 'dropped' }).catch(() => {});
      await this.say(`Bellwether: the value for ${delivery.name} was revoked before it could be written. Nothing was saved. Ask again only if the work still needs it.`);
      return;
    }
    const file = secretFilePath(this.childId, delivery.name);
    const parsed = delivery.until ? Date.parse(delivery.until) : Number.NaN;
    const until = Number.isFinite(parsed) ? parsed : Date.now() + 15 * 60_000;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, value, { mode: 0o600 });
      fs.chmodSync(file, 0o600);
    } catch (error) {
      await this.client.tool('secret_taken', { request: delivery.request, kid, failed: `the file could not be written: ${(error as Error).message}` }).catch(() => {});
      await this.say(`Bellwether opened the value for ${delivery.name} but could not write it to ${file}: ${(error as Error).message}. Nothing was saved.`);
      return;
    }
    this.hold(delivery.request, { path: file, until });
    await this.client.tool('secret_taken', { request: delivery.request, kid, path: file }).catch(() => {});
    await this.say(
      `Bellwether: your parent granted ${delivery.name}, under request ${delivery.request}. The value is in ${file}, readable only by you, and it is deleted at ${new Date(until).toISOString()}. Read it from a command as $(cat ${file}); never paste it into this conversation, where it would be recorded.`,
    );
  }

  /** Keep a written value until its ceiling, then delete the file. */
  private hold(request: string, value: HeldValue): void {
    const previous = this.values.get(request);
    if (previous?.timer) clearTimeout(previous.timer);
    const left = Math.max(0, value.until - Date.now());
    const timer = setTimeout(() => this.drop({ request, name: path.basename(value.path), reason: 'the grant reached its ceiling' }), Math.min(left, 2 ** 31 - 1));
    timer.unref?.();
    this.values.set(request, { ...value, timer });
  }

  /**
   * A revocation, or an expiry: the plaintext and its file both go, and the
   * daemon hears what happened. The request id stays in `revoked` even when no
   * file exists yet, so a value still opening is never written (issue #321).
   */
  private async drop(revoke: SecretRevoke): Promise<void> {
    this.revoked.add(revoke.request);
    const held = this.values.get(revoke.request);
    if (!held) {
      // Nothing on disk: either the grant never opened, or its open is still
      // running and the tombstone above stops the write. Tell the daemon the
      // delete is done, so its record closes the grant.
      await this.client.tool('secret_dropped', { request: revoke.request, outcome: 'dropped' }).catch(() => {});
      return;
    }
    if (held.timer) clearTimeout(held.timer);
    this.values.delete(revoke.request);
    try {
      fs.rmSync(held.path, { force: true });
    } catch (error) {
      const reason = (error as Error).message;
      this.log(`could not remove ${held.path}: ${reason}`);
      await this.client.tool('secret_dropped', { request: revoke.request, outcome: 'failed', reason }).catch(() => {});
      return;
    }
    await this.client.tool('secret_dropped', { request: revoke.request, outcome: 'dropped' }).catch(() => {});
    this.log(`dropped the value for request ${revoke.request}: ${revoke.reason}`);
    await this.say(`Bellwether: the value for ${revoke.name} was revoked (${revoke.reason}), and its file is gone. Ask again if the work still needs it.`);
  }

  /**
   * A value written by an earlier process of this session cannot be honoured
   * now: the key that opened it went with that process, and nothing is left to
   * delete the file at its ceiling. So this process begins by deleting it.
   */
  private clearEarlierFiles(): void {
    if (!this.childId || this.swept.has(this.childId)) return;
    this.swept.add(this.childId);
    const dir = secretsDir(this.childId);
    const removed: string[] = [];
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (entry.startsWith('.')) continue;
        fs.rmSync(path.join(dir, entry), { force: true });
        removed.push(entry);
        this.log(`removed ${entry}, left by an earlier Bellwether process of this session`);
      }
    } catch {
      // No directory yet, or nothing readable: there is nothing to clear.
    }
    // A session that still holds the path would read a file that is gone. Say
    // so once, here, rather than at its next command (issue #320).
    if (removed.length) {
      void this.say(`Bellwether: ${removed.join(', ')} went with the Bellwether process that wrote ${removed.length > 1 ? 'them' : 'it'}, because a new one started for this session. A grant whose process ends is not kept: ask again if the work still needs the value.`);
    }
  }

  /** The allow-list file, which a test points elsewhere and an operator keeps under their config. */
  private allowListPath(): string {
    return secretsFile();
  }

  private async say(text: string): Promise<void> {
    try {
      await this.tell(text);
    } catch (error) {
      this.log(`could not tell the session: ${(error as Error).message}`);
    }
  }
}