// The machine's channel configuration (issue #572): one list per harness kind
// in a JSON document, `~/.config/bellwether/config.json` or the file
// BELLWETHER_CONFIG names. It sits beside `routes.json` for the reason
// `src/core/routes.ts` gives: the Bellwether home keeps state the daemon writes
// and prunes, and a setting a person writes once per machine belongs where a
// wiped home leaves it alone.
//
// A launch never fails because of this file. A misfiled entry, a refused form,
// an unknown key or a document that will not parse is skipped, named in the
// launch reply, and printed by doctor with its place in the file. The file is
// what a person edits, so a command changes one section and writes every other
// key back as it was, through a temporary file and a rename, under a lock that
// two commands and the daemon's migration share.
//
// 0.1.25 kept the list in `~/.bellwether/channels.txt`, one entry per line,
// filtered at each launch by its form. The daemon moves that file into this
// document at its first read: each entry goes under every harness that loaded
// it before, so no launch line changes on the day, and every line that loaded
// nothing waits under `unattributed` for a person to file or delete. The move
// writes and reads back the document before it deletes the text file, so a
// crash leaves both and the next pass adds nothing twice.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAlive } from '../daemon/lock.ts';
import { ChannelRefused, channelEntryForms, channelEntryProblem, harnessKindsFor, namesOwn, type ConfigProblem, type LaunchConfig } from './channels.ts';
import { harnesses, requireHarness, type HarnessEntry } from './harnesses/index.ts';
import { bellwetherHome } from './paths.ts';

/** The document this release reads on the machine it runs on. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['BELLWETHER_CONFIG'];
  if (override) return override;
  const config = env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config');
  return path.join(config, 'bellwether', 'config.json');
}

/** The 0.1.25 text list, under the Bellwether home, which the daemon moves into the document and deletes. */
export function legacyChannelsPath(home: string = bellwetherHome()): string {
  return path.join(home, 'channels.txt');
}

/** One line of the 0.1.25 text file, and the harnesses whose launches loaded it. */
export interface LegacyLine {
  /** The line as the person wrote it. */
  text: string;
  /** Every harness kind that loaded it, in registry order. Empty when no launch loaded it. */
  kinds: string[];
  /** Why no launch loaded it, for the line doctor asks a person to file or delete. */
  problem?: string;
}

/** The 0.1.25 file still waiting under the home, and what the move will do with each line. */
export interface PendingLegacy {
  file: string;
  lines: LegacyLine[];
}

/** What the document holds, and every line of it no launch can use. */
export interface ChannelConfig {
  file: string;
  /** Whether the file exists at all, so a reader knows an empty document from no document. */
  missing: boolean;
  /** What the file holds, for a command that changes one section and keeps the rest. Undefined when it does not parse. */
  doc?: Record<string, unknown>;
  /** Each harness kind's entries, in file order and once each, as its launch loads them. */
  loads: Record<string, string[]>;
  /** Each harness section as the file writes it, for `bellwether channels list`. */
  sections: { kind: string; entries: string[] }[];
  /** Lines that loaded nothing in 0.1.25, or that a person filed here by hand. */
  unattributed: string[];
  /** Every line no launch can use, each with its place in the file. */
  problems: ConfigProblem[];
  /** The 0.1.25 text file this machine has not moved yet. */
  pending?: PendingLegacy;
}

/** A parsed document, or the sentence that says why it does not parse. */
interface Failure {
  place: string;
  text: string;
}

const ENTRY = /^[A-Za-z][A-Za-z0-9_-]*:\S*$/;

/** The JSON type of a value, in the words a refusal uses. */
function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/** Whether a value is an object a command can change a key of, rather than a list or a scalar. */
function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The line and column a JSON parser stopped at, in the words a person reads. */
function parsePosition(message: string): string | undefined {
  const found = /line (\d+) column (\d+)/.exec(message);
  return found ? `line ${found[1]}, column ${found[2]}` : undefined;
}

/** Every harness kind Bellwether knows, for a refusal that teaches the list. */
function knownKinds(): string {
  return harnesses().map((entry) => entry.kind).join(', ');
}

