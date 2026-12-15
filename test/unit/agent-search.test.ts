// search_agent ranks live agents with BM25 over what names and describes them
// (issue #687): the tab label, the agent name, the child ids, the session, the
// pane, the knowledge paragraph, the folder, the repository, the branch and
// the machine. The ranking is pure, so a fixed fixture pins its order, and the
// join that says how the caller reaches each agent runs on fake sources.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeSearch, gatherAgents, rankAgents, searchTokens, type AgentFacts, type SearchSources } from '../../src/core/agent-search.ts';
import type { HerdrPane } from '../../src/core/herdr-client.ts';
import type { KnowledgeEntry } from '../../src/core/knowledge.ts';
import type { PeerBook } from '../../src/core/peers.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';

function facts(extra: Partial<AgentFacts> & Pick<AgentFacts, 'paneId'>): AgentFacts {
  return { host: 'local', tabId: `${extra.paneId}-tab`, workspaceId: 'w1', status: 'idle', childIds: [], names: [], reach: { via: 'none' }, ...extra };
}

const FIXTURE: AgentFacts[] = [
  facts({ paneId: 'w1:p1', kind: 'claude', name: 'bw-search-agent', tabLabel: 'bw-search-agent', session: '426941c9-bb4d-44b0-828d-557a21318732', cwd: '/src/bellwether/feat-search-agent', childIds: ['c-search'], knowledge: { key: 'claude:426941c9', text: 'search_agent with BM25 over herdr tabs and knowledge. Why a result says child or peer.' } }),
  facts({ paneId: 'w1:p2', kind: 'claude', name: 'bw-peer-link', tabLabel: 'bw-peer-link', session: 'eaed92e1-852f-4936-8fd4-43ad489edb7f', cwd: '/src/bellwether/peer-link', childIds: ['c-peer'], knowledge: { key: 'claude:eaed92e1', text: 'A tool that links any agent as a peer, and the peer book.' } }),
  facts({ paneId: 'w2:p3', kind: 'pi', name: 'ya-stage', tabLabel: 'ya-stage', session: '/sessions/2026_01a2380d-995b.jsonl', cwd: '/src/your-attention/main', knowledge: { key: 'pi:01a2380d', text: 'Staging deploys of the inbox.', repo: 'your-attention', branch: 'main' } }),
  facts({ paneId: 'w2:p4', kind: 'pi', name: 'dotfiles-hook', tabLabel: 'dotfiles-hook-dedupe', cwd: '/src/dotfiles/main' }),
  facts({ host: 'vandenberg', paneId: 'w1:p1', kind: 'claude', name: 'printer-fix', tabLabel: 'printer', cwd: '/home/build/printer', workspaceLabel: 'lab' }),
];

const order = (query: string): string[] => rankAgents(FIXTURE, query).map((hit) => `${hit.agent.host}/${hit.agent.paneId}`);

test('the agent whose name and tab carry the term ranks above one that only mentions it in its paragraph', () => {
  // bw-search-agent: "search" in name, tab, folder and paragraph. bw-peer-link: "agent" only in its paragraph.
  assert.deepEqual(order('search agent'), ['local/w1:p1', 'local/w1:p2']);
});

test('a term every bellwether agent shares ranks by the rarer term next to it', () => {
  assert.deepEqual(order('bellwether peer'), ['local/w1:p2', 'local/w1:p1']);
});

test('a whole id finds its agent alone: a child id, a session, a pane with its machine', () => {
  assert.deepEqual(order('c-peer'), ['local/w1:p2']);
  assert.deepEqual(order('eaed92e1-852f-4936-8fd4-43ad489edb7f'), ['local/w1:p2']);
  assert.deepEqual(order('01a2380d-995b'), ['local/w2:p3']);
  assert.deepEqual(order('vandenberg'), ['vandenberg/w1:p1']);
});

test('a signing handle matches as both a name and an exact id', () => {
  const signed = facts({ paneId: 'w1:p6', handle: 'cc-example-newt-18' } as Partial<AgentFacts> & Pick<AgentFacts, 'paneId'>);
  const other = facts({ paneId: 'w1:p7', name: 'cc-example' });
  const hits = rankAgents([other, signed], 'cc-example-newt-18');
  assert.equal(hits[0]?.agent.paneId, 'w1:p6');
  assert.deepEqual(hits[0]?.matched, ['name', 'id']);
});

