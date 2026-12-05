import { fromDefaults, renderer, camera, controls, render, onResize, onRandomize, applyUrlState, keysHelp, setDay, showHint, loadingStep, addKey } from "common";
import { GUI } from "guspira";
import { Scene, Mesh, LatheGeometry, Vector2, Vector3, Color, DoubleSide, Matrix3, Matrix4, Quaternion, Raycaster, Frustum, Sphere } from "three";
import { Pipeline } from "modules/pipeline/Pipeline.js";
import { PipelineMaterial } from "modules/pipeline/PipelineMaterial.js";
import { createStudioEnvironmentAsync } from "modules/pipeline/studio.js";
import { globalUniforms } from "modules/pipeline/uniforms.js";
import { createAutoChange } from "modules/autoChange.js";
import { nativeRandom } from "modules/random.js";
import { RoundedBoxGeometry } from "third_party/three-rounded-box.js";
import { shapeNames, SHAPE_LABELS, sdfGLSL } from "./shapes.js";
import { RD_PRESETS } from "./rd.js";
import { HoneycombMeshRenderer } from "./honeycombMesh.js";
import { GlassCasePass } from "./glassCase.js";

const HONEYS = {
  acacia: { label: "Acacia", honey: "#f2c14a", deep: "#6b3d08", glow: "#ffe28a" },
  wildflower: { label: "Wildflower", honey: "#f0960c", deep: "#3d1803", glow: "#ffc83d" },
  manuka: { label: "Manuka", honey: "#d8650a", deep: "#2a0b01", glow: "#ff9a3a" },
  buckwheat: { label: "Buckwheat", honey: "#9a3a06", deep: "#1a0501", glow: "#d8641c" },
};

// The room keeps its paint; only its light changes. Dry comb: an evenly lit white gallery. Full comb: the room light
// drops and the key becomes a warm pool around the plinth.
const ROOM = { floor: "#cfc9bf", plinth: "#ece9e4" };
const DRY = { wax: "#e2cfa6", waxRim: "#f2e6cb", ambient: 1.0, surround: 0.8, exposure: 1.15 };
const FULL = { wax: "#e3bc6c", waxRim: "#f6e2aa", ambient: 0.28, surround: 0.1, exposure: 1.0 };
const WARM_KEY = new Color(1.0, 0.76, 0.48).multiplyScalar(1.3);

const SCALE = 1.12;
const PLINTH_W = 2.0;
const PLINTH_H = 1.1;
const FLOOR_Y = -PLINTH_H;

const defaults = {
  shape: "dodecahedron",
  pattern: "ribbons",
  honey: "wildflower",
  thickness: 0.1,
  openings: 0.7,
  cellScale: 16.0,
  wallThick: 0.074,
  honeyFill: 0.6,
  sss: 1.0,
  backlight: 0.5,
  glassCase: false,
  glassIor: 1.5,
  glassDispersion: 0.65,
  glassFrost: 0.18,
  glassTint: 0.25,
  spin: 0.16,
  comb: 28,
  lightOrbit: 0.14,
  auto: true,
  autoTime: 18,
};
const params = fromDefaults(defaults);

const load = {
  studio: loadingStep(1, "Lighting the gallery…"),
  volume: loadingStep(2, "Growing the comb…"),
  compile: loadingStep(3, "Compiling shaders…"),
};

const glassCase = new GlassCasePass();

const pipeline = new Pipeline(renderer, {
  // High-DPR screens render at most 1.25 pixels per CSS pixel and upscale temporally.
  upscale: { maxDpr: 1.25 },
  // Sheets hide sheets: each pixel's cells are marched once.
  depthPrepass: true,
  background: "#000000",
  exposure: 1.0,
  contrast: 1.08,
  bloomStrength: 0.16,
  bloomRadius: 0.6,
  vignette: 0.34,
  grain: 0.02,
  shadow: { autoFit: true, denoise: true },
  composite: (hdr, view) => glassCase.render(renderer, hdr, view),
  depthOfField: { aperture: 0, maxBlur: 0.015, lensSamples: 64, holdLive: true },
  // A short AO reach: a long one rings the comb's base on the plinth with a dark halo.
  giOptions: { radius: 0.45, thickness: 0.35 },
});
const honeycomb = new HoneycombMeshRenderer({ quality: pipeline.quality });

