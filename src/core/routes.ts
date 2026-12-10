// Routes: a launcher wrapper that runs a harness and routes it. A route is a
// machine's configuration, not the child's, so it lives in the operator's own
// config directory on that machine: `~/.config/bellwether/routes.json`, or the
// file that BELLWETHER_ROUTES names. The Bellwether home holds state the daemon
// writes and prunes; a route is a setting a person writes once per machine,
// beside the launcher it describes, and it must outlive a wiped home.
//
// A route name is resolved by the machine that will run the child, which is
// the machine whose file describes a launcher that exists there. The parent
// that asks sends the name and never the definition, so a parent can only run
// a launcher the child's own operator installed. resolveRouteOn picks the
// file; on another machine it asks that machine over SSH, through the far
// end's `bellwether relay-route`.
//
// A route declares the launcher's argv prefix, where the tier goes, which
// tiers it accepts and the default one, and how a key file reaches the
// launcher. A child started on a route runs
//
//   [key env from file] <launcher...> <tier args...> <harness> <harness args...>
//
// The decisions here are pure functions of the config and the request, so a
// test asserts the arguments, not a string that could match anything.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChannelChange } from './types.ts';
import { harnessFor } from './harnesses/index.ts';
import { piAgentDir } from './pi-extension.ts';
import type { RouteSettings } from './harnesses/types.ts';
import { LOCAL_HOST } from './machine.ts';
import type { ChildRoute } from './types.ts';

/** How a key file reaches a route's launcher. The file's path travels, never its contents. */
export type RouteKey =
  /** The pane's shell reads the file into this environment variable when the line runs. */
  | { env: string }
  /** The launcher takes the file's path with this flag, and reads the file itself. */
  | { flag: string };

export interface RouteConfig {
  /** The launcher's argv prefix, which runs in front of the harness. */
  launcher: string[];
  /**
   * The arguments that carry the tier, after the launcher prefix and before the
   * harness name. Each `{tier}` becomes the tier. Defaults to `--model {tier}`.
   */
  tierArgs?: string[];
  /** The tier names the launcher accepts. With none listed, any model is passed through as the tier. */
  tiers?: string[];
  /** The tier a child starts on when the caller names none. */
  defaultTier?: string;
  /** How a key file reaches the launcher. A route without one refuses key_file. */
  key?: RouteKey;
  /** The harness kinds the launcher runs. Defaults to claude, pi and codex. */
  harnesses?: string[];
  /**
   * Arguments a harness needs on this route, by kind, placed right after the
   * harness name. A shell function that adds flags to a bare start does not
   * run behind a launcher, so the route carries those flags itself. A
   * `--settings` here is a settings document the harness takes: it folds into
   * the child's own settings file, so one flag reaches the harness (#330).
   */
  harnessArgs?: Record<string, string[]>;
  /** One line: what a child on this route sees that a bare one does not. doctor prints it. */
  description?: string;
}

export interface RoutesFile {
  /** Where the routes came from, for messages. */
  file: string;
  /** Set when the file does not exist, so a message can say to create it rather than to edit it. */
  missing?: boolean;
  routes: Record<string, RouteConfig>;
}

/** The value of via that starts the harness bare. */
export const BARE = 'none';

const DEFAULT_TIER_ARGS = ['--model', '{tier}'];
const DEFAULT_HARNESSES = ['claude', 'pi', 'codex'];
const NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The routes file on the machine this runs on. */
export function routesPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['BELLWETHER_ROUTES'];
  if (override) return override;
  const config = env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config');
  return path.join(config, 'bellwether', 'routes.json');
}

/** Whether a harness's arguments end on a --settings that names no document. */
function danglingSettings(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') return false;
    if (arg === '--settings') {
      if (args[index + 1] === undefined) return true;
      index += 1;
    }
  }
  return false;
}

/** A routes file that is there but cannot be used, named by its path. */
export class RoutesFileError extends Error {
  constructor(file: string, reason: string) {
    super(`The routes file ${file} cannot be used: ${reason}`);
    this.name = 'RoutesFileError';
  }
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.length > 0);
}