test('the knowledge entry\'s repository and branch, and the workspace label, are searched', () => {
  assert.deepEqual(order('your-attention staging'), ['local/w2:p3']);
  assert.deepEqual(order('lab printer'), ['vandenberg/w1:p1']);
});

test('nothing matches no agent, and an empty query is refused', () => {
  assert.deepEqual(order('kubernetes'), []);
  assert.throws(() => rankAgents(FIXTURE, '   '), /search_agent needs at least one keyword/);
});

test('a tie keeps one order: this machine first, then by machine and pane', () => {
  const twins = [facts({ host: 'zeta', paneId: 'w1:p9', name: 'twin' }), facts({ paneId: 'w1:p8', name: 'twin' }), facts({ host: 'alpha', paneId: 'w1:p7', name: 'twin' })];
  assert.deepEqual(rankAgents(twins, 'twin').map((hit) => `${hit.agent.host}/${hit.agent.paneId}`), ['local/w1:p8', 'alpha/w1:p7', 'zeta/w1:p9']);
});

test('each hit names the fields that matched', () => {
  const [hit] = rankAgents(FIXTURE, 'staging');
  assert.deepEqual(hit?.matched, ['knowledge']);
});

test('the tokens split paths, ids and names, and keep each whole id too', () => {
  assert.deepEqual(searchTokens('wF:p1 bw-search-agent'), ['wf', 'p1', 'wf:p1', 'bw', 'search', 'agent', 'bw-search-agent']);
});

// The join: herdr's view of each machine, the registry, the knowledge entries and the caller's peer book.

function pane(extra: Partial<HerdrPane> & Pick<HerdrPane, 'paneId'>): HerdrPane {
  return { workspaceId: 'w1', tabId: `${extra.paneId.replace(':p', ':t')}`, terminalId: `term-${extra.paneId}`, focused: false, revision: 1, agentStatus: 'idle', ...extra };
}

function child(extra: Partial<ChildRecord> & Pick<ChildRecord, 'id' | 'name' | 'paneId'>): ChildRecord {
  return { kind: 'claude', host: 'local', startedAt: '2026-12-01T00:00:00.000Z', ...extra } as unknown as ChildRecord;
}

function parent(id: string, extra: Partial<ParentRecord>): ParentRecord {
  return { id, harness: 'claude', session: `${id}-session`, host: 'local', cwd: '/src', children: [], ...extra } as unknown as ParentRecord;
}

function sources(extra: Partial<SearchSources> = {}): SearchSources {
  const caller = parent('caller', { session: 'caller-session', paneId: 'w1:p1', children: [child({ id: 'c-mine', name: 'mine', paneId: 'w1:p2', session: { kind: 'claude', value: 'mine-session' } }), child({ id: 'c-far', name: 'far-one', paneId: 'w1:p1', host: 'vandenberg' })] });
  const other = parent('other', { session: 'other-session', agentName: 'other-orchestrator', children: [child({ id: 'c-theirs', name: 'theirs', paneId: 'w1:p4' })] } as Partial<ParentRecord>);
  const book: PeerBook = { schema: 1, address: 'caller', name: 'caller', peers: [{ address: 'c-friend', name: 'friend', token: 't', since: '2026-12-01T00:00:00.000Z', relation: 'freed-child', host: 'local' }], updatedAt: '2026-12-01T00:00:00.000Z' };
  const knowledge = [{ schema: 1, key: 'claude:friend-session', card: { kind: 'claude', session: 'friend-session', host: 'local', cwd: '/src/x', repo: 'x-repo', branch: 'feat' }, names: ['friend'], childIds: ['c-friend'], lineage: [], updatedAt: '2026-12-01T00:00:00.000Z', description: { workedOn: 'a', canAnswer: 'b', wouldReread: 'c', doNotResume: 'd', text: 'A. B. C. D.', writtenAt: '2026-12-01T00:00:00.000Z', writtenBy: 'agent' } }] as unknown as KnowledgeEntry[];
  return {
    hosts: ['local', 'vandenberg', 'offline'],
    herdr: async (host) => {
      if (host === 'offline') throw new Error('ssh: connect timed out');
      if (host === 'vandenberg') return { agents: [pane({ paneId: 'w1:p1', name: 'far-one', agent: 'claude' })], tabs: [], workspaces: [] };
      return {
        agents: [
          pane({ paneId: 'w1:p1', name: 'me', agent: 'claude', agentSessionId: 'caller-session' }),
          pane({ paneId: 'w1:p2', name: 'mine', agent: 'claude', agentSessionId: 'mine-session' }),
          pane({ paneId: 'w1:p3', name: 'friend', agent: 'claude', agentSessionId: 'friend-session' }),
          pane({ paneId: 'w1:p4', name: 'theirs', agent: 'pi' }),
          pane({ paneId: 'w1:p5', name: 'stray', agent: 'pi', cwd: '/src/stray' }),
        ],
        tabs: [{ tab_id: 'w1:t5', label: 'stray-tab' }],
        workspaces: [{ workspace_id: 'w1', label: 'bw-lab' }],
      };
    },
    parents: [caller, other],
    knowledge,
    caller: { record: caller, book },
    ...extra,
  };
}