/**
 * Why no launch loads this line of the 0.1.25 file, or undefined when one
 * does. 0.1.25 loaded an entry into every harness whose form accepted it and
 * whose check passed, which is what the move files.
 */
function legacyAttribution(text: string): LegacyLine {
  if (!ENTRY.test(text)) return { text, kinds: [], problem: 'it names no entry, which reads as extension:<source>, server:<name> or plugin:<name>@<marketplace>' };
  const kinds: string[] = [];
  let problem: string | undefined;
  for (const kind of harnessKindsFor(text)) {
    if (namesOwn(kind, text)) {
      problem ??= ownLineRefusal(kind, text);
      continue;
    }
    const refused = channelEntryProblem(kind, text);
    if (refused) {
      problem ??= refused;
      continue;
    }
    kinds.push(kind);
  }
  if (!kinds.length) problem ??= `${text} is not a channel entry any harness Bellwether starts loads. ${channelEntryForms()}`;
  return { text, kinds, ...(kinds.length ? {} : { problem: problem ?? 'no launch loads it' }) };
}

/** The lines of a 0.1.25 text file, each with the harnesses that loaded it. */
export function planLegacy(text: string): LegacyLine[] {
  const lines: LegacyLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    lines.push(legacyAttribution(line));
  }
  return lines;
}

/** The pending 0.1.25 file under a name, when it is there. */
function pendingLegacy(home: string): PendingLegacy | undefined {
  const file = legacyChannelsPath(home);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  return { file, lines: planLegacy(text) };
}

/**
 * Read the document, and every line of it a launch cannot use. This is the
 * only reader: doctor, `channels list` and every launch go through it.
 */
export function readChannelConfig(options: { home?: string; env?: NodeJS.ProcessEnv } = {}): ChannelConfig {
  const home = options.home ?? bellwetherHome();
  const file = configPath(options.env);
  const pending = pendingLegacy(home);
  const problems: ConfigProblem[] = [];
  const empty: ChannelConfig = { file, missing: true, loads: {}, sections: [], unattributed: [], problems, ...(pending ? { pending } : {}) };
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const where = parsePosition((error as Error).message);
    problems.push({ place: 'channels', text: `${file} does not parse${where ? ` (${where})` : ''}. Every session loads only the channels its own launch line names until it does.` });
    return { ...empty, missing: false };
  }
  if (!plainObject(parsed)) {
    problems.push({ place: 'channels', text: `${file} holds ${typeName(parsed)}, and the file is an object with a harnesses key.` });
    return { ...empty, missing: false };
  }
  const doc = parsed;
  const loads: Record<string, string[]> = {};
  const sections: { kind: string; entries: string[] }[] = [];
  const unattributed: string[] = [];
  for (const key of Object.keys(doc)) {
    if (key !== 'harnesses' && key !== 'unattributed') problems.push({ place: key, text: `this release reads no ${key} key at the top of ${file}; it reads harnesses and unattributed.` });
  }
  const harnessKeys = doc['harnesses'];
  if (harnessKeys !== undefined) {
    if (!plainObject(harnessKeys)) problems.push({ place: 'harnesses', text: `holds ${typeName(harnessKeys)}, and it is an object keyed by harness kind.` });
    else {
      for (const key of Object.keys(harnessKeys)) {
        readHarnessSection(key, harnessKeys[key], { loads, sections, problems });
      }
    }
  }
  const lines = doc['unattributed'];
  if (lines !== undefined) {
    if (!Array.isArray(lines)) problems.push({ place: 'unattributed', text: `holds ${typeName(lines)}, and it is a list of the lines that loaded nothing in 0.1.25.` });
    else {
      lines.forEach((line, index) => {
        if (typeof line !== 'string') {
          problems.push({ place: `unattributed[${index}]`, text: `holds ${typeName(line)}, and each line is a string.` });
          return;
        }
        unattributed.push(line);
        problems.push({ place: 'unattributed', kind: 'unattributed', text: unattributedText(line) });
      });
    }
  }
  return { file, missing: false, doc, loads, sections, unattributed, problems, ...(pending ? { pending } : {}) };
}

