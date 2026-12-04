// Capturing a process's own standard error, for the proof that an adapter
// prints nothing there. A pi extension runs inside the pi process, where
// standard error is the terminal the session's interface is drawn on, so the
// only way to watch what it writes is to swap the stream out (issue #634).
import process from 'node:process';

export interface CapturedStderr {
  /** Each chunk written to standard error since the capture began, in order. */
  written: string[];
  /** All of it joined, for a match that spans chunks. */
  text(): string;
}

/** Swap standard error for a collector until the case ends, and answer what it collected. */
export function captureStderr(t: { after: (fn: () => void) => void }): CapturedStderr {
  const written: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = original;
  });
  return { written, text: () => written.join('') };
}
