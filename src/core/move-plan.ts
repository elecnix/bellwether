// The decisions a move makes, as pure functions of what it found, so the
// refusals, the target paths and the rollback can each be tested on their own.
// The orchestrator in move.ts gathers the facts on both machines and asks
// these functions what to do with them.
import crypto from 'node:crypto';
import path from 'node:path';
import { LOCAL_HOST, machineNames } from './machine.ts';
import { noSessionCause } from './herdr-integration.ts';
import { claudeProjectDir } from './transcript.ts';
import type { AgentStatus, ChildRecord } from './types.ts';
import { agentKinds, harnessFor, harnessNamed } from './harnesses/index.ts';
import { modelPreflight, type ModelPreflightInput } from './model-map.ts';

/** The harnesses a move knows how to carry: their session state is a file Bellwether can find. */
/** The harnesses whose session layout this module knows. A harness's entry says `movable` only for these. */
export type MovableHarness = 'pi' | 'claude-code';

/** The herdr agent kind for a movable harness, as a spawn names it. */
export function kindOfHarness(harness: MovableHarness): 'pi' | 'claude' {
  return harness === 'pi' ? 'pi' : 'claude';
}

/** The directories one machine keeps harness state in, read on that machine. */
export interface HarnessDirs {
  /** Claude Code's state root: CLAUDE_CONFIG_DIR, or ~/.claude. */
  claudeConfigDir: string;
  /** Pi's agent directory: PI_CODING_AGENT_DIR, or ~/.pi/agent. */
  piAgentDir: string;
  /** PI_CODING_AGENT_SESSION_DIR, which replaces the per-directory layout when set. */
  piSessionDir?: string;
}

/** Where one harness keeps a session, on the machine and for the working directory it resumes in. */
export interface SessionLayout {
  /** The directory the session file goes in. */
  dir: string;
  /** The session file itself. */
  file: string;
  /** Claude Code keeps tool results and subagent transcripts in a directory named after the session. */
  sideDir?: string;
}

/**
 * Pi's session directory name for a working directory: the absolute path with
 * its leading separator dropped, every separator and colon turned into a
 * dash, and two dashes on each side. Pi resolves the path without following
 * symbolic links.
 */
