'use strict';

// Built-in Skills beyond the MCP workflow and UI composition pair. Raise templateVersion and keep
// the previous content hash as a legacy template whenever released instructions change.

const { COCOS_2X_INSTRUCTIONS, COCOS_2X_REFERENCES } = require('./cocos-2x-skill');

const GAMEPLAY_INSTRUCTIONS = `Write or fix gameplay code in the project's own style. For edits through MCP (identity checks, scene, prefab and asset safety), follow the \`funplay-cocos-mcp-workflow\` Skill when it is installed.

## Workflow

1. Read the scripts, prefabs and scene nodes the feature touches. Reuse the project's existing manager, event, pooling and UI conventions before adding new ones.
2. Decide what is authored (serialized references, tunable numbers, prefabs) and what is runtime state. Expose tunables with \`@property\`. Do not hard-code node paths when a serialized reference fits.
3. Keep one owner for each piece of state. Separate rules (score, turns, win and loss) from presentation (nodes, tweens, sounds) so the rules can be read and tested alone.
4. Implement the smallest playable step. Refresh the script asset, run \`run_script_diagnostics\`, then attach the component and assign its references.
5. Play the actual loop in preview: start, main interaction, win, loss, restart. Read the logs. Code that compiles has not been shown to play correctly.

## Rules That Prevent Common Bugs

- Pair every subscription: register in \`onEnable\`, remove with the same callback and target in \`onDisable\`.
- Check \`isValid(this.node, true)\` after every \`await\`, load callback or delayed call. The node may be gone.
- Stop tweens and scheduled callbacks before a node is pooled, reused or destroyed.
- Move with \`dt\`, and clamp a long frame. Never assume 60 FPS.
- Guard restart and other one-shot transitions against double taps with an explicit state, not a timer.
- Change \`position\`, \`scale\` and \`eulerAngles\` through setters. Editing the returned vector does not mark the node dirty.
- Keep a script and its \`.meta\` together when moving it. Saved scenes link the component through the script UUID.

## Read Only the Relevant References

- For component order, serialization, events, async loading or restart bugs: [components and lifecycle](references/components-and-lifecycle.md).
- For tweens, pooling, physics contacts, input or game feel: [motion, pooling and physics](references/motion-pooling-and-physics.md).
`;