/** Check one route's shape, and say what is wrong with it. */
function checkRoute(file: string, name: string, value: unknown): RouteConfig {
  const fail = (reason: string): never => {
    throw new RoutesFileError(file, `route ${name} ${reason}`);
  };
  if (!NAME.test(name)) fail('has a name that is not lower-case letters, digits, - and _');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('is not an object');
  const route = value as Record<string, unknown>;
  if (!stringList(route['launcher']) || route['launcher'].length === 0) fail('needs launcher, the argv prefix that runs in front of the harness, as a list of strings');
  if (route['tierArgs'] !== undefined && (!stringList(route['tierArgs']) || !route['tierArgs'].some((arg) => arg.includes('{tier}')))) fail('has tierArgs without {tier} in them');
  if (route['tiers'] !== undefined && !stringList(route['tiers'])) fail('has tiers that are not a list of strings');
  if (route['defaultTier'] !== undefined && typeof route['defaultTier'] !== 'string') fail('has a defaultTier that is not a string');
  const tiers = route['tiers'] as string[] | undefined;
  if (typeof route['defaultTier'] === 'string' && tiers && !tiers.includes(route['defaultTier'])) fail(`has defaultTier ${route['defaultTier']}, which is not one of its tiers`);
  if (route['harnesses'] !== undefined && !stringList(route['harnesses'])) fail('has harnesses that are not a list of strings');
  if (route['description'] !== undefined && typeof route['description'] !== 'string') fail('has a description that is not a string');
  const extra = route['harnessArgs'];
  if (extra !== undefined && (typeof extra !== 'object' || extra === null || Array.isArray(extra) || !Object.values(extra).every((value) => Array.isArray(value) && value.every((arg) => typeof arg === 'string')))) fail('has harnessArgs that are not lists of strings by harness kind');
  for (const [kind, args] of Object.entries((extra ?? {}) as Record<string, string[]>)) {
    if (danglingSettings(args)) fail(`names --settings at the end of harnessArgs for ${kind}, so the flag has no value. Give it the settings file or the JSON string, or drop it.`);
  }
  const key = route['key'];
  if (key !== undefined) {
    const entry = typeof key === 'object' && key !== null ? (key as Record<string, unknown>) : {};
    const env = entry['env'];
    const flag = entry['flag'];
    if ((env === undefined) === (flag === undefined)) fail('needs key to name exactly one of env or flag');
    if (env !== undefined && (typeof env !== 'string' || !ENV_NAME.test(env))) fail('has a key env that is not an environment variable name');
    if (flag !== undefined && (typeof flag !== 'string' || !flag.startsWith('-'))) fail('has a key flag that does not start with -');
  }
  return route as unknown as RouteConfig;
}

/** Read the routes file. A missing file defines no routes; a broken one is an error that names it. */
export function readRoutes(file: string = routesPath()): RoutesFile {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { file, missing: true, routes: {} };
    throw new RoutesFileError(file, (error as Error).message);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RoutesFileError(file, `it is not JSON (${(error as Error).message})`);
  }
  const routes = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['routes'] : undefined;
  if (typeof routes !== 'object' || routes === null || Array.isArray(routes)) throw new RoutesFileError(file, 'it needs a "routes" object, keyed by route name');
  const checked: Record<string, RouteConfig> = {};
  for (const [name, value] of Object.entries(routes)) {
    if (name === BARE) throw new RoutesFileError(file, `"${BARE}" is reserved for a bare start`);
    checked[name] = checkRoute(file, name, value);
  }
  return { file, routes: checked };
}

/** What a spawn, resume or restart asked for, on the machine that runs the child. */
export interface RouteRequest {
  /** The child's name, for messages. */
  name: string;
  kind: string;
  /** A route name, `none` for bare, or undefined for the default. */
  via?: string;
  /** The model, which on a route names a tier. */
  model?: string;
  /** A file that holds the key the route's launcher runs under, as that machine names it. */
  keyFile?: string;
  /** The machine whose routes file answers, for a message on one other than this. */
  machine?: string;
  /** What the refusal says did not happen: started, by default, or resumed or restarted. */
  verb?: string;
}

/** The launch a request resolves to. */
export interface ResolvedRoute {
  /** The route to record, or undefined for a bare start. */
  route?: ChildRoute;
  /** The model for the harness itself: the caller's on a bare start, none on a route. */
  harnessModel?: string;
}

/** A resolution, with the definition that answers for it and the machine whose file gave it. */
export interface PlacedRoute extends ResolvedRoute {
  /** The route's definition, which a resolution on this machine reads and another machine sends back. */
  config?: RouteConfig;
  /** The machine whose routes file answered, and that file, with the names it defines, for a message. */
  machine: string;
  file: string;
  names: string[];
}

/** Ask the machine that will run the child what its own routes file says. Runs there, over SSH. */
export type FarRoute = (machine: string, request: RouteRequest) => Promise<PlacedRoute>;

/** What a resume or restart asks to change about how a child starts. */
export interface RouteChange {
  /** A route name, `none` to leave a route, or undefined to keep the child's. */
  via?: string;
  /** The tier on a route, or the harness's model on a bare start. */
  model?: string;
  /** A key file for the route, as the machine that runs the child names it. Without one, a child that stays on its route keeps the key file it had. */
  keyFile?: string;
  /** The pi provider for a bare pi start. */
  provider?: string;
  /**
   * The child's read set beside its working directory and the Bellwether
   * home, replacing the one it had. An empty list clears it. Undefined keeps it.
   */
  reads?: string[];
  /**
   * The channel entries a restart adds to the target's launch line, and the
   * entries it takes off. Undefined keeps every entry the session had
   * (issue #561).
   */
  channels?: ChannelChange;
}

