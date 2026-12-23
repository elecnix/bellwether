// The arguments of a session's launch line that are not Bellwether's own:
// what a spawn or a resume gave the harness, and what a restart adds to it or
// removes from it (issue #884).
//
// A launch line is argv for the harness: Bellwether puts the model, the
// server or extension, the settings, the channels and the session there, and
// the caller's own arguments go last. A restart rebuilt that line without the
// caller's arguments, so a flag given at spawn was gone after the first
// restart. The record keeps them in `argPlan`, and every launch of that
// session replays it: the spawn's arguments, less what a restart added or
// removed, with each added flag once.
//
// A removal names a flag, never its value: `--permission-mode` takes the value
// that follows it on the line, and the harness entry declares which flags do,
// so a removal takes the flag and its value together, in the `--flag value`
// and the `--flag=value` forms alike. An add that names a flag the line
// already carries replaces it.
//
// An agent never widens its own limits: a restart that widens what the session
// may do without asking waits on the operator's card when the session asks for
// itself, or when a session other than its parent asks, and a parent may widen
// its child's line only as far as its own line already runs. Narrowing needs
// no card.
import { argValue } from './args.ts';
import type { SettingsDocument } from './claude-hooks.ts';
import { requireHarness } from './harnesses/index.ts';
import type { HarnessArguments } from './harnesses/types.ts';
import type { OwnSettings } from './own-settings.ts';
import { guardedKeys, settingAt, widenedKeys } from './settings-widening.ts';
import type { ArgChange, ArgChangeRecord, ArgPlan } from './types.ts';

/** A refusal an argument change earns, in the sentence a caller reads. */
export class ArgRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArgRefused';
  }
}

/** The sentence a change to a harness whose arguments Bellwether cannot name earns. */
export function noArgsRefusal(kind: string): string {
  const harness = requireHarness(kind);
  return `Bellwether knows no argument of the ${harness.label} launch line that a restart could add or remove, so it cannot change the arguments of a ${harness.kind} target.`;
}

/** One token of a launch line, read with the harness's value flags: a flag alone, a flag and its value, or a positional. */
interface Token {
  token: string;
  flag?: string;
  value?: string;
}

function specOf(kind: string): HarnessArguments | undefined {
  return requireHarness(kind).arguments;
}

/** Whether this token is a flag in any form the harness reads. */
function flagName(token: string): string | undefined {
  if (!token.startsWith('-') || token.length < 2) return undefined;
  const eq = token.startsWith('--') ? token.indexOf('=') : -1;
  return eq > 0 ? token.slice(0, eq) : token;
}

/** Split tokens into flags and their values, as the harness reads them. */
function readTokens(tokens: readonly string[], values: readonly string[]): Token[] {
  const out: Token[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (token === '--') {
      out.push({ token });
      for (const rest of tokens.slice(index + 1)) out.push({ token: rest });
      break;
    }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    if (eq > 0) {
      out.push({ token, flag: token.slice(0, eq), value: token.slice(eq + 1) });
      continue;
    }
    const flag = flagName(token);
    if (flag && values.includes(flag) && index + 1 < tokens.length) {
      out.push({ token, flag, value: tokens[index + 1] as string });
      index += 1;
      continue;
    }
    out.push(flag ? { token, flag } : { token });
  }
  return out;
}

/** The tokens of one line with these flags taken out, each with its value. Everything after `--` stays as it is. */
export function withoutFlags(tokens: readonly string[], flags: ReadonlySet<string>, values: readonly string[]): string[] {
  const out: string[] = [];
  let positional = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (positional) {
      out.push(token);
      continue;
    }
    if (token === '--') {
      positional = true;
      out.push(token);
      continue;
    }
    const name = flagName(token);
    if (name === undefined) {
      out.push(token);
      continue;
    }
    if (flags.has(name)) {
      if (!token.startsWith('--') || !token.includes('=')) {
        if (values.includes(name)) index += 1;
      }
      continue;
    }
    out.push(token);
    if (values.includes(name) && index + 1 < tokens.length) {
      out.push(tokens[index + 1] as string);
      index += 1;
    }
  }
  return out;
}

/** The values a flag carries on a line, each in its own token: `--flag v` and repeated flags each give one, `--flag=a,b` gives one per comma. */
function flagValues(tokens: readonly string[], flag: string, split: boolean): string[] {
  const found: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (token === '--') break;
    let value: string | undefined;
    if (token === flag) value = tokens[index + 1];
    else if (token.startsWith(`${flag}=`)) value = token.slice(flag.length + 1);
    else continue;
    if (value === undefined) continue;
    if (split) for (const one of value.split(',')) if (one.trim()) found.push(one.trim());
    else found.push(value);
    // The value of a repeated flag is the next argument, which this loop then reads as a token; a value that is not a flag names nothing.
  }
  return found;
}

