// Claude Code opens on up to two dialogs before its prompt: the folder-trust
// question, and the confirmation for --dangerously-load-development-channels,
// which every Claude Code child gets so it loads the Bellwether channel. No
// setting a user can write skips the second one: Claude Code admits a channel
// without that flag only from an allowlist in managed settings, and the flag
// always asks (docs/probes.md, sections 6 and 7). So the spawn answers both,
// the way a person would, and only while it holds the child's events.
//
// The answer is driven by the child's status events. The watch opens before
// the harness starts, so the first blocked event cannot slip past it. The
// screen is read when a status arrives, and again after each key, until no
// dialog is left. An accepting option that the screen numbers is answered with
// its digit, which selects and confirms it wherever the cursor is, so a longer
// list or a cursor that starts lower cannot turn the answer into another
// option (issue #133). An option without a number is walked to with the
// arrows, and Enter goes out only once the screen shows that option selected,
// so a dialog whose shape changed fails the spawn instead of taking a stray
// Enter.
//
// The options are read by the screen's structure, never by a glyph alone: the
// dialog's own line, then the block of options under it (optionBlock). A shell
// prompt that starts with the same ❯ a menu uses for its selection sits above
// the dialog, so it is never read as the chosen option (issue #160). A block
// with the marker on two options is not guessed at: the start fails by name.
//
// Whether a screen shows a dialog at all is decided by one rule, which
// detectModal in src/core/modal.ts and herdr-box-state.sh share: a question
// with its options under it, and a solid selection marker or a y/n prompt.
// Two lines typed into an input box are no dialog. The watcher asks
// detectModal before it hands an idle child's screen to this module, so a
// draft never reaches the answer below. The spawn and the watcher's blocked
// path answer only a screen whose own line matches a known dialog's `shows`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HerdrApiError, type HerdrClient, type Subscription } from './herdr-client.ts';
import type { ModalView } from './modal.ts';
import { BLANK_SCREEN, type Screen } from './screen.ts';
import type { DialogDecision } from './types.ts';

/** A startup dialog's id within its harness's set, such as `trust`. */
export type StartupDialog = string;

/**
 * The startup dialogs one harness shows before its prompt, which the spawn
 * answers for the person. Each names the text that shows it and the option
 * that accepts it. A harness's registry entry carries its set.
 */
export interface StartupDialogSet {
  /** The harness's name in an error. */
  harness: string;
  dialogs: readonly KnownDialog[];
  /** The dialog that comes last, after which the child is at its prompt. */
  last?: StartupDialog;
  /**
   * Dialogs the spawn never answers, because they grant a permission rather
   * than ask a startup question. One on screen fails the start at once, by
   * name, with what the person has to do.
   */
  refuse?: readonly { id: StartupDialog; name: string; shows: RegExp; why: string }[];
}

/** One dialog the spawn and the watcher answer, and the option they choose. */
export interface KnownDialog {
  id: StartupDialog;
  name: string;
  shows: RegExp;
  /** The option chosen: the first of these labels that the screen lists. */
  accept: string | readonly string[];
  /**
   * What the answer decided, for a dialog the parent must hear about. A
   * dialog with this field goes on the child's record as a decision, and the
   * parent's next event about the child names it. The startup questions
   * every Claude Code child gets have none: their answer is the same each time.
   */
  decides?: string;
  /** Whether the answer refuses what the child asked: a decision's `outcome`. Accepted by default. */
  outcome?: DialogDecision['outcome'];
  /** Whether the dialog asks about a path, which the decision then keeps, or about a directory `--add-dir` names. */
  names?: 'path' | 'directory';
  /** For a `directory` dialog, the option chosen instead of `accept` when the operator approved that directory. */
  approve?: string;
}

/**
 * The directories the operator approved on one card for one restart, which the
 * added-directory question is answered Yes for. Nothing else approves one: not a
 * spawn, a parent's restart, or a parent that has the directory itself.
 */
export interface ApprovedDirs {
  card: string;
  dirs: readonly string[];
  /** What a relative directory is relative to. */
  cwd?: string;
}

