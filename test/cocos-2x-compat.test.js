'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const adapter = require('../lib/cocos-adapter');
const assets = require('../lib/assets');
const scenes = require('../lib/scenes');
const { getGlobalExtensionsDirectory } = require('../lib/global-install');
const { getPreviewMode } = require('../lib/tools/cocos-project');

function withMockEditor(t, mockEditor) {
  const previous = global.Editor;
  global.Editor = mockEditor;
  t.after(() => {
    if (previous === undefined) delete global.Editor;
    else global.Editor = previous;
  });
}

test('adapter detects Cocos 2.4.x vs 3.8+ hosts accurately', () => {
  const editor3x = { Message: { request: async () => ({}) } };
  const editor2x = {
    versions: { CocosCreator: '2.4.9' },
    Ipc: { sendToMain: () => {} },
    assetdb: {},
    Scene: { callSceneScript: () => {} },
    Panel: { extend: (def) => def },
  };

  assert.equal(adapter.isCocos3x(editor3x), true);
  assert.equal(adapter.isCocos2x(editor3x), false);
  assert.equal(adapter.isCocos3x(editor2x), false);
  assert.equal(adapter.isCocos2x(editor2x), true);
  assert.equal(adapter.getDefaultSceneExtension(editor2x), '.fire');
  assert.equal(adapter.getDefaultSceneExtension(editor3x), '.scene');
});

test('detectCocosVersion falls back to project.json on Cocos 2.x', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'funplay-c2x-ver-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tempDir, 'project.json'), JSON.stringify({ version: '2.4.9' }));

  assert.equal(adapter.detectCocosVersion(null, tempDir), '2.4.9');
  assert.equal(adapter.detectCocosVersion({ versions: { CocosCreator: '2.4.11' } }, tempDir), '2.4.11');
});

test('adapter bridges Cocos 2.4.x assetdb, scene IPC, preview URL and selection', async (t) => {
  const sentMessages = [];
  const mockEditor = {
    versions: { CocosCreator: '2.4.9' },
    PreviewServer: { previewPort: 7456 },
    Ipc: {
      sendToMain: (msg, ...args) => sentMessages.push({ target: 'main', msg, args }),
      sendToPanel: (panel, msg, ...args) => sentMessages.push({ target: panel, msg, args }),
      sendToAll: (msg, ...args) => sentMessages.push({ target: 'all', msg, args }),
    },
    Selection: {
      select: () => {},
      clear: () => {},
      curActivate: (type) => (type === 'node' ? 'node-uuid-1' : 'asset-uuid-1'),
      curSelection: (type) => (type === 'node' ? ['node-uuid-1'] : ['asset-uuid-1']),
      curGlobalActivate: () => ({ type: 'node', id: 'node-uuid-1' }),
    },
    assetdb: {
      queryAssets: (pattern, _type, cb) => {
        cb(null, [{ uuid: 'scene-1', url: 'db://assets/scene/Main.fire', path: '/proj/assets/scene/Main.fire', type: 'scene' }]);
      },
      assetInfoByUuid: (uuid) => (uuid === 'scene-1'
        ? { uuid: 'scene-1', url: 'db://assets/scene/Main.fire', path: '/proj/assets/scene/Main.fire', type: 'scene' }
        : null),
      assetInfo: (url) => (url === 'db://assets/scene/Main.fire'
        ? { uuid: 'scene-1', url: 'db://assets/scene/Main.fire', path: '/proj/assets/scene/Main.fire', type: 'scene' }
        : null),
      uuidToUrl: (uuid) => (uuid === 'scene-1' ? 'db://assets/scene/Main.fire' : ''),
      urlToUuid: (url) => (url === 'db://assets/scene/Main.fire' ? 'scene-1' : ''),
      refresh: (url, cb) => cb(null, { refreshed: url }),
    },
    Scene: {
      callSceneScript: (pkg, method, payload, cb) => cb(null, { pkg, method, payload }),
    },
  };

  withMockEditor(t, mockEditor);

  const list = await assets.listAssets();
  assert.equal(list.length, 1);
  assert.equal(list[0].uuid, 'scene-1');
  assert.equal(list[0].imported, true);

  const info = await assets.queryAssetInfo('assets/scene/Main.fire');
  assert.equal(info.uuid, 'scene-1');

  const selection = assets.getCurrentSelection();
  assert.deepEqual(selection, { asset: 'asset-uuid-1', node: 'node-uuid-1', type: 'node' });

  const sceneRes = await adapter.callSceneScript('funplay-cocos-mcp', 'getSceneInfo', { maxDepth: 2 });
  assert.equal(sceneRes.method, 'getSceneInfo');

  await adapter.requestEditorMessage('scene', 'save-scene', []);
  assert.equal(sentMessages.some((item) => item.msg === 'scene:stash-and-save'), true);

  const preview = await getPreviewMode();
  assert.equal(preview.mode, 'browser');
  assert.equal(preview.localUrl, 'http://localhost:7456');
});