/** Every directory a line's `--add-dir` names, which takes one or several, in either form. */
export function addedDirs(tokens: readonly string[]): string[] {
  const found: string[] = [];
  let taking = false;
  for (const token of tokens) {
    if (token === '--') break;
    if (token.startsWith('-')) {
      taking = token === '--add-dir';
      if (token.startsWith('--add-dir=')) found.push(token.slice('--add-dir='.length));
    } else if (taking) found.push(token);
  }
  return found.filter(Boolean);
}

/** Whether a line carries a flag, in either form, with or without a value. */
export function carriesFlag(tokens: readonly string[], flag: string): boolean {
  return tokens.some((token) => token === flag || token.startsWith(`${flag}=`));
}

/** The arguments a plan puts on the launch line, after the harness's own: the spawn's, less what a restart took off or replaced, then what one added. */
export function planTokens(kind: string, plan: ArgPlan | undefined): string[] {
  if (!plan) return [];
  const values = specOf(kind)?.values ?? [];
  const spawn = plan.spawn ?? [];
  const added = plan.added ?? [];
  const removed = plan.removed ?? [];
  const replaced = new Set(added.map(flagName).filter((name): name is string => name !== undefined));
  const dropped = new Set([...removed, ...replaced]);
  return [...withoutFlags(spawn, dropped, values), ...added];
}

/** One argument as a person reads it: a flag with its value as `--flag value`. */
function tokensText(tokens: readonly string[]): string {
  return tokens.join(' ');
}

/** The arguments a change adds and removes, in the form a plan and a record keep: each added flag once with its value, each removal a flag alone. */
export interface NormalizedArgs {
  add: { flag: string; tokens: string[] }[];
  remove: string[];
}

/**
 * Read what a change asks for, refusing what needs a sentence before anything
 * is written: an argument that is no flag, a flag Bellwether owns, a value
 * flag without its value, a value where a removal names a flag, a value a
 * widening flag does not know, or a flag both added and removed.
 */
export function readArgChange(kind: string, change: ArgChange): NormalizedArgs {
  const harness = requireHarness(kind);
  const spec = specOf(kind);
  if (!spec) throw new ArgRefused(noArgsRefusal(kind));
  const owned = (flag: string): string | undefined => spec.owned[flag];
  const refuseOwned = (flag: string, verb: 'add' | 'remove'): never => {
    const instead = owned(flag) as string;
    throw new ArgRefused(`${flag} is Bellwether's own on a ${harness.label} launch line: ${instead}.`);
  };
  const add: { flag: string; tokens: string[] }[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < (change.add ?? []).length; index += 1) {
    const token = (change.add as string[])[index] as string;
    if (!token.startsWith('-') || token.length < 2 || token === '--') {
      throw new ArgRefused(`add_args takes flags, such as --permission-mode bypassPermissions, and ${JSON.stringify(token)} is not one.`);
    }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    let flag: string;
    let value: string | undefined;
    if (eq > 0) {
      flag = token.slice(0, eq);
      value = token.slice(eq + 1);
    } else {
      flag = token;
      if (spec.values.includes(flag)) {
        value = (change.add as string[])[index + 1];
        if (value === undefined || value === '' || value === '--') {
          throw new ArgRefused(`${flag} takes a value, and add_args names none after it. Add the flag and its value as two entries, a ${flag} and a value, or as one entry ${flag}=<value>.`);
        }
        index += 1;
      }
    }
    if (owned(flag)) refuseOwned(flag, 'add');
    const ordered = spec.widening.ordered.find((one) => one.flag === flag);
    if (value !== undefined && ordered && !ordered.levels.some((level) => level.value === value)) {
      throw new ArgRefused(`${value} is not a value ${flag} takes that Bellwether knows: it reads ${ordered.levels.map((level) => level.value).join(', ')}.`);
    }
    if (seen.has(flag)) {
      throw new ArgRefused(`${flag} is named twice in add_args, so the restart would not know which value to put on the line. Name it once.`);
    }
    seen.add(flag);
    add.push({ flag, tokens: value === undefined ? [flag] : [flag, value] });
  }
  const remove: string[] = [];
  for (const raw of change.remove ?? []) {
    const token = raw.trim();
    if (!token.startsWith('-') || token.length < 2 || token === '--') {
      throw new ArgRefused(`remove_args names a flag, such as --permission-mode, never its value, and ${JSON.stringify(raw)} is not a flag.`);
    }
    if (token.includes('=')) {
      throw new ArgRefused(`remove_args names a flag alone, such as ${token.slice(0, token.indexOf('='))}, and ${JSON.stringify(token)} carries a value. Name the flag, and the restart takes its value with it.`);
    }
    if (owned(token)) refuseOwned(token, 'remove');
    if (spec.widening.ordered.some((one) => one.flag === token) && token.includes('=')) {
      throw new ArgRefused(`remove_args names a flag alone, and ${JSON.stringify(token)} carries a value.`);
    }
    if (remove.includes(token)) {
      throw new ArgRefused(`${token} is named twice in remove_args. Name it once.`);
    }
    remove.push(token);
  }
  const both = add.filter((one) => remove.includes(one.flag));
  if (both.length) {
    throw new ArgRefused(`${both.map((one) => one.flag).join(', ')} is named both to add and to remove, so the restart would not know what to do with it. Name it once.`);
  }
  return { add, remove };
}

