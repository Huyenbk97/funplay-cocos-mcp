'use strict';

const fs = require('fs');
const path = require('path');
const { resolveProjectFilePath } = require('../path-safety');

const MAX_FILES = 50000;
const MAX_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;

const TYPES = Object.freeze({
  image: ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tga', '.hdr', '.exr', '.psd', '.tif', '.tiff'],
  audio: ['.mp3', '.ogg', '.wav', '.m4a', '.aac', '.pcm'],
  video: ['.mp4', '.webm', '.mov'],
  font: ['.ttf', '.otf', '.woff', '.fnt', '.labelatlas'],
  model: ['.fbx', '.gltf', '.glb', '.mesh', '.skeleton'],
  animation: ['.anim', '.animgraph', '.animgraphvari', '.animask', '.skel', '.dbbin'],
  scene: ['.scene', '.fire'],
  prefab: ['.prefab'],
  material: ['.mtl', '.effect', '.chunk', '.pmtl', '.rt'],
  script: ['.ts', '.js', '.mjs', '.cjs'],
  data: ['.json', '.plist', '.atlas', '.txt', '.xml', '.csv', '.bin', '.tmx', '.tsx', '.pac'],
});
const TYPE_BY_EXTENSION = new Map();
for (const [type, extensions] of Object.entries(TYPES)) extensions.forEach((extension) => TYPE_BY_EXTENSION.set(extension, type));

// Serialized assets that hold uuids of other assets.
const UUID_TEXT = new Set(['.scene', '.fire', '.prefab', '.anim', '.animgraph', '.animgraphvari', '.animask', '.mtl', '.pmtl', '.labelatlas', '.json', '.rt']);
// Text formats that name neighbouring files instead.
const NAME_TEXT = new Set(['.atlas', '.fnt', '.plist', '.tmx', '.tsx', '.txt', '.json', '.gltf']);
// Compiled or packed by rules of their own, so a missing reference says nothing.
const NOT_JUDGED = new Set(['.ts', '.js', '.mjs', '.cjs', '.effect', '.chunk', '.pac']);
const SPINE_DATA = new Set(['.json', '.skel']);
// These hold the identity of a node, not a link, even when the value equals the uuid of an asset.
const IDENTITY_FIELD = /"(?:fileId|_id)"\s*:\s*"[^"]*"/g;
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function findUuids(text) {
  return new Set((String(text).replace(IDENTITY_FIELD, '').match(UUID_PATTERN) || []).map((uuid) => uuid.toLowerCase()));
}

// A meta file defines the uuid of the asset and of its sub-assets. Any other uuid in it is a reference.
function readMeta(text) {
  const own = new Set();
  let meta = null;
  try {
    meta = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    return { own, references: new Set(), isBundle: false };
  }
  const visit = (item) => {
    if (!item || typeof item !== 'object') return;
    if (typeof item.uuid === 'string') findUuids(item.uuid).forEach((uuid) => own.add(uuid));
    Object.values(item.subMetas || {}).forEach(visit);
  };
  visit(meta);
  const references = findUuids(text);
  own.forEach((uuid) => references.delete(uuid));
  return { own, references, isBundle: Boolean(meta && (meta.isBundle || meta.userData && meta.userData.isBundle)) };
}

async function readImageSize(filePath, extension) {
  if (!['.png', '.jpg', '.jpeg'].includes(extension)) return null;
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(extension === '.png' ? 24 : 256 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead >= 24 && buffer.readUInt32BE(0) === 0x89504e47) return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    if (bytesRead < 4 || buffer.readUInt16BE(0) !== 0xffd8) return null;
    let offset = 2;
    while (offset + 9 < bytesRead && buffer[offset] === 0xff) {
      const marker = buffer[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
      }
      offset += 2 + buffer.readUInt16BE(offset + 2);
    }
    return null;
  } finally {
    await handle.close();
  }
}