export function piSessionDirName(cwd: string): string {
  return `--${path.resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

/**
 * Where a session goes on the target machine. The file keeps its own name:
 * Claude Code names it after the session id, and Pi after its start time and
 * id. The directory comes from the working directory the child resumes in
 * there, computed by each harness's own rule, because the two machines'
 * paths may differ and a copied directory name would put the session where
 * the harness never looks.
 */
export function targetSessionLayout(harness: MovableHarness, sessionFileName: string, cwd: string, dirs: HarnessDirs): SessionLayout {
  if (!sessionFileName.endsWith('.jsonl') || sessionFileName.includes('/') || sessionFileName.includes('\\')) throw new Error(`${sessionFileName} is not a session file name`);
  if (harness === 'claude-code') {
    const dir = path.join(dirs.claudeConfigDir, 'projects', claudeProjectDir(cwd));
    return { dir, file: path.join(dir, sessionFileName), sideDir: path.join(dir, path.basename(sessionFileName, '.jsonl')) };
  }
  const dir = dirs.piSessionDir ? path.resolve(dirs.piSessionDir) : path.join(dirs.piAgentDir, 'sessions', piSessionDirName(cwd));
  return { dir, file: path.join(dir, sessionFileName) };
}

/** Compare two dotted versions, numerically part by part. Undefined when either has no number in it. */
export function compareVersions(a: string, b: string): number | undefined {
  const parse = (value: string): number[] | undefined => {
    const match = /(\d+(?:\.\d+)*)/.exec(value);
    return match?.[1]?.split('.').map(Number);
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return undefined;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** The newest of several versions, or undefined when none parses. */
export function newestVersion(versions: (string | undefined)[]): string | undefined {
  let best: string | undefined;
  for (const version of versions) {
    if (!version || compareVersions(version, version) === undefined) continue;
    if (!best || (compareVersions(version, best) ?? 0) > 0) best = version;
  }
  return best;
}

/** Whether agent_move is carrying the child to another machine, inside the move's window. */
export function isMoving(child: Pick<ChildRecord, 'moving'>, now = Date.now()): boolean {
  return Boolean(child.moving && Date.parse(child.moving.until) > now);
}

/** A pi provider and model, which pi needs together. */
export interface ModelPair {
  provider: string;
  model: string;
}

export function pairLabel(pair: ModelPair): string {
  return `${pair.provider}/${pair.model}`;
}

/** The model a pi session last used: its newest model change, or the newest assistant message's. */
export function piModelOf(content: string): ModelPair | undefined {
  const lines = content.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry['type'] === 'model_change' && typeof entry['provider'] === 'string' && typeof entry['modelId'] === 'string') return { provider: entry['provider'], model: entry['modelId'] };
    const message = entry['message'] as Record<string, unknown> | undefined;
    if (entry['type'] === 'message' && message?.['role'] === 'assistant' && typeof message['provider'] === 'string' && typeof message['model'] === 'string') {
      return { provider: message['provider'], model: message['model'] };
    }
  }
  return undefined;
}

/** The Claude Code versions a transcript records, one per entry that names one. */
export function claudeVersionsOf(content: string): string[] {
  const found = new Set<string>();
  for (const match of content.matchAll(/"version":"(\d+\.\d+\.\d+[^"]*)"/g)) if (match[1]) found.add(match[1]);
  return [...found];
}

/** The header row of pi's model table, which starts with the provider and model columns. */
const PI_MODEL_HEADER = /^provider\s+model(\s|$)/;

/** What pi prints in place of its table when no provider is set up, and still exits 0. */
const PI_NO_MODELS = /^No models available\b/;

/**
 * Parse `pi --list-models`: a header row, then one row per model with the
 * provider and model first. When pi has no provider it says so in a sentence
 * instead of a table, and that reads as no pair. Any other output is not a
 * model list, so the parse throws rather than read its words as a pair.
 */
export function parsePiModelList(text: string): ModelPair[] {
  const rows = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const header = rows.findIndex((row) => PI_MODEL_HEADER.test(row));
  if (header < 0) {
    if (rows.some((row) => PI_NO_MODELS.test(row))) return [];
    throw new Error(rows.length ? `pi --list-models printed no model table: ${rows[0]}` : 'pi --list-models printed nothing');
  }
  return rows.slice(header + 1).map((row) => {
    const [provider, model] = row.split(/\s+/);
    if (!provider || !model) throw new Error(`pi --list-models printed a row that is not a provider and a model: ${row}`);
    return { provider, model };
  });
}

/** How doctor words the pi models a machine offers: a count, no pair at all, or unknown with the reason. */
export function describePiModels(models: ModelPair[] | undefined, error: string | undefined): string {
  if (!models) return `pi models unknown (${error ?? 'not listed'})`;
  if (!models.length) return 'pi offers no pair: pi --list-models lists no provider and model';
  return `${models.length} pi model${models.length === 1 ? '' : 's'}`;
}

/**
 * Rewrite a session for the working directory it resumes in. Pi opens a
 * session in the directory its header names, and asks the person what to do
 * when that directory does not exist, so the header has to name the target's.
 * Claude Code resumes in the directory it starts in, so its transcript goes
 * across byte for byte.
 */
export function rewriteForTarget(harness: MovableHarness, content: Buffer, cwd: string): Buffer {
  if (harness !== 'pi') return content;
  const end = content.indexOf(0x0a);
  const first = content.subarray(0, end < 0 ? content.length : end).toString('utf8');
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(first) as Record<string, unknown>;
  } catch {
    throw new Error('the pi session has no header line, so Bellwether cannot tell which directory it belongs to');
  }
  if (header['type'] !== 'session') throw new Error('the pi session does not start with its session header');
  const resolved = path.resolve(cwd);
  if (header['cwd'] === resolved) return content;
  const rewritten = Buffer.from(JSON.stringify({ ...header, cwd: resolved }), 'utf8');
  return end < 0 ? rewritten : Buffer.concat([rewritten, content.subarray(end)]);
}

export function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * A harness whose binary is there but whose program does not run, such as a
 * `pi` that starts with `env node` on a machine whose Bellwether cannot find
 * node. It is a failed probe, not an incompatible session: Bellwether never
 * learned which version the harness is.
 */
export interface BrokenProbe {
  /** The binary Bellwether ran, such as /usr/local/bin/pi. */
  binary: string;
  /** What it printed, such as `env: node: No such file or directory`. */
  detail: string;
  /** The program the binary could not run, such as node. */
  interpreter?: string;
}

/** What one machine has of a harness: the binary, its version, or why there is none. */
export interface HarnessProbe {
  path?: string;
  version?: string;
  error?: string;
  /** Set when the binary is there and could not run its own program. */
  broken?: BrokenProbe;
}

/**
 * A probe failure read from an error line alone, for a machine whose
 * Bellwether predates the field. Both libc forms are there: GNU's
 * `env: 'node': No such file or directory` and BSD's `env: node: No such file or directory`.
 */
export function readBrokenProbe(binary: string, detail: string): BrokenProbe | undefined {
  const match = /(?:^|[\s:])(?:env|\/usr\/bin\/env):\s*'?([A-Za-z0-9._+-]+)'?:\s*No such file or directory/.exec(detail);
  if (match?.[1]) return { binary, detail, interpreter: match[1] };
  return undefined;
}

/** Everything a move asks of the target before it touches anything. */
export interface RefusalInput {
  childName: string;
  /** The child's own harness. */
  harness: string;
  /** The harness asked for on the target, when the caller named one. */
  requestedHarness?: string;
  status: AgentStatus;
  exited: boolean;
  source: string;
  target: string;
  /** A move already recorded on the child, still inside its window. */
  moveInFlight?: { to: string; since: string };
  hasSession: boolean;
  /** The herdr integration that reports this harness's session, when herdr on the source says it is missing: the cause of a missing session. */
  missingIntegration?: string;
  /** Why this parent may not carry the child, from src/core/authority.ts's decision table (issue #279). */
  authority?: string;
  /** Whether the caller is a teleport, which takes `model_map`, or a move, which does not. */
  verb?: 'move' | 'teleport';
  /** The harness on the source, for the version that wrote the session. */
  sourceHarness?: HarnessProbe;
  /** The harness on the target. */
  targetHarness?: HarnessProbe;
  /** Versions the session itself records as its writers. */
  recordedVersions?: string[];
  /** The working directory the child resumes in on the target, and whether it exists there. */
  targetCwd?: string;
  targetCwdExists?: boolean;
  /**
   * Why the destination cannot resolve the route the child runs on, when it
   * cannot: its own routes file has no such route, or the machine could not be
   * asked. A route resolves where the child will run, so a destination that
   * defines the route carries the child as any other.
   */
  routeRefused?: string;
  /** For pi: the pair the session last used, the pairs the target offers, and the file that would hold it. */
  piModel?: ModelPair;
  targetModels?: ModelPair[];
  targetModelsError?: string;
  targetModelsFile?: string;
  /** The table a teleport's caller passed, from the pair the session runs on to the pair it runs on there. */
  modelMap?: Record<string, string>;
  /** The route the child runs on, whose launcher picks the model at the destination. */
  route?: string;
  /** Machines a probe could not read, one line each. */
  probeFailures?: string[];
  /** Why the session could not be read on its own machine, when it could not. */
  exportError?: string;
  /** What a carry would leave behind on the source, one line each, from src/core/move-leftovers.ts. */
  leftBehind?: string[];
  /** Why the destination has no way to put a teleport's notice into the session, when it has none. */
  inbound?: string;
}

export function machineName(host: string): string {
  return host === LOCAL_HOST ? 'this machine' : `machine ${host}`;
}

/**
 * The facts a preflight judges, in the order a refusal list keeps them. A
 * person who reads one list and fixes what it names should not meet a second
 * list on the next try, so every fact the machines can answer arrives at
 * once, and the order is fixed rather than the order the reads finished in.
 *
 *   harness     the harness cannot move at all, so nothing else is judged
 *   authority   this parent may not carry this child
 *   place       the child is already there
 *   state       it is working, blocked or not running
 *   inflight    another move holds it
 *   pane        a pane Bellwether adopted, which the carry would close, holds more than the harness (issue #609)
 *   route       the destination does not define the route it runs on
 *   session     there is no session to carry, or no directory to carry it to
 *   probe       a machine or the harness on it could not be read
 *   version     the destination harness is older than the one that wrote it
 *   cwd         the working directory does not exist there
 *   model       the pi pair is not offered there, and no map names another
 *   inbound     a teleport has no way to tell the child it was teleported
 *   left-behind work the carry would leave on the source
 *   watches     watches the child owns on the source
 *   workflows   workflows the child owns, which stay on their owner's machine
 */
export const PREFLIGHT_ORDER = ['harness', 'authority', 'place', 'state', 'inflight', 'pane', 'route', 'session', 'probe', 'version', 'cwd', 'model', 'inbound', 'left-behind', 'children', 'watches', 'workflows'] as const;

/** Which fact a refusal is about. Its place in PREFLIGHT_ORDER decides where the refusal appears. */
export type PreflightCheck = (typeof PREFLIGHT_ORDER)[number];

/** One reason a carry must not start, and the fact it judges. */
export interface PreflightRefusal {
  check: PreflightCheck;
  text: string;
}

/**
 * The refusal for a child that owns watches on the machine it leaves
 * (docs/design/watch-plugins.md, "Another machine"). A watch runs where its
 * owner runs, and a crossing in this release does not carry one, so the
 * watch would stay with no session to deliver to. One line names every watch.
 */
export function watchesLeftBehind(childName: string, where: string, watches: readonly { id: string; name: string; plugin: string }[]): PreflightRefusal | undefined {
  if (!watches.length) return undefined;
  const named = watches.map((watch) => `"${watch.name}" (${watch.id}, plugin ${watch.plugin})`).join(', ');
  return { check: 'watches', text: `${childName} owns ${watches.length === 1 ? 'a watch' : `${watches.length} watches`} on ${where}: ${named}. A watch runs where its owner runs, and a crossing does not carry one in this release, so the watch would stay on ${where} with no session there to receive its events. Remove ${watches.length === 1 ? 'it' : 'each'} first: the child calls watch_remove, or a person runs \`bellwether watch remove <id>\` on that machine.` };
}