/** What one harness section of the document holds, and every line of it no launch can use. */
function readHarnessSection(key: string, section: unknown, into: { loads: Record<string, string[]>; sections: { kind: string; entries: string[] }[]; problems: ConfigProblem[] }): void {
  const known = requireHarnessIfKnown(key);
  if (!known) {
    const name = harnesses().find((entry) => entry.harness === key);
    into.problems.push({ place: `harnesses.${key}`, text: name ? `Bellwether keys a harness by its kind, so write ${name.kind}.` : `Bellwether knows no ${key} harness. The kinds it knows are ${knownKinds()}.` });
    return;
  }
  const kind = known.kind;
  if (!plainObject(section)) {
    into.problems.push({ place: `harnesses.${kind}`, text: `holds ${typeName(section)}, and a harness section is an object, such as {"channels": ["server:example-inbox"]}.` });
    return;
  }
  for (const key2 of Object.keys(section)) {
    if (key2 !== 'channels') into.problems.push({ place: `harnesses.${kind}.${key2}`, text: `this release reads no ${key2} key in a harness section, only channels.` });
  }
  const listed = section['channels'];
  // `entries` is the section as the file writes it, for `channels list`, and
  // `loads` is what a launch takes from it, for the launch and for doctor.
  const entries: string[] = [];
  const loads: string[] = [];
  into.loads[kind] = loads;
  into.sections.push({ kind, entries });
  if (listed === undefined) return;
  if (!Array.isArray(listed)) {
    into.problems.push({ place: `harnesses.${kind}.channels`, text: `holds ${typeName(listed)}, and it is a list such as ["server:example-inbox"].` });
    return;
  }
  const form = known.channels;
  listed.forEach((value, index) => {
    if (typeof value !== 'string') {
      into.problems.push({ place: `harnesses.${kind}.channels[${index}]`, text: `holds ${typeName(value)}, and each entry is a string such as "server:example-inbox".` });
      return;
    }
    const entry = value.trim();
    if (!entries.includes(entry)) entries.push(entry);
    if (!form) return;
    const problem = sectionEntryProblem(kind, entry);
    if (problem) {
      into.problems.push({ place: `harnesses.${kind}.channels`, kind, text: problem });
      return;
    }
    if (!loads.includes(entry)) loads.push(entry);
  });
  if (!form && listed.length) {
    const count = listed.length;
    into.problems.push({ place: `harnesses.${kind}.channels`, kind, text: `${known.label} takes no channel on its launch line, so no launch loads ${count === 1 ? 'the entry' : `these ${count} entries`}. Remove the section.` });
  }
}

/** The harness entry a section key names, or undefined for a key that is no kind. */
function requireHarnessIfKnown(kind: string): HarnessEntry | undefined {
  return harnesses().find((entry) => entry.kind === kind);
}

/** What one of a harness's entries earns when that harness's launch cannot load it. */
function sectionEntryProblem(kind: string, entry: string): string | undefined {
  const harness = requireHarness(kind);
  const form = harness.channels;
  if (!form) return undefined;
  if (!form.accepts(entry)) {
    const kinds = harnessKindsFor(entry).filter((one) => one !== kind);
    const labels = kinds.map((one) => requireHarness(one).label).join(' and ');
    if (!kinds.length) return `${entry} is not a channel entry any harness Bellwether starts loads. ${channelEntryForms()} Remove it.`;
    const reads = kinds.length === 1 ? `reads as a ${labels} entry` : `reads as an entry for ${labels}`;
    return `${entry} ${reads}, and ${harness.label} takes ${form.syntax}. Run \`bellwether channels remove ${kind} ${entry}\` and \`bellwether channels add ${kinds[0]} ${entry}\`.`;
  }
  const refused = channelEntryProblem(kind, entry);
  if (refused) return `${refused} Run \`bellwether channels remove ${kind} ${entry}\`.`;
  return undefined;
}

/** The own-entry sentence for a line of the 0.1.25 file, which no harness can take. */
function ownLineRefusal(kind: string, entry: string): string {
  return `${entry} names Bellwether itself, and Bellwether puts its own adapter on every ${requireHarness(kind).label} launch.`;
}