function routeNames(routes: RoutesFile): string {
  const names = Object.keys(routes.routes);
  return names.length ? `Routes defined there: ${names.join(', ')}.` : 'That file defines no routes.';
}

/**
 * Why a route name resolves to nothing: no routes file, a file with no routes,
 * or a file without that one. A machine is named only when the answer comes
 * from one other than this machine, because a parent reading the refusal needs
 * to know whose file it should edit.
 */
function unknownRoute(via: string, routes: RoutesFile, machine?: string): string {
  const names = Object.keys(routes.routes);
  if (machine) {
    if (routes.missing) return `route ${via} is not defined on machine ${machine}; that machine has no routes file ${routes.file}. Create it there with a route named ${via} (docs/routes.md gives the fields), or pass via ${BARE} for a bare start.`;
    if (!names.length) return `route ${via} is not defined on machine ${machine}; its routes file ${routes.file} defines none. Add a route named ${via} there, or pass via ${BARE} for a bare start.`;
    return `route ${via} is not defined on machine ${machine}; its routes are ${names.join(', ')}. Add ${via} to ${routes.file} on ${machine}, or pass via ${BARE} for a bare start.`;
  }
  if (routes.missing) return `via ${via} names a route, and the routes file ${routes.file} does not exist. Create it with a route named ${via} (docs/routes.md gives the fields), or pass via ${BARE} for a bare start.`;
  if (!names.length) return `via ${via} names a route, and the routes file ${routes.file} defines none. Add a route named ${via} there, or pass via ${BARE} for a bare start.`;
  return `via ${via} names no route in ${routes.file}. Routes defined there: ${names.join(', ')}. Pass one of them, add ${via} to that file, or pass via ${BARE} for a bare start.`;
}

/** The first words of every refusal here. */
function lead(request: Pick<RouteRequest, 'name' | 'verb'>): string {
  return `${request.name} was not ${request.verb ?? 'started'}:`;
}

/**
 * This machine's routes, for a request. A broken routes file stops a start
 * that names a route, and the error names the file. A bare start goes on
 * without it, because it needs the file only to catch a tier passed without via.
 */
export function routesFor(via: string | undefined): RoutesFile {
  try {
    return readRoutes();
  } catch (error) {
    if (via && via !== BARE) throw error;
    if (error instanceof RoutesFileError) return { file: '', routes: {} };
    throw error;
  }
}

/** The route whose tiers name this model, if any. */
function routeOfTier(routes: RoutesFile, model: string): string | undefined {
  return Object.entries(routes.routes).find(([, route]) => route.tiers?.includes(model))?.[0];
}

/**
 * Decide how a child starts, or refuse with the flag to add or drop. Every
 * refusal happens before a record or a tab exists.
 */
export function resolveRoute(request: RouteRequest, routes: RoutesFile): ResolvedRoute {
  const { kind, model, keyFile } = request;
  const via = request.via?.trim() || undefined;
  if (!via || via === BARE) {
    if (keyFile) throw new Error(`${lead(request)} key_file needs via, a route whose launcher takes a key; a bare start has no launcher to give it to. Add via with a route, or drop key_file.`);
    const tierOf = model ? routeOfTier(routes, model) : undefined;
    if (model && tierOf) {
      throw new Error(via === BARE
        ? `${lead(request)} model ${model} is a tier of route ${tierOf}, and via ${BARE} starts ${kind} bare, which does not know that tier. Pass via ${tierOf}, or drop via ${BARE}.`
        : `${lead(request)} model ${model} is a tier of route ${tierOf}, not a model ${kind} knows. Add via ${tierOf}.`);
    }
    return model ? { harnessModel: model } : {};
  }
  const route = routes.routes[via];
  if (!route) throw new Error(`${lead(request)} ${unknownRoute(via, routes, request.machine)}`);
  const harnesses = route.harnesses ?? DEFAULT_HARNESSES;
  if (!harnesses.includes(kind)) throw new Error(`${lead(request)} route ${via} runs ${harnesses.join(', ')}, not ${kind}. Drop via, or pass a kind the route runs.`);
  if (model && route.tiers && !route.tiers.includes(model)) {
    const fallback = route.defaultTier ? ` Drop model to run on its default tier ${route.defaultTier},` : ' Drop model,';
    throw new Error(`${lead(request)} model ${model} is not a tier of route ${via}, which takes ${route.tiers.join(', ')}.${fallback} or drop via to run ${model} bare.`);
  }
  if (keyFile) {
    if (!route.key) throw new Error(`${lead(request)} route ${via} declares no key, so it cannot take key_file. Drop key_file, or add key to the route in ${routes.file}.`);
    checkKeyFile(request.name, keyFile, request.verb);
  }
  // A route's settings document folds into the child's own file, so a harness
  // whose launch takes none has nowhere to put it: refusing here says so
  // before a record exists, rather than dropping the flag or the document.
  if (routeSettingsArgs(route, kind).documents.length && !takesSettings(kind)) {
    const label = harnessFor(kind)?.label ?? kind;
    throw new Error(`${lead(request)} route ${via} hands ${kind} a --settings, and a ${label} child's launch takes no settings document to fold it into. Drop it from harnessArgs for ${kind} in ${routes.file}.`);
  }
  const tier = model ?? route.defaultTier;
  return { route: { name: via, ...(tier ? { tier } : {}), ...(keyFile ? { keyFile: path.resolve(expandHome(keyFile)) } : {}) } };
}

