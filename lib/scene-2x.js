'use strict';

// Scene-process helpers for Cocos Creator 2.4.x. scene.js loads this file on both
// engine generations; every function below is only called when the 2.x engine runs.

const SCENE_METHOD_ERROR = '__mcp_scene_method_error';
const HIDE_IN_HIERARCHY = 1 << 10;
const DEFAULT_SPRITE_URL = 'db://internal/image/default_sprite_splash.png/default_sprite_splash';

const CAMERA_FIELDS = Object.freeze({
  priority: 'depth',
  visibility: 'cullingMask',
  clearFlags: 'clearFlags',
  orthoHeight: 'orthoSize',
  fov: 'fov',
  near: 'nearClip',
  far: 'farClip',
});

// How each scene method is recorded in the editor's undo list. Recording is also
// what marks the scene as modified, so Creator offers to save it.
const UNDO_KINDS = Object.freeze({
  setNodeTransform: 'node',
  setComponentProperty: 'node',
  resetComponentProperty: 'node',
  setCameraProperties: 'node',
  bindButtonClickEvent: 'node',
  addAnimationClip: 'node',
  addComponent: 'node',
  removeComponent: 'remove-component',
  deleteNode: 'delete',
  createNode: 'create',
  createCanvas: 'create',
  createLabel: 'create',
  createButton: 'create',
  createSprite: 'create',
  createCamera: 'create',
  instantiatePrefab: 'create',
});

function isEditorOnlyNode(node) {
  return Boolean(node && (node._objFlags & HIDE_IN_HIERARCHY));
}

function getSceneEditor() {
  return typeof _Scene !== 'undefined' ? _Scene : null; // eslint-disable-line no-undef
}

function getClassAttributes(cc, target, key) {
  const attr = cc.Class && typeof cc.Class.attr === 'function' ? cc.Class.attr(target.constructor, key) : null;
  return attr || {};
}

function isChildClass(cc, Ctor, Base) {
  if (!Ctor || !Base) return false;
  if (Ctor === Base) return true;
  return Boolean(cc.js && typeof cc.js.isChildClassOf === 'function' && cc.js.isChildClassOf(Ctor, Base));
}

function resolveAssetUuid(value) {
  const raw = typeof value === 'string' ? value : value && (value.uuid || value.__uuid__ || value.assetUuid || value.url);
  const target = String(raw || '').trim();
  if (!target.startsWith('db://')) return target;
  const database = global.Editor && Editor.assetdb && (Editor.assetdb.remote || Editor.assetdb);
  const uuid = database && typeof database.urlToUuid === 'function' ? database.urlToUuid(target) : '';
  if (!uuid) throw new Error(`Asset not found: ${target}`);
  return uuid;
}

