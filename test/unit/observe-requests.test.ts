// Tier 1: the table an observer's refusal walks covers the whole protocol
// (issue #332). Every request type the daemon serves has one valid sample, and
// every tool or notice a model or an adapter may call is listed, so a new one
// cannot slip past the case that refuses it on an observer's connection.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FEATURES } from '../../src/daemon/features.ts';
import { REQUEST_TYPES, parseRequest } from '../../src/daemon/protocol.ts';
import { actingTools, requestSamples } from '../fixtures/observe-requests.ts';

test('every request type has one sample, and the parser takes it as that type', () => {
  const samples = requestSamples();
  assert.deepEqual(samples.map((sample) => sample.type).sort(), [...REQUEST_TYPES].sort());
  for (const sample of samples) {
    const parsed = parseRequest(JSON.stringify(sample.request));
    assert.equal(parsed.type, sample.type, `the ${sample.type} sample parsed as ${parsed.type}`);
  }
});

test('the sample a refusal test sends for a tool is every tool and notice a session may call', () => {
  const tools = actingTools();
  const named = FEATURES.filter((feature) => feature.kind === 'tool' || feature.kind === 'notice').map((feature) => feature.name);
  assert.deepEqual(tools, [...new Set(named)].sort());
  for (const tool of ['agent_spawn', 'agent_send', 'agent_stop', 'agent_restart', 'agent_free', 'agent_adopt', 'agent_move', 'agent_teleport', 'secret_grant', 'secret_request', 'peer_send', 'parent_report']) {
    assert.ok(tools.includes(tool), `${tool} must be in the refusal table`);
  }
});
