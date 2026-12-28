'use strict';

// Built-in Skill for Cocos Creator 2.4.x projects. Raise templateVersion in
// extra-project-skills.js whenever released instructions change.

const COCOS_2X_INSTRUCTIONS = `Work on a Cocos Creator 2.4.x project. Its API differs from 3.x, and most 3.x examples do not run here. For edits through MCP (identity checks, scene, prefab and asset safety), follow the \`funplay-cocos-mcp-workflow\` Skill when it is installed.

## Check first

1. Confirm the version with \`get_project_info\` or the \`version\` field in \`project.json\`. If it starts with 3, stop and use the 3.x Skills.
2. Use \`creator.d.ts\` in the project root as the reference for signatures. When it disagrees with memory or with a web example, the file is right.
3. Read a few scripts the project already has and keep their style: TypeScript or JavaScript, \`cc._decorator\` or \`cc.Class\`, managers, event bus, ad bridge.

## 2.x is not 3.x

| Do this in 2.4 | Not this (3.x) |
|---|---|
| global \`cc.Node\`, \`cc.Label\`, no import | \`import { Node } from 'cc'\` |
| \`node.width\`, \`node.anchorX\`, \`node.setContentSize()\` | \`UITransform\` |
| \`node.color\`, \`node.opacity\` on the node | \`sprite.color\`, \`UIOpacity\` |
| \`node.zIndex\` for draw order among siblings | \`setSiblingIndex\` only |
| \`node.angle\`, \`node.scale = 1.2\`, \`node.x += 5\` | \`eulerAngles\`, \`setScale(new Vec3())\` |
| \`cc.tween(node).to(0.2, { x: 10, scale: 1.1 })\` | tween on \`position\` with \`Vec3\` |
| \`cc.v2()\`, \`cc.v3()\`, \`cc.color()\`, \`cc.size()\` | \`new Vec3()\` |
| \`node.parent.convertToNodeSpaceAR(event.getLocation())\` | \`UITransform.convertToNodeSpaceAR\` |
| \`cc.resources.load('ui/icon', cc.SpriteFrame, cb)\` | path ending in \`/spriteFrame\` |
| \`cc.audioEngine.playEffect(clip, false)\` | \`AudioSource.playOneShot\` |
| \`cc.isValid(node)\`, \`cc.find()\`, \`cc.sys\`, \`cc.view\` | imported functions |
| scene files \`.fire\`, groups | scene files \`.scene\`, layers |

## Work with MCP

- Scripts: after an edit, call \`refresh_assets\`, wait until the editor has compiled, then \`run_script_diagnostics\`.
- Scenes: edits made with the scene tools go into the editor's undo list and mark the scene as modified. Call \`save_current_scene\` when the change is finished. Edits made by \`execute_scene_script\` are not recorded: for those, call \`_Scene.Undo.recordNode(uuid)\` before the change and \`_Scene.Undo.commit()\` after it.
- Never edit an open \`.fire\` file as text. The editor will overwrite it, or lose its own changes.
- \`set_component_property\` accepts JSON for engine values: \`{"r":255,"g":0,"b":0}\` for a color, \`{"uuid":"..."}\` or a \`db://\` URL for an asset, and \`{"path":"Canvas/Title"}\` for a node or component. A sprite frame URL is \`db://assets/ui/icon.png/icon\`.
- A scene has one Canvas. Create UI under it.
- Preview runs in a browser. Pausing the editor's Game View, choosing a preview mode and saving a build task do not exist here.
- \`build_project\` uses the options saved in the Build panel. Save the scene first. Follow the build with \`get_build_status\`.

## Rules that prevent common bugs

- Register in \`onEnable\` and remove in \`onDisable\` with the same callback and target.
- After every callback or delay, check \`cc.isValid(this.node)\` before touching the node.
- Before pooling, reusing or destroying a node: \`cc.Tween.stopAllByTarget(node)\` and \`unscheduleAllCallbacks()\` on its components.
- \`destroy()\` takes effect at the end of the frame. Remove a node from its parent first if a layout or a child count is read in the same frame.
- Move with \`dt\`. Never assume 60 FPS.
- Do not change \`zIndex\` or \`parent\` while looping over the same \`children\` array. Loop over a copy.

## Read only the relevant references

- For component code, touch, pooling, physics or asset loading: [2.x code](references/code-2x.md).
- For layout on many screens, draw calls, build size or playable ads: [2.x UI, performance and build](references/ui-performance-build-2x.md).
`;

