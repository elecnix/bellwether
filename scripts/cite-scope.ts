// What Cite reviews in this repository, from the `paths_ignore` of `.github/cite.yml`.
//
// Cite skips a path whose glob matches it, and reads the config from the pull request's base ref. The glob dialect is
// the one `docs/instructions.md#glob-dialect` in elecnix/cite specifies: `**` as a whole segment crosses directories and
// matches zero or more of them, `*`, `?` and `[...]` stay inside one segment as in Go's `path.Match`, braces are
// literal, a path is matched whole after its cosmetic normalisation, and an empty pattern matches nothing.
//
// Usage: node scripts/cite-scope.ts [--config FILE] [PATH...]
//
// Each PATH prints `review` or `skip <pattern>`. The exit status answers whether Cite has anything to review: 0 when at
// least one path is reviewed, or when no path was given; 1 when every path is skipped; 2 when the config cannot be read
// or parsed. A mixed change stays 0, so a caller
// never mistakes one skipped file for an empty scope.
import fs from 'node:fs';
import path from 'node:path';

/** The directory of `.github/cite.yml` these settings come from, and the patterns Cite adds to its built-in skip list. */
export interface CiteScope {
  file: string;
  ignore: string[];
}

/** Read `paths_ignore` from a Cite config. The parser covers what a repository file holds: an inline list of quoted
 * strings, or a block list under the key, with comments outside a string. A missing key means no added pattern. */
export function readCiteConfig(file: string): CiteScope {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = /^paths_ignore:(.*)$/.exec(line);
    if (!m) continue;
    const rest = stripComment(m[1]!).trim();
    if (rest) return { file, ignore: parseInline(rest, file) };
    const ignore: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const line2 = lines[j]!;
      // A blank line or a comment between items belongs to the list; the next key ends it.
      if (!line2.trim() || line2.trim().startsWith('#')) continue;
      const item = /^\s*-\s*(.*)$/.exec(line2);
      if (!item) break;
      const value = stripComment(item[1]!).trim();
      if (!value) continue;
      ignore.push(unquote(value, file));
    }
    return { file, ignore };
  }
  return { file, ignore: [] };
}

function stripComment(text: string): string {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\' && quote === '"') i += 1;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#') return text.slice(0, i);
  }
  return text;
}

function unquote(value: string, file: string): string {
  const quote = value[0];
  if (quote !== '"' && quote !== "'") return value;
  if (value.length < 2 || value[value.length - 1] !== quote) throw new Error(`${file}: a quoted string does not close: ${value}`);
  const inner = value.slice(1, -1);
  return quote === "'" ? inner.replaceAll("''", "'") : inner.replaceAll('\\"', '"').replaceAll('\\\\', '\\');
}

function parseInline(rest: string, file: string): string[] {
  if (!rest.startsWith('[') || !rest.endsWith(']')) throw new Error(`${file}: paths_ignore holds a list, as [ "a/**" ] or one path per line`);
  const inner = rest.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(',').map((part) => unquote(part.trim(), file));
}

/** A repository-relative path as Cite compares it: no leading `./` or `/`, no repeated slash, no `.` or `..` segments,
 * and no trailing slash. */
export function normalise(file: string): string {
  // A repository path and a glob both separate on `/`, and a backslash is a glob escape rather than a separator, so this
  // never rewrites one.
  const parts: string[] = [];
  for (const part of file.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return parts.join('/');
}

/** Go's `path.Match` for one segment, as a regular expression body. `*` and `?` stay inside the segment, a character
 * class keeps Go's spelling, and braces and every other character are literal. */
function segment(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i]!;
    if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '[') {
      const end = closeClass(pattern, i + 1);
      if (end === -1) { out += '\\['; continue; }
      const inner = pattern.slice(i + 1, end).replaceAll('\\', '\\\\');
      out += `[${inner}]`;
      i = end;
    } else if (c === '\\' && i + 1 < pattern.length) { out += escape(pattern[i + 1]!); i += 1; }
    else out += escape(c);
  }
  return out;
}

function closeClass(pattern: string, from: number): number {
  for (let i = from; i < pattern.length; i += 1) {
    if (pattern[i] === '\\') { i += 1; continue; }
    if (pattern[i] === ']' && i > from) return i;
  }
  return -1;
}

const escape = (c: string): string => (/[.*+?^${}()|[\]\\]/.test(c) ? `\\${c}` : c);

/** Whether a whole repository-relative path matches one Cite glob. An empty or root-only pattern matches nothing. */
export function matches(file: string, glob: string): boolean {
  const pattern = normalise(glob);
  if (!pattern) return false;
  const target = normalise(file);
  if (!target) return false;
  const segments = pattern.split('/');
  let body = '^';
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === '**') {
      const last = i === segments.length - 1;
      body += last ? '.*' : '(?:[^/]+/)*';
    } else {
      body += segment(seg);
      if (i < segments.length - 1) body += '/';
    }
  }
  return new RegExp(`${body}$`).test(target);
}

/** The pattern that makes Cite skip `file`, or undefined when Cite reviews it. `paths_ignore` adds to Cite's own skip
 * list, which this check does not restate: it answers what the repository file adds. */
export function skipPattern(file: string, ignore: string[]): string | undefined {
  return ignore.find((glob) => {
    try {
      return matches(file, glob);
    } catch (e) {
      throw new Error(`the pattern ${glob} does not compile: ${(e as Error).message}`);
    }
  });
}

/** The paths Cite reviews out of `files`. */
export function reviewable(files: string[], ignore: string[]): string[] {
  return files.filter((file) => skipPattern(file, ignore) === undefined);
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isMain) {
  const argv = process.argv.slice(2);
  const root = path.resolve(import.meta.dirname, '..');
  let config = path.join(root, '.github', 'cite.yml');
  const paths: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config') { config = path.resolve(argv[++i] ?? ''); continue; }
    paths.push(argv[i]!);
  }
  // A config this script cannot read or parse is its own failure, never "nothing to review": a caller that read 1 here
  // would skip Cite for a change a person believes it read.
  let scope: CiteScope;
  try {
    scope = readCiteConfig(config);
  } catch (e) {
    console.error(`cite-scope: ${(e as Error).message}`);
    process.exit(2);
  }
  // A pattern that reads but does not compile fails the same way, and the whole run answers 2 so no caller mistakes a
  // broken config for an empty scope.
  let reviewed = 0;
  try {
    for (const file of paths) {
      const glob = skipPattern(file, scope.ignore);
      if (glob === undefined) { console.log(`review ${file}`); reviewed += 1; }
      else console.log(`skip ${file} (${glob})`);
    }
  } catch (e) {
    console.error(`cite-scope: ${(e as Error).message}`);
    process.exit(2);
  }
  process.exit(paths.length && !reviewed ? 1 : 0);
}
