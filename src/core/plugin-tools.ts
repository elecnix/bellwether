// How a plugin's tool is named and checked (docs/design/watch-plugins.md,
// "Declaring and naming a tool"). Every tool a session sees from a plugin
// goes by `<namespace>__<tool>`, where the namespace is the plugin's alias or
// its name. This file is the one place that builds or checks such a name, so
// a change to the rule changes it here and nowhere else.
//
// The rule and its numbers: the whole name stays at most 64 characters and
// the tool part matches `[a-z0-9_-]{1,48}`. The Messages API takes a name of
// up to 128 characters, and Claude Code drops an MCP tool whose full name,
// `mcp__plugin_bellwether_bellwether__<namespace>__<tool>`, is longer than
// that. pi's MCP client and providers such as OpenAI stop at 64, which is the
// tighter bound and the one kept here.
import { DEFAULT_STRING_MAX, WatchRefused, type JsonSchema } from './watch-plugins.ts';

/** The separator between a plugin's namespace and its tool. */
export const TOOL_SEPARATOR = '__';
/** The longest whole name, `<namespace>__<tool>`. */
export const TOOL_NAME_MAX = 64;
/** A tool's own part. */
export const TOOL_PART = /^[a-z0-9_-]{1,48}$/;
/** A plugin's alias, which takes the place of its name in the namespace. */
export const PLUGIN_ALIAS = /^[a-z0-9-]{1,32}$/;
/** The prefixes Bellwether's own tools use, which no namespace may take. */
export const BUILT_IN_PREFIXES = ['agent_', 'watch_', 'secret_', 'peer_', 'plugin_', 'parent_', 'cron_'] as const;
/** The deepest a tool schema may nest. */
export const SCHEMA_DEPTH_MAX = 4;
/** How long a call waits for its result unless the tool sets less. */
export const CALL_TIMEOUT_MS = 60_000;

/** A tool as a plugin declares it. */
export interface ToolSpec {
  description: string;
  schema: JsonSchema;
  /** A bound below the default 60 s. */
  timeoutSeconds?: number;
}

/** The namespace a plugin's tools go under: its alias when it has one, else its name. */
export function namespaceOf(plugin: { name: string; alias?: string }): string {
  return plugin.alias ?? plugin.name;
}

/** The name a session sees for one tool of one plugin. */
export function pluginToolName(plugin: { name: string; alias?: string }, tool: string): string {
  return `${namespaceOf(plugin)}${TOOL_SEPARATOR}${tool}`;
}

/** The namespace and tool a session's call names, or undefined for a name with no plugin namespace. */
export function splitToolName(name: string): { namespace: string; tool: string } | undefined {
  const at = name.indexOf(TOOL_SEPARATOR);
  if (at <= 0) return undefined;
  const namespace = name.slice(0, at);
  const tool = name.slice(at + TOOL_SEPARATOR.length);
  return tool ? { namespace, tool } : undefined;
}

/** Refuse a namespace that a built-in uses, or that another plugin already holds. */
export function checkNamespace(plugin: { name: string; alias?: string }, taken: ReadonlySet<string> = new Set()): void {
  if (plugin.alias !== undefined && !PLUGIN_ALIAS.test(plugin.alias)) throw new WatchRefused(`The alias ${JSON.stringify(plugin.alias)} of plugin ${plugin.name} is not 1 to 32 characters of lower case letters, digits and dashes.`);
  const namespace = namespaceOf(plugin);
  // A namespace holds no underscore, so only one that is a prefix's stem, such as `agent`, makes a name a built-in's prefix would.
  const prefix = BUILT_IN_PREFIXES.find((built) => `${namespace}${TOOL_SEPARATOR}`.startsWith(built));
  if (prefix) throw new WatchRefused(`The namespace ${namespace} of plugin ${plugin.name} takes the prefix ${prefix} of Bellwether's own tools.`);
  if (taken.has(namespace)) throw new WatchRefused(`The namespace ${namespace} of plugin ${plugin.name} belongs to another registered plugin. Give this one an alias.`);
}