/** What doctor says about one line under `unattributed`. */
function unattributedText(line: string): string {
  if (!ENTRY.test(line)) return `${line} loaded nothing in 0.1.25, and no launch loads it now. Delete the line.`;
  const kinds = harnessKindsFor(line).filter((kind) => !namesOwn(kind, line) && !channelEntryProblem(kind, line));
  if (kinds.length) return `${line} loaded nothing in 0.1.25, and no launch loads it now. File it with \`bellwether channels add ${kinds[0]} ${line}\`, which moves it out of this list.`;
  for (const kind of harnessKindsFor(line)) {
    const refused = channelEntryProblem(kind, line);
    if (refused) return `${refused} Delete the line.`;
  }
  return `${line} loaded nothing in 0.1.25, and no launch loads it now. Delete the line.`;
}

/**
 * What one launch reads: this harness's entries from the document, the lines
 * of a 0.1.25 file the move has not made yet, and every problem this harness
 * skips for its reply. A launch never throws because of this file.
 */
export function launchList(kind: string, options: { home?: string; migrate?: boolean } = {}): { list: string[]; config: LaunchConfig } {
  const home = options.home ?? bellwetherHome();
  // Only the daemon deletes the 0.1.25 file, so a launch moves it first, and a
  // move that cannot happen leaves the file to be read as it always was.
  if (options.migrate !== false) {
    try {
      migrateLegacyChannels({ home });
    } catch {
      // A launch never fails on this file; doctor says what is still waiting.
    }
  }
  const config = readChannelConfig({ home });
  const list = [...(config.loads[kind] ?? [])];
  for (const line of config.pending?.lines ?? []) {
    if (line.kinds.includes(kind) && !list.includes(line.text)) list.push(line.text);
  }
  const skipped = config.problems.filter((problem) => problem.kind === undefined || problem.kind === kind);
  return { list, config: { file: config.file, skipped } };
}

/** What doctor prints about the document: the file it read, what each launch loads, and every line it skips. */
export function describeChannelConfig(config: ChannelConfig = readChannelConfig()): string[] {
  const lines: string[] = [];
  if (config.pending) {
    lines.push(`info  channels: ${config.pending.file} is the 0.1.25 list, and ${config.file} is where the next launch moves it. Every session loads it until then, and the move files each entry under the harnesses that loaded it, then removes it.`);
    for (const line of config.pending.lines) lines.push(pendingLine(line));
    if (!config.missing && Object.values(config.loads).some((entries) => entries.length)) lines.push(`ok    channels: ${config.file} loads ${describeLoads(config)}`);
  } else if (config.missing) {
    lines.push(`info  channels: ${config.file} does not exist, so every session loads the channels its own launch line names; \`bellwether channels add <harness> <entry>\` writes it, with one entry per harness, such as ${EXAMPLE_FOR_CONFIG}`);
    return lines;
  } else if (Object.values(config.loads).some((entries) => entries.length)) {
    lines.push(`ok    channels: ${config.file} loads ${describeLoads(config)}`);
  } else {
    lines.push(`info  channels: ${config.file} names no channel, so every session loads the channels its own launch line names`);
  }
  for (const problem of config.problems) lines.push(`fail  ${problem.place}: ${problem.text}`);
  return lines;
}

/** The example doctor gives a person who has no document yet. */
const EXAMPLE_FOR_CONFIG = 'server:example-inbox, or extension:builtin:mcp';

/** Every entry the document loads, by harness, in one clause for doctor. */
function describeLoads(config: ChannelConfig): string {
  const parts = Object.entries(config.loads).filter(([, entries]) => entries.length).map(([kind, entries]) => `${entries.join(', ')} into every ${requireHarness(kind).label} session Bellwether starts or restarts`);
  const named = parts.length > 1 ? `${parts.slice(0, -1).join('; ')}; and ${parts.at(-1)}` : parts.join('');
  return named;
}

/** What doctor says about one line of the 0.1.25 file the move has not made yet. */
function pendingLine(line: LegacyLine): string {
  if (line.kinds.length) return `ok    ${line.text} moves under ${line.kinds.map((kind) => `harnesses.${kind}.channels`).join(' and ')}`;
  const asked = harnessKindsFor(line.text).filter((kind) => !namesOwn(kind, line.text) && !channelEntryProblem(kind, line.text));
  const advice = asked.length ? `File it with \`bellwether channels add ${asked[0]} ${line.text}\`.` : 'Delete the line.';
  return `fail  ${line.text} moves under unattributed, where no launch loads it. ${advice}`;
}

