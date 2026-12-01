// Channels: the entries beyond Bellwether's own that a session's launch line
// loads, from two sources (issue #561). A person writes a list in Bellwether's
// home, one entry per line, and every session Bellwether starts or restarts
// loads it. A restart also adds or removes entries for one target, and the
// child's record keeps what it decided, so later restarts keep it.
//
// Bellwether is not the only channel in the world, and a session that started
// with Bellwether's server alone could never gain another one: its own command
// line named none, and a restart rebuilt the line from that alone (issue #517).
//
// One record cannot say where an entry came from, because a session reports
// back every entry its line carried, its user-list ones included. So a launch
// keeps the user-list entries it gave in `channelPlan.listed`, and the next
// launch takes those out of what the session reported before it reads the list
// again. An entry the list no longer names then goes away, and an entry the
// session's own line named stays, because the list never gave it.
import fs from 'node:fs';
import path from 'node:path';
import { harnesses, requireHarness } from './harnesses/index.ts';
import { bellwetherHome } from './paths.ts';
import type { ChannelChange, ChannelPlan } from './types.ts';

/** The file a person edits, or `bellwether channels add` writes, under Bellwether's home. */
export const CHANNELS_FILE = 'channels.txt';

/** The example doctor gives a person who has no list yet. */
const EXAMPLE = 'server:example-inbox, or plugin:example-inbox@example-marketplace';

/** Where the user's channel list lives, in the Bellwether home of the machine that reads it. */
export function channelsPath(home: string = bellwetherHome()): string {
  return path.join(home, CHANNELS_FILE);
}

/** A refusal a channel entry earns, in the sentence a caller reads. */
export class ChannelRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChannelRefused';
  }
}

/** The user's list, with a line that is not an entry kept aside to be said aloud. */
export interface ChannelList {
  file: string;
  /** Whether the file exists at all, so a reader knows an empty list from no list. */
  missing: boolean;
  /** Every entry, in file order and once each. */
  entries: string[];
  /** Lines that name no entry, with the number a person counted to. */
  bad: { line: number; text: string; reason: string }[];
}

/**
 * The entries the user's list holds. A blank line and a line whose first
 * non-space character is `#` say nothing. A line that names no entry the
 * harnesses load is kept in `bad`, so doctor can say it and a launch can go on
 * without it: one typo never stops every session on the machine.
 */
export function readChannelList(home: string = bellwetherHome()): ChannelList {
  const file = channelsPath(home);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { file, missing: true, entries: [], bad: [] };
  }
  const entries: string[] = [];
  const bad: ChannelList['bad'] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    if (!/^[A-Za-z][A-Za-z0-9_-]*:\S*$/.test(line)) {
      bad.push({ line: index + 1, text: line, reason: 'it names no entry, which reads as extension:<source>, server:<name> or plugin:<name>@<marketplace>' });
      return;
    }
    if (!entries.includes(line)) entries.push(line);
  });
  return { file, missing: false, entries, bad };
}

/** What doctor says about the list: the file it read, and every entry in it. */
export function describeChannels(list: ChannelList = readChannelList()): string[] {
  const lines: string[] = [];
  if (list.missing) {
    lines.push(`info  channels: ${list.file} does not exist, so every session loads the channels its own launch line names; write one entry per line, such as ${EXAMPLE}`);
    return lines;
  }
  lines.push(list.entries.length ? `ok    channels: ${list.file} loads ${list.entries.join(', ')} into every session Bellwether starts or restarts` : `info  channels: ${list.file} is empty, so every session loads the channels its own launch line names`);
  for (const entry of list.entries) {
    const kinds = harnessKindsFor(entry);
    const own = kinds.length && kinds.every((kind) => namesOwn(kind, entry));
    if (own) {
      lines.push(`fail  channel ${entry} in ${list.file}: ${ownAddRefusal(kinds[0] as string, entry)} Remove that line.`);
      continue;
    }
    if (!kinds.length) lines.push(`fail  channel ${entry} in ${list.file}: no harness Bellwether starts loads that form. ${entryForms()}`);
    // A harness that refuses an entry at its launch, such as a relative pi source, says so here too.
    for (const kind of kinds) {
      const reason = entryProblem(kind, entry);
      lines.push(reason ? `fail  channel ${entry} in ${list.file}: ${reason}` : `ok    channel ${entry} in ${list.file}: ${requireHarness(kind).label} loads it`);
    }
  }
  for (const line of list.bad) lines.push(`fail  channel line ${line.line} in ${list.file} (${line.text}): ${line.reason}. Remove or fix that line.`);
  return lines;
}

