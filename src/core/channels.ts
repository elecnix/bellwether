// Channels: the entries beyond Bellwether's own that a session's launch line
// loads, from two sources (issue #561). A person writes one list per harness
// in the machine's config file (`src/core/channel-config.ts`, issue #572), and
// every session Bellwether starts or restarts loads its own harness's list. A
// restart also adds or removes entries for one target, and the child's record
// keeps what it decided, so later restarts keep it.
//
// Bellwether is not the only channel in the world, and a session that started
// with Bellwether's server alone could never gain another one: its own command
// line named none, and a restart rebuilt the line from that alone (issue #517).
//
// One record cannot say where an entry came from, because a session reports
// back every entry its line carried, its list ones included. So a launch keeps
// the list entries it gave in `channelPlan.listed`, and the next launch takes
// those out of what the session reported before it reads the list again. An
// entry the list no longer names then goes away, and an entry the session's own
// line named stays, because the list never gave it.
import { harnesses, requireHarness } from './harnesses/index.ts';
import type { HarnessEntry } from './harnesses/types.ts';
import type { ChannelChange, ChannelPlan, ChildRecord } from './types.ts';

/** A refusal a channel entry earns, in the sentence a caller reads. */
export class ChannelRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChannelRefused';
  }
}

/** One line of the machine's config file that no launch can use, with its place in the file. */
export interface ConfigProblem {
  /** Where the line sits in the file, such as `harnesses.claude.channels`. */
  place: string;
  /** The harness kind whose launch skips it. Undefined for a problem about the whole file, which every launch skips. */
  kind?: string;
  /** One sentence: what is wrong, and the command or edit that fixes it. */
  text: string;
}

/** What one launch read from the machine's config file (issue #572). */
export interface LaunchConfig {
  file: string;
  /** Every line of the file this harness's launch skips, for the reply that names them. */
  skipped: ConfigProblem[];
}

/** What each harness that loads a channel reads, from the registry, for a refusal about an entry no harness loads. */
export function channelEntryForms(): string {
  const forms = harnesses().flatMap((entry) => (entry.channels ? [`${entry.label} takes ${entry.channels.syntax}`] : []));
  const named = forms.length > 1 ? `${forms.slice(0, -1).join(', ')}, and ${forms.at(-1)}` : forms.join('');
  return `${named}.`;
}

/** Every harness kind whose launch line can name this entry, in registry order. */
export function harnessKindsFor(entry: string): string[] {
  return harnesses().filter((entry2) => entry2.channels?.accepts(entry)).map((entry2) => entry2.kind);
}

/** Whether the entry names Bellwether's own adapter, which a person can neither add nor remove. */
export function namesOwn(kind: string, entry: string): boolean {
  return requireHarness(kind).channels?.namesOwn(entry) ?? false;
}

/**
 * Why this harness's launch cannot load the entry after all: it names
 * Bellwether itself, or pi cannot resolve the source. Undefined when the form
 * does not take the entry at all, which is the caller's refusal to word, and
 * undefined when the launch loads it.
 */
export function channelEntryProblem(kind: string, entry: string): string | undefined {
  const form = requireHarness(kind).channels;
  if (!form || !form.accepts(entry)) return undefined;
  if (form.namesOwn(entry)) return ownChannelRefusal(kind, entry);
  try {
    form.canonical(entry, undefined);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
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
  return `${harness.label} takes no channel on its launch line, so Bellwether cannot add or remove one for a ${harness.kind} target. ${channelEntryForms()}`;
}

/** The sentence an entry that names Bellwether's own adapter earns, for a harness whose launch already carries it. */
export function ownChannelRefusal(kind: string, entry: string): string {
  const form = requireHarness(kind).channels;
  const own = form?.own ?? [];
  const already = own.length ? `Bellwether puts ${own.map((one) => `\`${one}\``).join(' and ')} on every ${requireHarness(kind).label} child's launch line` : `Bellwether loads its own adapter in every ${requireHarness(kind).label} session it starts`;
  const again = form?.secondCopy ?? 'the same adapter would load twice';
  return `${entry} names Bellwether itself, and ${already}, so adding it would ${again}.`;
}

/** The sentence removing Bellwether's own entry earns. */
function ownRemoveRefusal(kind: string): string {
  const form = requireHarness(kind).channels;
  const own = form?.own ?? [];
  return `${own.length ? own.map((one) => `\`${one}\``).join(' and ') : 'Bellwether’s own adapter'} carries this session's events and messages. Removing it would leave the session with no way to hear from Bellwether, so Bellwether keeps it on every launch.`;
}