test('each live agent says how the caller reaches it: self, child, peer, held by another session, or no one', async () => {
  const { agents, silent } = await gatherAgents(sources());
  const reach = Object.fromEntries(agents.map((agent) => [`${agent.host}/${agent.paneId}`, agent.reach]));
  assert.deepEqual(reach['local/w1:p1'], { via: 'self' });
  assert.deepEqual(reach['local/w1:p2'], { via: 'child', childId: 'c-mine', name: 'mine' });
  assert.deepEqual(reach['local/w1:p3'], { via: 'peer', address: 'c-friend', name: 'friend' });
  assert.deepEqual(reach['local/w1:p4'], { via: 'none', heldBy: 'other-orchestrator (other)' });
  assert.deepEqual(reach['local/w1:p5'], { via: 'none' });
  assert.deepEqual(reach['vandenberg/w1:p1'], { via: 'child', childId: 'c-far', name: 'far-one' });
  assert.deepEqual(silent, [{ host: 'offline', error: 'ssh: connect timed out' }]);
});

test('the join gives each agent its tab label, workspace label, child ids and knowledge', async () => {
  const { agents } = await gatherAgents(sources());
  const stray = agents.find((agent) => agent.paneId === 'w1:p5');
  assert.equal(stray?.tabLabel, 'stray-tab');
  assert.equal(stray?.workspaceLabel, 'bw-lab');
  const friend = agents.find((agent) => agent.paneId === 'w1:p3');
  assert.deepEqual(friend?.childIds, ['c-friend']);
  assert.deepEqual(friend?.knowledge, { key: 'claude:friend-session', text: 'A. B. C. D.', repo: 'x-repo', branch: 'feat' });
  const theirs = agents.find((agent) => agent.paneId === 'w1:p4');
  assert.deepEqual(theirs?.childIds, ['c-theirs']);
  // A peer found by search reaches the top on its own name.
  assert.deepEqual(rankAgents(agents, 'friend').map((hit) => hit.agent.paneId), ['w1:p3']);
});

test('a machine argument narrows the search to that machine', async () => {
  const { agents, silent } = await gatherAgents(sources(), { machine: 'vandenberg' });
  assert.deepEqual(agents.map((agent) => `${agent.host}/${agent.paneId}`), ['vandenberg/w1:p1']);
  assert.deepEqual(silent, []);
});

