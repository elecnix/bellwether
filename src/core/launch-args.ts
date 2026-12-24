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
// A removal names a flag together with its value, as `--effort high`, and
// takes exactly those words off, so it needs no list of what each flag takes
// (issue #924). A removal can also name the flag alone. The harness entry then
// says how many values go with it: one, or every word up to the next flag. A
// flag the entry does not declare, with a word after it, is refused, because
// that word may be its value, and a harness reads a word left behind as a
// prompt. Every refusal shows the words on the line and the request that
// works. The `--flag value` and `--flag=value` forms name the same argument,
// and the plan keeps each one in the form it was given, unless the harness
// entry says the harness doesn't read `--flag=value`. Then the plan and every
// launch line hold a flag that the entry declares and its value as two words
// (`splitFlags`, issue #933).
//
// An add that names a flag the line already carries replaces it. A resume
// replaces it too, unless the harness entry says the flag repeats.
//
// A restart is agnostic to what the flags mean. Whoever asks, the session
// itself, its parent or another session, the restart puts the line together
// and runs it: the harness that calls Bellwether has full authority, and the
// running harness keeps its own permission prompts. The record keeps each
// change, with who asked and what it added and removed, and nothing else
// about permissions.
import { createHash } from 'node:crypto';
import { flagName, splitFlags } from './args.ts';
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

function specOf(kind: string): HarnessArguments | undefined {
  return requireHarness(kind).arguments;
}

/** What the filter reads of a harness entry: which flags take a value, and which take a list. */
type FlagValues = Pick<HarnessArguments, 'values' | 'lists'>;

/** What a change to a plan reads of a harness entry. */
type LineSpec = FlagValues & Pick<HarnessArguments, 'repeats' | 'removalNotes'>;

/** A line's arguments in the form this harness reads (`splitFlags`). */
export function harnessWords(kind: string, tokens: readonly string[]): string[] {
  return splitFlags(tokens, specOf(kind));
}

/** A plan with its arguments in the form this harness reads. The same plan comes back when nothing changes. */
function harnessPlan(kind: string, plan: ArgPlan): ArgPlan {
  const spawn = plan.spawn && harnessWords(kind, plan.spawn);
  const added = plan.added && harnessWords(kind, plan.added);
  if (spawn?.length === plan.spawn?.length && added?.length === plan.added?.length) return plan;
  return { ...plan, ...(spawn ? { spawn } : {}), ...(added ? { added } : {}) };
}

/** How to pass a flag and its value in add_args, in a form that this harness reads and Bellwether takes. */
function addRequest(spec: HarnessArguments, flag: string, value: string): string {
  const twoEntries = !flag.startsWith('--') || (spec.readsEquals === false && spec.values.includes(flag));
  return twoEntries ? `pass ${flag} and ${value} as two entries` : `pass it as one entry, ${flag}=${value}`;
}

/** Whether a token is a word that no flag of its own explains, so a harness could read it as a prompt. */
function bareWord(token: string | undefined): token is string {
  return token !== undefined && token !== '--' && flagName(token) === undefined;
}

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
  if (spec.lists?.includes(token)) while (bareWord(tokens[end + 1])) end += 1;
  return end;
}