/** The tokens a whole change puts on or takes off a line, for a sentence and for the model. */
function changeTokens(read: NormalizedArgs): { add: string[]; remove: string[] } {
  return { add: read.add.flatMap((one) => one.tokens), remove: read.remove };
}

/** The flags of a line, up to `--`, each alias under the name the harness entry's widening lists use. */
function canonical(spec: HarnessArguments, tokens: readonly string[]): string[] {
  const end = tokens.indexOf('--');
  return (end < 0 ? [...tokens] : tokens.slice(0, end)).map((token) => {
    const name = flagName(token);
    const real = name === undefined ? undefined : spec.aliases?.[name];
    return real === undefined ? token : `${real}${token.slice((name as string).length)}`;
  });
}

/** The value a repeated flag runs with: the harness takes the last one on its line. */
function lastValue(tokens: readonly string[], flag: string): string | undefined {
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const value = argValue(tokens.slice(index, index + 2), flag);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** The rank a line runs at, on the ladder its harness's modes share: the widest flag on it decides. */
function lineRank(spec: HarnessArguments, line: readonly string[]): number {
  const tokens = canonical(spec, line);
  let rank = spec.baseRank;
  // An ordered flag that is present decides the line's mode; one that is absent
  // leaves it at the default's rank, which is the harness's base rank.
  for (const one of spec.widening.ordered) {
    const value = lastValue(tokens, one.flag);
    const level = one.levels.find((entry) => entry.value === (value ?? one.default));
    // A value Bellwether does not know may ask more than it knows; it never counts as wider than one it knows.
    const at = level ? level.rank : 0;
    rank = value === undefined ? Math.max(rank, at) : at;
  }
  for (const one of spec.widening.flags) {
    if (carriesFlag(tokens, one.flag)) rank = Math.max(rank, one.rank);
  }
  for (const flag of spec.widening.lists) {
    if (flagValues(tokens, flag, true).length) rank = Math.max(rank, spec.baseRank + 1);
  }
  return rank;
}

/** Every widening flag a line carries, its ordered mode included even at the default, for a sentence about what a parent runs with. */
function lineSummary(spec: HarnessArguments, line: readonly string[]): string[] {
  const tokens = canonical(spec, line);
  const found: string[] = [];
  for (const one of spec.widening.ordered) {
    found.push(`${one.flag} ${lastValue(tokens, one.flag) ?? one.default}`);
  }
  found.push(...wideningsOf(spec, tokens));
  return [...new Set(found)];
}

/** What a line runs with that widens it, each in the words a person reads: the flag and, where it takes one, its value. */
function wideningsOf(spec: HarnessArguments, line: readonly string[]): string[] {
  const tokens = canonical(spec, line);
  const found: string[] = [];
  for (const one of spec.widening.flags) {
    if (carriesFlag(tokens, one.flag)) found.push(one.flag);
  }
  for (const one of spec.widening.ordered) {
    const value = lastValue(tokens, one.flag);
    if (value === undefined) continue;
    const level = one.levels.find((entry) => entry.value === value);
    if (level && level.rank > spec.baseRank) found.push(`${one.flag} ${value}`);
  }
  for (const flag of spec.widening.lists) {
    const values = flagValues(tokens, flag, true);
    if (values.length) found.push(`${flag} ${values.join(', ')}`);
  }
  return found;
}

/**
 * The widenings a change brings: the flags the line after carries wider than
 * the line before. A flag the line gains counts even when the line already
 * ran wider, because it is still a permission it did not have.
 */
export function wideningBetween(kind: string, was: readonly string[], now: readonly string[]): string[] {
  const spec = specOf(kind);
  if (!spec) return [];
  const before = canonical(spec, was);
  const after = canonical(spec, now);
  const grew: string[] = [];
  for (const one of spec.widening.flags) {
    if (carriesFlag(after, one.flag) && !carriesFlag(before, one.flag)) grew.push(one.flag);
  }
  const beforeRank = lineRank(spec, before);
  const afterRank = lineRank(spec, after);
  for (const one of spec.widening.ordered) {
    const value = lastValue(after, one.flag);
    const was = lastValue(before, one.flag);
    if (value === undefined) {
      if (was !== undefined && afterRank > beforeRank) grew.push(`${one.flag} ${one.default} again`);
      continue;
    }
    if (value === was) continue;
    const level = one.levels.find((entry) => entry.value === value);
    if ((level?.rank ?? 0) > beforeRank) grew.push(`${one.flag} ${value}`);
  }
  for (const flag of spec.widening.lists) {
    const had = flagValues(before, flag, true);
    for (const value of flagValues(after, flag, true)) if (!had.includes(value)) grew.push(`${flag} ${value}`);
  }
  return [...new Set(grew)];
}

/**
 * Why a parent's own line does not allow the widening its child's line would
 * carry after the change, or undefined when it does. A parent of a harness
 * that declares no widening flag asks nothing before it acts, so it limits
 * none. Otherwise the child's line may not run wider than the parent's, and
 * each flag that widens the child must already be on the parent's line.
 */
export function parentAllows(parent: { kind: string; line?: readonly string[] }, childKind: string, childBefore: readonly string[], childAfter: readonly string[], whose = "its parent's own"): string | undefined {
  const child = specOf(childKind);
  const parentSpec = specOf(parent.kind);
  if (!child || !parent.line || !parentSpec) return undefined;
  const widens = parentSpec.widening.ordered.length + parentSpec.widening.flags.length + parentSpec.widening.lists.length > 0;
  if (!widens) return undefined;
  const grew = wideningBetween(childKind, childBefore, childAfter);
  if (!grew.length) return undefined;
  const line = canonical(parentSpec, parent.line);
  const parentRank = lineRank(parentSpec, line);
  const childRank = lineRank(child, childAfter);
  if (childRank > parentRank) {
    const mine = lineSummary(parentSpec, line);
    return `${whose} launch line runs with ${mine.length ? mine.join(', ') : `no widening flag (rank ${parentRank})`}, and the child would run wider (rank ${childRank}) with ${grew.join(' and ')}`;
  }
  for (const one of child.widening.flags) {
    if (grew.includes(one.flag) && !carriesFlag(line, one.flag)) return `${whose} launch line does not carry ${one.flag}, so the parent cannot give it to the child`;
  }
  for (const flag of child.widening.lists) {
    if (grew.some((entry) => entry.startsWith(`${flag} `)) && !carriesFlag(line, flag)) return `${whose} launch line does not carry ${flag}, so the parent cannot give it to the child`;
  }
  return undefined;
}

/**
 * Why a spawn or a resume may not give a child these arguments, or undefined
 * when it may. It is the check a parent's widening restart runs: `before` is
 * the line the child would launch with without them, `after` the line with
 * them, and the spawning session's own line limits the difference.
 */
export function givenArgsRefusal(lead: string, spawner: { kind: string; line?: readonly string[] }, childKind: string, before: readonly string[], after: readonly string[]): string | undefined {
  const why = parentAllows(spawner, childKind, before, after, "this session's own");
  if (!why) return undefined;
  return `${lead} args would widen what it may do without asking (${wideningBetween(childKind, before, after).join(', ')}), and ${why}. Drop it from args, spawn from a session whose own line carries it, or ask the operator.`;
}

/**
 * Why a spawn or a resume may not merge these settings documents, each inline
 * JSON from the caller's `args`, or undefined when none widens. A permission
 * mode is judged against the spawning session's own line, as the flag is. A
 * rule, a directory or a skipped prompt has to come as its flag, where the
 * flag check applies. Every other key passes only as src/core/own-settings.ts
 * lists, and `own` reads the spawning session's settings only for a document
 * that needs them (issue #909). `what` names the document in the refusal.
 */
export function givenSettingsRefusal(lead: string, spawner: { kind: string; line?: readonly string[] }, childKind: string, documents: readonly string[], own: () => OwnSettings, what = 'the --settings document in args', flagged = true): string | undefined {
  const spec = specOf(childKind)?.settings;
  if (!spec) return undefined;
  const said = new Map<string, string>();
  const parsed = documents.map((text) => JSON.parse(text) as SettingsDocument);
  // A spawner of a harness with no such settings, such as pi, limits none, as for the flags.
  // A route has no flag to move a rule to, so its keys are judged against the spawner's settings like any other.
  const empty = (value: unknown): boolean => value === undefined || value === false || value === null || (Array.isArray(value) && !value.length);
  const byFlag = flagged ? spec.refused : [];
  const handled = new Set([spec.mode.key, ...byFlag.map(({ key }) => key), ...spec.refused.filter(({ key }) => parsed.every((document) => empty(settingAt(document, key)))).map(({ key }) => key)]);
  const guarded = specOf(spawner.kind)?.settings ? parsed.flatMap((document) => guardedKeys(document, handled)) : [];
  const read = guarded.length ? own() : undefined;
  if (read && 'unreadable' in read) {
    return `${lead} ${what} sets ${[...new Set(guarded)].join(', ')}, and Bellwether can't read this session's own settings to compare: ${read.unreadable}. Fix that, or drop these keys from the document.`;
  }
  const beyond = read ? [...new Set(parsed.flatMap((document) => widenedKeys(read.settings, document, handled)))] : [];
  for (const document of parsed) {
    const mode = settingAt(document, spec.mode.key);
    if (mode !== undefined && parentAllows(spawner, childKind, [], [spec.mode.flag, String(mode)])) {
      said.set(spec.mode.key, spec.mode.flag);
    }
    for (const { key, flag } of byFlag) {
      if (!empty(settingAt(document, key))) said.set(key, flag);
    }
  }
  if (!said.size && !beyond.length) return undefined;
  const keys = [...[...said].map(([key, flag]) => `${key} (pass ${flag} in args instead)`), ...beyond];
  const why = [
    ...(said.size ? ["A flag in args is checked against this session's own launch line."] : []),
    ...(beyond.length ? [`Bellwether passes on a key it knows to be harmless, or one that stays within this session's own settings, and ${beyond.join(', ')} is neither.`] : []),
  ];
  return `${lead} ${what} widens what it may do without asking, with ${keys.join(', ')}. ${why.join(' ')} Drop these keys from the document.`;
}

/** How the caller stands to the session a change is made for. */
export interface ArgWho {
  kind: 'self' | 'parent' | 'other';
  /** Who asks, as the record and doctor name them, such as `itself` or the parent's name. */
  who: string;
  /** A parent caller's own harness and launch line, for the limit it may not pass. */
  parent?: { kind: string; line?: readonly string[] };
  /** The operator's approval of a widening that waited on this card. */
  approved?: { card: string; at: string };
}

/** What a change decided: the plan the record keeps, and the tokens the launch line carries. */
export interface ArgDecision {
  /** The plan after the change, or the plan the record already had when the change waits on the operator's card. */
  plan: ArgPlan;
  /** The arguments the next launch line carries after the harness's own. */
  extra: string[];
  /** What the change adds, in the plan's form. */
  added: string[];
  /** The flags the change removes. */
  removed: string[];
  /** The arguments the line carries before the change, which the card a widening waits on shows. */
  current: readonly string[];
  /** What the change widens, as words; empty when it widens nothing. */
  widenings: string[];
  /** The change widens and waits on the operator's card: nothing was written, and the caller asks on a card. */
  needsApproval: boolean;
}

/**
 * Decide what a restart does to a session's launch arguments, and refuse what
 * cannot work before anything closes: an argument Bellwether owns, a flag the
 * line does not carry to remove, a widening the asking parent's own line does
 * not allow. A widening a self-restart (or a session that is not the parent)
 * asks for comes back as `needsApproval`, with the plan unchanged, until the
 * caller passes the operator's approval.
 */
export function decideArgs(subject: { kind: string; name: string; plan?: ArgPlan; argv?: readonly string[] }, change: ArgChange | undefined, who: ArgWho, at: string): ArgDecision {
  const kind = subject.kind;
  const plan = subject.plan ?? {};
  const spec = specOf(kind);
  const current = planTokens(kind, plan);
  if (!change || (!change.add?.length && !change.remove?.length)) {
    return { plan, extra: current, added: [], removed: [], current, widenings: [], needsApproval: false };
  }
  const read = readArgChange(kind, change);
  const values = spec?.values ?? [];
  const onTheLine = (flag: string): boolean => carriesFlag(current, flag) || (subject.argv !== undefined && carriesFlag(subject.argv, flag));
  const missing = read.remove.filter((flag) => !onTheLine(flag));
  if (missing.length) {
    throw new ArgRefused(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not on ${subject.name}'s launch line, so a restart has nothing to remove. Add the flag to change it, or drop the removal.`);
  }
  const addedFlags = new Set(read.add.map((one) => one.flag));
  const removed = [...new Set([...(plan.removed ?? []), ...read.remove])].filter((flag) => !addedFlags.has(flag));
  // A flag added again replaces what the plan added before, so the line holds it once.
  const added = [...withoutFlags(plan.added ?? [], addedFlags, values), ...read.add.flatMap((one) => one.tokens)];
  const next: ArgPlan = { ...plan };
  if (plan.spawn?.length) next.spawn = plan.spawn;
  if (added.length) next.added = added;
  else delete next.added;
  if (removed.length) next.removed = removed;
  else delete next.removed;
  // The line before the change is what the adapter reported the session running
  // with, or, when it reported none, what Bellwether's own record would launch.
  const before = subject.argv ?? current;
  const after = [...withoutFlags(before, new Set([...removed, ...addedFlags]), values), ...added];
  const widenings = wideningBetween(kind, before, after);
  // A directory already on the line is still asked about at every start, and only a
  // card answers Yes, so a session that names one for itself gets a card for it.
  const dirs = addedDirs(read.add.flatMap((one) => one.tokens));
  if (who.kind !== 'parent' && dirs.length && !widenings.some((one) => one.startsWith('--add-dir '))) widenings.push(`--add-dir ${dirs.join(', ')}`);
  if (widenings.length && !who.approved) {
    if (who.kind === 'parent') {
      const refused = who.parent ? parentAllows(who.parent, kind, before, after) : undefined;
      if (refused) {
        throw new ArgRefused(`${subject.name} was not restarted with ${tokensText(read.add.flatMap((one) => one.tokens))}: ${refused}. Run the restart from a session whose own line carries it, or ask the operator.`);
      }
    } else {
      return { plan, extra: current, added: [], removed: [], current: before, widenings, needsApproval: true };
    }
  }
  const changeTokensNow = changeTokens(read);
  const record = { at, by: who.kind, who: who.who, ...(changeTokensNow.add.length ? { add: changeTokensNow.add } : {}), ...(changeTokensNow.remove.length ? { remove: changeTokensNow.remove } : {}), widening: widenings.length > 0, ...(who.approved ? { approved: who.approved } : {}) };
  next.changes = [...(plan.changes ?? []), record];
  return { plan: next, extra: planTokens(kind, next), added: read.add.flatMap((one) => one.tokens), removed: read.remove, current: before, widenings, needsApproval: false };
}

/**
 * What a tool or a command asked a restart to add and remove, from its two
 * arguments, or undefined when it named neither. A list this rejects is
 * refused before any record is written.
 */
export function checkArgChange(add: unknown, remove: unknown): ArgChange | undefined {
  const list = (value: unknown, name: string): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
      throw new Error(`${name} takes a list of arguments, such as ["--permission-mode", "bypassPermissions"] or ["--permission-mode=bypassPermissions"].`);
    }
    const out: string[] = [];
    for (const entry of value as string[]) {
      const trimmed = entry.trim();
      if (!trimmed) throw new Error(`${name} names an empty argument. Name an argument the harness reads, such as --permission-mode, or drop it.`);
      out.push(trimmed);
    }
    return out.length ? out : undefined;
  };
  const added = list(add, 'add_args');
  const removed = list(remove, 'remove_args');
  if (!added && !removed) return undefined;
  return { ...(added ? { add: added } : {}), ...(removed ? { remove: removed } : {}) };
}

