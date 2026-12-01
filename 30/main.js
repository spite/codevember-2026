// Day 30, Dissolve: an SDF sculpture eroded in a worker into dry ash that a smoke grid (fluid.js) carries to the floor.
import {
  fromDefaults,
  renderer,
  camera,
  controls,
  render,
  onResize,
  onRandomize,
  applyUrlState,
  keysHelp,
  setDay,
  showHint,
  loadingStep,
  addKey,
  addActionButton,
  showSoundHint,
  onPause,
  randomize,
  loadSeed,
  setPixelRatioScale,
} from "common";
import { getSeed } from "modules/random.js";
import { GUI } from "guspira";
import {
  Scene,
  Mesh,
  Vector2,
  Vector3,
  Matrix4,
  Plane,
  Raycaster,
  BufferGeometry,
  BoxGeometry,
  Float32BufferAttribute,
  Color,
} from "three";
import { Pipeline } from "modules/pipeline/Pipeline.js";
import { createStudioEnvironmentAsync, applyEnvironment } from "modules/pipeline/studio.js";
import { globalUniforms } from "modules/pipeline/uniforms.js";
import { createAutoChange } from "modules/autoChange.js";
import { SHAPE_NAMES } from "./shapes.js";
import {
  FLOOR_Y,
  PALETTES,
  PALETTE_NAMES,
  CONFETTI_NAMES,
  setConfettiPalette,
  createSculptureMaterial,
  createBackdropMaterial,
  fieldUniforms,
} from "./sculpture.js";
import { createVolumeSystem } from "./volume.js";
import { createFluidSolver } from "./fluid.js";
import { createAshSystem } from "./ash.js";
import { HazePass, FadeInPass } from "./haze.js";
import { createSound } from "./sound.js";

// Backdrop albedo (rim, plus a pool under the piece and its drift), env bake, and the grade per studio.
const STUDIOS = {
  dark: {
    background: "#1c1a19",
    albedo: [0.0035, 0.0034, 0.0036],
    pool: [0.052, 0.049, 0.046],
    poolFalloff: 0.42,
    specular: 0.15,
    exposure: 1.05,
    bloom: 0.14,
    vignette: 0.55,
    env: { keyIntensity: 9.5, keySize: 0.46, fill: 0.26, fillColor: 0x9cb4d4, tint: 0xfff5ea, floor: 0.05, wall: 0.035, ceiling: 0.01 },
  },
  light: {
    background: "#a49d94",
    albedo: [0.36, 0.345, 0.32],
    pool: [0.05, 0.048, 0.045],
    poolFalloff: 0.08,
    specular: 1,
    exposure: 0.74,
    bloom: 0.08,
    vignette: 0.3,
    env: { keyIntensity: 8, keySize: 0.52, fill: 0.3, fillColor: 0xe4e9ef, tint: 0xfff3e4, floor: 0.32, wall: 0.36, ceiling: 0.02 },
  },
};
const STUDIO_NAMES = Object.keys(STUDIOS);
const KEY_DIRECTION = new Vector3(-0.62, 0.84, 0.44);
const IGNITE_MODES = ["windward", "bottom", "top", "center", "organic"];
const LAYER_MODES = ["none", "strata", "confetti"];
const mobile = /Mobi|Android|iPhone|iPad/.test(navigator.userAgent) || matchMedia("(pointer: coarse)").matches;
// Phones with little memory or few cores start on the low tier.
const lowEnd = mobile && ((navigator.deviceMemory ?? 8) <= 4 || (navigator.hardwareConcurrency ?? 8) <= 4);
// Per shape: its fixed dissolve mode, the share of the wind it gets, and how far down its surface flakes launch.
const SHAPE_TRAITS = { crystal: { ignite: "top", wind: 0.3, launchDown: 0.8 } };
const NO_TRAITS = { ignite: null, wind: 1, launchDown: 0 };

const defaults = {
  shape: "gyroid",
  palette: "alabaster",
  layers: "none",
  confetti: "fiesta",
  ignite: "windward",
  dissolve: 0.0,
  autoDissolve: true,
  speed: 1.0,
  wind: 0.55,
  windAngle: 15,
  turbulence: 1.15,
  gravity: 1.0,
  brushSize: 0.42,
  ashSize: 1.0,
  spin: 0.14,
  auto: true,
  autoTime: 20,
  studio: "dark",
};
const params = fromDefaults(defaults);

const load = {
  studio: loadingStep(1, "Lighting the studio…"),
  shape: loadingStep(2, "Sculpting the volume…"),
  sound: loadingStep(1, "Loading sounds…"),
  compile: loadingStep(5, "Compiling shaders…"),
};

// Created once the wind grid exists.
let haze = null;
let fadeIn = null;
// Empty studio while a new piece is built, then the piece's fade-in over it.
const fadeAmount = () => (cycle.phase === "build" ? -1 : cycle.phase === "enter" ? cycle.appear : 1);

const pipeline = new Pipeline(renderer, {
  quality: lowEnd ? "low" : "auto",
  background: STUDIOS.dark.background,
  exposure: STUDIOS.dark.exposure,
  bloomStrength: STUDIOS.dark.bloom,
  bloomRadius: 0.72,
  vignette: STUDIOS.dark.vignette,
  grain: 0.024,
  shadow: { autoFit: true, denoise: true },
  depthPrepass: true,
  composite: (hdr, opts) => {
    const h = haze ? haze.render(hdr, opts) : hdr;
    return fadeIn ? fadeIn.render(h, opts, fadeAmount()) : h;
  },
});

// The erosion runs on the same coarse grid on every tier, so a piece dissolves alike everywhere; hiRes is the bake
// of the untouched shape the sculpture shader marches.
const VOL_OPTS = { G: 48, hiRes: { low: 64, medium: 96, high: 128, capture: 160 }[pipeline.quality] ?? 128 };

const ASH_DIMS = {
  low: { texW: 256, texH: 128 },
  medium: { texW: 256, texH: 256 },
  high: { texW: 512, texH: 256 },
  capture: { texW: 512, texH: 384 },
}[pipeline.quality] ?? { texW: 512, texH: 256 };

