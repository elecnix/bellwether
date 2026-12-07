// The receipt scan. Claude Code writes one JSONL line per event to
// ~/.claude/projects/<slug>/<session>.jsonl. A channel notification lands
// there as an attachment whose origin is the channel once the model receives
// it. An entry counts as read when its receipt id appears in such a line from
// this server. The same id in a tool result, which is what a parent that reads
// its outbox file from a shell produces, or in a line that only queues the
// notice, is not a delivery.
import fs from 'node:fs';
import path from 'node:path';
import { claudeConfigDir, claudeProjectDir } from '../../core/transcript.ts';

export { claudeConfigDir };

export function findTranscript(session: string, cwd?: string, configDir?: string): string | undefined {
  const root = path.join(configDir ?? claudeConfigDir(), 'projects');
  if (cwd) {
    const direct = path.join(root, claudeProjectDir(cwd), `${session}.jsonl`);
    if (fs.existsSync(direct)) return direct;
  }
  try {
    for (const dir of fs.readdirSync(root)) {
      const file = path.join(root, dir, `${session}.jsonl`);
      if (fs.existsSync(file)) return file;
    }
  } catch {
    // A missing projects directory is not an error: the scan simply waits.
  }
  return undefined;
}

/** Bytes read per pass, so a transcript is never held in memory whole. */
const CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * The longest line the scan holds. A JSONL record over this size is not a
 * channel delivery, and a file with no line break in it is one line that no
 * scan can hold: the scan reads past it and goes on with the lines after it.
 */
const MAX_LINE_BYTES = 8 * 1024 * 1024;

/** The receipts found in a byte range, and how far into the last whole line the read went. */
interface RangeScan {
  found: Set<string>;
  /** The offset of the end of the last complete line, which an incremental scan resumes from. */
  consumed: number;
}

/**
 * Read a byte range in pieces and report the receipts its complete lines
 * carry. A session's transcript can outgrow the longest string a process can
 * hold, which is 512 MiB, and joining the whole file into one string then ends
 * the server that reads it (a 1.9 GB session did, on 2026-12-07). So the scan
 * holds one piece and the unfinished line between pieces, and never the file.
 */
function scanRange(file: string, from: number, to: number, wanted: readonly string[]): RangeScan {
  const found = new Set<string>();
  let consumed = from;
  if (to <= from || !wanted.length) return { found, consumed };
  const fd = fs.openSync(file, 'r');
  const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, to - from));
  // The bytes after the last newline read: the line that is still being written, or one too long to hold.
  let carry = Buffer.alloc(0);
  try {
    let at = from;
    while (at < to) {
      const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, to - at), at);
      if (read <= 0) break;
      at += read;
      const piece = carry.length ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
      const end = piece.lastIndexOf(0x0a);
      const rest = end >= 0 ? piece.subarray(end + 1) : piece;
      if (end >= 0) {
        for (const receipt of deliveredReceipts(piece.subarray(0, end + 1).toString('utf8'), wanted)) found.add(receipt);
        consumed = at - rest.length;
      }
      // A copy, because the next read overwrites the piece this one points into.
      carry = rest.length > MAX_LINE_BYTES ? Buffer.alloc(0) : Buffer.from(rest);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { found, consumed };
}

/** Whether a channel server name is this server, under its own name or as a plugin's copy. */
function isBellwether(server: unknown): boolean {
  return typeof server === 'string' && (server === 'bellwether' || server.endsWith(':bellwether'));
}

/**
 * The text of one transcript line when it records a Bellwether channel
 * message reaching the model, or undefined for any other line.
 */
export function deliveredText(line: string): string | undefined {
  if (!line.includes('channel')) return undefined;
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (record['type'] === 'queue-operation') return undefined;
  const attachment = record['attachment'] as Record<string, unknown> | undefined;
  const message = record['message'] as Record<string, unknown> | undefined;
  const origin = (attachment?.['origin'] ?? record['origin'] ?? message?.['origin']) as Record<string, unknown> | undefined;
  if (origin?.['kind'] !== 'channel' || !isBellwether(origin['server'])) return undefined;
  return line;
}

/** The receipts that appear in delivery lines of a stretch of complete transcript lines. */
function deliveredReceipts(content: string, wanted: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const line of content.split('\n')) {
    const text = deliveredText(line);
    if (!text) continue;
    for (const receipt of wanted) if (text.includes(receipt)) found.add(receipt);
  }
  return found;
}

/**
 * Incremental reader over one transcript. The offset starts at the file size
 * when the server connects, so only later bytes count: a receipt id from an
 * earlier run of the same session must not mark a new entry read.
 */
export class ReceiptScan {
  private readonly session: string;
  private readonly cwd: string | undefined;
  private readonly configDir: string | undefined;
  private transcript: string | undefined;
  private offset = 0;

  constructor(session: string, cwd?: string, configDir?: string) {
    this.session = session;
    this.cwd = cwd;
    this.configDir = configDir;
  }

  /** Anchor at the current end of the transcript, wherever it is. */
  start(): void {
    this.transcript = findTranscript(this.session, this.cwd, this.configDir);
    if (!this.transcript) return;
    try {
      this.offset = fs.statSync(this.transcript).size;
    } catch {
      this.offset = 0;
    }
  }

  /**
   * Receipts a channel delivery already brought into the file. Run once at
   * startup, so an event the previous server delivered is not pushed again.
   */
  search(receipts: Iterable<string>): Set<string> {
    const found = new Set<string>();
    const wanted = [...receipts];
    if (!wanted.length) return found;
    const file = this.transcript ?? findTranscript(this.session, this.cwd, this.configDir);
    if (!file) return found;
    let size: number;
    try {
      size = fs.statSync(file).size;
    } catch {
      return found;
    }
    if (size === 0) return found;
    return scanRange(file, 0, size, wanted).found;
  }

  /** The receipt ids that a channel delivery brought into the transcript since the last scan. */
  scan(receipts: Iterable<string>): Set<string> {
    const seen = new Set<string>();
    const wanted = [...receipts];
    if (!wanted.length) return seen;
    this.transcript ??= findTranscript(this.session, this.cwd, this.configDir);
    if (!this.transcript) return seen;
    let size: number;
    try {
      size = fs.statSync(this.transcript).size;
    } catch {
      return seen;
    }
    if (size <= this.offset) return seen;
    const range = scanRange(this.transcript, this.offset, size, wanted);
    // The scan resumes after the last whole line: a line Claude Code is still writing waits for the next look.
    if (range.consumed > this.offset) this.offset = range.consumed;
    return range.found;
  }
}