/**
 * Resolve a request against this machine's own file, for a caller that runs
 * where the child will run, and hand back the definition that answered.
 */
export function resolveRouteHere(request: RouteRequest, machine?: string): PlacedRoute {
  const routes = routesFor(request.via?.trim() || undefined);
  const resolved = resolveRoute({ ...request, ...(machine ? { machine } : {}) }, routes);
  return {
    ...resolved,
    ...(resolved.route ? { config: routeConfig(routes, resolved.route, request.name) } : {}),
    machine: LOCAL_HOST,
    file: routes.file,
    names: Object.keys(routes.routes),
  };
}

/**
 * Resolve a request on the machine that will run the child. A child placed on
 * this machine reads this machine's file. One placed on another machine asks
 * that machine, which reads its own, so a route named here means the launcher
 * an operator installed there, and nothing the parent holds can change what
 * runs. A request that names no route starts bare wherever it runs, and then
 * no routes file is read at all: a bare child needs no launcher.
 */
export async function resolveRouteOn(host: string, request: RouteRequest, far?: FarRoute): Promise<PlacedRoute> {
  const via = request.via?.trim() || undefined;
  if (host === LOCAL_HOST) return resolveRouteHere(request);
  if (!via || via === BARE) {
    // A tier that names one of this machine's routes is not a refusal here:
    // this machine's file says nothing about the models the child's own
    // machine knows, and the far end refuses a tier it does not have.
    if (request.keyFile) throw new Error(`${lead(request)} key_file needs via, a route whose launcher takes a key; a bare start has no launcher to give it to. Add via with a route, or drop key_file.`);
    return { ...(request.model ? { harnessModel: request.model } : {}), machine: host, file: '', names: [] };
  }
  if (!far) throw new Error(`${lead(request)} route ${via} resolves on machine ${host}, where ${request.name} will run, and this session holds no connection to that machine.`);
  return { ...(await far(host, { ...request, via })), machine: host };
}

function expandHome(file: string): string {
  return file === '~' || file.startsWith('~/') ? path.join(os.homedir(), file.slice(1)) : file;
}

/** Refuse a key file that is missing or empty. Its contents are never read into Bellwether. */
export function checkKeyFile(name: string, keyFile: string, verb = 'started'): void {
  const file = path.resolve(expandHome(keyFile));
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new Error(`${name} was not ${verb}: key_file ${file} does not exist. Pass the path of a file that holds the key, or drop key_file.`);
  }
  if (!stat.isFile()) throw new Error(`${name} was not ${verb}: key_file ${file} is not a file. Pass the path of a file that holds the key, or drop key_file.`);
  if (stat.size === 0) throw new Error(`${name} was not ${verb}: key_file ${file} is empty. Put the key in it, or drop key_file.`);
}

/**
 * The settings documents a route hands one harness, and the arguments that
 * stay. A `--settings` on a route is the harness's own settings document: it
 * folds into the child's own file instead of reaching the harness as a second
 * flag, because Claude Code keeps the last `--settings` and no other (issue
 * #330). Arguments after `--` are positional and stay as they are.
 */
export function routeSettingsArgs(config: RouteConfig, kind: string): { documents: string[]; args: string[] } {
  const documents: string[] = [];
  const args: string[] = [];
  const said = config.harnessArgs?.[kind] ?? [];
  for (let index = 0; index < said.length; index += 1) {
    const arg = said[index] as string;
    if (arg === '--') {
      args.push(...said.slice(index));
      break;
    }
    if (arg === '--settings') {
      const value = said[index + 1];
      // A config built in code can end on the flag, which readRoutes refuses;
      // the flag then stays where it is rather than naming no document.
      if (value === undefined) {
        args.push(arg);
        break;
      }
      index += 1;
      documents.push(value);
      continue;
    }
    if (arg.startsWith('--settings=')) {
      documents.push(arg.slice('--settings='.length));
      continue;
    }
    args.push(arg);
  }
  return { documents, args };
}

/**
 * The settings a route hands one harness, for the child's own settings file,
 * or undefined when it hands none: what a spawn, a resume and a restart pass
 * on to the machine that writes that file.
 */