// A side key about 37° up, kept behind the piece from the camera so the comb is lit through; its shadow lands on the plinth.
const studio = load.studio.track(
  createStudioEnvironmentAsync(renderer, {
    keyDirection: new Vector3(-0.8, 0.6, -0.1),
    keyIntensity: 9,
    keySize: 0.45,
    fill: 0.4,
    floor: 0.45,
    wall: 0.4,
    // Light bounced off the gallery's ceiling into the shadows on the floor.
    ceiling: 0.35,
  }),
);

const scene = new Scene();
scene.add(honeycomb.group);

// A pool of light around the plinth, pinned to the room: the floor and walls fall off from it into the surround.
const roomUniforms = {
  uSurround: { value: DRY.surround },
  uGlassInv: glassCase.uniforms.objectInverse,
  uGlassOn: honeycomb.uniforms.uGlassCase,
  tShapeSdf: glassCase.uniforms.tShapeSdf,
  shapeId: glassCase.uniforms.shapeId,
  shapeEdge: glassCase.uniforms.shapeEdge,
};
// Contact occlusion where the plinth meets the floor: exact for a box on a plane, beyond the screen-space AO's reach.
const contactGLSL = /* glsl */ `
precision highp sampler3D;
uniform float uSurround;
uniform mat4 uGlassInv;
uniform float uGlassOn;
${sdfGLSL}
// Contact darkening where the case stands (its shadow comes from the shadow map): scales the ambient occlusion.
float glassShade(vec3 p) {
  if (uGlassOn < 0.01) return 1.0;
  vec3 po = (uGlassInv * vec4(p, 1.0)).xyz;
  float occl = 1.0 - 0.5 * exp(-max(shapeSdf(po) - 0.016, 0.0) / 0.05);
  return mix(1.0, occl, uGlassOn);
}
float plinthContact(vec3 p) {
  vec2 q = abs(p.xz) - vec2(${(PLINTH_W / 2).toFixed(3)});
  float out_ = length(max(q, 0.0));
  float h = p.y - (${FLOOR_Y.toFixed(3)});
  return 1.0 - 0.75 * exp(-out_ / 0.12) * exp(-max(h, 0.0) / 0.14);
}
void shadeRoom(inout Surface s) {
  float c = plinthContact(vWorldPosition);
  float g = glassShade(vWorldPosition);
  s.occlusion *= c * g;
  s.albedo *= c;
}
`;
const roomSurface = /* glsl */ `
void surface(inout Surface s) {
  float r = length(vWorldPosition.xz) + max(vWorldPosition.y, 0.0) * 0.35;
  float pool = exp(-r * r * 0.07);
  s.albedo *= mix(uSurround, 1.0, pool);
  shadeRoom(s);
}
`;
const plinthMat = new PipelineMaterial({
  color: ROOM.plinth,
  roughness: 0.85,
  uniforms: roomUniforms,
  fragmentPars: contactGLSL,
  surface: /* glsl */ `
void surface(inout Surface s) {
  shadeRoom(s);
}
`,
});
const plinth = new Mesh(new RoundedBoxGeometry(PLINTH_W, PLINTH_H, PLINTH_W, 2, 0.018), plinthMat);
plinth.position.y = -PLINTH_H * 0.5;
scene.add(plinth);

// Floor sweeping up into the wall, no horizon.
const CYC_FLAT = 9;
const cycProfile = [new Vector2(0, FLOOR_Y), new Vector2(CYC_FLAT, FLOOR_Y)];
const cycArc = 4;
for (let i = 1; i <= 16; i++) {
  const a = (i / 16) * Math.PI * 0.5;
  cycProfile.push(new Vector2(CYC_FLAT + Math.sin(a) * cycArc, FLOOR_Y + (1 - Math.cos(a)) * cycArc));
}
cycProfile.push(new Vector2(CYC_FLAT + cycArc, FLOOR_Y + cycArc + 14));
const floorMat = new PipelineMaterial({
  color: ROOM.floor,
  roughness: 0.95,
  side: DoubleSide,
  uniforms: roomUniforms,
  fragmentPars: contactGLSL,
  surface: roomSurface,
});
const roomMesh = new Mesh(new LatheGeometry(cycProfile, 64), floorMat);
// The room only receives: as a caster it would stretch the shadow map over the whole set and wash every shadow out.
roomMesh.userData.noShadow = true;
scene.add(roomMesh);

