// The shapes of a watch (docs/design/watch-plugins.md): the record the daemon
// keeps for one running instance of a plugin, and each event in its owner's
// inbox. src/core/watches.ts is the only module that writes them, and the
// store keeps them behind the interface. Types live here so the store, the
// supervisor, the protocol and the adapters share them without importing the
// owner module.

import type { ToolSpec } from './plugin-tools.ts';

/** A cursor is opaque: the plugin hands it over, the daemon stores it with its event and hands it back. */
export type WatchCursor = unknown;

/** Where a watch stands, as `watch_list` and `bellwether doctor` print it. */
export type WatchState = 'starting' | 'running' | 'degraded' | 'waiting' | 'paused' | 'failing' | 'stalled' | 'done';

/** The states that raise a health event when a watch enters them, and the one that raises one when it comes back. */
export const HEALTH_STATES: readonly WatchState[] = ['degraded', 'waiting', 'paused', 'failing', 'stalled', 'done'];

/** Where a plugin came from: the package, or the local plugin directory. */
export type PluginSource = 'package' | 'local';

/**
 * One watch: a plugin, its parameters, its owner and where it stands. The
 * cursor and the inbox are not here: the store keeps them together, so an
 * event and its cursor commit in one call.
 */
export interface WatchRecord {
  readonly id: string;
  /** The name the owner gave it, unique among that owner's watches. */
  readonly name: string;
  /**
   * The session that receives the events, by its registry id. A watch a parent
   * registers for a child it started goes by `child:<child id>` until that
   * child's session is known, and `ownerChildId` says which child.
   */
  readonly ownerId: string;
  /** The child id the owner goes by, when the owner is a Bellwether child. */
  readonly ownerChildId?: string;
  /** The parent that registered it for a child, when one did. */
  readonly registeredBy?: string;
  readonly plugin: string;
  readonly source: PluginSource;
  /** The parameters, validated against the manifest. A preset's private values stay here, on this machine. */
  readonly params: Record<string, unknown>;
  /** The preset it came from. Secrets are read from that preset at each start, never stored. */
  readonly preset?: string;
  /** For a `lines` plugin: the instance name it keeps its own cursor under. */
  readonly instance?: string;
  /** Where a new watch starts: `now`, `beginning`, or an ISO time. */
  readonly since: string;
  readonly watchState: WatchState;
  /** Why it is in that state, in one line a person reads. */
  readonly watchStateReason?: string;
  readonly watchStateAt: string;
  readonly createdAt: string;
  /** How many times the supervisor started the plugin again after an exit or a stall. */
  readonly pluginRestarts: number;
  /** The times of the exits within the last ten minutes, which decide `failing`. */
  readonly pluginExits: readonly string[];
  readonly lastEventAt?: string;
  /** Why the source ended, once the plugin said `done`. */
  readonly doneReason?: string;
  /** Who sees the plugin's tools: its owner, or every session here when a preset said `machine`. */
  readonly visibility?: 'owner' | 'machine';
  /**
   * Set on the inbox that holds an attached plugin's messages to one session,
   * which uses a watch's inbox, delivery and receipts but runs no process.
   */
  readonly messagesFrom?: string;
}

/** One event in a watch's inbox, as the store keeps it. */
export interface WatchEvent {
  readonly watchId: string;
  readonly ownerId: string;
  /** Unique within its watch. */
  readonly id: string;
  /** When the source says it happened. */
  readonly at: string;
  readonly kind: string;
  /** The body, already cleaned of escapes and control characters, or a note that points at `bodyFile`. */
  readonly text: string;
  readonly meta?: Readonly<Record<string, string>>;
  readonly coalesce?: string;
  /** Paths inside the plugin's state directory that the event names. */
  readonly files?: readonly string[];
  /** Where a body over the inline limit went, mode 0600. */
  readonly bodyFile?: string;
  /** The bytes this event holds in the inbox, for the cap. */
  readonly bytes: number;
  /** When the daemon committed it. */
  readonly committedAt: string;
  /** Set once the harness holds it. */
  readonly queuedAt?: string;
  /** Set once the model has it, by the same proofs a message uses, or by `watch_read`. */
  readonly readAt?: string;
  /** The newer event with the same coalesce key that replaced it while it was unread. */
  readonly coalescedInto?: string;
  /** Bellwether made it, such as a health event, rather than the plugin. */
  readonly origin?: 'plugin' | 'bellwether';
}

/** What one append of an event did. */
export interface WatchAppend {
  /** The event as stored, or undefined when it was a duplicate or a cursor alone. */
  event?: WatchEvent;
  /** The id was already in the inbox, or among the ids the inbox remembers, so nothing was added. */
  duplicate: boolean;
  /** The unread events this one replaced, by its coalesce key. */
  superseded: string[];
}

/** The unread count and size of one watch's inbox, which back-pressure reads. */
export interface WatchInboxSize {
  unread: number;
  bytes: number;
}

/** Which sessions see an attached plugin's tools, and which it may message. */
export type PluginVisibility = 'machine' | 'owner' | 'sessions';

/**
 * An attached plugin: a service that runs on its own and connects to the
 * daemon with a token a person granted (docs/design/watch-plugins.md, "An
 * attached plugin is a running service"). src/core/plugins.ts is the only
 * module that writes it. The token itself is never stored, only its SHA-256.
 */
export interface AttachedPlugin {
  readonly name: string;
  readonly alias?: string;
  readonly visibility: PluginVisibility;
  /** For `owner`: the registry id of the one session. */
  readonly owner?: string;
  /** For `sessions`: the registry ids of the sessions. */
  readonly sessions?: readonly string[];
  readonly tokenSha256: string;
  readonly grantedAt: string;
  /** Whether a plugin with `feedback` hears when its message reaches the session and when the model reads it. */
  readonly feedback?: boolean;
  readonly connectionState: 'connected' | 'disconnected' | 'never';
  readonly connectionSince: string;
  readonly connectionPid?: number;
  /** The tools its latest `plugin-hello` or `plugin-tools` declared, by their part after the namespace. */
  readonly declaredTools: Readonly<Record<string, ToolSpec>>;
  readonly lastMessageAt?: string;
  /** How many messages the daemon refused, for doctor. */
  readonly messageRefusals: number;
}