/**
 * The refusal for a child that owns running workflows on the machine it leaves
 * (docs/design/workflows.md, "Changes to the owner"). A workflow belongs to
 * its owner's machine and does not follow it, so the carry waits for them.
 */
export function workflowsLeftBehind(childName: string, where: string, workflows: readonly { id: string; name?: string }[]): PreflightRefusal | undefined {
  if (!workflows.length) return undefined;
  const named = workflows.map((workflow) => (workflow.name ? `${workflow.name} (${workflow.id})` : workflow.id)).join(', ');
  const one = workflows.length === 1;
  return { check: 'workflows', text: `${childName} owns ${one ? 'a workflow that is still running' : `${workflows.length} workflows that are still running`} on ${where}: ${named}. A workflow stays on its owner's machine, so ${childName} cannot leave while ${one ? 'it runs' : 'they run'}. Wait for ${one ? 'its' : 'their'} end, or stop ${one ? 'it' : 'each'} with workflow_stop.` };
}

/** Refusals in PREFLIGHT_ORDER, each check's own order kept. */
export function orderRefusals(refusals: readonly PreflightRefusal[]): PreflightRefusal[] {
  const index = (check: PreflightCheck): number => PREFLIGHT_ORDER.indexOf(check);
  return refusals.map((refusal, at) => ({ refusal, at })).sort((a, b) => index(a.refusal.check) - index(b.refusal.check) || a.at - b.at).map((entry) => entry.refusal);
}

