'use strict';

const fs = require('fs');
const path = require('path');
const { resolveProjectFilePath } = require('../path-safety');

// Creator 2.4.x has one saved set of build options and one running build, not a task list.
const TASK_ID = 'creator-2x';
// A build that is still at the first step after this long is waiting for a build plugin.
const STALLED_AFTER_MS = 60 * 1000;
const WEB_PLATFORMS = Object.freeze(['web-mobile', 'web-desktop']);

// Only these fields leave the editor. The native object also carries the build history,
// the script encryption key and keystore passwords.
const COMMON_FIELDS = Object.freeze([
  'title', 'platform', 'actualPlatform', 'buildPath', 'dest', 'startScene', 'excludeScenes', 'debug', 'sourceMaps',
  'md5Cache', 'inlineSpriteFrames', 'mergeStartScene', 'optimizeHotUpdate', 'useDebugKeystore', 'webOrientation',
  'orientation', 'previewWidth', 'previewHeight', 'zipCompressJs', 'embedWebDebugger', 'includeEngineModules',
]);
const OVERRIDE_FIELDS = Object.freeze([
  'title', 'platform', 'buildPath', 'startScene', 'excludeScenes', 'debug', 'sourceMaps', 'md5Cache',
  'inlineSpriteFrames', 'mergeStartScene', 'webOrientation', 'previewWidth', 'previewHeight', 'embedWebDebugger',
]);

function pick(source, fields) {
  const result = {};
  for (const field of fields) {
    if (source[field] !== undefined) result[field] = source[field];
  }
  return result;
}