// Issue #687 review: a peer is matched by what its peer entry names, not only by a child id a
// knowledge entry happens to list. None of these rows has a knowledge entry.
test('a peer with no knowledge entry still shows as a peer: a former parent here, a freed child, and a former parent on another machine', async () => {
  const formerParent = parent('claude-code-boss-session', { session: 'boss-session', agentName: 'first-mate' } as Partial<ParentRecord>);
  const loose = { id: 'c-loose', name: 'loose', kind: 'claude', harness: 'claude-code', host: 'local', startedAt: '2026-12-01T00:00:00.000Z', session: { kind: 'claude', value: 'loose-session' }, paneId: 'w1:p7', freedAt: '2026-12-02T00:00:00.000Z', freedBy: 'caller' };
  const caller = parent('caller', { session: 'caller-session', paneId: 'w1:p1', freed: [loose] } as Partial<ParentRecord>);
  const book: PeerBook = {
    schema: 1,
    address: 'caller',
    name: 'caller',
    peers: [
      { address: 'claude-code-boss-session', name: 'first-mate', token: 't1', since: '2026-12-01T00:00:00.000Z', relation: 'former-parent', registryId: 'claude-code-boss-session', host: 'local' },
      { address: 'c-loose', name: 'loose', token: 't2', since: '2026-12-02T00:00:00.000Z', relation: 'freed-child', host: 'local' },
      // A freed child's book leaves host out for a former parent on another machine.
      { address: 'claude-code-far-boss', name: 'far-boss', token: 't3', since: '2026-12-03T00:00:00.000Z', relation: 'former-parent', registryId: 'claude-code-far-boss' },
    ],
    updatedAt: '2026-12-03T00:00:00.000Z',
  };
  const { agents } = await gatherAgents({
    hosts: ['local', 'vandenberg'],
    herdr: async (host) => (host === 'vandenberg'
      ? { agents: [pane({ paneId: 'w1:p2', name: 'far-boss', agent: 'claude', agentSessionId: 'far-boss' })], tabs: [], workspaces: [] }
      : { agents: [pane({ paneId: 'w1:p6', name: 'first-mate', agent: 'claude', agentSessionId: 'boss-session' }), pane({ paneId: 'w1:p7', name: 'loose', agent: 'claude', agentSessionId: 'loose-session' })], tabs: [], workspaces: [] }),
    parents: [caller, formerParent],
    knowledge: [],
    caller: { record: caller, book },
  });
  const reach = Object.fromEntries(agents.map((agent) => [`${agent.host}/${agent.paneId}`, agent.reach]));
  assert.deepEqual(reach['local/w1:p6'], { via: 'peer', address: 'claude-code-boss-session', name: 'first-mate' });
  assert.deepEqual(reach['local/w1:p7'], { via: 'peer', address: 'c-loose', name: 'loose' });
  assert.deepEqual(reach['vandenberg/w1:p2'], { via: 'peer', address: 'claude-code-far-boss', name: 'far-boss' });
  // The freed child's id is searchable, and a freed record is not a holder that sends the caller elsewhere.
  assert.deepEqual(agents.find((agent) => agent.paneId === 'w1:p7')?.childIds, ['c-loose']);
});

test('a peer entry whose host names another machine does not match a pane here', async () => {
  const caller = parent('caller', { session: 'caller-session', paneId: 'w1:p1' });
  const book: PeerBook = { schema: 1, address: 'caller', name: 'caller', peers: [{ address: 'c-elsewhere', name: 'elsewhere', token: 't', since: '2026-12-01T00:00:00.000Z', relation: 'freed-child', host: 'vandenberg' }], updatedAt: '2026-12-01T00:00:00.000Z' };
  const freed = [{ id: 'c-elsewhere', name: 'elsewhere', kind: 'claude', harness: 'claude-code', host: 'vandenberg', startedAt: '2026-12-01T00:00:00.000Z', paneId: 'w1:p3', freedAt: '2026-12-02T00:00:00.000Z', freedBy: 'caller' }];
  const withFreed = { ...caller, freed } as unknown as ParentRecord;
  const { agents } = await gatherAgents({ hosts: ['local'], herdr: async () => ({ agents: [pane({ paneId: 'w1:p3', name: 'stranger', agent: 'claude' })], tabs: [], workspaces: [] }), parents: [withFreed], knowledge: [], caller: { record: withFreed, book } });
  assert.deepEqual(agents[0]?.reach, { via: 'none' });
});

test('the reach line for an agent the caller cannot message gives the agent_peer call that asks it to link (issue #836)', async () => {
  const gathered = await gatherAgents(sources());
  const text = describeSearch('stray theirs', rankAgents(gathered.agents, 'stray theirs'), gathered, 5);
  assert.match(text, /reach: neither your child nor your peer; session other-orchestrator \(other\) holds it as its child\. agent_peer target=w1:p4 reason="\.\.\." asks it to link, and peer_send reaches it once it accepts/);
  assert.match(text, /reach: neither your child nor your peer, and no session here holds it\. agent_peer target=w1:p5 reason="\.\.\." asks it to link, and peer_send reaches it once it accepts; agent_adopt takes it as your child with target w1:p5/);
  assert.doesNotMatch(text, /so ask that session/);
  const far = describeSearch('far', [{ agent: facts({ host: 'vandenberg', paneId: 'w1:p9', reach: { via: 'none' } }), score: 1, matched: ['name'] }], gathered, 5);
  assert.match(far, /agent_peer target=w1:p9 machine=vandenberg reason="\.\.\."/);
  assert.match(far, /agent_adopt takes it as your child with target w1:p9 and machine vandenberg/);
});

