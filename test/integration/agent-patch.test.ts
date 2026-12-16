// Tier 2: one tool patches an agent's metadata (issue #593,
// docs/design/agent-metadata.md). Three sessions share one daemon home: the
// depth-0 session R, its child A, and A's child B, plus a child of R on another
// machine. Each case drives agent_patch as the daemon runs it, against the fake
// herdr, and checks the table of actors against fields, the clears, the
// refusals and the three names that stay for one release as aliases.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { KNOWLEDGE_BRIEF_LINE } from '../../src/core/knowledge.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { store } from '../../src/core/store/index.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { CallerIdentity, ChildRecord } from '../../src/core/types.ts';
import { FEATURES } from '../../src/daemon/features.ts';
import { translateCall } from '../../src/core/agent-patch.ts';
import { runBellwetherTool, toolSchema, toolsFor, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';

interface Session {
  ctx: ToolContext;
  caller: CallerIdentity;
}

const A_SESSION = '0b1c2d3e-0000-4000-8000-00000000000a';
const B_SESSION = '0b1c2d3e-0000-4000-8000-00000000000b';

const PARTS = {
  worked_on: 'the relay between two machines',
  can_answer: 'why a link waits for a drain',
  would_reread: 'src/daemon/relay-links.ts',
  do_not_resume: 'for a change to the CLI',
};

function child(id: string, name: string, paneId: string, depth: number, maxDepth: number, extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date().toISOString();
  return { id, name, kind: 'claude', harness: 'claude-code', paneId, host: LOCAL_HOST, startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth, maxDepth, ...extra };
}

async function tree(t: test.TestContext): Promise<{ root: Session; a: Session; b: Session }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-patch-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const herdr = await startFakeHerdr();
  const client = new HerdrClient({ socketPath: herdr.socketPath });
  t.after(async () => {
    await herdr.stop();
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const session = (id: string, depth: number, childId?: string, paneId?: string): Session => {
    const record = saveParent(emptyParent('claude-code', id, home, { depth, paneId, ...(childId ? { childId } : {}), ...(depth === 0 ? { maxDepth: 4 } : {}) }));
    const ctx: ToolContext = { client, clientFor: async () => client, parentId: record.id, watcher: new Watcher({ client, parentId: record.id, onEntries: () => {} }) };
    return { ctx, caller: { ...(childId ? { childId } : {}), ...(paneId ? { paneId } : {}) } };
  };
  const root = session('root-session', 0, undefined, 'w1:p0');
  const a = session(A_SESSION, 1, 'child-a', 'w1:pA');
  const b = session(B_SESSION, 2, 'child-b', 'w1:pB');
  upsertChild(root.ctx.parentId, child('child-a', 'orchestrator', 'w1:pA', 1, 2, { cwd: home, session: { kind: 'id', value: A_SESSION } }));
  upsertChild(root.ctx.parentId, child('child-far', 'reviewer-far', 'w1:p9', 1, 2, { host: 'child-box', session: { kind: 'id', value: 'far-session' } }));
  upsertChild(a.ctx.parentId, child('child-b', 'reviewer', 'w1:pB', 2, 2, { cwd: home, session: { kind: 'id', value: B_SESSION } }));
  return { root, a, b };
}

function record(session: Session, childId: string): ChildRecord {
  const found = readParent(session.ctx.parentId)?.children.find((entry) => entry.id === childId);
  assert.ok(found, `no child ${childId} in ${session.ctx.parentId}`);
  return found;
}

const patch = (session: Session, args: Record<string, unknown>): Promise<string> => runBellwetherTool(session.ctx, 'agent_patch', args, session.caller);

test('the tool is listed, served from its feature entry, and named by the spawn brief', () => {
  assert.ok(toolsFor({}).some((tool) => tool.name === 'agent_patch'), 'a session with no parent patches its children and its own paragraph');
  const feature = FEATURES.find((entry) => entry.name === 'agent_patch');
  assert.equal(feature?.kind, 'tool');
  assert.equal(feature?.protocol, 6, 'a new tool name is additive, so no protocol bump');
  assert.equal(feature?.version, '0.1.36');
  const schema = toolSchema('agent_patch') as { properties: Record<string, { type: unknown }>; additionalProperties: boolean };
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties['depth']?.type, ['object', 'integer'], 'depth takes no null: a ceiling never comes down, and a bare number is its levels');
  assert.deepEqual(schema.properties['knowledge']?.type, ['object', 'null']);
  assert.deepEqual(schema.properties['watch']?.type, ['object', 'null']);
  assert.match(KNOWLEDGE_BRIEF_LINE, /agent_patch/);
  const listed = toolsFor({ parent: 'p', child: 'c' }).map((tool) => tool.name);
  for (const old of ['agent_watch', 'agent_grant_depth', 'knowledge_write']) assert.ok(!listed.includes(old), `${old} left the tool list`);
});

test('a parent grants depth to its child through the depth field', async (t) => {
  const { root } = await tree(t);
  const reply = await patch(root, { agent: 'orchestrator', depth: { levels: 2, reason: 'the review fans out' } });
  assert.equal(reply.split('\n')[0], 'orchestrator: depth ceiling raised to 3.');
  assert.match(reply, /Granted: orchestrator may now spawn down to depth 3/);
  assert.equal(record(root, 'child-a').maxDepth, 3);
});

test('a session that patches its own depth or watch is refused, with the field and the actor', async (t) => {
  const { a, b } = await tree(t);
  await assert.rejects(patch(b, { depth: { levels: 1 } }), /^Error: Field depth, from this session about itself: refused\. A ceiling is a parent's grant to a child, and no session with a parent raises its own\. This session has one: .* holds it as .*, and spawned it at .*\. Ask with agent_request_depth.*Nothing changed\.$/s);
  await assert.rejects(patch(b, { agent: 'reviewer', depth: { levels: 1 } }), /Field depth, from this session about itself: refused/, 'its own name patches the session itself');
  await assert.rejects(patch(b, { watch: { stuck_minutes: 1 } }), /^Error: Field watch, from this session about itself: refused\. The watcher reads the thresholds from your parent's record of you/);
  assert.equal(record(a, 'child-b').maxDepth, 2);
  assert.equal(record(a, 'child-b').stuckMs, undefined);
});

test('name, an unknown field and a null depth are refused, and nothing changes', async (t) => {
  const { root } = await tree(t);
  await assert.rejects(patch(root, { agent: 'orchestrator', name: 'boss' }), /^Error: agent_patch has no name field yet\. .*rename-propagation\.md.*Nothing changed\.$/s);
  await assert.rejects(patch(root, { agent: 'orchestrator', colour: 'blue' }), /^Error: agent_patch patches depth, knowledge and watch\. It has no field colour, and nothing changed\.$/);
  await assert.rejects(patch(root, { agent: 'orchestrator', depth: null }), /^Error: Field depth takes an object and not null: a ceiling never comes down, and levels 0 answers an open request by refusing it\. Nothing changed\.$/);
  await assert.rejects(patch(root, { agent: 'nobody', watch: null }), /No child of this session matches "nobody"\. Call agent_list to see them\./);
  assert.equal(record(root, 'child-a').maxDepth, 2);
});

test('every field is checked before any is written', async (t) => {
  const { root } = await tree(t);
  await assert.rejects(patch(root, { agent: 'orchestrator', depth: { levels: 2 }, watch: { stuck_minutes: 'soon' } }), /stuck_minutes as a finite number of minutes/);
  assert.equal(record(root, 'child-a').maxDepth, 2, 'the valid depth field was not applied');
  await assert.rejects(patch(root, { agent: 'orchestrator', depth: { levels: 2 }, knowledge: { ...PARTS, can_answer: 'PR #12 merged, PR #13 open, CI green' } }), /^Error: Field knowledge: refused\. can_answer reads as a status report.* Nothing changed\.$/s);
  assert.equal(record(root, 'child-a').maxDepth, 2);
});

test('watch sets, clears one threshold, and clears both', async (t) => {
  const { root } = await tree(t);
  await patch(root, { agent: 'orchestrator', watch: { stuck_minutes: 2, inactive_minutes: 3 } });
  assert.equal(record(root, 'child-a').stuckMs, 120_000);
  assert.equal(record(root, 'child-a').inactiveMs, 180_000);
  await patch(root, { agent: 'orchestrator', watch: { stuck_minutes: null } });
  assert.equal(record(root, 'child-a').stuckMs, undefined, 'a null threshold restores its default');
  assert.equal(record(root, 'child-a').inactiveMs, 180_000, 'and the other keeps its value');
  await patch(root, { agent: 'orchestrator', watch: { stuck_minutes: 4 } });
  const cleared = await patch(root, { agent: 'orchestrator', watch: null });
  assert.equal(record(root, 'child-a').stuckMs, undefined);
  assert.equal(record(root, 'child-a').inactiveMs, undefined);
  assert.match(cleared, /stuck after 10 min, inactive after 5 min/);
});

test('an empty patch reads the metadata and changes nothing', async (t) => {
  const { root } = await tree(t);
  const before = JSON.stringify(record(root, 'child-a'));
  const reply = await patch(root, { agent: 'orchestrator' });
  assert.match(reply, /^orchestrator \(child child-a\) has:/);
  assert.match(reply, /\ndepth: ceiling 2, at depth 1/);
  assert.match(reply, /\nknowledge: none written/);
  assert.match(reply, /\nwatch: stuck after 10 min, inactive after 5 min/);
  assert.equal(JSON.stringify(record(root, 'child-a')), before);
});

test('knowledge: a session writes its own, a parent writes its child\'s, and null clears it', async (t) => {
  const { a, b } = await tree(t);
  await patch(b, { knowledge: PARTS });
  const key = `claude:${B_SESSION}`;
  assert.equal(store().knowledge(key)?.description?.writtenBy, 'agent');
  await patch(a, { agent: 'reviewer', knowledge: PARTS });
  assert.equal(store().knowledge(key)?.description?.writtenBy, 'parent');
  assert.equal(store().knowledge(key)?.description?.writtenFor, a.ctx.parentId);
  const read = await patch(a, { agent: 'reviewer' });
  assert.match(read, /\nknowledge: written by its parent at .*, four parts, \d+ characters/);
  await patch(b, { knowledge: null });
  const entry = store().knowledge(key);
  assert.ok(entry, 'a clear keeps the entry, so a search still finds the agent');
  assert.equal(entry.description, undefined);
});

test('a child on another machine: watch is allowed, depth goes over the relay, and knowledge is refused by machine', async (t) => {
  const { root } = await tree(t);
  await patch(root, { agent: 'reviewer-far', watch: { inactive_minutes: 2 } });
  assert.equal(record(root, 'child-far').inactiveMs, 120_000, 'the thresholds are on the parent\'s record');
  // This session holds no relay, so the grant cannot reach that machine. test/integration/remote-depth.test.ts crosses it (issue #610).
  await assert.rejects(patch(root, { agent: 'reviewer-far', depth: { levels: 2 } }), /^Error: reviewer-far: field depth failed: Field depth, about reviewer-far on machine child-box: refused, because this daemon holds no relay link to machine child-box\. Nothing changed\.$/);
  assert.equal(record(root, 'child-far').maxDepth, 2);
  await assert.rejects(patch(root, { agent: 'reviewer-far', knowledge: PARTS }), /^Error: Field knowledge, about reviewer-far on machine child-box: refused\. That machine's daemon stores the entry/);
});

test('an adapter from agent_patch\'s release on that calls an old name is refused by name', async (t) => {
  const { root } = await tree(t);
  await assert.rejects(runBellwetherTool(root.ctx, 'agent_watch', { child: 'orchestrator', stuck_minutes: 2 }, root.caller), /^Error: agent_watch left Bellwether in 0\.1\.36: call agent_patch with the watch field, naming the child as agent\. Nothing changed\.$/);
  await assert.rejects(runBellwetherTool(root.ctx, 'agent_grant_depth', { child: 'orchestrator', levels: 1 }, root.caller), /agent_grant_depth left Bellwether in 0\.1\.36: call agent_patch with the depth field/);
  await assert.rejects(runBellwetherTool(root.ctx, 'knowledge_write', PARTS, root.caller), /knowledge_write left Bellwether in 0\.1\.36: call agent_patch with the knowledge field/);
  assert.equal(record(root, 'child-a').stuckMs, undefined);
});

test('an older adapter\'s call to an old name runs as the patch, with its old meaning', async (t) => {
  const { root, a, b } = await tree(t);
  const old = async (session: Session, name: string, args: Record<string, unknown>): Promise<string> => {
    const call = translateCall(name, args, '0.1.35');
    assert.equal(call.tool, 'agent_patch');
    return runBellwetherTool(session.ctx, call.tool, call.args, session.caller);
  };
  await old(root, 'agent_watch', { child: 'orchestrator', stuck_minutes: 2 });
  assert.equal(record(root, 'child-a').stuckMs, 120_000);
  await old(root, 'agent_watch', { child: 'orchestrator', stuck_minutes: null, inactive_minutes: 3 });
  assert.equal(record(root, 'child-a').stuckMs, 120_000, 'a null on the old agent_watch still keeps the threshold');
  assert.equal(record(root, 'child-a').inactiveMs, 180_000);
  assert.match(await old(root, 'agent_watch', { child: 'orchestrator' }), /orchestrator is watched with stuck after 2 min, inactive after 3 min\. Nothing changed/);
  assert.match(await old(root, 'agent_grant_depth', { child: 'orchestrator', levels: 2 }), /Granted: orchestrator may now spawn down to depth 3/);
  await old(b, 'knowledge_write', PARTS);
  assert.equal(store().knowledge(`claude:${B_SESSION}`)?.description?.writtenBy, 'agent');
  await old(a, 'knowledge_write', { ...PARTS, child: 'reviewer' });
  assert.equal(store().knowledge(`claude:${B_SESSION}`)?.description?.writtenBy, 'parent');
  assert.deepEqual(translateCall('agent_watch', { child: 'x' }, '0.1.36'), { tool: 'agent_watch', args: { child: 'x' } }, 'an adapter of the release passes the name through, to its refusal');
  assert.deepEqual(translateCall('agent_list', {}, '0.1.20'), { tool: 'agent_list', args: {} }, 'every other name passes through');
});