// Claude Code marks the selected option with ❯, and Codex with ›. The marker
// sits in the gutter left of the option's text.
const MARKER = /^[❯›>]\s*/u;
/** A numbered option's text, such as `1. Yes`, with its digit when it has one digit. */
const NUMBERED = /^(?:(\d)|\d{2,})\.\s+(?=\S)/u;

/**
 * Claude Code's startup questions, the folder-trust question, the added-directory
 * question and the development-channel confirmation, and two questions it asks while it works,
 * each answered No. The launch settings give the child the Bellwether home as
 * a working directory (src/core/claude-hooks.ts), so a read there never asks:
 * a read question is for a path beyond what the spawn gave, and Bellwether
 * declines it with the answer that saves nothing to the operator's settings.
 * Claude Code asks it only on a machine that has not settled such reads
 * already, so on other machines no read question comes and nothing is declined.
 * Claude Code asks a person to approve a shell command it cannot prove free of
 * a dangerous rm, and Bellwether never approves a command for the operator, so
 * it declines that one too. The child hears No, as if a person had chosen it,
 * and the parent hears what was declined in its next event about the child.
 * A numbered option takes its digit. The trust question shows no numbers and
 * ignores a digit (Claude Code 2.1.318), so it is walked with the arrows,
 * which is safe there because Enter waits for the screen to show "Yes, I
 * trust this folder" selected.
 */
export const CLAUDE_STARTUP: StartupDialogSet = {
  harness: 'Claude Code',
  dialogs: [
    // Claude Code 2.1.357 asks "Trust this folder?", or "Trust this repository?" in a worktree; earlier releases asked the other two.
    { id: 'trust', name: 'the folder-trust question', shows: /Is this a project you created or one you trust|Accessing workspace:|^\s*Trust this (?:folder|repository)\?/m, accept: ['Yes, I trust this folder', 'Yes, I trust this repository'] },
    {
      id: 'add-dir',
      name: 'the question about an added directory',
      shows: /Adding a new directory:/,
      accept: 'No, start without it',
      approve: 'Yes, add it',
      decides: 'started without the directory, which only the operator adds, on a card for this restart and this directory',
      outcome: 'declined',
      names: 'directory',
    },
    { id: 'channel', name: 'the development-channel question', shows: /WARNING: Loading development channels/, accept: 'I am using this for local development' },
    {
      id: 'outside-read',
      name: 'the question about a read outside the working directories',
      shows: /Allow this read outside the working directories\?/,
      accept: 'No, and ask again next time',
      decides: 'declined the read, which is outside the directories its launch allowed, and saved nothing to the settings',
      outcome: 'declined',
      names: 'path',
    },
    {
      id: 'dangerous-rm',
      name: 'the dangerous-rm question',
      shows: /Dangerous rm operation/,
      accept: ['No, and tell Claude what to do differently', 'No'],
      decides: 'declined the shell command, which Claude Code could not prove safe and asks a person to approve',
      outcome: 'declined',
    },
  ],
  last: 'channel',
};

/** What a dialog is called in a message to the person. */
export function dialogName(id: StartupDialog, set: StartupDialogSet = CLAUDE_STARTUP): string {
  return set.dialogs.find((dialog) => dialog.id === id)?.name ?? id;
}

/** herdr's refusal of a key for a pane whose agent it does not know yet. */
const NOT_YET_AN_AGENT = /is not an active named agent/;

/** herdr's statuses for a child that is past its dialogs. */
const READY = new Set(['idle', 'working', 'done']);

export function detectDialog(screen: string, set: StartupDialogSet = CLAUDE_STARTUP): StartupDialog | undefined {
  return set.dialogs.find((dialog) => dialog.shows.test(screen))?.id;
}

/** A dialog on screen that the spawn refuses to answer, or undefined. */
export function detectRefused(screen: string, set: StartupDialogSet): NonNullable<StartupDialogSet['refuse']>[number] | undefined {
  return set.refuse?.find((dialog) => dialog.shows.test(screen));
}

