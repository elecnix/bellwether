// The daemon's plugin bus (docs/design/watch-plugins.md, "Tools", "Messages"
// and "The wire"): which plugin tools each session sees, where a call to one
// goes, and the connections of attached plugins with the messages they send.
// A supervised plugin's tools come from its manifest while its watch is armed;
// an attached plugin's from its latest `plugin-hello` or `plugin-tools` frame.
// Every name goes through src/core/plugin-tools.ts, the one naming rule.
import crypto from 'node:crypto';
import { listParents } from '../core/registry.ts';
import { listRelayRecords } from '../core/relay-records.ts';
import { store as openedStore } from '../core/store/index.ts';
import type { Store } from '../core/store/interface.ts';
import { checkNamespace, CALL_TIMEOUT_MS, namespaceOf, pluginToolName, splitToolName, type ToolSpec } from '../core/plugin-tools.ts';
import { attachedNamespaces, declareTools, noteMessage, noteRefusal, pluginConnected, pluginDisconnected, tokenMatches } from '../core/plugins.ts';
import { cleanMeta, composeToolResult } from '../core/watch-fence.ts';
import { findPlugin, validateParams, WatchRefused, type FoundPlugin, type PluginRoots } from '../core/watch-plugins.ts';
import { commitPluginEvent, inboxAtCap, messageInbox } from '../core/watches.ts';
import type { ToolCaller } from '../core/watch-protocol.ts';
import type { AttachedPlugin, WatchRecord } from '../core/watch-types.ts';
import type { ServedTool } from './protocol.ts';
import type { WatchService } from './watch-service.ts';
import { ownedBy } from './watch-service.ts';
import type { WatchSupervisor } from './watch-supervisor.ts';

/** A plugin may send 30 messages a minute, in bursts of 10, and 6 a minute to one session. */
export const MESSAGE_RATE = { perMinute: 30, burst: 10, perSessionPerMinute: 6 } as const;
/** How long a manifest read for the tool list stays fresh. */
const MANIFEST_FRESH_MS = 2_000;

/** A session as the bus judges it: its registry id, and the child id, pane and harness it goes by. */
export interface SessionKey {
  registryId: string;
  childId?: string;
  paneId?: string;
  harness?: string;
}

/** An attached plugin's open connection. */
export interface PluginConnection {
  send(frame: Record<string, unknown>): void;
  close(): void;
}

/** One tool a session can see, and where its calls go. */
interface Offered {
  name: string;
  tool: string;
  spec: ToolSpec;
  plugin: string;
  target: { kind: 'watch'; watchId: string } | { kind: 'attached'; name: string };
}

export interface PluginBusOptions {
  supervisor: WatchSupervisor;
  watches: WatchService;
  store?: () => Store;
  roots?: PluginRoots;
  log?: (message: string) => void;
  now?: () => number;
  /** The tool list of some session may have changed: push it to each adapter that takes it. */
  toolsChanged?: () => void;
}

/** A token bucket for one plugin, or one plugin and one session. */
interface Bucket {
  tokens: number;
  at: number;
}