/** The flags that a line names, up to the `--` that ends them. A value that looks like a flag is not one. */
function flagNames(tokens: readonly string[], spec: FlagValues): string[] {
  const names = new Set<string>();
  for (let index = 0; index < tokens.length && tokens[index] !== '--'; index += 1) {
    const name = flagName(tokens[index] as string);
    if (name === undefined) continue;
    names.add(name);
    index = flagEnd(tokens, index, spec);
  }
  return [...names];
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

/** One argument of a line: a flag and every word that is, or may be, its value. */
interface FlagWords {
  flag: string;
  words: string[];
  /** Whether the harness entry does not say that the words after the flag are its values. */
  inDoubt: boolean;
}

/** Each argument that names one of these flags, in the order of the line, up to the `--` that ends the flags. */
function flagWords(tokens: readonly string[], flags: ReadonlySet<string>, spec: FlagValues): FlagWords[] {
  const out: FlagWords[] = [];
  for (let index = 0; index < tokens.length && tokens[index] !== '--'; index += 1) {
    const flag = flagName(tokens[index] as string);
    if (flag === undefined) continue;
    const { end, inDoubt } = wordsEnd(tokens, index, spec);
    if (flags.has(flag)) out.push({ flag, words: tokens.slice(index, end + 1), inDoubt });
    index = end;
  }
  return out;
}

/** Where the words that are, or may be, the value of the flag at `index` end. */
function wordsEnd(tokens: readonly string[], index: number, spec: FlagValues): { end: number; inDoubt: boolean } {
  const token = tokens[index] as string;
  let end = flagEnd(tokens, index, spec);
  const known = spec.values.includes(token) || flagName(token) !== token;
  if (!known) while (bareWord(tokens[end + 1])) end += 1;
  return { end, inDoubt: !known && end > index };
}

/** Words as a person reads them and names them in a removal. An empty word shows as two quotes. */
function wordsText(words: readonly string[]): string {
  return words.map((word) => (word.trim() ? word : '""')).join(' ').trim();
}

/** The flag that a removal names, whether alone or with its value. */
function removedFlag(asked: string): string {
  const first = asked.split(/\s/, 1)[0] as string;
  return flagName(first) ?? first;
}

/** Whether a removal names a flag together with its value, as `--effort high` or `--effort=high`. */
function namesValue(asked: string): boolean {
  return removedFlag(asked) !== asked;
}

/** An argument's words in one spelling, so `--effort=high` and `--effort high` compare equal. */
function oneSpelling(text: string): string {
  const flag = removedFlag(text);
  return text.startsWith(`${flag}=`) ? `${flag} ${wordsText([text.slice(flag.length + 1)])}` : text;
}

/**
 * One line less every argument whose words are exactly these, and whether it
 * held any. An argument that goes on past these words stays whole, because the
 * rest of it would run as a prompt.
 */
function withoutWords(tokens: readonly string[], asked: string, spec: FlagValues): { rest: string[]; found: boolean } {
  const wanted = oneSpelling(asked);
  const flag = removedFlag(asked);
  const stop = tokens.includes('--') ? tokens.indexOf('--') : tokens.length;
  const rest: string[] = [];
  let found = false;
  for (let index = 0; index < stop; index += 1) {
    const name = flagName(tokens[index] as string);
    if (name === undefined) {
      rest.push(tokens[index] as string);
      continue;
    }
    const { end } = wordsEnd(tokens, index, spec);
    let last = end;
    if (name === flag) while (last < stop && oneSpelling(wordsText(tokens.slice(index, last + 1))) !== wanted) last += 1;
    // Words that reach into the next argument count only when nothing of that argument stays behind.
    if (name === flag && last < stop && (last === end || !bareWord(tokens[last + 1]))) {
      found = true;
      index = last;
      continue;
    }
    rest.push(...tokens.slice(index, end + 1));
    index = end;
  }
  return { rest: [...rest, ...tokens.slice(stop)], found };
}

/** A word as a shell reads it back unchanged. */
function shellQuoted(text: string): string {
  return /["$`\\!]/.test(text) ? `'${text.replaceAll("'", "'\\''")}'` : `"${text}"`;
}

/** The request that takes exactly these arguments off a line, from a tool call and from a shell. */
function removalRequest(texts: readonly string[]): string {
  const each = [...new Set(texts)];
  return `remove_args ${JSON.stringify(each)}, or from a shell ${each.map((text) => `--remove-arg=${shellQuoted(text)}`).join(' ')}`;
}

/** Every argument of a line that names a flag of which some value is in doubt, or undefined when each value can be counted. */
function uncounted(tokens: readonly string[], flags: ReadonlySet<string>, spec: FlagValues): { flags: string; texts: string[] } | undefined {
  const found = flagWords(tokens, flags, spec);
  const doubtful = new Set(found.filter((one) => one.inDoubt).map((one) => one.flag));
  if (!doubtful.size) return undefined;
  return { flags: [...doubtful].join(', '), texts: found.filter((one) => doubtful.has(one.flag)).map((one) => wordsText(one.words)) };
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

/** The part of a line that holds flags, ahead of the `--` that ends them. */
function beforeEnd(tokens: readonly string[]): readonly string[] {
  return tokens.includes('--') ? tokens.slice(0, tokens.indexOf('--')) : tokens;
}

/** What a plan leaves of the spawn's arguments, less each flag a restart took off or replaced. */
function spawnLeft(plan: ArgPlan, spec: FlagValues): string[] {
  return withoutFlags(plan.spawn ?? [], new Set([...(plan.removed ?? []), ...flagNames(plan.added ?? [], spec)]), spec);
}

/** The arguments a plan puts on the launch line, after the harness's own: the spawn's, less what a restart took off or replaced, then what one added. */
export function planTokens(kind: string, plan: ArgPlan | undefined): string[] {
  if (!plan) return [];
  const spec = specOf(kind) ?? { values: [] };
  const read = harnessPlan(kind, plan);
  return joinArgs(spawnLeft(read, spec), read.added ?? []);
}

/**
 * The plan as it crosses to the daemon on a child's machine. What a restart
 * added or removed crosses as the finished line, in `spawn`, which every
 * daemon launches word for word. An older daemon would work the line out from
 * its own list of flags, where a flag it lacks loses its name and leaves its
 * value behind as a prompt. It also drops an added word that repeats.
 */
export function crossingPlan(kind: string, plan: ArgPlan): ArgPlan {
  if (!plan.added?.length && !plan.removed?.length) return plan;
  return { spawn: planTokens(kind, plan), ...(plan.changes ? { changes: plan.changes } : {}) };
}

/** A --settings value as inline JSON, or the refusal that says why it cannot be read. */
function inlineSettings(value: string): string {
  try {
    return JSON.stringify(readSettingsDocument(value, 'add_args'));
  } catch (error) {
    throw new ArgRefused(`${(error as Error).message.replace(/^route /, '').replace(/\.$/, '')}. Pass a readable JSON object, or drop it from add_args.`);
  }
}

/** Arguments as a person reads them, in the form the plan holds. */
function tokensText(tokens: readonly string[]): string {
  return tokens.join(' ');
}

/** The arguments a change adds and removes, in the form a plan and a record keep: each added flag once with its value, each removal a flag alone or the words of one argument. */
export interface NormalizedArgs {
  add: { flag: string; tokens: string[] }[];
  remove: string[];
}

/**
 * Read what a change asks for, refusing what needs a sentence before anything
 * is written: an argument that is no flag, a flag Bellwether owns, a value
 * flag without its value, a value apart from the flag it belongs to, a settings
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
    if (flagName(token) === undefined || token === '--') {
      const before = add.at(-1);
      const joined = before?.tokens.length === 1 && before.flag.startsWith('--') && before.tokens[0] === before.flag ? ` If it is the value of ${before.flag}, ${addRequest(spec, before.flag, token)}.` : '';
      throw new ArgRefused(`add_args takes flags, such as --permission-mode bypassPermissions, and ${JSON.stringify(token)} is not one.${joined}`);
    }
    const spaced = /^(-[^\s=]+)\s+(.+)$/s.exec(token);
    if (spaced) {
      const [, name, rest] = spaced as unknown as [string, string, string];
      throw new ArgRefused(`${JSON.stringify(token)} holds a flag and its value with a space between them, which the harness would read as one word. To add it, ${addRequest(spec, name, rest)}.`);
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
          throw new ArgRefused(`${flag} takes a value, and add_args names none after it. Add the flag and its value as two entries, a ${flag} and a value${spec.readsEquals === false ? '' : `, or as one entry ${flag}=<value>`}.`);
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
    // The argument stays in the form the caller gave, unless the harness doesn't read that form.
    add.push({ flag, tokens: harnessWords(kind, value === undefined ? [flag] : eq > 0 ? [`${flag}=${value}`] : [flag, value]) });
  }
  const remove: string[] = [];
  const asked = (change.remove ?? []).map((raw) => raw.trim());
  for (const [index, token] of asked.entries()) {
    if (flagName(token) === undefined || token === '--') {
      const start = asked.slice(0, index).findLastIndex((entry) => flagName(entry) !== undefined);
      const joined = start < 0 ? undefined : wordsText(asked.slice(start, index + 1));
      throw new ArgRefused(`remove_args names a flag, alone or together with its value in one entry, and ${JSON.stringify(token)} is not a flag. ${joined === undefined ? 'Name the flag with it, such as "--effort high".' : `If it is the value of the flag before it, pass ${removalRequest([joined])}.`}`);
    }
    const flag = removedFlag(token);
    if (owned(flag)) refuseOwned(flag, 'remove');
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
  /** What the change removes, each a flag alone or the words of one argument. */
  removed: string[];
  /** What the harness itself does about a flag this change removed, as a sentence. */
  note?: string;
}

/**
 * Decide what a restart does to a session's launch arguments, and refuse only
 * what cannot work as a launch before anything closes: an argument Bellwether
 * owns, or a removal whose words the line does not carry or that could leave
 * a value behind. Whatever the flags allow
 * the session, the change runs.
 */
export function decideArgs(subject: { kind: string; name: string; plan?: ArgPlan; argv?: readonly string[]; host?: string; cwd?: string }, change: ArgChange | undefined, who: ArgWho, at: string): ArgDecision {
  const kind = subject.kind;
  const plan = harnessPlan(kind, subject.plan ?? {});
  const spec: LineSpec = specOf(kind) ?? { values: [] };
  const current = planTokens(kind, plan);
  if (!change || (!change.add?.length && !change.remove?.length)) {
    return { plan, extra: current, added: [], removed: [] };
  }
  const read = readArgChange(kind, change, { host: subject.host, cwd: subject.cwd });
  const line = `${subject.name}'s launch line`;
  const absent = (names: readonly string[]): never => {
    throw new ArgRefused(`${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} not on ${line}, so a restart has nothing to remove. Add the flag to change it, or drop the removal.`);
  };
  const reported = subject.argv ?? [];
  const alone = read.remove.filter((asked) => !namesValue(asked));
  const missing = alone.filter((flag) => !carriesFlag(beforeEnd(current), flag) && !carriesFlag(beforeEnd(reported), flag));
  if (missing.length) absent(missing);
  // The words a caller names come off what the line holds now, so what an
  // earlier restart took off or replaced leaves the spawn's arguments first,
  // and cannot come back once the words that hid it are gone.
  const worded = read.remove.filter(namesValue);
  let spawn = worded.length ? spawnLeft(plan, spec) : (plan.spawn ?? []);
  let kept = plan.added ?? [];
  for (const asked of worded) {
    const fromSpawn = withoutWords(spawn, asked, spec);
    const fromAdded = withoutWords(kept, asked, spec);
    spawn = fromSpawn.rest;
    kept = fromAdded.rest;
    if (fromSpawn.found || fromAdded.found) continue;
    const named = new Set([removedFlag(asked)]);
    const there = flagWords([...beforeEnd(spawn), ...kept], named, spec);
    if (!there.length && withoutWords(reported, asked, spec).found) continue;
    const shown = (there.length ? there : flagWords(reported, named, spec)).map((one) => wordsText(one.words));
    if (!shown.length) absent([asked]);
    throw new ArgRefused(`${asked} is not a whole argument on ${line}, and a word left behind could run as a prompt: ${line} has ${shown.join(' ')}. To take that off, pass ${removalRequest(shown)}.`);
  }
  const addedFlags = new Set(read.add.map((one) => one.flag));
  const going = new Set([...addedFlags, ...alone]);
  const doubt = uncounted(joinArgs(worded.length ? spawn : spawnLeft(plan, spec), kept), going, spec);
  if (doubt) {
    throw new ArgRefused(`${line} has ${doubt.texts.join(' ')}, and Bellwether does not know which of those words belong to ${doubt.flags}, so it takes none off: a word left behind could run as a prompt. To take them all off, pass ${removalRequest(doubt.texts)}${[...addedFlags].some((flag) => doubt.flags.split(', ').includes(flag)) ? ', in the same call as add_args' : ''}.`);
  }
  const removed = [...new Set([...(plan.removed ?? []), ...read.remove])].filter((asked) => !addedFlags.has(removedFlag(asked)));
  // A flag added again replaces what the plan added before, so the line holds it once,
  // and a flag removed now goes from what an earlier restart added as well as from the spawn's.
  const added = [...withoutFlags(kept, going, spec), ...read.add.flatMap((one) => one.tokens)];
  const next: ArgPlan = { ...plan };
  if (spawn.length) next.spawn = [...spawn];
  else delete next.spawn;
  if (added.length) next.added = added;
  else delete next.added;
  if (removed.length) next.removed = removed;
  else delete next.removed;
  const changeTokensNow = changeTokens(read);
  const record = { at, by: who.kind, who: who.who, ...(changeTokensNow.add.length ? { add: changeTokensNow.add } : {}), ...(changeTokensNow.remove.length ? { remove: changeTokensNow.remove } : {}) };
  next.changes = [...(plan.changes ?? []), record];
  const extra = planTokens(kind, next);
  const notes = [...new Set(read.remove.map(removedFlag))].filter((flag) => !carriesFlag(beforeEnd(extra), flag)).flatMap((flag) => spec.removalNotes?.[flag] ?? []);
  return { plan: next, extra, added: read.add.flatMap((one) => one.tokens), removed: read.remove, ...(notes.length ? { note: notes.join(' ') } : {}) };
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
  return withoutFlags(harnessWords(kind, args), owned, spec);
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
 * The plan of a child that resumes with more arguments. The later value of a
 * flag wins: what this resume names replaces what the spawn or a restart gave,
 * and only a flag the harness entry says repeats keeps the earlier values too.
 * A flag that an earlier restart removed comes back. A stored flag whose
 * values cannot be counted cannot be replaced either, so it is refused in a
 * sentence that begins with `lead`.
 */
export function resumedPlan(kind: string, stored: ArgPlan | undefined, args: readonly string[], lead: string): ArgPlan | undefined {
  const previous = stored && harnessPlan(kind, stored);
  const given = spawnBase(kind, args);
  if (!given.length) return previous;
  const spec: LineSpec = specOf(kind) ?? { values: [] };
  const names = flagNames(given, spec);
  const repeats = (flag: string): boolean => Boolean(spec.lists?.includes(flag) || spec.repeats?.includes(flag));
  const before = previous?.added ?? [];
  const replaced = new Set(names.filter((flag) => !repeats(flag)));
  const back = (previous?.removed ?? []).filter((asked) => names.includes(removedFlag(asked)));
  const fromSpawn = new Set([...replaced, ...back]);
  const doubt = uncounted(joinArgs(previous?.spawn ?? [], before), fromSpawn, spec);
  if (doubt) {
    throw new ArgRefused(`${lead} the record holds ${doubt.texts.join(' ')}, and Bellwether does not know which of those words belong to ${doubt.flags}, so replacing it could leave a word behind as a prompt. Drop ${doubt.flags} from args. Once the child runs, call agent_restart with the new value in add_args and with ${removalRequest(doubt.texts)}.`);
  }
  // A repeatable flag that a restart added hides the spawn's values, so another value of it goes beside the restart's.
  const beside = new Set(names.filter((flag) => repeats(flag) && carriesFlag(before, flag)));
  const spawn = joinArgs(withoutFlags(previous?.spawn ?? [], fromSpawn, spec), withoutFlags(given, beside, spec));
  const added = [...withoutFlags(before, replaced, spec), ...onlyFlags(given, beside, spec)];
  const removed = (previous?.removed ?? []).filter((asked) => !back.includes(asked));
  const plan: ArgPlan = { ...(previous ?? {}), spawn };
  if (added.length) plan.added = added;
  else delete plan.added;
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
export function argWords(decision: Pick<ArgDecision, 'added' | 'removed' | 'note'>): string {
  const added = decision.added.length ? `added ${tokensText(decision.added)}` : '';
  const removed = decision.removed.length ? `removed ${decision.removed.join(', ')}` : '';
  const said = added && removed ? `${added} and ${removed}` : added || removed;
  if (!said) return '';
  return ` The launch arguments changed: ${said}.${decision.note ? ` ${decision.note}` : ''}`;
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
