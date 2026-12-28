'use strict';

const fs = require('fs');
const path = require('path');
const { resolveProjectFilePath } = require('../path-safety');
const { listZipEntries, readZipEntry } = require('../zip-reader');

const MIB = 1024 * 1024;
const MAX_PACKAGES = 40;
const MAX_FOLDER_DEPTH = 4;
const MAX_FOLDER_FILES = 5000;
const MAX_PACKAGE_BYTES = 100 * MIB;
const TEXT_FILE = /\.(html?|js|mjs|json|css)$/i;

const MRAID_OPEN = /\bmraid\s*(?:\?\.|\.)\s*open\s*\(/;
const FACEBOOK_CTA = /\bFbPlayableAd\s*(?:\?\.|\.)\s*onCTAClick\s*\(/;
const TIKTOK_OPEN = /\bopenAppStore\s*(?:\?\.)?\(/;
const TIKTOK_SDK = /ibytedtos\.com\/.*playable-sdk\.js/i;
const TIKTOK_HOSTS = ['ibytedtos.com'];

// Collected in December 2026. 'official' rows follow the network's own page. 'reported' rows
// follow doc.playturbo.com and third-party comparisons, so confirm them with the network.
const NETWORKS = Object.freeze({
  applovin: { label: 'AppLovin', codes: ['al', 'applovin'], source: 'reported', formats: ['html'], maxMiB: 5, store: MRAID_OPEN, call: 'mraid.open(url)', mraid: true },
  unity: { label: 'Unity Ads', codes: ['un', 'unity', 'unityads'], source: 'official', formats: ['html'], maxMiB: 5, store: MRAID_OPEN, call: 'mraid.open(url)', mraid: true, viewable: true },
  google: {
    label: 'Google Ads', codes: ['gg', 'google', 'googleads', 'adwords'], source: 'official', formats: ['zip'], maxMiB: 5, maxFiles: 512,
    store: /\bExitApi\s*(?:\?\.|\.)\s*exit\s*\(/, call: 'ExitApi.exit()', sdk: /googlesyndication\.com\/.*exitapi\.js/i, sdkName: 'exitapi.js',
    hosts: ['tpc.googlesyndication.com', 'fonts.googleapis.com', 'fonts.gstatic.com', 'ajax.googleapis.com', 's0.2mdn.net'], orientationMeta: true,
  },
  meta: { label: 'Meta', codes: ['fb', 'facebook', 'meta'], source: 'official', formats: ['html', 'zip'], maxMiB: 5, maxHtmlMiB: 2, maxFiles: 100, store: FACEBOOK_CTA, call: 'FbPlayableAd.onCTAClick()' },
  tiktok: { label: 'TikTok', codes: ['tt', 'tiktok'], source: 'official', formats: ['zip'], maxMiB: 5, store: TIKTOK_OPEN, call: 'window.openAppStore()', sdk: TIKTOK_SDK, sdkName: 'playable-sdk.js', hosts: TIKTOK_HOSTS, configJson: true },
  pangle: { label: 'Pangle', codes: ['pg', 'pangle'], source: 'reported', formats: ['zip'], maxMiB: 5, store: TIKTOK_OPEN, call: 'window.openAppStore()', sdk: TIKTOK_SDK, sdkName: 'playable-sdk.js', hosts: TIKTOK_HOSTS, configJson: true },
  mintegral: {
    label: 'Mintegral', codes: ['mg', 'mintegral', 'mtg'], source: 'reported', formats: ['html', 'zip'], maxMiB: 5,
    store: /\bwindow\s*(?:\?\.|\.)\s*install\s*(?:\?\.)?\(/, call: 'window.install()', lifecycle: [['gameReady', /\bgameReady\b/], ['gameEnd', /\bgameEnd\b/]],
  },
  moloco: { label: 'Moloco', codes: ['mo', 'moloco'], source: 'official', formats: ['html'], maxMiB: 5, store: FACEBOOK_CTA, call: 'FbPlayableAd.onCTAClick()' },
  liftoff: { label: 'Liftoff', codes: ['lo', 'liftoff'], source: 'reported', formats: ['html', 'zip'], maxMiB: 5, store: MRAID_OPEN, call: 'mraid.open(url)', mraid: true },
  vungle: {
    label: 'Vungle', codes: ['vg', 'vungle'], source: 'official', formats: ['html', 'zip'], maxMiB: 5, entry: 'ad.html',
    store: /\.\s*postMessage\s*\(\s*['"`]download['"`]/, call: "parent.postMessage('download', '*')",
    lifecycle: [["postMessage('complete')", /\.\s*postMessage\s*\(\s*['"`]complete['"`]/]],
  },
  ironsource: { label: 'ironSource', codes: ['ir', 'ir25', 'is', 'ironsource'], source: 'reported', formats: ['html'], maxMiB: 5, store: /\bmraid\s*(?:\?\.|\.)\s*open\s*\(|\bdapi\s*(?:\?\.|\.)\s*openStoreUrl\s*\(/, call: 'mraid.open(url)', mraid: true },
});

const STORE_LINKS = [
  { store: 'appStore', pattern: /^https?:\/\/(?:apps|itunes)\.apple\.com\//i },
  { store: 'googlePlay', pattern: /^(?:https?:\/\/play\.google\.com\/store\/|market:\/\/)/i },
];
// Addresses in code that are names or documentation, not requests.
const HARMLESS_HOSTS = /(^|\.)(w3\.org|cocos\.com|cocos2d-x\.org|khronos\.org|mozilla\.org|github\.com|example\.com|localhost)$|^127\.0\.0\.1$/i;
const LOADING_TAG = /<(script|img|audio|video|source|iframe|embed|object|link)\b([^>]*)>/gi;

function detectNetwork(relativePath) {
  const parts = relativePath.replace(/\.(html?|zip)$/i, '').split('/').reverse();
  // The file name first, from its last word, then the folders around it.
  for (const part of parts) {
    for (const word of [part, ...part.split(/[^A-Za-z0-9]+/).reverse()]) {
      const code = word.toLowerCase();
      const match = Object.keys(NETWORKS).find((id) => NETWORKS[id].codes.includes(code));
      if (match) return match;
    }
  }
  return '';
}

function attribute(text, name) {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(text);
  return match ? match[1] || match[2] || match[3] || '' : '';
}

// Separate markup, running scripts and embedded data. Packers leave comments such as
// <!-- mraid.open(url) --> and megabytes of encoded text, and neither may count as code.
function splitHtml(html) {
  const lower = html.toLowerCase();
  const markup = [];
  const code = [];
  const data = [];
  let packedBytes = 0;
  let position = 0;
  while (position < html.length) {
    const comment = lower.indexOf('<!--', position);
    const script = lower.indexOf('<script', position);
    const next = [comment, script].filter((index) => index >= 0).sort((a, b) => a - b)[0];
    if (next === undefined) {
      markup.push(html.slice(position));
      break;
    }
    markup.push(html.slice(position, next));
    if (next === comment) {
      const end = lower.indexOf('-->', next + 4);
      position = end < 0 ? html.length : end + 3;
      continue;
    }
    const tagEnd = html.indexOf('>', next);
    if (tagEnd < 0) break;
    const tag = html.slice(next, tagEnd + 1);
    const close = lower.indexOf('</script', tagEnd);
    const body = html.slice(tagEnd + 1, close < 0 ? html.length : close);
    markup.push(tag);
    const type = attribute(tag.slice(7, -1), 'type').toLowerCase();
    if (!type || type === 'module' || /(java|ecma)script/.test(type)) code.push(body);
    else if (/json|importmap/.test(type)) data.push(body);
    else packedBytes += body.length;
    position = close < 0 ? html.length : close;
  }
  return { markup: markup.join('\n'), code: code.join('\n'), data: data.join('\n'), packedBytes };
}

// Remove long runs of base64. A regular expression overflows the stack on megabytes of it.
function takeEncodedText(text) {
  const kept = [];
  let bytes = 0;
  let keptFrom = 0;
  let runFrom = 0;
  for (let index = 0; index <= text.length; index += 1) {
    const code = index < text.length ? text.charCodeAt(index) : 0;
    const encoded = code >= 97 && code <= 122 || code >= 65 && code <= 90 || code >= 47 && code <= 57 || code === 43 || code === 61;
    if (encoded) continue;
    if (index - runFrom >= 4096) {
      kept.push(text.slice(keptFrom, runFrom));
      bytes += index - runFrom;
      keptFrom = index;
    }
    runFrom = index + 1;
  }
  kept.push(text.slice(keptFrom));
  return { rest: kept.join(''), bytes };
}

function hostOf(url) {
  const match = /^(?:https?:)?\/\/([^/?#:]+)/i.exec(url);
  return match ? match[1].toLowerCase() : '';
}

function isAllowedHost(host, rule) {
  return Boolean(rule && rule.hosts && rule.hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`)));
}

function isExternal(url) {
  return /^(?:https?:)?\/\//i.test(url);
}

async function walk(root, relative = '', depth = 0, found = []) {
  const entries = await fs.promises.readdir(path.join(root, relative), { withFileTypes: true });
  for (const entry of entries) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory() && depth < MAX_FOLDER_DEPTH) await walk(root, child, depth + 1, found);
    else if (entry.isFile()) found.push(child);
    if (found.length > MAX_FOLDER_FILES) throw new Error(`The folder has more than ${MAX_FOLDER_FILES} files. Choose a smaller one.`);
  }
  return found;
}

async function loadPackage(fullPath) {
  const stat = await fs.promises.stat(fullPath);
  const files = [];
  if (stat.isDirectory()) {
    for (const name of await walk(fullPath)) {
      const filePath = path.join(fullPath, name);
      files.push({ name, size: (await fs.promises.stat(filePath)).size, read: () => fs.promises.readFile(filePath) });
    }
    return { format: 'folder', size: files.reduce((sum, file) => sum + file.size, 0), files };
  }
  if (stat.size > MAX_PACKAGE_BYTES) throw new Error('The file is over 100 MiB. It is not a playable ad package.');
  const buffer = await fs.promises.readFile(fullPath);
  if (/\.zip$/i.test(fullPath)) {
    for (const entry of listZipEntries(buffer)) files.push({ name: entry.name, size: entry.size, read: () => readZipEntry(buffer, entry) });
    return { format: 'zip', size: stat.size, files };
  }
  files.push({ name: path.basename(fullPath), size: stat.size, read: async () => buffer });
  return { format: 'html', size: stat.size, files };
}

function formatMiB(bytes) {
  return `${(bytes / MIB).toFixed(2)} MiB`;
}

function findEntry(pack, rule) {
  if (pack.format === 'html') return pack.files[0];
  const atRoot = (name) => pack.files.find((file) => file.name.toLowerCase() === name);
  return rule && rule.entry && atRoot(rule.entry) || atRoot('index.html') || null;
}

function checkContainer(pack, rule, add) {
  if (!rule) return;
  const about = rule.source === 'official' ? '' : ' (reported limit; confirm it with the network)';
  if (pack.format === 'folder') {
    add('info', 'folder', `This folder is not a finished package. ${rule.label} takes ${rule.formats.join(' or ')}; the size here is before packaging.`);
  } else if (!rule.formats.includes(pack.format)) {
    add('error', 'format', `${rule.label} takes ${rule.formats.join(' or ')}, not ${pack.format}.`);
  }
  const maxMiB = pack.format === 'html' && rule.maxHtmlMiB || rule.maxMiB;
  if (pack.size > maxMiB * MIB) add('error', 'size', `${formatMiB(pack.size)} is over the ${maxMiB} MB limit of ${rule.label}${about}.`);
  else if (pack.size > maxMiB * 1000 * 1000) add('warning', 'size', `${pack.size} bytes is over ${maxMiB} MB if the network counts 1 MB as 1,000,000 bytes.`);
  if (rule.maxFiles && pack.format !== 'html' && pack.files.length > rule.maxFiles) {
    add('error', 'file-count', `${pack.files.length} files is over the limit of ${rule.maxFiles}.`);
  }
}

async function checkConfigJson(pack, add) {
  const file = pack.files.find((item) => item.name === 'config.json');
  if (!file) {
    add('error', 'config-json', 'config.json is missing at the top level of the package.');
    return;
  }
  let config = null;
  try {
    config = JSON.parse((await file.read()).toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    add('error', 'config-json', 'config.json is not valid JSON.');
    return;
  }
  if (!config || ![0, 1, 2].includes(config.playable_orientation)) {
    add('error', 'config-json', 'config.json needs playable_orientation: 0 (both), 1 (portrait) or 2 (landscape).');
  }
}

function checkReferences(markup, pack, entry, rule, add) {
  const names = new Set(pack.files.map((file) => file.name));
  const external = [];
  const missing = [];
  const see = (url) => {
    const value = url.trim();
    if (!value || /^(data|blob|about|javascript|#)/i.test(value)) return;
    if (isExternal(value)) {
      if (!isAllowedHost(hostOf(value), rule)) external.push(value.slice(0, 160));
      return;
    }
    if (/(^|\/)mraid\.js$/i.test(value)) {
      if (rule && rule.configJson) add('error', 'mraid-tag', `${rule.label} does not accept mraid.js.`);
      else if (rule && !rule.mraid) add('warning', 'mraid-tag', `The page loads mraid.js, which ${rule.label} does not provide.`);
      return;
    }
    let local = value.split(/[?#]/)[0].replace(/^\.\//, '');
    try {
      local = decodeURIComponent(local);
    } catch (error) {
      // Keep the literal text.
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(entry.name), local));
    if (!names.has(resolved)) missing.push(local);
  };

  let match;
  LOADING_TAG.lastIndex = 0;
  while ((match = LOADING_TAG.exec(markup))) {
    const [, tag, attributes] = match;
    if (tag.toLowerCase() === 'link') {
      if (/stylesheet|icon|preload|manifest/i.test(attribute(attributes, 'rel'))) see(attribute(attributes, 'href'));
    } else {
      see(attribute(attributes, tag.toLowerCase() === 'object' ? 'data' : 'src'));
    }
  }
  if (external.length) add('error', 'external-file', `The page loads files from outside the package: ${[...new Set(external)].slice(0, 5).join(', ')}`);
  if (missing.length) add('error', 'missing-file', `The page loads files that are not in the package: ${[...new Set(missing)].slice(0, 5).join(', ')}`);
}

function checkUrls(text, rule, add) {
  const storeLinks = { appStore: [], googlePlay: [] };
  const others = new Map();
  for (const url of new Set(text.match(/(?:https?|market):\/\/[^\s"'`<>\\)]+/gi) || [])) {
    const store = STORE_LINKS.find((item) => item.pattern.test(url));
    if (store) {
      storeLinks[store.store].push(url.slice(0, 200));
      continue;
    }
    const host = hostOf(url);
    if (!host.includes('.') || HARMLESS_HOSTS.test(host) || isAllowedHost(host, rule)) continue;
    if (!others.has(host)) others.set(host, url.slice(0, 160));
  }
  if (others.size) {
    add('warning', 'external-url', `The code contains other web addresses. Confirm that none is requested: ${[...others.values()].slice(0, 8).join(', ')}`);
  }
  const hasApple = storeLinks.appStore.length > 0;
  const hasGoogle = storeLinks.googlePlay.length > 0;
  if (rule && rule.mraid && hasApple !== hasGoogle) {
    add('warning', 'store-link', `Only ${hasApple ? 'an App Store' : 'a Google Play'} link was found, so ${hasApple ? 'Android' : 'iOS'} players would get the wrong store or none. Ignore this if the game is only on that store.`);
  }
  if (storeLinks.appStore.some((url) => /itunes\.apple\.com/i.test(url))) {
    add('warning', 'store-link', 'Use apps.apple.com instead of itunes.apple.com.');
  }
  return storeLinks;
}

async function checkPackage(fullPath, network) {
  const issues = [];
  const add = (level, code, message) => issues.push({ level, code, message });
  const rule = NETWORKS[network] || null;
  const pack = await loadPackage(fullPath);
  const report = { network: network || null, format: pack.format, bytes: pack.size, size: formatMiB(pack.size) };
  if (rule) report.rules = rule.source;
  else add('info', 'network', 'The network is unknown, so only general checks ran. Pass network to check its rules.');
  if (pack.format !== 'html') {
    report.fileCount = pack.files.length;
    report.largestFiles = pack.files.slice().sort((a, b) => b.size - a.size).slice(0, 5).map(({ name, size }) => ({ name, bytes: size }));
  }

  checkContainer(pack, rule, add);
  if (rule && rule.configJson && pack.format !== 'html') await checkConfigJson(pack, add);

  const entry = findEntry(pack, rule);
  if (!entry) {
    add('error', 'entry', `${rule && rule.entry || 'index.html'} is missing at the top level of the package.`);
    return { ...report, issues };
  }
  if (rule && rule.entry && pack.format !== 'html' && entry.name.toLowerCase() !== rule.entry) {
    add('warning', 'entry', `${rule.label} asks for ${rule.entry} as the main file, but this package has ${entry.name}.`);
  }

  const html = splitHtml((await entry.read()).toString('utf8'));
  let code = html.code;
  let data = html.data;
  for (const file of pack.files) {
    if (file === entry || !TEXT_FILE.test(file.name)) continue;
    const text = (await file.read()).toString('utf8');
    if (/\.m?js$/i.test(file.name)) code += `\n${text}`;
    else if (/\.html?$/i.test(file.name)) code += `\n${splitHtml(text).code}`;
    else data += `\n${text}`;
  }
  const encoded = takeEncodedText(code);
  code = encoded.rest;
  const markup = html.markup;
  const packedBytes = html.packedBytes + encoded.bytes;
  // An event attribute such as onclick="ExitApi.exit()" is code too.
  const searchable = `${code}\n${markup}`;
  const isPacked = packedBytes > 100 * 1024;

  checkReferences(markup, pack, entry, rule, add);
  report.storeLinks = checkUrls(`${searchable}\n${data}`, rule, add);

  if (rule) {
    const hidden = isPacked ? ' Part of the code is packed and could not be read, so test it in the network tool.' : '';
    if (!rule.store.test(searchable)) add(isPacked ? 'warning' : 'error', 'store-call', `The store call ${rule.call} was not found.${hidden}`);
    if (rule.sdk && !rule.sdk.test(markup)) add(rule.configJson ? 'error' : 'warning', 'sdk', `The page does not load ${rule.sdkName}.`);
    if (rule.viewable && !/viewableChange|isViewable/.test(searchable)) {
      add('warning', 'viewable', `No check of viewableChange or isViewable was found. ${rule.label} requires the ad to wait until it is visible.${hidden}`);
    }
    if (rule.orientationMeta && !/<meta[^>]+name\s*=\s*["']?ad\.(orientation|size)/i.test(markup)) {
      add('warning', 'orientation', 'The ad.orientation meta tag is missing.');
    }
    const absent = (rule.lifecycle || []).filter(([, pattern]) => !pattern.test(searchable)).map(([name]) => name);
    if (absent.length) add('warning', 'lifecycle', `Not found: ${absent.join(', ')}.${hidden}`);
  }
  if (isPacked) report.packedBytes = packedBytes;
  return { ...report, issues };
}

async function findPackages(fullPath) {
  const stat = await fs.promises.stat(fullPath);
  if (stat.isFile()) {
    if (!/\.(html?|zip)$/i.test(fullPath)) throw new Error('Pass an .html file, a .zip file or a folder.');
    return [''];
  }
  // A folder with its own index.html is one unpacked build, not a collection.
  if (['index.html', 'ad.html'].some((name) => fs.existsSync(path.join(fullPath, name)))) return [''];
  const files = await walk(fullPath);
  const unpacked = files.filter((name) => /\/(index|ad)\.html$/i.test(name)).map((name) => path.posix.dirname(name));
  const roots = unpacked.filter((name) => !unpacked.some((other) => name.startsWith(`${other}/`)));
  return files
    .filter((name) => /\.(html?|zip)$/i.test(name) && !roots.some((root) => name.startsWith(`${root}/`)))
    .concat(roots)
    .sort();
}

async function checkPlayableBuild(projectPath, args = {}) {
  const network = args.network === undefined ? '' : String(args.network).toLowerCase();
  if (network && !NETWORKS[network]) throw new Error(`Unknown network '${args.network}'. Supported: ${Object.keys(NETWORKS).join(', ')}.`);
  const fullPath = resolveProjectFilePath(projectPath, args.path || 'build');
  if (!fs.existsSync(fullPath)) throw new Error(`Build output was not found: ${args.path || 'build'}`);

  const found = await findPackages(fullPath);
  if (!found.length) throw new Error('No .html or .zip package was found there.');
  const base = path.relative(projectPath, fullPath).replace(/\\/g, '/');
  if (found.length > MAX_PACKAGES) {
    const folders = [...new Set(found.map((name) => name.split('/')[0]))];
    throw new Error(`${found.length} packages were found, over the limit of ${MAX_PACKAGES}. Pass one folder as path: ${folders.slice(0, 30).map((name) => `${base}/${name}`).join(', ')}`);
  }

  const packages = [];
  for (const name of found) {
    const relative = [base, name].filter(Boolean).join('/');
    let report;
    try {
      report = await checkPackage(name ? path.join(fullPath, name) : fullPath, network || detectNetwork(relative));
    } catch (error) {
      report = { network: network || detectNetwork(relative) || null, issues: [{ level: 'error', code: 'unreadable', message: error.message }] };
    }
    const has = (level) => report.issues.some((issue) => issue.level === level);
    packages.push({ path: relative, status: has('error') ? 'fail' : has('warning') ? 'warn' : 'pass', ...report });
  }

  const count = (status) => packages.filter((item) => item.status === status).length;
  return {
    ok: count('fail') === 0,
    packages,
    notChecked: 'Static check only. Sound before the first tap, a store opening without a tap, both orientations and the end card need a run of the file. The network validator decides.',
    summary: `Checked ${packages.length} packages: ${count('fail')} fail, ${count('warn')} with warnings, ${count('pass')} pass.`,
  };
}

function createPlayableCheckTools({ createSchema, getRuntimeContext }) {
  return [
    {
      name: 'check_playable_build',
      profile: 'core',
      category: 'build',
      description: '[specialist] Check finished playable ad packages (.html, .zip or a folder of them) against ad network rules: size and file count, files loaded from outside, missing files, the store call, SDK tag, config.json and store links. Static and read-only; runs no code and sends nothing.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: createSchema(
        {
          path: { type: 'string', description: 'Package or folder inside the project. Default build.' },
          network: { type: 'string', enum: Object.keys(NETWORKS), description: 'Rules to apply. By default taken from the file or folder name, such as game_AL.html or facebook/.' },
        },
        []
      ),
      handler: async (args) => await checkPlayableBuild(getRuntimeContext().projectPath, args),
    },
  ];
}

module.exports = { checkPlayableBuild, createPlayableCheckTools, detectNetwork, splitHtml };