/** The arguments a spawn or a resume gave, less each flag another field of the record carries, for `argPlan.spawn`. */
export function spawnBase(kind: string, args: readonly string[] | undefined): string[] {
  if (!args?.length) return [];
  const spec = specOf(kind);
  if (!spec) return [...args];
  const owned = new Set(Object.keys(spec.owned));
  return withoutFlags(args, owned, spec.values);
}

/**
 * The values of the flag at `index`, and where its arguments end. A flag that
 * takes a list, as --mcp-config does, takes every value up to the next flag.
 */
function givenValues(args: readonly string[], index: number, list: boolean): { values: string[]; end: number } {
  const token = args[index] as string;
  const eq = token.startsWith('--') ? token.indexOf('=') : -1;
  const values = eq > 0 ? [token.slice(eq + 1)] : [];
  let end = index;
  while (eq < 0 && end + 1 < args.length && !(args[end + 1] as string).startsWith('-') && (list || values.length === 0)) values.push(args[(end += 1)] as string);
  return { values, end };
}

/** Why a config among a flag's values cannot go on the line, as a sentence, or undefined. */
function configRefusal(name: string, values: readonly string[], lead: string, replaces: (config: string) => string | undefined): string | undefined {
  for (const value of values) {
    const why = replaces(value);
    if (why) return `${lead} ${name} ${why}. A route's harnessArgs is where another server goes.`;
  }
  return undefined;
}