/** Append one entry to the list, refusing what no launch could load. */
export function addChannelEntry(entry: string, home: string = bellwetherHome()): { file: string; entries: string[]; changed: boolean } {
  const wanted = entry.trim();
  const problem = listEntryProblem(wanted);
  if (problem) throw new ChannelRefused(problem);
  const list = readChannelList(home);
  if (list.entries.includes(wanted)) return { file: list.file, entries: list.entries, changed: false };
  writeChannelFile(list, [...list.entries, wanted]);
  return { file: list.file, entries: [...list.entries, wanted], changed: true };
}

/** Take one entry out of the list, by the exact text the list holds. */
export function removeChannelEntry(entry: string, home: string = bellwetherHome()): { file: string; entries: string[]; changed: boolean } {
  const wanted = entry.trim();
  const list = readChannelList(home);
  if (!list.entries.includes(wanted)) throw new ChannelRefused(`${list.file} lists no ${wanted}. Run \`bellwether channels list\` to read every entry it holds.`);
  const entries = list.entries.filter((held) => held !== wanted);
  writeChannelFile(list, entries);
  return { file: list.file, entries, changed: true };
}

/**
 * Write the list back, one entry per line, and keep any line the reader kept
 * aside: `bellwether channels add` fixes nothing a person wrote by hand.
 */
function writeChannelFile(list: ChannelList, entries: string[]): void {
  fs.mkdirSync(path.dirname(list.file), { recursive: true });
  // A line the reader kept aside stays where the person wrote it, so the command never fixes prose by hand.
  const bad = list.bad.map((line) => line.text);
  const body = [...entries, ...bad].join('\n');
  fs.writeFileSync(list.file, `${body}${body ? '\n' : ''}`);
}

/**
 * Why no launch loads this line: an entry in no harness's form, or one that
 * names Bellwether itself. Undefined for an entry some harness loads.
 */
export function listEntryProblem(entry: string): string | undefined {
  const kinds = harnessKindsFor(entry);
  if (!kinds.length) return `${entry} is not a channel entry any harness Bellwether starts loads. ${entryForms()}`;
  const own = kinds.find((kind) => namesOwn(kind, entry));
  if (own) return ownAddRefusal(own, entry);
  for (const kind of kinds) {
    const problem = entryProblem(kind, entry);
    if (problem) return problem;
  }
  return undefined;
}

/** What each harness that loads a channel reads, from the registry, for a refusal about an entry no harness loads. */
function entryForms(): string {
  const forms = harnesses().flatMap((entry) => (entry.channels ? [`${entry.label} takes ${entry.channels.syntax}`] : []));
  const named = forms.length > 1 ? `${forms.slice(0, -1).join(', ')}, and ${forms.at(-1)}` : forms.join('');
  return `${named}.`;
}

/** Every harness kind whose launch line can name this entry, in registry order. */
export function harnessKindsFor(entry: string): string[] {
  return harnesses().filter((entry2) => entry2.channels?.accepts(entry)).map((entry2) => entry2.kind);
}

/** Why this harness's launch cannot load the entry after all, such as a pi source written relative. */
function entryProblem(kind: string, entry: string): string | undefined {
  const form = requireHarness(kind).channels;
  if (!form) return undefined;
  try {
    form.canonical(entry, undefined);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/** Whether the entry names Bellwether's own adapter, which a person can neither add nor remove. */
export function namesOwn(kind: string, entry: string): boolean {
  return requireHarness(kind).channels?.namesOwn(entry) ?? false;
}

/** What this harness loads for these entries, as the arguments its launch line carries. */
export function channelArgsFor(kind: string, entries: readonly string[]): string[] {
  const form = requireHarness(kind).channels;
  if (!form || !entries.length) return [];
  return form.args(entries);
}

/** The sentence a change to a harness that loads no channel earns. */
export function noChannelRefusal(kind: string): string {
  const harness = requireHarness(kind);
  return `${harness.label} takes no channel on its launch line, so Bellwether cannot add or remove one for a ${harness.kind} target. ${entryForms()}`;
}

/** The sentence adding Bellwether's own entry earns, for a harness whose launch already carries it. */
function ownAddRefusal(kind: string, entry: string): string {
  const form = requireHarness(kind).channels;
  const own = form?.own ?? [];
  const already = own.length ? `Bellwether puts ${own.map((one) => `\`${one}\``).join(' and ')} on every ${requireHarness(kind).label} child's launch line` : `Bellwether loads its own adapter in every ${requireHarness(kind).label} session it starts`;
  const again = form?.secondCopy ?? 'the same adapter would load twice';
  return `${entry} names Bellwether itself, and ${already}, so adding it would ${again}. Name the channel you want to add instead.`;
}