// Both studios bake up front (one small cube each), so a switch only eases between them.
const studioEnvs = {};
const studio = load.studio.track(
  Promise.all(
    STUDIO_NAMES.map(async (name) => {
      studioEnvs[name] = await createStudioEnvironmentAsync(renderer, { ...STUDIOS[name].env, keyDirection: KEY_DIRECTION, apply: false });
    }),
  ),
);

const sound = createSound({ onProgress: load.sound.set });
const soundButton = addActionButton("../assets/sound.svg", "Sound", () => toggleSound());
function toggleSound() {
  sound.setEnabled(!sound.enabled);
  soundButton.querySelector("img").src = `../assets/${sound.enabled ? "sound" : "sound-off"}.svg`;
  soundButton.title = sound.enabled ? "Sound on" : "Sound off";
}
// Sounds freeze with the animation.
onPause((running) => sound.setPaused(!running));

// Piece lifecycle: hold → dissolving → settle → heap; a change then runs sweep → build (hidden) → enter → hold.
const cycle = { phase: "hold", t: 0, appear: 1, boost: 1, sweepDir: new Vector3(1, 0, 0), shownAtSweep: 0 };
// The pending change ({ kind: "random" | "seed" | "replay", seed, look, done }) and one asked for after its swap.
let request = null;
let queued = null;
// Cycle time of the last grain-count readback (pollGrains).
let grainsAskedAt = -Infinity;
let dissolveLevel = 0;
let gustPulse = 0;
let seedOffset = 0;
let currentShapeKey = "";
// The seed the piece on show was built from; getSeed() can run ahead of it during a change.
let shownSeed = getSeed();
let traits = NO_TRAITS;

const volume = createVolumeSystem({ renderer, ...VOL_OPTS });
// Below this fraction of its solid nodes, a piece counts as gone.
const SOLID_GONE = 0.001;
const fluid = createFluidSolver(renderer, volume, pipeline.quality);
// The live solid's uniforms, shared by the sculpture's march and the grains.
const field = fieldUniforms();
field.tVolume.value = volume.texture;
field.tNear.value = volume.nearTexture;
field.uBoxMin.value = volume.box.min;
const ash = createAshSystem(renderer, fluid, volume, { ...ASH_DIMS, field });
haze = new HazePass(renderer, fluid, pipeline.quality);
fadeIn = new FadeInPass(renderer);

function triggerGust(strength = 1.65) {
  gustPulse = Math.max(gustPulse, strength);
  sound.whoosh("gust", strength);
}

// Timings (scene seconds) of the change cycle.
const HOLD = 0.8;
const ENTER = 1.1;
const FAST_DISSOLVE = 2.6;
const DISSOLVE_RATE = 0.095;
const SWEEP_RAMP = 1.3;
const STRAGGLER_FADE = 0.5;
// With auto change on, the settled heap shows this long before the sweep.
const HEAP_BEAT = 2;
// Timings of a requested change after the dissolve; recordings tighten them through app.pace.
const pace = { settle: 1.5, heap: 0.5, fadeAfter: 2.4 };
const changing = () => request !== null || changing.inCycle();
changing.inCycle = () => ["sweep", "build", "enter"].includes(cycle.phase);

// Every change of piece goes through here; the randomize itself waits for the swap.
function requestChange(r) {
  if (cycle.phase === "build" || cycle.phase === "enter") {
    // After the swap: the next change starts once the new piece is fully in.
    if (!queued || queued.kind === "replay") queued = r;
    return r.done;
  }
  if (!request) request = r;
  else if (request.kind === "replay" && r.kind !== "replay") request = { ...r, done: request.done, resolve: request.resolve };
  else if (r.kind === "seed") Object.assign(request, { kind: "seed", seed: r.seed });
  if (!params.autoDissolve()) params.autoDissolve.set(true);
  return request.done;
}
function changeRequest(kind, extra = {}) {
  const r = { kind, ...extra };
  r.done = new Promise((resolve) => (r.resolve = resolve));
  return requestChange(r);
}

function replay() {
  // An intact piece just starts dissolving; otherwise the dust is cleared and the same piece comes back.
  if (!request && cycle.phase === "hold") {
    cycle.t = HOLD;
    if (!params.autoDissolve()) params.autoDissolve.set(true);
    return;
  }
  changeRequest("replay");
}

addKey("KeyG", "blow a gust", () => triggerGust(1.8));
addKey("KeyD", "replay the dissolve", () => replay());
addKey("KeyM", "toggle sound", () => toggleSound());

const gui = new GUI(setDay(), document.querySelector("#gui-container"), { expanded: false });
gui.addSelect("Studio", params.studio, STUDIO_NAMES, { randomizable: false });
gui.addSelect("Shape", params.shape, SHAPE_NAMES);
gui.addSelect("Material", params.palette, PALETTE_NAMES);
const layersControl = gui.addSelect("Color layers", params.layers, LAYER_MODES, {
  title: "Sediment strata, or confetti packed inside a plain shell (flakes take the colour they came from).",
});
gui.addSelect("Confetti", params.confetti, CONFETTI_NAMES, { randomizable: false, title: "Colours packed inside the piece in confetti mode." });
// One draw picks both, so the seeded sequence keeps its length: confetti about one piece in two, strata one in ten.
layersControl.randomize = () => {
  const r = Math.random();
  params.layers.set(r < 0.5 ? "confetti" : r < 0.6 ? "strata" : "none");
  params.confetti.set(CONFETTI_NAMES[Math.floor(((r * 37.3) % 1) * CONFETTI_NAMES.length)]);
};
gui.addSelect("Dissolve mode", params.ignite, IGNITE_MODES);
gui.addSlider("Dissolve", params.dissolve, 0, 1, 0.005, {
  randomizable: false,
  title: "Manual volumetric dissolve progress (drag to carve manually).",
});
gui.addCheckbox("Auto dissolve", params.autoDissolve, { randomizable: false });
gui.addSlider("Speed", params.speed, 0.2, 2.5, 0.05, { randomizable: false });
const windControl = gui.addSlider("Wind", params.wind, 0, 2.0, 0.02, {
  title: "Prevailing wind speed.",
});
windControl.randomize = () => params.wind.set(Math.round((0.35 + Math.random() * 0.4) * 50) / 50);
gui.addSlider("Wind angle", params.windAngle, -180, 180, 1, { randomizable: false });
gui.addSlider("Vorticity", params.turbulence, 0, 2.0, 0.02, {
  title: "Vorticity confinement strength for rolling eddies and wakes.",
});
const gravityControl = gui.addSlider("Gravity", params.gravity, 0, 2, 0.02, { title: "How fast ash settles; light gravity keeps fine dust hanging." });
// Mostly near 1, about one piece in four clearly lighter, so its dust hangs in the air for longer.
gravityControl.randomize = () => {
  const r = Math.random();
  params.gravity.set(Math.round((r < 0.74 ? 0.88 + (r / 0.74) * 0.24 : 0.3 + ((r - 0.74) / 0.26) * 0.3) * 50) / 50);
};
gui.addSlider("Dust brush", params.brushSize, 0.15, 0.85, 0.02, {
  randomizable: false,
  title: "Radius of the interactive mouse dusting brush.",
});
gui.addSlider("Ash size", params.ashSize, 0.4, 2.0, 0.02, { randomizable: false });
gui.addSlider("Spin", params.spin, 0, 0.8, 0.01, { randomizable: false });
gui.addButton("Gust (G)", () => triggerGust(1.85));
gui.addButton("Replay (D)", () => replay());
const autoChange = createAutoChange({
  enabled: params.auto,
  every: params.autoTime,
  gui,
  min: 14,
  max: 60,
  // Not while the dust settles or before the heap has had its beat.
  ready: () => !changing() && cycle.phase !== "settle" && !(cycle.phase === "heap" && cycle.t < HEAP_BEAT),
  onChange: () => changeRequest("random"),
});
pipeline.addGUI(gui);
gui.addSeparator();
gui.addText(keysHelp());
showHint(
  "Move the mouse over the shape to dissolve it · drag to orbit · G for a gust · R for a new shape",
  "Drag your finger across the shape to dissolve it · drag around it to orbit · tap {randomize} for a new shape",
);
showSoundHint(() => !sound.running);
gui.show();

