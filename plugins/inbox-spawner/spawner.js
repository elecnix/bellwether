// @ts-check
// inbox-spawner: this machine's spawner for the person's inbox (issue #595, and
// your-attention's SPEC.md, "Spawners"). The inbox can't open a connection to a
// machine behind a router, so this plugin dials the inbox, keeps a WebSocket
// open, and hands each start request to its own daemon as a `resume-request`.
// The daemon keeps every guard: its records, the load band, the resume cap, one
// live copy, the dedupe and the worktree recovery. The plugin reads no card and
// no answer, and runs no command a request names.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cut } from '../_lib/plugin1.js';

/** The harness names the inbox uses, and the name Bellwether's registry id starts with. */
export const HARNESSES = /** @type {const} */ ({ claude: 'claude-code', pi: 'pi' });
/** A session id the spawner passes on: letters, digits, dashes and underscores, so it is never a path. */
const SESSION = /^[\w-]{1,128}$/;
/** The reasons the inbox lists. A daemon reason outside it goes as given, under its own words. */
export const INBOX_REASONS = ['no such agent', 'already live', 'consulted now', 'transcript gone', 'worktree unrecoverable', 'machine busy', 'harness missing', 'not allowed', 'host offline'];
/** How many keys the plugin keeps, and lists in `start-state`. */
const KEPT_STARTS = 500;
const DETAIL_MAX = 500;
const PROTOCOL = 1;
/** How long a start with no outcome is asked again, which is as long as the inbox holds a queued one. */
const ASK_AGAIN_MS = 24 * 60 * 60_000;
/** The fields of a start request the plugin reads, and so the ones it keeps. */
const START_FIELDS = ['type', 'id', 'key', 'card', 'harness', 'session', 'host', 'machine', 'by', 'at'];
const FINAL_STEPS = ['start-started', 'start-refused', 'start-failed'];

/**
 * @typedef {{ key: string, to: string, text: string, card?: string, by: 'person', host?: string, asked?: string }} ResumeRequest
 * @typedef {{ outcome: 'resumed', paneId?: string, session?: string, text?: string } | { outcome: 'queued', position: number, reason: string } | { outcome: 'refused', reason: string }} ResumeAnswer
 * @typedef {Record<string, any> & { type: string }} Frame
 * @typedef {Record<string, unknown> & { type: string, id: string }} Step
 * @typedef {{ id: string, steps: Step[], at: string, start?: Frame, untold?: true }} Kept A start with no outcome keeps its request, so the next run of the plugin can ask again. `untold` stands until the inbox acknowledges the last step.
 * @typedef {{ url: string, token: string, id: string, hosts: string[], machines?: { host: string, id: string }[], inbox?: string, askedAgain?: boolean }} Pairing
 */

/** A host as a card's origin gives it: the machine name up to its first dot. */
export function shortHost(name = os.hostname()) {
  return name.split('.')[0] || 'localhost';
}

/**
 * Where this machine's key sits in the your-attention home, which the agent's client reads too.
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 */
export function machineKeyFile(options = {}) {
  const env = options.env ?? process.env;
  const home = env['YOUR_ATTENTION_HOME'] || path.join(options.home ?? os.homedir(), '.your-attention');
  return path.join(home, 'machine-key');
}

/**
 * The id a public key gives: SHA-256 of its DER form, hex, first 16 bytes, as your-attention computes it.
 * @param {import('node:crypto').KeyObject} publicKey
 */
export function machineIdOf(publicKey) {
  return crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 32);
}

/**
 * This machine's id, from the key the agent's client keeps at machine-key.
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * The spawner makes the key when the client has not yet, with the same format
 * and mode, so both converge on one identity. A hostname that macOS renames
 * never enters it, and a start carrying this id reaches this spawner whatever
 * the machine is called today.
 */
