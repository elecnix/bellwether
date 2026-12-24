// The one writer of watches (docs/design/watch-plugins.md, "Bellwether's own
// rules"): the records, their cursors, their states and their inbox entries.
// Every other module asks here, and `test/unit/watch-owner.test.ts` fails on
// a write to one of the fields below anywhere else. The store keeps what this
// module decides, and the supervisor, the tools and the adapters' acks call
// the transitions by name.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cutText } from './cut-text.ts';
import { watchBodiesDir, watchStateDir } from './paths.ts';
import type { Store, WatchEventDraft } from './store/interface.ts';
import { cleanLine, cleanMeta, cleanText } from './watch-fence.ts';
import type { PluginFrame } from './watch-protocol.ts';
import { HEALTH_STATES, type PluginSource, type WatchAppend, type WatchCursor, type WatchEvent, type WatchRecord, type WatchState } from './watch-types.ts';

/** The fields only this module writes, which the ownership gate scans for. */
export const WATCH_FIELD_NAMES = ['watchState', 'watchStateReason', 'watchStateAt', 'pluginRestarts', 'pluginExits', 'lastEventAt', 'doneReason', 'coalescedInto', 'queuedAt'] as const;

/** A body longer than this goes to a file, and the event names the file. */
export const INLINE_BODY_MAX = 8 * 1024;
/** How much of a spilled body the event keeps inline. */
const SPILL_PREVIEW = 600;
/** An inbox at either cap stops acknowledging and pauses its plugin. */
export const INBOX_MAX_EVENTS = 1_000;
export const INBOX_MAX_BYTES = 4 * 1024 * 1024;
/** Exits within the window that put a watch in `failing`. */
export const FAILING_EXITS = 5;
export const FAILING_WINDOW_MS = 10 * 60_000;
/**
 * The owner of a watch the daemon starts from a preset with `owner: "daemon"`
 * (issue #595). It is no registry id, since a registry id is
 * `<harness>-<session>`, so no session holds it and no retirement removes it.
 */
export const DAEMON_OWNER = 'daemon';
/** A watch's name: short, so the fence quotes it as it is. */
export const WATCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function newWatchId(): string {
  return `w_${crypto.randomBytes(6).toString('hex')}`;
}

/** What `watch_add` decided, before the record exists. */
export interface NewWatch {
  name: string;
  ownerId: string;
  ownerChildId?: string;
  registeredBy?: string;
  plugin: string;
  source: PluginSource;
  params: Record<string, unknown>;
  preset?: string;
  instance?: string;
  since: string;
  visibility?: 'owner' | 'machine';
  messagesFrom?: string;
}

/** Write a new watch in `starting`, with its own directory, and answer the record. */
export function addWatch(store: Store, input: NewWatch, now = Date.now(), id = newWatchId()): WatchRecord {
  if (!WATCH_NAME.test(input.name)) throw new Error(`${JSON.stringify(input.name)} is not a watch name: letters, digits, dots, dashes and underscores, up to 64.`);
  const at = new Date(now).toISOString();
  const record: WatchRecord = {
    id,
    name: input.name,
    ownerId: input.ownerId,
    ...(input.ownerChildId ? { ownerChildId: input.ownerChildId } : {}),
    ...(input.registeredBy ? { registeredBy: input.registeredBy } : {}),
    plugin: input.plugin,
    source: input.source,
    params: input.params,
    ...(input.preset ? { preset: input.preset } : {}),
    ...(input.instance ? { instance: input.instance } : {}),
    since: input.since,
    ...(input.visibility === 'machine' ? { visibility: 'machine' as const } : {}),
    ...(input.messagesFrom ? { messagesFrom: input.messagesFrom } : {}),
    watchState: input.messagesFrom ? 'running' : 'starting',
    watchStateAt: at,
    createdAt: at,
    pluginRestarts: 0,
    pluginExits: [],
  };
  store.putWatch(record);
  if (!input.messagesFrom) fs.mkdirSync(watchStateDir(id), { recursive: true, mode: 0o700 });
  return record;
}

/** The watches a session holds, by its registry id or by the child id it goes by. */
export function watchesOf(store: Store, owner: { ownerId?: string; childId?: string }): WatchRecord[] {
  return store.watches().filter((record) => (owner.ownerId !== undefined && record.ownerId === owner.ownerId) || (owner.childId !== undefined && (record.ownerChildId === owner.childId || record.ownerId === `child:${owner.childId}`)));
}

/** Every watch of a child follows it to the record that stands for it now (src/core/duplicates.ts). */
export function watchesFollow(store: Store, from: string, to: string): void {
  for (const watch of watchesOf(store, { childId: from })) {
    store.updateWatch(watch.id, (kept) => ({ ...kept, ...(kept.ownerChildId === from ? { ownerChildId: to } : {}), ...(kept.ownerId === `child:${from}` ? { ownerId: `child:${to}` } : {}) }));
  }
}

