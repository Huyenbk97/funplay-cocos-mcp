'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const adapter = require('../lib/cocos-adapter');
const { findTypescriptCommand } = require('../lib/diagnostics');
const { getRecentProjectLogs, clearProjectLogFiles } = require('../lib/logs');
const { getProjectSkillsState } = require('../lib/project-skills');
const { createToolRegistry } = require('../lib/tool-registry');
const { createCocosBuilder2x } = require('../lib/tools/cocos-builder-2x');

function setGlobals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(global, key);
    global[key] = value;
    t.after(() => {
      if (previous) Object.defineProperty(global, key, previous);
      else delete global[key];
    });
  }
}

function tempProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'funplay-c2x-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A small stand-in for the parts of the 2.4 engine that scene.js uses.
function createEngine() {
  class ValueType { clone() { return Object.assign(Object.create(Object.getPrototypeOf(this)), this); } }
  class Vec3 extends ValueType { constructor(x = 0, y = 0, z = 0) { super(); this.x = x; this.y = y; this.z = z; } }
  class Color extends ValueType { constructor(r, g, b, a = 255) { super(); Object.assign(this, { r, g, b, a }); } }
  Color.WHITE = new Color(255, 255, 255);
  class Asset { constructor(uuid, name) { this._uuid = uuid; this.name = name; } }
  class SpriteFrame extends Asset {}
  class Texture2D extends Asset {}
  class AnimationClip extends Asset {}
  class Prefab extends Asset {}
  let id = 0;
  class Component { constructor() { this.uuid = `comp-${++id}`; this.enabled = true; } }
  class cc_Label extends Component { constructor() { super(); this.string = ''; this._fontSize = 40; } get fontSize() { return this._fontSize; } set fontSize(v) { this._fontSize = v; } }
  cc_Label.__props__ = ['_fontSize', 'string', 'fontSize', 'node'];
  class cc_Sprite extends Component { constructor() { super(); this.spriteFrame = null; this.sizeMode = 1; } }
  cc_Sprite.SizeMode = { CUSTOM: 0, TRIMMED: 1 };
  class cc_Button extends Component { constructor() { super(); this.target = null; this.normalColor = new Color(1, 2, 3); this.clickEvents = []; } }
  class cc_Camera extends Component { constructor() { super(); Object.assign(this, { depth: 0, cullingMask: -1, ortho: true, orthoSize: 320, nearClip: 1, farClip: 4096, clearFlags: 7 }); } }
  class cc_Animation extends Component { constructor() { super(); this._clips = []; } getClips() { return this._clips; } addClip(clip) { this._clips.push(clip); } }
  class cc_Canvas extends Component {}
  const names = new Map([[cc_Label, 'cc.Label'], [cc_Sprite, 'cc.Sprite'], [cc_Button, 'cc.Button'], [cc_Camera, 'cc.Camera'],
    [cc_Animation, 'cc.Animation'], [cc_Canvas, 'cc.Canvas'], [SpriteFrame, 'cc.SpriteFrame'], [Texture2D, 'cc.Texture2D']]);
  class Node {
    constructor(name) {
      Object.assign(this, { name, uuid: `node-${++id}`, active: true, _objFlags: 0, x: 0, y: 0, z: 0, scaleX: 1, scaleY: 1, scaleZ: 1, angle: 0,
        width: 0, height: 0, anchorX: 0.5, anchorY: 0.5, opacity: 255, children: [], _components: [], _parent: null, color: Color.WHITE.clone() });
    }
    get parent() { return this._parent; }
    set parent(next) {
      if (this._parent) this._parent.children = this._parent.children.filter((child) => child !== this);
      this._parent = next;
      if (next) next.children.push(this);
    }
    setPosition(x, y, z) { Object.assign(this, { x, y, z }); }
    setScale(x, y, z) { Object.assign(this, { scaleX: x, scaleY: y, scaleZ: z }); }
    getComponent(Ctor) { return this._components.find((item) => item instanceof Ctor) || null; }
    addComponent(Ctor) { const item = new Ctor(); item.node = this; this._components.push(item); return item; }
    removeComponent(item) { this._components = this._components.filter((other) => other !== item); }
    removeFromParent() { this.parent = null; }
    destroy() { this.destroyed = true; }
  }
  const attributes = { spriteFrame: { ctor: SpriteFrame }, target: { ctor: Node }, _fontSize: { default: 40 } };
  const assets = {
    frame: new SpriteFrame('frame', 'icon'), texture: new Texture2D('texture', 'icon'), clip: new AnimationClip('clip', 'idle'), splash: new SpriteFrame('splash', 'splash'),
  };
  const scene = new Node('Main');
  const helper = new Node('Editor Scene Background'); helper._objFlags = 1096; helper.parent = scene;
  const canvas = new Node('Canvas'); canvas.parent = scene; canvas.addComponent(cc_Canvas);
  const classes = Object.fromEntries([...names].map(([Ctor, name]) => [name, Ctor]));
  return {
    scene, canvas, assets,
    cc: {
      Node, _BaseNode: Node, Vec3, Color, ValueType, Asset, SpriteFrame, Texture2D, AnimationClip, Prefab, Scene: Node, SceneAsset: class {}, Component,
      Label: cc_Label, Sprite: cc_Sprite, Button: cc_Button, Camera: cc_Camera, Animation: cc_Animation, Canvas: cc_Canvas,
      Class: { attr: (_Ctor, key) => attributes[key] || {} },
      js: {
        getClassByName: (name) => classes[name] || null,
        getClassName: (value) => names.get(typeof value === 'function' ? value : value.constructor) || '',
        isChildClassOf: (Ctor, Base) => Ctor === Base || Ctor.prototype instanceof Base,
      },
      director: { getScene: () => scene, isPaused: () => false },
      assetManager: { loadAny: ({ uuid }, cb) => (assets[uuid] ? cb(null, assets[uuid]) : cb(new Error(`No asset ${uuid}`))) },
      instantiate: (node) => Object.assign(new Node(node.name), { copyOf: node }),
    },
  };
}

