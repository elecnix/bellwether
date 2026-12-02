// @ts-check
// The single-consumer hand-off for one Slack app. Slack spreads an app's events
// across every Socket Mode connection the app has open, so only one client on
// a machine may hold one. Clients agree through two things, and the preset
// gives every value they use: the port, the lock path, the protocol string and
// the header name.
//
// - A claim port on 127.0.0.1. Binding it is the claim, and the kernel frees it
//   when the holder's process ends. `GET /claim` answers the holder record;
//   `POST /release` with the header set to `release` asks the holder to let go.
// - A lock file, opened with O_EXLOCK on macOS and held for as long as the
//   connection is open, with the holder record and its port written inside.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

/**
 * @typedef {{ port: number, lockPath: string, protocol: string, header: string }} ClaimConfig
 * @typedef {{ pid: number, cwd: string, startedAt: string, sessionId?: string }} Holder
 * @typedef {{ release(): void }} HeldLock
 * @typedef {{ take(file: string, record: Holder & { port: number }): HeldLock | undefined, holder(file: string): (Holder & { port: number }) | undefined }} LockFiles
 */

/** Why the hand-off cannot run here. */
export class ClaimUnsupported extends Error {}

/** A path from the preset, with `~/` read as the home directory. @param {string} file */
export function expandHome(file) {
  return file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file;
}

// The darwin open flags. Node names them when the platform has them.
const O_EXLOCK = /** @type {any} */ (fs.constants).O_EXLOCK ?? 0x20;
const O_SHLOCK = /** @type {any} */ (fs.constants).O_SHLOCK ?? 0x10;

/**
 * The lock file as the hand-off uses it, which needs the BSD open flags macOS
 * has. Another platform gets a refusal that says so.
 * @param {NodeJS.Platform} [platform]
 * @returns {LockFiles}
 */
export function darwinLock(platform = process.platform) {
  if (platform !== 'darwin') throw new ClaimUnsupported(`slack-bot shares its Slack app through a lock file opened with O_EXLOCK, which macOS has and ${platform} does not, so it runs only on macOS.`);
  const { O_RDWR, O_CREAT, O_RDONLY, O_NONBLOCK } = fs.constants;
  return {
    take(file, record) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      let fd;
      try {
        fd = fs.openSync(file, O_RDWR | O_CREAT | O_EXLOCK | O_NONBLOCK, 0o600);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EAGAIN' || /** @type {NodeJS.ErrnoException} */ (error).code === 'EWOULDBLOCK') return undefined;
        throw error;
      }
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, JSON.stringify(record), 0);
      let held = true;
      return {
        release() {
          if (!held) return;
          held = false;
          try {
            fs.ftruncateSync(fd, 0);
          } finally {
            fs.closeSync(fd);
          }
        },
      };
    },
    holder(file) {
      let fd;
      try {
        fd = fs.openSync(file, O_RDONLY | O_SHLOCK | O_NONBLOCK);
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (code === 'ENOENT') return undefined;
        if (code !== 'EAGAIN' && code !== 'EWOULDBLOCK') throw error;
        return parseHolder(fs.readFileSync(file, 'utf8'));
      }
      // A shared lock came at once, so nobody holds the exclusive one.
      fs.closeSync(fd);
      return undefined;
    },
  };
}

/** A lock record, valid only when its pid and port are numbers. @param {string} text */
export function parseHolder(text) {
  try {
    const record = JSON.parse(text);
    if (typeof record?.pid === 'number' && typeof record?.port === 'number') return record;
  } catch {
    // A torn or empty file names nobody.
  }
  return undefined;
}

/**
 * The claim port, bound. `onRelease` disconnects from Slack and drops the
 * lock; the answer goes out after it, and the port closes once the answer has.
 * @param {ClaimConfig} config
 * @param {Holder} holder
 * @param {() => Promise<void>} onRelease
 * @returns {Promise<{ close(): Promise<void> } | { inUse: true }>}
 */
