// What a teleport checks in the source pane of an adopted child before it
// closes that pane (issue #858). Bellwether did not open the pane: it is the
// person's, in a tab their adoption recorded whole. A teleport copies and
// verifies the session at the destination first, then closes the pane alone,
// never its tab, and only when the pane still runs this child's session with
// the harness in the foreground, holds no unsent text, and runs nothing else
// in its tree unless accept_loss says so. These functions judge the facts the
// carry reads on the source machine, so each refusal can be tested alone.
import { cutText } from './cut-text.ts';
import { machineName } from './move-plan.ts';
import type { ProcessInfo } from './start-check.ts';

/** How much of an unsent draft a reply quotes, and how much of a foreground line. */
const QUOTE_MAX = 80;

/** One line for a refusal or a reply, shortened from a draft or a command line. */
export function shortenLine(text: string, max = QUOTE_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${cutText(flat, max - 3)}...` : flat;
}

/** How many other panes a tab holds, and that the close spares them. Undefined when herdr's pane list could not be read. */
export function stayedPanes(stayed: number | undefined): string {
  if (stayed === undefined) return 'no other pane of its tab stayed open as far as Bellwether could read';
  if (stayed === 0) return 'no other pane of its tab stayed open';
  return `${stayed} other pane${stayed === 1 ? '' : 's'} of its tab stayed open`;
}

/**
 * Where an adopted child's close ends: the pane alone, and what becomes of
 * the rest of the tab its adoption recorded. A refusal that concerns that
 * pane carries this sentence, so a person knows what they are overruling.
 */
export function adoptedCloseNote(paneId: string, stayed: number | undefined): string {
  if (stayed === undefined) return `A teleport closes only pane ${paneId}, which Bellwether did not open, and not the tab its adoption recorded, so any other pane of that tab stays open.`;
  if (stayed === 0) return `A teleport closes pane ${paneId}, which Bellwether did not open, and not the tab its adoption recorded; that tab holds no other pane, so it closes with its last pane.`;
  return `A teleport closes pane ${paneId}, which Bellwether did not open, and not the tab its adoption recorded: the other ${stayed} pane${stayed === 1 ? '' : 's'} of that tab stay${stayed === 1 ? 's' : ''} open.`;
}

/** What herdr's agent list said about the pane: whether an agent is in it, the session it reports, and whether that is the session the record names. */
export interface PaneAgents {
  /** Why herdr's agent list could not be read, when it could not. */
  error?: string;
  /** Whether herdr lists an agent in the pane. */
  inPane?: boolean;
  /** The session herdr reports in the pane, when it names one. */
  reported?: string;
  /** Whether the session herdr reports is the one the child's record names. */
  holds: boolean;
}

/** The refusal for a pane that does not hold the session the record names, since herdr reuses pane ids, or undefined when it does. */
export function paneSessionRefusal(input: { childName: string; paneId: string; source: string; session: string; agents: PaneAgents; stayed?: number }): string | undefined {
  if (input.agents.holds) return undefined;
  const where = machineName(input.source);
  const close = adoptedCloseNote(input.paneId, input.stayed);
  if (input.agents.error) {
    return `Bellwether could not read herdr's agent list on ${where} to see which session runs in pane ${input.paneId}, which ${input.childName}'s adopted record names for session ${input.session}: ${input.agents.error.replace(/\.$/, '')}. herdr reuses pane ids, so Bellwether closes a pane it did not open only after confirming it holds ${input.childName}'s session. ${close}`;
  }
  if (!input.agents.inPane) {
    return `herdr on ${where} lists no agent in pane ${input.paneId}, which ${input.childName}'s adopted record names for session ${input.session}; herdr reuses pane ids, so the pane may run another program now. Bellwether closes the pane only for the session its record names. ${close}`;
  }
  return `herdr on ${where} reports ${input.agents.reported ? `session ${input.agents.reported}` : 'no session'} in pane ${input.paneId}, where ${input.childName}'s record names session ${input.session}. herdr reuses pane ids, so that pane may run another session now, and Bellwether closes it only for the session its record names. ${close}`;
}

/** What herdr's process info and route probe say about the pane's foreground program. */
export interface PaneForeground {
  childName: string;
  paneId: string;
  source: string;
  /** The pane's shell and foreground group, or undefined when herdr gave none. */
  info?: ProcessInfo;
  /** Why herdr gave no process info, when it gave none. */
  why?: string;
  /** The argv of each process in the pane's foreground group. */
  argv: readonly (readonly string[])[];
  /** The harness binary name, such as `claude` or `pi`. */
  binary: string;
  /** Whether one of the argv lines is a launcher from the source machine's routes file. */
  routed: boolean;
  stayed?: number;
}

/**
 * The refusal for a pane whose foreground is not the harness itself, or
 * undefined when it is: a shell at its prompt, or a program that is neither
 * the harness binary nor a launcher from the routes file, means the harness
 * runs inside another program, such as a terminal multiplexer, or stopped
 * short of running. Closing that pane would end the other program and could
 * leave the harness alive beside the copy at the destination.
 */
