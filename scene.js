'use strict';

const hostGlobal = typeof globalThis === 'undefined' ? global : globalThis;
if (hostGlobal.Editor && Editor.App && Editor.App.path) {
  module.paths.push(Editor.App.path + '/node_modules');
}

let cc;
try {
  cc = require('cc');
} catch (_error) {
  cc = hostGlobal.cc || (typeof window !== 'undefined' ? window.cc : null);
}
if (!cc) {
  throw new Error('Cocos engine module (cc) is unavailable in this scene context.');
}

const { attachPrefabMetadata, normalizePrefabNodeLayers } = require('./lib/prefab-metadata');
const { captureScriptExecution } = require('./lib/script-execution');
const { SCENE_METHOD_ERROR, createScene2x, isEditorOnlyNode } = require('./lib/scene-2x');

const {
  Node,
  director,
  Vec3,
  Quat,
  Color,
  assetManager,
  instantiate,
  Prefab,
  Scene,
  SceneAsset,
  js,
  Component,
  EventHandler,
  Canvas,
  UITransform,
  Label,
  Sprite,
  Button,
  Widget,
  Camera,
  Animation,
  AnimationClip,
} = cc;
const IS_COCOS_2X = !UITransform;
const scene2x = IS_COCOS_2X
  ? createScene2x(cc, { findComponent, findNode, getNodeComponents, getNodePath, loadAssetByUuid, parseColor })
  : null;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function callPreviewRuntimeTool(name) {
  // Keep legacy scene-script entrypoints, but route them back to the editor's
  // Game View controller rather than pausing this edit-scene director.
  let output;
  if (hostGlobal.Editor && Editor.Message && typeof Editor.Message.request === 'function') {
    output = await Editor.Message.request('funplay-cocos-mcp', 'call-tool', name, {});
  } else if (hostGlobal.Editor && Editor.Ipc && typeof Editor.Ipc.sendToMain === 'function') {
    output = await new Promise((resolve, reject) => {
      Editor.Ipc.sendToMain('funplay-cocos-mcp:call-tool', name, {}, (error, res) => {
        if (error) reject(error instanceof Error ? error : new Error(String(error)));
        else resolve(res);
      });
    });
  } else {
    throw new Error('Editor IPC bridge is unavailable in the scene process.');
  }
  const result = typeof output === 'string' ? JSON.parse(output) : output;
  if (!result || result.ok !== true) {
    throw new Error((result && result.summary) || `Preview tool '${name}' failed.`);
  }
  return result.data;
}

function getScene() {
  const scene = director.getScene();
  if (!scene) {
    throw new Error('No active scene is loaded.');
  }
  return scene;
}

function summarizeScene(scene) {
  return {
    sceneName: scene.name,
    uuid: scene.uuid,
    childCount: getChildren(scene).length,
  };
}

// Creator keeps helper nodes such as 'Editor Scene Background' in the scene.
function getChildren(node) {
  return node.children.filter((child) => !isEditorOnlyNode(child));
}

function getNodeComponents(node) {
  if (!node) {
    return [];
  }
  if (Array.isArray(node.components)) {
    return node.components;
  }
  if (Array.isArray(node._components)) {
    return node._components;
  }
  return [];
}

// Creator 2.x compiles cc.Sprite to a class named cc_Sprite. Report 'Sprite' on both generations.
function getComponentName(component, fallback = 'UnknownComponent') {
  if (IS_COCOS_2X && component && js && typeof js.getClassName === 'function') {
    const className = js.getClassName(component);
    if (className) {
      return className.replace(/^cc\./, '');
    }
  }
  return (component && component.constructor && component.constructor.name) || fallback;
}

function isComponentNamed(component, name) {
  return getComponentName(component, '') === String(name).replace(/^cc[._]/, '');
}

function getComponentNames(node) {
  return getNodeComponents(node)
    .map((component) => getComponentName(component, ''))
    .filter(Boolean);
}

function getSerializableKeys(target) {
  const keys = new Set();
  let current = target;
  let depth = 0;
  while (current && current !== Object.prototype && depth < 4) {
    for (const key of Object.keys(current)) {
      if (!key.startsWith('_')) {
        keys.add(key);
      }
    }
    current = Object.getPrototypeOf(current);
    depth += 1;
  }
  return Array.from(keys);
}

function getNodePath(node) {
  const names = [];
  let current = node;
  const scene = getScene();

  while (current && current !== scene) {
    names.unshift(current.name);
    current = current.parent;
  }

  return names.join('/');
}

function vectorToObject(value) {
  if (!value) {
    return null;
  }
  return { x: value.x ?? 0, y: value.y ?? 0, z: value.z ?? 0 };
}

function quatToObject(value) {
  if (!value) {
    return null;
  }
  return { x: value.x ?? 0, y: value.y ?? 0, z: value.z ?? 0, w: value.w ?? 1 };
}

function getNodePosition(node) {
  if (node.position && typeof node.position === 'object') {
    return {
      x: Number.isFinite(node.position.x) ? node.position.x : (node.x || 0),
      y: Number.isFinite(node.position.y) ? node.position.y : (node.y || 0),
      z: Number.isFinite(node.position.z) ? node.position.z : (node.z || 0),
    };
  }
  return { x: node.x || 0, y: node.y || 0, z: node.z || 0 };
}

function getNodeRotation(node) {
  if (node.rotation && typeof node.rotation === 'object') {
    return quatToObject(node.rotation);
  }
  if (node.quat && typeof node.quat === 'object') {
    return quatToObject(node.quat);
  }
  return {
    angle: Number.isFinite(node.angle) ? node.angle : 0,
    eulerAngles: node.eulerAngles ? vectorToObject(node.eulerAngles) : null,
  };
}

function getNodeScale(node) {
  if (node.scale && typeof node.scale === 'object') {
    return vectorToObject(node.scale);
  }
  return {
    x: Number.isFinite(node.scaleX) ? node.scaleX : 1,
    y: Number.isFinite(node.scaleY) ? node.scaleY : 1,
    z: Number.isFinite(node.scaleZ) ? node.scaleZ : 1,
  };
}

