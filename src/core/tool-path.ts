// The file the daemon runs for gh, git or ssh (issue #551). The daemon finds
// each one at its start, in machine-binaries.ts, and installs its answer here
// with `useMachineTools`; any other process runs the bare name, which its own
// PATH resolves. The lookup stays out of this module because an adapter
// bundle reaches ssh.ts through the tool list, and the lookup is daemon work.
export type ToolName = 'gh' | 'git' | 'ssh';

let resolver: ((name: ToolName) => string) | undefined;

/** Install the daemon's answer for this process, or with none take it away again. */
export function useMachineTools(next: ((name: ToolName) => string) | undefined): void {
  resolver = next;
}

/** The program to run for gh, git or ssh: the daemon's answer, else the bare name. */
export function toolPath(name: ToolName): string {
  return resolver ? resolver(name) : name;
}
