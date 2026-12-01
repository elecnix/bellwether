// What the Claude Code server learns about the Claude Code process that
// started it, which the MCP handshake does not say (issue #184).
//
// The session. Claude Code starts its MCP servers before an interactive
// `--resume` picks a session, and a `/resume` inside a running session keeps
// the servers it has, so CLAUDE_CODE_SESSION_ID can name a session the person
// has left. Claude Code keeps the session it shows now in
// `sessions/<pid>.json` under its config directory, and rewrites that file
// when the session changes.
//
// The channel. Claude Code puts a server's notification in its session only
// for a server it loaded as a channel, which it does when a channel flag on
// its command line names the server. The initialize request is the same
// either way, so the command line is the one place that tells.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** The session a Claude Code process shows now, from its sessions file, or `fallback` while that file is missing or unreadable. */
export function currentClaudeSession(configDir: string, pid: number, fallback: string): string {
  try {
    const value = (JSON.parse(fs.readFileSync(path.join(configDir, 'sessions', `${pid}.json`), 'utf8')) as { sessionId?: unknown }).sessionId;
    return typeof value === 'string' && value ? value : fallback;
  } catch {
    return fallback;
  }
}

const CHANNEL_FLAGS = ['--channels', '--dangerously-load-development-channels'];

/** Whether a channel entry names this server: as Bellwether's plugin, or as a server named bellwether, which is how a spawn's MCP config names it. */
function namesBellwether(entry: string): boolean {
  return entry === 'server:bellwether' || entry.startsWith('plugin:bellwether@');
}

/**
 * The channel entry on a Claude Code command line that loads Bellwether, or
 * undefined when none does (issue #308). The daemon reports this entry in a
 * message's reason, so it names the flag it found rather than asking a reader
 * to check a command line. A flag takes its entries after `=` or as the
 * arguments that follow it up to the next flag, and each may be a
 * comma-separated list. Nothing after `--` is a flag.
 */
export function bellwetherChannelFlag(argv: string[]): string | undefined {
  let inFlag = false;
  for (const arg of argv) {
    if (arg === '--') return undefined;
    if (arg.startsWith('-')) {
      const [flag, value] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
      inFlag = CHANNEL_FLAGS.includes(flag) && value === undefined;
      const entry = CHANNEL_FLAGS.includes(flag) ? value?.split(',').find(namesBellwether) : undefined;
      if (entry) return entry;
      continue;
    }
    if (inFlag) {
      const entry = arg.split(',').find(namesBellwether);
      if (entry) return entry;
    }
  }
  return undefined;
}

/**
 * Every channel entry a Claude Code command line loaded, in order and once
 * each. A restart rebuilds its launch line from this list, so a session that
 * loaded an inbox plugin beside Bellwether comes back with both (issue #517).
 * Both flags count, because a `--channels` entry that loaded is the same
 * channel as one the development flag names.
 */
export function channelEntries(argv: string[]): string[] {
  const found: string[] = [];
  let inFlag = false;
  for (const arg of argv) {
    if (arg === '--') break;
    if (arg.startsWith('-')) {
      const [flag, value] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
      inFlag = CHANNEL_FLAGS.includes(flag) && value === undefined;
      if (CHANNEL_FLAGS.includes(flag) && value) for (const entry of value.split(',')) if (entry.trim()) found.push(entry.trim());
      continue;
    }
    if (inFlag) for (const entry of arg.split(',')) if (entry.trim()) found.push(entry.trim());
  }
  return [...new Set(found)];
}

/**
 * Whether a Claude Code command line loads the Bellwether server as a
 * channel.
 */
export function loadsBellwetherChannel(argv: string[]): boolean {
  return bellwetherChannelFlag(argv) !== undefined;
}

/**
 * The command line of a process, as its arguments: from /proc on Linux, and
 * from ps elsewhere, which joins them with spaces. Empty when neither answers.
 */
export function processArgv(pid: number): string[] {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch {
    // Not Linux, or the process is gone.
  }
  try {
    return execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/).filter(Boolean);
  } catch {
    return [];
  }
}
