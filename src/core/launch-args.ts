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
// that follows it on the line, and `--add-dir` takes every word up to the next
// flag. The harness entry declares which flags do, so a removal takes the flag
// and all its values together, in the `--flag value` and the `--flag=value`
// forms alike. A flag the entry does not declare, with a word after it, is
// refused, because that word may be its value. An add that names a flag the
// line already carries replaces it.
//
// A restart is agnostic to what the flags mean. Whoever asks, the session
// itself, its parent or another session, the restart puts the line together
// and runs it: the harness that calls Bellwether has full authority, and the
// running harness keeps its own permission prompts. The record keeps each
// change, with who asked and what it added and removed, and nothing else
// about permissions.
import { createHash } from 'node:crypto';
import { readSettingsDocument, type SettingsDocument } from './claude-hooks.ts';
import { requireHarness } from './harnesses/index.ts';
import type { HarnessArguments } from './harnesses/types.ts';
import { serversRefusal } from './tool-source.ts';
import type { ArgChange, ArgPlan } from './types.ts';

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

/** What the filter reads of a harness entry: which flags take a value, and which take a list. */
type FlagValues = Pick<HarnessArguments, 'values' | 'lists'>;

/**
 * Where the flag at `index` ends, its values included: one value for a flag
 * that takes one, and every word up to the next flag for one that takes a
 * list. The `--flag=value` form ends with its own token.
 */
function flagEnd(tokens: readonly string[], index: number, spec: FlagValues): number {
  const token = tokens[index] as string;
  if (token.startsWith('--') && token.includes('=')) return index;
  if (!spec.values.includes(token) || index + 1 >= tokens.length) return index;
  let end = index + 1;
  if (spec.lists?.includes(token)) while (end + 1 < tokens.length && !(tokens[end + 1] as string).startsWith('-')) end += 1;
  return end;
}

/** The tokens of one line with these flags taken out, each with all its values. Everything after `--` stays as it is. */
export function withoutFlags(tokens: readonly string[], flags: ReadonlySet<string>, spec: FlagValues): string[] {
  const out: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (token === '--') return [...out, ...tokens.slice(index)];
    const name = flagName(token);
    if (name === undefined) {
      out.push(token);
      continue;
    }
    const end = flagEnd(tokens, index, spec);
    if (!flags.has(name)) out.push(...tokens.slice(index, end + 1));
    index = end;
  }
  return out;
}

/**
 * The word after one of these flags that may or may not be its value: the
 * harness entry does not say the flag takes one. Taking the flag alone could
 * leave its value as a bare argument, which a harness reads as a prompt.
 */
function uncountedValue(tokens: readonly string[], flags: ReadonlySet<string>, spec: FlagValues): { flag: string; word: string } | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (token === '--') return undefined;
    if (flagName(token) === undefined) continue;
    const next = tokens[index + 1];
    if (flags.has(token) && !spec.values.includes(token) && next !== undefined && !next.startsWith('-')) return { flag: token, word: next };
    index = flagEnd(tokens, index, spec);
  }
  return undefined;
}

/** Refuse, by name, to take one of these flags off tokens when its values cannot be counted. */
function refuseUncounted(tokens: readonly string[], flags: ReadonlySet<string>, spec: FlagValues, words: { lead?: string; where: string; instead: string }): void {
  const found = uncountedValue(tokens, flags, spec);
  if (!found) return;
  throw new ArgRefused(`${words.lead ? `${words.lead} ` : ''}${found.flag} is followed by ${JSON.stringify(found.word)} ${words.where}, and Bellwether does not know whether that word is its value, so taking ${found.flag} off could leave the word behind as a prompt. ${words.instead}`);
}

/** These flags of one line, each with all its values, and nothing else of the line. */
function onlyFlags(tokens: readonly string[], flags: ReadonlySet<string>, spec: FlagValues): string[] {
  const out: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (token === '--') break;
    const name = flagName(token);
    if (name === undefined) continue;
    const end = flagEnd(tokens, index, spec);
    if (flags.has(name)) out.push(...tokens.slice(index, end + 1));
    index = end;
  }
  return out;
}

/** Two lines as one: the flags of both, then the `--` that ends them and the words after it, so no flag lands among those words. */
export function joinArgs(first: readonly string[], second: readonly string[]): string[] {
  const split = (tokens: readonly string[]): { flags: readonly string[]; words: readonly string[] } => {
    const at = tokens.indexOf('--');
    return at < 0 ? { flags: tokens, words: [] } : { flags: tokens.slice(0, at), words: tokens.slice(at + 1) };
  };
  const [one, two] = [split(first), split(second)];
  const words = [...one.words, ...two.words];
  return [...one.flags, ...two.flags, ...(words.length ? ['--', ...words] : [])];
}

