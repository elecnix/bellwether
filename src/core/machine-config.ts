// The herdr session a machine's daemon watches (issue #504). A machine has one
// herdr session, and `machine.json` in `~/.config/bellwether` says which.
// Before this, the daemon took the session from whichever process started it,
// so a daemon a session started and one a service unit started could watch two
// different servers on one machine.
//
// Once the file names a session, it is the only thing a daemon reads. Without
// it, the environment may seed it once. A daemon that starts takes, in order:
// the session the daemon it replaces watched, which the client that hands
// over or drains writes before the drain; the socket its starter's environment
// names, when that herdr answers; the one session that answers. It writes the
// choice and where it came from. When none of the three gives an answer, the
// daemon starts with no herdr: it serves every session, refuses each call that
// needs its own herdr with the sentence that says how to name one, and watches
// as soon as `bellwether machine herdr` writes the file, without a restart.
//
// Two processes write the file: that command and a seeding process. Both go
// through the lock and the rename `channel-config.ts` uses, and a seed never
// writes over a `herdr` key, read or not (model/MachineConfig.tla).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { withConfigLock, writeConfigDocument } from './config-lock.ts';
import { configHome, defaultSocket, HerdrClient, sessionSocket, socketOfMachineHerdr } from './herdr-client.ts';
import { MACHINE_TOOLS, machineConfigPath, readMachineConfig, readMachineDocument, type MachineHerdr, type SeededFrom } from './machine-file.ts';
import { bellwetherHome } from './paths.ts';
import { ownPaneHerdr, type OwnPane } from './herdr-link.ts';

/** The machine file could not be written as asked, with the reason and what to do. */
export class MachineConfigRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MachineConfigRefused';
  }
}

export { machineConfigPath, readMachineConfig };

/** One herdr server this machine may run: its session name, or the path when it lives outside herdr's config root. */
export interface HerdrCandidate {
  session: string;
  socket: string;
}

/** A candidate that answered, with how many panes it holds, or why it could not say. */
export interface AnsweringSession extends HerdrCandidate {
  panes?: number;
}

/** The session a socket path belongs to, or the path itself for one outside herdr's config root. */
export function sessionOf(socket: string): string {
  const resolved = path.resolve(socket);
  if (resolved === path.resolve(defaultSocket())) return 'default';
  const sessions = path.resolve(configHome(), 'herdr', 'sessions');
  if (path.dirname(path.dirname(resolved)) === sessions && path.basename(resolved) === 'herdr.sock') return path.basename(path.dirname(resolved));
  return socket;
}

/**
 * The herdr session the machine file records, as a session name herdr's
 * `--session` takes: a socket under herdr's config root gives its session,
 * and any other socket or an absent entry gives none.
 */
export function machineHerdrSession(env: NodeJS.ProcessEnv = process.env): { session: string } | undefined {
  const herdr = readMachineConfig(env).herdr;
  if (!herdr) return undefined;
  if ('session' in herdr) return { session: herdr.session };
  const session = sessionOf(herdr.socket);
  return session === herdr.socket ? undefined : { session };
}

/** What a socket path should be written as: the session name when herdr's config root holds it. */
export function herdrEntry(socket: string): MachineHerdr {
  const session = sessionOf(socket);
  return session === socket ? { socket } : { session };
}

/** The socket an environment names, by herdr's own order, or undefined when it names none. */
export function socketFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  if (env['HERDR_SOCKET_PATH']) return env['HERDR_SOCKET_PATH'];
  if (env['HERDR_SESSION']) return env['HERDR_SESSION'] === 'default' ? defaultSocket() : sessionSocket(env['HERDR_SESSION']);
  return undefined;
}

/** The herdr servers this machine may run: the default socket, then each named session. */
export function herdrCandidates(): HerdrCandidate[] {
  const listed: HerdrCandidate[] = [];
  if (fs.existsSync(defaultSocket())) listed.push({ session: 'default', socket: defaultSocket() });
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(configHome(), 'herdr', 'sessions')).sort();
  } catch {
    names = [];
  }
  for (const name of names) {
    const socket = sessionSocket(name);
    if (fs.existsSync(socket)) listed.push({ session: name, socket });
  }
  return listed;
}

/** Whether something accepts a connection on a socket within the timeout. */
export function socketAnswers(socket: string, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = net.createConnection(socket);
    const done = (answered: boolean): void => {
      clearTimeout(timer);
      connection.destroy();
      resolve(answered);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    connection.once('connect', () => done(true));
    connection.once('error', () => done(false));
  });
}

export type Answers = (socket: string) => Promise<boolean>;

