// The provider and model a pi child runs on at the destination of a teleport.
//
// A pi session runs on a provider and model pair, and the destination may not
// offer that pair. Bellwether never picks a substitute: a session put on a
// model nobody chose may cost more, or answer worse, and nothing would say
// so. Whoever asks for the teleport names the pair in `model_map`, a table
// from the pair the session runs on to the pair it runs on there. With no
// entry for the session's pair, an exact match is required, as before.
//
// The table is keyed by the source pair, so an entry never applies to a
// session that changed model after the request was made: a deferred
// teleport that runs this preflight again when it fires refuses rather than
// map a pair nobody named. The decision is a pure function of the request
// and what the destination offers, so the refusal, the start and that later
// run all read the same answer.
import { harnessNamed } from './harnesses/index.ts';
import type { ModelPair } from './move-plan.ts';

/** From the pair a session runs on, as `provider/model`, to the pair it runs on at the destination. */
export type ModelMap = Readonly<Record<string, string>>;

/** A model change a teleport made, as the record, the reply and the log keep it. Each pair is `provider/model`. */
export interface ModelChange {
  from: string;
  to: string;
}

/** `provider/model`, split at the first slash, since a model id may hold slashes of its own. */
export function parsePair(label: string): ModelPair | undefined {
  const text = label.trim();
  const slash = text.indexOf('/');
  if (slash <= 0 || slash === text.length - 1) return undefined;
  const provider = text.slice(0, slash).trim();
  const model = text.slice(slash + 1).trim();
  return provider && model ? { provider, model } : undefined;
}

export function labelOf(pair: ModelPair): string {
  return `${pair.provider}/${pair.model}`;
}

function samePair(a: ModelPair, b: ModelPair): boolean {
  return a.provider === b.provider && a.model === b.model;
}

/**
 * Read `model_map` as a tool call passes it. Absent or empty means no map.
 * Anything else that is not a table of `provider/model` to `provider/model`
 * throws, naming the entry, before anything is read or written.
 */
export function readModelMap(value: unknown): ModelMap | undefined {
  if (value === undefined || value === null) return undefined;
  const example = '{"provider/model-it-runs-on": "provider/model-to-run-on-there"}';
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`model_map is a table from the pair a pi session runs on to the pair it runs on at the destination, such as ${example}. Nothing moved.`);
  const map: Record<string, string> = {};
  for (const [from, to] of Object.entries(value as Record<string, unknown>)) {
    if (!parsePair(from)) throw new Error(`model_map has the key "${from}", which is not a provider and a model: write it as provider/model, such as ${example}. Nothing moved.`);
    if (typeof to !== 'string' || !parsePair(to)) throw new Error(`model_map sends ${from} to ${JSON.stringify(to)}, which is not a provider and a model: write it as provider/model, such as ${example}. Nothing moved.`);
    map[labelOf(parsePair(from) as ModelPair)] = labelOf(parsePair(to) as ModelPair);
  }
  return Object.keys(map).length ? map : undefined;
}

/** Parse `bellwether teleport --model-map`: `from=to` entries separated by commas. */
export function modelMapFlag(text: string | undefined): Record<string, string> | undefined {
  if (!text?.trim()) return undefined;
  const map: Record<string, string> = {};
  for (const entry of text.split(',').map((part) => part.trim()).filter(Boolean)) {
    const equals = entry.indexOf('=');
    if (equals < 0) throw new Error(`--model-map takes provider/model=provider/model entries separated by commas, and "${entry}" has no "=".`);
    map[entry.slice(0, equals).trim()] = entry.slice(equals + 1).trim();
  }
  return map;
}

export interface ModelPreflightInput {
  childName: string;
  /** The child's harness, such as `pi` or `claude-code`. */
  harness: string;
  /** Whether a teleport asked, which takes `model_map`, or a move, which does not. */
  verb: 'move' | 'teleport';
  /** The destination as a sentence names it, such as `machine box`. */
  where: string;
  /** The pair the session runs on: its newest model change, or the record's. */
  pair?: ModelPair;
  map?: ModelMap;
  /** The route the child runs on, whose launcher picks the model. */
  route?: string;
  /** The pairs the destination's pi lists, its error, and the file that would hold another. */
  offered?: ModelPair[];
  offeredError?: string;
  file?: string;
}

