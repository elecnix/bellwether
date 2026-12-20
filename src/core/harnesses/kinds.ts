// The harness registry's descriptors: the only declaration of each harness's
// kind, record name, label and first release (issue #712).
//
// Each entry beside this file takes those four from its descriptor here and
// declares none of them itself, so there is one place for them. A module that
// needs only the kinds, such as an adapter's tool list or the client's feature
// table, reads this file and loads none of the entries, which carry the
// daemon's launch and transcript code.

/** What a harness is called and since when a daemon starts it, apart from how. */
export interface HarnessDescriptor {
  /** herdr's agent kind, which agent_spawn takes. */
  readonly kind: string;
  /** The name a child record and a parent's hello carry. */
  readonly harness: string;
  /** The harness's name for a person. */
  readonly label: string;
  /**
   * The first release whose daemon starts this kind as its entry says. A
   * client checks it as the argument `agent_spawn.kind=<kind>`, so an older
   * daemon is refused by name instead of starting a child nobody hears.
   * `prs` names the pull requests that brought it, as a feature's does.
   */
  readonly since?: { protocol: number; version: string; prs?: readonly number[] };
}

export const PI: HarnessDescriptor = { kind: 'pi', harness: 'pi', label: 'pi' };
export const CLAUDE: HarnessDescriptor = { kind: 'claude', harness: 'claude-code', label: 'Claude Code' };
// An older daemon refuses codex, or starts a child without its server.
export const CODEX: HarnessDescriptor = { kind: 'codex', harness: 'codex', label: 'Codex', since: { protocol: 4, version: '0.1.5' } };
// An older daemon lists opencode as a kind but starts it with a sentence
// that OpenCode 2 reads as a directory, so the child never gets its brief.
export const OPENCODE: HarnessDescriptor = { kind: 'opencode', harness: 'opencode', label: 'OpenCode', since: { protocol: 4, version: '0.1.5' } };
// An older daemon does not know the kind, so a client refuses it by name.
export const KILO: HarnessDescriptor = { kind: 'kilo', harness: 'kilo', label: 'Kilo', since: { protocol: 4, version: '0.1.5' } };
// An older daemon refuses cline without -y, or starts it without a sandbox.
export const CLINE: HarnessDescriptor = { kind: 'cline', harness: 'cline', label: 'Cline', since: { protocol: 4, version: '0.1.5' } };
export const OMP: HarnessDescriptor = { kind: 'omp', harness: 'omp', label: 'omp', since: { protocol: 4, version: '0.1.5' } };
// An older daemon does not know the kind, and would open a pane for it.
export const PEST: HarnessDescriptor = { kind: 'pest', harness: 'pest', label: 'pest', since: { protocol: 6, version: '0.1.42' } };

/** The descriptors, in the order agent_spawn lists its kinds. */
const DESCRIPTORS: HarnessDescriptor[] = [PI, CLAUDE, CODEX, OPENCODE, KILO, CLINE, OMP, PEST];

/** Every harness Bellwether knows, by its descriptor. */
export function descriptors(): readonly HarnessDescriptor[] {
  return DESCRIPTORS;
}

/** The kinds agent_spawn and agent_adopt accept. */
export function agentKinds(): string[] {
  return DESCRIPTORS.map((entry) => entry.kind);
}

/**
 * Add the descriptor of a harness registered at run time, as a test's fourth
 * harness is. registerHarness in index.ts calls it; it returns the removal.
 */
export function registerDescriptor(descriptor: HarnessDescriptor): () => void {
  const own: HarnessDescriptor = { kind: descriptor.kind, harness: descriptor.harness, label: descriptor.label, ...(descriptor.since ? { since: descriptor.since } : {}) };
  DESCRIPTORS.push(own);
  return () => {
    const index = DESCRIPTORS.indexOf(own);
    if (index >= 0) DESCRIPTORS.splice(index, 1);
  };
}