/** The candidates that answer now, each with its pane count. */
export async function answeringSessions(answers: Answers = socketAnswers): Promise<AnsweringSession[]> {
  const candidates = herdrCandidates();
  const answered = await Promise.all(candidates.map((candidate) => answers(candidate.socket)));
  const live = candidates.filter((_, index) => answered[index]);
  return Promise.all(
    live.map(async (candidate) => {
      try {
        return { ...candidate, panes: (await new HerdrClient({ socketPath: candidate.socket }).paneList()).length };
      } catch {
        return candidate;
      }
    }),
  );
}

/** The sessions, as a person reads them in a refusal or a doctor line. */
export function listSessions(sessions: readonly AnsweringSession[]): string {
  if (!sessions.length) return 'no herdr session answers on this machine';
  return sessions.map((entry) => `${entry.session} (${entry.panes === undefined ? 'pane count unknown' : `${entry.panes} ${entry.panes === 1 ? 'pane' : 'panes'}`})`).join(', ');
}

/** The words doctor uses for where a seeded session came from. */
export function describeSeed(from: SeededFrom): string {
  switch (from) {
    case 'running-daemon':
      return 'the daemon it replaced watched it';
    case 'starter':
      return "the environment of the process that started the daemon named it, and it answered";
    case 'only-answering':
      return 'it was the only herdr session that answered';
  }
}

/** The command that names the session, which a refusal and doctor give. */
export const NAME_COMMAND = 'bellwether machine herdr --session NAME';

/**
 * Write a seed: only when the document holds no `herdr` key, read or not, so a
 * person's choice and a broken line both stay as they are. Returns whether it
 * wrote.
 */
export function seedMachineHerdr(socket: string, from: SeededFrom, options: { home?: string; env?: NodeJS.ProcessEnv; now?: () => Date } = {}): boolean {
  const env = options.env ?? process.env;
  const file = machineConfigPath(env);
  return withConfigLock(options.home ?? bellwetherHome(), () => {
    const read = readMachineDocument(file);
    if (!read.doc || 'herdr' in read.doc) return false;
    writeConfigDocument(file, { ...read.doc, herdr: { ...herdrEntry(socket), seeded: { from, at: (options.now?.() ?? new Date()).toISOString() } } });
    return true;
  });
}

/** Write a person's choice: the `herdr` key, with every other key as it was. Refuses a document it cannot read. */
export function setMachineHerdr(herdr: { session: string } | { socket: string }, options: { home?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const env = options.env ?? process.env;
  const file = machineConfigPath(env);
  withConfigLock(options.home ?? bellwetherHome(), () => {
    const read = readMachineDocument(file);
    if (!read.doc) throw new MachineConfigRefused(`${read.problem}. Fix or remove it first; nothing was written.`);
    writeConfigDocument(file, { ...read.doc, herdr });
  });
  return file;
}

/**
 * Name where this machine's daemon runs one of gh, git or ssh, or with no path
 * forget it, in the file's `binaries` section (issue #551). The path must be
 * an executable file, so a typo is refused with nothing written. Every other
 * key stays as it was, under the lock the herdr entry takes.
 */
export function setMachineBinary(name: string, program: string | undefined, options: { home?: string; env?: NodeJS.ProcessEnv } = {}): string {
  if (!(MACHINE_TOOLS as readonly string[]).includes(name)) throw new MachineConfigRefused(`the machine file names ${MACHINE_TOOLS.join(', ')} under binaries, and not ${name}; nothing was written.`);
  if (program !== undefined) {
    let executable = false;
    try {
      fs.accessSync(program, fs.constants.X_OK);
      executable = fs.statSync(program).isFile();
    } catch {
      executable = false;
    }
    if (!executable) throw new MachineConfigRefused(`${program} is not an executable file, so it cannot be this machine's ${name}; nothing was written.`);
  }
  const env = options.env ?? process.env;
  const file = machineConfigPath(env);
  withConfigLock(options.home ?? bellwetherHome(), () => {
    const read = readMachineDocument(file);
    if (!read.doc) throw new MachineConfigRefused(`${read.problem}. Fix or remove it first; nothing was written.`);
    const held = read.doc['binaries'];
    const binaries: Record<string, unknown> = typeof held === 'object' && held !== null && !Array.isArray(held) ? { ...(held as Record<string, unknown>) } : {};
    if (program === undefined) delete binaries[name];
    else binaries[name] = program;
    const { binaries: _old, ...rest } = read.doc;
    writeConfigDocument(file, Object.keys(binaries).length ? { ...rest, binaries } : rest);
  });
  return file;
}

/** The refusal a daemon with no herdr gives a call that needs one. */
export class MachineHerdrUnset extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MachineHerdrUnset';
  }
}