export function routeSettings(config: RouteConfig | undefined, route: ChildRoute | undefined, kind: string): RouteSettings | undefined {
  if (!config || !route) return undefined;
  const { documents } = routeSettingsArgs(config, kind);
  return documents.length ? { route: route.name, values: documents } : undefined;
}

/**
 * The settings a `bellwether relay-register` carries, checked on the machine
 * that writes the child's file: the route's name, and the documents it hands
 * the harness, in order.
 */
export function routeSettingsFrom(value: unknown): RouteSettings {
  const said = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const route = said['route'];
  const values = said['values'];
  if (typeof route !== 'string' || !route || !Array.isArray(values) || !values.length || !values.every((entry) => typeof entry === 'string' && entry.length)) {
    throw new Error(`--settings needs the route's name and its settings documents, as {"route":"example-router","values":["<file or JSON>","..."]}. Give them, or drop --settings.`);
  }
  return { route, values: values as string[] };
}

/** Whether a harness's launch takes a settings document of its own, which a route's documents fold into. */
function takesSettings(kind: string): boolean {
  return harnessFor(kind)?.launchSettings === true;
}

/** The command a routed child runs: an environment the pane's shell fills, then argv. */
export interface RouteLaunch {
  /** Variables the pane's shell sets from a file when the line runs, by name. */
  envFromFile: Record<string, string>;
  argv: string[];
}

/**
 * Where a start runs when it keeps the pane it finds: the child's own
 * directory, the variables its tab would have carried, and the ones an
 * earlier run left in that shell.
 */
export interface InPlaceStart {
  /** The directory the child runs in. Without one, the line stays where the shell is. */
  cwd?: string;
  /** The variables the child starts with, as its tab's environment would carry them. */
  env: Record<string, string>;
  /** The variables to clear, which this child does not set. */
  unset: readonly string[];
}

/**
 * The launch for a child on a route: the launcher prefix, the tier, then the
 * harness and its own arguments, which the launcher hands on unchanged.
 */
export function routeLaunch(config: RouteConfig, route: ChildRoute, kind: string, harnessArgs: string[]): RouteLaunch {
  const tierArgs = route.tier ? (config.tierArgs ?? DEFAULT_TIER_ARGS).map((arg) => arg.replaceAll('{tier}', route.tier as string)) : [];
  const envFromFile: Record<string, string> = {};
  const keyArgs: string[] = [];
  if (route.keyFile && config.key) {
    if ('env' in config.key) envFromFile[config.key.env] = route.keyFile;
    else keyArgs.push(config.key.flag, route.keyFile);
  }
  return { envFromFile, argv: [...config.launcher, ...keyArgs, ...tierArgs, kind, ...routeSettingsArgs(config, kind).args, ...harnessArgs] };
}

/**
 * The flags a route's launcher decides, which a caller's `args` must not hand
 * the harness behind it: the model, which the tier names, and the provider
 * and its address, which the launcher supplies. A harness takes its own
 * arguments after the launcher's, so `--model <tier>` there reaches the
 * harness as a model name it does not know (issue #681).
 */
const ROUTE_DECIDES: readonly { flag: string; what: 'model' | 'provider' }[] = [
  { flag: '--model', what: 'model' },
  { flag: '-m', what: 'model' },
  { flag: '--provider', what: 'provider' },
  { flag: '--base-url', what: 'provider' },
];

/**
 * Why a start on a route refuses the harness arguments it was given, or
 * undefined when none of them is the launcher's to decide. Arguments after
 * `--` are positional and never refused.
 */
export function routedArgsRefusal(lead: string, route: string, kind: string, args: readonly string[] | undefined): string | undefined {
  for (const arg of args ?? []) {
    if (arg === '--') return undefined;
    const said = ROUTE_DECIDES.find(({ flag }) => arg === flag || (flag.startsWith('--') && arg.startsWith(`${flag}=`)));
    if (!said) continue;
    const at = (args ?? []).indexOf(arg);
    const words = arg.includes('=') ? arg : [arg, (args ?? [])[at + 1]].filter((word) => word !== undefined).join(' ');
    return said.what === 'model'
      ? `${lead} on route ${route} the tier picks the model, and args names one for ${kind} itself (\`${words}\`), which would reach ${kind} behind the launcher as a model name the route does not serve. Pass the tier as model, and drop it from args.`
      : `${lead} on route ${route} the launcher supplies the provider and its address, and args names one for ${kind} itself (\`${words}\`), which would send the child's requests past the route. Drop it from args, or pass via ${BARE}.`;
  }
  return undefined;
}

/**
 * What a parent and doctor read about a child on a route whose first turn
 * failed on its provider, or undefined for any other failure. Such a child has
 * been one whose harness ran without the launcher's environment, and a restart
 * on the same route brought it back on the same session (issue #681).
 */