/** A start that stopped on a question no entry in the harness's set names. */
export class StartupDialogUnknown extends Error {
  readonly question: string;
  constructor(message: string, question: string) {
    super(message);
    this.name = 'StartupDialogUnknown';
    this.question = question;
  }
}

/** A numbered option line, selected or not, as Claude Code and Codex draw a choice. */
const OPTION = /^\s*(?:[❯›>]\s*)?\d+\.\s+\S/u;
/** The frame characters around a dialog's text. */
const FRAME = /^[\s│┃|╭╮╰╯─]+|[\s│┃|╭╮╰╯─]+$/gu;

/**
 * The question a dialog on screen asks: the nearest line above its first
 * numbered option that ends with a question mark. Undefined when the screen
 * shows no numbered option under a question, which is how a prompt, a
 * working child and a dialog still drawing look.
 */
export function dialogQuestion(screen: string): string | undefined {
  const lines = screen.split('\n').map(unframed);
  const first = lines.findIndex((line) => OPTION.test(line));
  if (first < 0) return undefined;
  return lines
    .slice(0, first)
    .reverse()
    .find((line) => line.endsWith('?'));
}

/** A screen line without the frame drawn around a dialog. */
function unframed(line: string): string {
  return line.replace(FRAME, '');
}

/**
 * The path a dialog asks about: the argument of the tool call it shows, such
 * as `Read(/srv/other/eslint.config.js)`, or failing that the first line that
 * holds only an absolute path. Undefined when the screen shows neither.
 */
export function dialogPath(screen: string): string | undefined {
  const call = /\b[A-Z][A-Za-z]*\((\/[^)\n]*)\)/.exec(screen)?.[1];
  if (call) return call.trim();
  return screen
    .split('\n')
    .map(unframed)
    .find((line) => /^\/\S+$/.test(line));
}

/**
 * The directory the added-directory question names: the lines between its title
 * and its first sentence, joined, so a path the pane wrapped reads whole. A wrap
 * at a space loses the space, and the directory then matches nothing approved.
 */
export function dialogDirectory(screen: string): string | undefined {
  const lines = screen.split('\n').map(unframed);
  const title = lines.findLastIndex((line) => line.includes('Adding a new directory:'));
  if (title < 0) return undefined;
  let found = '';
  for (const line of lines.slice(title + 1)) {
    if (/^(This |An earlier |A link |Is this |Claude Code)/.test(line)) break;
    found += line;
  }
  return path.isAbsolute(found) ? found : undefined;
}

/** A directory as one resolved path, so a link and what it points at compare equal. */
function resolvedDir(dir: string, cwd: string | undefined): string {
  const full = path.resolve(cwd ?? '/', dir.replace(/^~(?=\/|$)/, os.homedir()));
  try {
    return fs.realpathSync(full);
  } catch {
    return full;
  }
}

/** Whether the operator approved exactly the directory `shown` names. */
export function directoryApproved(shown: string | undefined, approved: ApprovedDirs | undefined): boolean {
  if (!shown || !approved) return false;
  const wanted = resolvedDir(shown, approved.cwd);
  return approved.dirs.some((dir) => resolvedDir(dir, approved.cwd) === wanted);
}

/** The label among `accept` that the dialog lists as an option, or the first one. */
function chosenLabel(screen: ModalView, accept: KnownDialog['accept'], shows: RegExp): string {
  const labels = typeof accept === 'string' ? [accept] : accept;
  const options = optionBlock(screen, shows)?.options ?? [];
  return labels.find((label) => options.some((option) => option.label.startsWith(label))) ?? labels[0] ?? '';
}

/** One option of a dialog's option block. */
export interface DialogOption {
  /** The option's line on the screen. */
  line: number;
  /** Its text, without the marker and the number. */
  label: string;
  /** The digit the dialog numbers it with, when it has a one-digit number. */
  digit?: string;
  /** Whether the selection marker is on it. */
  selected: boolean;
}

/**
 * A dialog's options as the screen draws them: the lines under the dialog's
 * own text that start at one column, each with the marker gutter to its left.
 */
