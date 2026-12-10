// The daemon's side of watches (docs/design/watch-plugins.md): the five tools,
// delivery of each committed event to its owner's adapters, their acks, the
// replay at a hello, and a parent's watch for a child on another machine. The
// supervisor runs the plugins; src/core/watches.ts writes every record; this
// module decides who asked and who receives.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { watchesDir } from '../core/paths.ts';
import { cleanText, composeWatchEvent, pickMarker, type WatchPushEvent } from '../core/watch-fence.ts';
import { findPlugin, listPlugins, missingBinaries, readPresets, validateParams, WatchRefused, type FoundPlugin, type PluginRoots } from '../core/watch-plugins.ts';
import { addWatch, DAEMON_OWNER, findWatch, isWatch, markEventQueued, markEventRead, removeWatch, watchesOf, WATCH_NAME } from '../core/watches.ts';
import { store as openedStore } from '../core/store/index.ts';
import type { Store } from '../core/store/interface.ts';
import type { WatchEvent, WatchRecord } from '../core/watch-types.ts';
import type { WatchEventPush } from './protocol.ts';
import { visibleTo } from '../core/plugins.ts';
import { pluginLines } from '../core/watch-report.ts';
import { pluginToolName } from '../core/plugin-tools.ts';
import type { WatchSupervisor } from './watch-supervisor.ts';
import { LOCAL_HOST, hostOf } from '../core/machine.ts';
import type { ParentRecord } from '../core/types.ts';

export const WATCH_ADD_TOOL = 'watch_add';
export const WATCH_LIST_TOOL = 'watch_list';
export const WATCH_READ_TOOL = 'watch_read';
export const WATCH_REMOVE_TOOL = 'watch_remove';
export const WATCH_TOOL_NAMES = [WATCH_ADD_TOOL, WATCH_LIST_TOOL, WATCH_READ_TOOL, WATCH_REMOVE_TOOL] as const;

