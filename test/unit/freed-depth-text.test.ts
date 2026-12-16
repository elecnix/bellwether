// Tier 1: what a freed session reads about raising its own depth ceiling
// (issue #796). The raise shipped in #803, but the agent_patch description
// still said that a session never raises its own depth and that a depth field
// without agent is refused. A freed agent read that, never tried, and an
// auto-mode classifier that read it refused the call as getting around
// oversight. These cases hold the tool text, the shorthand and the refusals
// to what the daemon does.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_PATCH_TOOL, readPatch } from '../../src/core/agent-patch.ts';
import { REQUEST_DEPTH_TOOL } from '../../src/core/depth.ts';
import { freedRefusal, type PeerBook } from '../../src/core/peers.ts';
import { patchTools } from '../../src/integrations/tool-definitions.ts';

const patchTool = patchTools.find((tool) => tool.name === AGENT_PATCH_TOOL);

function depthField(): { description: string; type: unknown } {
  const properties = (patchTool?.schema as { properties: Record<string, { description: string; type: unknown }> }).properties;
  return properties['depth'] as { description: string; type: unknown };
}

test('the agent_patch description says a freed session raises its own ceiling, and never that no session does', () => {
  assert.ok(patchTool);
  assert.doesNotMatch(patchTool.description, /a session never raises its own depth/);
  assert.match(patchTool.description, /freed session raises its own depth ceiling/);
});

test('the depth field says a freed session sends it without agent, and a held session gets the refusal', () => {
  const { description } = depthField();
  assert.doesNotMatch(description, /without agent is refused, because a ceiling is a parent's grant/);
  assert.match(description, /A freed session sends this field without agent to raise its own ceiling/);
  assert.match(description, /A session whose parent still holds it is refused/);
});

test('a bare number in depth means levels, and the schema takes it', () => {
  assert.deepEqual(readPatch({ depth: 3 }).depth, { levels: 3 });
  assert.deepEqual(depthField().type, ['object', 'integer']);
});

test('a depth that is neither shows the exact shape to send', () => {
  assert.throws(() => readPatch({ depth: 'three' }), /Field depth takes \{"levels": n\}, or the number n alone, and got "three"/);
  assert.throws(() => readPatch({ depth: -1 }), /Field depth needs levels, a whole number/);
  assert.throws(() => readPatch({ depth: 1.5 }), /Field depth needs levels, a whole number/);
});

test('a freed session that asks for depth is pointed at its own raise', () => {
  const book: PeerBook = { schema: 1, address: 'a1b2c3d4e5f60718', name: 'writer', peers: [], freed: { at: '2026-12-16T00:00:00.000Z', by: 'parent-p', byName: 'lead', name: 'writer', kind: 'claude' }, updatedAt: '2026-12-16T00:00:00.000Z' };
  const refusal = freedRefusal(REQUEST_DEPTH_TOOL, book);
  assert.match(refusal, /raise your own depth ceiling with agent_patch, depth \{"levels": n\} and no agent/);
});