let lastObservedDissolveParam = params.dissolve();

const scene = new Scene();

function makeCyc() {
  const segsX = 32;
  const segsZ = 40;
  const halfW = 30;
  const zFront = 10;
  const zCurve = -4.2;
  const radius = 5.5;
  const wallH = 20;

  const positions = [];
  const normals = [];
  const indices = [];

  for (let iz = 0; iz <= segsZ; iz++) {
    const t = iz / segsZ;
    let y, z, ny, nz;
    if (t < 0.52) {
      const f = t / 0.52;
      z = zFront + (zCurve - zFront) * f;
      y = FLOOR_Y;
      ny = 1;
      nz = 0;
    } else if (t < 0.82) {
      const a = ((t - 0.52) / 0.3) * (Math.PI * 0.5);
      z = zCurve - Math.sin(a) * radius;
      y = FLOOR_Y + (1 - Math.cos(a)) * radius;
      ny = Math.cos(a);
      nz = Math.sin(a);
    } else {
      const f = (t - 0.82) / 0.18;
      z = zCurve - radius;
      y = FLOOR_Y + radius + f * wallH;
      ny = 0;
      nz = 1;
    }
    for (let ix = 0; ix <= segsX; ix++) {
      const x = -halfW + (ix / segsX) * (halfW * 2);
      positions.push(x, y, z);
      normals.push(0, ny, nz);
    }
  }

  const row = segsX + 1;
  for (let iz = 0; iz < segsZ; iz++) {
    for (let ix = 0; ix < segsX; ix++) {
      const a = iz * row + ix;
      const b = a + 1;
      const c = a + row;
      const d = c + 1;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geo = new BufferGeometry();
  geo.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geo.setAttribute("normal", new Float32BufferAttribute(normals, 3));
  geo.setIndex(indices);
  return geo;
}

const backdropMat = createBackdropMaterial();
const cycMesh = new Mesh(makeCyc(), backdropMat);
cycMesh.receiveShadow = true;
cycMesh.userData.noShadow = true;
scene.add(cycMesh);

// Raymarched within the untouched piece's bounding box (sculpture.js), which is replaced on each build.
const sculptureMat = createSculptureMaterial({ steps: { low: 48, medium: 64 }[pipeline.quality] ?? 80, field });
const sculptureMesh = new Mesh(new BoxGeometry(), sculptureMat);
sculptureMesh.frustumCulled = false;
sculptureMesh.castShadow = true;
sculptureMesh.receiveShadow = true;
scene.add(sculptureMesh);
sculptureMat.userData.uniforms.uAabbMin.value = volume.aabb.min;
sculptureMat.userData.uniforms.uAabbMax.value = volume.aabb.max;

// Unit box corners of the proxy, refitted in place to the march bounds as the piece is eaten.
const unitBox = sculptureMesh.geometry.attributes.position.array.slice();
let proxyVersion = -1;
function fitProxy() {
  if (proxyVersion === volume.aabb.version) return;
  proxyVersion = volume.aabb.version;
  const { min, max } = volume.aabb;
  const pos = sculptureMesh.geometry.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    pos.setXYZ(
      i,
      min.x + (unitBox[i * 3] + 0.5) * (max.x - min.x),
      min.y + (unitBox[i * 3 + 1] + 0.5) * (max.y - min.y),
      min.z + (unitBox[i * 3 + 2] + 0.5) * (max.z - min.z),
    );
  }
  pos.needsUpdate = true;
  sculptureMesh.geometry.computeBoundingSphere();
  sculptureMesh.geometry.computeBoundingBox();
}

scene.add(ash.mesh);

async function rebuildShape(force = false, change = true, progress = null) {
  const name = params.shape();
  const seed = shownSeed;
  const key = `${name}:${seed}`;
  if (!force && key === currentShapeKey) return;
  currentShapeKey = key;

  // A new piece clears a manual Dissolve scrub.
  if (change) {
    params.dissolve.set(0);
    lastObservedDissolveParam = 0;
    params.autoDissolve.set(true);
  }

  const built = await volume.buildAsync({ name, key, count: ash.count }, progress);
  if (!built) return false;
  if (built.boundaryInside > 0) console.warn(`Dissolve: ${name} has ${built.boundaryInside} boundary voxels inside the solid`);

  traits = SHAPE_TRAITS[name] ?? NO_TRAITS;
  sculptureMat.userData.uniforms.tOrigHi.value = volume.origTexture;
  seedOffset = built.seedOffset;
  // Suzanne faces the camera in a slight 3/4 view by mid-dissolve; the other pieces keep their seeded turn.
  const toCamera = Math.atan2(camera.position.x - sculptureMesh.position.x, camera.position.z - sculptureMesh.position.z);
  sculptureMesh.rotation.set(0, name === "suzanne" ? toCamera + 0.35 - params.spin() * 4 : built.rotationY, 0);
  sculptureMesh.updateMatrixWorld(true);
  sculptureMat.userData.uniforms.uSeedOffset.value = seedOffset;
  ash.uniforms.uSeedOffset.value = seedOffset;

  const rad = (params.windAngle() * Math.PI) / 180;
  fluid.reset(new Vector3(Math.cos(rad), 0, Math.sin(rad)).normalize(), params.wind() * traits.wind);
  ash.uploadShape(built.origins, built.props, built.crumbCount, built.bigCount, sculptureMesh.matrixWorld);

  dissolveLevel = 0;
  gustPulse = 0;
  // A panel edit shows the new piece at once; a change's swap fades it in.
  if (cycle.phase !== "build") {
    setPhase("hold");
    showPieceNow();
    // A panel edit replaces the piece itself, so any change still pending is dropped.
    cancelPending();
  }
  return true;
}

// Palette colours and finish eased on wall-clock time, so edits show even while paused.
const easedColors = {
  base: new Color(PALETTES.alabaster.base),
  vein: new Color(PALETTES.alabaster.vein),
  ash: new Color(PALETTES.alabaster.ash),
  dry: new Color(PALETTES.alabaster.dry),
};
const targetColor = new Color();
const FINISH_KEYS = ["roughness", "metalness", "veinRoughness", "veinMetalness", "roughVar", "specular", "dryRoughness", "dryMetal", "drySpecular"];
const easedFinish = FINISH_KEYS.map((k) => PALETTES.alabaster[k]);
let easedAshSize = 0.015;

function applyPaletteImmediate(pal) {
  easedColors.base.set(pal.base);
  easedColors.vein.set(pal.vein);
  easedColors.ash.set(pal.ash);
  easedColors.dry.set(pal.dry);
  FINISH_KEYS.forEach((k, i) => (easedFinish[i] = pal[k]));
  syncMaterialColors();
}

function syncMaterialColors() {
  const su = sculptureMat.userData.uniforms;
  const f = easedFinish;
  su.uBaseColor.value.copy(easedColors.base);
  su.uVeinColor.value.copy(easedColors.vein);
  su.uAshColor.value.copy(easedColors.ash);
  su.uDryColor.value.copy(easedColors.dry);
  su.uDryFinish.value.set(f[6], f[7], f[8]);
  su.uBaseRoughness.value = f[0];
  su.uBaseMetalness.value = f[1];
  su.uVeinFinish.value.set(f[2], f[3]);
  su.uFinish.value.set(f[4], f[5]);

  const au = ash.uniforms;
  au.uAshColor.value.copy(easedColors.ash);
  haze.ashColor.copy(easedColors.ash);
}

// Cursor: dusts the piece, stirs the air and kicks up settled ash; a touch on the piece dusts instead of orbiting.
const raycaster = new Raycaster();
const pointerNDC = new Vector2();
const dragPlane = new Plane();
const floorPlane = new Plane(new Vector3(0, 1, 0), -FLOOR_Y);
const pointerPos = new Vector3(0, -100, 0);
const prevPointerPos = new Vector3(0, -100, 0);
const pointerVel = new Vector3();
const floorPtrPos = new Vector3(0, -100, 0);
const prevFloorPtrPos = new Vector3(0, -100, 0);
const floorPtrVel = new Vector3();
const localRayOrig = new Vector3(0, 0, 5);
const localRayDir = new Vector3(0, 0, -1);
const invSculptureMat = new Matrix4();
const _camDir = new Vector3();
const _hit = new Vector3();
let pointerStrength = 0;
let floorPtrStrength = 0;
let brushSpeed = 0;
let pointerDown = false;
let pointerValid = false;
let floorPtrValid = false;
let pointerActive = false;
let pointerMoved = false;
let pointerSince = 0;
let touchDusting = false;

function setPointer(e) {
  const rect = renderer.domElement.getBoundingClientRect();
  pointerNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointerNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  pointerActive = true;
  pointerMoved = true;
}

function rayToLocal() {
  raycaster.setFromCamera(pointerNDC, camera);
  invSculptureMat.copy(sculptureMesh.matrixWorld).invert();
  localRayOrig.copy(raycaster.ray.origin).applyMatrix4(invSculptureMat);
  localRayDir.copy(raycaster.ray.direction).transformDirection(invSculptureMat).normalize();
}

function endTouchDusting() {
  if (!touchDusting) return;
  touchDusting = false;
  controls.enabled = true;
}

// Capture phase, so it runs before OrbitControls' own pointerdown and can keep it out of a dusting drag.
renderer.domElement.addEventListener(
  "pointerdown",
  (e) => {
    pointerDown = true;
    pointerActive = false;
    if (e.pointerType === "mouse" || !e.isPrimary) return;
    setPointer(e);
    rayToLocal();
    if (sculptureMesh.visible && cycle.appear > 0.5 && volume.raycast(localRayOrig, localRayDir)) {
      touchDusting = true;
      controls.enabled = false;
      pointerValid = false;
      floorPtrValid = false;
    } else {
      pointerActive = false;
    }
  },
  { capture: true },
);
for (const type of ["pointerup", "pointercancel"]) {
  window.addEventListener(type, () => {
    pointerDown = false;
    if (touchDusting) pointerActive = false;
    endTouchDusting();
  });
}
renderer.domElement.addEventListener("pointerleave", () => {
  pointerValid = false;
  floorPtrValid = false;
  pointerActive = false;
});
renderer.domElement.addEventListener("pointermove", (e) => {
  if (pointerDown && !touchDusting) return;
  setPointer(e);
});

// Brush and floor-stir strength and velocity from how far the pointer moved since it was last tracked.
function trackPointer(dt) {
  pointerSince += dt;
  if (!pointerActive || !pointerMoved) return;
  pointerMoved = false;
  const k = Math.min(6, pointerSince * 60);
  pointerSince = 0;
  camera.getWorldDirection(_camDir);
  dragPlane.setFromNormalAndCoplanarPoint(_camDir.negate(), controls.target);
  raycaster.setFromCamera(pointerNDC, camera);
  if (raycaster.ray.intersectPlane(dragPlane, _hit)) {
    if (pointerValid) {
      pointerVel.subVectors(_hit, prevPointerPos).multiplyScalar(16 / Math.max(k, 0.25));
      const spd = pointerVel.length();
      if (spd > 7) pointerVel.multiplyScalar(7 / spd);
      pointerStrength = Math.min(1.8, pointerStrength + Math.min(1.1, spd * 0.4) * k);
      brushSpeed = Math.min(2.6, brushSpeed + Math.min(1.6, spd * 0.65) * k);
    }
    prevPointerPos.copy(_hit);
    pointerPos.copy(_hit);
    pointerValid = true;
  }
  // Where the cursor meets the floor, for stirring the settled ash.
  if (raycaster.ray.intersectPlane(floorPlane, _hit) && _hit.lengthSq() < 64) {
    if (floorPtrValid) {
      floorPtrVel.subVectors(_hit, prevFloorPtrPos).multiplyScalar(14 / Math.max(k, 0.25));
      const fSpd = floorPtrVel.length();
      if (fSpd > 7) floorPtrVel.multiplyScalar(7 / fSpd);
      floorPtrStrength = Math.min(2.0, floorPtrStrength + Math.min(1.2, fSpd * 0.45) * k);
    }
    prevFloorPtrPos.copy(_hit);
    floorPtrPos.copy(_hit);
    floorPtrValid = true;
  } else {
    floorPtrValid = false;
  }
}

controls.minDistance = 2.2;
controls.maxDistance = 11.5;
controls.maxPolarAngle = Math.PI * 0.51;
controls.enableDamping = true;
onResize((w, h, dpr) => pipeline.setSize(w, h, dpr));

// Render scale: high-DPR screens draw at most MAX_DPR device pixels per CSS pixel, and less if frames run slow.
const query = new URLSearchParams(location.search);
const deviceDpr = query.has("size") ? 1 : Math.min(window.devicePixelRatio, parseFloat(query.get("dpr")) || 2);
const MAX_DPR = { capture: Infinity, high: 1.5, medium: 1.25, low: 1 }[pipeline.quality] ?? 1.5;
const renderScale = {
  scale: Math.min(1, MAX_DPR / deviceDpr),
  // Recordings and fixed-size renders keep a fixed resolution.
  adaptive: !["capture", "size", "w", "dpr"].some((k) => query.has(k)),
  floor: Math.min(1, Math.max(0.75, deviceDpr * 0.5) / deviceDpr),
  gaps: [],
  last: 0,
  since: 0,
};
setPixelRatioScale(renderScale.scale);
// Steps the scale down (never up, so it can't oscillate) while the median frame stays under ~45 fps.
function adaptRenderScale(nowMs) {
  const r = renderScale;
  const gap = r.last ? nowMs - r.last : 0;
  r.last = nowMs;
  if (!r.adaptive || r.scale <= r.floor || document.hidden || gap <= 0 || gap > 250) return;
  r.since += gap;
  r.gaps.push(gap);
  if (r.gaps.length < 90) return;
  const sorted = r.gaps.sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1];
  r.gaps.length = 0;
  if (r.since < 3000 || median < 22) return;
  r.since = 0;
  r.scale = Math.max(r.floor, r.scale * 0.85);
  setPixelRatioScale(r.scale);
}

