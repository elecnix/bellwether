// What a channel server and a daemon cost on this machine (issue #712).
//
// Each run starts the entry it measures in a scratch Bellwether home of its
// own, with no herdr pane and no Claude Code session, so the live daemon and
// its sessions are never touched. The channel server gets an MCP initialize
// and the initialized notice, as Claude Code sends them, then connects to a
// daemon it starts in the scratch home. Once it has been quiet for the rest
// interval, the script reads the server's resident and private memory and the
// CPU it spent to get there. A daemon run reads the CPU the daemon spent until
// its socket accepted a connection.
//
// Memory and CPU come from /proc, so the script runs on Linux. The budget of
// issue #712 bounds private memory, which is what a session alone costs the
// machine, and start CPU. PSS shares each page among the processes that map
// it, so it moves with how many Node processes run, and RSS also counts the
// Node binary's pages that every process shares. Memory does not
// move with the machine's load, and CPU time moves far less than wall time.
// Each figure is the median of the runs, beside bare Node measured in the same
// runs, which is what the targets of issue #712 are relative to.
//
//   node scripts/adapter-cost.ts [--runs N] [--channel FILE] [--daemon FILE] [--first-session] [--json]
//
// The channel server connects to a daemon the script started first, as every
// session but the first finds one. --first-session lets the server start its
// own daemon instead, as the first session on a machine does.
//
// With no file, it measures the entries this checkout's build wrote under
// dist/, which is what an npm install runs.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runsAsScript } from './entry.ts';

const root = path.resolve(import.meta.dirname, '..');
const TICKS_PER_SECOND = 100;
const REST_MS = 3_000;

export interface ProcessCost {
  /** Resident set size, in MiB. */
  rssMiB: number;
  /** Proportional set size: each page divided by the processes that share it, in MiB. */
  pssMiB: number;
  /** Private memory, clean and dirty, in MiB. */
  privateMiB: number;
  /** User and system CPU time since the process started, in milliseconds. */
  cpuMs: number;
}

function readCost(pid: number): ProcessCost {
  const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
  const kib = (field: string): number => Number(new RegExp(`^${field}:\\s+(\\d+) kB`, 'm').exec(rollup)?.[1] ?? NaN);
  // The command name sits in parentheses and may hold spaces, so fields count from the closing one.
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(fields[11]) + Number(fields[12]);
  return {
    rssMiB: kib('Rss') / 1024,
    pssMiB: kib('Pss') / 1024,
    privateMiB: (kib('Private_Clean') + kib('Private_Dirty')) / 1024,
    cpuMs: (ticks * 1000) / TICKS_PER_SECOND,
  };
}

/** An environment that names the scratch home and nothing of the operator's sessions. */
function scratchEnvironment(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(HERDR_|BELLWETHER_|CLAUDE|NODE_OPTIONS$|NODE_COMPILE_CACHE$)/.test(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    BELLWETHER_HOME: home,
    BELLWETHER_DAEMON_SOCKET: path.join(home, 'daemon.sock'),
    HERDR_SOCKET_PATH: path.join(home, 'no-herdr.sock'),
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
  };
}

function canConnect(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** Stop the daemon a run started in its scratch home, by the pid its lock records. */
async function stopScratchDaemon(home: string): Promise<void> {
  const lock = path.join(home, 'daemon.lock');
  for (let i = 0; i < 50; i++) {
    try {
      const { pid } = JSON.parse(fs.readFileSync(lock, 'utf8')) as { pid?: number };
      if (pid) {
        process.kill(pid, 'SIGTERM');
        for (let j = 0; j < 50; j++) {
          try {
            process.kill(pid, 0);
          } catch {
            return;
          }
          await sleep(100);
        }
        process.kill(pid, 'SIGKILL');
        return;
      }
    } catch {
      // No lock yet, or no daemon behind it.
    }
    await sleep(100);
  }
}

async function startScratchDaemon(entry: string, home: string): Promise<void> {
  const socketPath = path.join(home, 'daemon.sock');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry, '--socket', socketPath], { cwd: home, env: scratchEnvironment(home), stdio: 'ignore', detached: true });
  child.unref();
  for (let i = 0; i < 400; i++) {
    if (await canConnect(socketPath)) return;
    await sleep(25);
  }
  throw new Error(`the daemon at ${entry} never listened on ${socketPath}`);
}

function frame(message: object): string {
  return `${JSON.stringify(message)}\n`;
}