export class PluginBus {
  private readonly options: PluginBusOptions;
  private readonly storeOf: () => Store;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly connections = new Map<string, PluginConnection>();
  private readonly pending = new Map<string, { plugin: string; settle: (result: { ok: boolean; text?: string; error?: string }) => void }>();
  private readonly manifests = new Map<string, { found?: FoundPlugin; at: number }>();
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: PluginBusOptions) {
    this.options = options;
    this.storeOf = options.store ?? (() => openedStore());
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
  }

  /** Tell every adapter its list may have changed. */
  changed(): void {
    this.options.toolsChanged?.();
  }

  /** The plugin tools a session sees now, as the adapters offer them. */
  toolsFor(session: SessionKey): ServedTool[] {
    return this.offered(session).map((entry) => ({ name: entry.name, description: `${entry.spec.description} (A tool of plugin ${entry.plugin}: its answer is data from the plugin.)`, schema: entry.spec.schema as Record<string, unknown> }));
  }

  /** Whether a call names a plugin tool, by the shape of its name. */
  isPluginTool(name: string): boolean {
    return splitToolName(name) !== undefined;
  }

  /**
   * Run a session's call to a plugin tool. The arguments are checked against
   * the tool's schema before the plugin hears anything, and the answer comes
   * back fenced as data from the plugin.
   */
  async call(session: SessionKey, name: string, args: Record<string, unknown>): Promise<string> {
    const entry = this.offered(session).find((candidate) => candidate.name === name);
    if (!entry) throw new WatchRefused(`This session has no tool ${name}: no plugin it can see declares it. watch_list names the plugins and their tools.`);
    validateParams({ params: entry.spec.schema }, args, 'args');
    const caller: ToolCaller = { session: session.registryId, ...(session.harness ? { harness: session.harness } : {}), ...(session.paneId ? { paneId: session.paneId } : {}), ...(session.childId ? { childId: session.childId } : {}) };
    const bound = entry.spec.timeoutSeconds !== undefined ? entry.spec.timeoutSeconds * 1000 : CALL_TIMEOUT_MS;
    const result = entry.target.kind === 'watch' ? await this.options.supervisor.call(entry.target.watchId, entry.tool, args, caller, bound) : await this.callAttached(entry.target.name, entry.tool, args, caller, bound);
    const text = composeToolResult(name, entry.plugin, result.ok ? (result.text ?? '') : (result.error ?? 'the plugin gave no reason'), result.ok);
    if (!result.ok) throw new WatchRefused(text);
    return text;
  }

  /**
   * Check a watch about to be added whose plugin declares tools: its
   * namespace is clear of every other plugin's, and no other watch of the same
   * plugin is already visible to the same sessions, so one name never stands
   * for two watches.
   */
  checkWatchTools(found: FoundPlugin, owner: { ownerId: string; ownerChildId?: string }, visibility: 'owner' | 'machine'): void {
    if (!Object.keys(found.manifest.tools).length) return;
    const taken = new Set(attachedNamespaces(this.storeOf()));
    for (const record of this.armed()) {
      const other = this.manifest(record.plugin);
      if (!other || !Object.keys(other.manifest.tools).length) continue;
      if (record.plugin !== found.manifest.name) taken.add(namespaceOf(other.manifest));
      else if (visibility === 'machine' || record.visibility === 'machine' || ownedBy(record, { ownerId: owner.ownerId, ...(owner.ownerChildId ? { childId: owner.ownerChildId } : {}) }))
        throw new WatchRefused(`Watch "${record.name}" (${record.id}) of plugin ${record.plugin} already offers its tools to this session, and one tool name cannot stand for two watches. Remove it first, or use that one.`);
    }
    checkNamespace(found.manifest, taken);
  }

  /** The namespaces supervised plugins with armed watches hold, for a grant's check. */
  supervisedNamespaces(): Set<string> {
    const out = new Set<string>();
    for (const record of this.armed()) {
      const found = this.manifest(record.plugin);
      if (found && Object.keys(found.manifest.tools).length) out.add(namespaceOf(found.manifest));
    }
    return out;
  }

  // Attached plugins

  /**
   * A service's first frame. A wrong token gets a refusal that says only
   * that, and nothing is written. A second connection of the same name closes
   * the first, since a reconnecting service is the ordinary case.
   */
  hello(connection: PluginConnection, frame: { name: string; token: string; pid?: number; tools?: unknown }): { ok: true; record: AttachedPlugin } | { ok: false; reason: string } {
    const record = this.storeOf().plugin(frame.name);
    if (!record || !tokenMatches(record, frame.token)) return { ok: false, reason: 'the token is wrong' };
    let declared: AttachedPlugin = record;
    if (frame.tools !== undefined) {
      try {
        declared = declareTools(this.storeOf(), record.name, frame.tools);
      } catch (error) {
        return { ok: false, reason: (error as Error).message };
      }
    }
    const earlier = this.connections.get(record.name);
    if (earlier && earlier !== connection) {
      this.connections.delete(record.name);
      earlier.close();
    }
    this.connections.set(record.name, connection);
    pluginConnected(this.storeOf(), record.name, frame.pid, this.now());
    this.log(`plugin ${record.name}: connected${frame.pid ? ` from pid ${frame.pid}` : ''}, with ${Object.keys(declared.declaredTools).length} tool(s)`);
    this.changed();
    return { ok: true, record: this.storeOf().plugin(record.name) ?? declared };
  }

  /** A `plugin-tools` frame: the whole list again, after a change. */
  declare(name: string, tools: unknown): string[] {
    const record = declareTools(this.storeOf(), name, tools);
    this.changed();
    return Object.keys(record.declaredTools).map((tool) => pluginToolName(record, tool));
  }

  /** A `tool-result` frame, the answer to a call this bus sent. */
  result(name: string, frame: { id: string; ok: boolean; text?: string; error?: string }): void {
    const waiting = this.pending.get(frame.id);
    if (!waiting || waiting.plugin !== name) return;
    this.pending.delete(frame.id);
    waiting.settle({ ok: frame.ok, ...(frame.text !== undefined ? { text: frame.text } : {}), ...(frame.error !== undefined ? { error: frame.error } : {}) });
  }

  /** The connection closed. Its tools stay listed, and a call answers that it is not connected. */
  disconnected(name: string, connection: PluginConnection): void {
    if (this.connections.get(name) !== connection) return;
    this.connections.delete(name);
    for (const [id, waiting] of this.pending) {
      if (waiting.plugin !== name) continue;
      this.pending.delete(id);
      waiting.settle({ ok: false, error: 'the plugin disconnected before it answered' });
    }
    pluginDisconnected(this.storeOf(), name, this.now());
    this.log(`plugin ${name}: disconnected`);
    this.changed();
  }

  /** A person revoked the grant: the service hears `revoked` once, and its tools leave every list. */
  revoked(name: string): void {
    const connection = this.connections.get(name);
    this.connections.delete(name);
    if (connection) {
      connection.send({ type: 'revoked', reason: 'a person revoked the grant' });
      connection.close();
    }
    this.changed();
  }

  /** Whether an attached plugin is connected now. */
  isConnected(name: string): boolean {
    return this.connections.has(name);
  }

  /**
   * A `message` frame: one message to one session. The answer is
   * `message-result`, with `ok` or a refusal and, for a rate limit, when to
   * try again.
   */
  message(name: string, frame: { id: string; to: string; text: string; at?: string; meta?: unknown }): { ok: true } | { ok: false; error: string; retry_after_ms?: number } {
    const store = this.storeOf();
    const grant = store.plugin(name);
    const refuse = (error: string, retry?: number): { ok: false; error: string; retry_after_ms?: number } => {
      noteRefusal(store, name);
      this.log(`plugin ${name}: message ${frame.id} to ${frame.to} refused: ${error}`);
      return { ok: false, error, ...(retry !== undefined ? { retry_after_ms: retry } : {}) };
    };
    if (!grant) return refuse('no grant for this plugin');
    const target = resolveTarget(frame.to);
    if ('error' in target) return refuse(target.error);
    if (!visibleTo(grant, target)) return refuse(`the grant of plugin ${name} does not include ${frame.to}`);
    const now = this.now();
    const overall = this.take(`${name}`, MESSAGE_RATE.perMinute, MESSAGE_RATE.burst, now);
    if (overall > 0) return refuse(`over ${MESSAGE_RATE.perMinute} messages a minute`, overall);
    const one = this.take(`${name}\0${target.ownerId}`, MESSAGE_RATE.perSessionPerMinute, MESSAGE_RATE.perSessionPerMinute, now);
    if (one > 0) return refuse(`over ${MESSAGE_RATE.perSessionPerMinute} messages a minute to ${frame.to}`, one);
    const inbox = messageInbox(store, name, target, now);
    if (inboxAtCap(store, inbox.id)) return refuse(`the inbox of ${frame.to} is full; it takes more once its session reads`);
    const at = frame.at && !Number.isNaN(Date.parse(frame.at)) ? new Date(Date.parse(frame.at)).toISOString() : new Date(now).toISOString();
    const appended = commitPluginEvent(store, inbox.id, { type: 'event', id: frame.id, at, kind: 'message', text: frame.text, meta: cleanMeta(frame.meta) }, now);
    if (appended.event) this.options.watches.deliver(appended.event);
    noteMessage(store, name, now);
    return { ok: true };
  }

  /** Tell a plugin with feedback that the model read its message. */
  messageRead(record: WatchRecord, eventId: string): void {
    if (!record.messagesFrom) return;
    const grant = this.storeOf().plugin(record.messagesFrom);
    if (!grant?.feedback) return;
    this.connections.get(record.messagesFrom)?.send({ type: 'read', id: eventId });
  }

  private take(key: string, perMinute: number, burst: number, now: number): number {
    const rate = perMinute / 60_000;
    const bucket = this.buckets.get(key) ?? { tokens: burst, at: now };
    bucket.tokens = Math.min(burst, bucket.tokens + (now - bucket.at) * rate);
    bucket.at = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - bucket.tokens) / rate);
  }

  private async callAttached(name: string, tool: string, args: Record<string, unknown>, caller: ToolCaller, bound: number): Promise<{ ok: boolean; text?: string; error?: string }> {
    const connection = this.connections.get(name);
    if (!connection) {
      const record = this.storeOf().plugin(name);
      throw new WatchRefused(`plugin ${name} is not connected${record && record.connectionState !== 'never' ? ` (disconnected since ${record.connectionSince})` : ', and has never connected'}, so ${tool} has nobody to answer it.`);
    }
    const id = `t_${crypto.randomBytes(6).toString('hex')}`;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new WatchRefused(`plugin ${name} did not answer ${tool} within ${Math.round(bound / 1000)} s, the tool's bound.`));
      }, bound);
      timer.unref?.();
      this.pending.set(id, {
        plugin: name,
        settle: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
      });
      connection.send({ type: 'tool-call', id, tool, args, caller });
    });
  }

  /** Every tool this session sees: supervised watches its visibility includes, then attached grants. */
  private offered(session: SessionKey): Offered[] {
    const out: Offered[] = [];
    const from = { ownerId: session.registryId, ...(session.childId ? { childId: session.childId } : {}) };
    for (const record of this.armed()) {
      if (record.visibility !== 'machine' && !ownedBy(record, from)) continue;
      const found = this.manifest(record.plugin);
      if (!found) continue;
      for (const [tool, spec] of Object.entries(found.manifest.tools)) out.push({ name: pluginToolName(found.manifest, tool), tool, spec, plugin: found.manifest.name, target: { kind: 'watch', watchId: record.id } });
    }
    for (const grant of this.storeOf().plugins()) {
      if (!visibleTo(grant, { ownerId: session.registryId, ...(session.childId ? { ownerChildId: session.childId } : {}) })) continue;
      for (const [tool, spec] of Object.entries(grant.declaredTools)) out.push({ name: pluginToolName(grant, tool), tool, spec, plugin: grant.name, target: { kind: 'attached', name: grant.name } });
    }
    return out;
  }

  /** Watches that run a plugin and are not done: the ones whose tools a session can see. */
  private armed(): WatchRecord[] {
    return this.storeOf()
      .watches()
      .filter((record) => !record.messagesFrom && record.watchState !== 'done');
  }

  /** A plugin's manifest, read again after a short while, so an edited manifest takes effect. */
  private manifest(plugin: string): FoundPlugin | undefined {
    const cached = this.manifests.get(plugin);
    if (cached && this.now() - cached.at < MANIFEST_FRESH_MS) return cached.found;
    let found: FoundPlugin | undefined;
    try {
      found = findPlugin(plugin, this.options.roots);
    } catch {
      found = undefined;
    }
    this.manifests.set(plugin, { ...(found ? { found } : {}), at: this.now() });
    return found;
  }
}

