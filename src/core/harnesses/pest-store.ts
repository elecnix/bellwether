// pest's command line, as the pest entry calls it. pest runs every session in
// one server process, `rattle-agent serve`, which holds a state folder of
// sessions on disk. Bellwether never types into it: each operation is one
// run of `rattle-agent` with its arguments as an argv, never through a shell,
// and a message goes on standard input. docs/pest.md describes the contract.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executables, installCandidates, pathCandidates } from '../binaries.ts';
import { channelEntry } from '../mcp-config.ts';
import { bellwetherHome, mcpConfigPath, mcpDir } from '../paths.ts';
import { nodeCommand, stablePath } from '../stable-path.ts';
import type { RunState, ServerChild } from './types.ts';

/** The program pest installs. */
export const PEST_BINARY = 'rattle-agent';

/** The variable that names the `rattle-agent` to run, ahead of PATH. */
export const PEST_BINARY_ENV = 'BELLWETHER_PEST_BINARY';

/** How long one command may take before Bellwether gives up on it. */
const COMMAND_MS = 30_000;

/** How long a start waits for a server it started to hold the state folder. */
export const SERVE_WAIT_MS = 10_000;

/**
 * The `rattle-agent` this machine runs: the path BELLWETHER_PEST_BINARY names,
 * or the first one on PATH or in the usual install places. Throws naming
 * where it looked.
 */
export function pestBinary(env: NodeJS.ProcessEnv = process.env): string {
  const named = env[PEST_BINARY_ENV]?.trim();
  if (named) return named;
  const found = executables([...pathCandidates(PEST_BINARY, env['PATH']), ...installCandidates(PEST_BINARY, env)])[0];
  if (!found) throw new Error(`${PEST_BINARY} is not on this machine's PATH or in the usual install places, so Bellwether cannot run pest. Install pest, or name the program in ${PEST_BINARY_ENV}`);
  return found;
}

/** The state folder pest uses by default: $PEST_STATE, or ~/.local/state/pest. */
export function pestStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['PEST_STATE']?.trim() || path.join(env['HOME'] || os.homedir(), '.local', 'state', 'pest');
}

/**
 * The pest session id for a child: `bw-` and the child id, in the 1 to 64
 * characters of [a-z0-9-] pest takes. Bellwether chooses it before the
 * session exists, so the child's MCP configuration can name it, and a retried
 * spawn of the same record finds the same session.
 */