let initialized = false;
let swapping = false;
onRandomize(() => {
  if (!initialized || swapping) {
    gui.randomizeAll();
    return;
  }
  // From outside the change cycle (console randomize(), loadSeed()): this seed is replayed at the next swap.
  const before = params.$snapshot(params.$keys);
  gui.randomizeAll();
  params.$apply(before);
  changeRequest("seed", { seed: getSeed() });
});

let lastInput = performance.now();
for (const e of ["pointerdown", "wheel", "keydown"]) addEventListener(e, () => (lastInput = performance.now()), { capture: true, passive: true });
const idleFor = () => (pointerDown ? 0 : (performance.now() - lastInput) / 1000);

// R and the randomize button ask for a change instead of randomizing at once.
const typing = (el) => el && (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable);
addEventListener(
  "keydown",
  (e) => {
    if (e.code !== "KeyR" || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || typing(e.target)) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (!e.repeat) changeRequest("random");
  },
  { capture: true },
);
addEventListener(
  "click",
  (e) => {
    if (!e.target.closest?.("#randomize-button")) return;
    e.stopImmediatePropagation();
    changeRequest("random");
  },
  { capture: true },
);

applyUrlState();
lastObservedDissolveParam = params.dissolve();
if (params.studio() === "light") {
  const loading = document.querySelector("#loading");
  loading?.style.setProperty("--loading-background", STUDIOS.light.background);
  if (loading) loading.style.color = "#2f2d2a";
}

