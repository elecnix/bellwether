// Whether an environment names an SSH agent (issue #712). The daemon's lock
// records it, and a client reads the lock, so it lives apart from
// ssh-agent.ts, which reads the registry.
import fs from 'node:fs';

/** Whether an environment names an SSH agent: SSH_AUTH_SOCK set to a path that exists. */
export function hasAgent(env: NodeJS.ProcessEnv, exists: (file: string) => boolean = fs.existsSync): boolean {
  const socket = env['SSH_AUTH_SOCK']?.trim();
  return Boolean(socket && exists(socket));
}
