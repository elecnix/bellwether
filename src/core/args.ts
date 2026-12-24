// Reading a harness's command-line arguments.
import type { HarnessArguments } from './harnesses/types.ts';

/** The value of `--flag value` or `--flag=value` in a list of arguments. */
export function argValue(args: string[] | undefined, flag: string): string | undefined {
  if (!args) return undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === flag) return args[index + 1] ?? '';
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

/** The flag this token names, in any form the harness reads, or undefined for a bare word. A negative number is a value. */
export function flagName(token: string): string | undefined {
  if (!token.startsWith('-') || token.length < 2 || /^-\d/.test(token)) return undefined;
  const eq = token.startsWith('--') ? token.indexOf('=') : -1;
  return eq > 0 ? token.slice(0, eq) : token;
}

/**
 * A line's arguments in the form a harness reads. For a harness that doesn't
 * read `--flag=value`, each flag its entry declares becomes two words, the flag
 * and its value.
 *
 * Any other `--flag=value` stays one word. It may belong to an extension of the
 * harness, which reads that form. If the flag takes no value, a word of its own
 * would run as a prompt. Everything after `--` stays as it is.
 */
export function splitFlags(tokens: readonly string[], spec: Pick<HarnessArguments, 'values' | 'readsEquals'> | undefined): string[] {
  if (spec?.readsEquals !== false) return [...tokens];
  const out: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (token === '--') return [...out, ...tokens.slice(index)];
    const flag = flagName(token);
    if (flag === undefined || !spec.values.includes(flag)) {
      out.push(token);
      continue;
    }
    if (flag !== token) out.push(flag, token.slice(flag.length + 1));
    else {
      out.push(token);
      // The word after a flag that takes a value is that value, whatever it looks like.
      if (index + 1 < tokens.length) out.push(tokens[(index += 1)] as string);
    }
  }
  return out;
}
