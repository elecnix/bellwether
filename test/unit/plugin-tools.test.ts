// Tier 1: the one rule for a plugin tool's name and schema
// (docs/design/watch-plugins.md, "Declaring and naming a tool").
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkNamespace, checkSchema, checkTools, pluginToolName, splitToolName, TOOL_NAME_MAX } from '../../src/core/plugin-tools.ts';
import { WatchRefused } from '../../src/core/watch-plugins.ts';

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof WatchRefused, String(error));
    return error.message;
  }
  return 'accepted';
};

const schema = { type: 'object', properties: { text: { type: 'string', maxLength: 200 } }, required: ['text'], additionalProperties: false };

test('a tool goes by its namespace, the alias when there is one, two underscores and its own name', () => {
  assert.equal(pluginToolName({ name: 'example-inbox' }, 'card_post'), 'example-inbox__card_post');
  assert.equal(pluginToolName({ name: 'example-a-very-long-plugin-name', alias: 'exi' }, 'card_post'), 'exi__card_post');
  assert.deepEqual(splitToolName('exi__card_post'), { namespace: 'exi', tool: 'card_post' });
  assert.equal(splitToolName('agent_spawn'), undefined);
  assert.equal(splitToolName('__x'), undefined);
});

test('the whole name stays at 64 characters, and an alias lets a long plugin name fit', () => {
  const tool = 't'.repeat(48);
  const long = { name: 'example-plugin-with-a-long-name' };
  assert.match(refusal(() => checkTools(long, { [tool]: { description: 'd', schema } })), new RegExp(`over the ${TOOL_NAME_MAX} the harnesses take\\. Shorten the tool, or give plugin example-plugin-with-a-long-name a shorter alias\\.`));
  assert.deepEqual(checkTools({ ...long, alias: 'exl' }, { [tool]: { description: 'd', schema } }).map((entry) => entry.name), [`exl__${tool}`]);
  assert.match(refusal(() => checkTools({ name: 'example' }, { 'Card.Post': { description: 'd', schema } })), /is not 1 to 48 characters/);
  assert.match(refusal(() => checkTools({ name: 'example' }, { [`${tool}x`]: { description: 'd', schema } })), /is not 1 to 48 characters/);
});

test('a namespace refuses a built-in prefix, a taken name, and a malformed alias', () => {
  assert.match(refusal(() => checkNamespace({ name: 'agent' })), /takes the prefix agent_ of Bellwether's own tools/);
  assert.match(refusal(() => checkNamespace({ name: 'example', alias: 'watch' })), /prefix watch_/);
  assert.equal(refusal(() => checkNamespace({ name: 'agents' })), 'accepted', 'a name that only starts with a stem is its own');
  assert.match(refusal(() => checkNamespace({ name: 'example' }, new Set(['example']))), /belongs to another registered plugin\. Give this one an alias\./);
  assert.match(refusal(() => checkNamespace({ name: 'example', alias: 'Has_Upper' })), /is not 1 to 32 characters/);
  assert.match(refusal(() => checkNamespace({ name: 'example', alias: 'x'.repeat(33) })), /is not 1 to 32 characters/);
});

test('a schema is an object that names every field, bounds every string, and nests at most four deep', () => {
  checkSchema(schema, 'example__ok');
  assert.match(refusal(() => checkSchema({ type: 'object', properties: {} }, 'example__open')), /additionalProperties: false/);
  assert.match(refusal(() => checkSchema({ type: 'object', additionalProperties: false, properties: { text: { type: 'string' } } }, 'example__unbounded')), /args\.text has none/);
  const deep = { type: 'object', additionalProperties: false, properties: { a: { type: 'object', additionalProperties: false, properties: { b: { type: 'object', additionalProperties: false, properties: { c: { type: 'object', additionalProperties: false, properties: { d: { type: 'boolean' } } } } } } } } };
  assert.match(refusal(() => checkSchema(deep, 'example__deep')), /deeper than 4 levels at args\.a\.b\.c\.d/);
  assert.match(refusal(() => checkSchema({ type: 'string', maxLength: 3 }, 'example__top')), /JSON Schema of type object/);
  assert.match(refusal(() => checkTools({ name: 'example' }, { slow: { description: 'd', schema, timeoutSeconds: 120 } })), /timeoutSeconds above 0 and at most 60/);
});