function setNodeEulerAngles(node, eulerAngles) {
  const current = node.eulerAngles || { x: 0, y: 0, z: Number.isFinite(node.angle) ? node.angle : 0 };
  const [x, y, z] = mergeAxes(eulerAngles, current);
  if (typeof node.setRotationFromEuler === 'function') {
    node.setRotationFromEuler(x, y, z);
    return;
  }
  if (node.is3DNode && Vec3) {
    node.eulerAngles = new Vec3(x, y, z);
    return;
  }
  if ('angle' in node && x === 0 && y === 0) {
    node.angle = z;
  } else if (Vec3 && 'eulerAngles' in node) {
    node.eulerAngles = new Vec3(x, y, z);
  }
}

function colorToObject(value) {
  if (!value) {
    return null;
  }
  return { r: value.r, g: value.g, b: value.b, a: value.a };
}

function summarizeNode(node, depth, maxDepth, includeComponents, includeInactive, includeTransform = true) {
  if (!includeInactive && !node.active) {
    return null;
  }

  const summary = {
    name: node.name,
    path: getNodePath(node),
    uuid: node.uuid,
    active: Boolean(node.active),
    layer: node.layer !== undefined ? node.layer : node.groupIndex,
    ...(includeTransform ? {
      position: getNodePosition(node),
      rotation: getNodeRotation(node),
      scale: getNodeScale(node),
    } : {}),
  };
  if (IS_COCOS_2X) {
    summary.group = node.group || 'default';
    summary.size = { width: node.width || 0, height: node.height || 0 };
  }

  if (includeComponents) {
    summary.components = getComponentNames(node);
  }

  if (depth < maxDepth) {
    const children = [];
    for (const child of getChildren(node)) {
      const childSummary = summarizeNode(child, depth + 1, maxDepth, includeComponents, includeInactive, includeTransform);
      if (childSummary) {
        children.push(childSummary);
      }
    }
    summary.children = children;
  } else {
    summary.childCount = getChildren(node).length;
  }

  return summary;
}

function walkNodes(visitor, node) {
  visitor(node);
  for (const child of getChildren(node)) {
    walkNodes(visitor, child);
  }
}

function findNodeByPath(nodePath) {
  if (!nodePath) {
    return null;
  }

  const segments = String(nodePath)
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean);

  let current = getScene();
  if (segments[0] === current.name) {
    segments.shift();
  }

  for (const segment of segments) {
    current = current.children.find((child) => child.name === segment);
    if (!current) {
      return null;
    }
  }

  return current;
}

function findNodeByUuid(uuid) {
  if (!uuid) {
    return null;
  }

  let match = null;
  walkNodes((node) => {
    if (!match && node.uuid === uuid) {
      match = node;
    }
  }, getScene());
  return match;
}

function findNodeByName(name) {
  if (!name) {
    return null;
  }

  let match = null;
  walkNodes((node) => {
    if (!match && node.name === name) {
      match = node;
    }
  }, getScene());
  return match;
}

function findNode(input) {
  return findNodeByUuid(input.uuid) || findNodeByPath(input.path) || findNodeByName(input.name);
}

function resolveParent(options) {
  if (!options.parentUuid && !options.parentPath) return getScene();
  const parent = options.parentUuid ? findNodeByUuid(options.parentUuid) : findNodeByPath(options.parentPath);
  if (!parent) throw new Error(`Parent not found: ${options.parentUuid || options.parentPath}`);
  return parent;
}

// A 3.x camera draws only the layers it is set to see, and a new node starts on DEFAULT.
// Follow the parent, or use UI_2D for UI that has no parent node to follow.
function applyLayer(node, parent, isUi = false) {
  if (IS_COCOS_2X) return;
  const layers = cc.Layers && cc.Layers.Enum;
  const ui = layers && layers.UI_2D || 1 << 25;
  if (parent && parent !== getScene() && Number.isInteger(parent.layer)) node.layer = parent.layer;
  else if (isUi) node.layer = ui;
}

// UI needs a camera that the Canvas knows. Same values as the Canvas that Creator 3.x adds from its menu.
function addCanvasCamera(canvasNode, canvas) {
  const node = new Node('Camera');
  node.parent = canvasNode;
  applyLayer(node, canvasNode, true);
  node.setPosition(0, 0, 1000);
  const camera = getOrAddComponent(node, Camera);
  camera.projection = 0;
  camera.near = 1;
  camera.far = 2000;
  camera.clearFlags = 6;
  camera.visibility = 41943040;
  camera.priority = 1073741824;
  canvas.cameraComponent = camera;
}

function getCceSerializer() {
  const cceGlobal = typeof globalThis !== 'undefined' ? globalThis.cce : undefined;
  const serializer = cceGlobal && cceGlobal.Utils && cceGlobal.Utils.serialize;
  if (typeof serializer === 'function') {
    return serializer.bind(cceGlobal.Utils);
  }
  if (hostGlobal.Editor && typeof Editor.serialize === 'function') {
    return Editor.serialize.bind(Editor);
  }
  throw new Error('Scene serializer (cce.Utils.serialize / Editor.serialize) is unavailable in this Cocos scene process.');
}

function resolveComponentClass(componentName) {
  if (!componentName) {
    return null;
  }
  if (typeof componentName !== 'string') {
    return componentName;
  }

  const direct = js && typeof js.getClassByName === 'function' ? js.getClassByName(componentName) : null;
  if (direct) {
    return direct;
  }

  const candidates = [componentName, `cc.${componentName}`];
  for (const candidate of candidates) {
    const found = js && typeof js.getClassByName === 'function' ? js.getClassByName(candidate) : null;
    if (found) {
      return found;
    }
  }

  return null;
}

function findComponent(node, options = {}) {
  if (!node) {
    return null;
  }

  const components = getNodeComponents(node);
  if (Number.isInteger(options.index)) {
    return components[options.index] || null;
  }

  if (options.componentName) {
    const exact = components.find((component) => component && isComponentNamed(component, options.componentName));
    if (exact) {
      return exact;
    }

    const componentClass = resolveComponentClass(options.componentName);
    if (componentClass) {
      return node.getComponent(componentClass);
    }
  }

  return null;
}

function getEventHandlerClass() {
  return (Component && Component.EventHandler) || EventHandler || null;
}

function serializeEventHandler(handler) {
  if (!handler) {
    return null;
  }
  return {
    target: handler.target && handler.target.name ? getNodePath(handler.target) : '',
    targetUuid: handler.target && handler.target.uuid ? handler.target.uuid : '',
    component: handler.component || '',
    handler: handler.handler || '',
    customEventData: handler.customEventData || '',
  };
}