/** The inbox that holds one attached plugin's messages to one session, made at its first message. */
export function messageInbox(store: Store, plugin: string, owner: { ownerId: string; ownerChildId?: string }, now = Date.now()): WatchRecord {
  const found = store.watches().find((record) => record.messagesFrom === plugin && record.ownerId === owner.ownerId);
  if (found) return found;
  return addWatch(store, { name: `messages-${plugin}`.slice(0, 64), ownerId: owner.ownerId, ...(owner.ownerChildId ? { ownerChildId: owner.ownerChildId } : {}), plugin, source: 'local', params: {}, since: 'now', messagesFrom: plugin }, now);
}

/** Whether a record is a watch a person or a session added, rather than a plugin's message inbox. */
export function isWatch(record: WatchRecord): boolean {
  return !record.messagesFrom;
}

/** A watch by id, or by name among one owner's watches. */
export function findWatch(store: Store, target: string, owner?: { ownerId?: string; childId?: string }): WatchRecord | undefined {
  const pool = (owner ? watchesOf(store, owner) : store.watches()).filter(isWatch);
  return pool.find((record) => record.id === target) ?? pool.find((record) => record.name === target);
}

/** What the supervisor does about a state, for the health event's last sentence. */
function stateCourse(record: WatchRecord, state: WatchState, reason: string | undefined): string {
  switch (state) {
    case 'degraded':
      return `It is degraded: ${reason ?? 'the plugin said so'}. It keeps running, and a later event says when it recovers.`;
    case 'waiting':
      return `It is waiting: ${reason ?? 'the plugin said so'}. It goes on once that clears.`;
    case 'paused':
      return `It is paused: ${reason ?? 'its inbox is full'}. The plugin stops reading its source until watch_read brings the inbox below half its cap.`;
    case 'failing':
      return `It is failing: ${reason ?? `it exited ${FAILING_EXITS} times within 10 minutes`}. The supervisor starts it again every 5 minutes and never gives up on its own.`;
    case 'stalled':
      return `It stalled: ${reason ?? 'the plugin went silent'}. The supervisor ended it and starts it again.`;
    case 'done':
      return `Its source ended: ${reason ?? 'the plugin said so'}. Nothing more arrives, and watch_remove drops it.`;
    default:
      return `It runs again${record.watchState === 'starting' ? '' : ` after being ${record.watchState}`}.`;
  }
}

/**
 * Move a watch to a state. Entering degraded, waiting, paused, failing,
 * stalled or done raises one health event, and so does a return to running
 * from one of them. Health events share the coalesce key `health`, so the
 * owner reads the newest unread one. The same state with the same reason
 * changes nothing.
 */
export function setWatchState(store: Store, watchId: string, state: WatchState, reason: string | undefined, now = Date.now()): { record?: WatchRecord; health?: WatchEvent } {
  const before = store.watch(watchId);
  if (!before) return {};
  if (before.watchState === state && before.watchStateReason === reason) return { record: before };
  if (before.watchState === 'done' && state !== 'done') return { record: before };
  const at = new Date(now).toISOString();
  const record = store.updateWatch(watchId, (current) => {
    const { watchStateReason: _reason, ...rest } = current;
    return { ...rest, watchState: state, watchStateAt: at, ...(reason ? { watchStateReason: reason } : {}), ...(state === 'done' ? { doneReason: reason ?? 'the source ended' } : {}) };
  });
  if (!record) return {};
  const entering = HEALTH_STATES.includes(state) && (before.watchState !== state || before.watchStateReason !== reason);
  const recovering = state === 'running' && HEALTH_STATES.includes(before.watchState);
  if (!entering && !recovering) return { record };
  const text = `Watch "${record.name}" (plugin ${record.plugin}): ${stateCourse(before, state, reason)}`;
  const appended = store.appendWatchEvent(watchId, { id: `health-${crypto.randomBytes(5).toString('hex')}`, at, kind: 'health', text, coalesce: 'health', bytes: Buffer.byteLength(text), origin: 'bellwether', meta: { state } });
  return { record, ...(appended.event ? { health: appended.event } : {}) };
}

/**
 * Warn the owner about a watch without changing its state, as for a manifest
 * key this release ignores. The warning takes a coalesce key of its own, so
 * a later state change does not replace it unread.
 */
export function warnWatch(store: Store, watchId: string, topic: string, text: string, now = Date.now()): WatchEvent | undefined {
  const record = store.watch(watchId);
  if (!record) return undefined;
  const body = `Watch "${record.name}" (plugin ${record.plugin}): ${text}`;
  return store.appendWatchEvent(watchId, { id: `health-${crypto.randomBytes(5).toString('hex')}`, at: new Date(now).toISOString(), kind: 'health', text: body, coalesce: `warning:${topic}`, bytes: Buffer.byteLength(body), origin: 'bellwether', meta: { state: record.watchState, warning: topic } }).event;
}

/**
 * Count one exit of the plugin without `done`, and say whether the watch now
 * fails: five exits within ten minutes.
 */