/** The words of a refusal list, in PREFLIGHT_ORDER. */
export function refusalText(refusals: readonly PreflightRefusal[]): string[] {
  return orderRefusals(refusals).map((refusal) => refusal.text);
}

/**
 * A harness binary that is there and could not run its own program, worded so
 * a person knows the probe failed rather than that the session is unreadable.
 * Undefined for a probe that answered, and for an error that names no missing
 * program, which is a harness that is not installed.
 */
export function probeFailure(kind: string, host: string, probe: HarnessProbe | undefined): string | undefined {
  if (!probe || probe.version) return undefined;
  const broken = probe.broken ?? (probe.path && probe.error ? readBrokenProbe(probe.path, probe.error) : undefined);
  if (!broken) return undefined;
  const where = machineName(host);
  const program = broken.interpreter ? `the program it starts, ${broken.interpreter},` : 'the program it starts';
  const fix = broken.interpreter
    ? `Put ${broken.interpreter} on PATH in the environment that runs Bellwether on ${where}, or point ${broken.binary} at a ${kind} that runs without it`
    : `Point ${broken.binary} at a ${kind} that runs`;
  return `The probe of ${kind} on ${where} failed: ${broken.binary} is there, but ${program} did not run (${broken.detail}). This says nothing about the session: Bellwether never read which ${kind} version wrote it, so it cannot compare the two. ${fix}, then try again.`;
}

