// This machine's name, as a session's hello gives it (issue #712). An adapter
// reads it from here rather than from spawn.ts, which carries the daemon's code.
import os from 'node:os';

export function hostName(): string {
  return os.hostname();
}