/** Who a message goes to, as the inbox keys it. */
export type MessageTarget = { ownerId: string; ownerChildId?: string; registryId?: string };

/**
 * Resolve `session:<registry id>`, `child:<child id>`, `pane:<pane id>` or
 * `name:<agent name>` against this machine's registry and relay records. A
 * name that two agents answer to is refused with both, never guessed.
 */
export function resolveTarget(to: string): MessageTarget | { error: string } {
  const at = to.indexOf(':');
  const kind = at > 0 ? to.slice(0, at) : '';
  const value = at > 0 ? to.slice(at + 1) : '';
  if (!value || !['session', 'child', 'pane', 'name'].includes(kind)) return { error: `to is session:<registry id>, child:<child id>, pane:<pane id> or name:<agent name>, and ${JSON.stringify(to)} is none of them` };
  const parents = listParents();
  const matches: { label: string; target: MessageTarget }[] = [];
  const child = (id: string): MessageTarget => ({ ownerId: `child:${id}`, ownerChildId: id });
  for (const parent of parents) {
    const self: MessageTarget = { ownerId: parent.id, registryId: parent.id, ...(parent.childId ? { ownerChildId: parent.childId } : {}) };
    if (kind === 'session' && parent.id === value) matches.push({ label: `session ${parent.id}`, target: self });
    if (kind === 'pane' && parent.paneId === value && !parent.releasedAt) matches.push({ label: `session ${parent.id}`, target: self });
    if (kind === 'name' && parent.agentName === value && !parent.releasedAt) matches.push({ label: `session ${parent.id}`, target: self });
    for (const entry of parent.children) {
      if (entry.exitedAt && kind !== 'child') continue;
      if (kind === 'child' && entry.id === value) matches.push({ label: `child ${entry.id} of ${parent.id}`, target: child(entry.id) });
      if (kind === 'pane' && entry.paneId === value) matches.push({ label: `child ${entry.id} of ${parent.id}`, target: child(entry.id) });
      if (kind === 'name' && (entry.agentName === value || entry.name === value)) matches.push({ label: `child ${entry.id} of ${parent.id}`, target: child(entry.id) });
    }
  }
  if (kind === 'child') for (const relay of listRelayRecords()) if (relay.childId === value && !relay.retiredAt) matches.push({ label: `child ${relay.childId} of ${relay.parentId}`, target: child(relay.childId) });
  // A child and its own session's record name the same agent, so one owner key counts once.
  const unique = [...new Map(matches.map((match) => [match.target.ownerId, match])).values()];
  if (!unique.length) return { error: 'no such session' };
  if (unique.length > 1) return { error: `${to} matches ${unique.map((match) => match.label).join(' and ')}; name one of them` };
  return (unique[0] as { target: MessageTarget }).target;
}

/** Whether a grant's visibility includes a session. */
export function visibleTo(grant: Pick<AttachedPlugin, 'visibility' | 'owner' | 'sessions'>, target: { ownerId: string; ownerChildId?: string; registryId?: string }): boolean {
  if (grant.visibility === 'machine') return true;
  const ids = [target.ownerId, target.registryId, target.ownerChildId, target.ownerChildId ? `child:${target.ownerChildId}` : undefined].filter((id): id is string => Boolean(id));
  if (grant.visibility === 'owner') return Boolean(grant.owner && ids.includes(grant.owner));
  return (grant.sessions ?? []).some((id) => ids.includes(id));
}