export function routedFirstTurn(child: { route?: ChildRoute }, failure: { firstTurn?: true } | undefined): string | undefined {
  if (!child.route || !failure?.firstTurn) return undefined;
  const route = routeLabel(child.route);
  return `It runs on route ${route}, and this was its first turn. A routed child whose first turn fails this way may have started without the environment its route's launcher sets, and agent_restart on route ${child.route.name} starts it again on the same session behind that launcher, which has fixed such a child before.`;
}

/** The doctor lines for each live child on a route whose first turn failed on its provider (issue #681). */
export function routedFirstTurnLines(parents: readonly { id: string; children: readonly { id: string; name: string; route?: ChildRoute; exitedAt?: string; turnFailed?: { firstTurn?: true; message: string } }[] }[]): string[] {
  const lines: string[] = [];
  for (const parent of parents) {
    for (const child of parent.children) {
      if (child.exitedAt) continue;
      const routed = routedFirstTurn(child, child.turnFailed);
      if (routed) lines.push(`warn  routed first turn: ${child.name} (child ${child.id} of ${parent.id}) failed on its provider: ${child.turnFailed?.message}. ${routed}`);
    }
  }
  return lines;
}

/**
 * The launch for a bare child: the harness's own executable, behind the
 * shell's `command` builtin. The pane's shell resolves the name on its PATH
 * and skips a function or alias of the same name, which an operator's startup
 * files may define to add flags of their own, so the child gets exactly the
 * arguments Bellwether chose.
 */
export function bareLaunch(kind: string, harnessArgs: string[]): RouteLaunch {
  return { envFromFile: {}, argv: ['command', kind, ...harnessArgs] };
}

/** Quote one word for a POSIX shell. */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The line typed into the pane's shell. A key reaches the launcher as
 * `NAME="$(cat 'file')"`, which the shell expands when the line runs, so the
 * value never appears on a command line, in a herdr request or in a log.
 */
export function launchLine(launch: RouteLaunch): string {
  const env = Object.entries(launch.envFromFile).map(([name, file]) => `${name}="$(cat ${shellQuote(file)})"`);
  return [...env, ...launch.argv.map(shellQuote)].join(' ');
}

/**
 * The line typed at the prompt of a pane a restart keeps, where a new tab's
 * environment is not there to be set. It changes into the child's directory
 * first, since a harness files its session under the directory it runs in,
 * then assigns the child's variables, then runs the program through `env`.
 * `env` takes the program from the path rather than from the shell's
 * functions, so a function of the harness's name cannot take the start, and
 * `-u` clears each variable an earlier child in this shell left behind. A key
 * still arrives through a command substitution, so the line names no value.
 */
export function inPlaceLine(launch: RouteLaunch, start: InPlaceStart): string {
  const env = [
    ...Object.entries(start.env).map(([name, value]) => `${name}=${shellQuote(value)}`),
    ...Object.entries(launch.envFromFile).map(([name, file]) => `${name}="$(cat ${shellQuote(file)})"`),
  ];
  const unset = start.unset.flatMap((name) => ['-u', name]);
  const cd = start.cwd ? [`cd ${shellQuote(start.cwd)}`, '&&'] : [];
  return [...cd, ...env, 'env', ...unset, ...launch.argv.map(shellQuote)].join(' ');
}

/** The route a record carries, in the short form agent_list shows. */
export function routeLabel(route: ChildRoute | undefined): string {
  if (!route) return 'bare';
  return `${route.name}${route.tier ? `:${route.tier}` : ''}${route.keyFile ? ' (key file)' : ''}`;
}

/** Find a route's config, or say the file no longer defines it. */
export function routeConfig(routes: RoutesFile, route: ChildRoute, name: string): RouteConfig {
  const config = routes.routes[route.name];
  if (!config) throw new Error(`${name} started on route ${route.name}, which ${routes.file} no longer defines. ${routeNames(routes)} Pass via with one of them, or via ${BARE}.`);
  return config;
}

/** The definition a resolution carries, which a route from another machine sends back with it. */
export function placedConfig(placed: PlacedRoute, name: string): RouteConfig {
  if (!placed.config) throw new Error(`${name} was not started: the routes file on machine ${placed.machine} answered for route ${placed.route?.name ?? '(none)'} without its launcher, so Bellwether could not build the line that starts it. Check \`bellwether version\` there.`);
  return placed.config;
}

/** What a child on a route sees that a bare one does not, read from the route's own config. */
export function routeExplanation(name: string, config: RouteConfig | undefined): string {
  if (!config) return `route ${name} is not defined in this machine's routes file, so a child recorded on it cannot be restarted on it.`;
  const tiers = config.tiers?.length ? `, on tier ${config.defaultTier ?? config.tiers[0]} unless the spawn names one of ${config.tiers.join(', ')}` : '';
  const key = config.key ? ('env' in config.key ? `, and a key file reaches it as ${config.key.env}` : `, and a key file reaches it with ${config.key.flag}`) : '';
  const own = config.description ? ` ${config.description}` : '';
  return `a child on route ${name} runs under \`${config.launcher.join(' ')}\`${tiers}${key}, where a bare child runs the harness directly.${own}`;
}

