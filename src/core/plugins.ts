// The one writer of attached plugins (docs/design/watch-plugins.md, "An
// attached plugin is a running service", and "Authorization and identity"):
// the grant a person made, the hash of its token, the state of its
// connection, the tools it declared and what became of its messages.
// `test/unit/plugin-owner.test.ts` fails on a write to one of these fields
// anywhere else. The daemon calls the transitions; the CLI asks the daemon.
import crypto from 'node:crypto';
import type { Store } from './store/interface.ts';
import { checkNamespace, checkTools, namespaceOf, type ToolSpec } from './plugin-tools.ts';
import { WatchRefused } from './watch-plugins.ts';
import type { AttachedPlugin, PluginVisibility } from './watch-types.ts';

/** The fields only this module writes, which the ownership gate scans for. */
export const PLUGIN_FIELD_NAMES = ['tokenSha256', 'connectionState', 'connectionSince', 'connectionPid', 'declaredTools', 'lastMessageAt', 'messageRefusals'] as const;

/** An attached plugin's name, as a plugin directory's would be. */
export const ATTACHED_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A new token, printed once by `bellwether plugin grant` and kept by the service. */
export function newPluginToken(): string {
  return `bwp_${crypto.randomBytes(24).toString('base64url')}`;
}

export function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Whether a token matches a grant, compared in constant time. */
export function tokenMatches(record: Pick<AttachedPlugin, 'tokenSha256'>, token: string): boolean {
  const given = Buffer.from(tokenHash(token), 'hex');
  const kept = Buffer.from(record.tokenSha256, 'hex');
  return given.length === kept.length && crypto.timingSafeEqual(given, kept);
}

export interface Grant {
  name: string;
  alias?: string;
  visibility: PluginVisibility;
  owner?: string;
  sessions?: string[];
  tokenSha256: string;
  feedback?: boolean;
}

/**
 * Record a person's grant. A grant of a name that exists replaces it, which
 * is how a person rotates a token: the old one stops working at once. The
 * namespace must be clear of the built-ins and of every other plugin.
 */
export function grantPlugin(store: Store, grant: Grant, taken: ReadonlySet<string>, now = Date.now()): AttachedPlugin {
  if (!ATTACHED_NAME.test(grant.name)) throw new WatchRefused(`${JSON.stringify(grant.name)} is not a plugin name: lower case letters, digits and dashes, up to 64 characters.`);
  if (!/^[0-9a-f]{64}$/.test(grant.tokenSha256)) throw new WatchRefused('a grant keeps the SHA-256 of its token, as 64 hex digits.');
  if (grant.visibility === 'owner' && !grant.owner) throw new WatchRefused('a grant with visibility owner names the session it serves, by registry id.');
  if (grant.visibility === 'sessions' && !grant.sessions?.length) throw new WatchRefused('a grant with visibility sessions names at least one session, by registry id.');
  checkNamespace({ name: grant.name, ...(grant.alias ? { alias: grant.alias } : {}) }, taken);
  const at = new Date(now).toISOString();
  const earlier = store.plugin(grant.name);
  const record: AttachedPlugin = {
    name: grant.name,
    ...(grant.alias ? { alias: grant.alias } : {}),
    visibility: grant.visibility,
    ...(grant.visibility === 'owner' ? { owner: grant.owner as string } : {}),
    ...(grant.visibility === 'sessions' ? { sessions: [...(grant.sessions as string[])] } : {}),
    tokenSha256: grant.tokenSha256,
    grantedAt: at,
    ...(grant.feedback ? { feedback: true } : {}),
    connectionState: 'never',
    connectionSince: at,
    declaredTools: earlier?.declaredTools ?? {},
    messageRefusals: 0,
  };
  return store.putPlugin(record);
}

/** The service said hello with the right token. */
export function pluginConnected(store: Store, name: string, pid: number | undefined, now = Date.now()): AttachedPlugin | undefined {
  return store.updatePlugin(name, (record) => {
    const { connectionPid: _pid, ...rest } = record;
    return { ...rest, connectionState: 'connected', connectionSince: new Date(now).toISOString(), ...(pid ? { connectionPid: pid } : {}) };
  });
}

/** Its connection closed. Its tools stay listed, and a call answers that it is not connected. */
export function pluginDisconnected(store: Store, name: string, now = Date.now()): AttachedPlugin | undefined {
  return store.updatePlugin(name, (record) => {
    if (record.connectionState !== 'connected') return record;
    const { connectionPid: _pid, ...rest } = record;
    return { ...rest, connectionState: 'disconnected', connectionSince: new Date(now).toISOString() };
  });
}

/** Store the tools a `plugin-hello` or a `plugin-tools` frame declared, each checked by the one naming rule. */
export function declareTools(store: Store, name: string, tools: unknown): AttachedPlugin {
  const record = store.plugin(name);
  if (!record) throw new WatchRefused(`no grant for plugin ${name}`);
  const checked = checkTools(record, tools);
  const declared: Record<string, ToolSpec> = Object.fromEntries(checked.map((entry) => [entry.tool, entry.spec]));
  return store.updatePlugin(name, (current) => ({ ...current, declaredTools: declared })) as AttachedPlugin;
}

/** A message went through. */
export function noteMessage(store: Store, name: string, now = Date.now()): void {
  store.updatePlugin(name, (record) => ({ ...record, lastMessageAt: new Date(now).toISOString() }));
}

/** A message was refused, which doctor counts. */
export function noteRefusal(store: Store, name: string): void {
  store.updatePlugin(name, (record) => ({ ...record, messageRefusals: record.messageRefusals + 1 }));
}

/** Remove a grant. Its tools leave every session's list. */
export function removePlugin(store: Store, name: string): boolean {
  return store.removePlugin(name);
}

/** The namespaces attached plugins hold, for a check against another plugin's. */
export function attachedNamespaces(store: Store, except?: string): Set<string> {
  return new Set(store.plugins().filter((record) => record.name !== except).map(namespaceOf));
}

/** Whether a grant's visibility includes a session, by its registry id or the child id it goes by. */
export function visibleTo(grant: Pick<AttachedPlugin, 'visibility' | 'owner' | 'sessions'>, target: { ownerId: string; ownerChildId?: string; registryId?: string }): boolean {
  if (grant.visibility === 'machine') return true;
  const ids = [target.ownerId, target.registryId, target.ownerChildId, target.ownerChildId ? `child:${target.ownerChildId}` : undefined].filter((id): id is string => Boolean(id));
  if (grant.visibility === 'owner') return Boolean(grant.owner && ids.includes(grant.owner));
  return (grant.sessions ?? []).some((id) => ids.includes(id));
}
