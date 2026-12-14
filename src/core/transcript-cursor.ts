// Read what a transcript gained since the last look, from a byte cursor, never
// the whole file (issue #693). A harness appends one JSON line per entry, so
// the lines past the cursor are the turn's news, and a reader that keeps its
// place reads each byte once however long the session runs.
//
// The first look at a file starts at its tail, so a daemon that starts again
// rebuilds what the newest entries say without reading a long session from its
// first line. A file that shrank, or that another file replaced, starts again
// from its tail the same way. Only whole lines come back: a line the harness
// is still writing waits for the next look.
import fs from 'node:fs';

/** Where a reader stands in one file. */
export interface TranscriptCursor {
  readonly file: string;
  /** The byte after the last whole line read. */
  readonly offset: number;
  /** The file's inode at the last look, so a file put in its place starts over. */
  readonly ino: number;
}

/** How much of a file's tail a first look reads. */
export const TAIL_BYTES = 256 * 1024;

/** The most one look reads. A file that grew more since the last look is read from its tail instead. */
export const MAX_READ_BYTES = 4 * 1024 * 1024;

export interface Appended {
  cursor: TranscriptCursor;
  /** The whole lines added since the cursor, oldest first. */
  lines: string[];
  /** The file's size now. */
  size: number;
  /** Bytes the file grew by since the cursor, or 0 on a first look. */
  grew: number;
  /** Bytes this look read from the file, a partial last line included. */
  read: number;
}

/**
 * The whole lines a file gained since `cursor`, and the cursor after them.
 * Undefined when the file cannot be read.
 */
export function readAppended(file: string, cursor: TranscriptCursor | undefined, limits: { tail?: number; max?: number } = {}): Appended | undefined {
  const tail = limits.tail ?? TAIL_BYTES;
  const max = limits.max ?? MAX_READ_BYTES;
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    const same = cursor !== undefined && cursor.file === file && cursor.ino === stat.ino && cursor.offset <= size;
    const fromTail = !same || size - (cursor?.offset ?? 0) > max;
    const start = fromTail ? Math.max(0, size - tail) : (cursor as TranscriptCursor).offset;
    const grew = same ? size - (cursor as TranscriptCursor).offset : 0;
    if (size <= start) return { cursor: { file, offset: start, ino: stat.ino }, lines: [], size, grew, read: 0 };
    const buffer = Buffer.alloc(size - start);
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    let chunk = buffer.subarray(0, read);
    let skipped = 0;
    // A look that starts inside the file starts inside a line, which is not whole.
    if (fromTail && start > 0) {
      const first = chunk.indexOf(0x0a);
      if (first < 0) return { cursor: { file, offset: start, ino: stat.ino }, lines: [], size, grew, read };
      skipped = first + 1;
      chunk = chunk.subarray(skipped);
    }
    const last = chunk.lastIndexOf(0x0a);
    if (last < 0) return { cursor: { file, offset: start + skipped, ino: stat.ino }, lines: [], size, grew, read };
    const lines = chunk.subarray(0, last).toString('utf8').split('\n').filter((line) => line.trim().length > 0);
    return { cursor: { file, offset: start + skipped + last + 1, ino: stat.ino }, lines, size, grew, read };
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}