function createCocosBuilder2x({ requestEditorMessage }) {
  let lastBuild = null;

  async function readState() {
    const state = await requestEditorMessage('builder', 'query-current-state');
    return state && typeof state === 'object' ? state : { state: 'unknown' };
  }

  function isBusy(state) {
    return !['', 'idle', 'finish', 'error', 'unknown'].includes(String(state.state || ''));
  }

  // Creator can go idle without calling back, for example when a build plugin stops the build.
  function settleLastBuild(state) {
    if (!lastBuild || lastBuild.state !== 'building' || isBusy(state)) return;
    // Creator reports the new state a moment after the build starts.
    if (Date.now() - Date.parse(lastBuild.startedAt) < 5000) return;
    lastBuild.state = 'unknown';
    lastBuild.error = `Creator reports '${state.state}' but never confirmed the end of this build. Check the output folder and the editor log.`;
    lastBuild.finishedAt = new Date().toISOString();
  }

  function isStalled(state) {
    return Boolean(lastBuild && lastBuild.state === 'building' && state.state === 'start'
      && Date.now() - Date.parse(lastBuild.startedAt) > STALLED_AFTER_MS);
  }

  async function prepare(projectPath, args) {
    const saved = await requestEditorMessage('builder', 'query-build-options');
    if (!saved || typeof saved !== 'object') throw new Error('Cocos Creator did not return its build options.');
    if (args.configPath !== undefined) throw new Error('configPath is not supported in Cocos Creator 2.x. Pass the changes in options.');

    const overrides = { ...(args.options || {}) };
    if (args.platform !== undefined) overrides.platform = args.platform;
    const unknown = Object.keys(overrides).filter((key) => !OVERRIDE_FIELDS.includes(key));
    if (unknown.length) {
      throw new Error(`Unsupported build option for Cocos Creator 2.x: ${unknown.join(', ')}. Supported: ${OVERRIDE_FIELDS.join(', ')}.`);
    }

    const options = { ...saved, ...overrides };
    delete options.buildHistory;
    if (options.platform !== saved.platform) {
      if (!WEB_PLATFORMS.includes(options.platform)) {
        throw new Error(`Select '${options.platform}' in the Build panel first. Only ${WEB_PLATFORMS.join(' and ')} can be chosen here.`);
      }
      options.actualPlatform = options.platform;
    }
    options.buildPath = resolveProjectFilePath(projectPath, options.buildPath || 'build');
    const movedOutput = options.platform !== saved.platform || overrides.buildPath !== undefined;
    options.dest = movedOutput || !saved.dest ? path.join(options.buildPath, options.actualPlatform || options.platform) : saved.dest;

    const scenes = await requestEditorMessage('asset-db', 'query-assets', { pattern: 'db://assets/**/*', ccType: 'cc.SceneAsset' });
    const toUuid = (value) => {
      const scene = scenes.find((item) => item.uuid === value || item.url === value || item.url === `db://${value}`);
      if (!scene) throw new Error(`Scene not found: ${value}`);
      return scene.uuid;
    };
    if (overrides.startScene !== undefined) options.startScene = toUuid(overrides.startScene);
    if (overrides.excludeScenes !== undefined) {
      if (!Array.isArray(overrides.excludeScenes)) throw new Error('excludeScenes must be an array.');
      options.excludeScenes = overrides.excludeScenes.map(toUuid);
    }
    const excluded = new Set(options.excludeScenes || []);
    options.scenes = scenes.map((scene) => scene.uuid).filter((uuid) => !excluded.has(uuid));
    return { options, scenes };
  }

  function describe({ options, scenes }) {
    const url = (uuid) => (scenes.find((scene) => scene.uuid === uuid) || {}).url || uuid;
    return {
      ...pick(options, COMMON_FIELDS),
      startScene: url(options.startScene),
      excludeScenes: (options.excludeScenes || []).map(url),
      scenes: options.scenes.map(url),
    };
  }

  async function getStatus() {
    const state = await readState();
    const busy = isBusy(state);
    settleLastBuild(state);
    const stalled = isStalled(state);
    return {
      ok: true,
      available: true,
      result: { state: state.state, task: state.task || '', progress: state.progress, busy, stalled, lastBuild },
      summary: stalled ? 'The build has not left its first step. A build plugin of this project may be holding it. Build from the Build panel instead.' : busy ? `Creator is building: ${state.state}.` : `No build is running. Last build from MCP: ${lastBuild ? lastBuild.state : 'none'}.`,
    };
  }

  async function getConfig(projectPath, args) {
    const prepared = await prepare(projectPath, args);
    return {
      options: describe(prepared),
      outputPath: prepared.options.dest,
      summary: `Resolved Cocos Creator 2.x build options for '${prepared.options.platform}'.`,
    };
  }

  async function build(projectPath, args) {
    if (!global.Editor || !Editor.Builder || typeof Editor.Builder.build !== 'function') {
      throw new Error('Editor.Builder.build is unavailable in this Cocos Creator 2.x host.');
    }
    const state = await readState();
    settleLastBuild(state);
    if (lastBuild && lastBuild.state === 'building' || isBusy(state)) {
      throw new Error('Cocos Creator is already building. Check get_build_status.');
    }
    const dirty = await requestEditorMessage('scene', 'query-dirty', []).catch(() => null);
    if (dirty === true) throw new Error('The open scene has unsaved changes. Call save_current_scene before building.');

    const prepared = await prepare(projectPath, args);
    const { options } = prepared;
    // Creator only logs these two problems and never reports the end of the build.
    if (!options.scenes.length) throw new Error('No scene is left to build. Check excludeScenes.');
    if (!options.scenes.includes(options.startScene)) throw new Error('The start scene is missing or excluded. Set options.startScene.');
    if (fs.existsSync(options.dest) && args.overwriteOutput !== true) {
      throw new Error(`Build output '${options.dest}' already exists. Set overwriteOutput to true to replace it, or choose another buildPath.`);
    }

    const current = {
      taskId: TASK_ID, state: 'building', platform: options.platform, outputPath: options.dest,
      startedAt: new Date().toISOString(), finishedAt: '', error: '',
    };
    lastBuild = current;
    const finish = (error) => {
      current.state = error ? 'failure' : 'success';
      current.error = error ? String(error.message || error) : '';
      current.finishedAt = new Date().toISOString();
    };
    try {
      Editor.Builder.build(options, finish);
    } catch (error) {
      finish(error);
      throw error;
    }
    return { ...current, options: describe(prepared), summary: 'Cocos Creator 2.x started the build. Follow it with get_build_status.' };
  }

  return { build, getConfig, getStatus };
}

module.exports = { createCocosBuilder2x };