export interface OptionBlock {
  options: DialogOption[];
  /** Every line of the block that carries the marker, as drawn. More than one is ambiguous. */
  marked: string[];
}

/** One screen line, without a box's side borders: where its text starts, and whether a marker precedes it. */
interface Drawn {
  marked: boolean;
  /** The column the text after the marker starts at. */
  column: number;
  text: string;
  /** The line from its marker or its text, for an error. */
  shown: string;
}

const SIDES = /^\s*[│┃]|[│┃]\s*$/gu;

function drawn(line: string): Drawn | undefined {
  const body = line.replace(SIDES, '').trimEnd();
  const shown = body.trimStart();
  if (!shown) return undefined;
  const indent = body.length - shown.length;
  const marker = MARKER.exec(shown)?.[0] ?? '';
  return { marked: marker !== '', column: indent + marker.length, text: shown.slice(marker.length), shown };
}

/**
 * The option block of the dialog whose own line matches `shows`. Whether a
 * dialog is up is detectModal's rule (src/core/modal.ts); this one reads the
 * options of a dialog a known entry names:
 *
 * - The anchor is the dialog's own line: the last line on screen that
 *   matches `shows`. Nothing above it is part of the dialog, so a shell
 *   prompt that starts with ❯, and any earlier output, never count.
 * - The block starts at the first line under the anchor that is numbered or
 *   carries the marker, widened up through the unmarked lines that start at
 *   the same column (an unnumbered list's first options have no marker).
 * - It runs down through the contiguous lines whose text starts at that
 *   column, which are options, and lines indented deeper, which continue the
 *   option above them. A blank line or a line at another column ends it.
 * - A menu offers at least two options. Fewer is a dialog still drawing, so
 *   there is no block.
 * - The selection is the one option whose line carries the marker. A block
 *   with the marker on two lines has no selection a reader can trust.
 *
 * Undefined when the screen shows no such block.
 */
export function optionBlock(screen: ModalView, shows: RegExp): OptionBlock | undefined {
  const { plain, content } = views(screen);
  const lines = plain.split('\n');
  const solid = content.split('\n');
  const anchor = lines.findLastIndex((line) => shows.test(line));
  if (anchor < 0) return undefined;
  let start = -1;
  for (let index = anchor + 1; index < lines.length; index += 1) {
    const line = drawn(lines[index] ?? '');
    if (line && (line.marked || NUMBERED.test(line.text))) {
      start = index;
      break;
    }
  }
  if (start < 0) return undefined;
  const column = drawn(lines[start] ?? '')?.column ?? 0;
  let first = start;
  while (first - 1 > anchor && drawn(lines[first - 1] ?? '')?.column === column) first -= 1;
  const options: DialogOption[] = [];
  const marked: string[] = [];
  for (let index = first; index < lines.length; index += 1) {
    const line = drawn(lines[index] ?? '');
    if (!line) break;
    // A marker counts only when it is solid: a faint one is a suggestion.
    const selected = line.marked && drawn(solid[index] ?? '')?.marked === true;
    if (line.column === column) {
      const number = NUMBERED.exec(line.text);
      options.push({ line: index, label: line.text.slice(number?.[0].length ?? 0).trim(), ...(number?.[1] ? { digit: number[1] } : {}), selected });
    } else if (line.marked || line.column < column) break;
    if (selected) marked.push(line.shown);
  }
  return options.length >= 2 ? { options, marked } : undefined;
}

/** A start that stopped on a dialog Bellwether never answers. */
export class StartupDialogRefused extends Error {
  readonly dialog: StartupDialog;
  constructor(message: string, dialog: StartupDialog) {
    super(message);
    this.name = 'StartupDialogRefused';
    this.dialog = dialog;
  }
}