/** What `bellwether channels list` prints, and whether it marked a line a launch cannot load. */
export function listChannelConfig(harness?: string, config: ChannelConfig = readChannelConfig()): { lines: string[]; marked: boolean } {
  const lines: string[] = [];
  let marked = false;
  if (config.missing && !config.pending) {
    lines.push(`${config.file} does not exist, so every session loads the channels its own launch line names. \`bellwether channels add <harness> <entry>\` writes it.`);
    return { lines, marked };
  }
  lines.push(config.file);
  if (config.pending) lines.push(`  (the 0.1.25 list in ${config.pending.file} moves here at the next launch: ${config.pending.lines.length} ${config.pending.lines.length === 1 ? 'line' : 'lines'})`);
  const wanted = harness === undefined ? config.sections : config.sections.filter((section) => section.kind === harness);
  if (harness !== undefined && !wanted.length) lines.push(`  ${harness} names no section in ${config.file}`);
  for (const section of wanted) {
    lines.push(`  ${section.kind}`);
    if (!section.entries.length) lines.push('    (no entry)');
    for (const entry of section.entries) {
      const problem = config.problems.find((one) => one.kind === section.kind && one.text.startsWith(`${entry} `));
      if (problem) marked = true;
      lines.push(`    ${entry}${problem ? `  (${problem.text})` : ''}`);
    }
  }
  if (harness === undefined && config.unattributed.length) {
    lines.push('  unattributed');
    for (const line of config.unattributed) {
      marked = true;
      lines.push(`    ${line}  (${unattributedText(line)})`);
    }
  }
  return { lines, marked };
}

/**
 * The refusal the 0.1.25 one-argument form earns, naming the harness when the
 * entry's form belongs to exactly one. `add` and `remove` both take the harness
 * first, so no command's meaning depends on which harness kinds an install
 * declares a form for.
 */
export function oneArgumentRefusal(verb: 'add' | 'remove', entry: string): string {
  const kinds = harnessKindsFor(entry);
  const head = `bellwether channels ${verb} takes the harness before the entry`;
  if (kinds.length === 1) return `${head}. ${entry} is a ${requireHarness(kinds[0] as string).label} entry: run \`bellwether channels ${verb} ${kinds[0]} ${entry}\`.`;
  return `${head}: run \`bellwether channels ${verb} <harness> <entry>\`, where <harness> is one of ${knownKinds()}.`;
}

/** The harness a command names, or the refusal that names the kind to write instead. */
function requireCommandHarness(kind: string): HarnessEntry {
  const known = requireHarnessIfKnown(kind);
  if (known) return known;
  const byName = harnesses().find((entry) => entry.harness === kind);
  if (byName) throw new ChannelRefused(`Bellwether keys a harness by its kind, so write ${byName.kind}, not ${kind}.`);
  throw new ChannelRefused(`Bellwether knows no ${kind} harness. The kinds it knows are ${knownKinds()}.`);
}

/** Why this harness cannot take the entry a command names, with the command that would work. */
function commandEntryProblem(kind: string, entry: string): string | undefined {
  const harness = requireHarness(kind);
  const form = harness.channels;
  if (!form) return `${harness.label} takes no channel on its launch line, so Bellwether cannot add one for a ${harness.kind} target. ${channelEntryForms()}`;
  if (form.accepts(entry)) {
    const refused = channelEntryProblem(kind, entry);
    if (!refused) return undefined;
    return namesOwn(kind, entry) ? `${refused} Name the channel you want to add instead.` : refused;
  }
  const kinds = harnessKindsFor(entry);
  if (kinds.length) {
    const labels = kinds.map((one) => requireHarness(one).label).join(' and ');
    const reads = kinds.length === 1 ? `reads as a ${labels} entry` : `reads as an entry for ${labels}`;
    return `${entry} ${reads}, and ${harness.label} takes ${form.syntax}. Run \`bellwether channels add ${kinds[0]} ${entry}\` instead.`;
  }
  return `${entry} is not a channel entry any harness Bellwether starts loads. ${channelEntryForms()}`;
}

