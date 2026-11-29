import {
  fromDefaults,
  renderer,
  render,
  onResize,
  onRandomize,
  applyUrlState,
  addKey,
  keysHelp,
  setDay,
  showHint,
  loadingStep,
  Maf,
} from "common";
import { GUI, effect } from "guspira";
import { PerspectiveCamera, Vector2, Vector3 } from "three";
import { precalculateNebulas } from "./nebula.js";
import { createWorlds, WORLD_ORDER } from "./worlds.js";
import { createPortalSystem, PORTAL_SHAPES } from "./portal.js";
import { createPostPipeline } from "./post.js";
import { createAudioEngine } from "./audio.js";
import { PALETTES, WORLD_DISTRIBUTIONS, WORLD_GRADES, paletteToColors, pickVariation } from "./themes.js";

const defaults = {
  scene: "auto",
  portals: true,
  shape: "auto",
  speed: 1.0,
  cadence: 8.0,
  bloom: 0.36,
  radialBlur: 0.1,
  glowLines: 1.0,
  sound: false,
};

// All 10 polished worlds enabled in auto-cycle
const ACTIVE_WORLDS = WORLD_ORDER;

const params = fromDefaults(defaults);
const load = {
  nebula: loadingStep(2, "Simulating 3D nebula…"),
  worlds: loadingStep(2, "Shaping worlds…"),
  compile: loadingStep(3, "Compiling portals…"),
};

// Camera dedicated to continuous forward flight (extended far plane for deep horizon)
const camera = new PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.4, 950);
camera.position.set(0, 0, 0);

const bootQs = new URLSearchParams(window.location.search);
const initialNebulaId = bootQs.has("nebula") ? Math.max(0, parseInt(bootQs.get("nebula"), 10) || 0) : 0;

// Generate initial nebula synchronously (reproducible via ?nebula=N), then keep generating in the background
const nebula = precalculateNebulas(renderer, initialNebulaId);
load.nebula.done();

const worlds = createWorlds(nebula);
load.worlds.done();

const portalSystem = createPortalSystem();
const post = createPostPipeline(renderer);
const audio = createAudioEngine();

// Pointer parallax & warp boost input state
const pointer = new Vector2(0, 0);
const pointerSmooth = new Vector2(0, 0);
let pointerBoost = false;
let boostSmooth = 0;

window.addEventListener("pointermove", (e) => {
  pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
  pointer.y = -((e.clientY / window.innerHeight) * 2 - 1);
});

renderer.domElement.addEventListener("pointerdown", (e) => {
  if (e.button === 0) pointerBoost = true;
});
window.addEventListener("pointerup", () => {
  pointerBoost = false;
});
window.addEventListener("pointercancel", () => {
  pointerBoost = false;
});

// Sequence & continuous flight state (2-deep lookahead: current -> next -> afterNext so crossings do ZERO generation work!)
let currentWorldIdx = 0;
let nextWorldIdx = 1;
let afterNextWorldIdx = 2 % ACTIVE_WORLDS.length;
let currentShapeIdx = 0;
let cycleT = 0.0; // 0..1 within current world leg
let travelZ = 0.0;

const readyWorlds = new Set();

function pickDistinctWorldIdx(excludeA, excludeB) {
  const n = ACTIVE_WORLDS.length;
  if (n <= 2) return (excludeA + 1) % n;
  let idx = Math.floor(Math.random() * n);
  // Prefer a world whose shaders have finished compiling, so a crossing never compiles on the spot
  for (let k = 0; k < n; k++) {
    const i = (idx + k) % n;
    if (i !== excludeA && i !== excludeB && readyWorlds.has(ACTIVE_WORLDS[i])) return i;
  }
  for (let tries = 0; tries < 12 && (idx === excludeA || idx === excludeB); tries++) {
    idx = (idx + 1) % n;
  }
  return idx;
}

