// The daemons a test starts. A Bellwether client starts its daemon detached,
// so the daemon outlives the test process unless the test stops it. These
// helpers find a daemon by the socket path on its command line, which works
// even when the daemon has not written its lock yet.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isAlive } from '../../src/daemon/lock.ts';

export interface DaemonProcess {
  pid: number;
  socket: string;
}

export interface StopOptions {
  /**
   * Kill each daemon without asking it to drain. A removal uses this: the
   * daemon's state is going with the tree, and a drain waits for sessions that
   * a case may have left connected, which a teardown cannot wait out.
   */
  force?: boolean;
}

/** Every Bellwether daemon on the machine whose socket sits under `root`. */
export function daemonsUnder(root: string): DaemonProcess[] {
  const prefix = `${path.resolve(root)}${path.sep}`;
  const listing = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
  const found: DaemonProcess[] = [];
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const args = match[2] ?? '';
    if (!/daemon[/\\]main\.(ts|js)\b/.test(args)) continue;
    const socket = /--socket\s+(\S+)/.exec(args)?.[1];
    if (socket?.startsWith(prefix)) found.push({ pid: Number(match[1]), socket });
  }
  return found;
}

/**
 * Stop every daemon under `root` and wait until each has exited. A client that
 * was starting a daemon when the test ended holds `daemon.starting`, so the
 * wait for that marker comes first. The marker of any home in the tree counts,
 * not only `home`'s: a client on either machine of a two-machine case starts a
 * daemon that writes in the same tree.
 */
export async function stopDaemonsUnder(root: string, home = root, options: StopOptions = {}): Promise<void> {
  const markerDeadline = Date.now() + 5_000;
  while (startingClients(root, home).some(startingClientAlive) && Date.now() < markerDeadline) await delay(20);
  for (const daemon of daemonsUnder(root)) {
    try {
      process.kill(daemon.pid, options.force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      continue;
    }
    const deadline = Date.now() + (options.force ? 2_000 : 5_000);
    while (isAlive(daemon.pid) && Date.now() < deadline) await delay(20);
    if (!options.force && isAlive(daemon.pid)) {
      try {
        process.kill(daemon.pid, 'SIGKILL');
      } catch {
        continue;
      }
    }
    const killed = Date.now() + 5_000;
    while (isAlive(daemon.pid) && Date.now() < killed) await delay(20);
  }
}

/** Every `daemon.starting` marker under the tree, so a client starting a daemon anywhere in it is awaited. */
function startingClients(root: string, home: string): string[] {
  const found = new Set([path.join(home, 'daemon.starting')]);
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      if (name === 'daemon.starting') {
        found.add(full);
        continue;
      }
      if (depth <= 1) continue;
      try {
        if (fs.statSync(full).isDirectory()) walk(full, depth - 1);
      } catch {
        // A writer removed it between the listing and the stat.
      }
    }
  };
  walk(root, 4);
  return [...found];
}

/** A client killed mid-start leaves its marker behind, so only a live writer counts. */
function startingClientAlive(marker: string): boolean {
  try {
    const { pid } = JSON.parse(fs.readFileSync(marker, 'utf8')) as { pid?: number };
    return typeof pid === 'number' && isAlive(pid);
  } catch {
    return false;
  }
}