// Piece and drift across the wind in landscape, drift below the piece in portrait; reframes only on an orientation flip.
let framedPortrait = null;
onResize((w, h) => {
  const portrait = h > w;
  if (portrait === framedPortrait) return;
  framedPortrait = portrait;
  const a = (params.windAngle() * Math.PI) / 180;
  const along = new Vector3(Math.cos(a), 0, Math.sin(a));
  const side = new Vector3(-along.z, 0, along.x);
  const turn = portrait ? 1.0 : 0;
  const view = side.multiplyScalar(Math.cos(turn)).addScaledVector(along, Math.sin(turn));
  controls.target.copy(along).multiplyScalar(portrait ? 0.5 : 1.0).setY(portrait ? -0.25 : 0.2);
  camera.position.copy(controls.target).addScaledVector(view, portrait ? 4.9 : 6.0);
  camera.position.y += portrait ? 2.8 : 1.85;
  controls.update();
});
applyPaletteImmediate(PALETTES[params.palette()] ?? PALETTES.alabaster);

const firstShape = rebuildShape(true, false, load.shape.set);
await load.shape.track(firstShape);
initialized = true;
volume.state.onMesh = () => pipeline.restartAccumulation(false);

await studio;
await load.sound.track(sound.downloaded);
applyEnvironment(studioEnvs[params.studio()] ?? studioEnvs.dark);
// Pale chalky cavities fill with their own bounce light instead of going black.
globalUniforms.aoMultiBounce.value = 1;
await load.compile.track(Promise.all([pipeline.compileAsync(scene, camera), fluid.compile(), ash.compile(), haze.compile(), fadeIn.compile()]), 4);