export function paneForegroundRefusal(input: PaneForeground): string | undefined {
  const where = machineName(input.source);
  const risk = 'Closing that pane would end the other program and could leave the harness alive, while the copy starts on the destination beside a live original.';
  const close = adoptedCloseNote(input.paneId, input.stayed);
  const lead = `${input.childName}'s pane ${input.paneId} on ${where}`;
  if (!input.info) return `${lead} could not be read for its foreground process${input.why ? `: ${input.why.replace(/\.$/, '')}` : ''}. ${risk} Bellwether closes a pane it did not open only when the harness runs in its foreground. ${close}`;
  if (input.info.foregroundGroup === input.info.shellPid) return `${lead} shows a shell in the foreground at its prompt, not the harness, so the harness may have stopped short of running. ${risk} Bellwether closes a pane it did not open only when the harness runs in its foreground. ${close}`;
  if (!input.argv.length) return `${lead} reports no foreground process in herdr's process info, so Bellwether cannot tell which program runs there. ${risk} Bellwether closes a pane it did not open only when it sees the harness in its foreground. ${close}`;
  if (input.routed) return undefined;
  // A foreground program named by the harness binary, by its base name, is the harness itself.
  const runs = (input.argv[0] ?? []).join(' ');
  const program = (runs.trim().split(/\s+/)[0] ?? '').split('/').pop() ?? '';
  if (program === input.binary) return undefined;
  return `${lead} runs \`${shortenLine(runs)}\` in its foreground, which is neither the ${input.binary} harness binary nor a launcher from the routes file, so the harness may be running inside another program, such as a terminal multiplexer, or may have stopped short of running. ${risk} ${close}`;
}

/** What the pane's screen says about its input box. */
export type PaneBox =
  /** The box shows no draft: nothing, or a suggestion drawn faint. */
  | { state: 'EMPTY' | 'GHOST' }
  /** The box holds text somebody typed and never sent. */
  | { state: 'DRAFT'; text: string }
  /** The box, or the screen, could not be read. */
  | { state: 'unknown'; why: string };

/** The refusal for unsent text in the pane's input box, or undefined when the box is clear. */
export function paneDraftRefusal(input: { childName: string; paneId: string; source: string; box: PaneBox; by?: 'self'; stayed?: number }): string | undefined {
  if (input.box.state === 'EMPTY' || input.box.state === 'GHOST') return undefined;
  const where = machineName(input.source);
  const close = adoptedCloseNote(input.paneId, input.stayed);
  const lead = `${input.childName}'s input box in pane ${input.paneId} on ${where}`;
  const flag = input.by === 'self' ? 'ask your parent to pass close_adopted: true with agent_teleport' : 'pass close_adopted: true to close the pane anyway';
  if (input.box.state === 'unknown') {
    return `Bellwether could not read ${lead}: ${input.box.why.replace(/\.$/, '')}. It cannot tell whether the box holds text nobody sent, and closing the pane would throw it away. Bellwether never types into a box that shows text: its owner sorts it out in that pane on that machine, or you ${flag}. ${close}`;
  }
  return `${lead} holds text nobody sent, and closing the pane would throw it away. Bellwether never types into a box that shows text: its owner sends or clears that text in the pane on that machine, or you ${flag}. ${close}`;
}

/** The line a reply uses for a draft that close_adopted discarded, quoted and shortened. */
export function quoteDraft(text: string): string {
  return `"${shortenLine(text)}"`;
}

/**
 * The source pane of a child Bellwether adopted that a crossing closed, how
 * many panes of its tab stayed, and what the caller's flags lifted before
 * the close (issue #858). A reply that names the close names each lifted
 * check and what it cost, so a flag never reads as "all fine".
 */
export interface ClosedPane {
  paneId: string;
  /** How many other panes the tab held, when herdr's pane list answered. */
  stayed?: number;
  /** The unsent draft in the input box that close_adopted: true discarded. */
  draft?: string;
  /** Why the input box could not be read, when close_adopted: true lifted that refusal: the close may have discarded unsent text. */
  draftUnknown?: string;
  /** The processes in the pane's tree that accept_loss allowed the close to end, each named. */
  processes?: string[];
}

/** The reply's sentence for a closed pane of an adopted child, and what each flag that lifted a check cost. */
export function closedPaneLine(name: string, closed: ClosedPane): string {
  const flags: string[] = [];
  const lifted: string[] = [];
  if (closed.draft !== undefined) {
    flags.push('close_adopted');
    lifted.push(`discarded the unsent draft in its input box (${quoteDraft(closed.draft)})`);
  } else if (closed.draftUnknown !== undefined) {
    flags.push('close_adopted');
    lifted.push(`could not read the input box (${closed.draftUnknown.replace(/\.$/, '')}), so the close may have discarded unsent text`);
  }
  if (closed.processes?.length) {
    flags.push('accept_loss');
    lifted.push(`ended ${closed.processes.join(', ')} in the pane's tree`);
  }
  const because = lifted.length ? ` as ${flags.join(' and ')} asked, which ${lifted.join(' and ')}` : '';
  return `Pane ${closed.paneId}, which Bellwether did not open, was closed on the machine ${name} left${because}, and ${stayedPanes(closed.stayed)}.`;
}