export async function bindClaim(config, holder, onRelease) {
  const hosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`]);
  const header = config.header.toLowerCase();
  let releasing = false;
  const server = http.createServer((request, response) => {
    const answer = (/** @type {number} */ status, /** @type {unknown} */ body, /** @type {Record<string, string>} */ headers = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(body === undefined ? '' : JSON.stringify(body));
    };
    if (!hosts.has(String(request.headers.host ?? ''))) return answer(403, { error: 'host' });
    if (request.method === 'GET' && request.url === '/claim') return answer(200, { protocol: config.protocol, holder });
    if (request.method === 'POST' && request.url === '/release') {
      if (request.headers[header] !== 'release') return answer(403, { error: 'header' });
      if (releasing) return answer(202, { released: true }, { connection: 'close' });
      releasing = true;
      onRelease().then(
        () => {
          response.on('finish', () => {
            server.close();
            server.closeAllConnections();
          });
          answer(202, { released: true }, { connection: 'close' });
        },
        (/** @type {Error} */ error) => {
          releasing = false;
          answer(500, { error: error.message });
        },
      );
      return;
    }
    answer(404, { error: 'not found' });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port: config.port, host: '127.0.0.1', exclusive: true }, () => resolve(undefined));
    });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EADDRINUSE') return { inUse: true };
    throw error;
  }
  return {
    close: () =>
      new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/**
 * One request to a claim port, with a timeout. Undefined when nothing answers.
 * @param {number} port
 * @param {{ method: string, path: string, headers?: Record<string, string>, timeoutMs: number }} request
 * @returns {Promise<{ status: number, body: any } | undefined>}
 */
function ask(port, request) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: request.method, path: request.path, headers: { host: `127.0.0.1:${port}`, ...request.headers }, timeout: request.timeoutMs, agent: false }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => {
        let body;
        try {
          body = text ? JSON.parse(text) : undefined;
        } catch {
          body = undefined;
        }
        resolve({ status: response.statusCode ?? 0, body });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(undefined);
    });
    req.on('error', () => resolve(undefined));
    req.end();
  });
}

/**
 * Who holds the claim port: the holder record when its answer speaks this
 * protocol, `foreign` when something else answers, undefined when nothing does.
 * @param {ClaimConfig} config
 * @param {number} [port]
 * @returns {Promise<Holder | 'foreign' | undefined>}
 */
export async function readClaim(config, port = config.port) {
  const answer = await ask(port, { method: 'GET', path: '/claim', timeoutMs: 1_000 });
  if (!answer) return undefined;
  if (answer.status === 200 && answer.body?.protocol === config.protocol && answer.body.holder) return answer.body.holder;
  return 'foreign';
}

/**
 * Ask the holder on a port to let go, then wait until nothing answers there.
 * Resolves with the reason it failed, or undefined once the port is free.
 * @param {ClaimConfig} config
 * @param {number} port
 * @param {{ releaseTimeoutMs?: number, waitMs?: number, pollMs?: number }} [timing]
 * @returns {Promise<string | undefined>}
 */
export async function requestRelease(config, port, timing = {}) {
  const answer = await ask(port, { method: 'POST', path: '/release', headers: { [config.header]: 'release' }, timeoutMs: timing.releaseTimeoutMs ?? 15_000 });
  if (!answer) {
    // A port that stopped answering between the read and the request is free.
    return (await readClaim(config, port)) === undefined ? undefined : `the holder on port ${port} did not answer the release request`;
  }
  if (answer.status !== 202) return `the holder on port ${port} answered the release request with ${answer.status}`;
  const until = Date.now() + (timing.waitMs ?? 10_000);
  while (Date.now() < until) {
    if ((await readClaim(config, port)) === undefined) return undefined;
    await new Promise((resolve) => setTimeout(resolve, timing.pollMs ?? 50));
  }
  return `the holder on port ${port} accepted the release and still answers after ${Math.round((timing.waitMs ?? 10_000) / 1000)} s`;
}
