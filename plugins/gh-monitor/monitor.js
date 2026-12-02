// @ts-check
// The gh-monitor plugin's pure parts: the arguments gh monitor runs with, the
// event each NDJSON line becomes, and the spool of lines the daemon has not
// acknowledged yet.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { meta } from '../_lib/plugin1.js';

/** A refusal of the watch's parameters, which no restart would fix. */
export class ParamsRefused extends Error {}

const REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const EVENTS = /^[a-z-]+(,[a-z-]+)*$/;

/**
 * The arguments after `gh`. Every value goes after its own flag or as the
 * selector, and a value that starts with a dash is refused, so no parameter
 * becomes a flag.
 * @param {{ target?: string, repo?: string, issue?: number, runId?: number, events?: string, interval?: number }} params
 * @param {{ instance: string, fromBeginning: boolean }} opts
 * @returns {string[]}
 */
export function ghArgs(params, opts) {
  const named = ['target', 'issue', 'runId'].filter((key) => params[/** @type {'target'} */ (key)] !== undefined);
  if (named.length === 0) throw new ParamsRefused('The parameters name one of target, issue or runId.');
  if (named.length > 1) throw new ParamsRefused(`The parameters name only one of target, issue or runId, and these name ${named.join(' and ')}.`);
  if (params.repo !== undefined && !REPO.test(params.repo)) throw new ParamsRefused(`repo is owner/name, and ${JSON.stringify(params.repo)} is not.`);
  const args = ['monitor'];
  if (params.target !== undefined) {
    if (params.target.startsWith('-') || /\s/.test(params.target)) throw new ParamsRefused(`target ${JSON.stringify(params.target)} starts with a dash or holds a space, so gh would read it as a flag.`);
    args.push(params.target);
    if (params.repo) args.push('--repo', params.repo);
  } else {
    const flag = params.issue !== undefined ? 'issue' : 'runId';
    if (!params.repo) throw new ParamsRefused(`${flag} needs repo, the owner/name it belongs to.`);
    args.push('--repo', params.repo, flag === 'issue' ? '--issue' : '--run-id', String(flag === 'issue' ? params.issue : params.runId));
  }
  if (params.events !== undefined) {
    if (!EVENTS.test(params.events)) throw new ParamsRefused('events is a comma-separated list of gh monitor event kinds, such as merged,closed.');
    args.push('--events', params.events);
  }
  if (params.interval !== undefined) args.push('--interval', String(params.interval));
  args.push('--instance', opts.instance);
  if (opts.fromBeginning) args.push('--from-beginning');
  return args;
}

/**
 * What one line of gh monitor's output becomes: an event, a status for a
 * `degraded` line, or nothing for the first poll's banner. The id is a hash of
 * the whole line, timestamp included, so the same line sent again from the
 * spool has the same id, and the daemon drops it as one it already holds.
 * @param {string} line
 * A status keeps the same kind of id, so two status lines never share one.
 * @returns {{ id: string, kind: string, text: string, at?: string, meta?: Record<string, string> } | { id: string, status: 'ok' | 'degraded', reason: string } | undefined}
 */
export function eventFromLine(line) {
  const id = `gh-${crypto.createHash('sha256').update(line).digest('hex').slice(0, 32)}`;
  /** @type {any} */
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return { id, kind: 'line', text: line };
  if (parsed.type === 'first-poll') return undefined;
  const message = typeof parsed.message === 'string' ? parsed.message : '';
  if (parsed.type === 'degraded') {
    const recovered = typeof parsed.notice === 'string' && parsed.notice.includes('✅');
    return { id, status: recovered ? 'ok' : 'degraded', reason: message || 'gh monitor reports a degraded read' };
  }
  const kind = parsed.type.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 64) || 'line';
  const text = [message, typeof parsed.detail === 'string' ? parsed.detail : ''].filter(Boolean).join('\n') || line;
  const fields = meta({ target: parsed.pr_label, url: parsed.pr_url, head_sha: parsed.head_sha, run_id: parsed.run_id, conclusion: parsed.conclusion });
  const at = typeof parsed.timestamp === 'string' && !Number.isNaN(Date.parse(parsed.timestamp)) ? parsed.timestamp : undefined;
  return { id, kind, text, ...(at ? { at } : {}), ...(Object.keys(fields).length ? { meta: fields } : {}) };
}

/**
 * The lines read from gh monitor that the daemon has not acknowledged, kept in
 * the watch's state directory. gh monitor moves its cursor once it has written
 * a batch, so a line that leaves gh must reach this file before anything else
 * happens to it: a plugin that starts again sends these first.
 */
export class Spool {
  /** @param {string} dir */
  constructor(dir) {
    this.file = path.join(dir, 'unacked.ndjson');
    /** @type {Map<string, string>} */
    this.lines = new Map();
    let text = '';
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      text = '';
    }
    for (const raw of text.split('\n')) {
      if (!raw) continue;
      try {
        const entry = JSON.parse(raw);
        if (typeof entry.id === 'string' && typeof entry.line === 'string') this.lines.set(entry.id, entry.line);
      } catch {
        // A torn last line from a crash mid-write: the line never left the spool's writer, so gh sends it again.
      }
    }
  }

  /** @returns {{ id: string, line: string }[]} */
  pending() {
    return [...this.lines].map(([id, line]) => ({ id, line }));
  }

  /**
   * Append a line and flush it to disk before it goes anywhere. False when the
   * spool already holds it, as after a restart that gh sends the same line in.
   * @param {string} id @param {string} line @returns {boolean}
   */
  add(id, line) {
    if (this.lines.has(id)) return false;
    this.lines.set(id, line);
    const fd = fs.openSync(this.file, 'a', 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify({ id, line })}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  }

  /** The daemon has the event on disk. @param {string} id */
  acked(id) {
    if (!this.lines.delete(id)) return;
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, this.pending().map((entry) => `${JSON.stringify(entry)}\n`).join(''), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }
}
