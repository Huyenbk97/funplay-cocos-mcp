'use strict';

const MAX_OPERATIONS = 100;
const ID_PATTERN = /^[A-Za-z_][\w-]{0,63}$/;

// Only scene edits. Each entry runs the existing tool of the same name.
const CREATE_OPERATIONS = Object.freeze([
  'create_node', 'create_canvas', 'create_label', 'create_button', 'create_sprite', 'create_camera', 'create_prefab_instance',
]);
const EDIT_OPERATIONS = Object.freeze([
  'set_node_transform', 'delete_node', 'add_component', 'remove_component', 'set_component_property',
  'reset_component_property', 'set_camera_properties', 'add_animation_clip', 'bind_button_click_event',
]);
const BATCH_OPERATIONS = Object.freeze([...CREATE_OPERATIONS, ...EDIT_OPERATIONS]);

// '$id' stands for a node made earlier in the batch. It is passed on as a uuid,
// because two nodes can share one path.
const REFERENCE_FIELDS = Object.freeze({
  path: ['uuid', 'path'], uuid: ['uuid', 'path'],
  parentPath: ['parentUuid', 'parentPath'], parentUuid: ['parentUuid', 'parentPath'],
  targetPath: ['targetUuid', 'targetPath'], targetUuid: ['targetUuid', 'targetPath'],
});

function parseReference(value) {
  if (typeof value !== 'string' || !value.startsWith('$')) return null;
  const slash = value.indexOf('/');
  return slash < 0
    ? { id: value.slice(1), rest: '' }
    : { id: value.slice(1, slash), rest: value.slice(slash) };
}

function createdNode(result) {
  const node = result && result.node && typeof result.node === 'object' ? result.node : result || {};
  return { uuid: String(result && result.uuid || node.uuid || ''), path: String(result && result.path || node.path || '') };
}

function checkFieldType(schema, value) {
  if (!schema || !schema.type) return true;
  if (schema.type === 'integer') return Number.isInteger(value);
  if (schema.type === 'array') return Array.isArray(value);
  if (schema.type === 'object') return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  return typeof value === schema.type;
}

// Find every mistake that is visible without touching the scene, so a typo in
// operation 20 does not leave the first 19 behind.
function prepareOperations(operations, getTool) {
  if (!Array.isArray(operations) || !operations.length) throw new Error('operations must be a non-empty array.');
  if (operations.length > MAX_OPERATIONS) throw new Error(`At most ${MAX_OPERATIONS} operations are allowed in one batch.`);

  const errors = [];
  const ids = new Set();
  const prepared = operations.map((operation, index) => {
    const fail = (message) => { errors.push(`#${index}: ${message}`); };
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
      fail('must be an object with tool and args.');
      return null;
    }
    const name = String(operation.tool || '');
    if (!BATCH_OPERATIONS.includes(name)) {
      fail(`'${name}' cannot run in a batch. Allowed: ${BATCH_OPERATIONS.join(', ')}.`);
      return null;
    }
    let tool;
    try {
      tool = getTool(name);
    } catch (error) {
      fail(error.message);
      return null;
    }

    const args = operation.args === undefined ? {} : operation.args;
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      fail('args must be an object.');
      return null;
    }
    const input = { ...args };
    if (name === 'set_component_property' && 'value' in input) {
      if ('valueJson' in input) fail('use only one of value and valueJson.');
      if (input.value === undefined) fail('value is missing.');
      else input.valueJson = JSON.stringify(input.value);
      delete input.value;
    }

    const { properties, required = [] } = tool.inputSchema;
    for (const [key, value] of Object.entries(input)) {
      const known = properties[key] || (key === 'parentUuid' && properties.parentPath);
      if (!known) fail(`${name} has no argument '${key}'. Allowed: ${Object.keys(properties).join(', ')}.`);
      else if (!checkFieldType(known, value)) fail(`${name}.${key} must be of type ${known.type}.`);
      const reference = REFERENCE_FIELDS[key] && parseReference(value);
      if (reference && !ids.has(reference.id)) fail(`'${value}' does not name an earlier create operation with that id.`);
    }
    for (const key of required) {
      if (input[key] === undefined || input[key] === null || input[key] === '') fail(`${name} needs '${key}'.`);
    }

    const id = operation.id;
    if (id !== undefined) {
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) fail('id must start with a letter and use letters, digits, _ or -.');
      else if (!CREATE_OPERATIONS.includes(name)) fail('id is only for operations that create a node.');
      else if (ids.has(id)) fail(`id '${id}' is used twice.`);
      else ids.add(id);
    }
    return { index, name, id, input, handler: tool.handler };
  });

  if (errors.length) throw new Error(`Nothing was changed. Fix the batch first:\n${errors.slice(0, 20).join('\n')}`);
  return prepared;
}

function resolveReferences(input, nodes) {
  const resolved = { ...input };
  for (const [key, [uuidKey, pathKey]] of Object.entries(REFERENCE_FIELDS)) {
    const reference = parseReference(input[key]);
    if (!reference) continue;
    const node = nodes.get(reference.id);
    if (!node) throw new Error(`'${input[key]}' was not created, because its operation failed.`);
    delete resolved[key];
    if (reference.rest) resolved[pathKey] = node.path + reference.rest;
    else resolved[uuidKey] = node.uuid;
  }
  return resolved;
}