/** The sentence a daemon with no herdr gives, naming the sessions and the command. */
export function unsetSentence(file: string, sessions: readonly AnsweringSession[], problems: readonly string[] = []): string {
  const why = problems.length ? `${file} cannot be read (${problems.join('; ')})` : `${file} names no herdr session, and ${sessions.length > 1 ? 'several sessions answer, so nothing says which one is this machine\'s' : 'no herdr answered when the daemon started, and its starter named none that did'}`;
  return `this machine's daemon watches no herdr session: ${why}. Sessions here: ${listSessions(sessions)}. Run \`${NAME_COMMAND}\` with the session this machine's agents run in, and the daemon watches it from the next call, without a restart.`;
}

/** What a daemon's start decided about its herdr. */
export interface MachineHerdrStart {
  /** The socket the file names now, or undefined when the daemon has none. */
  socket?: string;
  /** What the start wrote, when it seeded the file. */
  seeded?: SeededFrom;
  /** The sentence each call that needs herdr gets while the file names none. */
  refusal?: string;
}

/**
 * Decide the daemon's herdr at its start: the file's session when it names
 * one, else a seed from the starter's environment or the only session that
 * answers, else none. The running daemon's session, the first seed, is written
 * by the client that hands over before it drains.
 */
export async function startMachineHerdr(options: { home?: string; env?: NodeJS.ProcessEnv; answers?: Answers; log?: (message: string) => void } = {}): Promise<MachineHerdrStart> {
  const env = options.env ?? process.env;
  const answers = options.answers ?? socketAnswers;
  const read = readMachineConfig(env);
  if (read.herdr) return { socket: socketOfMachineHerdr(read.herdr) };
  const sessions = await answeringSessions(answers);
  if (!read.herdrKey) {
    const fromStarter = socketFromEnv(env);
    const seed: { socket: string; from: SeededFrom } | undefined = fromStarter && (await answers(fromStarter)) ? { socket: fromStarter, from: 'starter' } : sessions.length === 1 && sessions[0] ? { socket: sessions[0].socket, from: 'only-answering' } : undefined;
    if (seed && seedMachineHerdr(seed.socket, seed.from, { ...(options.home ? { home: options.home } : {}), env })) {
      options.log?.(`${read.file} now names herdr session ${sessionOf(seed.socket)}: ${describeSeed(seed.from)}`);
      return { socket: seed.socket, seeded: seed.from };
    }
    // Another writer got there first: what it wrote is the answer.
    const again = readMachineConfig(env);
    if (again.herdr) return { socket: socketOfMachineHerdr(again.herdr) };
  }
  const refusal = unsetSentence(read.file, sessions, read.problems);
  options.log?.(refusal);
  return { refusal };
}

/**
 * The resolver a daemon installs with `useMachineHerdr`: the file's session,
 * read again at every call so a session a person names counts at once, else
 * the refusal its start computed.
 */
export function machineHerdrResolver(start: MachineHerdrStart, env: NodeJS.ProcessEnv = process.env): () => string {
  return () => {
    const read = readMachineConfig(env);
    if (read.herdr) return socketOfMachineHerdr(read.herdr);
    // A file a person broke or removed after the start leaves the daemon on what it watched, and doctor names the line.
    if (start.socket) return start.socket;
    throw new MachineHerdrUnset(start.refusal ?? unsetSentence(read.file, [], read.problems));
  };
}

/**
 * The herdr socket a running daemon watches, read from its process: its
 * environment, by herdr's own order, for a daemon from before the machine
 * file. Linux keeps it in /proc, and macOS prints it with `ps -E` for a
 * process of the same user. Undefined when neither can say.
 */
export function socketOfRunningDaemon(pid: number): string | undefined {
  let env: NodeJS.ProcessEnv | undefined;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    env = Object.fromEntries(
      raw
        .split('\0')
        .filter(Boolean)
        .map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
    );
  } catch {
    try {
      const line = execFileSync('ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2_000 });
      env = {};
      for (const match of line.matchAll(/(?:^|\s)(HERDR_SOCKET_PATH|HERDR_SESSION)=(\S+)/g)) env[match[1] as string] = match[2];
    } catch {
      return undefined;
    }
  }
  // An older daemon with no herdr variable watched the default session, which it reached through the same rule.
  return socketFromEnv(env) ?? (readMachineConfig().herdr ? undefined : defaultSocket());
}

/**
 * The newest protocol a daemon from before the machine file speaks: one that
 * records no `herdr` in its lock. The environment read in
 * seedFromRunningDaemon serves only a hand-over from such a daemon, so it
 * lasts as long as a client still speaks down to this protocol. Once a
 * breaking bump in PROTOCOL_HISTORY raises MIN_DAEMON_PROTOCOL past it,
 * test/unit/machine-config.test.ts fails, and that change removes
 * socketOfRunningDaemon, this constant and the case together.
 */
export const LAST_PROTOCOL_WITHOUT_LOCK_HERDR = 6;

