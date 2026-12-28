'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { checkPlayableBuild, detectNetwork, splitHtml } = require('../lib/tools/playable-check');

function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const data = zlib.deflateRawSync(raw);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(raw.length, 24); entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const list = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, list, end]);
}

function project(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'funplay-playable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const codes = (item, level) => item.issues.filter((issue) => !level || issue.level === level).map((issue) => issue.code);
const page = (body, head = '') => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;
const LINKS = 'var a="https://apps.apple.com/app/id1",g="https://play.google.com/store/apps/details?id=x";';
const TIKTOK_SDK = '<script src="https://sf16-muse-va.ibytedtos.com/obj/union-fe-nc-i18n/playable/sdk/playable-sdk.js"></script>';

test('the network comes from the file or folder name', () => {
  assert.equal(detectNetwork('build/v1/AL/game_v1_AL.html'), 'applovin');
  assert.equal(detectNetwork('build/facebook/index.html'), 'meta');
  assert.equal(detectNetwork('build/v1/GG/game_GG_landscape.zip'), 'google');
  assert.equal(detectNetwork('build/web-mobile'), '');
});

test('a store call in a comment or in packed data does not count', async (t) => {
  const good = page(`<script>${LINKS}mraid.addEventListener("viewableChange",f);function go(){mraid.open(a)}</script>`);
  const commentOnly = page(`<!-- mraid.open(url) --><script type="text/plain">mraid.open(url)</script><script>${LINKS}</script>`);
  const dir = project(t, { 'build/UN/a_UN.html': good, 'build/AL/a_AL.html': commentOnly });
  const { ok, packages } = await checkPlayableBuild(dir, {});
  assert.equal(ok, false);
  assert.deepEqual(packages.map((item) => [item.network, item.status]), [['applovin', 'fail'], ['unity', 'pass']]);
  assert.deepEqual(codes(packages[0]), ['store-call']);
});

test('packed code turns a missing store call into a warning', async (t) => {
  const packed = `<script type="text/plain">${'ab<!--'.repeat(30000)}</script>`;
  const dir = project(t, { 'build/a_AL.html': page(`${packed}<script>${LINKS}</script>`), 'build/b_AL.html': page(`<script>var p="${'A'.repeat(8 * 1024 * 1024)}";</script>`) });
  const { packages } = await checkPlayableBuild(dir, { path: 'build' });
  assert.equal(packages[0].status, 'warn');
  assert.deepEqual(codes(packages[0]), ['store-call']);
  assert.equal(packages[1].packedBytes, 8 * 1024 * 1024);
  assert.deepEqual(codes(packages[1], 'error'), ['size']);
});

test('external, missing and one-store links are reported', async (t) => {
  const html = page('<img src="https://cdn.site.com/a.png"><script src="//cdn.site.com/x.js"></script><script src="res.js"></script><script src="mraid.js"></script>'
    + '<script>mraid.open("https://apps.apple.com/app/id1");fetch("https://api.track.io/e");var ns="http://www.w3.org/2000/svg"</script>');
  const dir = project(t, { 'out/game_AL.html': html });
  const { packages: [item] } = await checkPlayableBuild(dir, { path: 'out/game_AL.html' });
  assert.deepEqual(codes(item, 'error'), ['external-file', 'missing-file']);
  assert.deepEqual(codes(item, 'warning'), ['external-url', 'store-link']);
  const other = item.issues.find((issue) => issue.code === 'external-url').message;
  assert.match(other, /api\.track\.io/);
  assert.doesNotMatch(other, /w3\.org/);
});

test('Meta has a smaller limit for HTML than for ZIP', async (t) => {
  const filler = Array.from({ length: 2.5 * 1024 * 1024 }, (_, index) => ' \n\t;'[index % 4]).join('');
  const html = page(`<script>FbPlayableAd.onCTAClick();${filler}</script>`);
  const dir = project(t, { 'build/a_FB.html': html, 'build/a_FB.zip': zip({ 'index.html': html }) });
  const { packages } = await checkPlayableBuild(dir, {});
  assert.deepEqual(packages.map((item) => item.status), ['fail', 'pass']);
  assert.deepEqual(codes(packages[0]), ['size']);
});

test('TikTok needs a valid config.json and its SDK, and refuses mraid.js', async (t) => {
  const html = page(`${TIKTOK_SDK}<script>window.openAppStore()</script>`);
  const dir = project(t, {
    'build/good_TT.zip': zip({ 'index.html': html, 'config.json': '\uFEFF{"playable_orientation":0}' }),
    'build/bad_TT.zip': zip({ 'index.html': page('<script src="mraid.js"></script><script>openAppStore()</script>'), 'config.json': '{"playable_orientation":"1"}' }),
    'build/nested_TT.zip': zip({ 'game/index.html': html, 'game/config.json': '{}' }),
    'build/page_TT.html': html,
  });
  const { packages } = await checkPlayableBuild(dir, {});
  const byName = Object.fromEntries(packages.map((item) => [path.basename(item.path), item]));
  assert.equal(byName['good_TT.zip'].status, 'pass');
  assert.deepEqual(codes(byName['bad_TT.zip']), ['config-json', 'mraid-tag', 'sdk']);
  assert.deepEqual(codes(byName['nested_TT.zip']), ['config-json', 'entry']);
  assert.deepEqual(codes(byName['page_TT.html']), ['format']);
});

test('an unpacked Creator build is one package, and bad input is explained', async (t) => {
  const dir = project(t, {
    'build/web-mobile/index.html': page('<script src="index.js"></script>'), 'build/web-mobile/index.js': 'FbPlayableAd.onCTAClick()',
    'build/x_GG.zip': 'not a zip', 'other/readme.txt': 'x',
  });
  const single = await checkPlayableBuild(dir, { path: 'build/web-mobile', network: 'meta' });
  assert.deepEqual([single.packages.length, single.packages[0].status, single.packages[0].fileCount], [1, 'pass', 2]);
  const all = await checkPlayableBuild(dir, {});
  assert.deepEqual(all.packages.map((item) => item.path), ['build/web-mobile', 'build/x_GG.zip']);
  assert.deepEqual(codes(all.packages[1]), ['unreadable']);
  await assert.rejects(checkPlayableBuild(dir, { path: 'other' }), /No \.html or \.zip/);
  await assert.rejects(checkPlayableBuild(dir, { path: '../' }), /outside/);
  await assert.rejects(checkPlayableBuild(dir, { network: 'nope' }), /Unknown network/);
});

test('splitHtml keeps markup, code and data apart', () => {
  const parts = splitHtml('<p><!-- <script>no()</script> --><script type="application/json">{"u":1}</script><SCRIPT>yes("<!--")</SCRIPT><b>');
  assert.equal(parts.code.trim(), 'yes("<!--")');
  assert.equal(parts.data, '{"u":1}');
  assert.match(parts.markup, /<b>/);
});