const GAMEPLAY_REFERENCES = Object.freeze({
  'references/components-and-lifecycle.md': `# Components and lifecycle

## Order

- \`onLoad\` runs when the node is first activated, before any \`start\`. Use it to cache own components and create state. \`start\` runs once before the first \`update\`; use it for work that needs other components to be loaded.
- \`onEnable\` runs after \`onLoad\` and again on every re-activation. Reset per-run state here or in an explicit \`init()\`, because a pooled or reopened node does not run \`onLoad\` or \`start\` again.
- \`update\` runs before animations are updated. \`lateUpdate\` runs after animation, particles and physics, so cameras and followers belong there.
- A node that starts inactive has not run \`onLoad\`. Do not call into it as if it were initialized.
- \`destroy()\` takes effect at the end of the frame. For the rest of this frame, check \`isValid(node, true)\`.
- Do not depend on sibling component order. If order matters, let one controller call \`init()\` on the others, or set \`executionOrder\` deliberately.

## Serialization

- Give each class a unique \`@ccclass\` name. Declare \`@property\` types explicitly for nodes, components, assets and arrays: \`@property(Node)\`, \`@property([Prefab])\`.
- Renaming a serialized field drops saved values. Declare the old name with \`@property({ formerlySerializedAs: 'oldName' })\`, then verify a scene and a prefab that used the old field.
- A default value in code does not change instances that already serialized another value. Inspect the instance before concluding that the code is wrong.
- Import engine types from \`cc\`. Avoid circular imports between scripts: one side is undefined while decorators run. Break the cycle with an event, an interface or a type-only import.

## Events

\`\`\`ts
protected onEnable() {
  this.button.node.on(Button.EventType.CLICK, this.onPlay, this);
}
protected onDisable() {
  this.button.node.off(Button.EventType.CLICK, this.onPlay, this);
}
\`\`\`

- An inline arrow function passed to \`on\` cannot be removed by a second arrow function passed to \`off\`.
- If the Button already has a click event bound in the editor, do not add a code listener for the same action. It would fire twice.
- For cross-system messages use the project's existing event bus. If there is none, one exported \`EventTarget\` with typed event names is enough.

## Assets loaded in code

- Assets referenced from a scene or prefab are counted by the engine. Assets assigned from code are not: call \`addRef()\` when you keep one and \`decRef()\` when finished, usually in \`onDestroy\`.
- After loading, verify that the component is still valid and that the request is still the latest one before applying the result.
- Load a SpriteFrame through its subasset path (\`image/spriteFrame\`), not the image path.

## Restart

Prefer resetting state explicitly over reloading the scene when the restart must be instant. List everything that survives a run: static fields, singletons, persistent nodes, pooled nodes, scheduled callbacks, tweens, time scale and audio. Test two restarts in a row.

Sources: [lifecycle callbacks](https://docs.cocos.com/creator/3.8/manual/en/scripting/life-cycle-callbacks.html), [resource release](https://docs.cocos.com/creator/3.8/manual/en/asset/release-manager.html).
`,
  'references/motion-pooling-and-physics.md': `# Motion, pooling and physics

## Tweens

- Stop the previous tween on a target before starting a new one on the same property: \`Tween.stopAllByTarget(node)\`. Do not use \`Tween.stopAll()\`; it stops the whole game.
- A tween on \`node\`, on its \`UIOpacity\` and on a plain object are separate targets. Stop each one you started.
- Fade through \`UIOpacity\`. Tween a visual child when Widget or Layout owns the parent's position or size.
- Do not put required game logic only in a tween's final \`call()\`. A stopped tween never reaches it. Set the logical state first, then animate toward it.
- Confirm how pause and time scale should affect UI motion in this project, then test it. Do not assume.

## Frame updates

\`\`\`ts
protected update(dt: number) {
  const step = Math.min(dt, 1 / 20);
  Vec3.scaleAndAdd(this._next, this.node.position, this._velocity, step);
  this.node.setPosition(this._next);
}
\`\`\`

- Reuse temporary \`Vec3\`, \`Quat\` and arrays held as fields. Cache \`getComponent\` results. Avoid \`find\`, string building and new closures inside \`update\`.
- Write \`label.string\` only when the shown value changes.
- Use \`this.schedule\` and \`this.scheduleOnce\` for timers. They follow the component lifetime; \`setTimeout\` does not.

## Pooling

- Pool what spawns repeatedly: bullets, tiles, coins, floating text, list rows. Do not pool one-off screens.
- On release: stop tweens, unschedule callbacks, remove listeners, stop particles and audio, clear references to targets. On acquire: set parent, position, rotation, scale, opacity, color, active state and data. Reset both halves, or state from the previous use returns as a rare bug.
- Protect against releasing the same node twice. Clear a \`NodePool\` when its owner is destroyed.

## Physics

- Pick one 2D backend from project settings and follow it. \`Contact2DType\` callbacks are registered on the \`Collider2D\`; on Box2D the \`RigidBody2D\` also needs its contact listener enabled.
- Check group and mask settings before debugging code when a contact never fires.
- Do not destroy nodes, disable bodies or change shapes inside a contact callback. Record the event and apply it in the next \`update\` or \`lateUpdate\`.
- Do not mix manual \`setPosition\` with a dynamic body. Use velocity, forces or a kinematic body.
- For grid, card and match games, use plain data and arithmetic instead of physics.

## Input

- Use node touch events for UI and draggable objects, and the global \`input\` for whole-screen gestures. Handle \`TOUCH_CANCEL\` as well as \`TOUCH_END\`, or a drag can stay stuck.
- Convert \`event.getUILocation()\` into the parent's space with \`UITransform.convertToNodeSpaceAR\` before assigning a position.
- Track the touch ID for a drag so a second finger cannot take it over.
- Give feedback on touch start (scale, sound, highlight). Keep input locked only while a transition really needs it, and always unlock on interruption.

Sources: [tween interface](https://docs.cocos.com/creator/3.8/manual/en/tween/tween-interface.html), [lifecycle callbacks](https://docs.cocos.com/creator/3.8/manual/en/scripting/life-cycle-callbacks.html).
`,
});