/**
 * The facts the model decision reads, or undefined when a harness probe failed
 * on either machine. A pair cannot be judged from a list that a binary which
 * cannot run printed, and the probe failure already says what to fix, so the
 * model is not reported as a second problem about the session.
 */
export function modelFacts(input: RefusalInput): ModelPreflightInput | undefined {
  const kind = input.harness === 'pi' ? 'pi' : 'claude';
  if (probeFailure(kind, input.target, input.targetHarness)) return undefined;
  if (probeFailure(kind, input.source, input.sourceHarness)) return undefined;
  return {
    childName: input.childName,
    harness: input.harness,
    verb: input.verb ?? 'move',
    where: machineName(input.target),
    ...(input.piModel ? { pair: input.piModel } : {}),
    ...(input.modelMap ? { map: input.modelMap } : {}),
    ...(input.route ? { route: input.route } : {}),
    ...(input.targetModels ? { offered: input.targetModels } : {}),
    ...(input.targetModelsError ? { offeredError: input.targetModelsError } : {}),
    ...(input.targetModelsFile ? { file: input.targetModelsFile } : {}),
  };
}

/**
 * Every reason a carry must not start, each naming the fact it judged and
 * what a person would do about it. An empty list means the carry may begin.
 * A teleport reuses this and adds its own checks at their places in the order.
 */