function getOrAddComponent(node, componentClass) {
  return node.getComponent(componentClass) || node.addComponent(componentClass);
}

// Omitted axes keep their current value; an explicit 0 (for example a hidden scale) is kept.
function mergeAxes(input, current) {
  const axis = (key) => {
    const value = input[key];
    if (value === undefined || value === null || value === '') return current[key];
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error(`Axis '${key}' must be a finite number.`);
    return number;
  };
  return [axis('x'), axis('y'), axis('z')];
}

function configureNodeBasics(node, options = {}) {
  if (options.position) {
    node.setPosition(...mergeAxes(options.position, getNodePosition(node)));
  }
  if (options.scale) {
    node.setScale(...mergeAxes(options.scale, getNodeScale(node)));
  }
  if (options.eulerAngles) {
    setNodeEulerAngles(node, options.eulerAngles);
  }
  if (typeof options.active === 'boolean') {
    node.active = options.active;
  }
}

function configureUITransform(node, options = {}) {
  const width = Number.isFinite(options.width) ? options.width : 160;
  const height = Number.isFinite(options.height) ? options.height : 60;
  if (UITransform) {
    const transform = getOrAddComponent(node, UITransform);
    transform.setContentSize(width, height);
    if (options.anchor) {
      transform.setAnchorPoint(options.anchor.x ?? 0.5, options.anchor.y ?? 0.5);
    }
    return transform;
  }
  // Cocos Creator 2.4.x: kích thước và anchor nằm trực tiếp trên cc.Node.
  if (typeof node.setContentSize === 'function') {
    node.setContentSize(width, height);
  } else {
    node.width = width;
    node.height = height;
  }
  if (options.anchor) {
    if (typeof node.setAnchorPoint === 'function') {
      node.setAnchorPoint(options.anchor.x ?? 0.5, options.anchor.y ?? 0.5);
    } else {
      node.anchorX = options.anchor.x ?? 0.5;
      node.anchorY = options.anchor.y ?? 0.5;
    }
  }
  return node;
}

function applyVisualColor(node, component, color) {
  if (IS_COCOS_2X) {
    node.color = color;
  } else if (component) {
    component.color = color;
  }
}

function parseColor(value, fallback = Color.WHITE) {
  if (!value) {
    return fallback.clone ? fallback.clone() : fallback;
  }
  if (typeof value === 'string') {
    const normalized = value.startsWith('#') ? value.slice(1) : value;
    const number = Number.parseInt(normalized.length === 6 ? `${normalized}ff` : normalized, 16);
    if (Number.isFinite(number)) {
      return new Color(
        (number >> 24) & 255,
        (number >> 16) & 255,
        (number >> 8) & 255,
        number & 255
      );
    }
  }
  return new Color(value.r ?? 255, value.g ?? 255, value.b ?? 255, value.a ?? 255);
}

function findComponentsByClass(componentClass) {
  const results = [];
  walkNodes((node) => {
    if (node === getScene()) {
      return;
    }
    const component = node.getComponent(componentClass);
    if (component) {
      results.push(component);
    }
  }, getScene());
  return results;
}

function getPrefabInfo(node) {
  const prefab = node && node._prefab;
  if (!prefab) {
    return {
      linked: false,
    };
  }

  const asset = prefab.asset || prefab._asset || null;
  return {
    linked: Boolean(asset || prefab.fileId || prefab.root),
    fileId: prefab.fileId || '',
    asset: asset
      ? {
          name: asset.name || '',
          uuid: asset.uuid || asset._uuid || '',
        }
      : null,
    instance: prefab.instance ? plain(prefab.instance) : null,
    sync: prefab.sync,
    rawKeys: Object.keys(prefab).slice(0, 50),
  };
}

function collectSceneStats() {
  const stats = {
    nodeCount: 0,
    activeNodeCount: 0,
    inactiveNodeCount: 0,
    maxDepth: 0,
    componentCount: 0,
    componentsByType: {},
    prefabInstanceCount: 0,
    uiTransformCount: 0,
    canvasCount: 0,
    cameraCount: 0,
    labelCount: 0,
    spriteCount: 0,
    buttonCount: 0,
  };

  function visit(node, depth) {
    if (node !== getScene()) {
      stats.nodeCount += 1;
      stats.maxDepth = Math.max(stats.maxDepth, depth);
      if (node.active) stats.activeNodeCount += 1;
      else stats.inactiveNodeCount += 1;
      if (node._prefab) stats.prefabInstanceCount += 1;
    }

    for (const component of getNodeComponents(node)) {
      const name = getComponentName(component);
      stats.componentCount += 1;
      stats.componentsByType[name] = (stats.componentsByType[name] || 0) + 1;
      if (UITransform && component instanceof UITransform) stats.uiTransformCount += 1;
      if (Canvas && component instanceof Canvas) stats.canvasCount += 1;
      if (Camera && component instanceof Camera) stats.cameraCount += 1;
      if (Label && component instanceof Label) stats.labelCount += 1;
      if (Sprite && component instanceof Sprite) stats.spriteCount += 1;
      if (Button && component instanceof Button) stats.buttonCount += 1;
    }

    for (const child of getChildren(node)) {
      visit(child, depth + 1);
    }
  }

  visit(getScene(), 0);
  return stats;
}

function buildSceneWarnings(stats) {
  const warnings = [];
  if (stats.nodeCount === 0) {
    warnings.push({ severity: 'warn', code: 'empty_scene', message: 'The active scene has no child nodes.' });
  }
  if (stats.cameraCount === 0) {
    warnings.push({ severity: 'warn', code: 'missing_camera', message: 'No Camera component was found in the active scene.' });
  }
  if (stats.nodeCount > 500) {
    warnings.push({ severity: 'info', code: 'large_node_count', message: `Scene has ${stats.nodeCount} nodes.` });
  }
  if (stats.maxDepth > 12) {
    warnings.push({ severity: 'info', code: 'deep_hierarchy', message: `Scene hierarchy depth is ${stats.maxDepth}.` });
  }
  if (stats.labelCount > 80) {
    warnings.push({ severity: 'info', code: 'many_labels', message: `Scene has ${stats.labelCount} Label components.` });
  }
  return warnings;
}

function getScheduler() {
  return typeof director.getScheduler === 'function' ? director.getScheduler() : null;
}

function getAnimationClips(animation) {
  if (scene2x) {
    return scene2x.animationClips(animation);
  }
  return Array.isArray(animation.clips) ? animation.clips : [];
}

