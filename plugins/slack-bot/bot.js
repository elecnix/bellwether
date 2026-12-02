// @ts-check
// The slack-bot plugin's core: one Socket Mode connection for one Slack app,
// held only while this plugin holds the app's claim (claim.js). It forwards
// direct messages, mentions and replies in threads it joined, from senders on
// the allow list, reacts in Slack to each one the session receives, and reads
// direct-message history at each connect, so a message sent while it was
// down arrives once. Its dependencies come in from main.js, so a test runs it
// in one process against a fake Slack and a lock of its own.
import fs from 'node:fs';
import path from 'node:path';
import { meta } from '../_lib/plugin1.js';
import { AUTH_CODES, SlackError, msToTs, tsToIso } from '../_lib/slack.js';
import { bindClaim, expandHome, readClaim, requestRelease } from './claim.js';

/** A refusal of the watch's parameters, which no restart would fix. */
export class ParamsRefused extends Error {}

/** Message subtypes that still carry a person's words. */
const KEPT_SUBTYPES = new Set(['file_share', 'thread_broadcast']);
const JOINED_MAX = 2_000;

/**
 * @typedef {import('../_lib/plugin1.js').Host} Host
 * @typedef {import('../_lib/slack.js').SlackCall} SlackCall
 * @typedef {import('./claim.js').ClaimConfig} ClaimConfig
 * @typedef {import('./claim.js').LockFiles} LockFiles
 * @typedef {import('./claim.js').Holder} Holder
 * @typedef {{ dm: Record<string, string>, from: string }} Cursor
 * @typedef {{ type?: string, subtype?: string, user?: string, bot_id?: string, channel?: string, channel_type?: string, ts?: string, thread_ts?: string, text?: string }} SlackEvent
 * @typedef {{ allow: string[], reaction: string, takeOver: boolean, claim: ClaimConfig }} BotParams
 */

/**
 * The parameters, checked.
 * @param {Record<string, any>} params
 * @returns {BotParams}
 */
export function botParams(params) {
  const allow = params['allow'];
  if (!Array.isArray(allow) || !allow.length) throw new ParamsRefused('allow lists at least one Slack user id whose messages the watch forwards.');
  const claim = params['claim'];
  if (!claim || typeof claim !== 'object') throw new ParamsRefused('claim gives the hand-off the Slack app shares on this machine: port, lockPath, protocol and header, from the preset.');
  for (const key of ['lockPath', 'protocol', 'header']) if (typeof claim[key] !== 'string' || !claim[key]) throw new ParamsRefused(`claim.${key} is required, and only the preset knows it.`);
  if (!Number.isInteger(claim.port) || claim.port < 1 || claim.port > 65_535) throw new ParamsRefused('claim.port is the loopback port the hand-off binds.');
  return { allow, reaction: params['reaction'] ?? 'eyes', takeOver: params['takeOver'] === true, claim: { port: claim.port, lockPath: expandHome(claim.lockPath), protocol: claim.protocol, header: claim.header } };
}

/**
 * Which kind of event a Socket Mode event is for this watch, or undefined when
 * it forwards nothing: a message from someone off the allow list, from the bot
 * itself, an edit or a deletion, or a channel message outside a joined thread.
 * @param {SlackEvent} event
 * @param {{ allow: Set<string>, botUser?: string, joined: Set<string> }} context
 * @returns {'dm' | 'mention' | 'thread-reply' | undefined}
 */
export function classify(event, context) {
  if (!event?.user || !event.channel || !event.ts || event.bot_id || event.user === context.botUser) return undefined;
  if (!context.allow.has(event.user)) return undefined;
  if (event.subtype && !KEPT_SUBTYPES.has(event.subtype)) return undefined;
  if (event.type === 'app_mention') return 'mention';
  if (event.type !== 'message') return undefined;
  if (event.channel_type === 'im') return 'dm';
  if (event.thread_ts && event.thread_ts !== event.ts && context.joined.has(`${event.channel}:${event.thread_ts}`)) return 'thread-reply';
  return undefined;
}

/** The id of the event for one Slack message, which the reaction reads back. @param {string} channel @param {string} ts */
export const eventId = (channel, ts) => `${channel}-${ts}`;

/** @param {string} id */
function messageOf(id) {
  const at = id.indexOf('-');
  return at > 0 ? { channel: id.slice(0, at), ts: id.slice(at + 1) } : undefined;
}

/**
 * Where direct-message history starts: the kept cursor, or for a new watch
 * now, the beginning or an ISO time. A DM channel the cursor lacks starts at
 * the cursor's `from`, the time the watch first started.
 * @param {{ hasCursor: boolean, cursor?: any, since: string }} init
 * @param {number} now
 * @returns {Cursor}
 */