async function collectFiles(root) {
  const files = new Map();
  const metas = [];
  const pending = [''];
  while (pending.length) {
    const folder = pending.pop();
    for (const entry of await fs.promises.readdir(path.join(root, folder), { withFileTypes: true })) {
      const name = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) pending.push(name);
      else if (entry.isFile() && name.endsWith('.meta')) metas.push(name);
      else if (entry.isFile()) {
        const extension = path.posix.extname(name).toLowerCase();
        const { size } = await fs.promises.stat(path.join(root, name));
        files.set(name, { name, extension, size, type: TYPE_BY_EXTENSION.get(extension) || 'other', references: new Set(), text: '' });
      }
      if (files.size > MAX_FILES) throw new Error(`The project has more than ${MAX_FILES} asset files.`);
    }
  }
  return { files, metas };
}

function neighbourNames(text) {
  return new Set(text.split(/["'<>=\r\n]+/).map((part) => part.trim()).filter((part) => part.length < 200 && /\.\w{2,6}$/.test(part)));
}

// Settings, and the assets that an extension adds to the project, can use files under assets.
async function readOutsideUuids(projectPath) {
  const uuids = new Set();
  const visit = async (folder, depth, isWanted) => {
    const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(folder, entry.name);
      if (entry.isDirectory() && depth < 6 && entry.name !== 'node_modules') await visit(fullPath, depth + 1, isWanted);
      else if (entry.isFile() && isWanted(path.extname(entry.name).toLowerCase())) findUuids(await fs.promises.readFile(fullPath, 'utf8')).forEach((uuid) => uuids.add(uuid));
    }
  };
  await visit(path.join(projectPath, 'settings'), 0, (extension) => extension === '.json');
  for (const parent of ['extensions', 'packages']) {
    for (const entry of await fs.promises.readdir(path.join(projectPath, parent), { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) await visit(path.join(projectPath, parent, entry.name, 'assets'), 0, (extension) => UUID_TEXT.has(extension));
    }
  }
  return uuids;
}

async function buildGraph(projectPath, root) {
  const { files, metas } = await collectFiles(root);
  const ownerOf = new Map();
  const bundles = [];

  for (const metaName of metas) {
    const name = metaName.slice(0, -'.meta'.length);
    const meta = readMeta(await fs.promises.readFile(path.join(root, metaName), 'utf8'));
    const file = files.get(name);
    if (file) {
      meta.own.forEach((uuid) => ownerOf.set(uuid, file));
      file.uuidReferences = meta.references;
    } else if (meta.isBundle) {
      bundles.push(name);
    }
  }
  if (!bundles.includes('resources') && [...files.keys()].some((name) => name.startsWith('resources/'))) bundles.push('resources');

  for (const file of files.values()) {
    const { extension } = file;
    const uuids = file.uuidReferences || new Set();
    delete file.uuidReferences;
    const limit = extension === '.json' ? MAX_JSON_BYTES : MAX_TEXT_BYTES;
    const readable = UUID_TEXT.has(extension) || NAME_TEXT.has(extension) || file.type === 'script';
    if (readable && file.size <= limit) {
      const text = await fs.promises.readFile(path.join(root, file.name), 'utf8');
      findUuids(text).forEach((uuid) => uuids.add(uuid));
      if (NAME_TEXT.has(extension)) {
        for (const part of neighbourNames(text)) {
          const neighbour = files.get(path.posix.join(path.posix.dirname(file.name), part));
          if (neighbour) file.references.add(neighbour);
        }
      }
      // Spine data lists its own part names, which are not uses of an asset.
      if (file.type === 'script' || extension === '.json' && !text.includes('"skeleton"')) file.text = text;
    }
    // Spine reads the atlas that has the same base name.
    if (SPINE_DATA.has(extension)) {
      const base = file.name.slice(0, -extension.length);
      for (const suffix of ['.atlas', '.atlas.txt', '.txt']) {
        if (files.has(base + suffix)) file.references.add(files.get(base + suffix));
      }
    }
    file.uuids = uuids;
  }
  for (const file of files.values()) {
    for (const uuid of file.uuids) {
      const target = ownerOf.get(uuid);
      if (target && target !== file) file.references.add(target);
    }
    delete file.uuids;
  }

  const outside = [...await readOutsideUuids(projectPath)].map((uuid) => ownerOf.get(uuid)).filter(Boolean);
  return { files: [...files.values()], bundles, outside };
}

function reach(roots, seen = new Set()) {
  const pending = roots.filter((file) => !seen.has(file));
  pending.forEach((file) => seen.add(file));
  while (pending.length) {
    for (const next of pending.pop().references) {
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(next);
    }
  }
  return seen;
}

// Code often builds a name, such as 'level_' + index, so the name without its number counts too.
function isNamedInCode(file, bundle, code) {
  const relative = file.name.slice(bundle.length + 1);
  const withoutExtension = relative.slice(0, relative.length - file.extension.length);
  const base = path.posix.basename(withoutExtension);
  const stem = base.replace(/[\d_-]+$/, '');
  if (code.includes(base) || stem.length >= 3 && code.includes(stem)) return true;
  // loadDir('ui/icons') loads a whole folder.
  let folder = path.posix.dirname(relative);
  while (folder !== '.') {
    if (['"', "'", '`'].some((quote) => code.includes(`${quote}${folder}${quote}`) || code.includes(`${quote}${folder}/`))) return true;
    folder = path.posix.dirname(folder);
  }
  return false;
}

function findScenes(scenes, wanted) {
  if (!Array.isArray(wanted) || !wanted.length) throw new Error('scenes must be a non-empty array.');
  return wanted.map((value) => {
    const name = String(value).replace(/\\/g, '/').replace(/^db:\/\//, '').replace(/^assets\//, '');
    const matches = scenes.filter((file) => file.name === name || path.posix.basename(file.name, file.extension) === name);
    if (matches.length !== 1) throw new Error(`${matches.length ? 'Several scenes match' : 'Scene not found'}: ${value}. Scenes: ${scenes.map((file) => file.name).join(', ')}`);
    return matches[0];
  });
}

function totals(files) {
  const byType = {};
  for (const file of files) {
    const entry = byType[file.type] || (byType[file.type] = { files: 0, bytes: 0 });
    entry.files += 1;
    entry.bytes += file.size;
  }
  return {
    files: files.length,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    byType: Object.fromEntries(Object.entries(byType).sort((a, b) => b[1].bytes - a[1].bytes)),
  };
}

function formatMiB(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

async function reportAssetSizes(projectPath, args = {}) {
  const limit = args.limit === undefined ? 15 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be an integer from 1 to 200.');
  const root = resolveProjectFilePath(projectPath, 'assets');
  if (!fs.existsSync(root)) throw new Error('The project has no assets folder.');
  const scope = String(args.path || '').replace(/\\/g, '/').replace(/^db:\/\//, '').replace(/^assets(\/|$)/, '').replace(/\/+$/, '');
  if (scope && !fs.existsSync(resolveProjectFilePath(projectPath, `assets/${scope}`))) throw new Error(`Folder not found: assets/${scope}`);

  const { files, bundles, outside } = await buildGraph(projectPath, root);
  const bundleOf = (file) => bundles.filter((name) => file.name.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0];

  const scenes = files.filter((file) => file.type === 'scene');
  const chosen = args.scenes === undefined ? scenes : findScenes(scenes, args.scenes);

  // Creator builds the scenes, what they need, and every file of a bundle.
  const others = files.filter((file) => file.type === 'script').concat(outside.filter((file) => file.type !== 'scene'));
  const direct = reach(chosen.concat(others));
  const bundled = files.filter(bundleOf);
  const inBuild = reach(bundled, new Set(direct));

  const code = files.map((file) => file.text).filter(Boolean).join('\n');
  const named = bundled.filter((file) => !direct.has(file) && isNamedInCode(file, bundleOf(file), code));
  const wanted = reach(named, new Set(direct));

  const inScope = (file) => !scope || file.name === scope || file.name.startsWith(`${scope}/`);
  const judged = (file) => inScope(file) && !NOT_JUDGED.has(file.extension);
  const bySize = (a, b) => b.size - a.size;
  const built = files.filter((file) => inScope(file) && inBuild.has(file)).sort(bySize);
  const bundleSuspects = files.filter((file) => judged(file) && inBuild.has(file) && !wanted.has(file)).sort(bySize);
  // A file that only a scene outside this build needs is not unused.
  const usedAnywhere = reach(scenes, new Set(inBuild));
  const unused = files.filter((file) => judged(file) && !usedAnywhere.has(file)).sort(bySize);
  const otherScenes = files.filter((file) => judged(file) && usedAnywhere.has(file) && !inBuild.has(file)).sort(bySize);

  const describe = async (file) => {
    const size = await readImageSize(path.join(root, file.name), file.extension).catch(() => null);
    return {
      path: `assets/${file.name}`,
      bytes: file.size,
      ...(size ? { width: size.width, height: size.height, memoryBytes: size.width * size.height * 4 } : {}),
    };
  };
  const list = async (items) => await Promise.all(items.slice(0, limit).map(describe));
  const ofType = (type) => built.filter((file) => file.type === type);

  const builtTotal = totals(built);
  const suspectTotal = totals(bundleSuspects);
  const unusedTotal = totals(unused);
  return {
    inBuild: {
      ...builtTotal,
      largestImages: await list(ofType('image')),
      largestAudio: await list(ofType('audio')),
      largestOther: await list(built.filter((file) => !['image', 'audio', 'script'].includes(file.type))),
    },
    scenes: chosen.map((file) => `assets/${file.name}`),
    ...(otherScenes.length ? { onlyInOtherScenes: { files: otherScenes.length, bytes: totals(otherScenes).bytes, largest: await list(otherScenes) } } : {}),
    bundledWithoutReference: { files: suspectTotal.files, bytes: suspectTotal.bytes, largest: await list(bundleSuspects) },
    unused: { files: unusedTotal.files, bytes: unusedTotal.bytes, byType: unusedTotal.byType, largest: await list(unused) },
    bundles,
    notes: [
      'Sizes are source files. The build changes them: atlases, compression and base64.',
      'inBuild assumes that the listed scenes are built. Pass scenes when the build leaves some out.',
      'unused: no scene, script, setting or bundle leads to these files, so Creator does not build them. Deleting them tidies the project but does not shrink the build.',
      'bundledWithoutReference: in resources or a bundle, so they are built, but no scene needs them and no script names them. Removing them shrinks the build.',
      'A name put together at run time can be missed. Search the scripts and keep a backup before deleting.',
    ],
    summary: `About ${formatMiB(builtTotal.bytes)} of source assets go into a build (${builtTotal.files} files). ${bundleSuspects.length} bundled files (${formatMiB(suspectTotal.bytes)}) have no visible use.${otherScenes.length ? ` ${otherScenes.length} files (${formatMiB(totals(otherScenes).bytes)}) are only needed by scenes outside this build.` : ''} ${unused.length} files (${formatMiB(unusedTotal.bytes)}) are used by no scene.`,
  };
}

function createAssetReportTools({ createSchema, getRuntimeContext }) {
  return [
    {
      name: 'get_asset_size_report',
      profile: 'core',
      category: 'assets',
      description: '[specialist] Report which project assets weigh the most and which are not used. Follows references from scenes, scripts, settings and bundles, then lists the largest images (with pixel size and memory), audio and other files that get built, bundled files without a visible use, and unused files. Read-only; deletes nothing.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: createSchema(
        {
          path: { type: 'string', description: 'Optional folder under assets to report on. References are still followed through the whole project.' },
          scenes: { type: 'array', items: { type: 'string' }, description: 'Scenes that the build includes, by name or path. Default: every scene in the project.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Files per list. Default 15. Totals always cover everything.' },
        },
        []
      ),
      handler: async (args) => await reportAssetSizes(getRuntimeContext().projectPath, args),
    },
  ];
}

module.exports = { createAssetReportTools, reportAssetSizes };