function createScene2x(cc, helpers) {
  const { findComponent, findNode, getNodeComponents, getNodePath, loadAssetByUuid, parseColor } = helpers;

  function mergeValueType(current, value) {
    if (cc.Color && current instanceof cc.Color) {
      return typeof value === 'string'
        ? parseColor(value, current)
        : new cc.Color(value.r ?? current.r, value.g ?? current.g, value.b ?? current.b, value.a ?? current.a);
    }
    if (typeof value !== 'object') throw new Error('An object with the fields to change is required for this property.');
    const next = current.clone();
    for (const key of Object.keys(value)) {
      if (!(key in next)) throw new Error(`Unknown field '${key}' for this property.`);
      const number = Number(value[key]);
      if (!Number.isFinite(number)) throw new Error(`Field '${key}' must be a finite number.`);
      next[key] = number;
    }
    return next;
  }

  // Turn JSON into the engine object that the property holds.
  async function coerceValue(target, key, value) {
    if (value === null || value === undefined) return value;
    const current = target[key];
    if (cc.ValueType && current instanceof cc.ValueType) return mergeValueType(current, value);

    const Ctor = getClassAttributes(cc, target, key).ctor;
    if (Array.isArray(value)) {
      const items = [];
      for (const item of value) items.push(await coerceReference(Ctor, key, item));
      return items;
    }
    return await coerceReference(Ctor, key, value);
  }

  async function coerceReference(Ctor, key, value) {
    if (value === null || typeof Ctor !== 'function') return value;
    if (isChildClass(cc, Ctor, cc.Asset)) {
      const asset = await loadAssetByUuid(resolveAssetUuid(value));
      if (!(asset instanceof Ctor)) {
        const expected = cc.js.getClassName(Ctor);
        const hint = expected === 'cc.SpriteFrame' ? ' Use the sprite-frame sub-asset, for example db://assets/ui/icon.png/icon.' : '';
        throw new Error(`Property '${key}' needs a ${expected}, got ${asset ? cc.js.getClassName(asset) : 'nothing'}.${hint}`);
      }
      return asset;
    }
    const isNode = isChildClass(cc, Ctor, cc._BaseNode || cc.Node);
    const isComponent = isChildClass(cc, Ctor, cc.Component);
    if (!isNode && !isComponent) return value;
    const node = findNode(typeof value === 'string' ? { uuid: value, path: value } : value);
    if (!node) throw new Error(`Node for property '${key}' was not found.`);
    if (isNode) return node;
    const component = node.getComponent(Ctor);
    if (!component) throw new Error(`Node '${getNodePath(node)}' has no ${cc.js.getClassName(Ctor)} for property '${key}'.`);
    return component;
  }

  async function setProperty(component, propertyPath, value) {
    const segments = String(propertyPath || '').split('.').map((item) => item.trim()).filter(Boolean);
    if (!segments.length) throw new Error('propertyPath is required.');
    const owners = [component];
    for (const segment of segments.slice(0, -1)) {
      const next = owners[owners.length - 1][segment];
      if (next == null || typeof next !== 'object') throw new Error(`Property path not found: ${propertyPath}`);
      owners.push(next);
    }
    let owner = owners[owners.length - 1];
    const key = segments[segments.length - 1];
    if (!(key in owner)) throw new Error(`Property not found: ${propertyPath}`);

    if (cc.ValueType && owner instanceof cc.ValueType && owners.length > 1) {
      // Getters such as node.color return a copy, so assign the whole value back.
      owner = owners[owners.length - 2];
      owner[segments[segments.length - 2]] = mergeValueType(owner[segments[segments.length - 2]], { [key]: value });
      return;
    }
    owner[key] = await coerceValue(owner, key, value);
  }

  function resetProperty(component, propertyPath) {
    const key = String(propertyPath || '').trim();
    if (!key) throw new Error('propertyPath is required.');
    if (key.includes('.')) throw new Error('Only top-level properties can be reset in Cocos Creator 2.x.');
    for (const candidate of [key, `_${key}`, `_N$${key}`]) {
      const attributes = getClassAttributes(cc, component, candidate);
      if (!('default' in attributes)) continue;
      let value = attributes.default;
      if (typeof value === 'function') value = value();
      if (value && typeof value.clone === 'function') value = value.clone();
      else if (Array.isArray(value)) value = value.slice();
      // Assign through the public property so its setter updates the rendering.
      component[key] = value;
      return;
    }
    throw new Error(`Property '${key}' has no declared default. Use set_component_property with an explicit value.`);
  }

  function describeReference(value) {
    if (cc.Asset && value instanceof cc.Asset) {
      return { type: cc.js.getClassName(value), name: value.name || '', uuid: value._uuid || '' };
    }
    if (cc.Component && value instanceof cc.Component) {
      return { type: cc.js.getClassName(value), node: value.node ? getNodePath(value.node) : '', uuid: value.uuid || '' };
    }
    return null;
  }

  function componentData(component, plain) {
    const names = component.constructor && component.constructor.__props__;
    if (!Array.isArray(names)) return plain(component);
    const data = {};
    for (const name of names) {
      if (name.startsWith('_') || name === 'node' || name === 'name') continue;
      if (getClassAttributes(cc, component, name).visible === false) continue;
      try {
        data[name] = plain(component[name]);
      } catch (error) {
        data[name] = `[Unserializable: ${error.message}]`;
      }
    }
    return data;
  }

  function cameraSummary(camera) {
    return {
      node: camera.node ? getNodePath(camera.node) : '',
      uuid: camera.node ? camera.node.uuid : '',
      enabled: Boolean(camera.enabled),
      priority: camera.depth,
      projection: camera.ortho === false ? 1 : 0,
      visibility: camera.cullingMask,
      clearFlags: camera.clearFlags,
      orthoHeight: camera.orthoSize,
      zoomRatio: camera.zoomRatio,
      fov: camera.fov,
      near: camera.nearClip,
      far: camera.farClip,
    };
  }

  function configureCamera(camera, options) {
    for (const [name, field] of Object.entries(CAMERA_FIELDS)) {
      if (options[name] !== undefined) camera[field] = options[name];
    }
    if (options.projection !== undefined) {
      // 3.x numbering: 0 is orthographic and 1 is perspective.
      camera.ortho = Number(options.projection) !== 1;
    }
    if (options.orthoHeight !== undefined) camera.alignWithScreen = false;
  }

  function animationClips(animation) {
    const clips = typeof animation.getClips === 'function' ? animation.getClips() : animation._clips;
    return Array.isArray(clips) ? clips.filter(Boolean) : [];
  }

  function assertNoCanvas(nodes) {
    const existing = nodes.find((node) => node.getComponent(cc.Canvas));
    if (existing) {
      throw new Error(`Cocos Creator 2.x allows one Canvas in a scene, and '${getNodePath(existing)}' already has it. Create the UI under that node.`);
    }
  }

  async function applyDefaultSpriteFrame(sprite) {
    // A Sprite without a frame draws nothing. Use the white frame of the editor's own Splash node.
    try {
      sprite.spriteFrame = await loadAssetByUuid(resolveAssetUuid(DEFAULT_SPRITE_URL));
      return true;
    } catch (_error) {
      return false;
    }
  }

  function useCustomSize(sprite) {
    // The default TRIMMED mode replaces the requested size with the size of the image.
    if (cc.Sprite && cc.Sprite.SizeMode) sprite.sizeMode = cc.Sprite.SizeMode.CUSTOM;
  }

  function serializePrefab(node, options, serialize) {
    const editor = getSceneEditor();
    const utils = editor && editor.PrefabUtils;
    if (!utils || typeof utils.linkPrefab !== 'function' || typeof utils.getDumpableNode !== 'function') {
      throw new Error('The Cocos Creator 2.x prefab tools are unavailable. Open the Scene panel and retry.');
    }
    // createPrefabFrom() would link the source node to an asset that is not saved yet.
    // Link a copy instead, so that the source scene stays as it is.
    const copy = cc.instantiate(node);
    let dumped = null;
    try {
      if (options.rootName) copy.name = String(options.rootName);
      const prefab = new cc.Prefab();
      if (typeof options.prefabName === 'string') prefab.name = options.prefabName;
      utils.linkPrefab(prefab, copy, copy);
      dumped = utils.getDumpableNode(copy);
      prefab.data = dumped;
      const serialized = serialize(prefab);
      const content = typeof serialized === 'string' ? serialized : JSON.stringify(serialized, null, 2);
      JSON.parse(content);
      return { content, rootName: dumped.name };
    } finally {
      for (const item of [dumped, copy]) {
        if (item && typeof item.destroy === 'function') item.destroy();
      }
    }
  }

  function repaint() {
    if (cc.engine && typeof cc.engine.repaintInEditMode === 'function') cc.engine.repaintInEditMode();
  }

  function withUndo(methodName, handler) {
    const kind = UNDO_KINDS[methodName];
    if (!kind) return handler;
    return async (options = {}) => {
      const editor = getSceneEditor();
      const undo = editor && editor.Undo;
      if (!undo || typeof undo.commit !== 'function') return await handler(options);

      const label = `MCP ${methodName}`;
      const node = kind === 'create' ? null : findNode(options);
      const before = node ? getNodeComponents(node).slice() : [];
      if (node && kind === 'node') undo.recordNode(node.uuid, label);
      if (node && kind === 'delete') undo.recordDeleteNode(node.uuid, label);
      try {
        if (node && kind === 'remove-component') {
          const component = findComponent(node, options);
          if (component) undo.recordRemoveComponent(node.uuid, component, before.indexOf(component), label);
        }
        const result = await handler(options);
        if (kind === 'create') {
          const uuid = result && (result.uuid || (result.node && result.node.uuid));
          if (uuid) undo.recordCreateNode(uuid, label);
        } else if (kind === 'node' && node) {
          getNodeComponents(node).forEach((component, index) => {
            if (!before.includes(component)) undo.recordAddComponent(node.uuid, component, index, label);
          });
        }
        undo.commit();
        repaint();
        return result;
      } catch (error) {
        if (typeof undo.cancel === 'function') undo.cancel();
        throw error;
      }
    };
  }

  return {
    animationClips,
    applyDefaultSpriteFrame,
    assertNoCanvas,
    cameraSummary,
    componentData,
    configureCamera,
    describeReference,
    resetProperty,
    serializePrefab,
    setProperty,
    useCustomSize,
    withUndo,
  };
}

module.exports = { SCENE_METHOD_ERROR, UNDO_KINDS, createScene2x, isEditorOnlyNode, resolveAssetUuid };
