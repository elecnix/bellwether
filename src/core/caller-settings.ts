// A `--settings` among a harness's arguments, from a route or from a caller.
// Claude Code keeps the last `--settings` on its line and no other, and every
// Claude Code child starts with a settings file of Bellwether's own: the
// switch that turns a Bellwether plugin off, the hook that reports dialogs and
// the read set. A document that reached the line as a flag of its own would
// replace that file. A route's documents merged into it since issue #330.
// A caller's `args` on agent_spawn go last, so a `--settings` there replaced
// it, and the child's channel took no message (issue #837). Both now merge
// into the one file Bellwether writes.
import { readSettingsDocument } from './claude-hooks.ts';
import { harnessFor } from './harnesses/index.ts';
import type { RouteSettings } from './harnesses/types.ts';

/** The settings documents among `said`, and the arguments that stay. Arguments after `--` are positional and stay as they are. */
export function splitSettingsArgs(said: readonly string[]): { documents: string[]; args: string[] } {
  const documents: string[] = [];
  const args: string[] = [];
  for (let index = 0; index < said.length; index += 1) {
    const arg = said[index] as string;
    if (arg === '--') {
      args.push(...said.slice(index));
      break;
    }
    if (arg === '--settings') {
      const value = said[index + 1];
      // A list that ends on the flag names no document, and the flag stays.
      if (value === undefined) {
        args.push(arg);
        break;
      }
      index += 1;
      documents.push(value);
      continue;
    }
    if (arg.startsWith('--settings=')) {
      documents.push(arg.slice('--settings='.length));
      continue;
    }
    args.push(arg);
  }
  return { documents, args };
}

/** The caller's arguments without their settings documents, and each document as inline JSON. */
export interface CallerSettings {
  args: string[] | undefined;
  /** Inline JSON, read on this machine, so a child on another machine gets the same document. */
  documents: string[];
}

/**
 * Lift each `--settings` out of a caller's `args` for a harness whose launch
 * takes a settings document of Bellwether's own. The document is read here,
 * where the caller named it, and a document that cannot be read, or that is
 * not a JSON object, stops the call with a sentence that begins with `lead`.
 * Any other harness keeps its arguments as they are.
 */
export function callerSettings(kind: string, args: readonly string[] | undefined, lead: string): CallerSettings {
  if (!args?.length || harnessFor(kind)?.launchSettings !== true) return { args: args ? [...args] : undefined, documents: [] };
  const split = splitSettingsArgs(args);
  const documents = split.documents.map((value) => {
    try {
      return JSON.stringify(readSettingsDocument(value, 'args'));
    } catch (error) {
      throw new Error(`${lead} args hands ${kind} ${callerWords((error as Error).message)}. Bellwether merges a --settings from args into the child's own settings file, because Claude Code keeps only the last one on its line. Pass a readable JSON object, or drop it from args.`);
    }
  });
  return { args: split.args, documents };
}

/** A reading error about a route's document, worded about the caller's. */
function callerWords(message: string): string {
  return message
    .replace(/^route args's --settings is inline JSON that is not a JSON object of settings\.?$/, 'a --settings that is inline JSON, but not a JSON object of settings')
    .replace(/^route args's --settings is inline JSON that is not JSON: (.*)$/, 'a --settings that is not JSON: $1')
    .replace(/^route args's --settings file (.*) cannot be read: (.*)$/, '--settings file $1, which cannot be read: $2')
    .replace(/^route args's --settings file (.*) is not JSON: (.*)$/, '--settings file $1, which is not JSON: $2')
    .replace(/^route args's --settings file (.*) is not a JSON object of settings\.?$/, '--settings file $1, which is not a JSON object of settings')
    .replace(/\.$/, '');
}

/** The route's documents, then the caller's, which win a key both state. */
export function withCallerSettings(route: RouteSettings | undefined, documents: readonly string[]): RouteSettings | undefined {
  if (!documents.length) return route;
  return { route: route?.route ?? 'args', values: [...(route?.values ?? []), ...documents] };
}