/**
 * Seed the file from the daemon a hand-over or a drain is about to stop, so
 * the next daemon watches what it watched. Leaves a file that names a session,
 * or holds a line it cannot read, as it was.
 */
export function seedFromRunningDaemon(running: { pid: number; herdr?: string } | undefined, options: { home?: string; log?: (message: string) => void } = {}): void {
  if (!running || readMachineConfig().herdrKey) return;
  const pid = running.pid;
  // A daemon of this release says what it watched, and the empty string is a daemon with none, which seeds nothing.
  // Only a daemon from before the machine file lacks the field. Reading its environment is a one-time read of our
  // own daemon's setting at a hand-over, and it goes when hand-overs from such a daemon do:
  // see LAST_PROTOCOL_WITHOUT_LOCK_HERDR, whose gate in test/unit/machine-config.test.ts fails on that bump.
  const socket = running.herdr !== undefined ? running.herdr : socketOfRunningDaemon(pid);
  if (!socket) return;
  try {
    if (seedMachineHerdr(socket, 'running-daemon', options.home ? { home: options.home } : {})) options.log?.(`${machineConfigPath()} now names herdr session ${sessionOf(socket)}, the one the daemon with pid ${pid} watched`);
  } catch (error) {
    options.log?.(`could not record the herdr session the daemon with pid ${pid} watched: ${(error as Error).message}`);
  }
}

/** What doctor prints about the machine's herdr session, and the socket the rest of its checks read. */
export interface MachineHerdrReport {
  lines: string[];
  failures: number;
  socket: string;
}

/**
 * Doctor's lines: the session the file records and how it got there, each
 * line of the file it cannot read, a daemon that runs without a session, and
 * a session with no pane while another on this machine has some. The running
 * daemon's lock says what it watches: a socket, the empty string for none, or
 * nothing for a daemon from before the machine file.
 */
export async function machineHerdrReport(options: { daemonLive: boolean; daemonHerdr?: string; answers?: Answers; fallback: () => string; sessions?: ({ session: string; harness: string } & OwnPane)[] }): Promise<MachineHerdrReport> {
  const read = readMachineConfig();
  const sessions = await answeringSessions(options.answers);
  const lines: string[] = [];
  let failures = 0;
  for (const problem of read.problems) {
    lines.push(`fail  machine file: ${problem}`);
    failures += 1;
  }
  let socket: string;
  if (read.herdr) {
    socket = socketOfMachineHerdr(read.herdr);
    const how = read.herdr.seeded ? `seeded on ${read.herdr.seeded.at}, because ${describeSeed(read.herdr.seeded.from)}` : 'named by a person';
    lines.push(`ok    herdr session: ${'session' in read.herdr ? read.herdr.session : read.herdr.socket}, from ${read.file} (${how})`);
  } else if (options.daemonLive && options.daemonHerdr === '') {
    socket = options.fallback();
    lines.push(`fail  herdr session: ${unsetSentence(read.file, sessions, read.problems)}`);
    failures += 1;
  } else if (options.daemonLive && options.daemonHerdr) {
    socket = options.daemonHerdr;
    lines.push(`warn  herdr session: the daemon watches ${sessionOf(socket)}, which it read at its start, and ${read.file} no longer records it. Run \`${NAME_COMMAND}\` so the next daemon watches the same session`);
  } else {
    socket = options.fallback();
    lines.push(`info  herdr session: ${read.file} records none yet. The next daemon to start seeds it from the daemon it replaces, its starter's environment or the one session that answers, and otherwise starts without herdr. Sessions here: ${listSessions(sessions)}`);
  }
  // A session's children open in the herdr of that session's own pane, and the machine's session serves work no
  // local pane carries. Both are by design, so a difference is information, never a warning.
  for (const connected of options.sessions ?? []) {
    const own = ownPaneHerdr(connected);
    if (!own || path.resolve(own) === path.resolve(socket)) continue;
    lines.push(`info  herdr session: session ${connected.session} (${connected.harness}) runs in herdr ${sessionOf(own)} (${own}), so its children open there. The machine's session, ${sessionOf(socket)} (${socket}), serves a holder with no pane here: a far parent's child, a relay command, a resume with no flags and doctor`);
  }
  const watched = sessions.find((entry) => path.resolve(entry.socket) === path.resolve(socket));
  const fuller = sessions.filter((entry) => entry !== watched && (entry.panes ?? 0) > 0);
  if (watched && watched.panes === 0 && fuller.length) {
    lines.push(`warn  herdr session ${watched.session} holds no pane, while ${listSessions(fuller)} on this machine ${fuller.length === 1 ? 'does' : 'do'}. A reader of the empty session sees no agent here. If this machine's agents run in another session, run \`${NAME_COMMAND}\``);
  }
  return { lines, failures, socket };
}