export function movePreflight(input: RefusalInput): PreflightRefusal[] {
  const refusals: PreflightRefusal[] = [];
  const where = machineName(input.target);
  const verb = input.verb ?? 'move';
  if (!harnessNamed(input.harness)?.movable) {
    const movable = agentKinds().filter((kind) => harnessFor(kind)?.movable);
    // Nothing else can be judged about a harness Bellwether cannot carry.
    return [{ check: 'harness', text: `${input.childName} runs the ${input.harness} harness, and Bellwether moves only ${movable.join(' and ')} children, the ones whose session state it can find and resume.` }];
  }
  if (input.authority) refusals.push({ check: 'authority', text: input.authority });
  if (input.requestedHarness && input.requestedHarness !== input.harness) {
    refusals.push({ check: 'place', text: `${input.childName} runs ${input.harness}, and the move asked for ${input.requestedHarness} on ${where}. A session belongs to the harness that wrote it, so only a move that keeps the same harness exists.` });
  }
  if (input.source === input.target) refusals.push({ check: 'place', text: `${input.childName} already runs on ${where}.` });
  if (input.exited) refusals.push({ check: 'state', text: `${input.childName} is not running. Resume it with agent_spawn and resume, then move it.` });
  else if (input.status === 'working' || input.status === 'blocked') {
    refusals.push({ check: 'state', text: `${input.childName} is ${input.status}. A move stops the child, which would cut its turn short, so wait for it to go idle and move it then.` });
  }
  if (input.moveInFlight) refusals.push({ check: 'inflight', text: `${input.childName} is already being moved to ${machineName(input.moveInFlight.to)}, since ${input.moveInFlight.since}.` });
  if (input.routeRefused) refusals.push({ check: 'route', text: input.routeRefused });
  if (!input.hasSession) {
    const cause = input.missingIntegration ? ` ${noSessionCause(input.missingIntegration, input.source, input.childName)}` : '';
    refusals.push({ check: 'session', text: `${input.childName} has no recorded session, so there is no conversation to carry across.${cause}` });
  }
  for (const failure of input.probeFailures ?? []) refusals.push({ check: 'probe', text: failure });
  const kind = input.harness === 'pi' ? 'pi' : 'claude';
  // A binary that is there and cannot run is a failed probe, not a missing harness.
  const sourceBroken = probeFailure(kind, input.source, input.sourceHarness);
  if (sourceBroken) refusals.push({ check: 'probe', text: sourceBroken });
  const targetBroken = probeFailure(kind, input.target, input.targetHarness);
  if (targetBroken) refusals.push({ check: 'probe', text: targetBroken });
  if (input.targetHarness && !input.targetHarness.path && !targetBroken) {
    refusals.push({ check: 'probe', text: `${kind} is not installed on ${where}${input.targetHarness.error ? ` (${input.targetHarness.error})` : ''}. Install it there, then move the child.` });
  } else if (input.targetHarness && !targetBroken && !sourceBroken) {
    const writer = newestVersion([input.sourceHarness?.version, ...(input.recordedVersions ?? [])]);
    const target = input.targetHarness.version;
    if (!target) refusals.push({ check: 'probe', text: `${kind} on ${where} did not report a version, so Bellwether cannot tell whether it reads the session ${input.childName} wrote.` });
    else if (!writer) refusals.push({ check: 'probe', text: `Bellwether could not read which ${kind} version wrote ${input.childName}'s session on ${machineName(input.source)}${input.sourceHarness?.error ? ` (${input.sourceHarness.error})` : ''}, so it cannot tell whether ${kind} ${target} on ${where} reads it.` });
    else if ((compareVersions(target, writer) ?? -1) < 0) {
      refusals.push({ check: 'version', text: `${kind} ${target} on ${where} is older than ${kind} ${writer}, which wrote ${input.childName}'s session. An older harness may not read a newer session, and that would lose the conversation. Update ${kind} on ${where} to ${writer} or later.` });
    }
  }
  if (input.exportError) refusals.push({ check: 'probe', text: input.exportError });
  if (input.targetCwd && input.targetCwdExists === false) {
    refusals.push({ check: 'cwd', text: `The working directory ${input.targetCwd} does not exist on ${where}. Create it there, such as a worktree of the same repository, or pass cwd with the directory the child should resume in.` });
  }
  const facts = modelFacts(input);
  const model = facts ? modelPreflight(facts) : ({ kind: 'keep' } as const);
  if (model.kind === 'refuse') refusals.push({ check: 'model', text: model.reason });
  if (input.inbound) refusals.push({ check: 'inbound', text: input.inbound });
  for (const line of input.leftBehind ?? []) refusals.push({ check: 'left-behind', text: line });
  return refusals;
}

