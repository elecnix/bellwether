// The machine's own configuration, `machine.json` beside the channel config in
// `~/.config/bellwether` (issue #504). It says what a daemon needs to know
// about its machine, so a daemon a service unit starts and one a session
// starts behave the same. The herdr session it watches is the first part.
//
// This module only reads the file, and imports nothing of Bellwether's beyond
// its own path rule, so herdr-client.ts can read it without an import cycle.
// `machine-config.ts` is the one writer, and decides what the daemon does with
// what it reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** How a session got into the file: a person's command, or a daemon that seeded it once. */
/** The programs besides herdr that the machine file can name in `binaries` (issue #551). */
export const MACHINE_TOOLS = ['gh', 'git', 'ssh'] as const;
export type MachineTool = (typeof MACHINE_TOOLS)[number];

export type SeededFrom = 'running-daemon' | 'starter' | 'only-answering';

/** The herdr server the machine's daemon watches: a named session, or a socket path. */
export type MachineHerdr = ({ session: string } | { socket: string }) & { seeded?: { from: SeededFrom; at: string } };

export interface MachineFile {
  /** The file this machine reads. */
  file: string;
  /** Whether the file exists, read or not. */
  present: boolean;
  /** Whether the document holds a `herdr` key, read or not. A seed never writes over one. */
  herdrKey: boolean;
  /** The herdr server the file names, when it names one in a form Bellwether reads. */
  herdr?: MachineHerdr;
  /** Each part of the file Bellwether could not use, with the file's path. */
  problems: string[];
}

export const MACHINE_FILE = 'machine.json';

/**
 * The file on the machine this runs on: beside the channel config, so the
 * directory BELLWETHER_CONFIG names holds it too.
 */
export function machineConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['BELLWETHER_CONFIG'];
  if (override) return path.join(path.dirname(override), MACHINE_FILE);
  const config = env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config');
  return path.join(config, 'bellwether', MACHINE_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SEEDED: readonly SeededFrom[] = ['running-daemon', 'starter', 'only-answering'];

function herdrPart(value: unknown, file: string, problems: string[]): MachineHerdr | undefined {
  const session = isRecord(value) && typeof value['session'] === 'string' ? value['session'].trim() : undefined;
  const socket = isRecord(value) && typeof value['socket'] === 'string' ? value['socket'].trim() : undefined;
  const seededValue = isRecord(value) && isRecord(value['seeded']) ? value['seeded'] : undefined;
  const seeded = seededValue && SEEDED.includes(seededValue['from'] as SeededFrom) && typeof seededValue['at'] === 'string' ? { seeded: { from: seededValue['from'] as SeededFrom, at: seededValue['at'] } } : {};
  if (session && socket) problems.push(`${file}: "herdr" names both a session and a socket; keep one`);
  else if (session) return { session, ...seeded };
  else if (socket) return { socket, ...seeded };
  else problems.push(`${file}: "herdr" needs {"session": "NAME"} or {"socket": "PATH"}`);
  return undefined;
}

/** The parsed document, or why it could not be read. A missing file is an empty document. */
export function readMachineDocument(file: string): { present: boolean; doc?: Record<string, unknown>; problem?: string } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { present: false, doc: {} };
    return { present: true, problem: `${file}: ${(error as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { present: true, problem: `${file}: not JSON (${(error as Error).message})` };
  }
  if (!isRecord(parsed)) return { present: true, problem: `${file}: the document is not an object` };
  return { present: true, doc: parsed };
}

/** Read the machine file. A missing file is not a problem, and a broken one never throws. */
export function readMachineConfig(env: NodeJS.ProcessEnv = process.env): MachineFile {
  const file = machineConfigPath(env);
  const read = readMachineDocument(file);
  if (!read.doc) return { file, present: read.present, herdrKey: true, problems: [read.problem ?? `${file}: unreadable`] };
  const problems: string[] = [];
  const herdrKey = 'herdr' in read.doc;
  const herdr = herdrKey ? herdrPart(read.doc['herdr'], file, problems) : undefined;
  return { file, present: read.present, herdrKey, ...(herdr ? { herdr } : {}), problems };
}