/** The sentence removing Bellwether's own entry earns. */
function ownRemoveRefusal(kind: string): string {
  const form = requireHarness(kind).channels;
  const own = form?.own ?? [];
  return `${own.length ? own.map((one) => `\`${one}\``).join(' and ') : 'Bellwether’s own adapter'} carries this session's events and messages. Removing it would leave the session with no way to hear from Bellwether, so Bellwether keeps it on every launch.`;
}

/** What one launch loads, and what it decided about it. */
export interface ChannelOutcome {
  /** Every entry the launch line names, Bellwether's own last. Empty for a harness that takes none. */
  channels: string[];
  plan: ChannelPlan;
  /** What this launch added, for its reply. */
  added: string[];
  /** What this launch removed, for its reply. */
  removed: string[];
}

/** What a launch knows about its target's channels. */
export interface ChannelLaunch {
  /** The harness kind the launch starts. */
  kind: string;
  /** A child's launch, which loads the harness's own child channel, or a parent session's. */
  parent?: boolean;
  /** What the target's record said Bellwether decided before this launch. */
  plan?: ChannelPlan;
  /** Every entry the target's own command line reported at its hello. */
  reported?: readonly string[];
  /** The user's list, already read. */
  list: readonly string[];
  /** What the caller asked this launch to change. */
  change?: ChannelChange;
  /** The target's working directory, for a source a record kept relative. */
  cwd?: string;
}

/**
 * Every entry a launch names, and the plan the record keeps: what the target's
 * own line reported, less what the user's list gave it last time, plus the
 * list as it stands now, plus what a restart added, less what one removed, and
 * Bellwether's own channel last. A change that cannot work is refused here,
 * before anything closes or starts.
 */
export function launchChannels(launch: ChannelLaunch): ChannelOutcome {
  const entry = requireHarness(launch.kind);
  const form = entry.channels;
  const asked = launch.change?.add?.length || launch.change?.remove?.length;
  if (!form) {
    if (asked) throw new ChannelRefused(noChannelRefusal(launch.kind));
    return { channels: [], plan: {}, added: [], removed: [] };
  }
  const own = launch.parent ? [...(entry.parentChannels ?? [])] : entry.ownChannel ? [entry.ownChannel] : [];
  const before = launch.plan ?? {};
  // An entry a person wrote reads on its own, so a pi source it names relative
  // is refused below rather than read against one child's directory. Only what
  // a session reported comes with a directory, which is where pi read it.
  const canonical = (list: readonly string[], cwd?: string, strict = false): string[] => {
    const out: string[] = [];
    for (const raw of list) {
      if (!form.accepts(raw)) continue;
      let value: string;
      try {
        value = form.canonical(raw, cwd);
      } catch (error) {
        // What a person wrote by hand, or a record from an older release,
        // skips an entry no launch could load, and doctor says which line.
        // A change this call names is refused instead.
        if (!strict) continue;
        throw error;
      }
      if (!out.includes(value)) out.push(value);
    }
    return out;
  };
  // The user's list: entries this harness loads, and never one that names Bellwether.
  const user = canonical(launch.list.filter((raw) => !namesOwn(launch.kind, raw)));
  const addedBefore = canonical(before.added ?? []);
  const removedBefore = canonical(before.removed ?? []);
  const listedBefore = canonical(before.listed ?? []);
  // What the session's own line carried, which the rest of this launch must not read as its own.
  const reported = canonical(launch.reported ?? [], launch.cwd).filter((one) => !own.includes(one));
  const base = reported.filter((one) => !listedBefore.includes(one) && !addedBefore.includes(one));

  const add = (launch.change?.add ?? []).map((raw) => {
    const value = requireForm(launch.kind, raw, form.canonical);
    if (namesOwn(launch.kind, value)) throw new ChannelRefused(ownAddRefusal(launch.kind, value));
    return value;
  });
  const remove = (launch.change?.remove ?? []).map((raw) => {
    const value = requireForm(launch.kind, raw, form.canonical);
    if (namesOwn(launch.kind, value)) throw new ChannelRefused(ownRemoveRefusal(launch.kind));
    return value;
  });
  const both = add.filter((one) => remove.includes(one));
  if (both.length) throw new ChannelRefused(`${both.join(', ')} is named both to add and to remove, so the restart would not know what to do with it. Name it once.`);

  const added = [...new Set([...addedBefore, ...add])].filter((one) => !remove.includes(one));
  // The entries this launch carries only because the user's list names them.
  const listed = user.filter((one) => !base.includes(one) && !added.includes(one));
  // What the session itself reported is on the line too, the user-list entries
  // of an earlier launch among them, even when the list no longer names them.
  const onTheLine = (one: string): boolean => reported.includes(one) || listed.includes(one) || added.includes(one);
  const removed = [...new Set([...removedBefore, ...remove])].filter((one) => !add.includes(one));
  // What was never on the line, and no earlier restart took off, cannot come
  // off: a removal that names it would read as done and change nothing.
  const missing = remove.filter((one) => !onTheLine(one) && !removedBefore.includes(one));
  if (missing.length) throw new ChannelRefused(removalRefusal(launch.kind, missing, form.removalLimit));
  const loading = [...base, ...listed, ...added].filter((one) => !removed.includes(one));
  const channels = [...loading, ...own];
  const plan: ChannelPlan = {};
  const keptAdded = added.filter((one) => channels.includes(one));
  const keptRemoved = removed.filter((one) => !channels.includes(one));
  const keptListed = listed.filter((one) => channels.includes(one));
  if (keptAdded.length) plan.added = keptAdded;
  if (keptRemoved.length) plan.removed = keptRemoved;
  if (keptListed.length) plan.listed = keptListed;
  return {
    channels,
    plan,
    added: added.filter((one) => !addedBefore.includes(one)),
    removed: removed.filter((one) => !removedBefore.includes(one)),
  };
}

