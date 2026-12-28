'use strict';

const fs = require('fs');
const path = require('path');
const { SCENE_METHOD_ERROR } = require('./scene-2x');

// Tầng chuyển đổi API thống nhất giữa Cocos Creator 3.8+ và Cocos Creator 2.4.x.

function isCocos3x(editor = global.Editor) {
  return Boolean(editor && editor.Message && typeof editor.Message.request === 'function');
}

function isCocos2x(editor = global.Editor) {
  if (!editor || isCocos3x(editor)) {
    return false;
  }
  const has2xIpc = Boolean(editor.Ipc && typeof editor.Ipc.sendToMain === 'function');
  const has2xAssetDb = Boolean(editor.assetdb || (editor.remote && editor.remote.assetdb));
  const has2xScene = Boolean(editor.Scene && typeof editor.Scene.callSceneScript === 'function');
  const has2xPanel = Boolean(editor.Panel && typeof editor.Panel.extend === 'function' && typeof editor.Panel.define !== 'function');
  const has2xVersion = Boolean(editor.versions && /^2\./.test(String(editor.versions.CocosCreator || '')));
  return has2xIpc || has2xAssetDb || has2xScene || has2xPanel || has2xVersion;
}

function hasEditorBridge(editor = global.Editor) {
  return isCocos3x(editor) || isCocos2x(editor);
}

function getAssetDb2x(editor = global.Editor) {
  if (!editor) {
    return null;
  }
  return editor.assetdb || (editor.remote && editor.remote.assetdb) || null;
}

function detectProjectPath(editor = global.Editor) {
  if (editor) {
    if (editor.Project && typeof editor.Project.path === 'string' && editor.Project.path) {
      return editor.Project.path;
    }
    if (editor.projectInfo && typeof editor.projectInfo.path === 'string' && editor.projectInfo.path) {
      return editor.projectInfo.path;
    }
    if (typeof editor.projectPath === 'string' && editor.projectPath) {
      return editor.projectPath;
    }
    if (editor.remote && editor.remote.Project && typeof editor.remote.Project.path === 'string' && editor.remote.Project.path) {
      return editor.remote.Project.path;
    }
  }
  return process.cwd();
}

function detectCocosVersion(editor = global.Editor, projectPath = '') {
  if (editor) {
    if (editor.App) {
      if (typeof editor.App.version === 'string' && editor.App.version) {
        return editor.App.version;
      }
      if (typeof editor.App.ver === 'string' && editor.App.ver) {
        return editor.App.ver;
      }
    }
    if (editor.versions && typeof editor.versions.CocosCreator === 'string' && editor.versions.CocosCreator) {
      return editor.versions.CocosCreator;
    }
    if (editor.remote && editor.remote.App && typeof editor.remote.App.version === 'string' && editor.remote.App.version) {
      return editor.remote.App.version;
    }
  }

  // Fallback đọc version từ project.json của dự án Cocos 2.x.
  const root = projectPath || detectProjectPath(editor);
  if (root) {
    const projectJsonPath = path.join(root, 'project.json');
    try {
      if (fs.existsSync(projectJsonPath)) {
        const parsed = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
        if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    } catch (_error) {
      // Bỏ qua nếu project.json không đọc được.
    }
  }

  return 'unknown';
}

function getDefaultSceneExtension(editor = global.Editor) {
  return isCocos2x(editor) ? '.fire' : '.scene';
}

// Asset types that Creator 3.x callers use, in the names of the 2.x asset database.
const ASSET_TYPES_2X = Object.freeze({
  SceneAsset: 'scene',
  Scene: 'scene',
  Prefab: 'prefab',
  Texture2D: 'texture',
  ImageAsset: 'texture',
  SpriteFrame: 'sprite-frame',
  SpriteAtlas: 'sprite-atlas',
  AnimationClip: 'animation-clip',
  AudioClip: 'audio-clip',
  VideoClip: 'video-clip',
  Material: 'material',
  EffectAsset: 'effect',
  ParticleAsset: 'particle',
  BitmapFont: 'bitmap-font',
  TTFFont: 'ttf-font',
  LabelAtlas: 'label-atlas',
  TextAsset: 'text',
  JsonAsset: 'json',
  TiledMapAsset: 'tiled-map',
  SkeletonData: 'spine',
  Script: ['typescript', 'javascript'],
});

function toAssetType2x(value) {
  if (Array.isArray(value)) {
    return [].concat(...value.map((item) => toAssetType2x(item) || []));
  }
  const name = String(value || '').trim();
  if (!name) {
    return null;
  }
  const key = name.replace(/^(cc|sp|dragonBones)\./, '');
  return Object.prototype.hasOwnProperty.call(ASSET_TYPES_2X, key) ? ASSET_TYPES_2X[key] : name;
}

function readMetaFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(`${filePath}.meta`, 'utf8'));
  } catch (_error) {
    return null;
  }
}