test('normalizeSceneTarget defaults to .fire on Cocos 2.x and preserves .scene/.fire', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'funplay-c2x-scene-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tempDir, 'assets'), { recursive: true });

  withMockEditor(t, {
    versions: { CocosCreator: '2.4.9' },
    Ipc: { sendToMain: () => {} },
  });

  const target = scenes.normalizeSceneTarget(tempDir, 'scenes/Level1');
  assert.equal(target.dbUrl, 'db://assets/scenes/Level1.fire');
  assert.equal(target.sceneName, 'Level1');
});

test('global install directory targets .CocosCreator/packages on Cocos 2.x', () => {
  const dir = getGlobalExtensionsDirectory({
    editorHomePath: '/home/dev/.CocosCreator',
    editorVersion: '2.4.9',
  });
  assert.equal(path.basename(dir), 'packages');
});

test('browser.js exposes both Cocos 3.x methods and Cocos 2.4.x IPC messages', async () => {
  const browser = require('../browser');
  assert.equal(typeof browser.methods.getStatus, 'function');
  assert.equal(typeof browser.messages['get-status'], 'function');
  assert.equal(typeof browser.messages['open-panel'], 'function');

  const reply = await new Promise((resolve, reject) => {
    browser.messages['get-status']({
      reply(err, result) {
        if (err) reject(new Error(err));
        else resolve(result);
      },
    });
  });
  assert.equal(typeof reply.version, 'string');
  assert.equal(typeof reply.port, 'number');
});

