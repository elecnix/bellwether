// A claude on disk, for a spawn that asks it whether it takes a session id. It
// prints a help page, and like Claude Code it exits 1 on an option it lacks.
// Each `--help` adds a line to a file beside it, so a case can count them.
import fs from 'node:fs';
import path from 'node:path';

export interface FakeClaude {
  file: string;
  /** How many times its help was asked for. */
  asked(): number;
}

/** What the fake does when it is asked: list the flag, lack it, fail, never answer, or print something that is no help page. */
export type FakeClaudeKind = 'takes' | 'lacks' | 'fails' | 'hangs' | 'babbles';

export function fakeClaude(file: string, kind: FakeClaudeKind): FakeClaude {
  const log = `${file}.asked`;
  const flag = kind === 'takes' ? "  printf '  --session-id <uuid>    Use a specific session ID\\n'\n" : '';
  const help = {
    takes: `  printf 'Usage: claude [options]\\n\\n  --resume [value]    Resume a conversation\\n'\n${flag}`,
    lacks: "  printf 'Usage: claude [options]\\n\\n  --resume [value]    Resume a conversation\\n'\n",
    fails: "  printf '  --session-id <uuid>    Use a specific session ID\\n'\n  exit 3\n",
    hangs: '  exec sleep 30\n',
    babbles: "  printf 'a newer version is ready: --session-id\\n'\n",
  }[kind];
  const refuse = kind === 'takes' ? '' : `for arg in "$@"; do\n  if [ "$arg" = --session-id ]; then echo "error: unknown option '--session-id'" >&2; exit 1; fi\ndone\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A new file each time, as an installer writes one.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = --help ]; then\n  echo asked >> '${log}'\n${help}  exit 0\nfi\n${refuse}exit 0\n`, { mode: 0o755 });
  return { file, asked: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0) };
}