function plainMeta2x(meta) {
  if (!meta || typeof meta !== 'object') {
    return meta;
  }
  // Loaded meta objects point back at the whole asset database.
  const { _assetdb, ...fields } = meta;
  return fields;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestIpc2x(send, name, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(
      () => finish(reject, new Error(`IPC request '${name}' timed out on Cocos Creator 2.x.`)),
      timeoutMs
    );
    try {
      send(name, ...args, (error, result) => {
        if (error) finish(reject, error instanceof Error ? error : new Error(String(error)));
        else finish(resolve, result);
      });
    } catch (error) {
      finish(reject, error);
    }
  });
}

function hasMainIpcListener(name) {
  try {
    const { ipcMain } = require('electron');
    return !ipcMain || typeof ipcMain.eventNames !== 'function' || ipcMain.eventNames().includes(name);
  } catch (_error) {
    return true;
  }
}

// true or false from the Scene panel, or null when it does not answer.
async function querySceneDirty2x(editor, timeoutMs = 2000) {
  if (!editor.Ipc || typeof editor.Ipc.sendToPanel !== 'function') {
    return null;
  }
  try {
    const state = await requestIpc2x(
      (name, ...args) => editor.Ipc.sendToPanel('scene', name, ...args), 'scene:query-dirty-state', [], timeoutMs
    );
    return state && typeof state.dirty === 'boolean' ? state.dirty : null;
  } catch (_error) {
    return null;
  }
}

function normalizeAssetInfo2x(raw, assetdb) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const uuid = raw.uuid || '';
  const url = raw.url || (uuid && assetdb && typeof assetdb.uuidToUrl === 'function' ? assetdb.uuidToUrl(uuid) : '') || '';
  const filePath = raw.path || raw.file
    || (uuid && assetdb && typeof assetdb.uuidToFspath === 'function' ? assetdb.uuidToFspath(uuid) : '')
    || (url && assetdb && typeof assetdb.urlToFspath === 'function' ? assetdb.urlToFspath(url) : '')
    || '';
  const type = raw.type || '';
  return {
    uuid,
    url,
    path: filePath,
    file: filePath,
    type,
    importer: raw.importer || type || 'asset',
    isSubAsset: Boolean(raw.isSubAsset),
    imported: raw.imported !== false,
    invalid: Boolean(raw.invalid),
  };
}

function queryAssetInfo2xSync(assetdb, target) {
  if (!assetdb || !target) {
    return null;
  }
  const rawTarget = String(target).trim();
  let info = null;
  if (rawTarget.startsWith('db://')) {
    if (typeof assetdb.assetInfo === 'function') {
      info = assetdb.assetInfo(rawTarget);
    }
    if (!info && typeof assetdb.urlToUuid === 'function') {
      const uuid = assetdb.urlToUuid(rawTarget);
      if (uuid && typeof assetdb.assetInfoByUuid === 'function') {
        info = assetdb.assetInfoByUuid(uuid);
      }
    }
  } else {
    if (typeof assetdb.assetInfoByUuid === 'function') {
      info = assetdb.assetInfoByUuid(rawTarget);
    }
    if (!info && typeof assetdb.assetInfo === 'function') {
      info = assetdb.assetInfo(rawTarget);
    }
  }
  return normalizeAssetInfo2x(info, assetdb);
}

