// Whether Node was asked to run this module as its script, rather than import it.
//
// Node loads the main module from its real path, while process.argv[1] keeps the path the caller
// gave. A path through a symbolic link therefore names the same file differently, and macOS gives
// every temporary directory one: /var is a link to /private/var, and /tmp to /private/tmp. A plain
// string comparison of the two then reads false, and the script silently does nothing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The path with every symbolic link on it resolved, or nothing when it does not exist. */
function realOrNothing(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

/**
 * True when `moduleUrl` names the file in `argv1`, compared through symbolic links.
 * A caller that passes no script, or a path that does not exist, gets false.
 */
export function runsAsScript(moduleUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (argv1 === undefined) return false;
  const self = realOrNothing(fileURLToPath(moduleUrl));
  const named = realOrNothing(path.resolve(argv1));
  return self !== undefined && self === named;
}
