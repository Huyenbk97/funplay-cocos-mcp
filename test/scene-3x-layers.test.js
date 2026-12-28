'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const DEFAULT = 1 << 30;
const UI_2D = 1 << 25;

// A small stand-in for the parts of the 3.x engine that the create methods use.
function createEngine() {
  class Node {
    constructor(name) {
      Object.assign(this, { name, uuid: `uuid-${name}`, layer: DEFAULT, children: [], components: [], active: true });
    }
    set parent(value) { this._parent = value; value.children.push(this); }
    get parent() { return this._parent; }
    getComponent(type) { return this.components.find((item) => item instanceof type) || null; }
    addComponent(type) { const item = new type(); item.node = this; this.components.push(item); return item; }
    setPosition() {}
    setScale() {}
    setRotationFromEuler() {}
  }
  class Scene extends Node {}
  class UITransform { setContentSize() {} }
  class Color { clone() { return this; } }
  Color.WHITE = new Color();
  const scene = new Scene('scene');
  const parts = ['Label', 'Button', 'Sprite', 'Canvas', 'Widget', 'Camera', 'Animation', 'AnimationClip', 'Component', 'EventHandler', 'Prefab', 'SceneAsset', 'Vec3', 'Quat'];
  return {
    ...Object.fromEntries(parts.map((name) => [name, class {}])),
    Node, Scene, UITransform, Color,
    Layers: { Enum: { DEFAULT, UI_2D } },
    director: { getScene: () => scene },
    js: { getClassName: (type) => type.name },
  };
}

test('new 3.x nodes take the layer that their camera draws', async (t) => {
  const previous = global.cc;
  const sceneFile = require.resolve('../scene.js');
  delete require.cache[sceneFile];
  global.cc = createEngine();
  t.after(() => { global.cc = previous; delete require.cache[sceneFile]; });
  const { methods } = require(sceneFile);
  const root = global.cc.director.getScene();

  await methods.createCanvas({ name: 'Canvas' });
  await methods.createButton({ name: 'OK', parentPath: 'Canvas' });
  await methods.createLabel({ name: 'Loose' });
  await methods.createNode({ name: 'Enemy' });
  await methods.createNode({ name: 'Panel', parentPath: 'Canvas' });

  const [canvas, loose, enemy] = root.children;
  const [camera, button, panel] = canvas.children;
  assert.deepEqual([canvas, camera, button, button.children[0], loose, panel].map((node) => node.layer), [UI_2D, UI_2D, UI_2D, UI_2D, UI_2D, UI_2D]);
  assert.equal(enemy.layer, DEFAULT);
  assert.equal(canvas.getComponent(global.cc.Canvas).cameraComponent.node, camera);

  const helper = new global.cc.Node('Editor Scene Background');
  helper._objFlags = 1 << 10;
  helper.parent = root;
  const { nodes } = await methods.getHierarchy({ includeTransform: false });
  assert.deepEqual(nodes.map((node) => node.name), ['Canvas', 'Loose', 'Enemy']);
});