// A whole handle is one term. A query word that no agent carries whole must
// match every one of its parts in one agent, so the shared prefix of every
// Claude Code handle does not match each agent that has one.
test('a compound word no agent carries whole matches only an agent that holds every one of its parts', () => {
  const agents = [
    facts({ paneId: 'w1:p1', name: 'cc-example-heron-11' }),
    facts({ paneId: 'w1:p2', name: 'cc-example-wren-12' }),
    facts({ paneId: 'w1:p3', handle: 'cc-example-otter-13' }),
  ];
  assert.deepEqual(rankAgents(agents, 'cc-example-crane-73').map((hit) => hit.agent.paneId), [], 'no agent holds crane or 73');
  assert.deepEqual(rankAgents(agents, 'cc-example-otter-13').map((hit) => hit.agent.paneId), ['w1:p3']);
  assert.deepEqual(rankAgents(agents, 'example-wren').map((hit) => hit.agent.paneId), ['w1:p2'], 'a compound that every part matches still finds its agent');
});

// A session Bellwether never started has no record, so its handle comes from
// its harness's transcript, found from the session herdr reports.
test('a pane no record holds is found by the handle its transcript carries', async () => {
  const configDir = process.env['CLAUDE_CONFIG_DIR'] as string;
  const cwd = '/src/example-unrecorded';
  const session = '7d1f0c3e-0000-4000-8000-00000000c0de';
  const dir = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'SessionStart hook additional context: Your agent handle is cc-example-crane-73.' } })}\n`);
  const { agents } = await gatherAgents(sources({
    hosts: ['local'],
    herdr: async () => ({ agents: [pane({ paneId: 'w1:p8', agent: 'claude', agentSessionId: session, cwd }), pane({ paneId: 'w1:p9', name: 'cc-example-heron-11', agent: 'claude' })], tabs: [], workspaces: [] }),
  }));
  assert.equal(agents.find((agent) => agent.paneId === 'w1:p8')?.handle, 'cc-example-crane-73');
  assert.deepEqual(rankAgents(agents, 'cc-example-crane-73').map((hit) => hit.agent.paneId), ['w1:p8']);
});

test('a far machine reads the handles of its own panes, and one that fails leaves the search standing', async () => {
  const asked: { host: string; sessions: string[] }[] = [];
  const gathered = await gatherAgents(sources({
    hosts: ['local', 'vandenberg', 'hawthorne'],
    herdr: async (host) => ({ agents: [pane({ paneId: 'w1:p1', agent: 'pi', agentSessionId: `${host}-session` })], tabs: [], workspaces: [] }),
    handles: async (host, asks): Promise<Record<string, string>> => {
      asked.push({ host, sessions: asks.map((ask) => ask.session) });
      if (host === 'hawthorne') throw new Error('ssh: connect timed out');
      return host === 'vandenberg' ? { 'vandenberg-session': 'pi-example-far-21' } : {};
    },
  }));
  assert.deepEqual(asked.map((ask) => ask.host).sort(), ['hawthorne', 'local', 'vandenberg']);
  assert.equal(gathered.agents.find((agent) => agent.host === 'vandenberg')?.handle, 'pi-example-far-21');
  assert.deepEqual(gathered.silent, [], 'a machine whose herdr answered stays searched');
  assert.equal(gathered.agents.length, 3);
  assert.deepEqual(gathered.unsigned, [{ host: 'hawthorne', error: 'ssh: connect timed out' }]);
  assert.match(describeSearch('pi', rankAgents(gathered.agents, 'pi'), gathered, 5), /Machine hawthorne gave no signing handles, so its agents that no record names were searched without one: ssh: connect timed out/);
});