/**
 * Check every tool a plugin declares: the tool part, the whole name's length
 * under the plugin's namespace, and the schema. Answers the declarations with
 * their whole names, in the order given.
 */
export function checkTools(plugin: { name: string; alias?: string }, tools: unknown): { name: string; tool: string; spec: ToolSpec }[] {
  if (tools === undefined) return [];
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)) throw new WatchRefused(`The tools of plugin ${plugin.name} are an object of tool names.`);
  const out: { name: string; tool: string; spec: ToolSpec }[] = [];
  for (const [tool, raw] of Object.entries(tools as Record<string, unknown>)) {
    if (!TOOL_PART.test(tool)) throw new WatchRefused(`The tool ${JSON.stringify(tool)} of plugin ${plugin.name} is not 1 to 48 characters of lower case letters, digits, underscores and dashes.`);
    const name = pluginToolName(plugin, tool);
    if (name.length > TOOL_NAME_MAX) throw new WatchRefused(`The tool name ${name} is ${name.length} characters, over the ${TOOL_NAME_MAX} the harnesses take. Shorten the tool, or give plugin ${plugin.name} a shorter alias.`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WatchRefused(`The tool ${name} needs a description and a schema.`);
    const spec = raw as Record<string, unknown>;
    if (typeof spec['description'] !== 'string' || !spec['description'].trim() || spec['description'].length > 1_000) throw new WatchRefused(`The tool ${name} needs a description of at most 1,000 characters.`);
    checkSchema(spec['schema'], name);
    const timeout = spec['timeoutSeconds'];
    if (timeout !== undefined && (typeof timeout !== 'number' || !(timeout > 0) || timeout > CALL_TIMEOUT_MS / 1000)) throw new WatchRefused(`The tool ${name} sets timeoutSeconds above 0 and at most ${CALL_TIMEOUT_MS / 1000}.`);
    out.push({ name, tool, spec: { description: spec['description'], schema: spec['schema'] as JsonSchema, ...(typeof timeout === 'number' ? { timeoutSeconds: timeout } : {}) } });
  }
  return out;
}

/**
 * A tool schema the daemon stores: a top-level object that takes no field it
 * does not name, every string with a bound, and no deeper than four levels.
 */
export function checkSchema(schema: unknown, name: string): void {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || (schema as JsonSchema).type !== 'object') throw new WatchRefused(`The schema of ${name} is a JSON Schema of type object.`);
  const walk = (node: JsonSchema, at: string, depth: number): void => {
    if (depth > SCHEMA_DEPTH_MAX) throw new WatchRefused(`The schema of ${name} nests deeper than ${SCHEMA_DEPTH_MAX} levels at ${at}.`);
    if (node.type === 'object') {
      if (node.additionalProperties !== false) throw new WatchRefused(`The schema of ${name} sets additionalProperties: false on every object, and ${at} does not.`);
      for (const [key, inner] of Object.entries(node.properties ?? {})) walk(inner, `${at}.${key}`, depth + 1);
    } else if (node.type === 'string') {
      if (typeof node.maxLength !== 'number' || node.maxLength > DEFAULT_STRING_MAX * 16) throw new WatchRefused(`The schema of ${name} bounds every string with maxLength, and ${at} has none.`);
    } else if (node.type === 'array') {
      if (!node.items) throw new WatchRefused(`The schema of ${name} gives items for every list, and ${at} has none.`);
      walk(node.items, `${at}[]`, depth + 1);
    } else if (node.type !== 'number' && node.type !== 'integer' && node.type !== 'boolean') throw new WatchRefused(`The schema of ${name} gives every field a type, and ${at} has none.`);
  };
  walk(schema as JsonSchema, 'args', 1);
}