export function pestSessionId(childId: string): string {
  const id = `bw-${childId.toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
  return id.slice(0, 64);
}

/** A message id in the form `deliver --id` takes, [A-Za-z0-9_-]. */
export function pestMessageId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_') || 'message';
}

/** What one run of `rattle-agent` printed and how it ended. */
export interface PestRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run `rattle-agent` with an argv, never a shell, with `input` on standard input. */
export function runPest(args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): Promise<PestRun> {
  const env = options.env ?? process.env;
  return new Promise((resolve, reject) => {
    let binary: string;
    try {
      binary = pestBinary(env);
    } catch (error) {
      reject(error);
      return;
    }
    const child = spawn(binary, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), COMMAND_MS);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`${binary} could not run: ${error.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

/** The sentence a failed command ends a refusal with: what pest printed, or its exit code. */
function said(run: PestRun): string {
  const text = (run.stderr.trim() || run.stdout.trim()).split('\n').slice(-3).join(' ');
  return text ? `${PEST_BINARY} exited ${run.code}: ${text}` : `${PEST_BINARY} exited ${run.code} and printed nothing`;
}

/** The state folder and session a child's record names, or an error saying which is missing. */
function addressOf(child: ServerChild): { state: string; session: string } {
  if (!child.session?.value) throw new Error(`${child.name} has no pest session on its record`);
  return { state: child.store ?? pestStateDir(), session: child.session.value };
}

/** One line of `rattle-agent status`, or undefined for a line that is not one. */
export function parseStatusLine(line: string): RunState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const id = record['id'];
  const state = record['state'];
  if (typeof id !== 'string' || (state !== 'working' && state !== 'idle' && state !== 'stopped')) return undefined;
  const number = (key: string): number => (typeof record[key] === 'number' && Number.isFinite(record[key]) ? (record[key] as number) : 0);
  const failed = typeof record['failed'] === 'string' && record['failed'] ? (record['failed'] as string) : undefined;
  const activity = typeof record['activity'] === 'number' && Number.isFinite(record['activity']) ? (record['activity'] as number) : undefined;
  return { session: id, served: record['served'] === true, state, turn: number('turn'), inbox: number('inbox'), ...(failed ? { failed } : {}), ...(activity === undefined ? {} : { activity }) };
}

/** The session's state, or undefined when pest holds no such session. */
export async function pestStatus(child: ServerChild): Promise<RunState | undefined> {
  const { state, session } = addressOf(child);
  const run = await runPest(['status', '--state', state, session]);
  if (run.code !== 0) return undefined;
  return run.stdout.split('\n').map(parseStatusLine).find((line) => line?.session === session);
}

/**
 * Start `rattle-agent serve` for the state folder when no server holds it,
 * and wait until one does. The server runs detached in a process group of its
 * own, so it outlives the daemon, and its output goes to a log under the
 * Bellwether home. A second server exits on the folder's lock, so two starts
 * that race leave one server.
 */
export async function ensurePestServer(child: ServerChild, waitMs = SERVE_WAIT_MS): Promise<void> {
  const { state } = addressOf(child);
  const first = await pestStatus(child);
  if (!first) throw new Error(`pest holds no session ${child.session?.value} in ${state}`);
  if (first.served) return;
  const log = pestServeLog();
  fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  const out = fs.openSync(log, 'a', 0o600);
  try {
    const server = spawn(pestBinary(), ['serve', '--state', state], { detached: true, stdio: ['ignore', out, out], env: process.env });
    server.on('error', () => {});
    server.unref();
  } finally {
    fs.closeSync(out);
  }
  const until = Date.now() + waitMs;
  for (;;) {
    // A bounded wait for the server just started, not a status poll: it ends
    // when the folder's lock is held, or at the deadline.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const now = await pestStatus(child);
    if (now?.served) return;
    if (Date.now() >= until) throw new Error(`no ${PEST_BINARY} server held ${state} within ${Math.round(waitMs / 1000)} s of starting one; its output is in ${log}`);
  }
}

/** Where the output of a server Bellwether started goes. */
export function pestServeLog(): string {
  return path.join(bellwetherHome(), 'logs', 'pest-serve.log');
}

/** Create the child's session with its brief as the first prompt. The same id again finds the same session. */
export async function pestNew(input: { child: ServerChild; briefFile: string; model?: string; mcpConfigFile?: string }): Promise<void> {
  const { child } = input;
  const { state, session } = addressOf(child);
  if (!child.cwd) throw new Error(`${child.name} has no working directory, and a pest session needs one`);
  const args = ['new', '--state', state, '--id', session, '--name', child.name, ...(input.model ? ['--model', input.model] : []), '--cwd', child.cwd, ...(input.mcpConfigFile ? ['--mcp-config', input.mcpConfigFile] : []), '--prompt-file', input.briefFile];
  const run = await runPest(args);
  if (run.code !== 0) throw new Error(said(run));
  const printed = run.stdout.trim().split('\n').at(-1)?.trim();
  if (printed && printed !== session) throw new Error(`${PEST_BINARY} new was asked for session ${session} and printed ${printed}`);
}

/** Put a message in the session's inbox and return pest's name for it. */
export async function pestDeliver(child: ServerChild, message: { id: string; from: string; text: string }): Promise<string> {
  const { state, session } = addressOf(child);
  const run = await runPest(['deliver', '--state', state, '--from', message.from, '--id', pestMessageId(message.id), session, '-'], { input: message.text });
  if (run.code !== 0) throw new Error(said(run));
  const name = run.stdout.trim().split('\n').at(-1)?.trim();
  if (!name) throw new Error(`${PEST_BINARY} deliver printed no message name`);
  return name;
}

/** pest's name for a message Bellwether delivered under its own id: `d-` and the id `deliver --id` took. */
export function pestMessageName(id: string): string {
  return `d-${pestMessageId(id)}`;
}

/** Whether the session's journal records the message Bellwether delivered under this id. */
export async function pestReceived(child: ServerChild, messageId: string): Promise<boolean> {
  const { state, session } = addressOf(child);
  const run = await runPest(['received', '--state', state, session, pestMessageName(messageId)]);
  if (run.code === 0) return true;
  if (run.code === 1) return false;
  throw new Error(said(run));
}

/** The newest answer, or the failure of the last turn. */
export async function pestLast(child: ServerChild): Promise<{ text?: string; failed?: string }> {
  const { state, session } = addressOf(child);
  const run = await runPest(['last', '--state', state, session]);
  if (run.code === 0) {
    const text = run.stdout.trim();
    return text ? { text } : {};
  }
  const failed = run.stderr.trim() || run.stdout.trim();
  return failed ? { failed } : {};
}

/** Stop the session for good. A session already stopped stays stopped. */
export async function pestStop(child: ServerChild): Promise<void> {
  const { state, session } = addressOf(child);
  const run = await runPest(['stop', '--state', state, session]);
  if (run.code !== 0) throw new Error(said(run));
}

/** The folder pest writes as the session moves: its journal, meta and inbox live there. */
export function pestSessionFolder(child: ServerChild): string | undefined {
  if (!child.session?.value) return undefined;
  return path.join(child.store ?? pestStateDir(), 'sessions', child.session.value);
}

/** The variables a child's server needs to reach this machine's daemon, beside the child's own. */
const DAEMON_ENV = ['BELLWETHER_HOME', 'BELLWETHER_DAEMON_SOCKET'];

/**
 * The MCP configuration a pest session loads: Bellwether's child server, in
 * the stdio form Claude Code's --mcp-config takes. pest's MCP client starts it
 * only while the session calls one of its tools, with these variables, since
 * a session on a server has no tab to carry them.
 */
export function pestMcpConfig(childId: string, session: string, environment: Record<string, string>): { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> } {
  const daemon = Object.fromEntries(DAEMON_ENV.flatMap((name) => (process.env[name] ? [[name, process.env[name] as string]] : [])));
  return {
    mcpServers: {
      bellwether: {
        command: nodeCommand(),
        args: ['--disable-warning=ExperimentalWarning', stablePath(channelEntry()), '--child', childId, '--harness', 'pest', '--session', session],
        env: { ...daemon, ...environment },
      },
    },
  };
}

/** Write the child's configuration where a Claude Code child's goes, with mode 0600, and return its path. */
export function writePestMcpConfig(childId: string, session: string, environment: Record<string, string>): string {
  const dir = mcpDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = mcpConfigPath(childId);
  fs.writeFileSync(file, `${JSON.stringify(pestMcpConfig(childId, session, environment), null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}