/**
 * The key that answers the dialog whose own line matches `shows` with
 * `wanted`. When the dialog numbers the option, as in `1. I am using this for
 * local development`, it is that digit, which Claude Code takes as select and
 * confirm in one key wherever the cursor is. Otherwise it is the arrow that
 * moves the selection toward the option, or Enter once it is selected.
 * Undefined when the screen shows neither the option nor a selection, which
 * happens while a dialog is still drawing, and when the block has the marker
 * on two options, where any key would be a guess.
 */
export function answerKey(screen: ModalView, wanted: string, shows: RegExp): string | undefined {
  const block = optionBlock(screen, shows);
  if (!block || block.marked.length > 1) return undefined;
  return block.options.find((option) => option.label.startsWith(wanted))?.digit ?? keyToward(screen, wanted, shows);
}

/**
 * The key that answers a dialog whose own line matches `shows` with the
 * option that keeps what the dialog asks about, and never with one that would
 * lose it (issue #573). It is the digit of the option whose label starts with
 * `keep`, the arrow that walks to it, or Enter once it is selected. A question
 * the screen draws without a readable selection is answered with Escape, which
 * such a question declines with, because a digit or an Enter there would be a
 * guess.
 */
export function keepKey(screen: ModalView, keep: string, shows: RegExp): string {
  return answerKey(screen, keep, shows) ?? 'Escape';
}

/**
 * What a dialog lists above its options, and the count of the rows it had no
 * room to draw. Claude Code's background-work question names the tasks that
 * would stop, one row each, over three options (issue #573).
 *
 * The list is read by the screen's structure and never by its wording: the
 * dialog's own line (optionBlock's anchor), the subtitle under it, then a row
 * per item, then a blank line and the options. A row drawn only faint is not
 * an item, because a dialog dims the summary that counts the rows it left out,
 * and a line that ends with a colon above the first item is its subtitle.
 * Undefined when the screen shows no such block.
 */
export function listedRows(screen: ModalView, shows: RegExp): { rows: string[]; hidden: number } | undefined {
  const block = optionBlock(screen, shows);
  const first = block?.options[0]?.line;
  if (!block || first === undefined) return undefined;
  const { plain, content } = views(screen);
  const lines = plain.split('\n');
  const solid = content.split('\n');
  const anchor = lines.findLastIndex((line) => shows.test(line));
  if (anchor < 0) return undefined;
  const rows: string[] = [];
  let hidden = 0;
  let subtitle = true;
  for (let index = anchor + 1; index < first; index += 1) {
    const line = (lines[index] ?? '').trim();
    if (!line) continue;
    if (!(solid[index] ?? '').trim()) {
      const more = /^(\d+)\s+items?$/u.exec(line);
      if (more) hidden += Number(more[1]);
      continue;
    }
    if (subtitle && line.endsWith(':')) {
      subtitle = false;
      continue;
    }
    subtitle = false;
    rows.push(line);
  }
  return { rows, hidden };
}

/** Both views of a screen; a bare string is both. */
function views(screen: ModalView): { plain: string; content: string } {
  return typeof screen === 'string' ? { plain: screen, content: screen } : screen;
}

/** Whether a key from answerKey confirms the option, rather than moving toward it. */
export function confirms(key: string): boolean {
  return key === 'Enter' || /^\d$/.test(key);
}

/**
 * The arrow that moves the selection in the dialog's option block toward
 * `wanted`, or Enter once it is selected. Undefined when the block lacks the
 * option or a single selection.
 */
export function keyToward(screen: ModalView, wanted: string, shows: RegExp): 'Enter' | 'Up' | 'Down' | undefined {
  const block = optionBlock(screen, shows);
  if (!block || block.marked.length !== 1) return undefined;
  // An option, not any line that mentions the label: a dialog's own text can hold a word such as "No".
  // The option may be drawn faint, as a dialog dims the options it has not
  // selected, but `selected` needs a solid marker (optionBlock): a faint marker
  // is a suggestion, and Enter on it would answer a question nobody chose.
  const target = block.options.find((option) => option.label.startsWith(wanted));
  const selected = block.options.find((option) => option.selected);
  if (!target || !selected) return undefined;
  if (target === selected) return 'Enter';
  return target.line < selected.line ? 'Up' : 'Down';
}

