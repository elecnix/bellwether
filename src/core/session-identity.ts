// One harness session can be spelled two ways. An adapter says hello with the
// id its harness gives it, and herdr can report a pi session as the path of its
// transcript file, whose name carries that id after the timestamp pi writes in
// front of it. Every reader that compares or keys sessions reads the id.

/**
 * The identity a spelling carries: an id is its own, and a transcript path's is
 * the file's id, taken from after the timestamp pi writes in front of it.
 */
export function sessionIdentity(spelling: string): string {
  if (!spelling.includes('/')) return spelling;
  const file = spelling.slice(spelling.lastIndexOf('/') + 1).replace(/\.jsonl?$/, '');
  const underscore = file.lastIndexOf('_');
  return underscore >= 0 ? file.slice(underscore + 1) : file;
}
