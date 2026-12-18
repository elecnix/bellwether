// The decisions a teleport makes, as pure functions of what it found, so each
// refusal can be tested on its own (issue #226). A teleport carries a session
// the way agent_move does, so it keeps every refusal move-plan.ts names but
// one: a stopped agent crosses too. It adds two of its own, each a different
// repair: a destination directory Bellwether will not create, and a
// destination with no inbound path for the notice. An adopted child crosses
// too: src/core/adopted-pane.ts holds the checks its source pane meets before
// the carry closes that pane (issue #858).
import type { ChildRoute } from './types.ts';
import type { ChildRecord } from './types.ts';
import { movePreflight, refusalText, withTeleportRefusals, type PreflightRefusal, type RefusalInput } from './move-plan.ts';
import type { ModelChange } from './model-map.ts';
/** Whether the agent ran when the teleport began. A stopped one has no tab to close. */
export type TeleportState = 'live' | 'stopped';

/** One place an agent ran, on the teleport's record. */
export interface TeleportPlace {
  host: string;
  cwd: string;
  /** The pane it ran in there. A stopped agent's pane at the source may be gone. */
  paneId?: string;
}

/** How the notice reached the teleported session. */
export interface TeleportNoticeRecord {
  /** The message that carried it. */
  readonly message?: string;
  /** The adapter that received it. */
  readonly via?: string;
  readonly receivedAt?: string;
  readonly readAt?: string;
  /** When the model read it and began a turn on it. */
  readonly takenAt?: string;
  /** Why Bellwether did not see the model take it. The message stays on the record for the session's next hello. */
  readonly undelivered?: string;
}

/**
 * One teleport on a child record (issue #226). `alive.proof` is `took-notice`
 * when the model read the notice and began a turn on it, and `detected` when
 * herdr only saw the harness start on the session, the weaker proof.
 */
/**
 * The model a teleport ran a child on in place of the one its session used,
 * each pair as `provider/model`. The child record, the teleport entry and the
 * log keep it, so a session running on a model other than the one it started
 * with says so afterwards.
 */
export interface ModelSubstitution {
  at: string;
  from: string;
  to: string;
  by: string;
}

export interface TeleportEntry {
  at: string;
  by: string;
  reason?: string;
  state: TeleportState;
  from: TeleportPlace;
  to: TeleportPlace;
  sessionFile: string;
  bytes: number;
  /** The pair the session ran on there, in place of the one it ran on before, when they differ. */
  model?: ModelChange;
  /** The route the child runs on at the destination, as it ran on the source (issue #814). */
  route?: ChildRoute;
  notice: TeleportNoticeRecord;
  alive: { at: string; proof: 'took-notice' | 'detected' };
}

export interface TeleportRefusalInput extends Omit<RefusalInput, 'exited'> {
  state: TeleportState;
  /** Why this parent may not carry the child, from src/core/authority.ts's decision table (issue #279). */
  authority?: string;
  /** Why the destination has no way to put the notice into the agent's session, when it has none. */
  inbound?: string;
}

/** A child is stopped when its record says it exited, or names no pane to close. */
export function teleportState(child: Pick<ChildRecord, 'paneId' | 'exitedAt'>): TeleportState {
  return child.exitedAt || !child.paneId ? 'stopped' : 'live';
}

export function teleportRefusals(input: TeleportRefusalInput): string[] {
  return refusalText(teleportRefusalList(input));
}

/** The same refusals, each with the fact it judges, so a carry orders them with its own. */
export function teleportRefusalList(input: TeleportRefusalInput): PreflightRefusal[] {
  // A stopped agent has no turn to cut, whatever its last status said, so move's
  // rule about a running child does not apply to it. That is the one rule a
  // teleport loosens, and the reply says so.
  const live = input.state === 'live';
  const { state: _state, inbound, targetCwdExists, ...move } = input;
  const refusals = movePreflight({ ...move, verb: 'teleport', exited: false, status: live ? input.status : 'idle' });
  // The harness check returns alone: nothing else can be judged about a harness Bellwether cannot carry.
  if (refusals.length === 1 && refusals[0]?.check === 'harness') return refusals;
  return withTeleportRefusals(refusals, { childName: input.childName, harness: input.harness, target: input.target, ...(input.targetCwd ? { targetCwd: input.targetCwd } : {}), ...(targetCwdExists === false ? { targetCwdExists: false } : {}), ...(inbound ? { inbound } : {}) });
}