// 0 = dark, 1 = light; eased on wall-clock time so a switch also eases while paused.
let studioMix = params.studio() === "light" ? 1 : 0;
let shownMix = -1;
const _studioColor = new Color();
const _studioColorB = new Color();
function applyStudio(mix) {
  const a = STUDIOS.dark;
  const b = STUDIOS.light;
  const ea = studioEnvs.dark;
  const eb = studioEnvs.light;
  const u = globalUniforms;
  applyEnvironment(mix < 0.5 ? ea : eb);
  for (let i = 0; i < 9; i++) u.shIrradiance.value[i].lerpVectors(ea.sh[i], eb.sh[i], mix);
  u.lightColor.value.copy(ea.lightColor).lerp(eb.lightColor, mix);
  u.shadowLightSize.value = ea.shadowLightSize + (eb.shadowLightSize - ea.shadowLightSize) * mix;
  pipeline.background.set(a.background).lerp(_studioColor.set(b.background), mix);
  pipeline.exposure = a.exposure + (b.exposure - a.exposure) * mix;
  pipeline.bloomStrength = a.bloom + (b.bloom - a.bloom) * mix;
  pipeline.vignette = a.vignette + (b.vignette - a.vignette) * mix;
  const bu = backdropMat.uniforms;
  bu.uAlbedo.value.setRGB(...a.albedo).lerp(_studioColor.setRGB(...b.albedo), mix);
  bu.uPoolAlbedo.value.setRGB(...a.pool).lerp(_studioColor.setRGB(...b.pool), mix);
  bu.uPoolFalloff.value = a.poolFalloff + (b.poolFalloff - a.poolFalloff) * mix;
  bu.uSpecular.value = a.specular + (b.specular - a.specular) * mix;
  const css = `#${_studioColor.set(a.background).lerp(_studioColorB.set(b.background), mix).getHexString()}`;
  const loading = document.querySelector("#loading");
  loading?.style.setProperty("--loading-background", css);
  if (loading) loading.style.color = mix > 0.5 ? "#2f2d2a" : "#c8c6c2";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", css);
  pipeline.restartAccumulation(false);
}

const windDir = new Vector3(1, 0, 0.15).normalize();
const burnWindDir = new Vector3(1, 0, 0.15).normalize();
const upAxis = new Vector3(0, 1, 0);
const ashBoundsCenter = new Vector3();
let prevWallMs = performance.now();

window.app = {
  canvas: renderer.domElement,
  renderer,
  scene,
  camera,
  controls,
  params,
  pipeline,
  volume,
  fluid,
  ash,
  haze,
  sound,
  soundRates: () => soundRates,
  sculptureMesh,
  triggerGust,
  replay,
  rebuild: () => rebuildShape(true),
  preload: () => firstShape,
  // Starts a change through the full cycle; look ({ shape, palette, studio, … }) goes on top of the new seed.
  nextLook: (look) => changeRequest("random", look ? { look } : {}),
  loadSeed: (seed) => changeRequest("seed", { seed: String(seed) }),
  pace,
  cycleState: () => ({
    phase: cycle.phase,
    t: cycle.t,
    appear: cycle.appear,
    boost: cycle.boost,
    request: request?.kind ?? null,
    queued: queued?.kind ?? null,
    dissolve: dissolveLevel,
    solid: volume.state.solid,
    fade: ash.fade,
    haze: haze.strength,
    studioMix,
    grains,
  }),
  // tools/perf times these as their own segments.
  perfSegments: (wrap) => {
    wrap(fluid, "step", "fluid");
    wrap(ash, "step", "ash.sim");
    wrap(haze, "render", "haze");
  },
};

function setPhase(phase) {
  cycle.phase = phase;
  cycle.t = 0;
  grainsAskedAt = -Infinity;
  if (phase === "dissolving") cycle.boost = 1;
}

function cancelPending() {
  for (const r of [request, queued, cycle.pending]) r?.resolve?.();
  request = null;
  queued = null;
  cycle.pending = null;
  cycle.boost = 1;
  autoChange.restart();
}

function showPieceNow() {
  cycle.appear = 1;
  sculptureMesh.visible = true;
  sculptureMesh.position.y = 0;
  ash.fade = 0;
  ash.setSweep(0);
}

// Async readbacks of the grains against the camera frustum, during the settle and sweep phases.
let grains = null;
let grainsPending = false;
function pollGrains() {
  // About 8 a second: each readback flushes the GPU queue while it waits, which is costly on Metal.
  if (grainsPending || cycle.t - grainsAskedAt < 0.12) return;
  grainsPending = true;
  grainsAskedAt = cycle.t;
  const phase = cycle.phase;
  ash.readCounts(camera).then((c) => {
    grainsPending = false;
    grains = c && { ...c, phase };
  });
}

function startSweep() {
  setPhase("sweep");
  // The gust leaves frame by the shortest way: across the view, on the downwind side.
  camera.updateMatrixWorld();
  cycle.sweepDir.setFromMatrixColumn(camera.matrixWorld, 0).setY(0);
  if (cycle.sweepDir.lengthSq() < 1e-6) cycle.sweepDir.copy(windDir);
  cycle.sweepDir.normalize();
  if (cycle.sweepDir.dot(windDir) < 0) cycle.sweepDir.negate();
  cycle.shownAtSweep = -1;
  grains = null;
  sound.whoosh("sweep", 1.8);
}

async function replayHidden() {
  dissolveLevel = 0;
  gustPulse = 0;
  params.dissolve.set(0);
  lastObservedDissolveParam = 0;
  sculptureMesh.updateMatrixWorld(true);
  await volume.resetAsync();
  const rad = (params.windAngle() * Math.PI) / 180;
  fluid.reset(new Vector3(Math.cos(rad), 0, Math.sin(rad)).normalize(), params.wind() * traits.wind);
  ash.reset(sculptureMesh.matrixWorld);
}

