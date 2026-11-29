// Observers (issue #332). An observer is a person, or a program acting for
// one, who watches the fleet's topology change and never drives it. Each has a
// record under ~/.bellwether/observers/<name>.json, mode 0600, that holds its
// name, when it was added, and the SHA-256 of its token. The token itself is
// shown once, when `bellwether observer add` makes it, and never stored.
//
// The token names which observer a connection speaks for, so doctor and the
// daemon's log can say who watched, and so removing the record ends that
// observer's stream. It is not what keeps an observer from acting: the daemon
// refuses every request but `bye` on a connection that observes, whoever holds
// the token. Nor does it stop a process of the same user that opens a second
// connection and says hello, because the daemon socket is mode 0600 and takes
// a session's identity on trust, as docs/observing.md says.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bellwetherHome } from './paths.ts';

export const OBSERVER_SCHEMA = 1;

/** The prefix of every observer token, so one found in a log or a file says what it opens. */
export const OBSERVER_TOKEN_PREFIX = 'bwo_';

export interface ObserverRecord {
  schema: number;
  name: string;
  createdAt: string;
  /** The SHA-256 of the token, in hex. */
  tokenHash: string;
}

/** A name a person can type and a file can carry: letters, digits, dots, dashes and underscores. */
export function validObserverName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
}

export function observersDir(): string {
  return path.join(bellwetherHome(), 'observers');
}

export function observerPath(name: string): string {
  if (!validObserverName(name)) throw new Error(`${JSON.stringify(name)} is not an observer name: use 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit`);
  return path.join(observersDir(), `${name}.json`);
}

function hashOf(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function readObserver(name: string): ObserverRecord | undefined {
  if (!validObserverName(name)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(observerPath(name), 'utf8')) as Partial<ObserverRecord>;
    if (parsed.name !== name || typeof parsed.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.tokenHash)) return undefined;
    return { schema: parsed.schema ?? OBSERVER_SCHEMA, name, createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '', tokenHash: parsed.tokenHash };
  } catch {
    return undefined;
  }
}

export function listObservers(): ObserverRecord[] {
  let files: string[];
  try {
    files = fs.readdirSync(observersDir());
  } catch {
    return [];
  }
  return files
    .filter((file) => file.endsWith('.json'))
    .map((file) => readObserver(file.slice(0, -'.json'.length)))
    .filter((record): record is ObserverRecord => record !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Add an observer and return its token, which nothing stores. A name already
 * taken is refused, so adding never replaces the token someone holds.
 */
export function addObserver(name: string, now: () => number = Date.now): { record: ObserverRecord; token: string } {
  const target = observerPath(name);
  if (readObserver(name)) throw new Error(`an observer named ${name} already exists; \`bellwether observer remove ${name}\` ends it first`);
  const token = `${OBSERVER_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const record: ObserverRecord = { schema: OBSERVER_SCHEMA, name, createdAt: new Date(now()).toISOString(), tokenHash: hashOf(token) };
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, target);
  return { record, token };
}

/** Remove an observer's record. Its stream ends before the next event reaches it. */
export function removeObserver(name: string): boolean {
  const target = observerPath(name);
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target);
  return true;
}

/**
 * The record a name and token stand for, or undefined. The comparison runs in
 * constant time over the two hashes, so a wrong token says nothing about the
 * right one.
 */
export function verifyObserver(name: string, token: string): ObserverRecord | undefined {
  const record = readObserver(name);
  if (!record || !token.startsWith(OBSERVER_TOKEN_PREFIX)) return undefined;
  const given = Buffer.from(hashOf(token), 'hex');
  const kept = Buffer.from(record.tokenHash, 'hex');
  return given.length === kept.length && crypto.timingSafeEqual(given, kept) ? record : undefined;
}

/** One observer as the daemon holds its connection, for doctor. */
export interface ObserverConnection {
  name: string;
  connectedAt: string;
  /** The machines it asked to see, or none for every machine. */
  machines?: string[];
}

/** Doctor's lines: each observer, and whether it watches now. */
export function observerDoctorLines(records: readonly ObserverRecord[], connections: readonly ObserverConnection[] | undefined): string[] {
  const lines: string[] = [];
  for (const record of records) {
    const live = (connections ?? []).filter((connection) => connection.name === record.name);
    const added = record.createdAt ? `, added ${record.createdAt}` : '';
    if (connections === undefined) lines.push(`info  observer ${record.name}${added}; the daemon did not say whether it watches now`);
    else if (!live.length) lines.push(`info  observer ${record.name}${added}, not connected`);
    else for (const connection of live) lines.push(`ok    observer ${record.name}${added}, watching since ${connection.connectedAt}${connection.machines?.length ? ` machines ${connection.machines.join(', ')}` : ' every machine'}`);
  }
  // A connection whose record was removed ends at its next event; until then doctor names it.
  for (const connection of connections ?? []) {
    if (!records.some((record) => record.name === connection.name)) lines.push(`info  observer ${connection.name} is connected, but its record is gone; its stream ends before the next event`);
  }
  return lines;
}