/**
 * A line's arguments for the daemon log, with each inline JSON document a
 * caller supplied replaced by its byte length and a hash. A settings document
 * or an MCP config can carry variables and secrets, and the log is a file that
 * gets copied into bug reports: the plan may keep the document, the log never
 * does.
 */
export function auditArgs(args: readonly string[]): string {
  const hidden = (value: string): string => `<inline document, ${Buffer.byteLength(value)} bytes, sha256 ${createHash('sha256').update(value).digest('hex').slice(0, 12)}>`;
  const words = args.map((token) => {
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    if (eq > 0 && token.slice(eq + 1).trimStart().startsWith('{')) return `${token.slice(0, eq)} ${hidden(token.slice(eq + 1))}`;
    return token.trimStart().startsWith('{') ? hidden(token) : token;
  });
  return words.length ? words.join(' ') : 'none';
}

/**
 * Whether a line brings a startup question that can come after the channel
 * confirmation: a directory `--add-dir` names, or Bypass Permissions mode.
 */
export function asksLate(tokens: readonly string[]): boolean {
  return addedDirs(tokens).length > 0 || carriesFlag(tokens, '--dangerously-skip-permissions') || tokens.some((token, index) => token === '--permission-mode=bypassPermissions' || (token === '--permission-mode' && tokens[index + 1] === 'bypassPermissions'));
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
  const spec = specOf(kind) ?? { values: [] };
  const spawn = plan.spawn ?? [];
  const added = plan.added ?? [];
  const removed = plan.removed ?? [];
  const replaced = new Set(added.map(flagName).filter((name): name is string => name !== undefined));
  const dropped = new Set([...removed, ...replaced]);
  return joinArgs(withoutFlags(spawn, dropped, spec), added);
}