/** How many events `watch_read` returns at most, and by default. */
const READ_MAX = 100;
const READ_DEFAULT = 20;
/** How long `watch_add` waits for the plugin's first word before it answers. */
const FIRST_WORD_MS = 3_000;
const INSTANCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The machines other than this one where this daemon holds child records, as
 * the records name them, which a watch the daemon owns hears of (issue #595).
 */
export function machinesWithChildren(parents: readonly ParentRecord[]): string[] {
  return [...new Set(parents.flatMap((parent) => parent.children.map((child) => hostOf(child))).filter((host) => host !== LOCAL_HOST))].sort();
}

/** Who receives a watch's events: a session by its registry id, or a child by the id its spawn gave it. */
export interface WatchOwner {
  ownerId: string;
  ownerChildId?: string;
  /** The parent that registered it for a child, when one did. */
  registeredBy?: string;
}

/** One connection of the owner, as the daemon holds it. */
export interface OwnerConnection {
  push(frame: WatchEventPush): void;
  /** Whether its hello accepts `watch`. */
  takesWatch: boolean;
  /** For Claude Code: the channel entry that loaded Bellwether, null for none, undefined when the adapter did not say. */
  channel?: string | null;
}

export interface WatchServiceOptions {
  supervisor: WatchSupervisor;
  /** The owner's connections on this machine. */
  connections: (owner: { ownerId: string; ownerChildId?: string }) => OwnerConnection[];
  store?: () => Store;
  roots?: PluginRoots;
  presets?: string;
  log?: (message: string) => void;
  now?: () => number;
  /** Check a plugin that declares tools before its watch is added: its namespace, and one watch of it per session. */
  checkTools?: (found: FoundPlugin, owner: { ownerId: string; ownerChildId?: string }, visibility: 'owner' | 'machine') => void;
  /** The model read an event: an attached plugin with feedback hears it for its message. */
  onRead?: (record: WatchRecord, eventId: string) => void;
  /** A watch came or went, so the plugin tools a session sees may have changed. */
  changed?: () => void;
}

export class WatchService {
  private readonly options: WatchServiceOptions;
  private readonly storeOf: () => Store;
  private readonly log: (message: string) => void;
  private readonly now: () => number;

  constructor(options: WatchServiceOptions) {
    this.options = options;
    this.storeOf = options.store ?? (() => openedStore());
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
  }

  /** Push one committed event to every connection of its owner that takes watch events. */
  deliver(event: WatchEvent): void {
    const record = this.storeOf().watch(event.watchId);
    if (!record) return;
    const connections = this.options.connections(record).filter((connection) => connection.takesWatch);
    if (!connections.length) return;
    const unread = this.unreadCounts(record);
    const frame: WatchEventPush = { type: 'watch-event', events: [this.pushed(record, event)], unread };
    for (const connection of connections) connection.push(frame);
  }

  /** Replay an owner's unread events to a connection that just said hello, oldest first within each watch. */
  replay(owner: { ownerId: string; ownerChildId?: string }, connection: OwnerConnection): number {
    if (!connection.takesWatch) return 0;
    const records = watchesOf(this.storeOf(), { ownerId: owner.ownerId, ...(owner.ownerChildId ? { childId: owner.ownerChildId } : {}) });
    const events: WatchPushEvent[] = [];
    const unread: Record<string, number> = {};
    for (const record of records) {
      const waiting = this.storeOf().watchEvents(record.ownerId, { watchId: record.id, unread: true });
      unread[record.id] = waiting.length;
      for (const event of waiting) events.push(this.pushed(record, event));
    }
    if (events.length) connection.push({ type: 'watch-event', events, unread, replay: true });
    return events.length;
  }

  /** An adapter's ack: the harness holds an event, or its model has it. Only the owner's own connection counts. */
  ack(from: { ownerId: string; childId?: string }, watchId: string, eventId: string, outcome: 'queued' | 'read'): boolean {
    const record = this.storeOf().watch(watchId);
    if (!record || !ownedBy(record, from)) return false;
    const at = new Date(this.now()).toISOString();
    if (outcome === 'queued') {
      const changed = markEventQueued(this.storeOf(), watchId, eventId, at);
      if (changed) this.options.supervisor.feedback(watchId, eventId, 'delivered');
      return changed;
    }
    const changed = markEventRead(this.storeOf(), watchId, eventId, at);
    if (changed) {
      this.options.supervisor.feedback(watchId, eventId, 'read');
      this.options.supervisor.readSome(watchId);
      this.options.onRead?.(record, eventId);
    }
    return changed;
  }

  /**
   * `watch_add`: a plugin and parameters from the caller, or a preset from
   * this machine's file, for an owner. A secret comes only from a preset.
   */
  async add(owner: WatchOwner, args: Record<string, unknown>): Promise<string> {
    const plugin = optionalString(args['plugin']);
    const presetName = optionalString(args['preset']);
    if (Boolean(plugin) === Boolean(presetName)) throw new WatchRefused('watch_add takes a plugin with its params, or a preset, and not both.');
    const since = optionalString(args['since']) ?? 'now';
    if (since !== 'now' && since !== 'beginning' && Number.isNaN(Date.parse(since))) throw new WatchRefused(`since is now, beginning or an ISO time, and ${JSON.stringify(since)} is none of them.`);
    const instance = optionalString(args['instance']);
    if (instance !== undefined && !INSTANCE.test(instance)) throw new WatchRefused('instance is letters, digits, dots, dashes and underscores, up to 64, starting with a letter or digit.');
    let pluginName: string;
    let params: Record<string, unknown>;
    let visibility: 'owner' | 'machine' = 'owner';
    if (presetName) {
      if (args['params'] !== undefined) throw new WatchRefused(`A preset gives its own parameters, so watch_add with preset ${presetName} takes only name, since and instance.`);
      const preset = readPresets(this.options.presets)[presetName];
      if (!preset) throw new WatchRefused(`This machine's presets file has no preset named ${presetName}. watch_list names the presets it has.`);
      if (preset.owner === 'daemon') throw new WatchRefused(`Preset ${presetName} belongs to the daemon, which starts its watch itself for the whole machine, so no session adds it.`);
      pluginName = preset.plugin;
      params = preset.params;
      if (preset.visibility === 'machine') visibility = 'machine';
    } else {
      pluginName = plugin as string;
      const given = args['params'] ?? {};
      if (!given || typeof given !== 'object' || Array.isArray(given)) throw new WatchRefused('params is an object.');
      params = given as Record<string, unknown>;
    }
    const found = findPlugin(pluginName, this.options.roots);
    if (!presetName && found.manifest.secrets.length) throw new WatchRefused(`Plugin ${pluginName} needs ${found.manifest.secrets.join(', ')}, and only a preset on this machine supplies a secret. Ask the person who runs this machine for a preset, and add the watch with preset.`);
    validateParams(found.manifest, params);
    const missing = missingBinaries(found.manifest.requires);
    if (missing.length) throw new WatchRefused(`Plugin ${pluginName} needs ${missing.join(', ')} on the daemon's PATH, and ${missing.length === 1 ? 'it is' : 'they are'} not there.`);
    const store = this.storeOf();
    if (found.manifest.exclusive === 'machine') {
      const holder = store.watches().find((record) => record.plugin === pluginName && record.watchState !== 'done');
      if (holder) throw new WatchRefused(`Plugin ${pluginName} allows one watch per machine, and watch "${holder.name}" (${holder.id}) has it.`);
    }
    const name = optionalString(args['name']) ?? presetName ?? pluginName;
    if (!WATCH_NAME.test(name)) throw new WatchRefused(`${JSON.stringify(name)} is not a watch name: letters, digits, dots, dashes and underscores, up to 64.`);
    const taken = watchesOf(store, { ownerId: owner.ownerId, ...(owner.ownerChildId ? { childId: owner.ownerChildId } : {}) }).find((record) => record.name === name);
    if (taken) throw new WatchRefused(`This session already has a watch named ${name} (${taken.id}). Give another name, or remove that one with watch_remove.`);
    this.options.checkTools?.(found, owner, visibility);
    const record = addWatch(store, { name, ...owner, plugin: pluginName, source: found.source, params, ...(presetName ? { preset: presetName } : {}), ...(instance ? { instance } : {}), since, visibility }, this.now());
    this.options.changed?.();
    this.log(`watch ${record.id}: ${owner.registeredBy ? `${owner.registeredBy} added it for ${owner.ownerChildId}` : `${owner.ownerId} added it`}, plugin ${pluginName}${presetName ? ` from preset ${presetName}` : ''}`);
    this.options.supervisor.start(record.id);
    await this.options.supervisor.firstWord(record.id, FIRST_WORD_MS);
    const now = store.watch(record.id) ?? record;
    const cursor = store.watchCursor(record.id);
    const lines = [
      `Added watch "${now.name}" (${now.id}), plugin ${now.plugin}${now.preset ? ` from preset ${now.preset}` : ''}, for ${owner.registeredBy ? `child ${owner.ownerChildId}` : 'this session'}.`,
      `State: ${now.watchState}${now.watchStateReason ? `, ${now.watchStateReason}` : ''}.`,
      cursor ? `First cursor: ${JSON.stringify(cursor.cursor).slice(0, 200)}.` : `First cursor: none yet. A new watch starts at ${since === 'now' ? 'now, with no backlog' : since}, and the plugin commits its cursor with its first event.`,
    ];
    const reach = this.reachLine(now);
    if (reach) lines.push(reach);
    return lines.join('\n');
  }

  /** `watch_list`: an owner's watches, and the plugins and presets this machine offers. */
  list(owner: { ownerId: string; ownerChildId?: string }, registeredBy?: string): string {
    const store = this.storeOf();
    const mine = watchesOf(store, { ownerId: owner.ownerId, ...(owner.ownerChildId ? { childId: owner.ownerChildId } : {}) }).filter(isWatch);
    const forChildren = registeredBy ? store.watches().filter((record) => isWatch(record) && record.registeredBy === registeredBy && !mine.includes(record)) : [];
    const lines: string[] = [];
    const describe = (record: WatchRecord, forWhom = ''): void => {
      const unread = store.watchInboxSize(record.id).unread;
      const last = record.lastEventAt ? `last event ${age(this.now(), record.lastEventAt)} ago` : 'no event yet';
      lines.push(`- ${record.name} (${record.id})${forWhom}: plugin ${record.plugin}, ${record.watchState}${record.watchStateReason ? ` (${record.watchStateReason})` : ''}, ${last}, ${unread} unread, ${record.pluginRestarts} restart${record.pluginRestarts === 1 ? '' : 's'}, cursor ${store.watchCursor(record.id) ? `from ${record.lastEventAt ? `${age(this.now(), record.lastEventAt)} ago` : 'a cursor frame'}` : 'none yet'}.`);
      const tail = this.options.supervisor.stderrTail(record.id);
      if (tail.length) lines.push(`  stderr: ${tail.map((line) => cleanText(line).slice(0, 200)).join(' | ')}`);
    };
    if (mine.length) {
      lines.push(`Watches of this session (${mine.length}):`);
      for (const record of mine) describe(record);
    } else lines.push('This session has no watch.');
    if (forChildren.length) {
      lines.push(`Watches this session added for its children (${forChildren.length}):`);
      for (const record of forChildren) describe(record, ` for child ${record.ownerChildId ?? record.ownerId}`);
    }
    const reach = mine[0] ? this.reachLine(mine[0]) : undefined;
    if (reach) lines.push(reach);
    const attached = store.plugins().filter((grant) => visibleTo(grant, owner));
    if (attached.length) {
      lines.push(`Attached plugins this session sees (${attached.length}):`);
      for (const line of pluginLines(attached, this.now())) lines.push(`- ${line.replace(/^\S+\s+plugin: /, '')}`);
    }
    const plugins = listPlugins(this.options.roots);
    lines.push(plugins.length ? `Plugins on this machine: ${plugins.map((found) => `${found.manifest.name} (${found.source}${found.manifest.secrets.length ? ', needs a preset' : ''}${Object.keys(found.manifest.tools).length ? `, tools ${Object.keys(found.manifest.tools).map((tool) => pluginToolName(found.manifest, tool)).join(', ')}` : ''})`).join(', ')}.` : 'This machine has no plugin installed.');
    let presets: string[] = [];
    try {
      presets = Object.entries(readPresets(this.options.presets)).map(([name, preset]) => `${name} (plugin ${preset.plugin})`);
    } catch (error) {
      lines.push(`The presets file is refused: ${(error as Error).message}`);
    }
    if (presets.length) lines.push(`Presets on this machine: ${presets.join(', ')}.`);
    return lines.join('\n');
  }

  /** `watch_read`: unread events, fenced as data, which this marks read because the model asked for them. */
  read(owner: { ownerId: string; ownerChildId?: string }, args: Record<string, unknown>): string {
    const store = this.storeOf();
    const target = optionalString(args['watch']);
    const records = target ? [this.ownedWatch(owner, target)] : watchesOf(store, { ownerId: owner.ownerId, ...(owner.ownerChildId ? { childId: owner.ownerChildId } : {}) });
    const limitArg = args['limit'];
    const limit = typeof limitArg === 'number' && Number.isInteger(limitArg) && limitArg > 0 ? Math.min(limitArg, READ_MAX) : READ_DEFAULT;
    const blocks: string[] = [];
    let left = 0;
    for (const record of records) {
      const waiting = store.watchEvents(record.ownerId, { watchId: record.id, unread: true });
      const taken = waiting.slice(0, Math.max(0, limit - blocks.length));
      left += waiting.length - taken.length;
      for (const event of taken) {
        blocks.push(composeWatchEvent(this.pushed(record, event), this.now()));
        markEventRead(store, record.id, event.id, new Date(this.now()).toISOString());
        this.options.supervisor.feedback(record.id, event.id, 'read');
        this.options.onRead?.(record, event.id);
      }
      this.options.supervisor.readSome(record.id);
    }
    if (!blocks.length) return target ? `Watch ${target} has no unread event.` : 'No watch of this session has an unread event.';
    return `${blocks.join('\n\n')}${left ? `\n\n${left} more unread event${left === 1 ? '' : 's'} wait; call watch_read again.` : ''}`;
  }

  /** `watch_remove`: stop the plugin and drop the cursor with the unread events. */
  async remove(owner: { ownerId: string; ownerChildId?: string }, args: Record<string, unknown>, registeredBy?: string): Promise<string> {
    const target = optionalString(args['watch']);
    if (!target) throw new WatchRefused('watch_remove needs watch, by id or name.');
    const record = this.ownedWatch(owner, target, registeredBy);
    return this.removeRecord(record, 'watch_remove');
  }

  /**
   * Start the watches the daemon owns, as it starts (issue #595): one per
   * preset that says `owner: "daemon"`, kept across a restart or a hand-over
   * by its record, and removed once its preset no longer says so. A preset
   * this daemon cannot run is logged and left out, and the next start tries
   * it again.
   */
  async armDaemonWatches(): Promise<void> {
    const store = this.storeOf();
    let presets: ReturnType<typeof readPresets> = {};
    try {
      presets = readPresets(this.options.presets);
    } catch (error) {
      this.log(`daemon watches: the presets file is refused, so this start adds none: ${(error as Error).message}`);
      return;
    }
    const owned = store.watches().filter((record) => record.ownerId === DAEMON_OWNER);
    for (const record of owned) {
      const preset = record.preset ? presets[record.preset] : undefined;
      if (preset?.owner === 'daemon' && preset.plugin === record.plugin) continue;
      await this.removeRecord(record, `the daemon, since preset ${record.preset ?? '(none)'} no longer gives it to the daemon`);
    }
    for (const [name, preset] of Object.entries(presets)) {
      if (preset.owner !== 'daemon' || owned.some((record) => record.preset === name && store.watch(record.id))) continue;
      try {
        if (!WATCH_NAME.test(name)) throw new WatchRefused(`${JSON.stringify(name)} is not a watch name: letters, digits, dots, dashes and underscores, up to 64.`);
        const found = findPlugin(preset.plugin, this.options.roots);
        validateParams(found.manifest, preset.params);
        if (Object.keys(found.manifest.tools).length) throw new WatchRefused(`Plugin ${preset.plugin} declares tools, and a watch the daemon owns has no session to call them.`);
        const holder = found.manifest.exclusive === 'machine' ? store.watches().find((record) => record.plugin === preset.plugin && record.watchState !== 'done') : undefined;
        if (holder) throw new WatchRefused(`Plugin ${preset.plugin} allows one watch per machine, and watch "${holder.name}" (${holder.id}) of ${holder.ownerId} has it.`);
        const record = addWatch(store, { name, ownerId: DAEMON_OWNER, plugin: preset.plugin, source: found.source, params: preset.params, preset: name, since: 'now', visibility: 'machine' }, this.now());
        this.log(`watch ${record.id}: the daemon added it from preset ${name}, plugin ${preset.plugin}`);
      } catch (error) {
        this.log(`daemon watches: preset ${name} was not added: ${(error as Error).message}`);
      }
    }
  }

  /** Remove a watch by whoever may: the tool, retirement, `bellwether watch remove`. */
  async removeRecord(record: WatchRecord, by: string): Promise<string> {
    await this.options.supervisor.forget(record.id);
    const unread = removeWatch(this.storeOf(), record.id) ?? 0;
    this.options.changed?.();
    this.log(`watch ${record.id}: removed by ${by}, with ${unread} unread event${unread === 1 ? '' : 's'}`);
    return `Removed watch "${record.name}" (${record.id}). ${unread} unread event${unread === 1 ? '' : 's'} went with it.`;
  }

  /** Remove every watch an owner holds, as its retirement does. */
  async removeOwned(owner: { ownerId?: string; childId?: string }, by: string): Promise<string[]> {
    const removed: string[] = [];
    for (const record of watchesOf(this.storeOf(), owner)) {
      await this.removeRecord(record, by);
      removed.push(record.id);
    }
    return removed;
  }

  /** A watch this owner may act on, by id or name. Another session's watch reads as missing. */
  private ownedWatch(owner: { ownerId: string; ownerChildId?: string }, target: string, registeredBy?: string): WatchRecord {
    const store = this.storeOf();
    const record = findWatch(store, target, { ownerId: owner.ownerId, ...(owner.ownerChildId ? { childId: owner.ownerChildId } : {}) }) ?? (registeredBy ? store.watches().find((entry) => entry.registeredBy === registeredBy && (entry.id === target || entry.name === target)) : undefined);
    if (!record) throw new WatchRefused(`This session has no watch ${JSON.stringify(target)}. watch_list names its watches.`);
    return record;
  }

  private unreadCounts(record: WatchRecord): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const each of watchesOf(this.storeOf(), { ownerId: record.ownerId, ...(record.ownerChildId ? { childId: record.ownerChildId } : {}) })) counts[each.id] = this.storeOf().watchInboxSize(each.id).unread;
    return counts;
  }

  private pushed(record: WatchRecord, event: WatchEvent): WatchPushEvent {
    return {
      watchId: record.id,
      watchName: record.name,
      plugin: record.plugin,
      id: event.id,
      at: event.at,
      kind: event.kind,
      text: event.text,
      ...(event.meta ? { meta: { ...event.meta } } : {}),
      ...(event.bodyFile ? { bodyFile: event.bodyFile } : {}),
      ...(event.files ? { files: [...event.files] } : {}),
      marker: pickMarker(event.id, event.text, () => this.markerSuffix(record.id, event.id)),
      ...(record.messagesFrom ? { source: 'message' as const } : {}),
      sentAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * The suffix of an event's marker: keyed by a secret this machine keeps, so
   * a body cannot guess it, and the same at each push of one event, so an
   * adapter finds an event the model already read in the transcript and does
   * not put it in the session twice.
   */
  private markerSuffix(watchId: string, eventId: string): string {
    return crypto.createHmac('sha256', this.markerKey()).update(`${watchId}\0${eventId}`).digest('hex').slice(0, 8);
  }

  private key: Buffer | undefined;
  private markerKey(): Buffer {
    if (this.key) return this.key;
    const file = path.join(watchesDir(), 'marker.key');
    try {
      this.key = fs.readFileSync(file);
    } catch {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const fresh = crypto.randomBytes(32);
      try {
        fs.writeFileSync(file, fresh, { mode: 0o600, flag: 'wx' });
        this.key = fresh;
      } catch {
        this.key = fs.readFileSync(file);
      }
    }
    return this.key;
  }

  /** Why the owner's events wait in the inbox, when no adapter of the owner takes them now. */
  private reachLine(record: WatchRecord): string | undefined {
    const connections = this.options.connections(record);
    if (connections.some((connection) => connection.takesWatch)) return undefined;
    if (!connections.length) return 'No adapter of the owner is connected to this machine\'s daemon now, so the events wait in the inbox until one says hello.';
    // Only a Claude Code adapter reports its channel entry, and null says Bellwether loaded as a server alone.
    if (connections.some((connection) => connection.channel === null)) return 'This Claude Code session loaded Bellwether as a server and not as a channel, so its events wait in the inbox. watch_read returns them, and a session started with Bellwether\'s channel flag receives them as they arrive.';
    return 'The owner\'s Bellwether adapter predates watch events, so they wait in the inbox. watch_read returns them, and an adapter from this release receives them as they arrive.';
  }
}

/** Whether a connection's identity is a watch's owner. */
export function ownedBy(record: Pick<WatchRecord, 'ownerId' | 'ownerChildId'>, from: { ownerId: string; childId?: string }): boolean {
  if (record.ownerId === from.ownerId) return true;
  if (!from.childId) return false;
  return record.ownerChildId === from.childId || record.ownerId === `child:${from.childId}`;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function age(now: number, at: string): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (seconds < 120) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes} min`;
  return `${Math.round(minutes / 60)} h`;
}
