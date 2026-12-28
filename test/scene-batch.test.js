'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createToolRegistry } = require('../lib/tool-registry');
const { BATCH_OPERATIONS } = require('../lib/tools/scene-batch');

function setup(t, { config = {}, fail = {} } = {}) {
  const previous = Object.getOwnPropertyDescriptor(global, 'Editor');
  delete global.Editor;
  t.after(() => { if (previous) Object.defineProperty(global, 'Editor', previous); });
  const calls = [];
  let id = 0;
  const registry = createToolRegistry({
    getRuntimeContext: () => ({ config: { toolProfile: 'core', ...config }, projectPath: '/tmp/project' }),
    interactionLog: { add() {} },
    sceneBridge: {
      call: async (method, payload) => {
        calls.push([method, payload]);
        if (fail[method]) throw new Error(fail[method]);
        if (method.startsWith('create')) {
          id += 1;
          return { created: true, uuid: `u${id}`, path: `Canvas/${payload.name}` };
        }
        return { updated: true };
      },
    },
  });
  return { calls, run: async (args) => (await registry.callToolDetailed('run_scene_batch', args)).value.data };
}

test('a batch passes the uuid of earlier nodes to later operations', async (t) => {
  const { calls, run } = setup(t);
  const result = await run({ operations: [
    { tool: 'create_node', id: 'panel', args: { name: 'Panel', parentPath: 'Canvas' } },
    { tool: 'create_button', id: 'ok', args: { name: 'OK', parentPath: '$panel', text: 'OK' } },
    { tool: 'set_component_property', args: { path: '$ok/Label', componentName: 'Label', propertyPath: 'string', value: '$5' } },
    { tool: 'bind_button_click_event', args: { path: '$ok', targetPath: '$panel', componentName: 'Popup', handler: 'close' } },
  ] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map((item) => item.uuid), ['u1', 'u2', undefined, undefined]);
  assert.deepEqual(calls[1], ['createButton', { name: 'OK', text: 'OK', parentUuid: 'u1' }]);
  assert.equal(calls[2][1].path, 'Canvas/OK/Label');
  assert.equal(calls[2][1].value, '$5');
  assert.equal(calls[3][1].uuid, 'u2');
  assert.equal(calls[3][1].targetUuid, 'u1');
});

test('a batch reports every mistake before it changes the scene', async (t) => {
  const { calls, run } = setup(t);
  await assert.rejects(run({ operations: [
    { tool: 'create_node', id: 'a', args: { name: 'A' } },
    { tool: 'create_label', args: { nme: 'B', fontSize: '20' } },
    { tool: 'delete_node', args: { path: '$missing' } },
    { tool: 'add_component', args: { path: '$a' } },
    { tool: 'execute_javascript', args: {} },
    { tool: 'create_node', id: 'a', args: { name: 'C' } },
  ] }), (error) => {
    for (const text of ["no argument 'nme'", 'fontSize must be of type number', "'$missing'", "needs 'componentName'", "'execute_javascript' cannot run", "'a' is used twice"]) {
      assert.ok(error.message.includes(text), text);
    }
    return true;
  });
  assert.deepEqual(calls, []);
});

test('a failed batch removes the nodes it created and names the edits that stay', async (t) => {
  const { calls, run } = setup(t, { fail: { addComponent: 'Component class not found: Foo' } });
  const operations = [
    { tool: 'create_node', id: 'a', args: { name: 'A' } },
    { tool: 'create_node', args: { name: 'B', parentPath: '$a' } },
    { tool: 'set_node_transform', args: { path: '$a', active: false } },
    { tool: 'set_node_transform', args: { path: 'Canvas/Old', active: false } },
    { tool: 'add_component', args: { path: '$a', componentName: 'Foo' } },
    { tool: 'create_node', args: { name: 'Never' } },
  ];
  await assert.rejects(run({ operations }), (error) => {
    const { data } = error.toolEnvelope;
    assert.equal(data.removedNodes, 2);
    assert.equal(data.notRun, 1);
    assert.deepEqual(data.editsNotReverted.map((item) => item.index), [3]);
    return /Operation #4 \(add_component\).*Foo/.test(error.message);
  });
  assert.deepEqual(calls.filter(([method]) => method === 'deleteNode').map(([, payload]) => payload.uuid), ['u2', 'u1']);

  calls.length = 0;
  await assert.rejects(run({ operations, onError: 'stop' }), (error) => error.toolEnvelope.data.results.length === 4);
  assert.equal(calls.some(([method]) => method === 'deleteNode'), false);

  const result = await run({ operations, onError: 'continue' });
  assert.deepEqual([result.ok, result.succeeded, result.failed], [false, 5, 1]);
});

test('continue does not run an operation whose node was never created', async (t) => {
  const { calls, run } = setup(t, { fail: { createLabel: 'no font' } });
  const result = await run({ onError: 'continue', operations: [
    { tool: 'create_label', id: 'x', args: { name: 'X' } },
    { tool: 'delete_node', args: { path: '$x' } },
  ] });
  assert.equal(result.failed, 2);
  assert.equal(calls.length, 1);
});

test('a batch cannot use a tool that the user turned off', async (t) => {
  const { calls, run } = setup(t, { config: { disabledTools: ['delete_node'], disabledToolCategories: ['components'] } });
  for (const operation of [{ tool: 'delete_node', args: { path: 'A' } }, { tool: 'add_component', args: { path: 'A', componentName: 'B' } }]) {
    await assert.rejects(run({ operations: [operation] }), /disabled in Tool Exposure/);
  }
  assert.deepEqual(calls, []);
});

test('every batch operation is a real tool', () => {
  const registry = createToolRegistry({ getRuntimeContext: () => ({ config: { toolProfile: 'full' } }), interactionLog: { add() {} }, sceneBridge: {} });
  const names = registry.listTools().map((tool) => tool.name);
  assert.deepEqual(BATCH_OPERATIONS.filter((name) => !names.includes(name)), []);
});