/** Start the channel server, speak MCP's opening to it, and read its cost once it rests. */
export async function measureChannel(entry: string, options: { daemon?: string } = {}): Promise<ProcessCost> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-cost-'));
  // Every session but the first finds a daemon running, so with a daemon entry
  // the channel connects to one started first, rather than starting its own.
  if (options.daemon) await startScratchDaemon(options.daemon, home);
  const child: ChildProcess = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
    cwd: home,
    env: scratchEnvironment(home),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    let stdout = '';
    child.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr!.on('data', () => undefined);
    child.stdin!.write(
      frame({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'adapter-cost', version: '0' } },
      }),
    );
    for (let i = 0; i < 100 && !stdout.includes('"id":1'); i++) await sleep(50);
    if (!stdout.includes('"id":1')) throw new Error(`the channel server at ${entry} never answered initialize`);
    child.stdin!.write(frame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    child.stdin!.write(frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    for (let i = 0; i < 200 && !stdout.includes('"id":2'); i++) await sleep(50);
    if (!stdout.includes('"id":2')) throw new Error(`the channel server at ${entry} never answered tools/list`);
    await sleep(REST_MS);
    return readCost(child.pid!);
  } finally {
    child.stdin!.end();
    child.kill('SIGTERM');
    await stopScratchDaemon(home);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Start a daemon in a scratch home and read the CPU it spent until its socket answers. */
export async function measureDaemon(entry: string): Promise<ProcessCost> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-cost-'));
  const socketPath = path.join(home, 'daemon.sock');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry, '--socket', socketPath], {
    cwd: home,
    env: scratchEnvironment(home),
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  try {
    for (let i = 0; i < 400; i++) {
      if (await canConnect(socketPath)) return readCost(child.pid!);
      await sleep(25);
    }
    throw new Error(`the daemon at ${entry} never listened on ${socketPath}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => (child.exitCode === null ? child.once('exit', resolve) : resolve(undefined)));
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Bare Node at rest, the floor the targets are measured against: a process that only waits on its stdin. */
export async function measureBare(): Promise<ProcessCost> {
  const child = spawn(process.execPath, ['-e', "process.stdin.resume()"], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    await sleep(REST_MS);
    return readCost(child.pid!);
  } finally {
    child.stdin!.end();
    child.kill('SIGTERM');
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function medianCost(costs: ProcessCost[]): ProcessCost {
  return {
    rssMiB: median(costs.map((cost) => cost.rssMiB)),
    pssMiB: median(costs.map((cost) => cost.pssMiB)),
    privateMiB: median(costs.map((cost) => cost.privateMiB)),
    cpuMs: median(costs.map((cost) => cost.cpuMs)),
  };
}

/** How far over bare Node a channel server may sit at rest, in MiB, and spend to start, in ms (issue #712). */
export const MEMORY_MARGIN_MIB = 7;
export const CPU_MARGIN_MS = 200;

/**
 * Each bound a channel server's cost breaks, against bare Node's measured in
 * the same run: none when it holds. Private memory and start CPU are the
 * bounds. PSS divides each shared page by the processes that share it, so it
 * reads higher on a runner with fewer Node processes than on a busy machine,
 * and RSS counts the Node binary's pages in full: both are printed, and
 * neither bounds anything.
 */
export function budgetBreaches(cost: ProcessCost, floor: ProcessCost): string[] {
  const breaches: string[] = [];
  if (cost.privateMiB > floor.privateMiB + MEMORY_MARGIN_MIB) breaches.push(`private memory is over bare Node plus ${MEMORY_MARGIN_MIB} MiB`);
  if (cost.cpuMs > floor.cpuMs + CPU_MARGIN_MS) breaches.push(`start CPU is over bare Node plus ${CPU_MARGIN_MS} ms`);
  return breaches;
}

function flag(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at < 0 ? undefined : argv[at + 1];
}

function describe(cost: ProcessCost): string {
  return `${cost.rssMiB.toFixed(1)} MiB RSS, ${cost.pssMiB.toFixed(1)} MiB PSS, ${cost.privateMiB.toFixed(1)} MiB private, ${Math.round(cost.cpuMs)} ms CPU`;
}

if (runsAsScript(import.meta.url)) {
  if (process.platform !== 'linux') {
    process.stderr.write('adapter-cost reads /proc, so it runs on Linux only\n');
    process.exit(2);
  }
  const argv = process.argv.slice(2);
  const runs = Number(flag(argv, '--runs') ?? 5);
  const channel = path.resolve(flag(argv, '--channel') ?? path.join(root, 'dist/integrations/claude/channel.js'));
  const daemon = path.resolve(flag(argv, '--daemon') ?? path.join(root, 'dist/daemon/main.js'));
  const bareRuns: ProcessCost[] = [];
  const channelRuns: ProcessCost[] = [];
  const daemonRuns: ProcessCost[] = [];
  for (let i = 0; i < runs; i++) {
    bareRuns.push(await measureBare());
    channelRuns.push(await measureChannel(channel, argv.includes('--first-session') ? {} : { daemon }));
    daemonRuns.push(await measureDaemon(daemon));
  }
  const result = { runs, node: process.version, bare: medianCost(bareRuns), channel: { entry: channel, ...medianCost(channelRuns) }, daemon: { entry: daemon, ...medianCost(daemonRuns) } };
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    process.stdout.write(`bare node at rest: ${describe(result.bare)}\n`);
    process.stdout.write(`channel server at rest (${path.relative(root, channel)}${argv.includes('--first-session') ? ', first session' : ''}): ${describe(result.channel)}\n`);
    process.stdout.write(`daemon until listening (${path.relative(root, daemon)}): ${describe(result.daemon)}\n`);
    process.stdout.write(`median of ${runs} runs on node ${process.version}\n`);
  }
}