test('scene.js runs on Cocos 2.4.x runtime (global cc without UITransform, _components, event.reply)', async (t) => {
  const previousCc = global.cc;
  const previousEditor = global.Editor;

  class MockColor {
    constructor(r = 255, g = 255, b = 255, a = 255) {
      this.r = r; this.g = g; this.b = b; this.a = a;
    }
    clone() { return new MockColor(this.r, this.g, this.b, this.a); }
  }
  MockColor.WHITE = new MockColor(255, 255, 255, 255);

  class MockVec3 {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  }

  class MockComponent {
    constructor() { this.enabled = true; }
  }
  class MockLabel extends MockComponent {}
  class MockSprite extends MockComponent {}
  class MockButton extends MockComponent {}
  class MockCanvas extends MockComponent {}
  class MockCamera extends MockComponent {}
  class MockAnimation extends MockComponent {}
  class MockAnimationClip {}
  class MockPrefab {}
  class MockSceneAsset {}

  let uuidSeq = 1;
  class MockNode {
    constructor(name = 'Node') {
      this.name = name;
      this.uuid = `u-${uuidSeq++}`;
      this.active = true;
      this.group = 'default';
      this.groupIndex = 0;
      this.x = 0; this.y = 0; this.z = 0;
      this.scaleX = 1; this.scaleY = 1; this.scaleZ = 1;
      this.angle = 0;
      this.width = 0; this.height = 0;
      this.anchorX = 0.5; this.anchorY = 0.5;
      this.color = MockColor.WHITE.clone();
      this.opacity = 255;
      this.children = [];
      this._components = [];
      this._parent = null;
    }
    get parent() { return this._parent; }
    set parent(next) {
      if (this._parent) {
        this._parent.children = this._parent.children.filter((c) => c !== this);
      }
      this._parent = next;
      if (next && !next.children.includes(this)) next.children.push(this);
    }
    setPosition(x, y, z = 0) { this.x = x; this.y = y; this.z = z; }
    setScale(x, y, z = 1) { this.scaleX = x; this.scaleY = y; this.scaleZ = z; }
    setContentSize(w, h) { this.width = w; this.height = h; }
    setAnchorPoint(x, y) { this.anchorX = x; this.anchorY = y; }
    getComponent(Ctor) { return this._components.find((c) => c instanceof Ctor) || null; }
    addComponent(Ctor) {
      const comp = new Ctor();
      comp.node = this;
      this._components.push(comp);
      return comp;
    }
  }

  const rootScene = new MockNode('MainScene');
  const canvasNode = new MockNode('Canvas');
  canvasNode.parent = rootScene;
  canvasNode.addComponent(MockCanvas);

  global.cc = {
    Node: MockNode,
    Vec3: MockVec3,
    Color: MockColor,
    Component: MockComponent,
    Label: MockLabel,
    Sprite: MockSprite,
    Button: MockButton,
    Canvas: MockCanvas,
    Camera: MockCamera,
    Animation: MockAnimation,
    AnimationClip: MockAnimationClip,
    Prefab: MockPrefab,
    Scene: MockNode,
    SceneAsset: MockSceneAsset,
    director: { getScene: () => rootScene, isPaused: () => false },
    js: { getClassByName: () => null },
    assetManager: { loadAny: (_req, cb) => cb(null, new MockPrefab()) },
  };
  global.Editor = { Ipc: { sendToMain: () => {} }, serialize: (obj) => JSON.stringify([obj]) };

  const scenePath = require.resolve('../scene');
  delete require.cache[scenePath];
  t.after(() => {
    delete require.cache[scenePath];
    if (previousCc === undefined) delete global.cc;
    else global.cc = previousCc;
    if (previousEditor === undefined) delete global.Editor;
    else global.Editor = previousEditor;
  });

  const sceneModule = require('../scene');
  assert.equal(typeof sceneModule.getSceneInfo, 'function');
  assert.equal(typeof sceneModule.createLabel, 'function');

  const labelResult = await new Promise((resolve, reject) => {
    sceneModule.createLabel({
      reply(err, res) {
        if (err) reject(new Error(err));
        else resolve(res);
      },
    }, { parentPath: 'Canvas', name: 'Title', text: 'Xin chao', width: 240, height: 80, color: '#ff0000' });
  });

  assert.equal(labelResult.created, true);
  assert.equal(labelResult.path, 'Canvas/Title');
  const titleNode = canvasNode.children.find((c) => c.name === 'Title');
  assert.equal(titleNode.width, 240);
  assert.equal(titleNode.height, 80);
  assert.equal(titleNode.color.r, 255);
  assert.equal(titleNode.color.g, 0);

  const inspected = await new Promise((resolve, reject) => {
    sceneModule.inspectNode({
      reply(err, res) {
        if (err) reject(new Error(err));
        else resolve(res);
      },
    }, { path: 'Canvas/Title' });
  });
  assert.deepEqual(inspected.size, { width: 240, height: 80 });
  assert.deepEqual(inspected.components, ['MockLabel']);
});

test('panel/shared.js uses Editor.Panel.extend and adapts UI tags on Cocos 2.4.x', (t) => {
  const panelSharedPath = require.resolve('../panel/shared');
  delete require.cache[panelSharedPath];

  let extendedDef = null;
  withMockEditor(t, {
    Panel: {
      extend: (def) => {
        extendedDef = def;
        return def;
      },
    },
    Ipc: {
      sendToMain: (_msg, cb) => cb(null, { ok: true }),
    },
  });
  t.after(() => {
    delete require.cache[panelSharedPath];
  });

  const { createPanel } = require('../panel/shared');
  const panel = createPanel('dashboard');
  assert.ok(extendedDef);
  assert.equal(panel, extendedDef);
  assert.equal(panel.template.includes('<ui-select'), false);
  assert.equal(panel.template.includes('<select class="mcp-native-select"'), true);
  assert.equal(typeof panel.refresh, 'function');
  assert.equal(typeof panel.ready, 'function');
});
