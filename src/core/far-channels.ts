// The channels a child's launch line carries, decided on the machine that
// runs the child (issue #574). A route already resolves where the child runs;
// a channel does now too, because an entry names a plugin, a server or an
// extension installed on one machine, and the parent's list may name one the
// child's machine lacks. The parent's daemon builds the launch line, but it
// asks the machine that will run the child what that machine's list holds and
// whether each name a caller gave can load there. Only names cross, never an
// entry's meaning, exactly as `relay-route` crosses a route.
//
// `bellwether relay-register` carries this at a spawn or a resume, on the far
// machine, so its answer holds the plan the parent's record keeps. A restart
// carries the same decision as its own fields, because a daemon there already
// answers the restart. A local child never comes through here: it keeps the
// rule it always had, where this machine's list and a caller's name need no
// install check.
import { launchList } from './channel-config.ts';
import { ChannelRefused, launchChannels, type ChannelOutcome } from './channels.ts';
import { requireHarness } from './harnesses/index.ts';
import type { ChannelChange, ChannelPlan } from './types.ts';

/** What a launch on another machine asks that machine to decide. */
export interface FarChannelAsk {
  /** The harness kind whose launch line the entries go on. */
  kind: string;
  /** The machine that runs the child, as its caller names it, for a refusal that says where. */
  machine: string;
  /** The child's directory there, for a pi source the record kept relative. */
  cwd?: string;
  /** What the caller asked this launch to add or remove, by name alone. */
  change?: ChannelChange;
  /** What the parent's record says an earlier launch decided, which this one keeps. */
  plan?: ChannelPlan;
  /** Every entry the child's own command line reported at its hello. */
  reported?: readonly string[];
}

/** What the machine that runs the child decided, or why it will not start the child. */
export type FarChannelAnswer =
  | ({ ok: true; admitted?: string[] } & ChannelOutcome)
  | { ok: false; why: string };

/**
 * Decide a far launch's channels on the machine that will run it: its own
 * list for the harness, each name the caller gave, and an install check for
 * every entry that machine did not have before. A list line this machine
 * cannot use is skipped as a local launch skips it, and named in `note`; an
 * entry the caller named is refused, because the caller can still drop it.
 */
export function decideFarChannels(ask: FarChannelAsk): FarChannelAnswer {
  const listed = launchList(ask.kind, { migrate: false });
  try {
    const launched = launchChannels({
      kind: ask.kind,
      machine: ask.machine,
      ...(ask.cwd ? { cwd: ask.cwd } : {}),
      ...(ask.change ? { change: ask.change } : {}),
      ...(ask.plan ? { plan: ask.plan } : {}),
      ...(ask.reported ? { reported: ask.reported } : {}),
      list: listed.list,
      config: listed.config,
    });
    // Which of those entries this machine's harness loads without a dialog,
    // from its own policy, so the parent never puts an entry on a flag this
    // machine refuses (issue #714). Only names cross back.
    const admits = requireHarness(ask.kind).channels?.admits;
    return { ok: true, ...launched, admitted: admits ? launched.channels.filter((entry) => admits(entry)) : [] };
  } catch (error) {
    if (error instanceof ChannelRefused) return { ok: false, why: error.message };
    throw error;
  }
}

/** A far machine's own sentence about a channel entry it cannot load, which the spawn leads with. */
export class FarChannelRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FarChannelRefused';
  }
}

/**
 * The refusal a far `relay-register` printed as its own JSON line, or
 * undefined when it printed a decision instead. The line is the answer, never
 * the failure: a machine that refuses a name still wrote nothing there.
 */
export function refuseFarChannels(stdout: string): string | undefined {
  for (const line of stdout.split('\n').reverse()) {
    if (!line.trim().startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const answer = readFarChannelAnswer((parsed as Record<string, unknown>)['channels']);
    if (answer && answer.ok === false) return answer.why;
  }
  return undefined;
}

/** What `bellwether relay-register` printed under `channels`: its decision, or why it refused, when it printed one. */
export function readFarChannelAnswer(value: unknown): FarChannelAnswer | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const parsed = value as Record<string, unknown>;
  if (parsed['ok'] !== true) {
    return typeof parsed['why'] === 'string' && parsed['why'] ? { ok: false, why: parsed['why'] } : undefined;
  }
  if (!Array.isArray(parsed['channels']) || typeof parsed['plan'] !== 'object' || parsed['plan'] === null) return undefined;
  const names = (list: unknown): string[] => (Array.isArray(list) ? list.filter((one): one is string => typeof one === 'string') : []);
  return {
    ok: true,
    channels: names(parsed['channels']),
    plan: parsed['plan'] as ChannelPlan,
    added: names(parsed['added']),
    removed: names(parsed['removed']),
    ...(typeof parsed['note'] === 'string' && parsed['note'] ? { note: parsed['note'] as string } : {}),
    // A machine from before 0.1.36 decided the entries but not their flags.
    ...(Array.isArray(parsed['admitted']) ? { admitted: names(parsed['admitted']) } : {}),
  };
}