/** Why a spawn refuses one of its arguments, or undefined when it passes them all. */
export function spawnArgsRefusal(kind: string, args: readonly string[] | undefined, lead: string, replaces: (config: string) => string | undefined): string | undefined {
  const spec = specOf(kind);
  const list = args ?? [];
  for (let index = 0; index < list.length; index += 1) {
    const token = list[index] as string;
    if (token === '--') break;
    const name = flagName(token);
    if (name === undefined) continue;
    const instead = spec?.spawnRefused?.[name];
    if (instead !== undefined) return `${lead} ${name} is not a flag a spawn passes: ${instead}.`;
    if (spec?.resume?.[name] !== 'servers') continue;
    const why = configRefusal(name, givenValues(list, index, true).values, lead, replaces);
    if (why) return why;
  }
  return undefined;
}

/** A resume's `args`, sorted by what Bellwether can do with each. */
export interface ResumeArgs {
  /** The caller's own flags, which the plan keeps. */
  args: string[];
  /** Bellwether's flags that go on this launch as given. A later restart or resume does not keep them, as after a spawn. */
  applied: string[];
}

/**
 * Sort a resume's arguments so that none is dropped in silence: a flag
 * Bellwether owns goes on the line or is refused by name.
 * `replaces` says why an MCP config would take the place of Bellwether's server,
 * or could, and is undefined when it cannot.
 */