// Track per-world last distribution & active/upcoming/after-next variations so every visit feels brand new
const lastDistByWorld = {};
let currentVariation = pickVariation(ACTIVE_WORLDS[0], -1, -1);
let nextVariation = pickVariation(ACTIVE_WORLDS[1], currentVariation.paletteIdx, -1);
let afterNextVariation = pickVariation(ACTIVE_WORLDS[afterNextWorldIdx], nextVariation.paletteIdx, -1);
lastDistByWorld[ACTIVE_WORLDS[0]] = currentVariation.distIdx;
lastDistByWorld[ACTIVE_WORLDS[1]] = nextVariation.distIdx;
lastDistByWorld[ACTIVE_WORLDS[afterNextWorldIdx]] = afterNextVariation.distIdx;
effect(() => worlds.byName.blocks?.setGlowLines(params.glowLines()));
worlds.byName[ACTIVE_WORLDS[0]].applyVariation(currentVariation);
worlds.byName[ACTIVE_WORLDS[1]].applyVariation(nextVariation);
worlds.byName[ACTIVE_WORLDS[afterNextWorldIdx]].applyVariation(afterNextVariation);
let pendingPrepareAfterNext = false;
let pendingWarmupWorld = null;

// Three-point offset chain so camera & lighting are 100% continuous across portal crossings:
//   prevOffset -> portalOffset (current leg) -> futureOffset (next world's future portal)
let prevOffsetX = 0.0;
let prevOffsetY = 1.2;
let portalOffsetX = 4.0;
let portalOffsetY = 1.6;
let futureOffsetX = -4.5;
let futureOffsetY = 1.8;

const grade = { exposure: 1, contrast: 1, saturation: 1, lift: new Vector3(), gain: new Vector3() };
const gradeA = new Vector3();
const gradeB = new Vector3();

// Blends the current world's grade into the next one's while the portal fills the screen
function blendGrade(curName, nxtName, t) {
  const a = WORLD_GRADES[curName] || WORLD_GRADES.space;
  const b = WORLD_GRADES[nxtName] || a;
  grade.exposure = Maf.lerp(a.exposure, b.exposure, t);
  grade.contrast = Maf.lerp(a.contrast, b.contrast, t);
  grade.saturation = Maf.lerp(a.saturation, b.saturation, t);
  grade.lift.lerpVectors(gradeA.fromArray(a.lift), gradeB.fromArray(b.lift), t);
  grade.gain.lerpVectors(gradeA.fromArray(a.gain), gradeB.fromArray(b.gain), t);
  return grade;
}

const portalWorldPos = new Vector3(0, 0, -135);
const futurePortalPos = new Vector3(0, 0, -150);
const portalScreenPos = new Vector2(0.5, 0.5);
const projScratch = new Vector3();

function sampleOffset(prevX) {
  // Alternate left/right gently, always staying safely above the ocean/cloud deck
  const side = prevX >= 0 ? -1 : 1;
  return {
    x: side * (2.6 + Math.random() * 3.8),
    y: 1.0 + Math.random() * 2.4,
  };
}

function resolveCurrentWorldName() {
  const sel = params.scene();
  return sel === "auto" ? ACTIVE_WORLDS[currentWorldIdx % ACTIVE_WORLDS.length] : sel;
}

function resolveNextWorldName() {
  const sel = params.scene();
  if (sel !== "auto") {
    const idx = ACTIVE_WORLDS.indexOf(sel);
    if (idx !== -1) return ACTIVE_WORLDS[(idx + 1) % ACTIVE_WORLDS.length];
    const wIdx = WORLD_ORDER.indexOf(sel);
    return WORLD_ORDER[(wIdx + 1) % WORLD_ORDER.length];
  }
  return ACTIVE_WORLDS[nextWorldIdx % ACTIVE_WORLDS.length];
}

function resolveShapeName() {
  const sel = params.shape();
  return sel === "auto" ? PORTAL_SHAPES[currentShapeIdx % PORTAL_SHAPES.length] : sel;
}

function advanceWorld() {
  // Instant zero-allocation pointer swap: next & afterNext are ALREADY pre-generated & GPU-warmed!
  currentWorldIdx = nextWorldIdx;
  nextWorldIdx = afterNextWorldIdx;
  currentShapeIdx = (currentShapeIdx + 1) % PORTAL_SHAPES.length;
  cycleT = cycleT - Math.floor(cycleT);

  currentVariation = nextVariation;
  nextVariation = afterNextVariation;
  // Defer picking & warming the new afterNext world to a quiet frame (never on the crossing frame!)
  pendingPrepareAfterNext = true;

  // Shift offset chain continuously: camera starts next leg at the exact spot it exited the portal
  prevOffsetX = portalOffsetX;
  prevOffsetY = portalOffsetY;
  portalOffsetX = futureOffsetX;
  portalOffsetY = futureOffsetY;
  const nxt = sampleOffset(portalOffsetX);
  futureOffsetX = nxt.x;
  futureOffsetY = nxt.y;

  audio.triggerCrossing();
}