export function startCursor(init, now) {
  if (init.hasCursor && init.cursor && typeof init.cursor.dm === 'object' && typeof init.cursor.from === 'string') return { dm: { ...init.cursor.dm }, from: init.cursor.from };
  if (init.since === 'beginning') return { dm: {}, from: '0' };
  if (init.since !== 'now' && !Number.isNaN(Date.parse(init.since))) return { dm: {}, from: msToTs(Date.parse(init.since)) };
  return { dm: {}, from: msToTs(now) };
}

export class SlackBot {
  /**
   * @param {{
   *   host: Host,
   *   params: BotParams,
   *   web: SlackCall,
   *   connectionUrl: () => Promise<string>,
   *   WebSocket: typeof globalThis.WebSocket,
   *   lock: LockFiles,
   *   holder: Holder,
   *   stateDir: string,
   *   now?: () => number,
   *   log?: (line: string) => void,
   *   reconnectMs?: number,
   *   helloMs?: number,
   * }} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.host = deps.host;
    this.params = deps.params;
    this.allow = new Set(deps.params.allow);
    this.log = deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    this.now = deps.now ?? Date.now;
    this.cursor = startCursor(deps.host.init, this.now());
    this.joinedFile = path.join(deps.stateDir, 'threads.json');
    /** @type {Set<string>} */
    this.joined = new Set();
    try {
      for (const key of JSON.parse(fs.readFileSync(this.joinedFile, 'utf8'))) if (typeof key === 'string') this.joined.add(key);
    } catch {
      // No threads joined yet.
    }
    /** @type {string | undefined} */
    this.botUser = undefined;
    /** @type {WebSocket | undefined} */
    this.socket = undefined;
    /** @type {{ close(): Promise<void> } | undefined} */
    this.claim = undefined;
    /** @type {import('./claim.js').HeldLock | undefined} */
    this.held = undefined;
    /** Set once the claim is gone: by a release request, a stop, or a refusal. */
    this.connected = false;
    this.ended = false;
    /** @type {Promise<void>} */
    this.chain = Promise.resolve();
    this.backoff = deps.reconnectMs ?? 1_000;
  }

  /**
   * Take the claim and connect. Resolves with `connected`, or with `unclaimed`
   * when another holder keeps the app, which a health event names.
   * @returns {Promise<'connected' | 'unclaimed'>}
   */
  async start() {
    const { claim } = this.params;
    if (this.params.takeOver) {
      const refused = await this.takeOver();
      if (refused) {
        this.host.status('waiting', `slack-bot did not take the Slack app over: ${refused}. Remove the watch and add it again to try once more.`);
        return 'unclaimed';
      }
    }
    const bound = await bindClaim(claim, this.deps.holder, () => this.release());
    if ('inUse' in bound) {
      const holder = await readClaim(claim);
      this.host.status('waiting', `${describe(holder, claim.port)} holds the Slack app's claim, so slack-bot stays disconnected. Add the watch with takeOver: true to ask it to let go.`);
      return 'unclaimed';
    }
    this.claim = bound;
    const held = this.deps.lock.take(claim.lockPath, { ...this.deps.holder, port: claim.port });
    if (!held) {
      await this.dropClaim();
      const holder = this.deps.lock.holder(claim.lockPath);
      this.host.status('waiting', `${describe(holder, holder?.port)} holds the Slack app's lock file, so slack-bot stays disconnected. Add the watch with takeOver: true to ask it to let go.`);
      return 'unclaimed';
    }
    this.held = held;
    try {
      const auth = await this.deps.web('auth.test', {});
      this.botUser = typeof auth.user_id === 'string' ? auth.user_id : undefined;
    } catch (error) {
      await this.drop();
      throw error;
    }
    // A refused app token ends the run, so the next start reads the preset again;
    // any other failure to connect waits and tries again, holding the claim.
    let retried = false;
    while (!this.ended) {
      try {
        await this.connect();
        if (retried) this.host.status('ok');
        return 'connected';
      } catch (error) {
        if (error instanceof SlackError && AUTH_CODES.has(error.code)) {
          await this.drop();
          throw error;
        }
        retried = true;
        await this.retryWait(/** @type {Error} */ (error).message);
      }
    }
    return 'unclaimed';
  }

  /**
   * Ask the holder on the configured port, and the one the lock file names
   * when that differs, to let go. Undefined once both have.
   * @returns {Promise<string | undefined>}
   */
  async takeOver() {
    const { claim } = this.params;
    const ports = new Set([claim.port]);
    const locked = this.deps.lock.holder(claim.lockPath);
    if (locked && locked.port !== claim.port) ports.add(locked.port);
    for (const port of ports) {
      const holder = await readClaim(claim, port);
      if (holder === undefined) continue;
      if (holder === 'foreign') return `port ${port} answers, and not with the claim protocol`;
      const refused = await requestRelease(claim, port);
      if (refused) return refused;
    }
    return undefined;
  }

  /**
   * Open one Socket Mode connection, and settle once Slack says hello. A
   * connection that says nothing within `helloMs` closes and rejects, so the
   * watch never shows running while no event can arrive.
   */
  async connect() {
    const url = await this.deps.connectionUrl();
    const socket = new this.deps.WebSocket(url);
    this.socket = socket;
    await new Promise((resolve, reject) => {
      let hello = false;
      const helloMs = this.deps.helloMs ?? 15_000;
      const silent = setTimeout(() => {
        reject(new Error(`the Socket Mode connection did not say hello within ${Math.round(helloMs / 1000)} s`));
        socket.close();
      }, helloMs);
      silent.unref?.();
      socket.addEventListener('message', (message) => {
        let envelope;
        try {
          envelope = JSON.parse(String(message.data));
        } catch {
          return;
        }
        if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        if (envelope.type === 'hello' && !hello) {
          hello = true;
          clearTimeout(silent);
          this.connected = true;
          this.backoff = this.deps.reconnectMs ?? 1_000;
          resolve(undefined);
          this.queue(() => this.readHistory());
        } else if (envelope.type === 'disconnect') socket.close();
        else if (envelope.type === 'events_api') {
          const event = envelope.payload?.event;
          this.queue(() => this.forward(event));
        }
      });
      // Before hello, the caller retries; after it, a close lands in lost().
      socket.addEventListener('error', () => {
        if (!hello) {
          clearTimeout(silent);
          reject(new Error('the Socket Mode connection did not open'));
        }
      });
      socket.addEventListener('close', () => {
        if (!hello) {
          clearTimeout(silent);
          reject(new Error('the Socket Mode connection closed before hello'));
          if (this.socket === socket) this.socket = undefined;
        } else if (this.socket === socket) this.lost();
      });
    });
  }

  /** The connection closed under us while the claim is ours: connect again, with backoff. */
  lost() {
    this.socket = undefined;
    this.connected = false;
    if (this.ended || !this.held) return;
    void (async () => {
      let reason = 'the Socket Mode connection closed';
      while (!this.ended && this.held) {
        await this.retryWait(reason);
        if (this.ended || !this.held) return;
        try {
          await this.connect();
          this.host.status('ok');
          return;
        } catch (error) {
          reason = /** @type {Error} */ (error).message;
          this.log(`slack-bot: ${reason}`);
        }
      }
    })();
  }

  /** Say the watch is degraded and why, then wait the backoff, which doubles up to a minute. @param {string} reason */
  async retryWait(reason) {
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 60_000);
    this.host.status('degraded', `${reason}; slack-bot connects again in ${Math.max(1, Math.round(wait / 1000))} s`);
    await new Promise((resolve) => setTimeout(resolve, wait).unref?.());
  }

  /** Run one step after the ones before it, so events leave in the order Slack sent them. @param {() => Promise<void>} step */
  queue(step) {
    this.chain = this.chain.then(step).catch((error) => this.log(`slack-bot: ${error.message}`));
  }

  /** Every DM from an allowed sender since the cursor, oldest first. */
  async readHistory() {
    /** @type {any[]} */
    const ims = [];
    let next = '';
    do {
      const answer = await this.deps.web('conversations.list', { types: 'im', limit: '200', ...(next ? { cursor: next } : {}) });
      ims.push(...(answer.channels ?? []));
      next = String(answer.response_metadata?.next_cursor ?? '');
    } while (next);
    for (const im of ims) {
      if (!this.allow.has(im.user) || this.ended) continue;
      const oldest = this.cursor.dm[im.id] ?? this.cursor.from;
      /** @type {any[]} */
      const messages = [];
      let page = '';
      do {
        const answer = await this.deps.web('conversations.history', { channel: im.id, oldest, inclusive: 'false', limit: '200', ...(page ? { cursor: page } : {}) });
        messages.push(...(answer.messages ?? []));
        page = answer.has_more ? String(answer.response_metadata?.next_cursor ?? '') : '';
      } while (page);
      messages.sort((a, b) => Number(a.ts) - Number(b.ts));
      for (const message of messages) await this.forward({ ...message, type: 'message', channel: im.id, channel_type: 'im' });
    }
  }

  /** Emit one event for a Slack event this watch forwards. @param {SlackEvent} event */
  async forward(event) {
    const kind = classify(event, { allow: this.allow, botUser: this.botUser, joined: this.joined });
    if (!kind || this.ended) return;
    const channel = /** @type {string} */ (event.channel);
    const ts = /** @type {string} */ (event.ts);
    if (kind === 'mention') this.join(channel, event.thread_ts ?? ts);
    if (kind === 'dm' && Number(ts) > Number(this.cursor.dm[channel] ?? '0')) this.cursor = { ...this.cursor, dm: { ...this.cursor.dm, [channel]: ts } };
    await this.host.emit({
      id: eventId(channel, ts),
      kind,
      text: event.text || '(a message with no text)',
      at: tsToIso(ts),
      meta: meta({ channel, ts, thread_ts: event.thread_ts, user: event.user, channel_type: event.channel_type }),
      ...(kind === 'dm' ? { cursor: this.cursor } : {}),
    });
  }

  /** Remember a thread this bot takes part in. @param {string} channel @param {string} threadTs */
  join(channel, threadTs) {
    const key = `${channel}:${threadTs}`;
    if (this.joined.has(key)) return;
    this.joined.add(key);
    while (this.joined.size > JOINED_MAX) this.joined.delete(/** @type {string} */ (this.joined.values().next().value));
    fs.writeFileSync(this.joinedFile, JSON.stringify([...this.joined]), { mode: 0o600 });
  }

  /** The session has the event: react to its message in Slack. @param {string} id */
  async delivered(id) {
    const message = messageOf(id);
    if (!message) return;
    try {
      await this.deps.web('reactions.add', { channel: message.channel, timestamp: message.ts, name: this.params.reaction });
    } catch (error) {
      if (!(error instanceof SlackError && error.code === 'already_reacted')) this.log(`slack-bot: the reaction to ${id} failed: ${/** @type {Error} */ (error).message}`);
    }
  }

  /**
   * A tool call: `reply` posts a message, in a thread when it names one, and
   * `react` adds an emoji to a message.
   * @param {string} tool
   * @param {Record<string, any>} args
   * @returns {Promise<{ ok: boolean, text?: string, error?: string }>}
   */
  async call(tool, args) {
    try {
      if (tool === 'reply') {
        const answer = await this.deps.web('chat.postMessage', { channel: args['channel'], text: args['text'], ...(args['thread_ts'] ? { thread_ts: args['thread_ts'] } : {}) });
        this.join(args['channel'], args['thread_ts'] ?? answer.ts);
        return { ok: true, text: `Posted to ${args['channel']} at ts ${answer.ts}${args['thread_ts'] ? ` in thread ${args['thread_ts']}` : ''}.` };
      }
      if (tool === 'react') {
        await this.deps.web('reactions.add', { channel: args['channel'], timestamp: args['ts'], name: args['name'] });
        return { ok: true, text: `Reacted with :${args['name']}: to ${args['ts']} in ${args['channel']}.` };
      }
      return { ok: false, error: `slack-bot has no tool ${tool}` };
    } catch (error) {
      return { ok: false, error: /** @type {Error} */ (error).message };
    }
  }

  /** Another client asked for the app: disconnect, drop the lock, and stay off until the watch starts again. */
  async release() {
    this.ended = true;
    this.closeSocket();
    this.held?.release();
    this.held = undefined;
    this.claim = undefined;
    this.host.status('waiting', `another client asked for the Slack app at ${new Date(this.now()).toISOString()}, so slack-bot let go and stays disconnected. Restart the watch to claim it again.`);
  }

  closeSocket() {
    const socket = this.socket;
    this.socket = undefined;
    this.connected = false;
    try {
      socket?.close();
    } catch {
      // Already closed.
    }
  }

  async dropClaim() {
    const claim = this.claim;
    this.claim = undefined;
    await claim?.close();
  }

  /** Disconnect, truncate and close the lock, then close the port. */
  async drop() {
    this.ended = true;
    this.closeSocket();
    this.held?.release();
    this.held = undefined;
    await this.dropClaim();
  }
}

/** A holder in one line a person reads. @param {Holder | 'foreign' | undefined} holder @param {number | undefined} port */
function describe(holder, port) {
  if (holder === 'foreign') return `A program that does not speak the claim protocol on port ${port}`;
  if (!holder) return `Another client${port ? ` on port ${port}` : ''}`;
  return `The client with pid ${holder.pid}, started at ${holder.startedAt}${port ? ` on port ${port}` : ''},`;
}
