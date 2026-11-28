// The names a parent may grant from its own environment. An empty list is the
// default, and then nothing can be granted: without a list, a prompt-injected
// parent could hand a child any variable its harness was started with,
// including the very key that runs the parent.
//
// The file is JSON, `{"names": ["OPENAI_API_KEY"]}`, and lives at
// `~/.config/bellwether/secrets.json`, or wherever BELLWETHER_SECRETS names.
// It never holds a value, only the names a person decided the parent may pass
// on.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The variable that names the allow-list file, for a machine that keeps it elsewhere. */
export const SECRETS_FILE_ENV = 'BELLWETHER_SECRETS';

/** The allow-list file this process reads. */
export function secretsFile(): string {
  return process.env[SECRETS_FILE_ENV] || path.join(os.homedir(), '.config', 'bellwether', 'secrets.json');
}

/**
 * The names a parent may grant from its environment. A file that is absent,
 * unreadable or shaped some other way allows nothing, and the refusal says so:
 * failing closed is the only safe reading of a file that cannot be understood.
 */
export function allowedNames(file = secretsFile()): string[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return [];
    const names = (parsed as { names?: unknown }).names;
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string' && name.trim().length > 0).map((name) => name.trim()) : [];
  } catch {
    return [];
  }
}

/** Why a parent may not read one name from its environment, or undefined when it may. */
export function allowRefusal(name: string, file = secretsFile()): string | undefined {
  const allowed = allowedNames(file);
  if (allowed.includes(name)) return undefined;
  if (!allowed.length) return `${name} is not on the allow-list, which is empty, so this session may grant no variable from its environment. A person adds the names a parent may pass on to ${file}, as {"names": ["${name}"]}. Nothing was read and nothing was recorded.`;
  return `${name} is not on the allow-list at ${file}, which names ${allowed.join(', ')}. Nothing was read and nothing was recorded.`;
}
