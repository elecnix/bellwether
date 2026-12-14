// One tool patches an agent's metadata (issue #593, docs/design/agent-metadata.md).
//
// `agent_patch` lists the fields it changes and leaves the rest: an omitted
// field keeps its value, and a field sent as JSON null loses it. This module
// holds the parts that need no record: reading a call's fields, the sentences
// each refusal gives, and the translation of the three names the tool took
// over, for an adapter older than the release that removed them.
//
// The work behind each field stays where it was. Depth goes through
// `grantDepth` in depth.ts, knowledge through `knowledge-write.ts`, and watch
// through `changeWatch` in watch.ts, each with the rule check it already had.
import { compareVersions } from '../daemon/handover.ts';
import type { KnowledgeParts } from './knowledge.ts';
import { knowledgeParts } from './knowledge-write.ts';

import { AGENT_PATCH_TOOL } from './tool-names.ts';
export { AGENT_PATCH_TOOL };

/** The release that brought agent_patch and took the three names out of the tool list. */
export const AGENT_PATCH_SINCE = '0.1.36';

/** The three tools agent_patch replaced, each with the field it became. */
export const REPLACED_TOOLS = { agent_grant_depth: 'depth', agent_watch: 'watch', knowledge_write: 'knowledge' } as const;
export type ReplacedTool = keyof typeof REPLACED_TOOLS;

export function isReplacedTool(name: string): name is ReplacedTool {
  return Object.hasOwn(REPLACED_TOOLS, name);
}

/** The fields a patch writes, in the order it applies them. */
export const PATCH_FIELDS = ['depth', 'knowledge', 'watch'] as const;
export type PatchField = (typeof PATCH_FIELDS)[number];

export interface DepthPatch {
  levels: number;
  request?: string;
  reason?: string;
}

/** A watch field: a threshold in minutes, null to restore its default, or absent to keep it. */
export interface WatchPatch {
  stuck_minutes?: number | null;
  inactive_minutes?: number | null;
}

/** One call, read: the target and each field the call names. */
export interface Patch {
  agent?: string;
  depth?: DepthPatch;
  /** The four parts, or null to clear the paragraph. */
  knowledge?: KnowledgeParts | null;
  /** The thresholds, or null to restore both defaults. */
  watch?: WatchPatch | null;
}

const NOTHING = 'Nothing changed.';

export const NAME_REFUSAL = `${AGENT_PATCH_TOOL} has no name field yet. A session's display name comes from its own harness, and docs/design/rename-propagation.md gives the one writer of it. The handle a parent gave a child never changes, because agent_send, agent_stop and the parent's tree address the child by it. ${NOTHING}`;

export const DEPTH_NULL_REFUSAL = `Field depth takes an object and not null: a ceiling never comes down, and levels 0 answers an open request by refusing it. ${NOTHING}`;

export function unknownFieldRefusal(field: string): string {
  return `${AGENT_PATCH_TOOL} patches depth, knowledge and watch. It has no field ${field}, and nothing changed.`;
}

/** (A): a session with a parent never raises its own ceiling. A freed one does (issue #796). */
export const SELF_DEPTH_REFUSAL = `Field depth, from this session about itself: refused. A ceiling is a parent's grant to a child, and no session with a parent raises its own. Ask with agent_request_depth, naming the work that needs the levels, and your parent answers with ${AGENT_PATCH_TOOL} on you. ${NOTHING}`;

/** (A'): a freed session raises its own ceiling, and has no request for levels 0 to refuse (issue #796). */
export const FREED_DEPTH_ZERO_REFUSAL = `Field depth, from this freed session about itself: refused. Levels 0 refuses an open request, and nobody asks a freed session for depth. Pass the levels you need, and the ceiling rises to your depth plus them. ${NOTHING}`;

/** (D): the thresholds are on the parent's record, so only the parent writes them. */
export const SELF_WATCH_REFUSAL = `Field watch, from this session about itself: refused. The watcher reads the thresholds from your parent's record of you, so only that parent writes them, and a value written here would change what it reads. ${NOTHING}`;

