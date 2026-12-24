// Shortening free text that goes into a file or a JSON message (issue #935), and
// reading a time from one (issue #971). The adapters load it, so it loads nothing.

/**
 * The first `max` characters of a text, as JavaScript counts them, or one
 * fewer when the cut would fall inside an emoji or another character that
 * JavaScript counts as two. Half of one is written to JSON as an escape that a
 * strict reader, such as jq, refuses together with the whole file.
 */
export function cutText(text: string, max: number): string {
  const splits = max > 0 && max < text.length && /^[\ud800-\udbff][\udc00-\udfff]$/.test(text.slice(max - 1, max + 1));
  return text.slice(0, splits ? max - 1 : max);
}

/** The last `max` characters of a text, or one fewer when the cut would fall inside a character that JavaScript counts as two. */
export function cutStart(text: string, max: number): string {
  const tail = text.slice(-max);
  return tail.length < text.length && /^[\udc00-\udfff]/.test(tail) ? tail.slice(1) : tail;
}

/** A time as ISO 8601 in UTC, so two compare as text, or nothing for a value that is no time. */
export function isoTime(value: unknown): string | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}