function loadAnimationClipByUuid(uuid) {
  return loadAssetByUuid(uuid).then((asset) => {
    if (AnimationClip && !(asset instanceof AnimationClip)) {
      throw new Error(`Asset '${uuid}' is not an AnimationClip.`);
    }
    return asset;
  });
}

function getValueByPath(target, propertyPath) {
  const segments = String(propertyPath || '')
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean);

  let current = target;
  for (const segment of segments) {
    if (current == null) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function setValueByPath(target, propertyPath, value) {
  const segments = String(propertyPath || '')
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean);

  if (!segments.length) {
    throw new Error('propertyPath is required.');
  }

  let current = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (current[segment] == null || typeof current[segment] !== 'object') {
      current[segment] = {};
    }
    current = current[segment];
  }

  current[segments[segments.length - 1]] = value;
}

function resetValueByPath(target, propertyPath) {
  const segments = String(propertyPath || '')
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean);

  if (!segments.length) {
    throw new Error('propertyPath is required.');
  }

  let current = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = current[segments[index]];
    if (current == null) {
      return;
    }
  }

  const key = segments[segments.length - 1];
  if (current && Object.prototype.hasOwnProperty.call(current, key)) {
    delete current[key];
  } else if (current) {
    current[key] = undefined;
  }
}

function loadAssetByUuid(uuid) {
  return new Promise((resolve, reject) => {
    if (assetManager && typeof assetManager.loadAny === 'function') {
      const request = IS_COCOS_2X ? { uuid } : uuid;
      assetManager.loadAny(request, (error, asset) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(asset);
      });
      return;
    }
    if (cc.loader && typeof cc.loader.load === 'function') {
      cc.loader.load({ type: 'uuid', uuid }, (error, asset) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(asset);
      });
      return;
    }
    reject(new Error('No compatible Cocos asset loader (assetManager / loader) is available.'));
  });
}

function plain(value, depth = 0, seen = new WeakSet()) {
  if (value == null) {
    return value;
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (Node && value instanceof Node) {
    return {
      name: value.name,
      path: getNodePath(value),
      uuid: value.uuid,
      active: Boolean(value.active),
      components: getComponentNames(value),
    };
  }

  const reference = scene2x && scene2x.describeReference(value);
  if (reference) {
    return reference;
  }

  if (Vec3 && value instanceof Vec3) {
    return vectorToObject(value);
  }

  if (Quat && value instanceof Quat) {
    return quatToObject(value);
  }

  if (Color && value instanceof Color) {
    return colorToObject(value);
  }

  if (Array.isArray(value)) {
    if (depth >= 5) {
      return `[Array(${value.length})]`;
    }
    return value.map((item) => plain(item, depth + 1, seen));
  }

  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);

    if (depth >= 5) {
      return `[${value.constructor && value.constructor.name ? value.constructor.name : 'Object'}]`;
    }

    const output = {};
    for (const key of Object.keys(value)) {
      try {
        output[key] = plain(value[key], depth + 1, seen);
      } catch (error) {
        output[key] = `[Unserializable: ${error.message}]`;
      }
    }
    return output;
  }

  return String(value);
}

async function executeUserCode(code, args, scriptConsole = console) {
  const scene = getScene();
  const runner = new AsyncFunction('require', 'cc', 'Editor', 'scene', 'director', 'args', 'console', `
    const module = { exports: {} };
    const exports = module.exports;
    ${code}
    if (typeof run === 'function') {
      return await run({ cc, Editor, scene, director, args, console });
    }
    if (typeof module.exports === 'function') {
      return await module.exports({ cc, Editor, scene, director, args, console });
    }
    if (module.exports && typeof module.exports.run === 'function') {
      return await module.exports.run({ cc, Editor, scene, director, args, console });
    }
  `);
  return await runner(require, cc, hostGlobal.Editor, scene, director, args || {}, scriptConsole);
}