export function resumeOwnedArgs(kind: string, args: readonly string[], lead: string, replaces: (config: string) => string | undefined): ResumeArgs {
  const spec = specOf(kind);
  const out: ResumeArgs = { args: [], applied: [] };
  if (!spec) return { ...out, args: [...args] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] as string;
    if (token === '--') {
      out.args.push(...args.slice(index));
      break;
    }
    const name = flagName(token);
    const instead = name === undefined ? undefined : spec.owned[name];
    if (name === undefined || instead === undefined) {
      out.args.push(token);
      if (name !== undefined && !token.includes('=') && spec.values.includes(name) && index + 1 < args.length) out.args.push(args[(index += 1)] as string);
      continue;
    }
    const way = spec.resume?.[name];
    if (!way) {
      const then = instead.startsWith('use add_channels') ? `once it runs, call agent_restart and ${instead}` : instead;
      throw new ArgRefused(`${lead} ${name} is Bellwether's own on a resume: ${then}.`);
    }
    const { values, end } = givenValues(args, index, way === 'servers');
    const tokens = args.slice(index, end + 1);
    index = end;
    if (!values.length || !values[0]) throw new ArgRefused(`${lead} ${name} takes a value, and args names none after it.`);
    if (way === 'servers') {
      const why = configRefusal(name, values, lead, replaces);
      if (why) throw new ArgRefused(why);
    }
    out.applied.push(...tokens);
  }
  return out;
}