export function ensureMachineId(options = {}) {
  const file = machineKeyFile(options);
  // A key another client is writing exists before its bytes land, so a read
  // that fails waits for it: the file is healthy, and reporting it corrupt
  // would tell a person to remove the key that client's cards already name.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return machineIdOf(crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(file, 'utf8'))));
    } catch (error) {
      if (/** @type {{ code?: string }} */ (error).code === 'ENOENT') break;
      if (attempt >= 50) throw new Error(`the machine key at ${file} cannot be read: ${/** @type {Error} */ (error).message}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(file), 0o700);
  // The key is written beside its name and linked into place, as the agent's
  // client does: the name appears only once its bytes are complete, so a
  // spawner stopped mid-write never leaves an empty key, and a link never
  // replaces the key another client landed first.
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(temp, 0o600);
    try {
      fs.linkSync(temp, file);
      return machineIdOf(publicKey);
    } catch (error) {
      if (/** @type {{ code?: string }} */ (error).code !== 'EEXIST') throw error;
    }
    // Another client linked its key first; read the id it wrote.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        return machineIdOf(crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(file, 'utf8'))));
      } catch (retry) {
        if (/** @type {{ code?: string }} */ (retry).code === 'ENOENT') throw retry;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    throw new Error(`the machine key at ${file} was created by another client and never became readable`);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/**
 * This machine's id, or nothing when the key cannot be read or made, as
 * your-attention's `machineOriginOrNone` answers. A spawner without an id
 * still serves its hosts by name, so a key it cannot read costs only the
 * match that survives a rename.
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {{ id?: string, error?: string }}
 */
export function machineIdOrNone(options = {}) {
  try {
    return { id: ensureMachineId(options) };
  } catch (error) {
    return { error: /** @type {Error} */ (error).message };
  }
}

/** The close reason the inbox gives a hello that lists a machine id the pairing did not approve. */
const MACHINE_NOT_APPROVED = /^machine \S+ was not approved/;

/** The same slug the registry gives a session id in `<harness>-<session>` (src/core/paths.ts). */
function slug(/** @type {string} */ value) {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'unnamed';
}

/** Read a JSON file, or nothing when it is missing or written halfway. */
function readJson(/** @type {string} */ file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Write a file only this user reads, through a temporary file and a rename, so a reader never sees half of it. */
function writePrivate(/** @type {string} */ file, /** @type {unknown} */ value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/**
 * The inbox this machine's sessions post to, in your-attention's order:
 * `YOUR_ATTENTION_URL`, then `client.json`, then `server.json`. The spawner
 * needs only the address, since it pairs for a token of its own.
 * @param {Record<string, string | undefined>} env
 * @param {string} home
 * @returns {{ url: string, source: string } | undefined}
 */
export function findInbox(env, home) {
  const trim = (/** @type {string} */ url) => url.replace(/\/+$/, '');
  const fromEnv = env['YOUR_ATTENTION_URL'];
  if (fromEnv) return { url: trim(fromEnv), source: 'YOUR_ATTENTION_URL' };
  const dir = env['YOUR_ATTENTION_HOME'] || path.join(home, '.your-attention');
  for (const name of ['client.json', 'server.json']) {
    const file = path.join(dir, name);
    const url = readJson(file)?.url;
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return { url: trim(url), source: file };
  }
  return undefined;
}

/**
 * The resume request a start becomes, or the refusal the spawner gives before
 * the daemon hears of it.
 * @param {Frame} start
 * @returns {ResumeRequest | { refused: { reason: string, detail: string } }}
 */
export function resumeRequestOf(start) {
  const refuse = (/** @type {string} */ reason, /** @type {string} */ detail) => ({ refused: { reason, detail } });
  if (start['by'] !== 'person') return refuse('not allowed', 'this spawner starts a session only when the person asks');
  const harness = Object.hasOwn(HARNESSES, start['harness']) ? HARNESSES[/** @type {keyof typeof HARNESSES} */ (start['harness'])] : undefined;
  if (!harness) return refuse('harness missing', `this spawner starts claude and pi sessions, and ${cut(String(start['harness']), 32)} is neither`);
  if (typeof start['session'] !== 'string' || !SESSION.test(start['session'])) return refuse('not allowed', 'the session id is not one a harness takes');
  const card = typeof start['card'] === 'string' ? start['card'].slice(0, 200) : undefined;
  // No text of its own: the inbox delivers the person's answer once the session connects. A request with
  // no text is also what lets the daemon start a session it holds no record of, from its transcript (#861).
  return {
    key: `inbox:${String(start['key'])}`.slice(0, 200),
    to: `session:${harness}-${slug(start['session'])}`,
    text: '',
    ...(typeof start['host'] === 'string' && start['host'] ? { host: start['host'].slice(0, 253) } : {}),
    ...(card ? { card } : {}),
    by: 'person',
  };
}

/**
 * When the person asked: the time on the inbox's request, which may have
 * waited there for this spawner, and never later than the plugin took it.
 * @param {Frame} start
 * @param {string} taken
 */
function askedAt(start, taken) {
  const at = typeof start['at'] === 'number' ? start['at'] : Number.NaN;
  return at > 0 && at < Date.parse(taken) ? new Date(at).toISOString() : taken;
}

/**
 * The inbox's reason for a daemon refusal, `<reason>: <detail>`. The daemon
 * words a session file that has gone as a refusal of its own, and the plugin
 * names it `transcript gone`. A
 * session that ran on another machine is `no such agent` here, so the inbox
 * passes the request on to the spawner of that machine; `not allowed` would
 * end it.
 * @param {string} given
 * @returns {{ reason: string, detail: string }}
 */
export function refusalOf(given) {
  const at = given.indexOf(': ');
  const head = at > 0 ? given.slice(0, at) : given;
  const detail = cut(at > 0 ? given.slice(at + 2) : given, DETAIL_MAX);
  if (/session file is gone|transcript .*is gone/.test(detail)) return { reason: 'transcript gone', detail };
  if (head === 'not allowed' && /whose own daemon resumes it there/.test(detail)) return { reason: 'no such agent', detail };
  return { reason: cut(head, 64), detail };
}

export const sleep = (/** @type {number} */ ms, /** @type {AbortSignal} */ signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve(undefined);
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve(undefined);
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/**
 * @typedef {object} SpawnerOptions
 * @property {string} stateDir The watch's own directory, where the pairing and the outcome of each key stay.
 * @property {Record<string, string | undefined>} env
 * @property {string} home
 * @property {string} [hostname]
 * @property {string} [machineId] This machine's key id, as your-attention stamps it; read or made from the key when absent. A key that cannot be read or made leaves the spawner serving its hosts by name.
 * @property {() => string[]} machines The other machines where this daemon has child records.
 * @property {(request: ResumeRequest, queued: (answer: ResumeAnswer) => void) => Promise<ResumeAnswer>} resume
 * @property {boolean} [keepRequests] Whether the daemon marks a resume it starts, so a request with no outcome is kept for the next daemon.
 * @property {(state: 'ok' | 'degraded' | 'waiting', reason?: string) => void} status
 * @property {(line: string) => void} [log]
 * @property {AbortSignal} signal
 * @property {typeof globalThis.WebSocket} WebSocket
 * @property {typeof globalThis.fetch} [fetch]
 * @property {number} [reconnectMs] The first wait after a closed socket, which doubles up to `maxReconnectMs`.
 * @property {number} [maxReconnectMs]
 * @property {number} [pairPollMs]
 * @property {number} [deniedWaitMs] How long a denied pairing waits before it asks again.
 * @property {number} [noInboxWaitMs]
 * @property {number} [pingMs]
 */

export class InboxSpawner {
  /** @param {SpawnerOptions} options */
  constructor(options) {
    this.o = options;
    this.self = shortHost(options.hostname ?? os.hostname());
    /** @type {string | undefined} */
    this.machineId = options.machineId;
    if (!this.machineId) this.readMachineKey();
    /** @type {{ host: string, id: string }[]} The machine ids the last hello sent, after the pairing approved them. */
    this.machineIds = [];
    this.log = options.log ?? ((/** @type {string} */ line) => process.stderr.write(`${line}\n`));
    this.fetch = options.fetch ?? globalThis.fetch;
    this.instance = crypto.randomBytes(8).toString('hex');
    this.pairingFile = path.join(options.stateDir, 'pairing.json');
    this.startsFile = path.join(options.stateDir, 'starts.json');
    /** @type {Record<string, Kept>} */
    this.starts = readJson(this.startsFile) ?? {};
    /** @type {Map<string, number>} The steps sent on this socket that the inbox has not acknowledged, by request id. */
    this.unacked = new Map();
    /** @type {Map<string, Promise<void>>} The keys whose request is with the daemon now. */
    this.inFlight = new Map();
    /** @type {((frame: unknown) => void) | undefined} */
    this.send = undefined;
    /** @type {string[]} The hosts of the last hello. */
    this.hosts = [];
    /** @type {(() => void) | undefined} */
    this.rehello = undefined;
    /** Whether the next pairing follows an inbox that refused this machine's id. */
    this.machinesAskedAgain = false;
  }

  /** This machine, then each machine with child records, at most 16. */
  declared() {
    return [...new Set([this.self, ...this.o.machines().map((host) => shortHost(host))])].slice(0, 16);
  }

  /** Read this machine's id from its key, or log why the spawner serves its hosts by name alone. */
  readMachineKey() {
    const got = machineIdOrNone({ env: this.o.env, home: this.o.home });
    this.machineId = got.id;
    if (got.error) (this.o.log ?? ((/** @type {string} */ line) => process.stderr.write(`${line}\n`)))(`no machine id, so this spawner serves its hosts by name only: ${got.error}`);
  }

  /** The machines this machine declares: its own host with the id its key gives it, or none without a key. */
  machines() {
    return this.machineId ? [{ host: this.self, id: this.machineId }] : [];
  }

  /** The host label the pairing approved this machine's id under, which is not the name it answers to after a rename. */
  approvedSelf(/** @type {Pairing} */ pairing) {
    return (pairing.machines ?? []).find((one) => one.id === this.machineId)?.host;
  }

  /** The machine ids a hello lists: this machine's, under the label its pairing approved. macOS renames a host on a
   * Bonjour collision, and the inbox matches a start by the id whatever the host is called today, so the label decides
   * nothing but which pairing row holds it. */
  helloMachines(/** @type {Pairing} */ pairing) {
    const label = this.approvedSelf(pairing);
    return this.machineId && label !== undefined ? [{ host: label, id: this.machineId }] : [];
  }

  /** The machines changed: say hello again, on a new socket, when the hosts the hello would list differ. */
  machinesChanged() {
    const pairing = this.pairing();
    if (!pairing || !this.rehello) return;
    const next = this.helloHosts(pairing);
    const ids = this.helloMachines(pairing);
    if (next.join(',') !== this.hosts.join(',') || ids.map((one) => one.id).join(',') !== this.machineIds.map((one) => one.id).join(',')) this.rehello();
  }

  /** @returns {Pairing | undefined} */
  pairing() {
    const kept = readJson(this.pairingFile);
    return kept && typeof kept.token === 'string' && typeof kept.url === 'string' && typeof kept.id === 'string' && Array.isArray(kept.hosts) ? kept : undefined;
  }

  /** The hosts a hello lists: the ones declared now that the pairing approved. The label this machine's id was
   * approved under comes first, so a rename leaves the hello with one host to serve and names that host as its own. */
  helloHosts(/** @type {Pairing} */ pairing) {
    const label = this.approvedSelf(pairing);
    const declared = label === undefined ? this.declared() : [label, ...this.declared()];
    return [...new Set(declared)].filter((host) => pairing.hosts.includes(host));
  }

  /** The id the inbox at `url` answers with, so a pairing can tell the same inbox at another address from another one. */
  async inboxId(/** @type {string} */ url) {
    try {
      const got = await this.fetch(`${url}/v1/info`, { signal: this.o.signal });
      const body = /** @type {{ id?: unknown }} */ (await got.json());
      return got.ok && typeof body.id === 'string' ? body.id : undefined;
    } catch {
      return undefined;
    }
  }

  /** Whether the inbox at `url` is the one this pairing was made with. A restart can move the address that server.json
   * holds between a loopback name and the machine's LAN one, and the id keeps the pairing through it. A pairing made
   * before the id was kept answers no, so it pairs once and keeps the id from then on. */
  async sameInbox(/** @type {Pairing} */ pairing, /** @type {string} */ url) {
    if (!pairing.inbox) return false;
    return (await this.inboxId(url)) === pairing.inbox;
  }

  /** Serve until the signal aborts. */
  async run() {
    const { signal } = this.o;
    let wait = this.o.reconnectMs ?? 1_000;
    while (!signal.aborted) {
      const inbox = findInbox(this.o.env, this.o.home);
      if (!inbox) {
        this.o.status('waiting', 'no inbox found: set YOUR_ATTENTION_URL, pair this machine with your-attention, or start an inbox here');
        await sleep(this.o.noInboxWaitMs ?? 60_000, signal);
        continue;
      }
      let pairing = this.pairing();
      if (pairing && pairing.url !== inbox.url) {
        if (await this.sameInbox(pairing, inbox.url)) {
          pairing = { ...pairing, url: inbox.url };
          writePrivate(this.pairingFile, pairing);
          this.log(`the inbox answers at ${inbox.url}`);
        } else pairing = undefined;
      }
      if (!pairing) {
        pairing = await this.pair(inbox.url);
        if (!pairing) continue;
      }
      const closed = await this.connect(pairing);
      if (signal.aborted) break;
      if (closed.code === 4401) {
        // The person revoked the token: pairing again asks the person, on a card, whether this machine may serve.
        fs.rmSync(this.pairingFile, { force: true });
        this.o.status('waiting', 'the inbox no longer knows this spawner token, so it pairs again');
        continue;
      }
      if (closed.code === 4403 && MACHINE_NOT_APPROVED.test(closed.reason)) {
        // The pairing record lists a machine id the inbox never approved: an
        // inbox from before machine ids ignored them at pairing, and checks
        // them at hello once it learns them. Pairing again asks the person to
        // approve the id. A pairing that already asked again keeps serving
        // its hosts by name, so the person never gets a card a minute.
        if (!pairing.askedAgain) {
          fs.rmSync(this.pairingFile, { force: true });
          this.machinesAskedAgain = true;
          this.o.status('waiting', 'the inbox did not approve this machine\'s id for the spawner token, so it pairs again to have the person approve it');
          continue;
        }
        writePrivate(this.pairingFile, { ...pairing, machines: [] });
        this.o.status('degraded', `the inbox refused this machine's id again (${closed.reason}); the spawner serves its hosts by name only`);
        continue;
      }
      if (closed.rehello) continue;
      if (closed.opened) wait = this.o.reconnectMs ?? 1_000;
      const pause = closed.code === 4403 || closed.code === 4400 ? Math.max(wait, 60_000) : wait;
      this.o.status('degraded', `the inbox socket closed (${closed.code}${closed.reason ? ` ${closed.reason}` : ''}); trying again in ${Math.ceil(pause / 1000)} s`);
      await sleep(pause, signal);
      wait = Math.min(wait * 2, this.o.maxReconnectMs ?? 30_000);
    }
  }

  /**
   * Ask the inbox to pair this spawner for the hosts it declares, wait for the
   * person's answer on the pairing card, and keep the token. Nothing, when the
   * person denied it or the inbox did not answer.
   * @param {string} url
   * @returns {Promise<Pairing | undefined>}
   */
  async pair(url) {
    const { signal } = this.o;
    const hosts = this.declared();
    try {
      // A key that could not be read at start may be readable now, and only a
      // pairing can have the person approve its id.
      if (!this.machineId) this.readMachineKey();
      const machines = this.machines();
      const asked = await this.fetch(`${url}/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `Bellwether on ${this.self}`, role: 'spawner', hosts, ...(machines.length ? { machines } : {}) }), signal });
      const body = /** @type {{ id?: string, code?: string, error?: string }} */ (await asked.json());
      if (!asked.ok || !body.id) throw new Error(body.error ?? `the inbox answered ${asked.status}`);
      this.o.status('waiting', `approve the pairing card in the inbox at ${url} that shows code ${body.code}, for ${hosts.join(', ')}${machines.length ? ` (machine ${machines.map((one) => one.id).join(', ')})` : ''}`);
      for (;;) {
        await sleep(this.o.pairPollMs ?? 2_000, signal);
        if (signal.aborted) return undefined;
        const got = /** @type {{ status?: string, token?: string }} */ (await (await this.fetch(`${url}/v1/pair/${encodeURIComponent(body.id)}`, { signal })).json());
        if (got.status === 'denied') {
          this.o.status('waiting', `the person denied the pairing, or it expired; it asks again in ${Math.round((this.o.deniedWaitMs ?? 3_600_000) / 60_000)} minutes`);
          await sleep(this.o.deniedWaitMs ?? 3_600_000, signal);
          return undefined;
        }
        if (got.token) {
          const inbox = await this.inboxId(url);
          /** @type {Pairing} */
          const pairing = { url, token: got.token, id: `bellwether-${slug(this.self).replace(/\./g, '-').slice(0, 40)}-${crypto.randomBytes(6).toString('hex')}`, hosts, machines, ...(inbox ? { inbox } : {}), ...(this.machinesAskedAgain ? { askedAgain: true } : {}) };
          this.machinesAskedAgain = false;
          writePrivate(this.pairingFile, pairing);
          this.log(`paired with ${url} for ${hosts.join(', ')}`);
          return pairing;
        }
      }
    } catch (error) {
      if (signal.aborted) return undefined;
      this.o.status('degraded', `pairing with ${url} failed: ${/** @type {Error} */ (error).message}`);
      await sleep(this.o.reconnectMs ?? 1_000, signal);
      return undefined;
    }
  }

  /**
   * Hold one socket until it closes.
   * @param {Pairing} pairing
   * @returns {Promise<{ code: number, reason: string, opened: boolean, rehello?: boolean }>}
   */
  connect(pairing) {
    const { signal } = this.o;
    return new Promise((resolve) => {
      const hosts = this.helloHosts(pairing);
      if (!hosts.length) {
        this.o.status('degraded', `the pairing approved ${pairing.hosts.join(', ')}, and this spawner serves none of them now; delete ${this.pairingFile} to pair again`);
        void sleep(this.o.noInboxWaitMs ?? 60_000, signal).then(() => resolve({ code: 0, reason: '', opened: false }));
        return;
      }
      const address = `${pairing.url.replace(/^http/, 'ws')}/v1/ws?spawner=${encodeURIComponent(pairing.id)}`;
      const ws = new this.o.WebSocket(address);
      let opened = false;
      let rehello = false;
      /** @type {ReturnType<typeof setInterval> | undefined} */
      let beat;
      const send = (/** @type {unknown} */ frame) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
      };
      const abort = () => ws.close(1000, 'the spawner stops');
      signal.addEventListener('abort', abort, { once: true });
      ws.addEventListener('open', () => {
        opened = true;
        this.hosts = hosts;
        this.machineIds = this.helloMachines(pairing);
        send({ type: 'auth', token: pairing.token });
        send({ type: 'spawner-hello', protocol: PROTOCOL, self: hosts.includes(this.self) ? this.self : hosts[0], hosts, ...(this.machineIds.length ? { machines: this.machineIds } : {}), harnesses: Object.keys(HARNESSES), capabilities: ['resume'], instance: this.instance });
        send({ type: 'start-state', requests: Object.values(this.starts).map((kept) => ({ id: kept.id, state: String(kept.steps.at(-1)?.type ?? '').replace(/^start-/, '') })) });
        this.send = send;
        this.unacked.clear();
        this.tellAgain();
        this.rehello = () => {
          rehello = true;
          ws.close(1000, 'the hosts changed');
        };
        beat = setInterval(() => send({ type: 'ping' }), this.o.pingMs ?? 20_000);
        this.o.status('ok');
        this.log(`connected to ${pairing.url} for ${hosts.join(', ')}`);
        this.askAgain();
      });
      ws.addEventListener('message', (event) => {
        /** @type {Frame} */
        let frame;
        try {
          frame = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (frame?.type === 'start') void this.handleStart(frame).catch((/** @type {Error} */ error) => this.log(`start ${String(frame['id'])}: ${error.message}`));
        else if (frame?.type === 'ack') this.told(String(frame['id']));
        else if (frame?.type === 'error') {
          // The inbox holds no such request, so nobody waits for its last step.
          if (typeof frame['id'] === 'string') this.told(frame['id']);
          this.log(`the inbox says: ${String(frame['error']).slice(0, 300)}`);
        }
      });
      ws.addEventListener('error', () => {});
      ws.addEventListener('close', (event) => {
        if (beat) clearInterval(beat);
        signal.removeEventListener('abort', abort);
        this.send = undefined;
        this.rehello = undefined;
        resolve({ code: event.code, reason: String(event.reason ?? ''), opened, rehello });
      });
    });
  }

  /**
   * Take one start request. A key seen before answers its steps under this
   * request's id and starts nothing; a key whose request is with the daemon
   * joins it. The daemon's own dedupe by key holds across a restart of this
   * plugin as well.
   * @param {Frame} start
   * @param {boolean} [again] The plugin asks for a start it kept, whose steps the inbox has already.
   */
  async handleStart(start, again = false) {
    if (typeof start['id'] !== 'string' || typeof start['key'] !== 'string') return;
    const key = start['key'];
    const kept = this.starts[key];
    if (kept) {
      kept.id = start['id'];
      this.keep();
      if (!again) for (const step of kept.steps) this.tell(kept, step);
      if (FINAL_STEPS.includes(String(kept.steps.at(-1)?.type)) || this.inFlight.has(key)) return;
    }
    const request = resumeRequestOf(start);
    const record = kept ?? { id: start['id'], steps: [], at: new Date().toISOString() };
    this.starts[key] = record;
    const step = (/** @type {Record<string, unknown> & { type: string }} */ frame) => {
      record.steps.push({ ...frame, id: record.id });
      if (FINAL_STEPS.includes(frame.type)) {
        delete record.start;
        record.untold = true;
      }
      this.keep();
      this.tell(record, /** @type {Step} */ (record.steps.at(-1)));
    };
    if ('refused' in request) return step({ type: 'start-refused', ...request.refused });
    const byId = typeof start['machine'] === 'string' && this.machineIds.some((one) => one.id === start['machine']);
    if (!byId && start['host'] !== this.self && !this.hosts.includes(String(start['host']))) return step({ type: 'start-refused', reason: 'not allowed', detail: `this spawner does not serve ${cut(String(start['host']), 64)}, and the card carries no machine id it approved` });
    if (this.o.keepRequests) record.start = /** @type {Frame} */ (Object.fromEntries(START_FIELDS.filter((field) => start[field] !== undefined).map((field) => [field, start[field]])));
    this.keep();
    if (!record.steps.length) step({ type: 'start-accepted' });
    const work = this.o
      .resume({ ...request, ...(this.o.keepRequests ? { asked: askedAt(start, record.at) } : {}) }, (queued) => {
        if (queued.outcome === 'queued') step({ type: 'start-queued', position: queued.position, reason: queued.reason });
      })
      .then((answer) => {
        if (answer.outcome === 'resumed') step({ type: 'start-started', host: this.self, place: answer.paneId ? `pane ${answer.paneId}` : `session ${answer.session ?? start['session']}` });
        else if (answer.outcome === 'refused') {
          const refusal = refusalOf(answer.reason);
          // The card gives a refusal a fixed sentence and a failure our own words. A start that was cut
          // off tells the person where to look, and one that never began says why, so both go as a failure.
          step({ type: ['cut off', 'not started'].includes(refusal.reason) ? 'start-failed' : 'start-refused', ...refusal });
        }
      })
      .catch((/** @type {Error} */ error) => step({ type: 'start-failed', reason: 'spawner error', detail: cut(error.message, DETAIL_MAX) }))
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    await work;
  }

  /**
   * Ask the daemon again for each start with no outcome, under its own key. The daemon's line ends with
   * the daemon, and the inbox sends no request again that `start-state` lists (issue #971). The daemon
   * answers a key it has run with the first outcome, so no start runs twice.
   */
  askAgain() {
    if (!this.o.keepRequests) return;
    // The oldest goes first, so the daemon's line keeps the order the person asked in.
    for (const [key, kept] of Object.entries(this.starts).sort((a, b) => a[1].at.localeCompare(b[1].at))) {
      if (!kept.start || this.inFlight.has(key)) continue;
      if (Date.now() - Date.parse(kept.at) > ASK_AGAIN_MS) {
        delete kept.start;
        const step = { type: 'start-failed', id: kept.id, reason: 'too old', detail: 'the request waited more than 24 hours, so the spawner dropped it. Ask again to start the session' };
        kept.steps.push(step);
        kept.untold = true;
        this.tell(kept, step);
        continue;
      }
      void this.handleStart({ ...kept.start, id: kept.id }, true).catch((/** @type {Error} */ error) => this.log(`start ${kept.id}: ${error.message}`));
    }
    try {
      this.keep();
    } catch (error) {
      this.log(`could not keep the starts: ${/** @type {Error} */ (error).message}`);
    }
  }

  /** Send each last step the inbox never acknowledged, for as long as it holds an open request. */
  tellAgain() {
    for (const kept of Object.values(this.starts)) {
      if (!kept.untold) continue;
      if (Date.now() - Date.parse(kept.at) > ASK_AGAIN_MS) delete kept.untold;
      else this.tell(kept, /** @type {Step} */ (kept.steps.at(-1)));
    }
  }

  /**
   * Send a step, and count the acknowledgement it waits for.
   * @param {Kept} kept
   * @param {Step} step
   */
  tell(kept, step) {
    if (!this.send) return;
    this.unacked.set(kept.id, (this.unacked.get(kept.id) ?? 0) + 1);
    this.send({ ...step, id: kept.id });
  }

  /**
   * The inbox took one step of a request. Once it took every step sent, the last one needs no repeat on the next socket.
   * @param {string} id
   */
  told(id) {
    const left = (this.unacked.get(id) ?? 0) - 1;
    if (left > 0) return void this.unacked.set(id, left);
    this.unacked.delete(id);
    const kept = Object.values(this.starts).find((one) => one.id === id);
    if (!kept?.untold) return;
    delete kept.untold;
    try {
      this.keep();
    } catch (error) {
      this.log(`could not keep the starts: ${/** @type {Error} */ (error).message}`);
    }
  }

  /** Keep the newest keys on disk, and every start with no outcome, so a restarted plugin lists them in `start-state` and answers a repeat. */
  keep() {
    const entries = Object.entries(this.starts).sort((a, b) => b[1].at.localeCompare(a[1].at));
    this.starts = Object.fromEntries(entries.filter(([, kept], index) => index < KEPT_STARTS || kept.start));
    writePrivate(this.startsFile, this.starts);
  }
}