/** The option the selection marker is on, for an error message. */
function selectedOption(screen: ModalView, shows: RegExp): string | undefined {
  const block = optionBlock(screen, shows);
  return block?.marked.length === 1 ? block.options.find((option) => option.selected)?.label || undefined : undefined;
}

/** A start that stopped on a dialog whose option block has the marker on more than one option. */
export class StartupDialogAmbiguous extends Error {
  readonly dialog: StartupDialog;
  constructor(message: string, dialog: StartupDialog) {
    super(message);
    this.name = 'StartupDialogAmbiguous';
    this.dialog = dialog;
  }
}

export class StartupDialogTimeout extends Error {
  readonly dialog: StartupDialog | undefined;
  constructor(message: string, dialog: StartupDialog | undefined) {
    super(message);
    this.name = 'StartupDialogTimeout';
    this.dialog = dialog;
  }
}

export interface StartupWatch {
  /**
   * Answer the dialogs, and resolve once the child is past them: no dialog on
   * screen, and either the channel confirmation answered or herdr reporting
   * the child idle, working or done. Rejects with StartupDialogTimeout when the
   * child is not past them in time, naming the screen it was on.
   */
  answer(): Promise<StartupDialog[]>;
  /**
   * The answers that decided something the parent must hear about, in the
   * order given: each names the question, the option chosen and the keys sent.
   */
  readonly decisions: DialogDecision[];
  close(): void;
}

export interface StartupWatchOptions {
  /** How long to wait for the dialogs, and to get past them. */
  timeoutMs?: number;
  /** How long a screen takes to redraw after a key. */
  redrawMs?: number;
  /** The harness's dialogs. Claude Code's by default. */
  dialogs?: StartupDialogSet;
  /** Who answers, for the decision record. */
  by?: DialogDecision['by'];
  /**
   * Called as each decision's Enter goes out, before the child moves on, so
   * the record holds the decision before any event the answer causes.
   */
  onDecision?: (decision: DialogDecision) => void;
  /** The directories the operator approved on a card for this start. */
  approved?: ApprovedDirs | undefined;
  /** Whether the launch line adds directories, whose questions may follow the set's last dialog. */
  addsDirs?: boolean;
}

/** How many reads in a row must show the same unknown question, or the same ambiguous block, before the start fails on it. */
const UNKNOWN_READS = 3;