function callAsync2x(fn, ...args) {
  return new Promise((resolve, reject) => {
    try {
      fn(...args, (error, result) => {
        if (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        resolve(result);
      });
    } catch (error) {
      reject(error);
    }
  });
}

const ASSET_TASK_TIMEOUT_MS = 30000;

// Asset changes wait in one queue. When Creator hangs on an import, take our own task out again,
// so that it does not run much later, when nobody expects it.
function changeAssets2x(assetdb, method, args, timeoutMs = ASSET_TASK_TIMEOUT_MS) {
  const queue = assetdb._tasks;
  const known = new Set();
  const collect = (visit) => {
    for (let item = queue && queue._tasks && queue._tasks.head; item; item = item.next) visit(item.data);
  };
  collect((task) => known.add(task));
  const request = callAsync2x(assetdb[method].bind(assetdb), ...args);
  const mine = new Set();
  collect((task) => { if (task && !known.has(task)) mine.add(task); });

  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const running = queue && typeof queue.workersList === 'function' && queue.workersList()[0];
      const task = running && running.data && running.data.name;
      let state = 'It may still finish later.';
      if (mine.size && !mine.has(running && running.data) && typeof queue.remove === 'function') {
        queue.remove((item) => mine.has(item && item.data));
        state = 'The change was cancelled.';
      }
      reject(new Error(`Cocos Creator did not finish '${method}' within ${timeoutMs / 1000} seconds${task ? `; its asset database is busy with '${task}'` : ''}. ${state} If the editor stays busy, restart it.`));
    }, timeoutMs);
  });
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
}