const PERFORMANCE_INSTRUCTIONS = `Measure first, change one thing, then measure the same thing again. For edits through MCP (identity checks, scene, prefab and asset safety), follow the \`funplay-cocos-mcp-workflow\` Skill when it is installed.

## Workflow

1. Name the symptom: low frame rate, spikes, memory growth, slow start, or package size. Each has a different cause and a different measurement.
2. Record a baseline under fixed conditions: build type, device or browser, scene, and the exact action. Debug previews are slower than release builds.
3. Find which side is the limit. In a browser, use the profiler for script time and the network panel for bytes. In game, use the engine's stats overlay for draw calls and frame time.
4. Inspect the scene with \`get_performance_snapshot\` and \`get_hierarchy\` (\`includeTransform: false\` keeps the result small). These count edit-scene nodes and components. They are not draw calls, GPU time or frame rate.
5. Apply the largest likely win, repeat the measurement, and keep the change only if the number moved. Capture a screenshot to confirm that the visuals did not change.
6. Report before and after with conditions. Mark anything not measured on a real device as unverified.

## Priorities

- Low frame rate with many draw calls: fix batching before touching scripts.
- Regular spikes: look for instantiate and destroy, label text changes, first-time asset uploads and garbage collection.
- Memory that grows after each scene or popup: look for assets that are loaded in code and never released.
- Large package: list the biggest files first. Usually a few textures, audio files, fonts and unused engine modules make up most of it.

## Boundaries

- Do not change design resolution, texture quality, physics rates or visible effects without saying so. These are product decisions.
- Do not merge atlases, delete assets or strip engine modules from a guess. Check references with \`inspect_asset_dependencies\`, and include assets loaded by path from code.

## Read Only the Relevant References

- For draw calls, batching, labels, masks and overdraw: [2D rendering](references/rendering-2d.md).
- For memory, loading time, package size and build settings: [assets and builds](references/assets-and-builds.md).
`;

const PERFORMANCE_REFERENCES = Object.freeze({
  'references/rendering-2d.md': `# 2D rendering

## What allows a batch

Renderable nodes are visited in tree order. A new batch starts when the next one differs in any of these:

- texture or sampler
- material, effect defines or uniform values
- blend or depth-stencil state
- camera visibility (layer)
- vertex buffer, once the current one is full

\`Mask\`, \`Graphics\` and \`UIMeshRenderer\` do not batch with ordinary sprites. Spine, DragonBones and TiledMap use their own batching.

## Fixes, in the order to try

1. **Share textures.** Put sprites that appear together in one Auto Atlas. Split atlases by screen or feature, not by file type, so an unused screen does not load its art.
2. **Order the tree.** In a repeated row with icon, text, icon, text, each switch breaks the batch. Group sprites under one parent and labels under another when the overlap order allows it.
3. **Labels.** A system-font label normally has its own texture. \`BITMAP\` cache can join the dynamic atlas and suits text that rarely changes. \`CHAR\` shares a character atlas and suits numbers that change often, with one font size and no unusual styles. A bitmap font placed in the same atlas as the sprites is the most predictable for scores and timers.
4. **Masks.** Each one adds state changes. Replace a rounded mask on a static picture with art that already has rounded corners. Keep one mask per scroll view, not one per row.
5. **Dynamic atlas.** It merges small textures at run time and costs memory. Its default depends on the platform. The size limit per texture is 512 unless changed. Check whether it is active before relying on it.
6. **Overdraw.** Disable full-screen layers hidden behind an opaque popup. Trim large transparent borders. Avoid stacks of full-screen translucent images.

## Node cost

- Set \`active = false\` on hidden screens instead of moving them away or setting opacity to 0.
- Virtualize or pool long lists. Turn off a Layout that no longer changes, and avoid Widget \`ALWAYS\` on static nodes.
- Limit particle count, particle size and the number of simultaneous emitters. Large translucent particles cost fill rate even when the count is low.

## Checking a change

Compare the draw-call number in the same frame of the same screen. If it did not drop, inspect the order of nodes around the break instead of adding more atlases. Fewer draw calls with an unchanged frame time means the limit is elsewhere.

Sources: [2D batching](https://docs.cocos.com/creator/3.8/manual/en/ui-system/components/engine/ui-batch.html), [dynamic atlas](https://docs.cocos.com/creator/3.8/manual/en/advanced-topics/dynamic-atlas.html), [Label](https://docs.cocos.com/creator/3.8/manual/en/ui-system/components/editor/label.html).
`,
  'references/assets-and-builds.md': `# Assets and builds

## Memory

- An uncompressed RGBA texture uses width x height x 4 bytes of GPU memory, whatever its PNG or JPG size. A 2048 x 2048 atlas is about 16 MB. Reduce pixel dimensions first, then consider compressed texture formats supported by the target platform.
- Assets assigned from code are not reference-counted by the engine. Pair \`addRef()\` with \`decRef()\`. Direct \`releaseAsset\` calls skip the reference check and can remove an asset still on screen.
- Consider Auto Release Assets on scenes that are left for good. Check assets shared with the next scene.
- To confirm a leak, open and close the same screen several times and compare memory after each cycle. One high reading is not a leak.

## Loading

- Everything under a \`resources\` folder is packed with its dependencies, whether used or not. Keep only assets that code loads by path there. Reference the others directly from scenes and prefabs.
- Use Asset Bundles for content that is not needed at start. Preload the next screen while the player is busy.
- Spread heavy instantiation over several frames, or warm up pools behind a loading screen.

## Package size

1. Build, then list output files by size. Work from the top of that list.
2. **Textures:** resize to the largest size actually shown, remove duplicates and unused frames, use JPG or WebP for opaque backgrounds and quantized PNG for flat art where the target supports it. Check gradients and alpha edges afterwards.
3. **Audio:** use MP3, mono for effects, with a modest bitrate. Trim silence and shorten music loops.
4. **Fonts:** a full CJK font can weigh several MB. Use a subset containing the characters the game shows, or a bitmap font for digits and titles. Include localized and runtime-composed text in the subset.
5. **Engine:** in Project Settings, Feature Cropping, turn off modules the project does not use, such as 3D, physics backends, Spine, DragonBones, TiledMap, video and web view. Search scripts and assets for each module first. The setting affects preview and builds, so run the whole game afterwards.
6. **Scenes:** include only the scenes that ship.

## Build with MCP

- Read the task with \`get_build_config\`, start it with \`build_project\`, and poll \`get_build_status\` with the returned \`taskId\`. A started build is not a finished build.
- For size or speed numbers, use a release build with debug and source maps off. Record the settings with the result.
- Changing a saved build task affects the user's Builder panel. Prefer overrides for an experiment, and use \`save_build_config\` only when the change should remain.

Sources: [resource release](https://docs.cocos.com/creator/3.8/manual/en/asset/release-manager.html), [Asset Bundle](https://docs.cocos.com/creator/3.8/manual/en/asset/bundle.html), [Project Settings](https://docs.cocos.com/creator/3.8/manual/en/editor/project/), [build process](https://docs.cocos.com/creator/3.8/manual/en/editor/publish/build-guide.html).
`,
});