// The hidden moment: no solid, no grain and no haze on screen. Only now are the new values drawn.
function swap() {
  const r = request;
  request = null;
  sculptureMesh.visible = false;
  cycle.appear = 0;
  ash.setSweep(0);
  haze.strength = 0;
  swapping = true;
  if (r.kind === "random") randomize();
  else if (r.kind === "seed") loadSeed(r.seed);
  swapping = false;
  if (r.look) params.$apply(r.look);
  shownSeed = getSeed();
  // The hidden piece takes its new finish outright, with no ease from the old one.
  applyPaletteImmediate(PALETTES[params.palette()] ?? PALETTES.alabaster);
  easedAshSize = 0.015 * params.ashSize();
  setPhase("build");
  cycle.built = false;
  cycle.pending = r;
  const built = r.kind === "replay" ? replayHidden() : rebuildShape(true);
  built.then(() => (cycle.built = true));
}

function stepCycle(dt) {
  cycle.t += dt;
  const auto = params.autoDissolve();
  switch (cycle.phase) {
    case "hold":
      if (auto && (request || cycle.t >= HOLD)) setPhase("dissolving");
      break;
    case "dissolving":
      // A change speeds the rest of the dissolve up to about FAST_DISSOLVE seconds.
      if (request && cycle.boost === 1) {
        cycle.boost = Math.max(1, (1 - dissolveLevel) / (FAST_DISSOLVE * DISSOLVE_RATE * params.speed()));
      }
      if (auto) dissolveLevel = Math.min(1, dissolveLevel + dt * DISSOLVE_RATE * params.speed() * cycle.boost);
      if (volume.state.solid < SOLID_GONE && volume.drawCount() === 0) setPhase("settle");
      break;
    case "settle": {
      pollGrains();
      // Light gravity keeps the dust up for longer, and the settle waits for it.
      const settleMax = request ? pace.settle : 3 / Math.min(1, Math.max(0.3, params.gravity()));
      if ((grains?.phase === "settle" && grains.air <= Math.max(60, grains.detached * 0.06)) || cycle.t > settleMax) {
        setPhase("heap");
      }
      break;
    }
    case "heap":
      if (!request && auto && !params.auto() && cycle.t > 2.5) changeRequest("replay");
      if (!request && autoChange.remaining < Infinity && idleFor() > 3 && cycle.t > HEAP_BEAT) changeRequest("random");
      if (request && cycle.t >= pace.heap) startSweep();
      break;
    case "sweep": {
      ash.setSweep(Math.min(1, cycle.t / SWEEP_RAMP), cycle.sweepDir);
      pollGrains();
      const read = grains?.phase === "sweep" ? grains : null;
      if (read && cycle.shownAtSweep < 0) cycle.shownAtSweep = read.shown;
      // Stragglers still in frame once most of the heap has blown out fade where they are.
      const cleared = read && cycle.shownAtSweep >= 0 && read.shown <= Math.max(40, cycle.shownAtSweep * 0.1);
      if (ash.fade > 0 || cleared || cycle.t > pace.fadeAfter) ash.fade = Math.min(1, ash.fade + dt / STRAGGLER_FADE);
      // Verified by a readback taken after the fade finished; without float readback, by the fade alone.
      const verified = ash.readable ? read && read.fade >= 1 && read.shown === 0 : ash.fade >= 1;
      if ((verified || (ash.fade >= 1 && cycle.t > 8)) && haze.strength < 0.02 && volume.drawCount() === 0) swap();
      break;
    }
    case "build":
      // A studio change fades in over the new piece's arrival rather than before it.
      if (cycle.built && Math.abs(studioMix - (params.studio() === "light" ? 1 : 0)) < 0.6) {
        setPhase("enter");
        cycle.appear = 0;
        sculptureMesh.visible = true;
        ash.fade = 0;
        autoChange.restart();
      }
      break;
    case "enter": {
      const k = Math.min(1, cycle.t / ENTER);
      cycle.appear = k * k * (3 - 2 * k);
      // Rises a little onto its float and settles.
      sculptureMesh.position.y = k < 1 ? -0.14 * Math.exp(-4 * cycle.t) * Math.cos(4 * cycle.t) : 0;
      if (k >= 1) {
        setPhase("hold");
        cycle.pending?.resolve?.();
        cycle.pending = null;
        if (queued) {
          requestChange(queued);
          queued = null;
        }
      }
      break;
    }
  }
}

// Grains coming loose and landing (fractions of all a second), read back from the GPU four times a second for the sound.
const soundRates = { detach: 0, land: 0, read: { detach: 0, land: 0 }, since: 0, prevSolid: 1, due: false };
function stepSoundRates(dt) {
  const r = soundRates;
  r.since += dt;
  if (ash.readable && r.since >= 0.25) {
    r.since = 0;
    r.due = true;
  } else if (!ash.readable) {
    // Without float readback: the solid lost stands in for grains coming loose, and they land a little later.
    r.read.detach = Math.max(0, r.prevSolid - volume.state.solid) / Math.max(dt, 1e-3);
    r.read.land += (r.detach - r.read.land) * (1 - Math.exp(-dt / 0.6));
  }
  r.prevSolid = volume.state.solid;
  const k = 1 - Math.exp(-dt / 0.2);
  r.detach += (r.read.detach - r.detach) * k;
  r.land += (r.read.land - r.land) * k;
}