const COCOS_2X_REFERENCES = Object.freeze({
  'references/code-2x.md': `# Cocos Creator 2.4 code

## Component

\`\`\`ts
const { ccclass, property } = cc._decorator;

@ccclass
export default class DragItem extends cc.Component {
    @property(cc.Node) target: cc.Node = null;
    @property([cc.SpriteFrame]) frames: cc.SpriteFrame[] = [];

    private offset: cc.Vec2 = null;

    onEnable() {
        this.node.on(cc.Node.EventType.TOUCH_START, this.onTouchStart, this);
        this.node.on(cc.Node.EventType.TOUCH_MOVE, this.onTouchMove, this);
    }

    onDisable() {
        this.node.off(cc.Node.EventType.TOUCH_START, this.onTouchStart, this);
        this.node.off(cc.Node.EventType.TOUCH_MOVE, this.onTouchMove, this);
        cc.Tween.stopAllByTarget(this.node);
        this.unscheduleAllCallbacks();
    }

    private onTouchStart(event: cc.Event.EventTouch) {
        const point = this.node.parent.convertToNodeSpaceAR(event.getLocation());
        this.offset = this.node.getPosition().sub(cc.v2(point.x, point.y));
    }

    private onTouchMove(event: cc.Event.EventTouch) {
        const point = this.node.parent.convertToNodeSpaceAR(event.getLocation());
        this.node.setPosition(point.x + this.offset.x, point.y + this.offset.y);
    }
}
\`\`\`

- \`onLoad\` runs once when the node first becomes active, \`onEnable\` on each activation, \`start\` once before the first \`update\`. A node that starts inactive has not run \`onLoad\`.
- The script file name is the component's class name in the editor. Keep file names unique in the project, and keep each script together with its \`.meta\` file.
- Handle \`TOUCH_CANCEL\` as well as \`TOUCH_END\`. A drag that leaves the node ends with cancel.
- A node receives touches only inside its own width and height. A parent with size 0 does not block its children.
- Put a \`cc.BlockInputEvents\` component on a popup's background, so that touches do not reach the game under it.

## Assets loaded in code

\`\`\`ts
cc.resources.load('ui/icon', cc.SpriteFrame, (error, frame: cc.SpriteFrame) => {
    if (error || !cc.isValid(this.node)) return;
    frame.addRef();
    this.getComponent(cc.Sprite).spriteFrame = frame;
});
\`\`\`

- The engine counts references that are stored in scenes and prefabs. It does not count assets assigned in code: call \`addRef()\` when you keep one and \`decRef()\` when you are finished with it.
- A scene releases its assets on a scene change only when **Auto Release Assets** is on for that scene.
- Use \`cc.assetManager.loadBundle()\` for later levels. \`cc.loader\` is deprecated in 2.4; do not add new uses.

## Pooling

\`cc.NodePool\` removes a node from its parent on \`put\`, so \`onDisable\` runs then. Reset opacity, scale, angle, color and state when taking a node out, not when putting it back.

## Physics and collision

- Box2D physics: set \`cc.director.getPhysicsManager().enabled = true\` in \`onLoad\` before the bodies are used. Turn on **Enabled Contact Listener** on the RigidBody, or \`onBeginContact(contact, selfCollider, otherCollider)\` is not called.
- Copy what you need from \`contact\`. Its data is valid only during the callback. Change or destroy bodies after the callback, for example with \`scheduleOnce(() => {}, 0)\`.
- Simple overlap: set \`cc.director.getCollisionManager().enabled = true\` and use \`onCollisionEnter(other, self)\`. Check the group matrix in Project Settings when nothing fires.

Sources: [life cycle](https://docs.cocos.com/creator/2.4/manual/en/scripting/life-cycle-callbacks.html), [resource release](https://docs.cocos.com/creator/2.4/manual/en/asset-manager/release-manager.html), [contact callbacks](https://docs.cocos.com/creator/2.4/manual/en/physics/physics/contact-callback.html).
`,
  'references/ui-performance-build-2x.md': `# UI, performance and build in Cocos Creator 2.4

## Screens

- The Canvas has a design resolution and two switches. Fit Height keeps the design height; Fit Width keeps the design width. Both on keeps all content visible and can show borders. Both off fills the screen and can crop the edges.
- For a game that must work in portrait and landscape, switch them in code and again in \`cc.view.setResizeCallback()\`:

\`\`\`ts
const frame = cc.view.getFrameSize();
const landscape = frame.width > frame.height;
cc.Canvas.instance.fitHeight = landscape;
cc.Canvas.instance.fitWidth = !landscape;
\`\`\`

- Anchor HUD and buttons with \`cc.Widget\`. Test 9:16, 9:20, 3:4 and 16:9.

## Draw calls

1. Measure in the browser preview with the FPS display on. Record the scene, the moment and the value.
2. Neighbours in the node tree batch when texture, blend mode and mask are the same. Put images of one screen in one Auto Atlas of at most 2048 x 2048. Atlases are packed only in a build, so check the final number there.
3. Dynamic atlas packs images smaller than 512 x 512 at run time. It is off by default on mini games and native platforms.
4. Label \`cacheMode\`: BITMAP for text that does not change, CHAR for scores and timers, NONE for long text that changes often.
5. Each \`cc.Mask\` adds at least three draw calls and separates its neighbours. Do not put one in every list item.
6. For several copies of one Spine animation, turn on \`enableBatch\` and check the result.

## Build size

1. Build a release version and list the output by file size. Work from the top.
2. Turn off unused engine modules in Project Settings, Module Config: 3D, physics, Spine, DragonBones, TiledMap, video, web view. Search the scripts and assets for each one first, then play the whole game.
3. Everything in \`resources\` is packed, used or not. Move files that no script loads by path out of it.
4. Exclude test scenes in the Build panel. A project with many level copies (V99, V100, V101) must build only the one that ships.
5. Resize large images to their displayed size, and shorten or mono-mix audio.

## Playable ads

- Build \`web-mobile\` in release mode, then package it with the tool the project already uses. Look in \`packages/\` for one before you add another.
- For network limits and store calls, read the \`funplay-cocos-playable-ads\` Skill when it is installed.
- Unlock sound inside the first touch: call \`cc.audioEngine.playMusic()\` from that handler.

Sources: [multi-resolution](https://docs.cocos.com/creator/2.4/manual/en/ui/multi-resolution.html), [UI batching](https://docs.cocos.com/creator/2.4/manual/en/advanced-topics/ui-auto-batch.html), [dynamic atlas](https://docs.cocos.com/creator/2.4/manual/en/advanced-topics/dynamic-atlas.html).
`,
});

module.exports = { COCOS_2X_INSTRUCTIONS, COCOS_2X_REFERENCES };