/**
 * The inbox channel a launch names beside Bellwether's own, when the machine
 * that starts the session has that plugin enabled (issue #635). The config
 * list that names it, and a session's own line that reported it, reach the
 * same line too, and the launch keeps one copy of each entry.
 */
export function inboxChannels(entry: HarnessEntry, where: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string[] {
  if (!entry.inboxChannel) return [];
  const env = where.env ?? process.env;
  return entry.inboxEnabled?.({ ...(where.cwd ? { cwd: where.cwd } : {}), env }) ? [entry.inboxChannel] : [];
}

/**
 * Every entry a launch names when the machine that runs it could not decide its
 * own list, which is a Bellwether there from before 0.1.27 (issue #574): the
 * inbox channel this machine has enabled, beside Bellwether's own, so the child
 * still comes back listening instead of online and mute (issue #635). Empty for
 * a harness whose launch line takes no channel, which is what such a machine
 * started before.
 */
export function fallbackChannels(kind: string, where: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string[] {
  const entry = requireHarness(kind);
  const own = entry.ownChannel ? [entry.ownChannel] : [];
  return [...new Set([...inboxChannels(entry, where), ...own])];
}

/**
 * What one launch loads, and what it decided about it.
 */
export interface ChannelOutcome {
  /** Every entry the launch line names, Bellwether's own last. Empty for a harness that takes none. */
  channels: string[];
  plan: ChannelPlan;
  /** What this launch added, for its reply. */
  added: string[];
  /** What this launch removed, for its reply. */
  removed: string[];
  /** What the config file held that this launch skipped, for its reply. Empty when it used every line it read. */
  note?: string;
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
  /** This harness's list from the machine's config file. */
  list: readonly string[];
  /** What the launch skipped from that file, for a reply that names each line (issue #572). */
  config?: LaunchConfig;
  /** What the caller asked this launch to change. */
  change?: ChannelChange;
  /** The target's working directory, for a source a record kept relative. */
  cwd?: string;
  /**
   * The machine that runs the target, when that is not the machine deciding:
   * a child another machine will start (issue #574). That machine is where
   * each named entry has to be able to load, so this asks the harness's own
   * `installed` check here, on the machine that would run it. A launch on the
   * caller's own machine leaves it out and keeps the rule it had.
   */
  machine?: string;
}

/** The sentence a launch reply gives for every line of the config file it had to skip. */
export function launchConfigNote(config: LaunchConfig | undefined): string | undefined {
  if (!config?.skipped.length) return undefined;
  const count = config.skipped.length;
  const first = config.skipped.slice(0, 3).map((problem) => `${problem.place}: ${problem.text}`).join(' ');
  const more = count > 3 ? ` And ${count - 3} more.` : '';
  return `The launch skipped ${count === 1 ? 'one problem' : `${count} problems`} in ${config.file}: ${first}${more} Run \`bellwether doctor\` for each.`;
}

/**
 * Every entry a launch names, and the plan the record keeps: what the target's
 * own line reported, less what the list gave it last time, plus the list as it
 * stands now, plus what a restart added, less what one removed, and
 * Bellwether's own channel last. A change that cannot work is refused here,
 * before anything closes or starts.
 */
export function launchChannels(launch: ChannelLaunch): ChannelOutcome {
  const entry = requireHarness(launch.kind);
  const form = entry.channels;
  const asked = launch.change?.add?.length || launch.change?.remove?.length;
  if (!form) {
    if (asked) throw new ChannelRefused(noChannelRefusal(launch.kind));
    return { channels: [], plan: {}, added: [], removed: [], ...(launch.config?.skipped.length ? { note: launchConfigNote(launch.config) } : {}) };
  }
  const own = launch.parent ? [...(entry.parentChannels ?? [])] : entry.ownChannel ? [entry.ownChannel] : [];
  // The inbox channel rides on every launch of a harness that has one, when
  // this machine has the plugin enabled, so a caller never has to remember it
  // and a session cannot come back online and mute (issue #635). A removal
  // names it like any other entry.
  const inbox = inboxChannels(entry, { ...(launch.cwd ? { cwd: launch.cwd } : {}) });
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
  // The machine's list for this harness: entries its form loads, and never one that names Bellwether.
  const user = canonical(launch.list.filter((raw) => !namesOwn(launch.kind, raw)));
  const addedBefore = canonical(before.added ?? []);
  const removedBefore = canonical(before.removed ?? []);
  const listedBefore = canonical(before.listed ?? []);
  // What the session's own line carried, which the rest of this launch must not read as its own.
  const reported = canonical(launch.reported ?? [], launch.cwd).filter((one) => !own.includes(one));
  const base = reported.filter((one) => !listedBefore.includes(one) && !addedBefore.includes(one));

  const add = (launch.change?.add ?? []).map((raw) => {
    const value = requireForm(launch.kind, raw, form.canonical);
    if (namesOwn(launch.kind, value)) throw new ChannelRefused(`${ownChannelRefusal(launch.kind, value)} Name the channel you want to add instead.`);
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
  // The entries this launch carries only because the list names them.
  const listed = user.filter((one) => !base.includes(one) && !added.includes(one));
  // What the session itself reported is on the line too, the list entries of
  // an earlier launch among them, even when the list no longer names them.
  const onTheLine = (one: string): boolean => inbox.includes(one) || reported.includes(one) || listed.includes(one) || added.includes(one);
  const removed = [...new Set([...removedBefore, ...remove])].filter((one) => !add.includes(one));
  // What was never on the line, and no earlier restart took off, cannot come
  // off: a removal that names it would read as done and change nothing.
  const missing = remove.filter((one) => !onTheLine(one) && !removedBefore.includes(one));
  if (missing.length) throw new ChannelRefused(removalRefusal(launch.kind, missing, form.removalLimit));
  // A child another machine runs loads what that machine can: each entry this
  // launch names by hand, and each one an earlier launch added, is checked on
  // the machine that would run it (issue #574). The check reads that machine's
  // own installs, so a name it cannot load stops the spawn or the restart
  // before anything opens, rather than failing in the pane after a reply that
  // said nothing.
  if (launch.machine && form.installed) {
    for (const one of [...add, ...addedBefore.filter((entry) => !remove.includes(entry))]) {
      const problem = form.installed(one, { ...(launch.cwd ? { cwd: launch.cwd } : {}), env: process.env, machine: launch.machine });
      if (problem) throw new ChannelRefused(problem);
    }
  }
  const loading = [...base, ...listed, ...added].filter((one) => !removed.includes(one));
  // Bellwether's own entry stays last, and the inbox comes first, so the line
  // reads the way the docs write it and a duplicate reaches it once.
  const planned = [...new Set([...inbox.filter((one) => !removed.includes(one)), ...loading, ...own])];
  // An entry the harness's own settings already load stays off the line: a
  // second copy makes the harness exit (pi refuses two extensions with one
  // tool). The plan keeps it, so the line names it again once those settings
  // drop it, and a removal still finds it.
  const skipped: string[] = [];
  const channels = planned.filter((one) => {
    if (own.includes(one)) return true;
    const file = form.loadedBySettings?.(one, { ...(launch.cwd ? { cwd: launch.cwd } : {}) });
    if (file) skipped.push(`${one} is not on the launch line: ${requireHarness(launch.kind).label}'s settings in ${file} already load it, and ${form.secondCopy}.`);
    return !file;
  });
  const plan: ChannelPlan = {};
  const keptAdded = added.filter((one) => planned.includes(one));
  const keptRemoved = removed.filter((one) => !planned.includes(one));
  const keptListed = listed.filter((one) => planned.includes(one));
  if (keptAdded.length) plan.added = keptAdded;
  if (keptRemoved.length) plan.removed = keptRemoved;
  if (keptListed.length) plan.listed = keptListed;
  const note = [launchConfigNote(launch.config), ...skipped].filter(Boolean).join(' ');
  return {
    channels,
    plan,
    added: added.filter((one) => !addedBefore.includes(one)),
    removed: removed.filter((one) => !removedBefore.includes(one)),
    ...(note ? { note } : {}),
  };
}

/**
 * The children whose last launch decided something beyond their own line, one
 * line each, for agent_list: what the machine that ran the child took from its
 * list, what the caller added, and what a restart took off (issues #561,
 * #574). A child with no plan is left out, because a line saying "nothing" for
 * every child would bury the one that has something.
 */
export function describeChannels(children: readonly ChildRecord[]): string[] {
  const lines: string[] = [];
  for (const child of children) {
    const plan = child.channelPlan;
    if (!plan || !Object.keys(plan).length) continue;
    const parts = [
      ...(plan.added?.length ? [`added ${plan.added.join(', ')}`] : []),
      ...(plan.removed?.length ? [`removed ${plan.removed.join(', ')}`] : []),
      ...(plan.listed?.length ? [`from the list on the machine that ran it ${plan.listed.join(', ')}`] : []),
    ];
    if (parts.length) lines.push(`${child.name}: ${parts.join('; ')}.`);
  }
  return lines;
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
  return `${entries.join(', ')} ${entries.length === 1 ? 'is' : 'are'} not on this ${requireHarness(kind).label} session's launch line, so a restart has nothing to remove.${limitWords} Run \`bellwether channels list\` for the machine's list, and add the channel by name if the session should load it.`;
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