function triggerNextPortalNow() {
  if (cycleT < 0.42) {
    cycleT = 0.42;
  } else {
    advanceWorld();
    cycleT = 0.45;
  }
}

function randomizeCurrentWorldVariables() {
  const curName = resolveCurrentWorldName();
  currentVariation = pickVariation(curName, currentVariation.paletteIdx, lastDistByWorld[curName] ?? -1);
  lastDistByWorld[curName] = currentVariation.distIdx;
  worlds.byName[curName].applyVariation(currentVariation);
}

// Hotkeys (must register before keysHelp())
addKey("KeyN", "randomize current world variables", () => randomizeCurrentWorldVariables());
addKey("KeyM", "toggle sound", () => {
  const next = audio.toggle();
  params.sound.set(next);
});

// GUI
const gui = new GUI(setDay(), document.querySelector("#gui-container"), { expanded: false });
gui.addSelect("World", params.scene, [
  ["auto", "Auto Cycle"],
  ["space", "Space"],
  ["water", "Water"],
  ["spires", "Cloud Spires"],
  ["clouds", "Clouds"],
  ["peaks", "Mountain Peaks"],
  ["blocks", "Abstract Blocks"],
  ["dunes", "Desert Dunes"],
  ["crystal", "Crystal Cavern"],
  ["volcanic", "Volcanic Rift"],
  ["grid", "Mirror Light Grid"],
], { randomizable: false });
gui.addCheckbox("Portals", params.portals, { randomizable: false });
gui.addSelect("Portal Shape", params.shape, [
  ["auto", "Auto Cycle"],
  ["circle", "Circle"],
  ["square", "Square"],
  ["triangle", "Triangle"],
  ["monolith", "Monolith Slit"],
]);
gui.addSlider("Speed", params.speed, 0.3, 2.5, 0.05);
gui.addSlider("Cadence (s)", params.cadence, 4.0, 16.0, 0.5);
gui.addSlider("Bloom", params.bloom, 0.0, 1.5, 0.02);
gui.addSlider("Warp Blur", params.radialBlur, 0.0, 0.8, 0.02);
gui.addSlider("Glow Lines (Blocks)", params.glowLines, 0.0, 3.0, 0.05);
gui.addCheckbox("Sound", params.sound, { randomizable: false });
gui.addButton("Open Next Portal", () => triggerNextPortalNow());
gui.addSeparator();
gui.addText(keysHelp());
showHint(
  "Hold click to warp · R random world · N new variation · M sound",
  "Hold to warp · tap {randomize} for a new world",
);
gui.show();

onResize((w, h, dpr) => {
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  post.setSize(w, h, dpr);
  portalSystem.setSize(w, h, dpr);
});

onRandomize(() => {
  const curIdxBefore = ACTIVE_WORLDS.indexOf(resolveCurrentWorldName());
  currentWorldIdx = pickDistinctWorldIdx(curIdxBefore >= 0 ? curIdxBefore : currentWorldIdx, -1);
  if (params.scene() !== "auto") {
    params.scene.set(ACTIVE_WORLDS[currentWorldIdx]);
  }
  nextWorldIdx = pickDistinctWorldIdx(currentWorldIdx, -1);
  afterNextWorldIdx = pickDistinctWorldIdx(currentWorldIdx, nextWorldIdx);
  currentShapeIdx = Math.floor(Math.random() * PORTAL_SHAPES.length);

  const curName = resolveCurrentWorldName();
  const nxtName = resolveNextWorldName();
  const afterName = ACTIVE_WORLDS[afterNextWorldIdx];
  currentVariation = pickVariation(curName, currentVariation.paletteIdx, lastDistByWorld[curName] ?? -1);
  lastDistByWorld[curName] = currentVariation.distIdx;
  nextVariation = pickVariation(nxtName, currentVariation.paletteIdx, lastDistByWorld[nxtName] ?? -1);
  lastDistByWorld[nxtName] = nextVariation.distIdx;
  afterNextVariation = pickVariation(afterName, nextVariation.paletteIdx, lastDistByWorld[afterName] ?? -1);
  lastDistByWorld[afterName] = afterNextVariation.distIdx;
  worlds.byName[curName].applyVariation(currentVariation);
  worlds.byName[nxtName].applyVariation(nextVariation);
  worlds.byName[afterName].applyVariation(afterNextVariation);
  pendingPrepareAfterNext = false;

  const o1 = sampleOffset(0);
  const o2 = sampleOffset(o1.x);
  portalOffsetX = o1.x;
  portalOffsetY = o1.y;
  futureOffsetX = o2.x;
  futureOffsetY = o2.y;
  cycleT = 0.42;
});