/**
 * The model decision: keep the pair the session runs on, run it on the pair
 * the map names, or refuse with what a person would change. `keep` with no
 * pair means there is nothing to check, such as a Claude Code child.
 */
export type ModelPreflight = { kind: 'keep' } | { kind: 'map'; from: ModelPair; to: ModelPair } | { kind: 'refuse'; reason: string };

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function offeredList(where: string, offered: ModelPair[]): string {
  return `${capital(where)} offers ${offered.map(labelOf).join(', ')}.`;
}

/** The one decision a teleport makes about the model, which the refusal and the start both read. */
export function modelPreflight(input: ModelPreflightInput): ModelPreflight {
  const { childName: name, where } = input;
  const file = input.file ?? '~/.pi/agent/models.json';
  const retry = input.verb === 'teleport' ? 'teleport it again' : 'move the child';
  // A pair is what pi's entry says, not a name this module knows: a harness
  // whose entry says `chosenBy: 'pair'` is the one a map can move.
  const pairChosen = harnessNamed(input.harness)?.chosenBy === 'pair';
  if (input.map && !pairChosen) {
    return { kind: 'refuse', reason: `model_map applies to a harness that runs on a provider and model pair, and ${name} runs the ${input.harness} harness. Drop model_map.` };
  }
  if (input.map && input.route) {
    return { kind: 'refuse', reason: `${name} runs on route ${input.route}, whose launcher picks the model at the destination, so model_map has nothing to map. Drop model_map, or restart ${name} bare with agent_restart and via none first.` };
  }
  if (!pairChosen) return { kind: 'keep' };
  const pair = input.pair;
  if (!pair) {
    if (input.map) return { kind: 'refuse', reason: `Bellwether could not read which provider and model ${name}'s session runs on, so model_map has no pair to map. Nothing moved.` };
    return { kind: 'keep' };
  }
  const label = labelOf(pair);
  if (input.offeredError) return { kind: 'refuse', reason: `Bellwether could not list pi's models on ${where} (${input.offeredError}), so it cannot tell whether ${input.map?.[label] ?? label} exists there.` };
  const offered = input.offered;
  if (!offered) return { kind: 'keep' };
  const add = `add provider ${pair.provider} with model ${pair.model} to ${file} on ${where}, with its key, then ${retry}`;
  if (!offered.length) {
    return { kind: 'refuse', reason: `${name} uses the pi provider and model ${label}, and ${where} offers no pi pair at all. Log pi in to a provider there with /login, or ${add}.` };
  }
  const mapped = input.map?.[label];
  if (mapped) {
    const to = parsePair(mapped) as ModelPair;
    if (!offered.some((entry) => samePair(entry, to))) {
      return { kind: 'refuse', reason: `model_map runs ${name} on ${mapped} at ${where}, in place of ${label}, and ${where} does not offer ${mapped} either. ${offeredList(where, offered)} Name one of those in model_map, or ${add}.` };
    }
    return samePair(to, pair) ? { kind: 'keep' } : { kind: 'map', from: pair, to };
  }
  if (offered.some((entry) => samePair(entry, pair))) return { kind: 'keep' };
  const keys = Object.keys(input.map ?? {});
  const unmatched = keys.length ? ` model_map names ${keys.join(', ')}, and none of them is ${label}, the pair ${name}'s session runs on now.` : '';
  const choose = input.verb === 'teleport'
    ? `Pass model_map with the pair it runs on there, as in {"${label}": "provider/model"}, or ${add}.`
    : `Teleport it with agent_teleport and model_map to name the pair it runs on there, or ${add}.`;
  return {
    kind: 'refuse',
    reason: `${name} uses the pi provider and model ${label}, which ${where} does not offer, and Bellwether does not pick another: a substitute would put the session on a model nobody chose, and models differ in cost.${unmatched} ${offeredList(where, offered)} ${choose}`,
  };
}