function loadScene(t) {
  const engine = createEngine();
  const undo = [];
  const record = (name) => (...args) => undo.push([name, args[0]]);
  const editor = {
    Ipc: { sendToMain() {} },
    assetdb: { remote: { urlToUuid: (url) => (url.includes('default_sprite_splash') ? 'splash' : url.endsWith('icon.png/icon') ? 'frame' : '') } },
    serialize: (value) => JSON.stringify([{ __type__: 'cc.Prefab', name: value.name }]),
  };
  setGlobals(t, {
    cc: engine.cc,
    Editor: editor,
    _Scene: {
      Undo: Object.fromEntries(['recordNode', 'recordCreateNode', 'recordDeleteNode', 'recordAddComponent', 'recordRemoveComponent', 'commit', 'cancel']
        .map((name) => [name, record(name)])),
      PrefabUtils: {
        linkPrefab: (prefab, root) => { root._prefab = { asset: prefab, root }; },
        getDumpableNode: (node) => Object.assign(Object.create(Object.getPrototypeOf(node)), node),
      },
    },
  });
  const file = require.resolve('../scene');
  delete require.cache[file];
  t.after(() => { delete require.cache[file]; });
  return { ...engine, undo, module: require('../scene'), methods: require('../scene').methods };
}

test('2.x scene search uses engine class names and hides editor helper nodes', async (t) => {
  const { cc, canvas, methods } = loadScene(t);
  const title = new cc.Node('Title'); title.parent = canvas; title.addComponent(cc.Label);
  for (const component of ['Label', 'cc.Label']) {
    const found = await methods.findNodes({ component });
    assert.deepEqual(found.nodes.map((node) => node.path), ['Canvas/Title']);
    assert.deepEqual(found.nodes[0].components, ['Label']);
  }
  const info = await methods.getSceneInfo({});
  assert.deepEqual(info.nodes.map((node) => node.name), ['Canvas']);
  assert.equal(info.childCount, 1);
});

test('2.x scene edits are recorded for undo, and a failed edit is cancelled', async (t) => {
  const { canvas, methods, undo } = loadScene(t);
  const created = await methods.createNode({ name: 'Box', parentPath: 'Canvas' });
  assert.deepEqual(undo, [['recordCreateNode', created.uuid], ['commit', undefined]]);

  undo.length = 0;
  await methods.addComponent({ uuid: created.uuid, componentName: 'cc.Label' });
  assert.deepEqual(undo.map(([name]) => name), ['recordNode', 'recordAddComponent', 'commit']);

  undo.length = 0;
  await methods.removeComponent({ uuid: created.uuid, componentName: 'Label' });
  assert.deepEqual(undo.map(([name]) => name), ['recordRemoveComponent', 'commit']);

  undo.length = 0;
  await assert.rejects(methods.setNodeTransform({ uuid: created.uuid, position: { x: 'left' } }), /finite number/);
  assert.deepEqual(undo.map(([name]) => name), ['recordNode', 'cancel']);

  undo.length = 0;
  await methods.deleteNode({ uuid: created.uuid });
  assert.deepEqual(undo.map(([name]) => name), ['recordDeleteNode', 'commit']);
  assert.equal(canvas.children.length, 0);
});