/**
 * The doctor lines for this machine's routes: where the file is, then one line
 * per route that is defined or that a live child runs on, each read from the
 * route's own config.
 */
export function describeRoutes(read: () => RoutesFile, children: { name: string; host?: string; route?: ChildRoute }[]): string[] {
  let routes: RoutesFile;
  try {
    routes = read();
  } catch (error) {
    return [`fail  routes: ${(error as Error).message}`];
  }
  const names = Object.keys(routes.routes);
  // A child on another machine resolves its route there, so this file cannot
  // say whether the route exists for it, and never fails it for that.
  const used = new Map<string, string[]>();
  const elsewhere = new Map<string, string[]>();
  for (const child of children) {
    if (!child.route) continue;
    if ((child.host ?? LOCAL_HOST) === LOCAL_HOST) used.set(child.route.name, [...(used.get(child.route.name) ?? []), child.name]);
    else elsewhere.set(child.route.name, [...(elsewhere.get(child.route.name) ?? []), `${child.name} (on machine ${child.host})`]);
  }
  const lines = [names.length ? `ok    routes: ${routes.file} defines ${names.join(', ')}` : routes.missing ? `info  routes: ${routes.file} does not exist, so every child starts bare` : `info  routes: ${routes.file} defines none, so every child starts bare`];
  for (const name of new Set([...names, ...used.keys(), ...elsewhere.keys()])) {
    const config = routes.routes[name];
    const on = used.get(name);
    const away = elsewhere.get(name) ?? [];
    const also = away.length ? ` ${away.join(', ')} ${away.length === 1 ? 'also runs' : 'also run'} on it, and that machine's own routes file answers for the route.` : '';
    if (!config) {
      lines.push(on
        ? `fail  route ${name} (${on.join(', ')}): ${routeExplanation(name, config)}${also}`
        : `info  route ${name}: ${away.join(', ')} ${away.length === 1 ? 'runs' : 'run'} on it on another machine, and that machine's own routes file answers for the route.`);
      continue;
    }
    lines.push(`info  route ${name}${on ? ` (${on.join(', ')})` : ''}: ${routeExplanation(name, config)}${also}`);
  }
  return lines;
}

// What a session says about its own route. A tab Bellwether opens carries
// these in its environment, so the adapter of a session on any machine can
// report the route it runs on, even when the daemon it talks to holds no child
// record of it (#401). The names only ever hold a route name, its tier and a
// key file's path: never a key.
export const ROUTE_ENV = 'BELLWETHER_ROUTE';
export const ROUTE_TIER_ENV = 'BELLWETHER_ROUTE_TIER';
export const ROUTE_KEY_FILE_ENV = 'BELLWETHER_ROUTE_KEY_FILE';

/** The route a session reports about itself, from the environment its tab was opened with. */
export function reportedRoute(env: NodeJS.ProcessEnv = process.env): ChildRoute | undefined {
  const name = env[ROUTE_ENV]?.trim();
  if (!name) return undefined;
  const tier = env[ROUTE_TIER_ENV]?.trim();
  const keyFile = env[ROUTE_KEY_FILE_ENV]?.trim();
  return { name, ...(tier ? { tier } : {}), ...(keyFile ? { keyFile } : {}) };
}

/** The variables a child's tab carries for the route it starts on, empty for a bare child. */
export function routeEnvironment(route: ChildRoute | undefined): Record<string, string> {
  if (!route) return {};
  return {
    [ROUTE_ENV]: route.name,
    ...(route.tier ? { [ROUTE_TIER_ENV]: route.tier } : {}),
    ...(route.keyFile ? { [ROUTE_KEY_FILE_ENV]: route.keyFile } : {}),
  };
}

/**
 * The route a pi child inherits from the session that spawns it: its own child
 * record here when it has one, and otherwise what its tab reports. A bare end
 * of a tree stays bare, because nothing named a route for it.
 */
export function sessionRoute(record: { route?: ChildRoute } | undefined, reported: ChildRoute | undefined): ChildRoute | undefined {
  return record?.route ?? reported;
}

/**
 * The route whose launcher serves this model, when the route's tiers name it.
 * A tier namespace belongs to one route, so a model that is a tier of a route
 * is the pair that route launches on, and its launcher supplies the key.
 */
export function routeServingModel(kind: string, model: string | undefined, routes: RoutesFile = routesFor(undefined)): string | undefined {
  if (!model) return undefined;
  return Object.entries(routes.routes).find(([, config]) => (config.harnesses ?? DEFAULT_HARNESSES).includes(kind) && config.tiers?.includes(model))?.[0];
}