const PLAYABLE_INSTRUCTIONS = `Build a short interactive ad that runs inside an ad network's web view. For edits through MCP (identity checks, scene, prefab and asset safety), follow the \`funplay-cocos-mcp-workflow\` Skill when it is installed.

## Workflow

1. Confirm the brief: target networks, store URLs, orientation, languages, and the one mechanic to show. If networks are not named, build to the strictest common set: one self-contained HTML file under 2 MB when possible and never over 5 MB, with no network requests.
2. Read the network requirements reference, then open the network's current official page. Limits and APIs change; the table is a starting point.
3. Keep the store call, the start signal and the mute state in one bridge script. Game code calls the bridge and never touches a network API directly.
4. Make the first screen playable at once: a clear target, a hand or arrow hint, and a response to the first touch. Prefer 15 to 30 seconds of play, then an end card with one clear button.
5. Build \`web-mobile\` in release mode, then package it with the project's existing single-HTML or per-network tool. Do not send the user's build to an outside service without permission.
6. Verify the packaged file, not the Creator preview. Then ask the user to run each network's own validator.

## Rules

- Open the store only from a tap on a call to action. Never on load, on a timer or on the first touch of the game.
- No sound before the first interaction. Mute and pause when the ad is hidden.
- No remote fonts, images, scripts, analytics or bundles. Everything is inside the file.
- Do not draw a fake close button, a fake system dialog or a misleading reward.
- Support portrait and landscape unless the brief or network says otherwise. Keep controls away from the corners used by the close button.
- Always leave a way forward: if the player is idle or loses, show the hint again or move to the end card.

## Read Only the Relevant References

- For limits, formats and the store call of each network: [network requirements](references/network-requirements.md).
- For the bridge script, size reduction, packaging and the final checklist: [bridge and packaging](references/bridge-and-packaging.md).
`;