test('2.x component properties accept JSON for colors, assets and nodes', async (t) => {
  const { cc, canvas, assets, methods } = loadScene(t);
  const node = new cc.Node('Play'); node.parent = canvas;
  const button = node.addComponent(cc.Button);
  const sprite = node.addComponent(cc.Sprite);
  const label = node.addComponent(cc.Label);
  const set = (componentName, propertyPath, value) => methods.setComponentProperty({ uuid: node.uuid, componentName, propertyPath, value });

  await set('Button', 'normalColor', { r: 200 });
  assert.ok(button.normalColor instanceof cc.Color);
  assert.deepEqual({ ...button.normalColor }, { r: 200, g: 2, b: 3, a: 255 });
  await set('Button', 'normalColor.g', 9);
  assert.equal(button.normalColor.g, 9);
  await set('Button', 'target', { path: 'Canvas' });
  assert.equal(button.target, canvas);
  await set('Sprite', 'spriteFrame', 'db://assets/ui/icon.png/icon');
  assert.equal(sprite.spriteFrame, assets.frame);
  await assert.rejects(set('Sprite', 'spriteFrame', { uuid: 'texture' }), /needs a cc\.SpriteFrame, got cc\.Texture2D/);
  await assert.rejects(set('Label', 'fontsize', 10), /Property not found/);

  await set('Label', 'fontSize', 12);
  await methods.resetComponentProperty({ uuid: node.uuid, componentName: 'Label', propertyPath: 'fontSize' });
  assert.equal(label.fontSize, 40);
  const inspected = await methods.inspectComponent({ uuid: node.uuid, componentName: 'Label' });
  assert.deepEqual(inspected.component.data, { string: '', fontSize: 40 });
});

test('2.x cameras, animations, sprites and Canvas use the 2.x fields', async (t) => {
  const { cc, canvas, assets, methods } = loadScene(t);
  const camera = await methods.createCamera({ name: 'UICam', parentPath: 'Canvas', priority: 3, visibility: 5 });
  assert.equal(camera.camera.priority, 3);
  await methods.setCameraProperties({ path: 'Canvas/UICam', projection: 1, near: 2, far: 50, orthoHeight: 100 });
  const native = canvas.children[0].getComponent(cc.Camera);
  assert.deepEqual([native.depth, native.cullingMask, native.ortho, native.nearClip, native.farClip, native.orthoSize], [3, 5, false, 2, 50, 100]);
  assert.equal((await methods.listCameras()).cameras[0].visibility, 5);

  const added = await methods.addAnimationClip({ path: 'Canvas', clipUuid: 'clip' });
  assert.deepEqual(added.clips, ['idle']);
  assert.deepEqual((await methods.listAnimations()).animations[0].clips, ['idle']);

  await methods.createSprite({ name: 'Box', parentPath: 'Canvas', width: 50, height: 60 });
  const sprite = canvas.children.find((node) => node.name === 'Box').getComponent(cc.Sprite);
  assert.equal(sprite.spriteFrame, assets.splash);
  assert.equal(sprite.sizeMode, cc.Sprite.SizeMode.CUSTOM);

  await assert.rejects(methods.createCanvas({}), /one Canvas/);
  await assert.rejects(methods.runSceneAsset({ sceneUuid: 'x' }), /open_scene/);
});

test('2.x prefab serialization links a copy and leaves the source node alone', async (t) => {
  const { cc, canvas, methods } = loadScene(t);
  const node = new cc.Node('Popup'); node.parent = canvas;
  const result = await methods.serializePrefabFromNode({ uuid: node.uuid, rootName: 'Panel', prefabName: 'Panel' });
  assert.equal(JSON.parse(result.content)[0].__type__, 'cc.Prefab');
  assert.equal(result.root.name, 'Panel');
  assert.equal(node._prefab, undefined);
  assert.equal(node.name, 'Popup');
});

test('a scene method that fails is not run again through the fallback', async (t) => {
  const { module } = loadScene(t);
  let calls = 0;
  const editor = { Ipc: { sendToMain() {} }, Scene: { callSceneScript: (_name, method, payload, cb) => {
    calls += 1;
    module[method]({ reply: cb }, payload);
  } } };
  await assert.rejects(adapter.callSceneScript('funplay-cocos-mcp', 'inspectNode', { path: 'Missing' }, editor), /Target node was not found/);
  assert.equal(calls, 1);
});

