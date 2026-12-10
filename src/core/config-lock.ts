// The one lock and the one rename that every writer of a file beside the
// channel config takes: the channel lists in config.json and the machine's
// herdr session in machine.json (issue #504). It imports nothing of
// Bellwether's but the home's path, because the daemon client inlines the
// machine file's writer into every adapter bundle, where each module costs
// memory in every session (#757's budget).
import fs from 'node:fs';
import path from 'node:path';
import { bellwetherHome } from './paths.ts';

/** Another process holds the lock past the wait. Each writer words its own refusal from it. */
export class ConfigLockHeld extends Error {
  readonly file: string;
  readonly holder: number | undefined;
  constructor(file: string, holder: number | undefined) {
    super(`${file} is held by process ${holder ?? 'unknown'}, which is writing the same file. Wait for it, or remove the lock once that process is gone.`);
    this.name = 'ConfigLockHeld';
    this.file = file;
    this.holder = holder;
  }
}

/** Write a config document: a temporary file beside it, then a rename, so a reader sees the old document or the new one. */
export function writeConfigDocument(file: string, doc: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`);
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** How long a command waits for another writer, and when a lock whose holder is gone counts as free. */
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/** The lock file that serializes everything that writes the document, under the home. */
export function configLockPath(home: string = bellwetherHome()): string {
  return path.join(home, 'locks', 'channel-config.lock');
}

/** Wait without an event-loop timer, so a synchronous read and write stay one step. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether a process still runs, as the daemon lock judges one. */
function running(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Run one read and write of the document while holding the lock, so a
 * command's change and the daemon's move cannot both write the file from the
 * same old copy. A lock whose holder is gone, or that is older than any write,
 * is taken over. A lock still held after the wait throws ConfigLockHeld.
 */
export function withConfigLock<T>(home: string, work: () => T): T {
  const file = configLockPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = JSON.stringify({ pid: process.pid, at: Date.now() });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeSync(fd, `${token}\n`);
      fs.closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let holder: { pid?: number; at?: number } | undefined;
      try {
        holder = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: number; at?: number };
      } catch {
        holder = undefined;
      }
      const alive = typeof holder?.pid === 'number' && running(holder.pid);
      const age = typeof holder?.at === 'number' ? Date.now() - holder.at : Number.POSITIVE_INFINITY;
      if (!alive || age > LOCK_STALE_MS) {
        fs.rmSync(file, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new ConfigLockHeld(file, holder?.pid);
      sleepSync(20);
    }
  }
  try {
    return work();
  } finally {
    try {
      if (fs.readFileSync(file, 'utf8').trim() === token) fs.rmSync(file, { force: true });
    } catch {
      // Already gone.
    }
  }
}