/**
 * The plan of a child that resumes with more arguments. A flag that an earlier
 * restart removed comes back, and one that a restart added goes after that
 * restart's value, so the plan never filters out what this resume names.
 */
export function resumedPlan(kind: string, previous: ArgPlan | undefined, args: readonly string[]): ArgPlan | undefined {
  const given = spawnBase(kind, args);
  if (!given.length) return previous;
  const values = specOf(kind)?.values ?? [];
  const names = new Set(given.map(flagName).filter((name): name is string => name !== undefined));
  const added = previous?.added ?? [];
  const inAdded = new Set(added.map(flagName).filter((name): name is string => name !== undefined && names.has(name)));
  const back = new Set((previous?.removed ?? []).filter((name) => names.has(name)));
  const after = inAdded.size ? withoutFlags(given, new Set([...names].filter((name) => !inAdded.has(name))), values) : [];
  const spawn = [...withoutFlags(previous?.spawn ?? [], back, values), ...withoutFlags(given, inAdded, values)];
  const removed = (previous?.removed ?? []).filter((name) => !back.has(name));
  const plan: ArgPlan = { ...(previous ?? {}), spawn, ...(added.length || after.length ? { added: [...added, ...after] } : {}) };
  if (removed.length) plan.removed = removed;
  else delete plan.removed;
  return plan;
}