/**
 * The sentence a far launch's reply gives when the machine that runs the
 * child named no flag for its entries, so each loads on the development flag
 * (issue #714). Undefined for a harness whose flag no policy decides, or a
 * launch with no entry beyond Bellwether's own server.
 */
export function undecidedFlagsNote(kind: string, machine: string, channels: readonly string[]): string | undefined {
  const form = requireHarness(kind).channels;
  if (!form?.admits || !channels.some((entry) => !form.own.includes(entry))) return undefined;
  return `Machine ${machine} did not say which channel entries its ${requireHarness(kind).label} policy admits on --channels, so the launch loads each one on --dangerously-load-development-channels, which loads under any policy. Upgrade @elecnix/bellwether there to let that machine decide.`;
}

/** What a launch asks the far machine for, as the one argument `relay-register --channels` takes. */
export function channelsFlag(ask: FarChannelAsk): string[] {  const change = ask.change ? { ...(ask.change.add?.length ? { add: ask.change.add } : {}), ...(ask.change.remove?.length ? { remove: ask.change.remove } : {}) } : undefined;
  return ['--channels', JSON.stringify({ machine: ask.machine, ...(ask.cwd ? { cwd: ask.cwd } : {}), ...(ask.plan ? { plan: ask.plan } : {}), ...(ask.reported ? { reported: [...ask.reported] } : {}), ...(change ? { change } : {}) })];
}

/**
 * Whether this launch must be decided on the far machine rather than started
 * without its list: a name the caller added or removed, or a plan an earlier
 * launch kept. A machine that predates the question cannot honour any of
 * those by guessing, so the launch is refused there by name. Without one, a
 * machine that predates it starts the child as it always did, and the reply
 * says why its list could not be read.
 */
export function requiredFarChannels(change: ChannelChange | undefined, plan: ChannelPlan | undefined): boolean {
  if (change?.add?.length || change?.remove?.length) return true;
  return Boolean(plan?.added?.length || plan?.removed?.length);
}

/** Whether a far command's output says it does not know the flag, which is a Bellwether from before 0.1.27. */
export function predatesChannels(output: string): boolean {
  return /unknown argument --channels\b/.test(output);
}

/** One list of strings, less anything that is not one, from a value a caller sent. */
function names(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : [];
}

/**
 * The ask a `relay-register --channels` argument carries, checked before that
 * machine writes anything, so a malformed argument leaves no record behind.
 * Undefined when the caller sent none, which is a launch with no channels to
 * decide.
 */
export function parseChannelAsk(raw: string | undefined, kind: string): FarChannelAsk | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`--channels does not read as JSON, so this machine cannot decide the child's channels: ${raw}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('--channels is an object such as {"machine":"box","change":{"add":["server:inbox"]}}.');
  const value = parsed as Record<string, unknown>;
  const change = value['change'];
  const plan = value['plan'];
  const added = typeof change === 'object' && change !== null ? names((change as Record<string, unknown>)['add']) : [];
  const removed = typeof change === 'object' && change !== null ? names((change as Record<string, unknown>)['remove']) : [];
  return {
    kind,
    machine: typeof value['machine'] === 'string' && value['machine'] ? value['machine'] : 'this machine',
    ...(typeof value['cwd'] === 'string' && value['cwd'] ? { cwd: value['cwd'] } : {}),
    ...(added.length || removed.length ? { change: { ...(added.length ? { add: added } : {}), ...(removed.length ? { remove: removed } : {}) } } : {}),
    ...(typeof plan === 'object' && plan !== null && !Array.isArray(plan) ? { plan: plan as ChannelPlan } : {}),
    ...(names(value['reported']).length ? { reported: names(value['reported']) } : {}),
  };
}