applyUrlState();

const qs = new URLSearchParams(window.location.search);
const freezeCycle = qs.has("freeze");
if (qs.has("cycleT")) {
  const v = parseFloat(qs.get("cycleT"));
  if (Number.isFinite(v)) cycleT = Maf.clamp(v, 0, 0.999);
}
if (qs.has("palette") || qs.has("dist") || qs.has("scene")) {
  const curName = resolveCurrentWorldName();
  const nxtName = resolveNextWorldName();
  const pIdx = qs.has("palette") ? ((parseInt(qs.get("palette"), 10) || 0) % PALETTES.length + PALETTES.length) % PALETTES.length : currentVariation.paletteIdx;
  const dists = WORLD_DISTRIBUTIONS[curName] || [{}];
  const dIdx = qs.has("dist") ? ((parseInt(qs.get("dist"), 10) || 0) % dists.length + dists.length) % dists.length : 0;
  currentVariation = { paletteIdx: pIdx, palette: paletteToColors(PALETTES[pIdx]), distIdx: dIdx, dist: dists[dIdx] };
  nextVariation = pickVariation(nxtName, pIdx, -1);
  worlds.byName[curName].applyVariation(currentVariation);
  worlds.byName[nxtName].applyVariation(nextVariation);
}

{
  const dpr = renderer.getPixelRatio();
  const size = new Vector2();
  renderer.getSize(size);
  post.setSize(size.x, size.y, dpr);
  portalSystem.setSize(size.x, size.y, dpr);
}

// Compiles every program of a world (hidden objects included) in parallel, then draws it once into a 1x1 scissor.
function compileWorld(w) {
  const hidden = [];
  const scenes = [w.scene, ...(w.extraScenes || [])];
  for (const sc of scenes) sc.traverse((o) => { if (!o.visible) { hidden.push(o); o.visible = true; } });
  const prevT = renderer.getRenderTarget();
  renderer.setRenderTarget(post.rtNext);
  const pending = scenes.map((sc) => renderer.compileAsync(sc, camera));
  renderer.setRenderTarget(prevT);
  for (const o of hidden) o.visible = false;
  return Promise.all(pending).then(() => {
    const prev = renderer.getRenderTarget();
    post.rtNext.scissor.set(0, 0, 1, 1);
    post.rtNext.scissorTest = true;
    renderer.setRenderTarget(post.rtNext);
    // The late scene samples a target's depth texture, so it isn't drawn into a target here (feedback loop)
    for (const sc of scenes) if (sc !== w.lateScene) renderer.render(sc, camera);
    post.rtNext.scissorTest = false;
    renderer.setRenderTarget(prev);
    readyWorlds.add(w.name);
  });
}

{
  // The first two worlds hold the loader; the rest compile in the background, the one after next first
  const firstNames = [resolveCurrentWorldName(), resolveNextWorldName()];
  const restNames = [ACTIVE_WORLDS[afterNextWorldIdx], ...WORLD_ORDER].filter((n, i, a) => a.indexOf(n) === i && !firstNames.includes(n));
  portalSystem.attachTo(worlds.byName[firstNames[0]].scene);
  let done = 0;
  await Promise.all(firstNames.map((n) => compileWorld(worlds.byName[n]).then(() => load.compile.set(++done / firstNames.length))));
  restNames.reduce((chain, n) => chain.then(() => compileWorld(worlds.byName[n])), Promise.resolve());
}
load.compile.done();