/** Open the status watch for a child whose harness shows startup dialogs. Call before agent.start. */
export async function watchStartup(client: HerdrClient, paneId: string, signal?: AbortSignal, options: StartupWatchOptions = {}): Promise<StartupWatch> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const redrawMs = options.redrawMs ?? 300;
  const set = options.dialogs ?? CLAUDE_STARTUP;
  const by = options.by ?? 'spawn';
  const decisions: DialogDecision[] = [];
  const controller = new AbortController();
  signal?.addEventListener('abort', () => controller.abort(), { once: true });
  let status = 'unknown';
  let wake: (() => void) | undefined;
  const subscription: Subscription = await client.subscribe(
    [{ type: 'pane.agent_status_changed', pane_id: paneId }],
    (event) => {
      const value = event.data['agent_status'];
      if (event.data['pane_id'] !== paneId || typeof value !== 'string') return;
      status = value;
      wake?.();
    },
    controller.signal,
  );

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  /** Wait for the next status event, or `ms`, whichever comes first. */
  const nextStatus = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      }
      wake = done;
    });

  return {
    decisions,
    async answer() {
      const deadline = Date.now() + timeoutMs;
      const answered: StartupDialog[] = [];
      let screen = '';
      let read: Screen = BLANK_SCREEN;
      let dialog: StartupDialog | undefined;
      let unknown: { question: string; reads: number } | undefined;
      /** The marked lines of an ambiguous block, and how many reads in a row have shown them. */
      let ambiguous: { marked: string; reads: number } | undefined;
      /** The decision whose keys are going out, until its Enter. */
      let pending: DialogDecision | undefined;
      /** The screen a directory answer went out on, which gets no second key while it is still drawn. */
      let answeredOn: string | undefined;
      let clean = 0;
      while (Date.now() < deadline && !controller.signal.aborted) {
        // TODO(api): the screen is the only evidence of which startup question is
        // up, because herdr's blocked status does not name the dialog and Claude Code
        // has no API for either question. A documented flag or setting that
        // pre-answers the folder-trust and development-channel questions would retire
        // this read, as would `channelsEnabled` with `allowedChannelPlugins` in managed
        // settings for the channel question (docs/probes.md, section 7).
        // Whether a question is up is decided on every line, faint or not, and
        // only then which option answers it: answerKey presses Enter only on a
        // solid selection marker, so a faint line never counts as an answer.
        read = await client.paneRead({ paneId, source: 'visible', lines: 40 }).catch(() => read);
        screen = read.plain;
        // A dialog that grants a permission is never answered, and herdr can
        // read the pane as idle while it waits, so it is checked first.
        const refused = detectRefused(screen, set);
        if (refused) throw new StartupDialogRefused(`${set.harness} in pane ${paneId} stopped on ${refused.name}, which Bellwether never answers: ${refused.why}`, refused.id);
        dialog = detectDialog(screen, set);
        if (dialog && screen === answeredOn) {
          await sleep(redrawMs);
          continue;
        }
        if (dialog) {
          clean = 0;
          unknown = undefined;
          const known = set.dialogs.find((entry) => entry.id === dialog);
          // A block with the marker on two options is never answered on a
          // guess. A redraw caught halfway can show two for one read, so the
          // start fails once the same block holds for a few reads, and no key
          // goes out meanwhile.
          const marked = known ? (optionBlock(read, known.shows)?.marked ?? []) : [];
          if (known && marked.length > 1) {
            const seen = marked.join('\n');
            ambiguous = { marked: seen, reads: ambiguous?.marked === seen ? ambiguous.reads + 1 : 1 };
            if (ambiguous.reads >= UNKNOWN_READS) throw ambiguousError(set, paneId, known, marked, screen);
            await sleep(redrawMs);
            continue;
          }
          ambiguous = undefined;
          const directory = known?.names === 'directory' ? dialogDirectory(screen) : undefined;
          const approved = known?.approve !== undefined && directoryApproved(directory, options.approved);
          const wanted = approved ? (known?.approve ?? '') : known ? chosenLabel(screen, known.accept, known.shows) : '';
          const key = known ? answerKey(read, wanted, known.shows) : undefined;
          if (key) {
            // herdr can answer agent.start before it takes keys for the agent. Only that
            // refusal is tried again, and the next pass reads the screen first, so a
            // key never goes out for a screen that is gone.
            try {
              // TODO(api): keys typed into the pane answer a question no API reaches. A
              // documented way to pre-answer Claude Code's development-channel and
              // folder-trust questions, or a managed-settings allowlist (`channelsEnabled`,
              // `allowedChannelPlugins`) that removes the channel question, would retire them.
              // The read and dangerous-rm questions reach a PermissionRequest hook, but its
              // input names only the tool, not why Claude Code asks, so a hook cannot tell
              // them from a question the operator owns: a reason field there would retire
              // these keys too.
              await client.sendKeys(paneId, [key]);
            } catch (error) {
              if (!(error instanceof HerdrApiError) || !NOT_YET_AN_AGENT.test(error.message)) throw error;
              await sleep(redrawMs);
              continue;
            }
            if (known?.decides) {
              // Every key goes on the record, so the parent learns exactly what was typed.
              const asked = known.names === 'path' ? dialogPath(screen) : directory;
              const decided = approved ? `added the directory, which the operator approved on your-attention card ${options.approved?.card} for this restart` : known.decides;
              pending ??= { dialog: known.id, name: known.name, question: dialogQuestion(screen) ?? known.name, answer: wanted, decided, keys: [], at: '', by, outcome: approved ? 'accepted' : (known.outcome ?? 'accepted'), ...(asked ? { path: asked } : {}) };
              pending.keys.push(key);
            }
            if (confirms(key)) {
              if (!answered.includes(dialog)) answered.push(dialog);
              if (known?.names === 'directory') answeredOn = screen;
              // The answer is complete. The same question asked again is a decision of its own.
              if (pending) {
                const decision = { ...pending, at: new Date().toISOString() };
                decisions.push(decision);
                options.onDecision?.(decision);
              }
              pending = undefined;
            }
          }
          await sleep(redrawMs);
          continue;
        }
        // The set's last dialog, Claude Code's channel confirmation, comes
        // last, so once it is answered and gone the child is at its prompt. A
        // child that never shows it is ready when herdr's status says so.
        if ((set.last !== undefined && answered.includes(set.last)) || READY.has(status)) {
          // A launch that adds directories may still draw their question, so the screen must stay clear for a few reads.
          clean += 1;
          if (!options.addsDirs || clean >= UNKNOWN_READS) return answered;
          await sleep(redrawMs);
          continue;
        }
        // A question no entry names fails the start by name rather than wait
        // for a person: once it holds still for a few reads, it is a dialog
        // and not one being drawn.
        const question = status === 'blocked' ? dialogQuestion(screen) : undefined;
        unknown = question ? { question, reads: unknown?.question === question ? unknown.reads + 1 : 1 } : undefined;
        if (unknown && unknown.reads >= UNKNOWN_READS) throw unknownError(set, paneId, unknown.question, screen);
        // A blocked pane with no dialog on screen is still drawing it.
        await nextStatus(status === 'blocked' ? redrawMs : Math.max(0, deadline - Date.now()));
      }
      if (controller.signal.aborted) throw new Error(`the spawn was cancelled while ${set.harness} in pane ${paneId} was starting`);
      throw timeoutError(set, paneId, timeoutMs, dialog, status, screen, read);
    },
    close() {
      subscription.close();
      controller.abort();
    },
  };
}

