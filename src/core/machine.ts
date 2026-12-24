// Reaching a herdr server on another machine. herdr's own `--machine` prefix
// runs `herdr --session <s> remote-api-bridge` over SSH on the saved profile's
// target, and speaks the socket protocol over that process's stdio. Bellwether
// does the same, so a subscription to a remote pane works like a local one.
import { cutStart } from './cut-text.ts';
import { toolPath } from './tool-path.ts';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { herdrBinary } from './herdr-bin.ts';
import { HerdrClient, type HerdrConnection, type HerdrDialer } from './herdr-client.ts';
import { readMachineConfig } from './machine-file.ts';
import { runRemoteBellwether, shellQuote } from './ssh.ts';

/** The host a child runs on when no machine was named: this machine's herdr. */
export const LOCAL_HOST = 'local';

/** One saved SSH machine, as `herdr machine list --json` prints it. */
export interface MachineProfile {
  id: string;
  label: string;
  target: string;
  session: string;
  /** Whether herdr's saved profile names its session, rather than leaving herdr's default. */
  sessionNamed?: boolean;
  enabled: boolean;
}

/** The capability string a bridge-capable herdr prints for `remote-api-bridge --check`. */
const BRIDGE_CAPABILITY = 'herdr-api-bridge-v1';

/**
 * The remote side: find a herdr that can bridge, the way herdr's own forwarding
 * does, because a non-interactive SSH shell often has no herdr on its PATH.
 */
const BRIDGE_SCRIPT = [
  'for c in "$(command -v herdr 2>/dev/null)" "$HOME/.local/bin/herdr" /home/linuxbrew/.linuxbrew/bin/herdr /opt/homebrew/bin/herdr /usr/local/bin/herdr; do',
  '  [ -n "$c" ] && [ -x "$c" ] || continue',
  `  if [ "$("$c" --session "$1" remote-api-bridge --check </dev/null 2>/dev/null)" = ${BRIDGE_CAPABILITY} ]; then exec "$c" --session "$1" remote-api-bridge; fi`,
  'done',
  "echo 'no herdr on this machine can bridge the API; update herdr there' >&2",
  'exit 78',
].join('\n');

/** The command line SSH runs on the remote machine. */
export function bridgeCommand(session: string): string {
  return `sh -c ${shellQuote(BRIDGE_SCRIPT)} bellwether-bridge ${shellQuote(session)}`;
}

