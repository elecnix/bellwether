// The home holds what agents tell each other: reports, messages and briefs in
// parent records, outboxes and spools. A release before issue #487 wrote them
// with the process umask, so a home it left can hold 0644 files in 0755
// directories. The store now writes each at 0600 in 0700, and a write narrows
// the file it replaces, but a file nothing writes again keeps its mode. The
// daemon calls `tightenHome` once at its start to narrow those.
import fs from 'node:fs';
import path from 'node:path';
import { outboxDir, parentsDir, spoolDir } from './paths.ts';

/** Group and other bits: a path with none of them is already private. */
const SHARED_BITS = 0o077;

/**
 * Narrow the home, its parents, outbox and spool directories, and each file
 * and directory directly inside those three, to their owner's bits. A mode
 * that already has no group or other bit stays as it is. A symbolic link
 * inside the home is left alone, because chmod would follow it out of the
 * home. Returns each path it changed, under the home's real path.
 */
export function tightenHome(given: string): string[] {
  const changed: string[] = [];
  // A home named through a link, such as `~/.bellwether` pointing at another
  // disk, is the directory the link names. Only that directory and what is
  // under it change: the walk never goes up, so a home inside a shared
  // directory leaves that directory as it is.
  let home: string;
  try {
    home = fs.realpathSync(given);
  } catch {
    return changed;
  }
  if (!narrow(home, changed)) return changed;
  for (const dir of [parentsDir(home), outboxDir(home), spoolDir(home)]) {
    if (!narrow(dir, changed)) continue;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) narrow(path.join(dir, name), changed);
  }
  return changed;
}

/** Narrow one path, and answer whether it is a directory to walk into. */
function narrow(file: string, changed: string[]): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink()) return false;
  const mode = stat.mode & 0o777;
  if (mode & SHARED_BITS) {
    try {
      fs.chmodSync(file, mode & ~SHARED_BITS);
      changed.push(file);
    } catch {
      // A path another account owns stays as it is; the daemon cannot change it.
    }
  }
  return stat.isDirectory();
}
