// One request of every kind the daemon serves, as an observer would send it
// (issue #332). An observer connection must refuse every one but its own
// snapshot and `bye`, so this table is what the refusal test walks. It is
// checked in tier 1 against the protocol's own list and parser: a request type
// or a tool that nobody adds here fails there, rather than going untested.
import { FEATURES } from '../../src/daemon/features.ts';
import { REQUEST_TYPES, type DaemonRequest } from '../../src/daemon/protocol.ts';

const AT = '2026-11-29T02:00:00.000Z';

/** A valid request of each type, which the parser takes as the type it names. */
const SAMPLES: Record<(typeof REQUEST_TYPES)[number], Record<string, unknown>> = {
  observe: { type: 'observe', observer: 'someone', token: 'bwo_once-more' },
  hello: { type: 'hello', protocol: 6, client: 'test', parent: { harness: 'pi', session: 's1', cwd: '/work', host: 'here', depth: 0, herdrSocket: '/tmp/herdr.sock' } },
  call: { type: 'call', id: 'c1', tool: 'agent_spawn', args: {} },
  receipt: { type: 'receipt', receipts: ['r1'] },
  bye: { type: 'bye' },
  drain: { type: 'drain' },
  watch: { type: 'watch', paneId: 'w1:p1' },
  report: { type: 'report', id: 'r1', protocol: 6, report: { childId: 'c1', status: 'progress', text: 'working' } },
  knowledge: { type: 'knowledge', id: 'k1', knowledge: { childId: 'c1', workedOn: 'the relay', canAnswer: 'why a link waits', wouldReread: 'relay.ts', doNotResume: 'for the CLI' } },
  'knowledge-put': { type: 'knowledge-put', id: 'kp1', ifAbsent: true, entries: [{ pushedBy: 'example-index', kind: 'pi', session: 's1', cwd: '/work/repo' }] },
  'knowledge-consult': { type: 'knowledge-consult', id: 'k1', target: 'pi:s1', from: 'p1', paneId: 'w1:p1', herdrSocket: '/tmp/herdr.sock' },
  adopt: { type: 'adopt', id: 'a1', adopt: { childId: 'c1', target: 'w1:p5', paneId: 'w1:p1' } },
  'relay-subscribe': { type: 'relay-subscribe', protocol: 6, parentIds: ['p1'] },
  'relay-ack': { type: 'relay-ack', receipt: 'r1' },
  'relay-forward': { type: 'relay-forward', id: 'f1', report: { receipt: 'r1', childId: 'c1', parentId: 'p1', status: 'progress', text: 'working', at: AT } },
  'relay-read': { type: 'relay-read', id: 'r1', harness: 'claude-code', session: 's1' },
  'relay-adopt': { type: 'relay-adopt', id: 'a1', parentId: 'p1', childId: 'c1', name: 'worker', kind: 'claude', paneId: 'w1:p5' },
  'relay-confirm': { type: 'relay-confirm', id: 'c1', parentId: 'p1', childId: 'c1', paneId: 'w1:p5' },
  'relay-status': { type: 'relay-status', id: 's1' },
  sessions: { type: 'sessions', id: 's1' },
  ancestry: { type: 'ancestry', id: 'a1', agent: 'pi:s1' },
  'message-ack': { type: 'message-ack', id: 'm1', outcome: 'read' },
  'compact-ack': { type: 'compact-ack', id: 'c1', outcome: 'compacted' },
  'relay-compact': { type: 'relay-compact', id: 'c1', parentId: 'p1', childId: 'c1', name: 'worker', kind: 'claude', paneId: 'w1:p5' },
  'relay-message': { type: 'relay-message', id: 'm1', parentId: 'p1', childId: 'c1', message: { id: 'm1', from: 'parent', text: 'hello', at: AT } },
  'relay-message-again': { type: 'relay-message-again', id: 'm1', parentId: 'p1', childId: 'c1', message: { id: 'm1', from: 'parent', text: 'hello', at: AT } },
  'relay-restart': { type: 'relay-restart', id: 'r1', parentId: 'p1', childId: 'c1', child: { name: 'worker', kind: 'claude', harness: 'claude-code', session: { kind: 'id', value: 's1' }, depth: 1 } },
  'relay-restart-again': { type: 'relay-restart-again', id: 'r1', parentId: 'p1', childId: 'c1', requestId: 'r1', name: 'worker', kind: 'claude', harness: 'claude-code', session: { kind: 'id', value: 's1' }, oldPane: 'w1:p5' },
  'relay-knowledge-resume': { type: 'relay-knowledge-resume', id: 'k1', parentId: 'p1', childId: 'c1', key: 'pi:s1', name: 'consult', caller: { address: 'p1', name: 'parent', host: 'local' }, depth: 1 },
  'relay-retire': { type: 'relay-retire', id: 'r1', parentId: 'p1', childId: 'c1', dir: '/work/wt', requestId: 'r1' },
  resume: { type: 'resume', id: 'r1', target: 's1' },
  'relay-free': { type: 'relay-free', id: 'f1', parentId: 'p1', childId: 'c1', token: 't', by: 'p1', byName: 'parent', at: AT },
  'relay-thresholds': { type: 'relay-thresholds', id: 'k1', parentId: 'p1', childId: 'c1', stuckMs: 60_000 },
  'relay-answer': { type: 'relay-answer', id: 'k1', parentId: 'p1', childId: 'c1' },
  gateway: { type: 'gateway' },
  'relay-gateways': { type: 'relay-gateways', id: 'g1', childIds: ['c1'] },
  'relay-search-handles': { type: 'relay-search-handles', id: 'h1', asks: [{ kind: 'claude', session: 's1', cwd: '/work' }] },
  'relay-departure': { type: 'relay-departure', id: 'x1', parentId: 'p1', childId: 'c1', phase: 'check', holdMs: 75_000, workflows: 'stop' },
  'relay-ping': { type: 'relay-ping', id: 'p1' },
  'relay-depth': { type: 'relay-depth', id: 'd1', parentId: 'p1', childId: 'c1', requestId: 'dq-1', ceiling: 3, by: 'parent' },
  'relay-peer': { type: 'relay-peer', id: 'k1', parentId: 'p1', by: 'p1', byName: 'parent', byKind: 'claude-code', token: 't', at: AT, paneId: 'w1:p1', session: 's1' },
  'relay-give': { type: 'relay-give', id: 'g1', from: 'p1', to: 'p2', toName: 'nanny', childId: 'c1', at: AT, depth: 2, maxDepth: 2 },
  'relay-secret-open': { type: 'relay-secret-open', id: 'o1', parentId: 'p1', childId: 'c1', request: 'r1', name: 'API_KEY' },
  'relay-secret': { type: 'relay-secret', id: 's1', parentId: 'p1', childId: 'c1', delivery: { request: 'r1', name: 'API_KEY', kid: 'k1', decline: true, reason: 'no' } },
  'relay-secret-revoke': { type: 'relay-secret-revoke', id: 's1', parentId: 'p1', childId: 'c1', request: 'r1', name: 'API_KEY' },
  'crossing-copy': { type: 'crossing-copy', id: 'c1', list: { schema: 1, parentId: 'p1', record: { id: 'p1', harness: 'claude-code', session: 's1', host: 'here', cwd: '/work', depth: 0, children: [], updatedAt: AT }, files: [], machines: [] } },
  'crossing-take': { type: 'crossing-take', id: 'c1', parentId: 'p1' },
  'crossing-tree': { type: 'crossing-tree', id: 'c1', request: { op: 'inspect', childId: 'c1' } },
  'crossing-tell': { type: 'crossing-tell', id: 'c1', parentId: 'p1', servedFrom: { host: 'here' }, ids: ['c1'] },
  'watch-ack': { type: 'watch-ack', watchId: 'w_1', eventId: 'e1', outcome: 'read' },
  'relay-watch': { type: 'relay-watch', id: 'w1', parentId: 'p1', childId: 'c1', args: { plugin: 'example-plugin' } },
  'watch-remove': { type: 'watch-remove', id: 'w1', watch: 'w_1' },
  cron: { type: 'cron', id: 'cr1', op: 'list', by: 'bellwether cron list' },
  'relay-register': { type: 'relay-register', id: 'rg1', childId: 'c1', name: 'child', kind: 'claude', parentId: 'p1', registeredAt: AT },
  'relay-cleanup': { type: 'relay-cleanup', id: 'rc1', childId: 'c1' },
  'plugin-hello': { type: 'plugin-hello', name: 'example-inbox', token: 'bwp_example', protocol: 'plugin/1' },
  'plugin-tools': { type: 'plugin-tools', tools: {} },
  'tool-result': { type: 'tool-result', id: 't1', ok: true, text: 'done' },
  message: { type: 'message', id: 'm1', to: 'session:pi-s1', text: 'hello' },
  heartbeat: { type: 'heartbeat' },
  'plugin-grant': { type: 'plugin-grant', id: 'g1', name: 'example-inbox', visibility: 'machine', tokenSha256: 'a'.repeat(64) },
  'plugin-revoke': { type: 'plugin-revoke', id: 'r1', name: 'example-inbox' },
  'resume-request': { type: 'resume-request', key: 'card-1/answer-1', to: 'child:c1', text: 'yes' },
};

export function requestSamples(): { type: string; request: Record<string, unknown> }[] {
  return REQUEST_TYPES.map((type) => ({ type, request: SAMPLES[type] }));
}

/** Every tool and notice a model or an adapter may call, which an observer must not get. */
export function actingTools(): string[] {
  return [...new Set(FEATURES.filter((feature) => feature.kind === 'tool' || feature.kind === 'notice').map((feature) => feature.name))].sort();
}

export function actingCall(tool: string): Record<string, unknown> {
  return { type: 'call', id: `act-${tool}`, tool, args: {} };
}

export type { DaemonRequest };