/** An entry this harness loads, or the refusal that says which forms it does. */
function requireForm(kind: string, raw: string, canonical: (entry: string, cwd: string | undefined) => string): string {
  const form = requireHarness(kind).channels;
  const value = raw.trim();
  if (!value) throw new ChannelRefused('An empty channel entry names nothing. Name one entry, such as extension:<source> or server:<name>.');
  if (!form?.accepts(value)) throw new ChannelRefused(`${value} is not a ${requireHarness(kind).label} entry, which reads as ${form?.syntax ?? 'an entry this harness loads'}.`);
  return canonical(value, undefined);
}

/** The sentence a removal earns when the entry never reached the launch line. */
function removalRefusal(kind: string, entries: string[], limit: string | undefined): string {
  const limitWords = limit ? ` ${limit}` : '';
  return `${entries.join(', ')} ${entries.length === 1 ? 'is' : 'are'} not on this ${requireHarness(kind).label} session's launch line, so a restart has nothing to remove.${limitWords} Run \`bellwether channels list\` for the user-level list, and add the channel by name if the session should load it.`;
}

/**
 * What a tool or a command asked a restart to add and remove, from its two
 * arguments, or undefined when it named neither. A list this rejects is
 * refused before any record is written.
 */
export function checkChannelChange(add: unknown, remove: unknown): ChannelChange | undefined {
  const entries = (value: unknown, name: string): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new Error(`${name} takes a list of channel entries, such as ["server:example-inbox"] or ["extension:builtin:mcp"].`);
    const out: string[] = [];
    for (const entry of value as string[]) {
      const trimmed = entry.trim();
      if (!trimmed) throw new Error(`${name} names an empty channel entry. Name one entry, such as server:example-inbox.`);
      if (!out.includes(trimmed)) out.push(trimmed);
    }
    return out.length ? out : undefined;
  };
  const added = entries(add, 'add_channels');
  const removed = entries(remove, 'remove_channels');
  if (!added && !removed) return undefined;
  const both = (added ?? []).filter((entry) => (removed ?? []).includes(entry));
  if (both.length) throw new Error(`${both.join(', ')} is named both to add and to remove, so the restart would not know what to do with it. Name it once.`);
  return { ...(added ? { add: added } : {}), ...(removed ? { remove: removed } : {}) };
}

/** The channel plan a spawn records before its child starts, from the list alone. */
export function spawnChannels(kind: string, list: readonly string[], cwd?: string): ChannelOutcome {
  return launchChannels({ kind, list, ...(cwd ? { cwd } : {}) });
}