/** Dial a machine's herdr through an SSH process whose stdio is the connection. */
export function bridgeDialer(profile: Pick<MachineProfile, 'target' | 'session' | 'label'>, ssh = toolPath('ssh')): HerdrDialer {
  return (onReady) => {
    const child = spawn(ssh, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-T', profile.target, bridgeCommand(profile.session)], { stdio: ['pipe', 'pipe', 'pipe'] });
    const events = new EventEmitter();
    let stderr = '';
    let failed = false;
    const fail = (error: Error): void => {
      if (failed) return;
      failed = true;
      events.emit('error', error);
    };
    child.on('spawn', onReady);
    child.on('error', fail);
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => events.emit('data', chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = cutStart(`${stderr}${chunk.toString('utf8')}`, 2000);
    });
    // Wait for the process to close rather than for stdout to end, so a failed
    // bridge reports its stderr instead of a bare closed connection.
    child.on('close', (code, signal) => {
      if (code === 0 || signal === 'SIGTERM') events.emit('end');
      else fail(new Error(`the herdr bridge to machine ${profile.label} exited with ${code ?? signal}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
    });
    const connection: HerdrConnection = {
      write: (line) => child.stdin.write(line),
      on: (event: string, listener: (...args: any[]) => void) => events.on(event, listener),
      destroy: () => {
        if (child.exitCode === null) child.kill('SIGTERM');
      },
      unref: () => {
        child.unref();
        for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as { unref?: () => void }).unref?.();
      },
    };
    return connection;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse `herdr machine list --json`. */
export function parseMachineList(text: string): MachineProfile[] {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw new Error('herdr machine list did not print a list');
  return value.filter(isRecord).flatMap((entry) => {
    const { id, label, target, session, enabled } = entry;
    if (typeof id !== 'string' || typeof label !== 'string' || typeof target !== 'string') return [];
    const named = typeof session === 'string' && session !== '';
    return [{ id, label, target, session: named ? session : 'default', sessionNamed: named, enabled: enabled !== false }];
  });
}

/** How pickMachine words a selector that no saved herdr machine answers to, which unsavedMachine reads back. */
const UNSAVED_MACHINE = 'herdr has no saved machine';

/**
 * The machine a refusal from pickMachine names when this machine's herdr has
 * no saved profile for it, or undefined for any other text. A relay link to
 * such a machine retries until a record stops naming it, so doctor reads its
 * error with this (issue #850).
 */
export function unsavedMachine(text: string): string | undefined {
  const at = text.indexOf(`${UNSAVED_MACHINE} `);
  if (at < 0) return undefined;
  const rest = text.slice(at + UNSAVED_MACHINE.length + 1);
  const end = rest.indexOf('. Saved machines: ');
  return end > 0 ? rest.slice(0, end) : undefined;
}

/** Pick a profile the way herdr does: by id, or by a unique, case-sensitive label. */
export function pickMachine(profiles: MachineProfile[], selector: string): MachineProfile {
  const byId = profiles.find((profile) => profile.id === selector);
  const byLabel = profiles.filter((profile) => profile.label === selector);
  const profile = byId ?? (byLabel.length === 1 ? byLabel[0] : undefined);
  if (!profile) {
    const known = profiles.map((entry) => entry.label).join(', ') || 'none';
    throw new Error(byLabel.length > 1 ? `more than one saved herdr machine is labelled ${selector}; name it by id` : `${UNSAVED_MACHINE} ${selector}. Saved machines: ${known}.`);
  }
  if (!profile.enabled) throw new Error(`the herdr machine ${selector} is disabled`);
  return profile;
}

export type MachineResolver = (selector: string) => Promise<MachineProfile>;

/** Every saved herdr machine, as `herdr machine list --json` prints them. */
export type MachineLister = () => Promise<MachineProfile[]>;

/**
 * This machine's Bellwether names no herdr, so it has no saved machines
 * (issue #775). herdr keeps them in its client state under the user's home,
 * and only the machine file says that this user's herdr is the daemon's: a
 * daemon under a scratch home, with no machine file, would otherwise read the
 * operator's own list.
 */
export class NoMachineHerdr extends Error {
  readonly file: string;
  constructor(file: string) {
    super(`Bellwether on this machine names no herdr in ${file}, so it has no saved herdr machines to reach another machine through. Run \`bellwether machine herdr --session NAME\` to name this machine's herdr.`);
    this.name = 'NoMachineHerdr';
    this.file = file;
  }
}

/**
 * Run `herdr machine list --json` with the herdr that locateHerdr finds, rather than whichever `herdr` this process's PATH holds (issue #186).
 * It asks herdr only when the machine file names this machine's herdr, and then with this process's own environment (issue #775).
 */
export const listMachines: MachineLister = async () => {
  const machine = readMachineConfig();
  if (!machine.herdr) throw new NoMachineHerdr(machine.file);
  const herdr = await herdrBinary();
  return new Promise((resolve, reject) => {
    execFile(herdr, ['machine', 'list', '--json'], { timeout: 10_000 }, (error, stdout) => {
      if (error) return reject(new Error(`herdr machine list failed: ${error.message}`));
      try {
        const profiles = parseMachineList(stdout);
        // Every listing names each machine by both of its spellings, so the table that compares them stays current (issue #396).
        machineNames.learnAll(profiles);
        resolve(profiles);
      } catch (fault) {
        reject(fault as Error);
      }
    });
  });
};

/**
 * One machine's spellings, and what each names (issue #396). herdr gives a
 * saved machine an id and a label, and a record may carry either: a spawn
 * names the machine the caller asked for, and a hand-over or a doctor line may
 * name the other. A guard that compared those as strings read one machine as
 * two, and dropped a report from a running agent.
 *
 * A table learns each profile herdr answers with, and then answers one id for
 * every spelling: the id, the newest label, and every label the machine has
 * carried since this process started, because a record written before a
 * rename still names it by the old one. A label two saved machines share is
 * left out, since herdr itself refuses to pick by it (see `pickMachine`).
 */
export class MachineNames {
  /** Every spelling this process has learnt, and the machine id it names. */
  private readonly spellings = new Map<string, string>();
  /** The newest label of each machine, by id. */
  private readonly labels = new Map<string, string>();
  /** Labels that named more than one machine, which name none of them. */
  private readonly shared = new Set<string>();

  /** Learn one saved machine: its id, and the label it answers to now. */
  learn(profile: Pick<MachineProfile, 'id' | 'label'>): void {
    const { id, label } = profile;
    this.labels.set(id, label);
    this.spellings.set(id, id);
    if (this.shared.has(label)) return;
    const held = this.spellings.get(label);
    if (held && held !== id) {
      // Two saved machines answer to one label, so it names neither of them.
      this.spellings.delete(label);
      this.shared.add(label);
      return;
    }
    this.spellings.set(label, id);
  }

  learnAll(profiles: readonly MachineProfile[]): void {
    for (const profile of profiles) this.learn(profile);
  }

  /** The one id a spelling names, or the spelling itself when nothing has named it yet. */
  identity(spelling: string): string {
    return this.spellings.get(spelling) ?? spelling;
  }

  /** Whether anything has named this spelling a machine. */
  knows(spelling: string): boolean {
    return this.spellings.has(spelling);
  }

  /** The newest label of the machine a spelling names, when one is known. */
  label(spelling: string): string | undefined {
    return this.labels.get(this.identity(spelling));
  }

  /** Whether two spellings name one machine: equal strings, or two names of one saved machine. */
  same(a: string, b: string): boolean {
    return a === b || this.identity(a) === this.identity(b);
  }

  /** A machine by the name a person reads, with the id that proves which machine it is. */
  describe(spelling: string): string {
    const id = this.spellings.get(spelling);
    if (!id) return `${spelling} (not a saved herdr machine)`;
    return `${this.labels.get(id) ?? spelling} (herdr id ${id})`;
  }

  /** One spelling as a sentence names it, with the id that proves which machine it is. */
  private named(spelling: string): string {
    if (spelling === LOCAL_HOST) return 'this machine';
    if (!this.spellings.has(spelling)) return `machine ${spelling}`;
    return `machine ${this.describe(spelling)}`;
  }

  /** Two machines a record must not confuse, each named so a reader can tell them apart. */
  contrast(a: string, b: string): string {
    return `${this.named(a)}, not ${this.named(b)}`;
  }
}

/** The machines herdr has named to this process, shared by every part that compares one to a record. */
export const machineNames = new MachineNames();

/** Ask the local herdr for its saved machines, and pick one. */
export const resolveMachine: MachineResolver = async (selector) => pickMachine(await listMachines(), selector);

/** The hosts a child can run on from here: this machine, and every enabled saved machine by label. */
export async function knownHosts(list: MachineLister = listMachines): Promise<string[]> {
  // A lister that is not herdr's own still names both spellings of each machine it lists.
  const profiles = await list();
  machineNames.learnAll(profiles);
  return [LOCAL_HOST, ...profiles.filter((profile) => profile.enabled).map((profile) => profile.label)];
}

/**
 * The herdr session a far machine's client bridges to, and why (issue #504).
 * The far machine's own machine file wins. The saved profile's session counts
 * only when that file records none or that machine's Bellwether predates
 * `machine herdr --print`, and herdr's default only when neither names one.
 * `overrode` is the session the profile named and the far file overruled, so
 * the parent tells a person rather than overruling them without a word.
 */
export interface FarSession {
  session: string;
  from: 'far-file' | 'profile' | 'default' | 'record';
  overrode?: string;
}

/** Ask a far machine which herdr session its machine file records. */
export type FarSessionProbe = (profile: Pick<MachineProfile, 'target' | 'session' | 'sessionNamed' | 'label'>) => Promise<FarSession>;

/**
 * The probe over SSH, through the far machine's own `bellwether machine herdr
 * --print`. A caller with a bound of its own, such as doctor, passes it, and a
 * probe that runs out falls back to the profile as one that failed does.
 */
export function sshFarSessionProbe(ssh?: string, bound: { timeoutMs?: number; signal?: AbortSignal } = {}): FarSessionProbe {
  return async (profile) => {
    const answer = await runRemoteBellwether(profile.target, ['machine', 'herdr', '--print'], { ...(ssh ? { ssh } : {}), timeoutMs: bound.timeoutMs ?? 15_000, ...(bound.signal ? { signal: bound.signal } : {}) });
    let recorded: string | undefined;
    if (answer.code === 0) {
      try {
        const parsed = JSON.parse(answer.stdout.trim().split('\n').pop() ?? '{}') as { session?: unknown };
        if (typeof parsed.session === 'string' && parsed.session) recorded = parsed.session;
      } catch {
        recorded = undefined;
      }
    }
    return farSession(profile, recorded);
  };
}

/** Decide the session from what the far file records and what the profile names. */
export function farSession(profile: Pick<MachineProfile, 'session' | 'sessionNamed'>, recorded: string | undefined): FarSession {
  if (recorded) return { session: recorded, from: 'far-file', ...(profile.sessionNamed && profile.session !== recorded ? { overrode: profile.session } : {}) };
  return profile.sessionNamed ? { session: profile.session, from: 'profile' } : { session: 'default', from: 'default' };
}

/** The sentence a spawn's reply and doctor give when the far file overruled the session a profile named. */
export function overruledLine(host: string, far: FarSession): string | undefined {
  if (!far.overrode) return undefined;
  return `Machine ${host}'s saved herdr profile names session ${far.overrode}, and that machine's ~/.config/bellwether/machine.json records session ${far.session}, which wins, so the child runs in ${far.session}. To use ${far.overrode} there, run \`bellwether machine herdr --session ${far.overrode}\` on ${host}.`;
}

const farSessions = new WeakMap<HerdrClient, FarSession>();

/** The session a far machine's client bridges to, or undefined for this machine's client. */
export function farSessionOf(client: HerdrClient): FarSession | undefined {
  return farSessions.get(client);
}

/**
 * Hand out one herdr client per host, the local one for LOCAL_HOST. A second
 * argument pins the far session a child's record keeps, so every later read of
 * its pane dials the session it started in and never asks the far machine again.
 */
export type ClientFor = ((host: string, session?: string) => Promise<HerdrClient>) & {
  /** The connections every client this function made holds open now, for doctor (issue #407). */
  openConnections?(): number;
};

export function machineClients(local: HerdrClient, resolve: MachineResolver = resolveMachine, options: { ssh?: string; probe?: FarSessionProbe } = {}): ClientFor {
  const clients = new Map<string, Promise<HerdrClient>>();
  const made = new Set<HerdrClient>();
  const probe = options.probe ?? sshFarSessionProbe(options.ssh);
  const profiles = new Map<string, Promise<MachineProfile>>();
  const profileOf = (host: string): Promise<MachineProfile> => {
    let profile = profiles.get(host);
    if (!profile) {
      profile = resolve(host);
      // A failed lookup is not cached, so a machine saved later still works.
      profile.catch(() => profiles.delete(host));
      profiles.set(host, profile);
    }
    return profile;
  };
  const opened = (host: string, far: FarSession): Promise<HerdrClient> => {
    const key = `${host}\0${far.session}`;
    let client = clients.get(key);
    if (!client) {
      client = profileOf(host).then((profile) => {
        const fresh = new HerdrClient({ dial: bridgeDialer({ ...profile, session: far.session }, options.ssh), label: `machine:${profile.label}` });
        made.add(fresh);
        return fresh;
      });
      client.catch(() => clients.delete(key));
      clients.set(key, client);
    }
    return client.then((ready) => {
      // A pinned call names the record, which says nothing new about what the far file records.
      if (far.from !== 'record' || !farSessions.has(ready)) farSessions.set(ready, far);
      return ready;
    });
  };
  // A call that pins no session asks the far machine each time, so the one command there takes effect at the
  // next spawn. A pinned call dials the session the child's record keeps, and asks nothing.
  const forHost = async (host: string, pinned?: string): Promise<HerdrClient> => {
    if (host === LOCAL_HOST) return local;
    if (pinned !== undefined) return opened(host, { session: pinned, from: 'record' });
    return opened(host, await probe(await profileOf(host)));
  };
  forHost.openConnections = () => [...made].reduce((sum, client) => sum + client.openConnections(), 0);
  return forHost;
}

/** The host a child record names, with an older record read as local. */
export function hostOf(child: { host?: string }): string {
  return child.host ?? LOCAL_HOST;
}