function unknownError(set: StartupDialogSet, paneId: string, question: string, screen: string): StartupDialogUnknown {
  const tail = screen.trim().split('\n').slice(-12).join('\n');
  const known = set.dialogs.map((dialog) => dialog.name).join(', ');
  return new StartupDialogUnknown(`${set.harness} in pane ${paneId} stopped on a question Bellwether does not know: "${question}". Bellwether answers only ${known}, so it ended the start rather than leave the question for a person. The screen:\n${tail}`, question);
}

function ambiguousError(set: StartupDialogSet, paneId: string, dialog: KnownDialog, marked: readonly string[], screen: string): StartupDialogAmbiguous {
  const tail = screen.trim().split('\n').slice(-12).join('\n');
  const lines = marked.map((line) => `"${line}"`).join(' and ');
  return new StartupDialogAmbiguous(`${set.harness} in pane ${paneId} showed ${dialog.name} with the selection marker on ${marked.length} of its options, ${lines}, so Bellwether pressed nothing rather than guess which one is chosen. The screen:\n${tail}`, dialog.id);
}

function timeoutError(set: StartupDialogSet, paneId: string, timeoutMs: number, dialog: StartupDialog | undefined, status: string, screen: string, view: ModalView = screen): StartupDialogTimeout {
  const seconds = Math.round(timeoutMs / 1000);
  const tail = screen.trim().split('\n').slice(-12).join('\n');
  const known = set.dialogs.find((entry) => entry.id === dialog);
  if (dialog) {
    const selected = known ? selectedOption(view, known.shows) : undefined;
    const where = selected ? `with "${selected}" selected` : 'with no option selected';
    return new StartupDialogTimeout(`${set.harness} in pane ${paneId} was still on ${dialogName(dialog, set)}, ${where}, when the spawn timed out after ${seconds} s. The screen:\n${tail}`, dialog);
  }
  return new StartupDialogTimeout(`${set.harness} in pane ${paneId} never reached its prompt before the spawn timed out after ${seconds} s: herdr reported it ${status}, on a screen Bellwether does not answer. The screen:\n${tail}`, undefined);
}
