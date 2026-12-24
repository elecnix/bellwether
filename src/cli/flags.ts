// How a bellwether command reads its flags, and what `spawn` makes of them.
// The command line is one argv word per token, so a flag that takes a value
// takes exactly the next word, and a repeated flag accumulates rather than
// replacing the one before it (issue #624).

export interface Flags {
  [key: string]: string | number | boolean | string[] | undefined;
}

/** The flags that take no value, whatever word follows them. */
const NO_VALUE = new Set(['json', 'no-nudge']);

export function parseArgs(argv: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    // A repeated argument flag also takes its value after `=`, as in
    // `--args=--verbose`: the value is the whole rest of the word.
    const joined = /^--(args|add-arg|remove-arg)=/.exec(token);
    if (joined) {
      const key = joined[1] as string;
      const value = token.slice(joined[0].length);
      if (!value) throw new Error(`--${key} needs a value; repeat the flag for each argument the harness takes`);
      const before = flags[key];
      flags[key] = [...(Array.isArray(before) ? before : []), value];
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    // --args, --add-arg and --remove-arg take the next word as it stands, even
    // one that begins with dashes, and each repeat adds to the ones before. An
    // option that takes a value is therefore two flags: `--args -e --args PATH`.
    if (key === 'args' || key === 'add-arg' || key === 'remove-arg') {
      if (next === undefined) throw new Error(`--${key} needs a value; repeat the flag for each argument the harness takes`);
      const before = flags[key];
      flags[key] = [...(Array.isArray(before) ? before : []), next];
      index += 1;
      continue;
    }
    // --json and --no-nudge take no value, so the word after either stays
    // positional, as in `ancestry --json claude:<id>` and `restart --no-nudge worker`.
    if (next === undefined || next.startsWith('--') || NO_VALUE.has(key)) {
      flags[key] = true;
      continue;
    }
    if (key === 'stuck-minutes' || key === 'inactive-minutes' || key === 'max-depth' || key === 'lines') {
      flags[key] = Number(next);
    } else {
      flags[key] = next;
    }
    index += 1;
  }
  return { positional, flags };
}

export function str(flags: Flags, key: string): string | undefined {
  const value = flags[key];
  return typeof value === 'string' && value.length ? value : undefined;
}

export function num(flags: Flags, key: string): number | undefined {
  const value = flags[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The harness arguments from the command line, in the order the caller gave
 * them. Each `--args` is one argv token, and the array is the one `agent_spawn`
 * takes, so both entry points reach the harness with the same argv.
 */
export function harnessArgs(flags: Flags): string[] | undefined {
  const value = flags['args'];
  const args = Array.isArray(value) ? value : [];
  for (const arg of args) {
    // A dash word holding a space before any `=` is several arguments glued
    // into one, which no harness can read. Splitting it would take an argument
    // that holds a space away from every caller, so it is refused instead.
    const equals = arg.indexOf('=');
    const beforeEquals = equals === -1 ? arg : arg.slice(0, equals);
    if (arg.startsWith('-') && /\s/.test(beforeEquals)) {
      throw new Error(`--args takes one argument per flag, and "${arg}" holds several; repeat it for each one, as in \`--args -e --args PATH\``);
    }
  }
  return args.length ? args : undefined;
}

/** The tool call `bellwether spawn` makes, from its flags. */
export function spawnToolInput(flags: Flags): Record<string, unknown> {
  const name = str(flags, 'name');
  if (!name) throw new Error('spawn needs --name');
  return {
    kind: str(flags, 'kind') ?? 'pi',
    name,
    cwd: str(flags, 'cwd'),
    prompt: str(flags, 'prompt'),
    model: str(flags, 'model'),
    provider: str(flags, 'provider'),
    machine: str(flags, 'machine'),
    focus: flags['focus'] === true,
    stuck_minutes: num(flags, 'stuck-minutes'),
    inactive_minutes: num(flags, 'inactive-minutes'),
    max_depth: num(flags, 'max-depth'),
    workspace: str(flags, 'workspace'),
    workspace_label: str(flags, 'workspace-label'),
    args: harnessArgs(flags),
  };
}

/**
 * The tool call `bellwether restart` makes, from the words after the verb and
 * its flags. The nudge is the tool's default, so the call names it only to
 * turn it off with `--no-nudge` or to give other words with `--nudge-text`.
 */
export function restartToolInput(positional: string[], flags: Flags): Record<string, unknown> {  const target = positional[0];
  if (!target) throw new Error('restart needs a target: a child name, id or pane, or a session id');
  // One entry per word of the flag, and a comma-separated list is the same thing.
  const entries = (name: string): string[] => (str(flags, name) ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const argList = (name: string): string[] => {
    const value = flags[name];
    return Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  };
  // Each `--add-arg` is one argv word, as `--args` is, so a value stays with its flag.
  const added = (): string[] => {
    const list = argList('add-arg');
    for (const arg of list) {
      const equals = arg.indexOf('=');
      const beforeEquals = equals === -1 ? arg : arg.slice(0, equals);
      if (arg.startsWith('-') && /\s/.test(beforeEquals)) {
        throw new Error(`--add-arg takes one argument per flag, and "${arg}" holds several; repeat it for each one, as in \`--add-arg --permission-mode --add-arg bypassPermissions\``);
      }
    }
    return list;
  };
  const text = flags['nudge-text'];
  if (text === true) throw new Error('--nudge-text needs the words the restarted session reads');
  return {
    target,
    ...(entries('add-channel').length ? { add_channels: entries('add-channel') } : {}),
    ...(entries('remove-channel').length ? { remove_channels: entries('remove-channel') } : {}),
    ...(added().length ? { add_args: added() } : {}),
    // A `--remove-arg` names a flag alone or with its value, as remove_args does (issue #932).
    ...(argList('remove-arg').length ? { remove_args: argList('remove-arg') } : {}),
    ...(flags['no-nudge'] === true ? { nudge: false } : {}),
    ...(typeof text === 'string' ? { nudge_text: text } : {}),
  };
}

/** The agent_compact arguments `bellwether compact` takes: an optional child, instructions and the nudge. */
export function compactToolInput(positional: string[], flags: Flags): Record<string, unknown> {
  const target = positional[0];
  const instructions = flags['instructions'];
  if (instructions === true) throw new Error('--instructions needs the text the compaction keeps');
  const text = flags['nudge-text'];
  if (text === true) throw new Error('--nudge-text needs the words the compacted session reads');
  return {
    ...(target ? { target } : {}),
    ...(typeof instructions === 'string' ? { instructions } : {}),
    ...(flags['no-nudge'] === true ? { nudge: false } : {}),
    ...(typeof text === 'string' ? { nudge_text: text } : {}),
  };
}