const PLAYABLE_REFERENCES = Object.freeze({
  'references/network-requirements.md': `# Network requirements

Collected in December 2026. Open the linked official page before delivery, because networks change these limits without notice.

| Network | Package | Limit | Store call | Notes |
|---|---|---|---|---|
| Unity Ads | one \`index.html\`, everything inlined | 5 MB | \`mraid.open(url)\` | MRAID 3.0. Start after \`ready\` and only while viewable. No network requests. Portrait and landscape. |
| Google Ads (App campaigns) | ZIP, up to 512 files, relative paths | 5 MB | \`ExitApi.exit()\` | Load Google's \`exitapi.js\` in \`head\`. Declare \`ad.orientation\` in a meta tag. No sound before interaction. |
| Meta | one HTML, or ZIP with up to 100 files | HTML 2 MB, ZIP 5 MB | \`FbPlayableAd.onCTAClick()\` | \`index.html\` stays under 2 MB inside the ZIP too. No JavaScript redirect. Lead-in video uploaded separately. |
| TikTok | ZIP with \`index.html\` and \`config.json\` at the root | 5 MB | \`window.openAppStore()\` from the TikTok SDK | \`playable_orientation\`: 0 both, 1 portrait, 2 landscape. |
| AppLovin | one HTML, everything inlined | 5 MB | \`mraid.open(url)\` | Reported as MRAID 2.0, muted until interaction. |
| Mintegral | HTML or ZIP; its documents differ, so test the package | 5 MB | \`window.install()\` | Reported calls: \`gameReady()\` after loading and \`gameEnd()\` at the result. |

The Unity, Google and Meta rows follow their official pages. In the TikTok and Mintegral rows, package and limit come from the Playturbo page and the calls from a third-party comparison. The AppLovin row comes from third-party comparisons. Confirm those three in the network's own documentation or test tool.

For a network not listed here, get its specification from the user or its official site. Do not assume that MRAID works everywhere.

Sources: [Unity](https://docs.unity.com/en-us/grow/acquire/creatives/playable/specifications), [Google Ads](https://support.google.com/google-ads/answer/9981650?hl=en), [Meta](https://developers.facebook.com/docs/app-ads/formats/playable-ad), [AppLovin](https://support.applovin.com/en/growth/promoting-your-apps/welcome-to-applovin/creative-specs-and-guidelines), [Playturbo upload specifications](https://doc.playturbo.com/export-and-deployment/playable-upload-specifications-for-networks), [comparison by Segwise](https://segwise.ai/blog/playable-ad-specs-by-network).
`,
  'references/bridge-and-packaging.md': `# Bridge and packaging

## One bridge for all networks

Reuse the project's bridge if it has one. Many packaging tools inject their own; do not add a second. Otherwise start from this script and remove networks that are not targets:

\`\`\`ts
type AdWindow = Window & {
  mraid?: {
    getState(): string;
    isViewable(): boolean;
    open(url: string): void;
    addEventListener(name: string, listener: (value?: unknown) => void): void;
  };
  FbPlayableAd?: { onCTAClick(): void };
  ExitApi?: { exit(): void };
  openAppStore?: () => void;
  install?: () => void;
  gameReady?: () => void;
  gameEnd?: () => void;
};
const ad = window as unknown as AdWindow;

export function openStore(iosUrl: string, androidUrl: string) {
  const url = /android/i.test(navigator.userAgent) ? androidUrl : iosUrl;
  if (ad.FbPlayableAd) ad.FbPlayableAd.onCTAClick();
  else if (ad.ExitApi) ad.ExitApi.exit();
  else if (ad.openAppStore) ad.openAppStore();
  else if (ad.install) ad.install();
  else if (ad.mraid) ad.mraid.open(url);
  else console.log('[playable] store', url);
}

export function whenVisible(onChange: (visible: boolean) => void) {
  const mraid = ad.mraid;
  if (!mraid) {
    onChange(true);
    return;
  }
  const ready = () => {
    mraid.addEventListener('viewableChange', (value) => onChange(value === true));
    onChange(mraid.isViewable());
  };
  if (mraid.getState() === 'loading') mraid.addEventListener('ready', ready);
  else ready();
}

export const notifyReady = () => ad.gameReady?.();
export const notifyEnd = () => ad.gameEnd?.();
\`\`\`

- \`mraid.js\` and network SDK tags belong in the packaged HTML and differ by network. Add each only to its own build.
- Gate the first game start and audio on \`whenVisible\`. On hide, pause play and mute. On return, resume without restarting.
- Unlock audio inside the first touch handler.
- The final \`console.log\` branch is for local testing. Seeing it in a network build means that the SDK is missing.

## Reach the size limit

- Text encoding adds weight: base64 is about one third larger than the binary file. Judge the packaged file, not the Creator output folder.
- Turn off unused engine modules first, then resize textures, then shorten audio. A playable rarely needs 3D, physics or Spine unless the mechanic does.
- Use one scene, one or two atlases, a bitmap font or a small subset font, and a few short mono sounds.
- Avoid remote Asset Bundles and runtime loading by URL. A web view that blocks requests will hang on them.

## Check the packaged file

1. Compare the size of every delivered file and the file count with the network's limit.
2. Open it from a local static server with the network panel recording. After load there must be no failed and no external request except a script that the network itself requires. Some networks inject \`mraid.js\`, so its absence locally is expected.
3. Search the package for \`http://\` and \`https://\`. Explain each hit: store links and XML namespaces are normal; asset URLs are not.
4. Play it at 9:16, 16:9 and a tablet ratio, and rotate during play. Check the hint, the end card and the button in each.
5. Go through first touch, win, loss, idle, repeated taps on the button, and hide and show.
6. Confirm that sound starts only after a touch and that the store call fires once for each tap on the button.
7. State which checks ran locally. Network validators, real devices and review by the network remain for the user.

Sources: [Unity playable specifications](https://docs.unity.com/en-us/grow/acquire/creatives/playable/specifications), [Google Ads playable requirements](https://support.google.com/google-ads/answer/9981650?hl=en), [Meta playable ads](https://developers.facebook.com/docs/app-ads/formats/playable-ad).
`,
});