async function handleAssetDb2x(method, args, editor) {
  const assetdb = getAssetDb2x(editor);
  if (!assetdb) {
    throw new Error('Editor.assetdb is unavailable in this Cocos Creator 2.x host.');
  }

  switch (method) {
    case 'query-ready':
      return true;

    case 'query-assets': {
      const options = args[0] && typeof args[0] === 'object' ? args[0] : {};
      const pattern = options.pattern || 'db://assets/**/*';
      const assetType = toAssetType2x(options.ccType || options.type);
      if (typeof assetdb.queryAssets !== 'function') {
        throw new Error('Editor.assetdb.queryAssets is unavailable.');
      }
      const results = await callAsync2x(assetdb.queryAssets.bind(assetdb), pattern, assetType);
      return Array.isArray(results) ? results.map((item) => normalizeAssetInfo2x(item, assetdb)).filter(Boolean) : [];
    }

    case 'query-asset-info': {
      const target = args[0];
      const syncInfo = queryAssetInfo2xSync(assetdb, target);
      if (syncInfo) {
        return syncInfo;
      }
      if (typeof assetdb.queryInfoByUuid === 'function' && target && !String(target).startsWith('db://')) {
        const asyncInfo = await callAsync2x(assetdb.queryInfoByUuid.bind(assetdb), target);
        return normalizeAssetInfo2x(asyncInfo, assetdb);
      }
      return null;
    }

    case 'query-url': {
      const target = String(args[0] || '').trim();
      if (!target) {
        return null;
      }
      if (target.startsWith('db://')) {
        if (typeof assetdb.exists === 'function') {
          return assetdb.exists(target) ? target : null;
        }
        return queryAssetInfo2xSync(assetdb, target) ? target : null;
      }
      if (typeof assetdb.uuidToUrl === 'function') {
        return assetdb.uuidToUrl(target) || null;
      }
      return null;
    }

    case 'query-uuid': {
      const target = String(args[0] || '').trim();
      if (!target) {
        return null;
      }
      if (!target.startsWith('db://')) {
        const info = queryAssetInfo2xSync(assetdb, target);
        return info ? info.uuid : null;
      }
      if (typeof assetdb.urlToUuid === 'function') {
        const uuid = assetdb.urlToUuid(target);
        return uuid && uuid !== 'empty' ? uuid : null;
      }
      return null;
    }

    case 'query-path': {
      const target = String(args[0] || '').trim();
      if (!target) {
        return null;
      }
      if (target.startsWith('db://') && typeof assetdb.urlToFspath === 'function') {
        return assetdb.urlToFspath(target) || null;
      }
      if (typeof assetdb.uuidToFspath === 'function') {
        return assetdb.uuidToFspath(target) || null;
      }
      return null;
    }

    case 'query-asset-meta': {
      const target = String(args[0] || '').trim();
      if (!target) {
        return null;
      }
      const fspath = await handleAssetDb2x('query-path', [target], editor);
      const saved = fspath ? readMetaFile(fspath) : null;
      if (saved) {
        return saved;
      }
      // Sub-assets such as sprite frames have no .meta file of their own.
      const load = target.startsWith('db://') ? assetdb.loadMeta : assetdb.loadMetaByUuid;
      return typeof load === 'function' ? plainMeta2x(load.call(assetdb, target)) || null : null;
    }

    case 'query-asset-data': {
      const target = String(args[0] || '').trim();
      const fspath = await handleAssetDb2x('query-path', [target], editor);
      if (!fspath || !fs.existsSync(fspath)) {
        return null;
      }
      return fs.readFileSync(fspath, 'utf8');
    }

    case 'refresh-asset': {
      const dbUrl = args[0] || 'db://assets';
      if (typeof assetdb.refresh !== 'function') {
        throw new Error('Editor.assetdb.refresh is unavailable.');
      }
      return await callAsync2x(assetdb.refresh.bind(assetdb), dbUrl);
    }

    case 'create-asset': {
      const [dbUrl, content] = args;
      if (typeof assetdb.create !== 'function') {
        throw new Error('Editor.assetdb.create is unavailable.');
      }
      return await changeAssets2x(assetdb, 'create', [dbUrl, content == null ? '' : content]);
    }

    case 'save-asset': {
      const [dbUrl, content] = args;
      const data = content == null ? '' : content;
      const exists = typeof assetdb.exists === 'function' ? assetdb.exists(dbUrl) : false;
      if (exists && typeof assetdb.saveExists === 'function') {
        return await changeAssets2x(assetdb, 'saveExists', [dbUrl, data]);
      }
      if (typeof assetdb.createOrSave === 'function') {
        return await changeAssets2x(assetdb, 'createOrSave', [dbUrl, data]);
      }
      if (typeof assetdb.create === 'function') {
        return await changeAssets2x(assetdb, 'create', [dbUrl, data]);
      }
      throw new Error('No compatible Editor.assetdb save method is available.');
    }

    case 'delete-asset': {
      const target = args[0];
      const urls = Array.isArray(target) ? target : [target];
      if (typeof assetdb.delete !== 'function') {
        throw new Error('Editor.assetdb.delete is unavailable.');
      }
      return await changeAssets2x(assetdb, 'delete', [urls]);
    }

    case 'open-asset': {
      const target = args[0];
      const info = queryAssetInfo2xSync(assetdb, target);
      if (!info) {
        throw new Error(`Asset not found: ${target}`);
      }
      if (editor.Ipc) {
        if (info.type === 'scene' || (info.url && info.url.endsWith('.fire'))) {
          await openScene2x(editor, info.uuid);
        } else if (info.type === 'prefab' || (info.url && info.url.endsWith('.prefab'))) {
          editor.Ipc.sendToAll('scene:enter-prefab-edit-mode', info.uuid);
        } else {
          editor.Ipc.sendToAll('assets:hint', info.uuid);
        }
      }
      return info;
    }

    default:
      throw new Error(`Unsupported asset-db method '${method}' on Cocos Creator 2.x.`);
  }
}

async function saveScene2x(editor) {
  const method = 'scene:stash-and-save';
  if (typeof editor.Ipc.sendToPanel !== 'function') {
    editor.Ipc.sendToMain('scene:save-scene');
    return { requested: true, verified: false, method: 'scene:save-scene' };
  }
  const wasDirty = await querySceneDirty2x(editor);
  editor.Ipc.sendToPanel('scene', method);
  if (wasDirty !== true) {
    return { requested: true, wasDirty, verified: wasDirty === false, method };
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await delay(250);
    if (await querySceneDirty2x(editor) === false) {
      return { requested: true, wasDirty, verified: true, method };
    }
  }
  throw new Error('Cocos Creator did not confirm the save within 10 seconds. A scene that was never saved opens a file dialog: finish it in the editor, or use create_scene with mode "current".');
}

