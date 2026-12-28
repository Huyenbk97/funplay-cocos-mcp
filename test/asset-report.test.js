'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { reportAssetSizes } = require('../lib/tools/asset-report');

let counter = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

function png(width, height, bytes) {
  const buffer = Buffer.alloc(bytes);
  buffer.writeUInt32BE(0x89504e47, 0);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function project(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'funplay-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, [content, meta]] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (content !== null) fs.writeFileSync(target, content);
    if (meta) fs.writeFileSync(`${target}.meta`, JSON.stringify(meta));
  }
  return dir;
}

const paths = (list) => list.map((item) => item.path.slice('assets/'.length)).sort();

test('references are followed from scenes through prefabs, sub-assets and Spine files', async (t) => {
  const ids = Object.fromEntries(['prefab', 'hero', 'icon', 'frame2x', 'old', 'spine', 'splash'].map((name) => [name, uuid()]));
  const dir = project(t, {
    'assets/Main.scene': [JSON.stringify([{ __uuid__: ids.prefab }, { __uuid__: ids.spine }]), { uuid: uuid() }],
    'assets/Popup.prefab': [JSON.stringify([{ __uuid__: `${ids.icon}@f9941` }, { __uuid__: ids.frame2x }]), { uuid: ids.prefab }],
    'assets/icon.png': [png(512, 256, 900), { uuid: ids.icon, subMetas: { f9941: { uuid: `${ids.icon}@f9941`, userData: { imageUuidOrDatabaseUri: `${ids.icon}@6c48a` } } } }],
    'assets/hero.png': [png(8, 8, 300), { uuid: ids.hero, subMetas: { hero: { uuid: ids.frame2x, rawTextureUuid: ids.hero } } }],
    'assets/boss.json': ['{"skeleton":{}}', { uuid: ids.spine }],
    'assets/boss.atlas': ['\nboss page.png\nsize: 8,8\n', { uuid: uuid() }],
    'assets/boss page.png': [png(8, 8, 200), { uuid: uuid() }],
    'assets/old.png': [png(8, 8, 700), { uuid: ids.old }],
    'assets/raw.psd': ['x'.repeat(5000), null],
    'assets/splash.png': [png(8, 8, 100), { uuid: ids.splash }],
    'assets/Game.ts': ['export class Game {}', { uuid: uuid() }],
    'settings/v2/packages/project.json': [JSON.stringify({ splash: ids.splash }), null],
  });
  const report = await reportAssetSizes(dir);
  assert.deepEqual(paths(report.unused.largest), ['old.png', 'raw.psd']);
  assert.equal(report.unused.bytes, 5700);
  assert.deepEqual(paths(report.inBuild.largestImages), ['boss page.png', 'hero.png', 'icon.png', 'splash.png']);
  assert.deepEqual(report.inBuild.largestImages[0], { path: 'assets/icon.png', bytes: 900, width: 512, height: 256, memoryBytes: 512 * 256 * 4 });
  assert.equal(report.bundledWithoutReference.files, 0);
});

test('bundle files count as built, and only those without a name in code are listed', async (t) => {
  const used = uuid();
  const file = (name) => ({ [`assets/resources/${name}`]: [name.endsWith('.png') ? png(4, 4, 50) : 'x'.repeat(40), { uuid: uuid() }] });
  const dir = project(t, {
    'assets/Main.fire': [JSON.stringify([{ __uuid__: used }]), { uuid: uuid() }],
    'assets/resources/linked.png': [png(4, 4, 60), { uuid: used }],
    ...file('sfx/coin.mp3'), ...file('level_12.png'), ...file('skins/a/red.png'), ...file('forgotten.png'),
    'assets/shop': [null, { uuid: uuid(), userData: { isBundle: true } }],
    'assets/shop/banner.png': [png(4, 4, 70), { uuid: uuid() }],
    'assets/Game.js': ["cc.resources.load('sfx/coin'); cc.resources.load(`level_${n}`); cc.resources.loadDir('skins');", { uuid: uuid() }],
  });
  fs.mkdirSync(path.join(dir, 'assets/shop'), { recursive: true });
  const report = await reportAssetSizes(dir);
  assert.deepEqual(report.bundles.sort(), ['resources', 'shop']);
  assert.deepEqual(paths(report.bundledWithoutReference.largest), ['resources/forgotten.png', 'shop/banner.png']);
  assert.equal(report.unused.files, 0);

  const scoped = await reportAssetSizes(dir, { path: 'db://assets/shop/', limit: 1 });
  assert.deepEqual(paths(scoped.bundledWithoutReference.largest), ['shop/banner.png']);
  assert.equal(scoped.inBuild.files, 1);
});

test('scenes limits the build without calling the rest unused, and fileId is not a reference', async (t) => {
  const ids = Object.fromEntries(['a', 'b', 'inA', 'inB', 'ext'].map((name) => [name, uuid()]));
  const dir = project(t, {
    'assets/A.scene': [JSON.stringify([{ __uuid__: ids.inA }, { fileId: ids.b, _id: ids.b }]), { uuid: ids.a }],
    'assets/B.scene': [JSON.stringify([{ __uuid__: ids.inB }]), { uuid: ids.b }],
    'assets/a.png': [png(4, 4, 30), { uuid: ids.inA }],
    'assets/b.png': [png(4, 4, 40), { uuid: ids.inB }],
    'assets/ext.png': [png(4, 4, 50), { uuid: ids.ext }],
    'extensions/sdk/assets/Tool.prefab': [JSON.stringify([{ __uuid__: ids.ext }]), null],
    'settings/project.json': [JSON.stringify({ scene: ids.b }), null],
  });
  const report = await reportAssetSizes(dir, { scenes: ['A'] });
  assert.deepEqual(report.scenes, ['assets/A.scene']);
  assert.deepEqual(paths(report.inBuild.largestImages), ['a.png', 'ext.png']);
  assert.deepEqual(paths(report.onlyInOtherScenes.largest), ['B.scene', 'b.png']);
  assert.equal(report.unused.files, 0);
  assert.match(report.summary, /2 files .* only needed by scenes outside this build/);
  await assert.rejects(reportAssetSizes(dir, { scenes: ['C'] }), /Scene not found: C/);
});

test('bad input is refused', async (t) => {
  const dir = project(t, { 'assets/a.txt': ['a', null] });
  await assert.rejects(reportAssetSizes(dir, { path: 'missing' }), /Folder not found/);
  await assert.rejects(reportAssetSizes(dir, { path: '../../etc' }), /outside/);
  await assert.rejects(reportAssetSizes(dir, { limit: 0 }), /limit/);
});