/** A provider's apiKey in pi's models.json, when it names an environment variable rather than a literal or a command. */
export function providerKeyVariable(provider: string, file?: string): string | undefined {
  const models = file ?? path.join(piAgentDir(), 'models.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(models, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const providers = (parsed as Record<string, unknown>)['providers'];
  if (typeof providers !== 'object' || providers === null) return undefined;
  const entry = (providers as Record<string, unknown>)[provider];
  if (typeof entry !== 'object' || entry === null) return undefined;
  const key = (entry as Record<string, unknown>)['apiKey'];
  if (typeof key !== 'string') return undefined;
  const reference = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(key.trim());
  return reference?.[1];
}

/** What a bare pi spawn names, and what a refusal needs to judge it. */
export interface BarePair {
  /** The child's name, for the refusal. */
  name: string;
  /** The machine that runs the child: a refusal reads the files of that machine only, and is made on this one. */
  host: string;
  /** The provider the child would ask. */
  provider: string;
  /** The model it would ask for, which decides whether a route's tiers serve it. */
  model?: string;
  /** The route the spawning session runs on, already known to run pi. */
  inherited?: ChildRoute;
  /** Where the pair came from, which says whether the route's launcher is what supplies the key. */
  source?: 'caller' | 'parent' | 'saved' | 'session';
  /** This machine's routes, read by the spawn. */
  routes: RoutesFile;
  /** pi's models.json on this machine, when a test or another machine names one. */
  modelsFile?: string;
}

/**
 * Why a bare pi spawn cannot reach its provider's key, or undefined when it
 * can. A provider whose models.json entry reads `$NAME` needs something to
 * export NAME in the child's tab, and a launcher on a route is what exports
 * it: a bare child gets whatever the shell holds, which a spawn cannot see.
 * The refusal names the route, so the caller passes it instead of guessing
 * (#401). Nothing is refused for a child on another machine, whose shell and
 * models.json this one cannot read.
 */
export function pairNeedsRoute(pair: BarePair): string | undefined {
  if (pair.host !== LOCAL_HOST) return undefined;
  const variable = providerKeyVariable(pair.provider, pair.modelsFile);
  if (!variable) return undefined;
  // The session's own route supplies the pair its child would inherit; any
  // other pair is the route whose tiers serve the model.
  const inherited = pair.source === 'parent' ? pair.inherited : undefined;
  const supplier = inherited ? inherited.name : routeServingModel('pi', pair.model, pair.routes);
  if (!supplier) return undefined;
  const tier = inherited?.tier ?? pair.model;
  const why = inherited ? `This session runs on route ${supplier}${tier ? `:${tier}` : ''}` : `Model ${pair.model} is a tier of route ${supplier}`;
  const pass = tier ? `with model ${tier}` : 'with no model, so its default tier applies';
  return `${pair.name} was not started: provider ${pair.provider} takes its key from $${variable} in pi's models.json, and a bare child starts with nothing that exports it, so every turn would fail to resolve the key. ${why}, and passing via ${supplier} ${pass} starts the child behind the launcher that supplies it. A caller that names both provider and model starts the child bare, and Bellwether reports a turn that fails on the key.`;
}

/**
 * The route a running command line starts with, and the tier its arguments
 * name. A restart reads it from the pane's foreground process group when the
 * child's record names no route, as an adopted session's does: without it the
 * harness starts bare and resumes on the tier its session file saved, which
 * only the launcher resolves. The launcher and its tier arguments come from
 * this machine's routes file, so a file that changed can still recognise the
 * line the pane runs.
 */
export function routeOfArgv(argv: readonly string[], routes: RoutesFile): ChildRoute | undefined {
  for (const [name, config] of Object.entries(routes.routes)) {
    if (argv.length < config.launcher.length) continue;
    if (!config.launcher.every((word, index) => argv[index] === word)) continue;
    const rest = argv.slice(config.launcher.length);
    let tier: string | undefined;
    const pattern = config.tierArgs;
    if (pattern && rest.length >= pattern.length) {
      let matched = true;
      for (let index = 0; index < pattern.length; index += 1) {
        const want = pattern[index]!;
        const have = rest[index];
        if (have === undefined) { matched = false; break; }
        if (!want.includes('{tier}')) {
          if (want !== have) { matched = false; break; }
          continue;
        }
        const [before, after] = want.split('{tier}');
        const head = before ?? '';
        const tail = after ?? '';
        if (!have.startsWith(head) || !have.endsWith(tail) || have.length <= head.length + tail.length) { matched = false; break; }
        tier = have.slice(head.length, have.length - tail.length);
      }
      if (!matched) tier = undefined;
    }
    return { name, ...(tier ? { tier } : {}) };
  }
  return undefined;
}

/** This machine's definition of a route, or undefined when the file does not define it. */
export function routeHere(name: string): RouteConfig | undefined {
  try {
    return routesFor(undefined).routes[name];
  } catch {
    return undefined;
  }
}