/** Append one entry to a harness's list, refusing what that harness's launch could not load. */
export function addChannel(kind: string, raw: string, options: { home?: string } = {}): { file: string; entries: string[]; changed: boolean } {
  const entry = raw.trim();
  if (!entry) throw new ChannelRefused('channels add needs an entry, such as server:example-inbox or extension:builtin:mcp');
  const harness = requireCommandHarness(kind);
  const problem = commandEntryProblem(harness.kind, entry);
  if (problem) throw new ChannelRefused(problem);
  return withConfigLock(options.home ?? bellwetherHome(), () => {
    const config = writableConfig(options.home);
    const channels = sectionChannels(config.doc, harness.kind);
    let changed = false;
    if (!channels.includes(entry)) {
      channels.push(entry);
      changed = true;
    }
    // An entry a person filed under unattributed by hand moves out, since a launch never reads it there.
    const unattributed = config.doc['unattributed'];
    if (Array.isArray(unattributed) && unattributed.includes(entry)) {
      config.doc['unattributed'] = unattributed.filter((line) => line !== entry);
      changed = true;
    }
    if (changed) writeConfigDocument(config.file, config.doc);
    return { file: config.file, entries: channels, changed };
  });
}

/** Take one entry out of a harness's list, by the exact text the list holds. */
export function removeChannel(kind: string, raw: string, options: { home?: string } = {}): { file: string; entries: string[]; changed: boolean } {
  const entry = raw.trim();
  if (!entry) throw new ChannelRefused('channels remove needs the entry, exactly as `bellwether channels list` prints it');
  const harness = requireCommandHarness(kind);
  return withConfigLock(options.home ?? bellwetherHome(), () => {
    const config = writableConfig(options.home);
    const channels = sectionChannels(config.doc, harness.kind);
    if (!channels.includes(entry)) throw new ChannelRefused(`harnesses.${harness.kind}.channels in ${config.file} lists no ${entry}. Run \`bellwether channels list ${harness.kind}\` to read what it holds.`);
    const entries = channels.filter((held) => held !== entry);
    sectionOf(config.doc, harness.kind)['channels'] = entries;
    writeConfigDocument(config.file, config.doc);
    return { file: config.file, entries, changed: true };
  });
}

/** The document a command may change, or the refusal that says why it may not. */
function writableConfig(home: string | undefined): { file: string; doc: Record<string, unknown> } {
  const config = readChannelConfig(home === undefined ? {} : { home });
  if (config.missing) return { file: config.file, doc: {} };
  if (!config.doc) {
    const parse = config.problems.find((problem) => problem.place === 'channels');
    const why = parse ? parse.text.replace(/ Every session[\s\S]*$/, '').replace(/\.$/, '') : `${config.file} cannot be read`;
    throw new ChannelRefused(`${why}, so Bellwether does not write over it. Fix the file first.`);
  }
  return { file: config.file, doc: structuredClone(config.doc) };
}

/** The harness section of a document, ready to change, created when it is not there. */
function sectionOf(doc: Record<string, unknown>, kind: string): Record<string, unknown> {
  let before = doc['harnesses'];
  if (before === undefined) {
    before = {};
    doc['harnesses'] = before;
  }
  if (!plainObject(before)) throw new ChannelRefused(`harnesses in this file holds ${typeName(before)}, and it is an object keyed by harness kind. Fix that key first.`);
  const section = before[kind];
  if (section === undefined) {
    const created: Record<string, unknown> = {};
    before[kind] = created;
    return created;
  }
  if (!plainObject(section)) throw new ChannelRefused(`harnesses.${kind} holds ${typeName(section)}, and a harness section is an object such as {"channels": ["server:example-inbox"]}. Fix that key first.`);
  return section;
}