/**
 * Every reason the move must not start, each naming what failed and what a
 * person would do about it, in PREFLIGHT_ORDER. An empty list means the move
 * may begin.
 */
export function moveRefusals(input: RefusalInput): string[] {
  return refusalText(movePreflight(input));
}

/** The facts only a teleport judges, at their places in PREFLIGHT_ORDER. */
export function withTeleportRefusals(refusals: PreflightRefusal[], input: { childName: string; harness: string; target: string; targetCwd?: string; targetCwdExists?: boolean; inbound?: string }): PreflightRefusal[] {
  const where = machineName(input.target);
  const all = [...refusals];
  if (input.targetCwd && input.targetCwdExists === false) {
    all.push({ check: 'cwd', text: `The working directory ${input.targetCwd} does not exist on ${where}, and Bellwether does not create it. Whoever asks for the teleport prepares the destination first: the folder, the worktree and anything the agent needs there. Then teleport it, or pass cwd with a directory that exists.` });
  }
  if (input.inbound) {
    all.push({ check: 'inbound', text: `There is no inbound path into ${input.childName}'s ${input.harness} session on ${where}: ${input.inbound.replace(/\.$/, '')}. A teleported agent must be told it was teleported before its first turn, and Bellwether never types that notice into a pane, so it does not teleport an agent it cannot tell.` });
  }
  return all;
}

/** How far a move got before something failed. */
export type MoveStage = 'checked' | 'copied' | 'verified' | 'stopped' | 'recopied' | 'launching' | 'started';

/** What to undo for a move that failed at a stage. */
export interface RollbackPlan {
  /** Remove what the import wrote on the target, restoring any file it replaced. */
  discardTarget: boolean;
  /** Start the child again on the source, from the session that is still there. */
  restartSource: boolean;
  /** Close the child's new tab on the target. */
  closeTarget: boolean;
}

/**
 * The rollback for a move that failed after reaching `stage`. Before the
 * source is stopped, the child still runs there, so only the copy goes. Once
 * it is stopped, the child exists nowhere until the source starts it again,
 * from the session file the move never touched there.
 */
export function rollbackPlan(stage: MoveStage): RollbackPlan {
  switch (stage) {
    case 'checked':
      return { discardTarget: false, restartSource: false, closeTarget: false };
    case 'copied':
    case 'verified':
      return { discardTarget: true, restartSource: false, closeTarget: false };
    case 'stopped':
    case 'recopied':
    // A start that fails at the destination undoes itself there: it closes the
    // pane it opened, or its error names the pane it left open. So the carry
    // has no tab to close until the start has answered.
    case 'launching':
      return { discardTarget: true, restartSource: true, closeTarget: false };
    case 'started':
      return { discardTarget: true, restartSource: true, closeTarget: true };
  }
}

/**
 * The machine to move to: the one named, or the only other known machine.
 * Two candidates or more are ambiguous, and naming none of them is refused.
 * The machine a child runs on is left out by identity, not by spelling: a
 * record may name it by herdr id where the saved list names it by label
 * (issue #396), and a move to the machine the child already runs on is no move.
 */
export function pickTarget(known: string[], source: string, requested?: string, same: (a: string, b: string) => boolean = machineNames.same.bind(machineNames)): string {
  if (requested) return requested;
  const others = [...new Set(known)].filter((host) => !same(host, source));
  if (others.length === 1 && others[0]) return others[0];
  if (others.length === 0) throw new Error(`No machine besides ${machineName(source)} is known, so there is nowhere to move to. Save the other machine with herdr machine add.`);
  throw new Error(`agent_move needs a machine: ${others.map((host) => (host === LOCAL_HOST ? 'local' : host)).join(', ')} are all known, so the target is ambiguous.`);
}