render(({ time, dt, frame }) => {
  if (frame === 0) sound.arm();
  const nowMs = performance.now();
  adaptRenderScale(nowMs);
  const wallDt = Math.min(0.1, Math.max(0.001, (nowMs - prevWallMs) / 1000));
  prevWallMs = nowMs;

  if (cycle.phase !== "sweep" && cycle.phase !== "build" && currentShapeKey !== `${params.shape()}:${shownSeed}`) rebuildShape(true);

  // A moved Dissolve slider takes over from the auto dissolve.
  const pDissolve = params.dissolve();
  if (Math.abs(pDissolve - lastObservedDissolveParam) > 1e-4) {
    params.autoDissolve.set(false);
    // Taking over by hand drops a change still waiting on the auto dissolve.
    if (request && !changing.inCycle()) cancelPending();
    if (pDissolve < dissolveLevel - 0.01) {
      volume.resetAsync().then(() => ash.reset(sculptureMesh.matrixWorld));
    }
    dissolveLevel = pDissolve;
    if (["hold", "settle", "heap"].includes(cycle.phase)) setPhase("dissolving");
  }
  lastObservedDissolveParam = pDissolve;

  const ease = 1 - Math.exp(-wallDt * 7.5);
  const pal = PALETTES[params.palette()] ?? PALETTES.alabaster;
  easedColors.base.lerp(targetColor.set(pal.base), ease);
  easedColors.vein.lerp(targetColor.set(pal.vein), ease);
  easedColors.ash.lerp(targetColor.set(pal.ash), ease);
  easedColors.dry.lerp(targetColor.set(pal.dry), ease);
  FINISH_KEYS.forEach((k, i) => (easedFinish[i] += (pal[k] - easedFinish[i]) * ease));
  easedAshSize += (0.015 * params.ashSize() - easedAshSize) * ease;
  syncMaterialColors();

  const studioTarget = params.studio() === "light" ? 1 : 0;
  const studioStep = wallDt / 1.4;
  studioMix = studioMix < studioTarget ? Math.min(studioTarget, studioMix + studioStep) : Math.max(studioTarget, studioMix - studioStep);
  if (studioMix !== shownMix) {
    shownMix = studioMix;
    applyStudio(studioMix * studioMix * (3 - 2 * studioMix));
  }

  const rad = (params.windAngle() * Math.PI) / 180;
  windDir.set(Math.cos(rad), 0, Math.sin(rad));
  ashBoundsCenter.set(Math.cos(rad) * 1.1, FLOOR_Y + 1.2, Math.sin(rad) * 1.1);
  backdropMat.uniforms.uPoolCenter.value.set(Math.cos(rad) * 0.6, Math.sin(rad) * 0.6);
  ash.setBounds(ashBoundsCenter, 2.4);

  autoChange.update(dt);
  if (dt <= 0) ash.step(0);
  if (dt > 0) {
    sculptureMesh.rotation.y += dt * params.spin();
    sculptureMesh.updateMatrixWorld(true);

    stepCycle(dt);
    if (!params.autoDissolve()) dissolveLevel += (pDissolve - dissolveLevel) * (1 - Math.exp(-wallDt * 12));

    gustPulse *= Math.exp(-dt * 1.15);
    pointerStrength *= Math.exp(-dt * 4.5);
    floorPtrStrength *= Math.exp(-dt * 4.0);
    brushSpeed *= Math.exp(-dt * 7.0);

    trackPointer(dt);
    const brushing = pointerActive && (!pointerDown || touchDusting);
    if (brushing) rayToLocal();

    burnWindDir.copy(windDir).applyAxisAngle(upAxis, -sculptureMesh.rotation.y);
    const windBase = params.wind() * traits.wind;
    const naturalGust =
      windBase > 0.05
        ? Math.pow(Math.max(0, Math.sin(time * 0.55) * Math.sin(time * 1.37 + 1.2)), 3) * 0.75 * windBase
        : 0;
    const totalGust = gustPulse + naturalGust;
    const igniteIdx = Math.max(0, IGNITE_MODES.indexOf(traits.ignite ?? params.ignite()));

    const simState = {
      sculptureMatrix: sculptureMesh.matrixWorld,
      dissolve: dissolveLevel,
      autoErode: params.autoDissolve(),
      speed: params.speed() * cycle.boost,
      windDir,
      burnWindDir,
      windSpeed: windBase,
      gust: totalGust,
      turbulence: params.turbulence(),
      spin: params.spin(),
      gravity: params.gravity(),
      igniteMode: igniteIdx,
      seedOffset,
      pointerPos,
      pointerVel,
      pointerStrength,
      floorPtrPos,
      floorPtrVel,
      floorPtrStrength,
      localRayOrig,
      localRayDir,
      rayActive: brushing,
      brushSpeed,
      brushRadius: params.brushSize(),
      launchDown: traits.launchDown,
    };

    // The haze thins as the last of the piece goes and clears with the sweep.
    const hazeTarget = cycle.phase === "dissolving" ? 2.5 * Math.min(1, Math.max(0, (volume.state.solid - 0.02) / 0.15)) : 0;
    const hazeTau = hazeTarget > haze.strength ? 0.6 : cycle.phase === "sweep" ? 0.4 : 0.8;
    haze.strength += (hazeTarget - haze.strength) * (1 - Math.exp(-dt / hazeTau));
    // Snapped to 0, since the march runs while strength > 0.
    if (hazeTarget === 0 && haze.strength < 0.01) haze.strength = 0;

    volume.step(dt, simState);
    fluid.step(dt, time, simState);
    if (!ash.live && (volume.state.dry || volume.state.solid < 1 || brushing || dissolveLevel > 0)) ash.live = true;
    ash.step(dt, time, simState);

    if (sound.active) stepSoundRates(dt);
    sound.update(dt, {
      wind: params.wind(),
      gust: totalGust + (cycle.phase === "sweep" ? 1.5 * Math.min(1, cycle.t / SWEEP_RAMP) : 0),
      detach: soundRates.detach,
      land: soundRates.land,
    });
  }

  const su = sculptureMat.userData.uniforms;
  fitProxy();
  sculptureMesh.updateMatrixWorld();
  su.uVolDims.value.set(volume.G, volume.hiRes, 0, volume.box.size);
  su.uOutside.value = (0.05 * volume.box.size) / (volume.hiRes - 1);
  su.uDry.value = volume.state.dry ? 1 : 0;
  su.uGone.value = volume.state.solidNodes === 0 ? 1 : 0;
  su.uRot.value.setFromMatrix4(sculptureMesh.matrixWorld);
  su.uInvModel.value.copy(sculptureMesh.matrixWorld).invert();
  // Soft silhouettes need MSAA samples to cover.
  su.uPixelAngle.value = pipeline.msaa > 0 ? (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, pipeline.height ?? renderer.domElement.height) : 0;
  const layerIdx = Math.max(0, LAYER_MODES.indexOf(params.layers()));
  sculptureMat.userData.uniforms.uLayerMode.value = layerIdx;
  ash.uniforms.uLayerMode.value = layerIdx;
  setConfettiPalette(params.confetti());
  ash.setAshSize(easedAshSize);

  controls.update();
  pipeline.render(scene, camera, time);
  // After the frame, so the readback's flush doesn't split it.
  if (soundRates.due) {
    soundRates.due = false;
    ash.readRates().then((v) => v && (soundRates.read = v));
  }
});