/** (C): a child's paragraph on another machine is that machine's to store. */
export function farKnowledgeRefusal(name: string, host: string): string {
  return `Field knowledge, about ${name} on machine ${host}: refused. That machine's daemon stores the entry, because only it knows the session id there, so its own session writes the paragraph with ${AGENT_PATCH_TOOL}. ${NOTHING}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read a call's fields, refusing a field outside the three, a name, a null
 * depth and a field of the wrong shape, all at once. A number's bounds are the
 * action's to check: this reads only what each field is.
 */
export function readPatch(args: Record<string, unknown>): Patch {
  const refusals: string[] = [];
  const patch: Patch = {};
  for (const key of Object.keys(args)) {
    if (key === 'agent' || (PATCH_FIELDS as readonly string[]).includes(key)) continue;
    refusals.push(key === 'name' ? NAME_REFUSAL : unknownFieldRefusal(key));
  }
  const agent = args['agent'];
  if (agent !== undefined && agent !== null) {
    if (typeof agent !== 'string' || !agent.trim()) refusals.push(`Field agent takes the name, id or pane of a child of this session, or nothing for this session itself. ${NOTHING}`);
    else patch.agent = agent.trim();
  }
  if ('depth' in args && args['depth'] !== undefined) {
    const depth = args['depth'];
    if (depth === null) refusals.push(DEPTH_NULL_REFUSAL);
    else if (!isObject(depth)) refusals.push(`Field depth takes an object with levels, and got ${JSON.stringify(depth)}. ${NOTHING}`);
    else {
      const extra = Object.keys(depth).filter((key) => !['levels', 'request', 'reason'].includes(key));
      if (extra.length) refusals.push(`Field depth takes levels, request and reason, and not ${extra.join(', ')}. ${NOTHING}`);
      const levels = depth['levels'];
      if (typeof levels !== 'number' || !Number.isInteger(levels) || levels < 0) refusals.push(`Field depth needs levels, a whole number: 0 refuses an open request, and n lets the child's descendants reach its depth plus n. ${NOTHING}`);
      else patch.depth = { levels, ...(typeof depth['request'] === 'string' && depth['request'].trim() ? { request: depth['request'].trim() } : {}), ...(typeof depth['reason'] === 'string' && depth['reason'].trim() ? { reason: depth['reason'].trim() } : {}) };
    }
  }
  if ('knowledge' in args && args['knowledge'] !== undefined) {
    const knowledge = args['knowledge'];
    if (knowledge === null) patch.knowledge = null;
    else if (!isObject(knowledge)) refusals.push(`Field knowledge takes the four parts as an object, or null to clear the paragraph. ${NOTHING}`);
    else {
      const extra = Object.keys(knowledge).filter((key) => !['worked_on', 'can_answer', 'would_reread', 'do_not_resume'].includes(key));
      if (extra.length) refusals.push(`Field knowledge takes worked_on, can_answer, would_reread and do_not_resume, and not ${extra.join(', ')}. ${NOTHING}`);
      else patch.knowledge = knowledgeParts(knowledge);
    }
  }
  if ('watch' in args && args['watch'] !== undefined) {
    const watch = args['watch'];
    if (watch === null) patch.watch = null;
    else if (!isObject(watch)) refusals.push(`Field watch takes stuck_minutes and inactive_minutes as an object, or null to restore both defaults. ${NOTHING}`);
    else {
      const extra = Object.keys(watch).filter((key) => !['stuck_minutes', 'inactive_minutes'].includes(key));
      if (extra.length) refusals.push(`Field watch takes stuck_minutes and inactive_minutes, and not ${extra.join(', ')}. ${NOTHING}`);
      else patch.watch = { ...('stuck_minutes' in watch ? { stuck_minutes: watch['stuck_minutes'] as number | null } : {}), ...('inactive_minutes' in watch ? { inactive_minutes: watch['inactive_minutes'] as number | null } : {}) };
    }
  }
  if (refusals.length) throw new Error(refusals.join('\n'));
  return patch;
}

/**
 * The patch an old call means, with its old meaning: the target moves to
 * agent, the arguments move into their field, and an agent_watch threshold
 * sent as null keeps its value, as it did before agent_patch.
 */
export function patchOfReplaced(name: ReplacedTool, args: Record<string, unknown>): Record<string, unknown> {
  const target = typeof args['child'] === 'string' && args['child'].trim() ? { agent: args['child'].trim() } : {};
  if (name === 'agent_grant_depth') {
    return { ...target, depth: { levels: args['levels'], ...(args['request'] === undefined ? {} : { request: args['request'] }), ...(args['reason'] === undefined ? {} : { reason: args['reason'] }) } };
  }
  if (name === 'agent_watch') {
    const watch: Record<string, unknown> = {};
    for (const key of ['stuck_minutes', 'inactive_minutes']) if (args[key] !== undefined && args[key] !== null) watch[key] = args[key];
    return { ...target, watch };
  }
  const { worked_on, can_answer, would_reread, do_not_resume } = args;
  return { ...target, knowledge: { worked_on, can_answer, would_reread, do_not_resume } };
}

/** The refusal an adapter from 0.1.36 on gets for a name that left the tool list. */
export function replacedRefusal(name: ReplacedTool): string {
  return `${name} left Bellwether in ${AGENT_PATCH_SINCE}: call ${AGENT_PATCH_TOOL} with the ${REPLACED_TOOLS[name]} field, naming the child as agent. ${NOTHING}`;
}

/**
 * Whether an adapter's call to a name agent_patch replaced is translated. The
 * daemon serves adapters older than itself, so a call from an adapter older
 * than the release that removed the name keeps working with its old meaning,
 * for as long as the daemon serves that adapter at all. An adapter that
 * reports no version it can compare counts as older, because the translation
 * only ever does what the old call did.
 */
export function translatesReplaced(adapterVersion: string | undefined): boolean {
  if (!adapterVersion) return true;
  const order = compareVersions(adapterVersion, AGENT_PATCH_SINCE);
  return order === undefined || order < 0;
}

/** The call the daemon runs for a call an adapter sent. Every other name passes through unchanged. */
export function translateCall(tool: string, args: Record<string, unknown>, adapterVersion: string | undefined): { tool: string; args: Record<string, unknown> } {
  if (!isReplacedTool(tool) || !translatesReplaced(adapterVersion)) return { tool, args };
  return { tool: AGENT_PATCH_TOOL, args: patchOfReplaced(tool, args) };
}