async function openScene2x(editor, uuid) {
  const unsaved = await querySceneDirty2x(editor);
  if (unsaved === true && editor.currentSceneUuid !== uuid) {
    throw new Error('The open scene has unsaved changes. Call save_current_scene first, or save or discard them in the editor.');
  }
  editor.Ipc.sendToAll('scene:open-by-uuid', uuid);
  if (typeof editor.currentSceneUuid !== 'string') {
    return { opened: true, uuid, verified: false };
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (editor.currentSceneUuid === uuid) {
      return { opened: true, uuid, verified: true };
    }
    await delay(250);
  }
  throw new Error('Cocos Creator did not open the scene within 10 seconds. Check the editor for a dialog.');
}

async function handleSceneChannel2x(method, args, editor) {
  if (!editor || !editor.Ipc) {
    throw new Error('Editor.Ipc is unavailable in this Cocos Creator 2.x host.');
  }

  switch (method) {
    case 'save-scene':
      return await saveScene2x(editor);

    case 'query-dirty':
      return await querySceneDirty2x(editor);

    case 'open-scene': {
      const uuid = args[0];
      if (!uuid) {
        throw new Error('Scene uuid is required.');
      }
      return await openScene2x(editor, uuid);
    }

    case 'soft-reload':
      if (typeof editor.Ipc.sendToPanel === 'function') {
        editor.Ipc.sendToPanel('scene', 'scene:soft-reload');
      }
      return { reloaded: true };

    case 'apply-prefab': {
      const uuid = args[0];
      if (typeof editor.Ipc.sendToPanel === 'function') {
        editor.Ipc.sendToPanel('scene', 'scene:apply-prefab', uuid);
      }
      return { applied: true, uuid };
    }

    case 'revert-prefab':
    case 'restore-prefab': {
      const uuid = args[0];
      if (typeof editor.Ipc.sendToPanel === 'function') {
        editor.Ipc.sendToPanel('scene', 'scene:revert-prefab', uuid);
      }
      return { reverted: true, uuid };
    }

    default:
      throw new Error(`Unsupported scene message '${method}' on Cocos Creator 2.x.`);
  }
}

function getPreviewUrl2x(editor) {
  const previewServer = editor && (editor.PreviewServer || (editor.remote && editor.remote.PreviewServer));
  const port = previewServer && Number.isInteger(previewServer.previewPort)
    ? previewServer.previewPort
    : 7456;
  return `http://localhost:${port}`;
}

async function handlePreviewChannel2x(method, _args, editor) {
  const url = getPreviewUrl2x(editor);
  switch (method) {
    case 'query-preview-url':
      return url;
    case 'open-preview':
    case 'start':
    case 'run':
      openExternalUrl(url, editor);
      return { opened: true, url };
    default:
      throw new Error(`Unsupported preview message '${method}' on Cocos Creator 2.x.`);
  }
}

async function requestEditorMessage(channel, method, args = [], editor = global.Editor) {
  const argList = Array.isArray(args) ? args : [args];
  if (isCocos3x(editor)) {
    return await editor.Message.request(channel, method, ...argList);
  }
  if (!isCocos2x(editor)) {
    throw new Error('Editor.Message.request is unavailable in the Cocos extension host.');
  }

  if (channel === 'asset-db') {
    return await handleAssetDb2x(method, argList, editor);
  }
  if (channel === 'scene') {
    return await handleSceneChannel2x(method, argList, editor);
  }
  if (channel === 'preview') {
    return await handlePreviewChannel2x(method, argList, editor);
  }

  // Cho phép gửi IPC trực tiếp tới package/channel trên Cocos 2.x khi cần.
  if (editor.Ipc && typeof editor.Ipc.sendToMain === 'function') {
    const ipcName = channel ? `${channel}:${method}` : method;
    if (!hasMainIpcListener(ipcName)) {
      throw new Error(`Message '${ipcName}' does not exist in this Cocos Creator 2.x editor.`);
    }
    return await requestIpc2x((name, ...rest) => editor.Ipc.sendToMain(name, ...rest), ipcName, argList, 10000);
  }

  throw new Error(`Unsupported channel '${channel}:${method}' on Cocos Creator 2.x.`);
}