// Builds run in a worker; only the latest request is applied.
const worker = new Worker(new URL("./build.worker.js", import.meta.url), { type: "module" });
const inspect = { active: false, dragging: false, x: 0, y: 0, lift: 0, q: new Quaternion(), pending: new Vector3(), vel: new Vector3() };
let started = false;
// Set by a look that wants the next piece turned to face the camera (recordings).
let faceNext = false;
const build = { requested: "", id: 0, pending: false, timer: 0, ready: null, onFirst: null };
// A change lifts the piece, case and all, up out of frame in its own look, swaps it out of sight and lowers the new
// one onto the plinth. States: away, wait, arrive, idle. rise is 1 when the piece stands on the plinth.
const lift = { state: "wait", rise: 0, glass: 0 };
// What the piece on show looks like: set when it's swapped in, so it leaves in its own look.
const look = { honeyFill: params.honeyFill(), honey: params.honey() };
// The room's light follows the fill on its own ease.
const room = { fill: params.honeyFill(), from: params.honeyFill(), to: params.honeyFill(), t: 1 };
// How far up the piece goes to leave: until all of it, case included, is out of the camera's view.
const viewFrustum = new Frustum();
const viewMatrix = new Matrix4();
const testSphere = new Sphere();
function offscreenHeight(center, radius) {
  camera.updateMatrixWorld();
  viewFrustum.setFromProjectionMatrix(viewMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  testSphere.radius = radius * 1.05;
  for (let h = 2; h < 40; h += 0.25) {
    testSphere.center.set(center.x, center.y + h, center.z);
    if (!viewFrustum.intersectsSphere(testSphere)) return h + 0.25;
  }
  return 40;
}
let objectCenterY = 0.85;

const buildArgs = (o = {}) => {
  const get = (k) => o[k] ?? params[k]();
  return { shape: get("shape"), preset: get("pattern"), thickness: get("thickness"), openings: get("openings"), cellScale: get("cellScale"), seed: get("comb") };
};
const keyOf = (a) => `${a.shape}|${a.preset}|${a.thickness.toFixed(3)}|${a.openings.toFixed(2)}|${a.cellScale.toFixed(1)}|${a.seed}`;
const buildKey = () => keyOf(buildArgs());
// Builds made ahead of time (recordings, whose clock outruns the worker), by key; each is used once.
const prebuilt = new Map();
const preloads = new Map();

function requestBuild() {
  build.requested = buildKey();
  build.id++;
  build.pending = true;
  build.ready = null;
  const cached = prebuilt.get(build.requested);
  if (cached) {
    prebuilt.delete(build.requested);
    if (lift.state === "arrive") lift.rise = 1 - Math.pow(1 - lift.rise, 1.5);
    if (lift.state === "idle" || lift.state === "arrive") lift.state = "away";
    build.pending = false;
    build.ready = cached;
    return;
  }
  if (lift.state === "arrive") {
    // Same height under the leaving ease (1-(1-r)²) as under the landing one (1-(1-r)³).
    lift.rise = 1 - Math.pow(1 - lift.rise, 1.5);
    lift.state = "away";
  } else if (lift.state === "idle") lift.state = "away";
  worker.postMessage({ id: build.id, key: build.requested, ...buildArgs() });
}

worker.onmessage = ({ data }) => {
  if (data.id < 0) return preloads.get(data.id)?.(data);
  // A build for settings that have since changed (even before their debounced request) is dropped.
  if (data.id !== build.id || data.key !== buildKey()) return;
  build.pending = false;
  if (data.error) {
    console.error(`Comb build failed: ${data.error}`);
    build.failed = true;
    // The first build falls back to a shape that needs no download, so the page still opens.
    if (build.onFirst && params.shape() !== "dodecahedron") {
      params.shape.set("dodecahedron");
      requestBuild();
    }
    return;
  }
  build.failed = false;
  build.ready = data;
  build.onFirst?.();
  build.onFirst = null;
};

// Frames each new piece: its spinning bounding sphere inside the tighter of the two fields of view, keeping the
// visitor's orbit angle and changing only distance and target height.
const framing = { target: new Vector3(0, 0.8, 0), dist: 4, active: false };
function framingFor(meshBs, caseBs, centerY) {
  // With the case on, its outline (wider than the comb, e.g. Suzanne's ears) is what must fit.
  const bs = params.glassCase() && caseBs?.radius > meshBs.radius ? caseBs : meshBs;
  const [cx, cy, cz] = Array.isArray(bs.center) ? bs.center : [bs.center.x, bs.center.y, bs.center.z];
  const r = (bs.radius + Math.hypot(cx, cz)) * SCALE + 0.03;
  const v = (camera.fov * Math.PI) / 180;
  const h = 2 * Math.atan(Math.tan(v / 2) * camera.aspect);
  return { dist: (r * 0.98) / Math.sin(Math.min(v, h) / 2), y: centerY + cy * SCALE };
}
function applyFraming(f) {
  framing.target.set(0, f.y, 0);
  framing.dist = f.dist;
  framing.active = true;
}
function fitView(snap = false) {
  applyFraming(framingFor(honeycomb.mesh.geometry.boundingSphere, honeycomb.caseShadow?.geometry?.boundingSphere, objectCenterY));
  if (snap) stepView(1);
}
// The next piece is framed as soon as its build arrives: the camera pulls back while the old piece leaves, or moves in
// over the empty plinth, so a larger piece never comes down too close.
const preFrame = { data: null, f: null, applied: false, wait: 0 };
const nextFraming = (d) => framingFor(d.meshBs, d.caseBs, -d.minY * SCALE);
const viewOffset = new Vector3();
// The camera never leaves the set: inside the flat floor's radius and above the floor.
function keepInSet() {
  const p = camera.position;
  const r = Math.hypot(p.x, p.z);
  const maxR = CYC_FLAT - 0.8;
  if (r > maxR) {
    p.x *= maxR / r;
    p.z *= maxR / r;
  }
  p.y = Math.max(p.y, FLOOR_Y + 0.4);
}
const UP = new Vector3(0, 1, 0);
const backDir = new Vector3();
function stepView(k) {
  if (!framing.active) return;
  viewOffset.copy(camera.position).sub(controls.target);
  const len = viewOffset.length();
  controls.target.lerp(framing.target, k);
  camera.position.copy(controls.target).add(viewOffset.multiplyScalar((len + (framing.dist - len) * k) / len));
  if (Math.abs(framing.dist - len) < 0.002 && controls.target.distanceTo(framing.target) < 0.002) framing.active = false;
}

function swapIn(data) {
  honeycomb.setBuild(data);
  glassCase.setGrid(data.shape, data.grid);
  const idx = shapeNames.indexOf(data.shape);
  glassCase.uniforms.shapeId.value = idx >= 0 ? idx : 0;
  objectCenterY = -data.minY * SCALE;
  build.ready = null;
  inspect.q.identity();
  if (faceNext) {
    // Its front (+z) toward where the orbiting camera will be a few seconds into the rest, a little to one side.
    const at = camera.position.clone().sub(controls.target);
    const yaw = Math.atan2(at.x, at.z) + params.spin() * 6 + 0.35;
    inspect.q.setFromAxisAngle(UP, yaw);
    faceNext = false;
  }
  inspect.vel.set(0, 0, 0);
  inspect.pending.set(0, 0, 0);
  inspect.active = false;
  inspect.lift = 0;
  if (inspect.dragging) endDrag();
  fitView(!started);
  lift.glass = params.glassCase() ? 1 : 0;
  // Its look is set here, out of sight; the room fades to it while the piece comes down.
  look.honeyFill = params.honeyFill();
  look.honey = params.honey();
  room.from = room.fill;
  room.to = look.honeyFill;
  room.t = 0;
}

// The comb's seed is a param, so the url keeps it. R draws it from the seeded random, G from the unseeded one.
function newComb(random = nativeRandom) {
  params.comb.set(Math.floor(random() * 1e6));
}

addKey("KeyG", "grow a new comb", () => newComb());
addKey("KeyC", "glass case", () => params.glassCase.set(!params.glassCase()));

const gui = new GUI(setDay(), document.querySelector("#gui-container"), { expanded: false });
gui.addSelect("Shape", params.shape, shapeNames.map((k) => [k, SHAPE_LABELS[k] ?? k]));
gui.addSelect("Pattern", params.pattern, Object.entries(RD_PRESETS).map(([k, v]) => [k, v.label]));
gui.addSlider("Comb thickness", params.thickness, 0.07, 0.2, 0.005);
gui.addSlider("Openings", params.openings, 0, 1, 0.02);
gui.addSlider("Cell size", params.cellScale, 10, 22, 0.5);
gui.addSlider("Wall thickness", params.wallThick, 0.04, 0.14, 0.004, { randomizable: false });
gui.addSlider("Comb seed", params.comb, 0, 999999, 1, { randomizable: false });
gui.addButton("New comb (G)", () => newComb());
gui.addSeparator();
const fillCtl = gui.addSlider("Honey fill", params.honeyFill, 0, 1, 0.01);
// Randomized pieces lean full: the same draw, mapped to 0.25–1 and weighted toward the top.
const rollFill = fillCtl.randomize;
fillCtl.randomize = () => {
  rollFill();
  params.honeyFill.set(Math.round((0.25 + 0.75 * Math.sqrt(params.honeyFill())) * 100) / 100);
};
gui.addSelect("Honey", params.honey, Object.entries(HONEYS).map(([k, v]) => [k, v.label]));
gui.addSlider("Light through wax", params.sss, 0.2, 2, 0.02, { randomizable: false });
gui.addSlider("Backlight", params.backlight, 0, 2, 0.02, { randomizable: false });
gui.addSeparator();
gui.addCheckbox("Glass case", params.glassCase);
gui.addSlider("Glass IOR", params.glassIor, 1.05, 2.0, 0.01, { randomizable: false });
gui.addSlider("Dispersion", params.glassDispersion, 0, 2.0, 0.05, { randomizable: false });
gui.addSlider("Glass frost", params.glassFrost, 0, 1, 0.02, { randomizable: false });
gui.addSlider("Glass tint", params.glassTint, 0, 1, 0.02, { randomizable: false });
gui.addSeparator();
gui.addSlider("Camera orbit", params.spin, 0, 0.5, 0.01, { randomizable: false });
gui.addSlider("Light sway", params.lightOrbit, 0, 0.6, 0.01, { randomizable: false });

const autoChange = createAutoChange({ enabled: params.auto, every: params.autoTime, gui, ready: () => lift.state === "idle" && !build.pending });
pipeline.addGUI(gui);
gui.addSeparator();
gui.addText(keysHelp());
showHint("Drag to orbit · C for the glass case · R for a new comb", "Drag to orbit · tap {randomize} for a new comb");
gui.show();

controls.target.set(0, 0.8, 0);
camera.position.set(2.3, 2.6, 3.3);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 1.6;
controls.maxDistance = 8;
controls.maxPolarAngle = Math.PI * 0.5;
onResize((w, h, dpr) => {
  pipeline.setSize(w, h, dpr);
  if (preFrame.applied && build.ready === preFrame.data) applyFraming((preFrame.f = nextFraming(preFrame.data)));
  else if (honeycomb.mesh) fitView();
});
// Grabbing the view hands it to the visitor until the next piece.
renderer.domElement.addEventListener("pointerdown", () => (framing.active = false));

// The comb seed comes from the seeded random, so links reproduce.
onRandomize(() => {
  gui.randomizeAll();
  newComb(Math.random);
});

applyUrlState();

await studio;
const keyColor = globalUniforms.lightColor.value.clone();
const keyDirection = globalUniforms.lightDirection.value.clone();
// The key sways behind the piece from the camera; the environment (its reflected softbox and the ambient) turns with it.
let lightAngle = 0;
let swayPhase = 0;
const keyAzimuth = Math.atan2(keyDirection.x, keyDirection.z);
const orbitM4 = new Matrix4();
const orbitM3 = new Matrix3();
globalUniforms.aoMin.value = 0.15;
globalUniforms.aoMultiBounce.value = 1;
const envIntensity = globalUniforms.envIntensity.value;
await load.volume.track(
  new Promise((resolve) => {
    build.onFirst = resolve;
    requestBuild();
  }),
  1.5,
);
swapIn(build.ready);
lift.state = "arrive";

// Dragging on the piece turns it (a trackball: no gimbal lock); dragging elsewhere orbits the camera. The piece lifts
// clear of the plinth to turn and stays as turned until the next one arrives.
const pivot = new Vector3();
const restPos = new Vector3();
const liftPos = new Vector3();
const objCenter = new Vector3(0, objectCenterY, 0);
const canvasEl = renderer.domElement;
const spinStep = new Vector3();
const spinRate = new Vector3();
const spinQ = new Quaternion();
const raycaster = new Raycaster();
const ndc = new Vector2();
function overPiece(e) {
  const target = honeycomb.caseShadow ?? honeycomb.mesh;
  if (!target) return false;
  const r = canvasEl.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  return raycaster.intersectObject(target, false).length > 0;
}
// Capture phase, so OrbitControls sees it disabled before its own pointerdown.
canvasEl.addEventListener(
  "pointerdown",
  (e) => {
    if (e.button !== 0 || lift.state !== "idle" || !overPiece(e)) return;
    controls.enabled = false;
    inspect.dragging = inspect.active = true;
    inspect.vel.set(0, 0, 0);
    inspect.x = e.clientX;
    inspect.y = e.clientY;
  },
  { capture: true },
);
addEventListener("pointermove", (e) => {
  if (!inspect.dragging) return;
  const dx = e.clientX - inspect.x;
  const dy = e.clientY - inspect.y;
  inspect.x = e.clientX;
  inspect.y = e.clientY;
  const len = Math.hypot(dx, dy);
  if (len < 0.5) return;
  // Gathered as a rotation vector and applied per frame, so it is smooth whatever the pointer's event rate.
  inspect.pending.add(new Vector3(dy, dx, 0).applyQuaternion(camera.quaternion).multiplyScalar(0.008));
});
function endDrag() {
  if (!inspect.dragging) return;
  inspect.dragging = false;
  controls.enabled = true;
}
addEventListener("pointerup", endDrag);
addEventListener("pointercancel", endDrag);
addEventListener("blur", endDrag);
function placePiece(away, wallDt) {
  const bs = honeycomb.mesh.geometry.boundingSphere;
  const caseBs = honeycomb.caseShadow?.geometry.boundingSphere;
  pivot.copy(bs.center);
  restPos.set(0, objectCenterY, 0).addScaledVector(pivot, SCALE);
  liftPos.set(0, Math.max(restPos.y, bs.radius * SCALE + 0.08), 0);
  // Pointer moves ease in over a few frames; after release the spin carries on and slows down.
  const take = spinStep.copy(inspect.pending).multiplyScalar(Math.min(1, wallDt * 18));
  inspect.pending.sub(take);
  if (inspect.dragging) inspect.vel.lerp(spinRate.copy(take).divideScalar(Math.max(wallDt, 1e-3)), Math.min(1, wallDt * 10));
  else {
    take.addScaledVector(inspect.vel, wallDt);
    inspect.vel.multiplyScalar(Math.exp(-wallDt * 1.6));
  }
  const angle = take.length();
  if (angle > 1e-6) inspect.q.premultiply(spinQ.setFromAxisAngle(take.divideScalar(angle), angle)).normalize();
  const k = Math.min(1, wallDt * 4);
  inspect.lift += ((inspect.active ? 1 : 0) - inspect.lift) * k;
  const l = inspect.lift * inspect.lift * (3 - 2 * inspect.lift);
  objCenter.lerpVectors(restPos, liftPos, l);
  if (away > 0) objCenter.y += away * offscreenHeight(objCenter, Math.max(bs.radius, lift.glass > 0 && caseBs ? caseBs.radius : 0) * SCALE);
  honeycomb.setPose(objCenter, inspect.q, SCALE, pivot);
  // Turning the piece by hand, or its ease back, renders live: frames between pointer moves would read as stills,
  // start the lens average and blur.
  const settling = Math.abs(inspect.lift - (inspect.active ? 1 : 0)) > 1e-3;
  if (inspect.dragging || inspect.vel.lengthSq() > 1e-4 || inspect.pending.lengthSq() > 1e-8 || settling) pipeline.markMoving();
}
placePiece(0, 0);
glassCase.syncFrom(honeycomb);

// The case's pass is compiled too, so the first case to appear doesn't stall.
await load.compile.track(Promise.all([pipeline.compileAsync(scene, camera), renderer.compileAsync(glassCase.scene, glassCase.camera)]), 3);

const eased = {
  honeyFill: params.honeyFill(),
  wallThick: params.wallThick(),
  sss: params.sss(),
  glassIor: params.glassIor(),
  glassDispersion: params.glassDispersion(),
  glassFrost: params.glassFrost(),
  glassTint: params.glassTint(),
};
const tmpA = new Color();
const tmpB = new Color();
const lerpHex = (target, a, b, t) => target.copy(tmpA.set(a)).lerp(tmpB.set(b), t);
const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
let lastWall = performance.now();

window.app = {
  canvas: renderer.domElement,
  renderer,
  scene,
  params,
  pipeline,
  camera,
  controls,
  honeycomb,
  requestBuild,
  // Recording: builds every look ahead (each needs its own `comb`), one at a time so none supersedes another.
  async preload(looks = []) {
    for (let i = 0; i < looks.length; i++) {
      const args = buildArgs(looks[i]);
      const id = -1 - i;
      const data = await new Promise((resolve) => {
        preloads.set(id, resolve);
        worker.postMessage({ id, key: keyOf(args), ...args });
      });
      preloads.delete(id);
      if (!data.error) prebuilt.set(data.key, data);
    }
  },
  // A look's params on a new comb: the piece on show lifts away and the new one arrives.
  nextLook({ face = false, ...look } = {}) {
    faceNext = face;
    for (const [k, v] of Object.entries(look)) params[k]?.set(v);
    if (look.comb === undefined) newComb();
  },
  // The piece on show leaves the frame at once and lands again, for a take that opens on its arrival.
  restart() {
    lift.rise = 0;
    lift.state = build.pending || build.ready ? "wait" : "arrive";
  },
};

render(({ time, dt }) => {
  const nowWall = performance.now();
  const wallDt = Math.min(0.1, Math.max(0.001, (nowWall - lastWall) * 0.001));
  lastWall = nowWall;

  autoChange.update(dt);

  // Debounced so slider drags don't queue a build per step.
  if (buildKey() !== build.requested) {
    build.timer += wallDt;
    if (build.timer > 0.15) {
      build.timer = 0;
      requestBuild();
    }
  } else build.timer = 0;

  const AWAY = 1.2, ARRIVE = 1.9, GLASS_FADE = 0.45;
  // A changed setting waiting on its build belongs to the next piece, not this one.
  const settled = lift.state === "idle" && buildKey() === build.requested;
  if (lift.state === "away") {
    lift.rise = Math.max(0, lift.rise - wallDt / AWAY);
    if (lift.rise === 0) lift.state = "wait";
  }
  // A failed build brings the piece that left back, rather than leaving the plinth empty.
  if (lift.state === "wait" && build.failed && !build.pending && honeycomb.mesh && buildKey() === build.requested) {
    build.failed = false;
    lift.state = "arrive";
  }
  if (build.ready && started && preFrame.data !== build.ready) Object.assign(preFrame, { data: build.ready, f: nextFraming(build.ready), applied: false, wait: 0 });
  if (build.ready && preFrame.data === build.ready && !preFrame.applied && (lift.state === "wait" || (lift.state === "away" && preFrame.f.dist >= framing.dist))) {
    applyFraming(preFrame.f);
    preFrame.applied = true;
  }
  if (lift.state === "wait" && build.ready) preFrame.wait += wallDt;
  // The landing waits (a second at most) until the camera has reached the new framing.
  const framed = !started || preFrame.data !== build.ready || !framing.active || Math.abs(camera.position.distanceTo(controls.target) - framing.dist) < framing.dist * 0.03 || preFrame.wait > 1;
  if (lift.state === "wait" && build.ready && framed) {
    swapIn(build.ready);
    lift.state = "arrive";
  }
  if (lift.state === "arrive") {
    lift.rise = Math.min(1, lift.rise + wallDt / ARRIVE);
    if (lift.rise === 1) {
      lift.state = "idle";
      autoChange.restart();
    }
  }
  if (settled) {
    // C and the checkbox fade the case on a piece that stays.
    const target = params.glassCase() ? 1 : 0;
    lift.glass += Math.sign(target - lift.glass) * Math.min(Math.abs(target - lift.glass), wallDt / GLASS_FADE);
  }
  // Only a piece at rest follows the panel; a landing piece keeps the look it was swapped in with.
  if (settled) {
    look.honeyFill = params.honeyFill();
    look.honey = params.honey();
  }
  if (lift.state !== "idle") pipeline.restartAccumulation(false);

  const k = Math.min(1, wallDt * 10);
  // Snap the comb's look while it is hidden, ease it while it shows.
  eased.honeyFill += (look.honeyFill - eased.honeyFill) * (lift.rise === 0 ? 1 : k);
  eased.wallThick += (params.wallThick() - eased.wallThick) * k;
  eased.sss += (params.sss() - eased.sss) * k;
  eased.glassIor += (params.glassIor() - eased.glassIor) * k;
  eased.glassDispersion += (params.glassDispersion() - eased.glassDispersion) * k;
  eased.glassFrost += (params.glassFrost() - eased.glassFrost) * k;
  eased.glassTint += (params.glassTint() - eased.glassTint) * k;
  // The room holds while the piece leaves, fades to the new look while the next one comes down, and follows the
  // slider on a piece that stays.
  if (lift.state === "arrive") {
    room.t = Math.min(1, room.t + wallDt / ARRIVE);
    room.fill = room.from + (room.to - room.from) * smooth(0, 1, room.t);
  } else if (settled) room.fill += (look.honeyFill - room.fill) * Math.min(1, wallDt * 2.5);

  const f = eased.honeyFill;
  const u = honeycomb.uniforms;
  const h = HONEYS[look.honey] ?? HONEYS.wildflower;
  const waxT = smooth(0.1, 0.8, f);
  u.uHoneyFill.value = f;
  u.uDry.value = 1 - smooth(0.04, 0.35, f);
  u.uWallThick.value = eased.wallThick;
  u.uSssStrength.value = eased.sss * (0.6 + 0.6 * smooth(0.1, 0.9, f));
  const g = lift.glass;
  u.uGlassCase.value = g * g * (3 - 2 * g);
  lerpHex(u.uWaxColor.value, DRY.wax, FULL.wax, waxT);
  lerpHex(u.uWaxRimColor.value, DRY.waxRim, FULL.waxRim, waxT);
  u.uHoneyColor.value.set(h.honey);
  u.uDeepColor.value.set(h.deep);
  u.uGlowColor.value.set(h.glow);

  const w = smooth(0.2, 0.95, room.fill);
  roomUniforms.uSurround.value = DRY.surround + (FULL.surround - DRY.surround) * w;
  u.uKey.value.setRGB(1, 1, 1).lerp(WARM_KEY, w);
  globalUniforms.lightColor.value.copy(keyColor).multiply(u.uKey.value);
  // The back light stays behind the piece from the camera, a little to one side and above, so the comb always glows.
  backDir.copy(objCenter).sub(camera.position).setY(0).normalize().applyAxisAngle(UP, 0.3);
  u.uBackDir.value.set(backDir.x, 0.25, backDir.z).normalize();
  u.uBack.value.copy(u.uKey.value).multiplyScalar(params.backlight());
  globalUniforms.envIntensity.value = envIntensity * (DRY.ambient + (FULL.ambient - DRY.ambient) * w);
  pipeline.exposure = DRY.exposure + (FULL.exposure - DRY.exposure) * w;

  glassCase.uniforms.uGlassIor.value = eased.glassIor;
  glassCase.uniforms.uDispersion.value = eased.glassDispersion;
  glassCase.uniforms.uGlassFrost.value = eased.glassFrost;
  glassCase.uniforms.uGlassTint.value = eased.glassTint;

  if (dt > 0) {
    // The camera circles the piece; the piece stays still.
    const a = dt * params.spin();
    camera.position.sub(controls.target).applyAxisAngle(UP, a).add(controls.target);
    // The key stays behind the piece from the camera, swaying to either side, so the comb is always lit through.
    swayPhase += dt * params.lightOrbit();
  }
  const camAz = Math.atan2(camera.position.x - controls.target.x, camera.position.z - controls.target.z);
  const want = camAz + Math.PI + 0.75 * Math.sin(swayPhase) - keyAzimuth;
  const gap = Math.atan2(Math.sin(want - lightAngle), Math.cos(want - lightAngle));
  lightAngle += started ? gap * (1 - Math.exp(-wallDt * 1.5)) : gap;
  orbitM3.setFromMatrix4(orbitM4.makeRotationY(lightAngle));
  globalUniforms.lightDirection.value.copy(keyDirection).applyMatrix3(orbitM3);
  globalUniforms.envRotation.value.copy(orbitM3).transpose();
  // Leaves accelerating upward, arrives slowing to a soft landing.
  const r = lift.rise;
  const e = lift.state === "away" ? 1 - (1 - r) * (1 - r) : 1 - Math.pow(1 - r, 3);
  placePiece(1 - e, wallDt);
  glassCase.syncFrom(honeycomb);

  stepView(1 - Math.exp(-wallDt * (lift.rise === 0 ? 4 : 2.2)));
  started = true;
  controls.update();
  keepInSet();
  // Shallow focus on the piece's centre; phones skip it.
  pipeline.dof.focus = camera.position.distanceTo(objCenter);
  pipeline.dof.aperture = pipeline.quality === "high" || pipeline.quality === "capture" ? 0.006 : 0;
  pipeline.render(scene, camera, time);
});