async function runSceneBatch({ operations, onError = 'rollback' }, { getTool, sceneBridge }) {
  if (!['rollback', 'stop', 'continue'].includes(onError)) throw new Error("onError must be 'rollback', 'stop' or 'continue'.");
  const prepared = prepareOperations(operations, getTool);
  const nodes = new Map();
  const created = [];
  const results = [];
  const failures = [];
  const otherEdits = [];

  for (const { index, name, id, input, handler } of prepared) {
    try {
      const args = resolveReferences(input, nodes);
      const result = await handler(args, {});
      const entry = { index, tool: name };
      if (CREATE_OPERATIONS.includes(name)) {
        const node = createdNode(result);
        if (node.uuid) created.push(node.uuid);
        if (id) {
          nodes.set(id, node);
          entry.id = id;
        }
        Object.assign(entry, node);
      } else if (result && result.duplicate) {
        entry.duplicate = true;
      }
      const targetsNewNode = Boolean(parseReference(input.path) || parseReference(input.uuid));
      if (EDIT_OPERATIONS.includes(name) && !targetsNewNode) otherEdits.push(entry);
      results.push(entry);
    } catch (error) {
      failures.push({ index, tool: name, ...(id ? { id } : {}), error: error.message });
      if (onError !== 'continue') break;
    }
  }

  const total = prepared.length;
  if (!failures.length) {
    return { ok: true, total, succeeded: results.length, results, summary: `Ran ${total} scene operations.` };
  }
  if (onError === 'continue') {
    return {
      ok: false, total, succeeded: results.length, failed: failures.length, results, failures,
      summary: `${failures.length} of ${total} scene operations failed. The others were applied.`,
    };
  }

  const outcome = { total, failures, notRun: total - results.length - failures.length };
  let state = `${results.length} earlier operations stay applied.`;
  if (onError === 'rollback') {
    const notRemoved = [];
    for (const uuid of created.slice().reverse()) {
      try {
        await sceneBridge.call('deleteNode', { uuid });
      } catch (error) {
        // A later delete_node in the same batch may already have removed it.
        const stillThere = await sceneBridge.call('inspectNode', { uuid }).then(() => true, () => false);
        if (stillThere) notRemoved.push(uuid);
      }
    }
    outcome.removedNodes = created.length - notRemoved.length;
    if (notRemoved.length) outcome.notRemoved = notRemoved;
    if (otherEdits.length) outcome.editsNotReverted = otherEdits;
    state = `Removed ${outcome.removedNodes} of ${created.length} nodes that this batch created.`;
    if (otherEdits.length) state += ` Not reverted: ${otherEdits.length} edits of nodes that were not addressed by a batch id.`;
  } else {
    outcome.results = results;
  }

  const [failure] = failures;
  const error = new Error(`Operation #${failure.index} (${failure.tool}) failed: ${failure.error} ${state}`);
  // The registry adds these fields to the structured error result.
  error.inputOutcome = outcome;
  throw error;
}

function createSceneBatchTools({ createSchema, getTool, sceneBridge }) {
  return [
    {
      name: 'run_scene_batch',
      profile: 'core',
      category: 'scene',
      description: `[primary] Run up to ${MAX_OPERATIONS} scene edits in one call, in order. Use it to build UI or change many nodes. Each operation is {tool, args, id?}, where args are those of the named tool. Tools: ${BATCH_OPERATIONS.join(', ')}. Give a create operation an id, then use "$id" as parentPath, path or targetPath later; "$id/Label" is a child of it. create_label, create_button and create_sprite take name, parentPath, position {x,y,z}, width, height; label and button also take text and fontSize. create_prefab_instance takes prefabUuid, parentPath and name; move it with set_node_transform. set_component_property takes componentName, propertyPath and value. All operations are checked before the first one runs. Does not save the scene.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      inputSchema: createSchema(
        {
          operations: {
            type: 'array',
            description: 'Example: [{"tool":"create_node","id":"panel","args":{"name":"Panel","parentPath":"Canvas"}},{"tool":"create_label","args":{"name":"Title","parentPath":"$panel","text":"Win"}}]',
            items: {
              type: 'object',
              properties: {
                tool: { type: 'string', enum: BATCH_OPERATIONS.slice() },
                args: { type: 'object', description: 'Arguments of that tool.' },
                id: { type: 'string', description: 'Name for the created node, used later as "$id".' },
              },
              required: ['tool', 'args'],
            },
          },
          onError: {
            type: 'string', enum: ['rollback', 'stop', 'continue'],
            description: 'Default rollback: stop and delete the nodes this batch created; edits and deletions of older nodes are not reverted. stop keeps what was done. continue runs the rest.',
          },
        },
        ['operations']
      ),
      handler: async (args) => await runSceneBatch(args, { getTool, sceneBridge }),
    },
  ];
}

module.exports = { BATCH_OPERATIONS, createSceneBatchTools, runSceneBatch };