/** The plan a spawn or a resume writes when its caller gave arguments. */
export function spawnPlan(kind: string, args: readonly string[] | undefined, previous?: ArgPlan): ArgPlan | undefined {
  const spawn = spawnBase(kind, args);
  if (!spawn.length) return previous;
  return { ...(previous ?? {}), spawn };
}

/** What a restart changed about a session's arguments, in the words a reply carries. */
export function argWords(decision: Pick<ArgDecision, 'added' | 'removed' | 'widenings'>): string {
  const added = decision.added.length ? `added ${tokensText(decision.added)}` : '';
  const removed = decision.removed.length ? `removed ${decision.removed.join(', ')}` : '';
  const said = added && removed ? `${added} and ${removed}` : added || removed;
  if (!said) return '';
  const wide = decision.widenings.length ? ` That widens the session (${decision.widenings.join(', ')}).` : '';
  return ` The launch arguments changed: ${said}.${wide}`;
}

/** One line for each child whose launch arguments differ from what it was spawned with, for agent_list. */
export function describeLaunchArgs(children: readonly { name: string; argPlan?: ArgPlan }[]): string[] {
  const lines: string[] = [];
  for (const child of children) {
    const plan = child.argPlan;
    const added = plan?.added ?? [];
    const removed = plan?.removed ?? [];
    if (!added.length && !removed.length) continue;
    const parts = [...(added.length ? [`added ${tokensText(added)}`] : []), ...(removed.length ? [`removed ${removed.join(', ')}`] : [])];
    lines.push(`${child.name}: launch args: ${parts.join('; ')}.`);
  }
  return lines;
}

/** The widening flags on a plan's line that restarts added, with the newest change that added one. */
export function addedWidenings(kind: string, plan: ArgPlan | undefined): { flags: string[]; by: ArgChangeRecord | undefined }[] {
  const spec = specOf(kind);
  if (!spec || !plan) return [];
  const spawn = wideningsOf(spec, planTokens(kind, { spawn: plan.spawn ?? [] }));
  const now = wideningsOf(spec, planTokens(kind, plan));
  const added = now.filter((one) => !spawn.includes(one));
  if (!added.length) return [];
  const last = (plan.changes ?? []).filter((change) => change.add?.length).at(-1);
  return [{ flags: added, by: last }];
}

/**
 * Doctor's lines for the sessions whose launch arguments a restart changed:
 * an `info` line for each, and a `warn` line for each live session that runs
 * with a widening flag a restart added, naming who granted it and when.
 */
export function launchArgsDoctorLines(parents: readonly { id: string; name?: string; kind?: string; argPlan?: ArgPlan; exitedAt?: string; children: readonly { name: string; kind: string; argPlan?: ArgPlan; exitedAt?: string }[] }[]): string[] {
  const lines: string[] = [];
  const one = (who: string, kind: string, plan: ArgPlan | undefined, live: boolean): void => {
    if (!plan) return;
    const added = plan.added ?? [];
    const removed = plan?.removed ?? [];
    if (added.length || removed.length) {
      const parts = [...(added.length ? [`added ${tokensText(added)}`] : []), ...(removed.length ? [`removed ${removed.join(', ')}`] : [])];
      lines.push(`info  launch args: ${who} starts with ${parts.join(' and ')}, which a restart changed from what it was spawned with.`);
    }
    if (!live || !kind) return;
    for (const { flags, by } of addedWidenings(kind, plan)) {
      const granted = by?.approved ? `which the operator approved on card ${by.approved.card} at ${by.approved.at}, after ${by.who} asked at ${by.at}` : by ? `which ${by.who} asked for at ${by.at}` : 'which a restart added';
      lines.push(`warn  launch args: ${who} runs with ${flags.join(' and ')}, ${granted}.`);
    }
  };
  for (const parent of parents) {
    one(parent.name ? `${parent.name}` : `session ${parent.id}`, parent.kind ?? '', parent.argPlan, !parent.exitedAt);
    for (const child of parent.children) one(`${child.name} (child of ${parent.id})`, child.kind, child.argPlan, !child.exitedAt);
  }
  return lines;
}