export function recordExit(store: Store, watchId: string, now = Date.now()): { record?: WatchRecord; failing: boolean } {
  let failing = false;
  const record = store.updateWatch(watchId, (current) => {
    const exits = [...current.pluginExits, new Date(now).toISOString()].filter((at) => now - Date.parse(at) < FAILING_WINDOW_MS);
    failing = exits.length >= FAILING_EXITS;
    return { ...current, pluginExits: exits };
  });
  return { ...(record ? { record } : {}), failing };
}

/** Count a start after an exit or a stall. */
export function recordRestart(store: Store, watchId: string): WatchRecord | undefined {
  return store.updateWatch(watchId, (current) => ({ ...current, pluginRestarts: current.pluginRestarts + 1 }));
}

/**
 * Commit one event frame from a plugin, with the cursor it carries, in one
 * store call. The text is cleaned, a body over 8 KiB goes to a file of mode
 * 0600 under the watch's directory, metadata keeps its limits, and a file
 * the event names must be inside the plugin's state directory.
 */
export function commitPluginEvent(store: Store, watchId: string, frame: Extract<PluginFrame, { type: 'event' }>, now = Date.now()): WatchAppend {
  const stateDir = path.resolve(watchStateDir(watchId));
  const files = (frame.files ?? []).map((file) => {
    const resolved = path.resolve(stateDir, file);
    if (!resolved.startsWith(`${stateDir}${path.sep}`)) throw new Error(`the event names ${file}, which is outside the plugin's state directory`);
    return resolved;
  });
  const cleaned = cleanText(frame.text);
  let text = cleaned;
  let bodyFile: string | undefined;
  if (Buffer.byteLength(cleaned) > INLINE_BODY_MAX) {
    const dir = watchBodiesDir(watchId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    bodyFile = path.join(dir, `${frame.id.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 100)}-${crypto.randomBytes(3).toString('hex')}.txt`);
    fs.writeFileSync(bodyFile, cleaned, { mode: 0o600 });
    text = `${cutText(cleaned, SPILL_PREVIEW)}…`;
  }
  const meta = cleanMeta(frame.meta);
  const draft: WatchEventDraft = {
    id: frame.id,
    at: frame.at,
    kind: cleanLine(frame.kind, 64) || 'event',
    text,
    ...(Object.keys(meta).length ? { meta } : {}),
    ...(frame.coalesce !== undefined ? { coalesce: frame.coalesce } : {}),
    ...(files.length ? { files } : {}),
    ...(bodyFile ? { bodyFile } : {}),
    bytes: Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(meta)),
    origin: 'plugin',
    committedAt: new Date(now).toISOString(),
  };
  const appended = store.appendWatchEvent(watchId, draft, frame.hasCursor ? frame.cursor : undefined);
  if (appended.event) store.updateWatch(watchId, (current) => ({ ...current, lastEventAt: appended.event?.committedAt ?? current.lastEventAt }));
  else if (bodyFile) fs.rmSync(bodyFile, { force: true });
  return appended;
}

/** Commit a cursor alone: the plugin moved past items it filtered out. */
export function commitCursor(store: Store, watchId: string, cursor: WatchCursor): void {
  store.appendWatchEvent(watchId, null, cursor);
}

/** The harness holds the event. */
export function markEventQueued(store: Store, watchId: string, eventId: string, at = new Date().toISOString()): boolean {
  return store.markWatchEventQueued(watchId, eventId, at);
}

/** The model has the event, by the transcript, by pi's message_end, or because watch_read returned it. */
export function markEventRead(store: Store, watchId: string, eventId: string, at = new Date().toISOString()): boolean {
  return store.markWatchEventRead(watchId, eventId, at);
}

/** Whether the inbox has reached either cap. */
export function inboxAtCap(store: Store, watchId: string): boolean {
  const size = store.watchInboxSize(watchId);
  return size.unread >= INBOX_MAX_EVENTS || size.bytes >= INBOX_MAX_BYTES;
}

/** Whether the owner has read the inbox below half of both caps, which resumes a paused plugin. */
export function inboxBelowHalf(store: Store, watchId: string): boolean {
  const size = store.watchInboxSize(watchId);
  return size.unread < INBOX_MAX_EVENTS / 2 && size.bytes < INBOX_MAX_BYTES / 2;
}

/** Remove a watch, its cursor, its inbox and its files, and answer how many unread events went with it. */
export function removeWatch(store: Store, watchId: string): number | undefined {
  return store.removeWatch(watchId);
}

/** A done watch whose last event was read a day ago leaves with the prune, as a read event does. */
export function pruneWatches(store: Store, now = Date.now()): string[] {
  const removed: string[] = [];
  for (const record of store.watches()) {
    store.pruneWatchEvents(record.id, now);
    if (record.watchState !== 'done' || now - Date.parse(record.watchStateAt) < 24 * 60 * 60_000) continue;
    if (store.watchInboxSize(record.id).unread > 0) continue;
    store.removeWatch(record.id);
    removed.push(record.id);
  }
  return removed;
}