function stepFrame(time, dt) {
  const wantSound = !!params.sound();
  if (wantSound !== audio.isEnabled()) audio.setEnabled(wantSound);

  // While paused (dt 0) the camera holds still: no boost or pointer easing
  const boostTarget = pointerBoost ? 1 : 0;
  boostSmooth += (boostTarget - boostSmooth) * Math.min(1, dt * 6.0);
  pointerSmooth.lerp(pointer, Math.min(1, dt * 4.5));

  const speedParam = params.speed();
  const cadenceParam = Math.max(3.5, params.cadence());
  const effectiveSpeed = speedParam * (1.0 + boostSmooth * 1.35);

  const portalsEnabled = !!params.portals();
  const legDist = cadenceParam * 36.0;

  if (dt > 0 && !freezeCycle) {
    const stepZ = dt * 36.0 * effectiveSpeed;
    travelZ += stepZ;
    if (portalsEnabled) {
      cycleT += stepZ / legDist;
    } else {
      cycleT = 0.25;
    }
  }

  // Trigger 100% seamless swap when portal reaches the camera plane (cycleT >= 1.0)
  if (portalsEnabled && cycleT >= 1.0) {
    advanceWorld();
  }

  const openStart = 0.16;
  const openProgress = portalsEnabled && cycleT >= openStart ? Maf.clamp((cycleT - openStart) / (1.0 - openStart), 0, 1) : 0;

  // Quiet-frame lookahead pre-generation: while flying in the current world before the portal opens,
  // prepare the "after-next" world (2 steps ahead) and do a 1x1-scissored GPU warmup so crossing has ZERO hitch!
  if (openProgress < 0.18) {
    if (pendingPrepareAfterNext && cycleT > 0.04) {
      pendingPrepareAfterNext = false;
      afterNextWorldIdx = pickDistinctWorldIdx(currentWorldIdx, nextWorldIdx);
      const afterName = ACTIVE_WORLDS[afterNextWorldIdx];
      afterNextVariation = pickVariation(afterName, nextVariation.paletteIdx, lastDistByWorld[afterName] ?? -1);
      lastDistByWorld[afterName] = afterNextVariation.distIdx;
      const afterWorld = worlds.byName[afterName];
      afterWorld.applyVariation(afterNextVariation);
      pendingWarmupWorld = afterWorld;
    } else if (pendingWarmupWorld) {
      // Spread GPU texture/uniform warmup onto the next quiet frame with a 1x1 pixel scissor (<0.2ms!)
      const w = pendingWarmupWorld;
      pendingWarmupWorld = null;
      w.update({
        time,
        dt: 0,
        travelZ,
        speed: effectiveSpeed,
        boost: 0,
        portalPos: futurePortalPos,
        portalOpen: 0.0,
        camPos: camera.position,
      });
      const prevT = renderer.getRenderTarget();
      post.rtNext.scissor.set(0, 0, 1, 1);
      post.rtNext.scissorTest = true;
      renderer.setRenderTarget(post.rtNext);
      renderer.render(w.scene, camera);
      post.rtNext.scissorTest = false;
      renderer.setRenderTarget(prevT);
    }
  }

  // Keep generating fresh 3D fluid nebulas gently in the background ONLY when not dual-rendering a portal
  if (openProgress < 0.22 && !pendingPrepareAfterNext && !pendingWarmupWorld) {
    nebula.stepBackground(renderer, worlds.byName.space.getActiveNebulaTexture());
  }

  // Portal stays 100% stationary at a fixed 3D point in world space (d(portalZ)/dt == d(travelZ)/dt) until we fly through it!
  const portalZ = openProgress > 0 ? (-0.65 - (1.0 - cycleT) * legDist) : (-0.65 - legDist);

  const curName = resolveCurrentWorldName();
  const nxtName = resolveNextWorldName();
  const curWorld = worlds.byName[curName] || worlds.list[0];
  const nxtWorld = worlds.byName[nxtName] || worlds.list[1];
  const shapeName = resolveShapeName();

  // Smooth C1-continuous S-curve from prevOffset (at cycleT=0) -> portalOffset (at cycleT=1)
  const steer = cycleT * cycleT * (3.0 - 2.0 * cycleT);
  const baseX = Maf.lerp(prevOffsetX, portalOffsetX, steer);
  const baseY = Maf.lerp(prevOffsetY, portalOffsetY, steer);

  // Sway & banking envelope is 0 at BOTH cycleT=0 and cycleT=1 so crossing has zero angle/pos jump
  const swayEnv = Maf.smoothStep(0.0, 0.22, cycleT) * (1.0 - Maf.smoothStep(0.76, 0.98, cycleT));
  const swayX = (Math.sin(time * 0.55) * 1.1 + pointerSmooth.x * 2.2) * swayEnv;
  const swayY = (Math.cos(time * 0.42) * 0.55 + pointerSmooth.y * 1.4) * swayEnv;

  camera.position.set(baseX + swayX, baseY + swayY, 0);
  portalWorldPos.set(portalOffsetX, portalOffsetY, portalZ);
  // Match exact z = -290.0 that the next world will receive at cycleT = 0 after crossing
  futurePortalPos.set(futureOffsetX, futureOffsetY, -290.0);

  // Look ahead smoothly along the S-curve; dead-straight through portal at cycleT=0 and cycleT=1
  const lookAheadX = baseX + (portalOffsetX - prevOffsetX) * 0.18 * swayEnv + Math.sin(time * 0.4) * 1.4 * swayEnv;
  const lookAheadY = baseY + (portalOffsetY - prevOffsetY) * 0.12 * swayEnv + Math.cos(time * 0.35) * 0.45 * swayEnv;
  camera.lookAt(lookAheadX, lookAheadY, -60);

  // Banking roll also smoothly returns to 0 at portal entry/exit
  const bankAngle = (-(portalOffsetX - prevOffsetX) * 0.012 - pointerSmooth.x * 0.08) * swayEnv;
  camera.rotation.z += bankAngle;

  // Continuous FOV across crossings (only widens smoothly on warp boost)
  const targetFov = 62 + boostSmooth * 18;
  if (Math.abs(camera.fov - targetFov) > 0.05) {
    camera.fov = targetFov;
    camera.updateProjectionMatrix();
  }

  // Project portal position to normalized screen space for radial motion blur center
  projScratch.copy(portalWorldPos).project(camera);
  portalScreenPos.set(
    Maf.clamp(projScratch.x * 0.5 + 0.5, 0.15, 0.85),
    Maf.clamp(projScratch.y * 0.5 + 0.5, 0.15, 0.85),
  );

  // Attach & update portal geometry BEFORE curWorld.update so planar reflection FBOs (Grid & Water) reflect all portal elements!
  const renderNext = openProgress >= 0.22 && nxtWorld !== curWorld;
  portalSystem.attachTo(curWorld.scene);
  portalSystem.update({
    time,
    shapeName,
    openProgress,
    position: portalWorldPos,
    rotationY: 0,
    rotationZ: 0,
    nextTexture: renderNext ? post.rtNext.texture : post.rtMain.texture,
    baseScale: 16.0,
    palette: nextVariation.palette,
    targetWidth: post.rtMain.width,
    targetHeight: post.rtMain.height,
    camPos: camera.position,
  });

  // Responsive portal illumination intensity: surges on ignition flare and stays luminous while open
  const portalIgnite = Math.sin(Maf.clamp((openProgress - 0.12) / 0.28, 0, 1) * Math.PI);
  const portalLight = openProgress > 0.002 ? Maf.smoothStep(0.0, 0.20, openProgress) * (1.0 + 1.15 * portalIgnite) : 0.0;

  const baseCtx = {
    time,
    dt,
    travelZ,
    speed: effectiveSpeed,
    boost: boostSmooth,
    portalPos: portalWorldPos,
    portalOpen: portalLight,
    portalColor: nextVariation.palette.accent,
    camPos: camera.position,
    camera,
    renderer,
    portalSystem,
    nextScene: renderNext ? nxtWorld.scene : null,
    isPreview: false,
    previewOpen: 0,
    target: { width: post.rtMain.width, height: post.rtMain.height, scissor: null },
  };

  // Update next world FIRST (only once the closed energy veil starts revealing it, uOpen >= 0.22)
  // so reflective current worlds (Grid / Water) can render nxtWorld from reflCamera for optically exact through-portal reflections!
  let nextScissor = null;
  if (renderNext) {
    // Compute exact per-shape 2D pixel scissor box around the portal in rtNext so pixels outside the portal do ZERO shading!
    const pZ = -portalWorldPos.z;
    if (pZ > 4.0) {
      const halfH = Math.tan((camera.fov * Math.PI) / 360.0) * pZ;
      const halfW = halfH * camera.aspect;
      // Tight per-shape bounding half-extents in local coords + small refraction margin
      const radX = shapeName === "monolith" ? 16.0 * 0.44 : (shapeName === "square" ? 16.0 * 0.96 : 16.0 * 1.08);
      const radY = shapeName === "monolith" ? 16.0 * 1.44 : (shapeName === "square" ? 16.0 * 0.96 : 16.0 * 1.08);
      const dx = portalWorldPos.x - camera.position.x;
      const dy = portalWorldPos.y - camera.position.y;
      const ndcMinX = (dx - radX) / halfW;
      const ndcMaxX = (dx + radX) / halfW;
      const ndcMinY = (dy - radY) / halfH;
      const ndcMaxY = (dy + radY) / halfH;
      const pad = 0.032;
      const u0 = Maf.clamp((ndcMinX * 0.5 + 0.5) - pad, 0, 1);
      const u1 = Maf.clamp((ndcMaxX * 0.5 + 0.5) + pad, 0, 1);
      const v0 = Maf.clamp((ndcMinY * 0.5 + 0.5) - pad, 0, 1);
      const v1 = Maf.clamp((ndcMaxY * 0.5 + 0.5) + pad, 0, 1);
      if (u1 - u0 < 0.98 || v1 - v0 < 0.98) {
        const rw = post.rtNext.width;
        const rh = post.rtNext.height;
        nextScissor = {
          x: Math.floor(u0 * rw),
          y: Math.floor(v0 * rh),
          w: Math.max(2, Math.ceil((u1 - u0) * rw)),
          h: Math.max(2, Math.ceil((v1 - v0) * rh)),
        };
      }
    }
    nxtWorld.update({
      ...baseCtx,
      portalPos: futurePortalPos,
      portalOpen: 0.0,
      nextScene: null,
      isPreview: true,
      target: { width: post.rtNext.width, height: post.rtNext.height, scissor: nextScissor },
      previewOpen: openProgress,
    });
  }

  // Update active world (runs planar reflection passes using updated portal & nxtWorld.scene!)
  curWorld.update(baseCtx);

  // Update procedural WebAudio
  audio.update({
    worldName: curName,
    boost: boostSmooth,
    openProgress,
  });

  // Continuous post-processing (zero artificial flash hiding the transition!)
  // Radial motion blur only while warping
  const radialBlur = params.radialBlur() * boostSmooth * 2.45;
  const chroma = 0.0006 + boostSmooth * 0.0055;

  post.render({
    currentScene: curWorld.scene,
    nextScene: renderNext ? nxtWorld.scene : null,
    renderNext,
    nextScissor,
    camera,
    portalScreenPos,
    radialBlur,
    chroma,
    bloomStrength: params.bloom(),
    flash: 0.0,
    time,
    currentLate: curWorld.lateScene || null,
    currentOverlay: curWorld.overlayScene || null,
    nextOverlay: renderNext ? nxtWorld.overlayScene || null : null,
    nextLate: renderNext ? nxtWorld.lateScene || null : null,
    grade: blendGrade(curName, nxtName, portalsEnabled && nxtWorld !== curWorld ? Maf.smoothStep(0.84, 0.99, cycleT) : 0),
  });
}

window.app = {
  canvas: renderer.domElement,
  renderer,
  camera,
  params,
  worlds,
  portalSystem,
  post,
  stepFrame,
  setState({ scene, next, shape, t }) {
    if (scene) params.scene.set(scene);
    if (next) {
      const idx = ACTIVE_WORLDS.indexOf(next);
      if (idx >= 0) {
        nextWorldIdx = idx;
        if (scene && scene !== "auto") {
          const cIdx = ACTIVE_WORLDS.indexOf(scene);
          if (cIdx >= 0) currentWorldIdx = cIdx;
          params.scene.set("auto");
        }
      }
    }
    if (shape) params.shape.set(shape);
    if (typeof t === "number") cycleT = t;
  },
};

render(({ time, dt }) => {
  stepFrame(time, dt);
});