test('2.x asset types are translated and meta files stay small', async (t) => {
  const dir = tempProject(t);
  const file = path.join(dir, 'a.png');
  fs.writeFileSync(`${file}.meta`, JSON.stringify({ uuid: 'a' }));
  const types = [];
  const editor = { Ipc: { sendToMain() {} }, assetdb: {
    queryAssets: (_pattern, type, cb) => { types.push(type); cb(null, []); },
    urlToFspath: (url) => (url.endsWith('a.png') ? file : ''),
    loadMeta: () => ({ uuid: 'sub', _assetdb: { huge: true } }),
  } };
  for (const ccType of ['cc.SceneAsset', 'cc.Prefab', 'sp.SkeletonData', 'texture', undefined]) {
    await adapter.requestEditorMessage('asset-db', 'query-assets', [{ ccType }], editor);
  }
  assert.deepEqual(types, ['scene', 'prefab', 'spine', 'texture', null]);
  assert.deepEqual(await adapter.requestEditorMessage('asset-db', 'query-asset-meta', ['db://assets/a.png'], editor), { uuid: 'a' });
  assert.deepEqual(await adapter.requestEditorMessage('asset-db', 'query-asset-meta', ['db://assets/a.png/a'], editor), { uuid: 'sub' });
});

test('2.x save waits for the Scene panel, and open refuses to drop unsaved changes', async () => {
  let dirty = true;
  const opened = [];
  const editor = { currentSceneUuid: 'one', Ipc: {
    sendToMain() {},
    sendToAll: (_name, uuid) => { opened.push(uuid); editor.currentSceneUuid = uuid; },
    sendToPanel: (_panel, name, cb) => {
      if (name === 'scene:query-dirty-state') cb(null, { dirty });
      if (name === 'scene:stash-and-save') setTimeout(() => { dirty = false; }, 50);
    },
  } };
  await assert.rejects(adapter.requestEditorMessage('scene', 'open-scene', ['two'], editor), /unsaved changes/);
  assert.deepEqual(opened, []);
  assert.equal((await adapter.requestEditorMessage('scene', 'save-scene', [], editor)).verified, true);
  assert.equal((await adapter.requestEditorMessage('scene', 'open-scene', ['two'], editor)).verified, true);
});

test('2.x builder hides secrets, protects output and reports the end of a build', async (t) => {
  const projectPath = tempProject(t);
  let finish;
  const builds = [];
  setGlobals(t, { Editor: { Ipc: { sendToMain() {} }, Builder: { build: (options, cb) => { builds.push(options); finish = cb; } } } });
  const saved = { title: 'Game', platform: 'web-mobile', actualPlatform: 'web-mobile', buildPath: path.join(projectPath, 'build'), startScene: 's1',
    excludeScenes: ['s2'], debug: false, xxteaKey: 'secret-key', keystorePassword: 'secret-pass', buildHistory: [1] };
  const requestEditorMessage = async (channel, method) => ({
    'builder:query-current-state': { state: 'idle' }, 'builder:query-build-options': saved, 'scene:query-dirty': false,
    'asset-db:query-assets': [{ uuid: 's1', url: 'db://assets/V1.fire' }, { uuid: 's2', url: 'db://assets/V2.fire' }],
  })[`${channel}:${method}`];
  const builder = createCocosBuilder2x({ requestEditorMessage });

  const config = await builder.getConfig(projectPath, {});
  assert.doesNotMatch(JSON.stringify(config), /secret/);
  assert.deepEqual(config.options.scenes, ['db://assets/V1.fire']);
  await assert.rejects(builder.build(projectPath, { options: { startScene: 'assets/V2.fire' } }), /start scene is missing or excluded/);
  await assert.rejects(builder.build(projectPath, { options: { xxteaKey: 'x' } }), /Unsupported build option/);
  await assert.rejects(builder.build(projectPath, { options: { buildPath: '../outside' } }));

  const started = await builder.build(projectPath, {});
  assert.doesNotMatch(JSON.stringify(started), /secret/);
  assert.deepEqual(builds[0].scenes, ['s1']);
  await assert.rejects(builder.build(projectPath, {}), /already building/);
  finish();
  assert.equal((await builder.getStatus()).result.lastBuild.state, 'success');
  fs.mkdirSync(started.outputPath, { recursive: true });
  await assert.rejects(builder.build(projectPath, {}), /already exists/);
});

