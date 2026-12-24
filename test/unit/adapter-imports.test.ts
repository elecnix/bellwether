// Tier 1, issue #712: an adapter carries no daemon. The channel server runs
// once per Claude Code session and the pi extension once per pi session, so
// every module either one loads costs memory and start time in each session.
// This gate follows the static imports of each adapter entry and fails on a
// module that is not on the list below. Adding a module means editing the
// list, in the pull request where a reviewer sees it.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { build, type Metafile } from 'esbuild';

const repository = path.resolve(import.meta.dirname, '../..');

/**
 * The modules an adapter may load at its start. Nothing under src/daemon/
 * but the client, the protocol types and the client's own stateless modules.
 */
const ADAPTER_MODULES: readonly string[] = [
  // The entries themselves.
  'src/integrations/claude/channel.ts',
  'src/integrations/claude/stand-down.ts',
  'src/integrations/pi/extension.ts',
  // What an adapter does on its own side: compose a notice, keep a secret, read its own transcript.
  'src/integrations/adapter-log.ts',
  'src/integrations/alert.ts',
  'src/integrations/claude/launch.ts',
  'src/integrations/claude/mcp-server.ts',
  'src/integrations/claude/transcript.ts',
  'src/integrations/secret-tools.ts',
  'src/integrations/tool-definitions.ts',
  // Where this session's model requests go, which only the adapter can see (issue #813).
  'src/core/gateway.ts',
  'src/integrations/claude/gateway.ts',
  'src/integrations/pi/gateway.ts',
  // The daemon's client and the protocol types it speaks.
  'src/daemon/client.ts',
  'src/daemon/protocol.ts',
  // The client's stateless modules: the feature table it checks a call against, the lock it reads,
  // the hand-over it decides, how it describes itself to a daemon it starts, and the socket probe.
  'src/daemon/connect.ts',
  'src/daemon/features.ts',
  'src/daemon/handover.ts',
  'src/daemon/lock.ts',
  'src/daemon/starter.ts',
  // Leaves of src/core/ that hold no state.
  'src/core/cut-text.ts',
  'src/core/daemon-record.ts',
  'src/core/depth-env.ts',
  'src/core/harnesses/kinds.ts',
  // The relay's handle question and answer for search_agent, which the protocol parses (issue #838). It loads nothing.
  'src/core/handle-ask.ts',
  'src/core/has-agent.ts',
  'src/core/herdr-client.ts',
  // The machine file's reader, which a herdr lookup with no variable of its own reads (issue #504). It loads nothing of Bellwether's.
  'src/core/machine-file.ts',
  'src/core/host-name.ts',
  'src/core/label.ts',
  'src/core/layout.ts',
  // The header a message carries into a session, which the daemon also puts before a message herdr types (issue #927). It loads nothing.
  'src/core/message-text.ts',
  'src/core/modal.ts',
  'src/core/notice.ts',
  'src/core/paths.ts',
  'src/core/pi-extension.ts',
  'src/core/roster.ts',
  'src/core/route-env.ts',
  'src/core/screen.ts',
  'src/core/sealed.ts',
  'src/core/secret-allow.ts',
  'src/core/secret-limits.ts',
  'src/core/stable-path.ts',
  'src/core/tool-names.ts',
  'src/core/transcript.ts',
  'src/core/version.ts',
  'src/core/watch-fence.ts',
];

/**
 * The modules an adapter loads only when it needs them, by a dynamic import:
 * the edge, and when and why it loads. The cost of an adapter at rest is
 * measured on a path that takes none of them.
 */
const ON_DEMAND: readonly { edge: string; when: string }[] = [
  {
    edge: 'src/daemon/client.ts -> src/core/ssh-agent.ts',
    when: 'A client that hands the daemon over to its own newer release says whether the new daemon lost the SSH agent a relay needs, which reads the registry for the machines a relay reaches.',
  },
  {
    edge: 'src/daemon/client.ts -> src/core/machine-seed.ts',
    when: 'A client that hands a daemon over, or drains it, first writes the herdr session that daemon watched into the machine file, when the file has none yet (issue #504). The module exports that one call, so a bundle leaves the file\'s other writers out.',
  },
];

/** The packages an adapter may load: none, since the channel speaks MCP through its own handler (src/integrations/claude/mcp-server.ts). */
const ADAPTER_PACKAGES: readonly string[] = [];

const ENTRIES = ['src/integrations/claude/channel.ts', 'src/integrations/claude/stand-down.ts', 'src/integrations/pi/extension.ts'];

async function metafileOf(entry: string): Promise<Metafile> {
  const result = await build({ absWorkingDir: repository, entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', write: false, metafile: true, logLevel: 'silent', outdir: 'unused' });
  return result.metafile;
}

/** The package a module under node_modules belongs to. */
function packageOf(input: string): string {
  const parts = input.split('node_modules/').pop()!.split('/');
  return parts[0]!.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]!;
}

/** Every input an entry reaches by static imports, with the chain that first reaches each. */
function staticGraph(metafile: Metafile, entry: string): Map<string, string[]> {
  const chains = new Map<string, string[]>([[entry, [entry]]]);
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift()!;
    for (const edge of metafile.inputs[file]?.imports ?? []) {
      if (edge.kind === 'dynamic-import' || edge.external || chains.has(edge.path)) continue;
      chains.set(edge.path, [...chains.get(file)!, edge.path]);
      queue.push(edge.path);
    }
  }
  return chains;
}

for (const entry of ENTRIES) {
  test(`${entry} loads only the modules on the adapter list at its start`, async () => {
    const metafile = await metafileOf(entry);
    const graph = staticGraph(metafile, entry);
    const allowed = new Set(ADAPTER_MODULES);
    const strays = [...graph.entries()].filter(([file]) => !file.includes('node_modules/') && !allowed.has(file)).map(([, chain]) => chain.join(' -> '));
    assert.deepEqual(strays, [], `an adapter loads a module that is not on the list in this test, so each session pays for it:\n${strays.join('\n')}`);
    const packages = new Set(ADAPTER_PACKAGES);
    const strayPackages = [...new Set([...graph.keys()].filter((file) => file.includes('node_modules/')).map(packageOf))].filter((name) => !packages.has(name));
    assert.deepEqual(strayPackages, [], 'an adapter loads a package that is not on the list in this test');
  });

  test(`${entry} loads by a dynamic import only the modules listed for it`, async () => {
    const metafile = await metafileOf(entry);
    const graph = staticGraph(metafile, entry);
    const lazy = [...graph.keys()].flatMap((file) => (metafile.inputs[file]?.imports ?? []).filter((edge) => edge.kind === 'dynamic-import' && !edge.external).map((edge) => `${file} -> ${edge.path}`));
    const listed = new Set(ON_DEMAND.map((item) => item.edge));
    assert.deepEqual(lazy.filter((edge) => !listed.has(edge)), [], 'an adapter imports a module on demand that is not listed in this test');
  });
}

test('the adapter list names only modules that exist and that some adapter loads', async () => {
  const reached = new Set<string>();
  for (const entry of ENTRIES) for (const file of staticGraph(await metafileOf(entry), entry).keys()) reached.add(file);
  assert.deepEqual(ADAPTER_MODULES.filter((file) => !reached.has(file)), [], 'a module on the list is no longer loaded by any adapter: take it off the list');
});