function sendEditorMessage(channel, message, payload, editor = global.Editor) {
  if (editor && editor.Message) {
    if (channel && typeof editor.Message.send === 'function') {
      const result = editor.Message.send(channel, message, payload);
      return { sent: true, mode: 'send', channel, message, result };
    }
    if (typeof editor.Message.broadcast === 'function') {
      const result = editor.Message.broadcast(message, payload);
      return { sent: true, mode: 'broadcast', channel: channel || '', message, result };
    }
  }
  if (editor && editor.Ipc) {
    const ipcName = channel && !String(message).includes(':') ? `${channel}:${message}` : message;
    if (typeof editor.Ipc.sendToAll === 'function') {
      editor.Ipc.sendToAll(ipcName, payload);
      return { sent: true, mode: 'ipc-all', channel: channel || '', message: ipcName };
    }
    if (typeof editor.Ipc.sendToMain === 'function') {
      editor.Ipc.sendToMain(ipcName, payload);
      return { sent: true, mode: 'ipc-main', channel: channel || '', message: ipcName };
    }
  }
  throw new Error('Neither Editor.Message nor Editor.Ipc is available.');
}

async function executeSceneScriptViaRenderer2x(extensionName, method, payload, editor) {
  let electron;
  try {
    electron = require('electron');
  } catch (_error) {
    return { handled: false };
  }
  const BrowserWindow = electron && electron.BrowserWindow;
  if (!BrowserWindow || typeof BrowserWindow.getAllWindows !== 'function') {
    return { handled: false };
  }

  let pkgPath = '';
  if (editor && editor.Package && typeof editor.Package.packagePath === 'function') {
    pkgPath = editor.Package.packagePath(extensionName) || '';
  }
  const sceneScriptPath = pkgPath
    ? path.join(pkgPath, 'scene.js')
    : path.resolve(__dirname, '..', 'scene.js');

  const mainWin = (editor && editor.Window && editor.Window.main && editor.Window.main.nativeWin) || null;
  const windows = [];
  if (mainWin && typeof mainWin.isDestroyed === 'function' && !mainWin.isDestroyed()) {
    windows.push(mainWin);
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win && !win.isDestroyed() && !windows.includes(win)) {
      windows.push(win);
    }
  }

  const invokeCode = `(async () => {
    if (typeof cc === 'undefined' || !cc || !cc.director) {
      return { __mcp_no_scene_host: true };
    }
    try {
      const mod = require(${JSON.stringify(sceneScriptPath)});
      const fn = (mod && mod.methods && mod.methods[${JSON.stringify(method)}]) || (mod && mod[${JSON.stringify(method)}]);
      if (typeof fn !== 'function') {
        return { __mcp_error: 'Scene method not found: ' + ${JSON.stringify(method)} };
      }
      const data = await fn(${JSON.stringify(payload || {})});
      return { __mcp_ok: true, data };
    } catch (error) {
      return { __mcp_error: error && error.message ? error.message : String(error) };
    }
  })()`;

  for (const win of windows) {
    if (!win.webContents || typeof win.webContents.executeJavaScript !== 'function') {
      continue;
    }
    try {
      const result = await win.webContents.executeJavaScript(invokeCode, true);
      if (result && result.__mcp_no_scene_host) {
        continue;
      }
      if (result && result.__mcp_error) {
        throw new Error(result.__mcp_error);
      }
      if (result && result.__mcp_ok) {
        return { handled: true, data: result.data };
      }
    } catch (error) {
      if (error && !String(error.message || '').includes('Object has been destroyed')) {
        throw error;
      }
    }
  }

  return { handled: false };
}