test('2.x diagnostics, logs, tools and Skills match the host', (t) => {
  const projectPath = tempProject(t);
  const creator = tempProject(t);
  const compiler = path.join(creator, 'node_modules', 'typescript', 'lib', 'tsc.js');
  fs.mkdirSync(path.dirname(compiler), { recursive: true });
  fs.writeFileSync(compiler, '');
  assert.equal(findTypescriptCommand(projectPath, { platform: 'win32', editorPath: creator }).compiler, compiler);

  const logfile = path.join(creator, 'CocosCreator.log');
  fs.writeFileSync(logfile, 'hello');
  setGlobals(t, { Editor: { logfile, Ipc: { sendToMain() {} } } });
  assert.equal(getRecentProjectLogs(projectPath)[0].path, 'editor:CocosCreator.log');
  clearProjectLogFiles(projectPath);
  assert.equal(fs.readFileSync(logfile, 'utf8'), 'hello');

  const registry = createToolRegistry({ getRuntimeContext: () => ({ projectPath, config: { toolProfile: 'full' } }), sceneBridge: {}, interactionLog: { add() {} } });
  const names = registry.listTools().map((tool) => tool.name);
  assert.equal(names.includes('pause_runtime'), false);
  assert.equal(names.includes('build_project'), true);
  const skills = getProjectSkillsState(projectPath, {}).builtIns.map((skill) => skill.skillId);
  assert.equal(skills.includes('cocos-2x-development'), true);
  assert.equal(skills.includes('cocos-gameplay-scripting'), false);
  assert.equal(skills.includes('cocos-mcp-workflow'), true);
});

test('2.x nodes can be created under a parent given by uuid', async (t) => {
  const { cc, canvas, methods } = loadScene(t);
  const first = new cc.Node('Row'); first.parent = canvas;
  const second = new cc.Node('Row'); second.parent = canvas;
  const label = await methods.createLabel({ name: 'Text', parentUuid: second.uuid });
  assert.deepEqual([first.children.length, second.children[0].uuid], [0, label.uuid]);
  await assert.rejects(methods.createNode({ name: 'X', parentUuid: 'gone' }), /Parent not found: gone/);
});

test('2.x builder reports a held build and lets go of a dropped one', async (t) => {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'funplay-2x-held-'));
  const previous = global.Editor;
  const state = { state: 'idle' };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.after(() => { global.Editor = previous; fs.rmSync(projectPath, { recursive: true, force: true }); });
  global.Editor = { Builder: { build() { state.state = 'start'; } } };
  const builder = createCocosBuilder2x({ requestEditorMessage: async (channel, method) => ({
    'query-current-state': { ...state }, 'query-dirty': false,
    'query-build-options': { platform: 'web-mobile', buildPath: 'build', startScene: 's1', excludeScenes: [] },
    'query-assets': [{ uuid: 's1', url: 'db://assets/V1.fire' }],
  }[method]) });

  await builder.build(projectPath, {});
  assert.equal((await builder.getStatus()).result.stalled, false);
  now += 61 * 1000;
  assert.match((await builder.getStatus()).summary, /build plugin/);
  state.state = 'idle';
  assert.equal((await builder.getStatus()).result.lastBuild.state, 'unknown');
  assert.equal((await builder.build(projectPath, {})).state, 'building');
});

test('2.x asset changes leave the queue when Creator hangs on an import', async () => {
  const nodes = [{ data: { name: 'update' } }];
  const link = () => nodes.forEach((node, index) => { node.next = nodes[index + 1] || null; });
  link();
  const assetdb = {
    _tasks: {
      get _tasks() { return { head: nodes[0] }; },
      workersList: () => [{ data: { name: 'refresh' } }],
      remove(match) { for (const node of nodes.filter(match)) nodes.splice(nodes.indexOf(node), 1); link(); },
    },
    create() { nodes.push({ data: { name: 'create' } }); link(); },
    delete(_urls, callback) { callback(null, ['done']); },
  };
  await assert.rejects(adapter.changeAssets2x(assetdb, 'create', ['db://assets/a.fire', ''], 20), /busy with 'refresh'\. The change was cancelled/);
  assert.deepEqual(nodes.map((node) => node.data.name), ['update']);
  assert.deepEqual(await adapter.changeAssets2x(assetdb, 'delete', [['db://assets/a.fire']], 20), ['done']);
});