/** The channels list of one harness section, ready to change, created when it is not there. */
function sectionChannels(doc: Record<string, unknown>, kind: string): string[] {
  const section = sectionOf(doc, kind);
  const existing = section['channels'];
  if (existing === undefined) {
    const created: string[] = [];
    section['channels'] = created;
    return created;
  }
  if (!Array.isArray(existing)) throw new ChannelRefused(`harnesses.${kind}.channels holds ${typeName(existing)}, and it is a list such as ["server:example-inbox"]. Fix that key first.`);
  return existing as string[];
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

/**
 * Run one read and write of the document while holding the lock, so a
 * command's change and the daemon's move cannot both write the file from the
 * same old copy. A lock whose holder is gone, or that is older than any write,
 * is taken over.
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
      const alive = typeof holder?.pid === 'number' && isAlive(holder.pid);
      const age = typeof holder?.at === 'number' ? Date.now() - holder.at : Number.POSITIVE_INFINITY;
      if (!alive || age > LOCK_STALE_MS) {
        fs.rmSync(file, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new ChannelRefused(`${file} is held by process ${holder?.pid ?? 'unknown'}, which is writing the same file. Wait for it, or remove the lock once that process is gone.`);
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

/** What became of the 0.1.25 text file this machine had. */
export interface MigrationResult {
  status: 'none' | 'moved' | 'refused';
  file?: string;
  legacy?: string;
  /** How many lines the move added to the document this pass. */
  added?: number;
  /** Why the move left the old file in place. */
  reason?: string;
}

/**
 * Move `~/.bellwether/channels.txt` into the document, once, under the lock
 * every writer shares. Each entry goes under every harness that loaded it in
 * 0.1.25, so no launch line changes, and every line that loaded nothing waits
 * under `unattributed`. The document is written and read back before the text
 * file is deleted, so a crash leaves both and the next pass adds nothing twice.
 * Only the daemon deletes the old file: a 0.1.25 daemon still reads it.
 */
export function migrateLegacyChannels(options: { home?: string } = {}): MigrationResult {
  const home = options.home ?? bellwetherHome();
  const legacy = legacyChannelsPath(home);
  if (!fs.existsSync(legacy)) return { status: 'none' };
  return withConfigLock(home, () => {
    let text: string;
    try {
      text = fs.readFileSync(legacy, 'utf8');
    } catch {
      return { status: 'none' as const };
    }
    const plan = planLegacy(text);
    const config = readChannelConfig({ home });
    if (!config.missing && config.doc === undefined) {
      const parse = config.problems.find((problem) => problem.place === 'channels');
      return { status: 'refused' as const, file: config.file, legacy, reason: `${parse ? parse.text : `${config.file} cannot be read`} ${legacy} stays until it can.` };
    }
    const doc = structuredClone(config.doc ?? {});
    let added = 0;
    try {
      for (const line of plan) {
        if (line.kinds.length) {
          for (const kind of line.kinds) {
            const channels = sectionChannels(doc, kind);
            if (channels.includes(line.text)) continue;
            channels.push(line.text);
            added += 1;
          }
        } else {
          const before = doc['unattributed'];
          if (before === undefined) doc['unattributed'] = [line.text];
          else if (!Array.isArray(before)) return { status: 'refused' as const, file: config.file, legacy, reason: `unattributed in ${config.file} holds ${typeName(before)}, and the move writes the lines that loaded nothing there. ${legacy} stays until it does.` };
          else if ((before as unknown[]).includes(line.text)) continue;
          else (before as unknown[]).push(line.text);
          added += 1;
        }
      }
    } catch (error) {
      return { status: 'refused' as const, file: config.file, legacy, reason: `${(error as Error).message} ${legacy} stays until it does.` };
    }
    if (added) writeConfigDocument(config.file, doc);
    // Read the document back before deleting anything: the file that holds the
    // lines is the one that stays, and a second pass finds them all.
    const back = readChannelConfig({ home });
    const missing = plan.filter((line) => line.kinds.length ? line.kinds.some((kind) => !(back.loads[kind] ?? []).includes(line.text)) : !back.unattributed.includes(line.text));
    if (back.doc === undefined || missing.length) return { status: 'refused' as const, file: config.file, legacy, reason: `${config.file} did not read back with ${legacy}'s lines, so Bellwether kept the file.` };
    fs.rmSync(legacy, { force: true });
    return { status: 'moved' as const, file: config.file, legacy, added };
  });
}