async function callSceneScript(extensionName, method, payload = {}, editor = global.Editor) {
  if (isCocos3x(editor)) {
    return await editor.Message.request('scene', 'execute-scene-script', {
      name: extensionName,
      method,
      args: [payload || {}],
    });
  }

  if (editor && editor.Scene && typeof editor.Scene.callSceneScript === 'function') {
    let reply;
    try {
      reply = await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error(`Scene script '${method}' timed out. Make sure the Scene panel is open in Cocos Creator 2.x.`));
          }
        }, 15000);

        try {
          editor.Scene.callSceneScript(extensionName, method, payload || {}, (error, result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) {
              reject(error instanceof Error ? error : new Error(String(error)));
              return;
            }
            resolve(result);
          });
        } catch (error) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(error);
          }
        }
      });
    } catch (ipcError) {
      // Fallback trực tiếp qua Electron renderer host của Scene trên Cocos 2.4.x khi IPC scene-script chưa đăng ký.
      const fallback = await executeSceneScriptViaRenderer2x(extensionName, method, payload, editor);
      if (fallback.handled) {
        return fallback.data;
      }
      throw ipcError;
    }
    if (reply && typeof reply === 'object' && SCENE_METHOD_ERROR in reply) {
      throw new Error(reply[SCENE_METHOD_ERROR]);
    }
    return reply;
  }

  if (isCocos2x(editor)) {
    const fallback = await executeSceneScriptViaRenderer2x(extensionName, method, payload, editor);
    if (fallback.handled) {
      return fallback.data;
    }
  }

  throw new Error('Neither Editor.Message.request nor Editor.Scene.callSceneScript is available in the Cocos host.');
}

function getSelectedByType(type, editor = global.Editor) {
  if (!editor || !editor.Selection) {
    return '';
  }
  if (typeof editor.Selection.getSelected === 'function') {
    return editor.Selection.getSelected(type) || '';
  }
  if (typeof editor.Selection.curActivate === 'function') {
    const active = editor.Selection.curActivate(type);
    if (active) {
      return active;
    }
  }
  if (typeof editor.Selection.curSelection === 'function') {
    const list = editor.Selection.curSelection(type);
    if (Array.isArray(list) && list.length > 0) {
      return list.length === 1 ? list[0] : list;
    }
  }
  return '';
}

function getLastSelectedType(editor = global.Editor) {
  if (!editor || !editor.Selection) {
    return '';
  }
  if (typeof editor.Selection.getLastSelectedType === 'function') {
    return editor.Selection.getLastSelectedType() || '';
  }
  if (typeof editor.Selection.curGlobalActivate === 'function') {
    const active = editor.Selection.curGlobalActivate();
    return (active && active.type) || '';
  }
  return '';
}

function hasSelectionReadApi(editor = global.Editor) {
  if (!editor || !editor.Selection) {
    return false;
  }
  return (
    typeof editor.Selection.getSelected === 'function' ||
    typeof editor.Selection.curSelection === 'function' ||
    typeof editor.Selection.curActivate === 'function'
  );
}

function openExternalUrl(targetUrl, editor = global.Editor) {
  if (editor && editor.Utils && editor.Utils.Shell && typeof editor.Utils.Shell.openExternal === 'function') {
    editor.Utils.Shell.openExternal(targetUrl);
    return { opened: true, url: targetUrl, method: 'Editor.Utils.Shell.openExternal' };
  }
  try {
    const electron = require('electron');
    if (electron && electron.shell && typeof electron.shell.openExternal === 'function') {
      electron.shell.openExternal(targetUrl);
      return { opened: true, url: targetUrl, method: 'electron.shell.openExternal' };
    }
  } catch (_error) {
    // Bỏ qua nếu không chạy trong Electron.
  }
  return { opened: false, url: targetUrl, method: 'none' };
}

module.exports = {
  callSceneScript,
  changeAssets2x,
  detectCocosVersion,
  detectProjectPath,
  getAssetDb2x,
  getDefaultSceneExtension,
  getLastSelectedType,
  getPreviewUrl2x,
  getSelectedByType,
  hasEditorBridge,
  hasSelectionReadApi,
  isCocos2x,
  isCocos3x,
  normalizeAssetInfo2x,
  openExternalUrl,
  requestEditorMessage,
  sendEditorMessage,
  toAssetType2x,
};