/** A --settings value as inline JSON, or the refusal that says why it cannot be read. */
function inlineSettings(value: string): string {
  try {
    return JSON.stringify(readSettingsDocument(value, 'add_args'));
  } catch (error) {
    throw new ArgRefused(`${(error as Error).message.replace(/^route /, '').replace(/\.$/, '')}. Pass a readable JSON object, or drop it from add_args.`);
  }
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
 * flag without its value, a value where a removal names a flag, a settings
 * document that cannot be read, a config of MCP servers that would replace
 * Bellwether's own, or a flag both added and removed.
 */
export function readArgChange(kind: string, change: ArgChange, where: { host?: string | undefined; cwd?: string | undefined } = {}): NormalizedArgs {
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
    // A settings document is read here, where the caller named it, and the
    // plan keeps it as inline JSON, so every later launch, on this machine or
    // another, merges the same document into the child's own settings file.
    if (flag === '--settings' && value !== undefined && harness.launchSettings === true) value = inlineSettings(value);
    // A config of MCP servers goes beside Bellwether's own, unless a server in it would take that one's place.
    if (value !== undefined && spec.resume?.[flag] === 'servers') {
      const why = serversRefusal(value, where);
      if (why) throw new ArgRefused(`${flag} ${why}. Pass a config Bellwether can read whose servers have names of their own, or drop it.`);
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

/** How the caller stands to the session a change is made for, for the record of who asked. */
export interface ArgWho {
  kind: 'self' | 'parent' | 'other';
  /** Who asks, as the record and doctor name them, such as `itself` or the parent's name. */
  who: string;
}

/** What a change decided: the plan the record keeps, and the tokens the launch line carries. */
export interface ArgDecision {
  /** The plan after the change. */
  plan: ArgPlan;
  /** The arguments the next launch line carries after the harness's own. */
  extra: string[];
  /** What the change adds, in the plan's form. */
  added: string[];
  /** The flags the change removes. */
  removed: string[];
}

/**
 * Decide what a restart does to a session's launch arguments, and refuse only
 * what cannot work as a launch before anything closes: an argument Bellwether
 * owns, or a flag the line does not carry to remove. Whatever the flags allow
 * the session, the change runs.
 */
export function decideArgs(subject: { kind: string; name: string; plan?: ArgPlan; argv?: readonly string[]; host?: string; cwd?: string }, change: ArgChange | undefined, who: ArgWho, at: string): ArgDecision {
  const kind = subject.kind;
  const plan = subject.plan ?? {};
  const spec = specOf(kind) ?? { values: [] };
  const current = planTokens(kind, plan);
  if (!change || (!change.add?.length && !change.remove?.length)) {
    return { plan, extra: current, added: [], removed: [] };
  }
  const read = readArgChange(kind, change, { host: subject.host, cwd: subject.cwd });
  const onTheLine = (flag: string): boolean => carriesFlag(current, flag) || (subject.argv !== undefined && carriesFlag(subject.argv, flag));
  const missing = read.remove.filter((flag) => !onTheLine(flag));
  if (missing.length) {
    throw new ArgRefused(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not on ${subject.name}'s launch line, so a restart has nothing to remove. Add the flag to change it, or drop the removal.`);
  }
  const addedFlags = new Set(read.add.map((one) => one.flag));
  refuseUncounted(current, new Set([...addedFlags, ...read.remove]), spec, { where: `on ${subject.name}'s launch line`, instead: 'Start the session again with the arguments it should have.' });
  const removed = [...new Set([...(plan.removed ?? []), ...read.remove])].filter((flag) => !addedFlags.has(flag));
  // A flag added again replaces what the plan added before, so the line holds it once,
  // and a flag removed now goes from what an earlier restart added as well as from the spawn's.
  const added = [...withoutFlags(plan.added ?? [], new Set([...addedFlags, ...read.remove]), spec), ...read.add.flatMap((one) => one.tokens)];
  const next: ArgPlan = { ...plan };
  if (plan.spawn?.length) next.spawn = plan.spawn;
  if (added.length) next.added = added;
  else delete next.added;
  if (removed.length) next.removed = removed;
  else delete next.removed;
  const changeTokensNow = changeTokens(read);
  const record = { at, by: who.kind, who: who.who, ...(changeTokensNow.add.length ? { add: changeTokensNow.add } : {}), ...(changeTokensNow.remove.length ? { remove: changeTokensNow.remove } : {}) };
  next.changes = [...(plan.changes ?? []), record];
  return { plan: next, extra: planTokens(kind, next), added: read.add.flatMap((one) => one.tokens), removed: read.remove };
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
  return withoutFlags(args, owned, spec);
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
    if (why) return `${lead} ${name} ${why}. Pass a config Bellwether can read whose servers have names of their own, or drop it.`;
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
    // A config of MCP servers goes beside Bellwether's own, unless a server in it would take that one's place.
    if (name !== undefined && instead === undefined && spec.resume?.[name] === 'servers') {
      const { values, end } = givenValues(args, index, true);
      const why = configRefusal(name, values, lead, replaces);
      if (why) throw new ArgRefused(why);
      out.args.push(...args.slice(index, end + 1));
      index = end;
      continue;
    }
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
 * restart's value, so the plan never filters out what this resume names. Both
 * take a flag off a line, so one whose values cannot be counted is refused, in
 * a sentence that begins with `lead`.
 */
export function resumedPlan(kind: string, previous: ArgPlan | undefined, args: readonly string[], lead: string): ArgPlan | undefined {
  const given = spawnBase(kind, args);
  if (!given.length) return previous;
  const spec = specOf(kind) ?? { values: [] };
  const names = new Set(given.map(flagName).filter((name): name is string => name !== undefined));
  const added = previous?.added ?? [];
  const inAdded = new Set(added.map(flagName).filter((name): name is string => name !== undefined && names.has(name)));
  const back = new Set((previous?.removed ?? []).filter((name) => names.has(name)));
  refuseUncounted(given, inAdded, spec, { lead, where: 'in args', instead: 'Pass the flag and its value as one --flag=value entry, or drop it from args.' });
  refuseUncounted(previous?.spawn ?? [], back, spec, { lead, where: 'in the arguments its spawn gave', instead: 'Drop the flag from args.' });
  const after = onlyFlags(given, inAdded, spec);
  const spawn = joinArgs(withoutFlags(previous?.spawn ?? [], back, spec), withoutFlags(given, inAdded, spec));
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
export function argWords(decision: Pick<ArgDecision, 'added' | 'removed'>): string {
  const added = decision.added.length ? `added ${tokensText(decision.added)}` : '';
  const removed = decision.removed.length ? `removed ${decision.removed.join(', ')}` : '';
  const said = added && removed ? `${added} and ${removed}` : added || removed;
  if (!said) return '';
  return ` The launch arguments changed: ${said}.`;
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

/** Doctor's `info` line for each session whose launch arguments a restart changed. */
export function launchArgsDoctorLines(parents: readonly { id: string; name?: string; argPlan?: ArgPlan; children: readonly { name: string; argPlan?: ArgPlan }[] }[]): string[] {
  const lines: string[] = [];
  const one = (who: string, plan: ArgPlan | undefined): void => {
    if (!plan) return;
    const added = plan.added ?? [];
    const removed = plan?.removed ?? [];
    if (added.length || removed.length) {
      const parts = [...(added.length ? [`added ${tokensText(added)}`] : []), ...(removed.length ? [`removed ${removed.join(', ')}`] : [])];
      lines.push(`info  launch args: ${who} starts with ${parts.join(' and ')}, which a restart changed from what it was spawned with.`);
    }
  };
  for (const parent of parents) {
    one(parent.name ? `${parent.name}` : `session ${parent.id}`, parent.argPlan);
    for (const child of parent.children) one(`${child.name} (child of ${parent.id})`, child.argPlan);
  }
  return lines;
}