const sceneMethods = {
  async getActiveSceneSummary() {
    const scene = director.getScene();
    return scene ? summarizeScene(scene) : null;
  },

  async getSceneInfo(options = {}) {
    const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : 2;
    const includeComponents = options.includeComponents !== false;
    const includeTransform = options.includeTransform !== false;
    const scene = getScene();
    return {
      ...summarizeScene(scene),
      nodes: getChildren(scene)
        .map((child) => summarizeNode(child, 1, Math.max(1, maxDepth), includeComponents, true, includeTransform))
        .filter(Boolean),
    };
  },

  async getHierarchy(options = {}) {
    const root = options.rootPath ? findNodeByPath(options.rootPath) : getScene();
    if (!root) {
      throw new Error(`Node not found: ${options.rootPath}`);
    }

    const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : 3;
    const includeComponents = options.includeComponents !== false;
    const includeTransform = options.includeTransform !== false;
    const includeInactive = options.includeInactive !== false;

    if (root === getScene()) {
      return {
        sceneName: root.name,
        nodes: getChildren(root)
          .map((child) => summarizeNode(child, 1, Math.max(1, maxDepth), includeComponents, includeInactive, includeTransform))
          .filter(Boolean),
      };
    }

    return summarizeNode(root, 0, Math.max(1, maxDepth), includeComponents, includeInactive, includeTransform);
  },

  async inspectNode(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    const info = {
      name: node.name,
      path: getNodePath(node),
      uuid: node.uuid,
      active: Boolean(node.active),
      layer: node.layer !== undefined ? node.layer : node.groupIndex,
      siblingIndex: typeof node.getSiblingIndex === 'function' ? node.getSiblingIndex() : (node.parent ? node.parent.children.indexOf(node) : 0),
      position: getNodePosition(node),
      rotation: getNodeRotation(node),
      scale: getNodeScale(node),
      children: node.children.map((child) => ({
        name: child.name,
        path: getNodePath(child),
        uuid: child.uuid,
      })),
      components: getComponentNames(node),
    };
    if (IS_COCOS_2X) {
      info.group = node.group || 'default';
      info.size = { width: node.width || 0, height: node.height || 0 };
      info.anchor = { x: node.anchorX ?? 0.5, y: node.anchorY ?? 0.5 };
      info.color = colorToObject(node.color);
      info.opacity = node.opacity;
    }
    return info;
  },

  async findNodes(options = {}) {
    const name = options.name ? String(options.name) : '';
    const pathContains = options.pathContains ? String(options.pathContains) : '';
    const component = options.component ? String(options.component) : '';
    const includeInactive = options.includeInactive !== false;
    const results = [];

    walkNodes((node) => {
      if (node === getScene()) {
        return;
      }

      if (!includeInactive && !node.active) {
        return;
      }

      const nodePath = getNodePath(node);
      const components = getComponentNames(node);

      if (name && node.name !== name) {
        return;
      }

      if (pathContains && !nodePath.includes(pathContains)) {
        return;
      }

      if (component && !components.includes(component) && !getNodeComponents(node).some((item) => isComponentNamed(item, component))) {
        return;
      }

      results.push({
        name: node.name,
        path: nodePath,
        uuid: node.uuid,
        active: Boolean(node.active),
        components,
      });
    }, getScene());

    return {
      count: results.length,
      nodes: results.slice(0, 200),
    };
  },

  async createNode(options = {}) {
    const name = String(options.name || '').trim();
    if (!name) {
      throw new Error('name is required.');
    }

    const parent = resolveParent(options);

    const node = new Node(name);
    node.parent = parent;
    applyLayer(node, parent);

    if (options.position) {
      node.setPosition(...mergeAxes(options.position, getNodePosition(node)));
    }

    if (options.scale) {
      node.setScale(...mergeAxes(options.scale, getNodeScale(node)));
    }

    if (options.eulerAngles) {
      setNodeEulerAngles(node, options.eulerAngles);
    }

    if (typeof options.active === 'boolean') {
      node.active = options.active;
    }

    return {
      created: true,
      name: node.name,
      path: getNodePath(node),
      uuid: node.uuid,
    };
  },

  async deleteNode(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    const targetPath = getNodePath(node);
    node.removeFromParent();
    node.destroy();

    return {
      deleted: true,
      path: targetPath,
      uuid: node.uuid,
    };
  },

  async setNodeTransform(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    if (options.position) {
      node.setPosition(...mergeAxes(options.position, getNodePosition(node)));
    }

    if (options.scale) {
      node.setScale(...mergeAxes(options.scale, getNodeScale(node)));
    }

    if (options.eulerAngles) {
      setNodeEulerAngles(node, options.eulerAngles);
    }

    if (typeof options.active === 'boolean') {
      node.active = options.active;
    }

    return {
      updated: true,
      name: node.name,
      path: getNodePath(node),
      active: Boolean(node.active),
      position: getNodePosition(node),
      rotation: getNodeRotation(node),
      scale: getNodeScale(node),
    };
  },

  async listComponents(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    return {
      node: {
        name: node.name,
        path: getNodePath(node),
        uuid: node.uuid,
      },
      components: getNodeComponents(node).map((component, index) => ({
        index,
        name: getComponentName(component),
        enabled: typeof component.enabled === 'boolean' ? component.enabled : undefined,
        keys: getSerializableKeys(component).slice(0, 50),
      })),
    };
  },

  async addComponent(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    const componentClass = resolveComponentClass(options.componentName);
    if (!componentClass) {
      throw new Error(`Component class not found: ${options.componentName}`);
    }

    const component = node.addComponent(componentClass);
    return {
      added: true,
      node: getNodePath(node),
      component: getComponentName(component, options.componentName),
      index: getNodeComponents(node).indexOf(component),
    };
  },

  async removeComponent(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    const component = findComponent(node, options);
    if (!component) {
      throw new Error('Target component was not found.');
    }

    const componentName = getComponentName(component);
    node.removeComponent(component);
    return {
      removed: true,
      node: getNodePath(node),
      component: componentName,
    };
  },

  async inspectComponent(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    const component = findComponent(node, options);
    if (!component) {
      throw new Error('Target component was not found.');
    }

    return {
      node: {
        name: node.name,
        path: getNodePath(node),
        uuid: node.uuid,
      },
      component: {
        name: getComponentName(component),
        enabled: typeof component.enabled === 'boolean' ? component.enabled : undefined,
        data: scene2x ? scene2x.componentData(component, plain) : plain(component),
      },
    };
  },

  async setComponentProperty(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    const component = findComponent(node, options);
    if (!component) {
      throw new Error('Target component was not found.');
    }

    if (scene2x) {
      await scene2x.setProperty(component, options.propertyPath, options.value);
    } else {
      setValueByPath(component, options.propertyPath, options.value);
    }
    return {
      updated: true,
      node: getNodePath(node),
      component: getComponentName(component),
      propertyPath: options.propertyPath,
      value: plain(getValueByPath(component, options.propertyPath)),
    };
  },

  async resetComponentProperty(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    const component = findComponent(node, options);
    if (!component) {
      throw new Error('Target component was not found.');
    }

    if (scene2x) {
      scene2x.resetProperty(component, options.propertyPath);
    } else {
      resetValueByPath(component, options.propertyPath);
    }
    return {
      reset: true,
      node: getNodePath(node),
      component: getComponentName(component),
      propertyPath: options.propertyPath,
      value: plain(getValueByPath(component, options.propertyPath)),
    };
  },

  async instantiatePrefab(options = {}) {
    const prefabUuid = String(options.prefabUuid || '').trim();
    if (!prefabUuid) {
      throw new Error('prefabUuid is required.');
    }

    const parent = resolveParent(options);

    const asset = await loadAssetByUuid(prefabUuid);
    if (!(asset instanceof Prefab)) {
      throw new Error(`Asset '${prefabUuid}' is not a Prefab.`);
    }

    const node = instantiate(asset);
    node.parent = parent;

    if (options.name) {
      node.name = options.name;
    }
    if (options.position) {
      node.setPosition(...mergeAxes(options.position, getNodePosition(node)));
    }

    return {
      instantiated: true,
      prefabUuid,
      node: {
        name: node.name,
        path: getNodePath(node),
        uuid: node.uuid,
      },
    };
  },

  async serializePrefabFromNode(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }

    const serialize = getCceSerializer();
    if (scene2x) {
      const { content, rootName } = scene2x.serializePrefab(node, options, serialize);
      return {
        serialized: true,
        source: { name: node.name, path: getNodePath(node), uuid: node.uuid },
        root: { name: rootName },
        content,
      };
    }
    const prefab = new Prefab();
    if (typeof options.prefabName === 'string') {
      prefab.name = options.prefabName;
    }

    const root = instantiate(node);
    try {
      root.parent = null;
      if (options.rootName) {
        root.name = String(options.rootName);
      }

      normalizePrefabNodeLayers(root);
      prefab.data = root;
      const metadata = attachPrefabMetadata(root, prefab, {
        prefabUtils: Prefab._utils,
      });
      const serialized = serialize(prefab);
      const content = typeof serialized === 'string'
        ? serialized
        : JSON.stringify(serialized, null, 2);

      JSON.parse(content);
      return {
        serialized: true,
        source: {
          name: node.name,
          path: getNodePath(node),
          uuid: node.uuid,
        },
        root: {
          name: root.name,
        },
        metadata,
        content,
      };
    } finally {
      if (root && typeof root.destroy === 'function') {
        root.destroy();
      }
    }
  },

  async serializeScene(options = {}) {
    const mode = String(options.mode || 'empty').trim().toLowerCase();
    if (mode !== 'empty' && mode !== 'current') {
      throw new Error("mode must be either 'empty' or 'current'.");
    }

    const sceneName = String(options.sceneName || 'NewScene').trim() || 'NewScene';
    const source = mode === 'current' ? getScene() : null;
    const scene = source || new Scene(sceneName);
    const originalName = source ? source.name : '';
    const asset = new SceneAsset();

    try {
      scene.name = sceneName;
      asset.name = sceneName;
      asset.scene = scene;

      const serialize = getCceSerializer();
      const serialized = serialize(asset);
      const content = typeof serialized === 'string'
        ? serialized
        : JSON.stringify(serialized, null, 2);

      JSON.parse(content);
      return {
        serialized: true,
        mode,
        source: source
          ? { name: originalName, uuid: source.uuid, childCount: source.children.length }
          : null,
        scene: { name: scene.name, childCount: scene.children.length },
        content,
      };
    } finally {
      asset.scene = null;
      if (source) {
        source.name = originalName;
      } else if (scene && typeof scene.destroy === 'function') {
        scene.destroy();
      }
    }
  },

  async runSceneAsset(options = {}) {
    if (IS_COCOS_2X) {
      throw new Error('Running a scene asset inside the Cocos Creator 2.x editor would replace the open scene. Use open_scene instead.');
    }
    const sceneUuid = String(options.sceneUuid || '').trim();
    if (!sceneUuid) {
      throw new Error('sceneUuid is required.');
    }

    const asset = await loadAssetByUuid(sceneUuid);
    if (!(asset instanceof SceneAsset)) {
      throw new Error(`Asset '${sceneUuid}' is not a SceneAsset.`);
    }

    director.runSceneImmediate(asset);
    const scene = getScene();
    return {
      loaded: true,
      sceneUuid,
      sceneName: scene.name,
      childCount: scene.children.length,
    };
  },

  async createCanvas(options = {}) {
    const parent = resolveParent(options);

    if (scene2x) {
      const nodes = [];
      walkNodes((item) => nodes.push(item), getScene());
      scene2x.assertNoCanvas(nodes.filter((item) => item !== getScene()));
    }

    const node = new Node(options.name || 'Canvas');
    node.parent = parent;
    applyLayer(node, parent, true);
    configureNodeBasics(node, options);
    const canvas = getOrAddComponent(node, Canvas);
    const width = Number.isFinite(options.width) ? options.width : 1280;
    const height = Number.isFinite(options.height) ? options.height : 720;
    configureUITransform(node, { width, height });
    if (IS_COCOS_2X && cc.size) {
      canvas.designResolution = cc.size(width, height);
    }
    if (!IS_COCOS_2X) addCanvasCamera(node, canvas);

    return {
      created: true,
      name: node.name,
      path: getNodePath(node),
      uuid: node.uuid,
      components: getComponentNames(node),
    };
  },

  async createLabel(options = {}) {
    const parent = resolveParent(options);

    const node = new Node(options.name || 'Label');
    node.parent = parent;
    applyLayer(node, parent, true);
    configureNodeBasics(node, options);
    configureUITransform(node, options);
    const label = getOrAddComponent(node, Label);
    label.string = options.text || 'Label';
    label.fontSize = Number.isFinite(options.fontSize) ? options.fontSize : 32;
    label.lineHeight = Number.isFinite(options.lineHeight) ? options.lineHeight : label.fontSize + 8;
    applyVisualColor(node, label, parseColor(options.color, Color.WHITE));

    return {
      created: true,
      path: getNodePath(node),
      uuid: node.uuid,
      text: label.string,
    };
  },

  async createButton(options = {}) {
    const parent = resolveParent(options);

    const node = new Node(options.name || 'Button');
    node.parent = parent;
    applyLayer(node, parent, true);
    configureNodeBasics(node, options);
    configureUITransform(node, {
      ...options,
      width: Number.isFinite(options.width) ? options.width : 180,
      height: Number.isFinite(options.height) ? options.height : 64,
    });
    const sprite = getOrAddComponent(node, Sprite);
    if (scene2x) {
      scene2x.useCustomSize(sprite);
      await scene2x.applyDefaultSpriteFrame(sprite);
    }
    applyVisualColor(node, sprite, parseColor(options.backgroundColor, new Color(64, 96, 255, 255)));
    const button = getOrAddComponent(node, Button);
    button.target = node;

    const labelNode = new Node(options.labelName || 'Label');
    labelNode.parent = node;
    applyLayer(labelNode, node, true);
    configureUITransform(labelNode, {
      width: Number.isFinite(options.width) ? options.width : 180,
      height: Number.isFinite(options.height) ? options.height : 64,
    });
    const label = getOrAddComponent(labelNode, Label);
    label.string = options.text || 'Button';
    label.fontSize = Number.isFinite(options.fontSize) ? options.fontSize : 28;
    label.lineHeight = Number.isFinite(options.lineHeight) ? options.lineHeight : label.fontSize + 8;
    applyVisualColor(labelNode, label, parseColor(options.textColor, Color.WHITE));

    return {
      created: true,
      path: getNodePath(node),
      uuid: node.uuid,
      labelPath: getNodePath(labelNode),
      components: getComponentNames(node),
    };
  },

  async createSprite(options = {}) {
    const parent = resolveParent(options);

    const node = new Node(options.name || 'Sprite');
    node.parent = parent;
    applyLayer(node, parent, true);
    configureNodeBasics(node, options);
    configureUITransform(node, options);
    const sprite = getOrAddComponent(node, Sprite);
    applyVisualColor(node, sprite, parseColor(options.color, Color.WHITE));
    if (scene2x && (!options.spriteFrameUuid || Number.isFinite(options.width) || Number.isFinite(options.height))) {
      scene2x.useCustomSize(sprite);
    }
    if (scene2x && !options.spriteFrameUuid) {
      await scene2x.applyDefaultSpriteFrame(sprite);
    }
    if (options.spriteFrameUuid) {
      sprite.spriteFrame = await loadAssetByUuid(options.spriteFrameUuid);
    }

    return {
      created: true,
      path: getNodePath(node),
      uuid: node.uuid,
      components: getComponentNames(node),
    };
  },

  async listCameras() {
    const cameras = findComponentsByClass(Camera);
    return {
      count: cameras.length,
      cameras: scene2x ? cameras.map(scene2x.cameraSummary) : cameras.map((camera) => ({
        node: camera.node ? getNodePath(camera.node) : '',
        uuid: camera.node ? camera.node.uuid : '',
        enabled: Boolean(camera.enabled),
        priority: camera.priority,
        projection: camera.projection,
        visibility: camera.visibility,
        clearFlags: camera.clearFlags,
      })),
    };
  },

  async createCamera(options = {}) {
    const parent = resolveParent(options);

    const node = new Node(options.name || 'Camera');
    node.parent = parent;
    configureNodeBasics(node, options);
    const camera = getOrAddComponent(node, Camera);
    if (scene2x) {
      scene2x.configureCamera(camera, options);
      return { created: true, path: getNodePath(node), uuid: node.uuid, camera: scene2x.cameraSummary(camera) };
    }
    if (Number.isFinite(options.priority)) {
      camera.priority = options.priority;
    }
    if (Number.isFinite(options.visibility)) {
      camera.visibility = options.visibility;
    }
    if (Number.isFinite(options.clearFlags)) {
      camera.clearFlags = options.clearFlags;
    }

    return {
      created: true,
      path: getNodePath(node),
      uuid: node.uuid,
      camera: plain(camera),
    };
  },

  async setCameraProperties(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target camera node was not found.');
    }
    const camera = node.getComponent(Camera);
    if (!camera) {
      throw new Error('Camera component was not found on target node.');
    }

    if (scene2x) {
      scene2x.configureCamera(camera, options);
      return { updated: true, node: getNodePath(node), camera: scene2x.cameraSummary(camera) };
    }

    for (const key of ['priority', 'visibility', 'clearFlags', 'projection', 'orthoHeight', 'fov', 'near', 'far']) {
      if (options[key] !== undefined) {
        camera[key] = options[key];
      }
    }

    return {
      updated: true,
      node: getNodePath(node),
      camera: plain(camera),
    };
  },

  async listAnimations(options = {}) {
    const animations = options.path || options.uuid || options.name
      ? [findNode(options)].filter(Boolean).map((node) => node.getComponent(Animation)).filter(Boolean)
      : findComponentsByClass(Animation);

    return {
      count: animations.length,
      animations: animations.map((animation) => ({
        node: animation.node ? getNodePath(animation.node) : '',
        uuid: animation.node ? animation.node.uuid : '',
        enabled: Boolean(animation.enabled),
        defaultClip: animation.defaultClip ? animation.defaultClip.name : '',
        clips: getAnimationClips(animation).map((clip) => clip && clip.name).filter(Boolean),
      })),
    };
  },

  async addAnimationClip(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }
    const clipUuid = String(options.clipUuid || '').trim();
    if (!clipUuid) {
      throw new Error('clipUuid is required.');
    }

    const clip = await loadAnimationClipByUuid(clipUuid);
    const animation = getOrAddComponent(node, Animation);
    const clips = getAnimationClips(animation).slice();
    if (!clips.includes(clip)) {
      if (scene2x) {
        animation.addClip(clip);
      } else {
        clips.push(clip);
        animation.clips = clips;
      }
    }
    if (options.makeDefault !== false) {
      animation.defaultClip = clip;
    }

    return {
      added: true,
      node: getNodePath(node),
      clip: clip.name,
      clipUuid,
      clips: getAnimationClips(animation).map((item) => item && item.name).filter(Boolean),
    };
  },

  async playAnimation(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }
    const animation = node.getComponent(Animation);
    if (!animation) {
      throw new Error('Animation component was not found on target node.');
    }
    const state = options.clipName ? animation.play(options.clipName) : animation.play();
    return {
      playing: true,
      node: getNodePath(node),
      clip: state && state.clip ? state.clip.name : options.clipName || '',
    };
  },

  async stopAnimation(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }
    const animation = node.getComponent(Animation);
    if (!animation) {
      throw new Error('Animation component was not found on target node.');
    }
    if (options.clipName) {
      animation.stop(options.clipName);
    } else {
      animation.stop();
    }
    return {
      stopped: true,
      node: getNodePath(node),
      clip: options.clipName || '(all)',
    };
  },

  async getRuntimeState() {
    const scheduler = getScheduler();
    return {
      scope: 'editScene',
      sceneName: getScene().name,
      paused: typeof director.isPaused === 'function' ? director.isPaused() : false,
      timeScale: scheduler && typeof scheduler.getTimeScale === 'function' ? scheduler.getTimeScale() : 1,
      totalFrames: typeof director.getTotalFrames === 'function' ? director.getTotalFrames() : undefined,
    };
  },

  async getPerformanceSnapshot() {
    const scheduler = getScheduler();
    const stats = collectSceneStats();
    const memory = typeof performance !== 'undefined' && performance.memory
      ? {
          jsHeapSizeLimit: performance.memory.jsHeapSizeLimit,
          totalJSHeapSize: performance.memory.totalJSHeapSize,
          usedJSHeapSize: performance.memory.usedJSHeapSize,
        }
      : null;

    return {
      sceneName: getScene().name,
      runtime: {
        scope: 'editScene',
        paused: typeof director.isPaused === 'function' ? director.isPaused() : false,
        timeScale: scheduler && typeof scheduler.getTimeScale === 'function' ? scheduler.getTimeScale() : 1,
        totalFrames: typeof director.getTotalFrames === 'function' ? director.getTotalFrames() : undefined,
      },
      stats,
      memory,
      warnings: buildSceneWarnings(stats),
    };
  },

  async getPrefabInstanceInfo(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }
    return {
      node: {
        name: node.name,
        path: getNodePath(node),
        uuid: node.uuid,
      },
      prefab: getPrefabInfo(node),
    };
  },

  async pauseRuntime() {
    return await callPreviewRuntimeTool('pause_runtime');
  },

  async resumeRuntime() {
    return await callPreviewRuntimeTool('resume_runtime');
  },

  async setTimeScale(options = {}) {
    const scale = Number(options.scale);
    if (!Number.isFinite(scale) || scale < 0 || scale > 100) {
      throw new Error('scale must be a number between 0 and 100.');
    }
    const scheduler = getScheduler();
    if (!scheduler || typeof scheduler.setTimeScale !== 'function') {
      throw new Error('director scheduler time scale API is unavailable.');
    }
    scheduler.setTimeScale(scale);
    return await sceneMethods.getRuntimeState();
  },

  async emitNodeEvent(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }
    const eventName = String(options.eventName || '').trim();
    if (!eventName) {
      throw new Error('eventName is required.');
    }
    node.emit(eventName, options.payload || {});
    return {
      emitted: true,
      node: getNodePath(node),
      eventName,
    };
  },

  async simulateButtonClick(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }
    const button = node.getComponent(Button);
    if (!button) {
      throw new Error('Button component was not found on target node.');
    }

    if (Component && Component.EventHandler && typeof Component.EventHandler.emitEvents === 'function') {
      Component.EventHandler.emitEvents(button.clickEvents, button);
    }
    node.emit(Button.EventType ? Button.EventType.CLICK : 'click', button);

    return {
      clicked: true,
      node: getNodePath(node),
      clickEventCount: Array.isArray(button.clickEvents) ? button.clickEvents.length : 0,
    };
  },

  async listButtonClickEvents(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }
    const button = node.getComponent(Button);
    if (!button) {
      throw new Error('Button component was not found on target node.');
    }

    return {
      node: getNodePath(node),
      uuid: node.uuid,
      clickEventCount: Array.isArray(button.clickEvents) ? button.clickEvents.length : 0,
      clickEvents: Array.isArray(button.clickEvents)
        ? button.clickEvents.map(serializeEventHandler).filter(Boolean)
        : [],
    };
  },

  async bindButtonClickEvent(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Button node was not found.');
    }
    const button = node.getComponent(Button);
    if (!button) {
      throw new Error('Button component was not found on target node.');
    }

    const target = findNode({
      path: options.targetPath,
      uuid: options.targetUuid,
      name: options.targetName,
    });
    if (!target) {
      throw new Error('Event target node was not found.');
    }

    const componentName = String(options.componentName || '').trim();
    const handlerName = String(options.handler || options.handlerName || '').trim();
    if (!componentName || !handlerName) {
      throw new Error('componentName and handler are required.');
    }

    const component = findComponent(target, { componentName });
    if (!component) {
      throw new Error(`Target component was not found: ${componentName}`);
    }
    if (typeof component[handlerName] !== 'function') {
      throw new Error(`Target component method was not found: ${componentName}.${handlerName}`);
    }

    const HandlerClass = getEventHandlerClass();
    if (!HandlerClass) {
      throw new Error('Cocos EventHandler class is unavailable.');
    }

    const existing = Array.isArray(button.clickEvents) ? button.clickEvents : [];
    const duplicate = existing.find((event) => (
      event &&
      event.target === target &&
      event.component === componentName &&
      event.handler === handlerName &&
      String(event.customEventData || '') === String(options.customEventData || '')
    ));
    if (duplicate && options.replace !== true) {
      return {
        bound: false,
        duplicate: true,
        node: getNodePath(node),
        event: serializeEventHandler(duplicate),
        clickEventCount: existing.length,
      };
    }

    const event = new HandlerClass();
    event.target = target;
    event.component = componentName;
    event.handler = handlerName;
    event.customEventData = String(options.customEventData || '');

    button.clickEvents = options.replace === true
      ? existing.filter((item) => item !== duplicate).concat(event)
      : existing.concat(event);

    return {
      bound: true,
      node: getNodePath(node),
      uuid: node.uuid,
      event: serializeEventHandler(event),
      clickEventCount: button.clickEvents.length,
    };
  },

  async invokeComponentMethod(options = {}) {
    const node = findNode(options);
    if (!node) {
      throw new Error('Target node was not found.');
    }
    const component = findComponent(node, options);
    if (!component) {
      throw new Error('Target component was not found.');
    }
    const methodName = String(options.methodName || '').trim();
    if (!methodName || typeof component[methodName] !== 'function') {
      throw new Error(`Component method not found: ${methodName}`);
    }

    const result = component[methodName](...(Array.isArray(options.args) ? options.args : []));
    return {
      invoked: true,
      node: getNodePath(node),
      component: getComponentName(component),
      methodName,
      result: plain(result),
    };
  },

  async executeCode(options = {}) {
    const code = String(options.code || '');
    if (!code.trim()) {
      throw new Error('code is required.');
    }

    const execute = async (scriptConsole) => {
      const result = await executeUserCode(code, options.args || {}, scriptConsole);
      return { ok: true, result: plain(result), sceneName: getScene().name };
    };
    return options.captureActivity
      ? captureScriptExecution(execute, { context: 'scene', targetConsole: console })
      : execute(console);
  },
};

// Export cho Cocos Creator 3.8+ (exports.methods) và Cocos Creator 2.4.x (exports[methodName](event, payload)).
if (scene2x) {
  for (const [methodName, handler] of Object.entries(sceneMethods)) {
    sceneMethods[methodName] = scene2x.withUndo(methodName, handler);
  }
}
// Creator 2.4 registers every enumerable export as a message and stops at the first one that is not a
// function, so there `methods` has to stay hidden.
Object.defineProperty(exports, 'methods', {
  value: sceneMethods, enumerable: !IS_COCOS_2X, configurable: true, writable: true,
});
for (const [methodName, handler] of Object.entries(sceneMethods)) {
  exports[methodName] = function (event, payload) {
    if (!event || typeof event.reply !== 'function') {
      return handler(event);
    }
    Promise.resolve()
      .then(() => handler(payload || {}))
      .then(
        (result) => event.reply(null, result),
        // Mark errors of the method itself, so the caller does not run it a second time.
        (error) => event.reply(null, { [SCENE_METHOD_ERROR]: error instanceof Error ? error.message : String(error) })
      );
  };
}