const EXTRA_PROJECT_SKILLS = Object.freeze([
  Object.freeze({
    id: 'cocos-gameplay-scripting',
    engine: '3.x',
    skillName: 'funplay-cocos-gameplay-scripting',
    title: 'Funplay Cocos Gameplay Scripting',
    description: 'Write, extend and debug Cocos Creator 3.8 gameplay in TypeScript. Use for components, lifecycle, serialized properties, events, tweens, pooling, physics contacts, touch input, async asset loading, game state, or restart bugs.',
    templateVersion: 1,
    instructions: GAMEPLAY_INSTRUCTIONS,
    references: GAMEPLAY_REFERENCES,
  }),
  Object.freeze({
    id: 'cocos-performance',
    skillName: 'funplay-cocos-performance',
    title: 'Funplay Cocos Performance',
    description: 'Measure and improve Cocos Creator performance. Use for low FPS, frame spikes, draw calls, batching, atlases, memory growth, asset release, slow loading, engine module cropping, or build and package size.',
    templateVersion: 1,
    instructions: PERFORMANCE_INSTRUCTIONS,
    references: PERFORMANCE_REFERENCES,
  }),
  Object.freeze({
    id: 'cocos-playable-ads',
    skillName: 'funplay-cocos-playable-ads',
    title: 'Funplay Cocos Playable Ads',
    description: 'Build, package and check playable ads made with Cocos Creator. Use for single-HTML builds, MRAID, store calls, end cards, ad network size limits, or delivery to Meta, Google, Unity, AppLovin, TikTok and Mintegral.',
    templateVersion: 1,
    instructions: PLAYABLE_INSTRUCTIONS,
    references: PLAYABLE_REFERENCES,
  }),
  Object.freeze({
    id: 'cocos-2x-development',
    engine: '2.x',
    skillName: 'funplay-cocos-2x-development',
    title: 'Funplay Cocos Creator 2.x Development',
    description: 'Write and fix Cocos Creator 2.4 projects. Use for any script, scene, prefab, UI, touch, tween, physics, performance or build work when project.json says version 2.x, or when files use the global cc and .fire scenes.',
    templateVersion: 1,
    instructions: COCOS_2X_INSTRUCTIONS,
    references: COCOS_2X_REFERENCES,
  }),
]);

module.exports = { EXTRA_PROJECT_SKILLS };
