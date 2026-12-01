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
  addActionButton,
  addActionLink,
  showSoundHint,
  onPause,
  isRunning,
  setRunning,
  setPixelRatioScale,
  Maf,
} from "common";
import { GUI, effect } from "guspira";
import { PerspectiveCamera, Vector2, Vector3 } from "three";
import { precalculateNebulas } from "./nebula.js";
import { createWorlds, WORLD_ORDER } from "./worlds.js";
import { createPortalSystem, PORTAL_SHAPES, portalLightLevel, portalRevealsNext } from "./portal.js";
import { createPostPipeline } from "./post.js";
import { createAudioEngine } from "./audio.js";
import { createMusic } from "./music.js";
import { createTimeline } from "./timeline.js";
import { createAutoChange } from "modules/autoChange.js";
import { PALETTES, WORLD_DISTRIBUTIONS, WORLD_GRADES, paletteToColors, pickVariation } from "./themes.js";

const defaults = {
  quality: "medium",
  mode: "song",
  scene: "auto",
  portals: true,
  shape: "auto",
  speed: 1.0,
  cadence: 8.0,
  bloom: 0.36,
  radialBlur: 0.1,
  glowLines: 1.0,
  sound: false,
  auto: true,
  autoTime: 6,
};

// Worlds in the auto-cycle (crystal cavern disabled)
const ACTIVE_WORLDS = WORLD_ORDER.filter((n) => n !== "crystal");

const params = fromDefaults(defaults);

// Quality and mode are picked on the loading screen, starting from the ones in the url; the flight starts on Go.
// Recordings skip it and render at high quality
const startPicked = new Promise((resolve) => {
  const el = document.getElementById("start-pick");
  const q = new URLSearchParams(location.search);
  if (!el || q.has("capture")) {
    el?.remove();
    if (q.has("capture") && !q.has("_quality")) params.quality.set("high");
    resolve();
    return;
  }
  const pick = {
    quality: ["high", "medium", "low"].includes(q.get("_quality")) ? q.get("_quality") : "medium",
    mode: ["beat", "free", "infinite"].includes(q.get("mode")) ? q.get("mode") : "song",
  };
  const sync = () => {
    for (const row of el.querySelectorAll(".row")) {
      for (const b of row.querySelectorAll("button")) b.classList.toggle("on", b.dataset.v === pick[row.dataset.group]);
    }
  };
  for (const row of el.querySelectorAll(".row")) {
    for (const b of row.querySelectorAll("button")) {
      b.addEventListener("click", () => {
        pick[row.dataset.group] = b.dataset.v;
        sync();
      });
    }
  }
  sync();
  el.classList.add("shown");
  el.querySelector("#pick-go").addEventListener("click", () => {
    params.quality.set(pick.quality);
    params.mode.set(pick.mode);
    el.classList.remove("shown");
    setTimeout(() => el.remove(), 500);
    resolve();
  });
});
const load = {
  music: loadingStep(2, "Loading the music…"),
  nebula: loadingStep(2, "Simulating 3D nebula…"),
  worlds: loadingStep(2, "Shaping worlds…"),
  compile: loadingStep(3, "Compiling portals…"),
};

// Downloads while the rest loads; play() waits for the first frame and every world's shaders
const music = createMusic({ onProgress: load.music.set });
load.music.track(music.loaded);
let worldsCompiled = false;
let musicStarted = false;
let compiledAt = 0;

// The soundtrack's sections (8-bar phrases at 126 BPM, 15.24 s each, some split on bar lines where the music turns) and the world for each; a crossing lands on each
// boundary. Space runs from the fade-out through the loop into the intro, so the first crossing is at 0:15.
const SONG_LENGTH = 169.77;
const SONG_SCHEDULE = [
  { at: 15.24, world: "water" },
  { at: 22.86, world: "peaks" },
  { at: 30.48, world: "blocks" },
  { at: 38.1, world: "water" },
  { at: 45.71, world: "grid" },
  { at: 53.33, world: "peaks" },
  { at: 60.95, world: "clouds" },
  { at: 76.19, world: "blocks" },
  { at: 91.43, world: "volcanic" },
  { at: 106.67, world: "dunes" },
  { at: 121.9, world: "spires" },
  { at: 129.52, world: "water" },
  { at: 137.14, world: "grid" },
  { at: 144.76, world: "clouds" },
  { at: 152.38, world: "water" },
  { at: 160.0, world: "space" },
];
// Until the visitor randomizes, worlds and crossings follow the song
let songMode = true;
let songSeg = SONG_SCHEDULE.length - 1;
let lastCrossTime = -1e9;
// Where the current leg started (above 0 when a short section starts it partway), so steering spans the rest of it
let legStartCycle = 0;
// The leg's progress implied by the song clock for the leg ending at the boundary `ahead` sections on
function songCycle(ahead, legDist, speedParam, time) {
  const legSecs = legDist / (FLIGHT_SPEED * speedParam);
  const len = music.duration || SONG_LENGTH;
  const boundary = SONG_SCHEDULE[(songSeg + ahead) % SONG_SCHEDULE.length].at;
  const toBoundary = (((boundary - songClock(time)) % len) + len) % len;
  return 1 - toBoundary / legSecs;
}
// On the beat: the soundtrack's off beats (2 and 4 at 126 BPM; a quarter beat before 3 in the slow stretches, none in space's intro and
// outro), the next one due, and the clock last frame
const BEAT = 60 / 126;
const SLOW_BEATS = [
  [45.71, 60.95], // grid and peaks
  [106.67, 121.9], // dunes
  [121.9, 129.52], // spires
];
const NO_BEATS = [
  [0, 15.24],
  [160.0, SONG_LENGTH],
];
const beatHits = [];
for (let k = 0; k * BEAT < SONG_LENGTH; k++) {
  const t = k * BEAT;
  if (NO_BEATS.some(([a, b]) => t > a && t < b)) continue;
  const slow = SLOW_BEATS.some(([a, b]) => t > a && t < b);
  if (slow ? k % 4 !== 2 : k % 2 !== 1) continue;
  // In the slow stretches, a quarter beat ahead of beat 3
  beatHits.push(slow ? t - BEAT * 0.25 : t);
}
let beatIdx = 0;
let beatClock = -1;
const songWorldIdx = (offset) => ACTIVE_WORLDS.indexOf(SONG_SCHEDULE[(songSeg + offset) % SONG_SCHEDULE.length].world);
// Seconds on the soundtrack's clock: held at 0 until it plays; without music, counted from the end of loading
function songClock(time) {
  const t = music.time;
  const len = music.duration || SONG_LENGTH;
  if (t !== null) return t % len;
  return worldsCompiled ? (time - compiledAt) % len : 0;
}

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
const PORTAL_SCALE = 40;
// Flight speed in world units per second at speed 1
const FLIGHT_SPEED = 60;
// The next portal appears right after a crossing, fixed in the world a full leg ahead
const OPEN_START = 0.03;
const post = createPostPipeline(renderer);
const audio = createAudioEngine();

// Pointer parallax; the warp boost has no input (kept at 0)
const pointer = new Vector2(0, 0);
const pointerSmooth = new Vector2(0, 0);
const pointerBoost = false;
let boostSmooth = 0;

window.addEventListener("pointermove", (e) => {
  pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
  pointer.y = -((e.clientY / window.innerHeight) * 2 - 1);
});


// Sequence & continuous flight state (2-deep lookahead: current -> next -> afterNext so crossings do ZERO generation work!)
let currentShapeIdx = 0;
let cycleT = 0.0; // 0..1 within current world leg
let travelZ = 0.0;

const readyWorlds = new Set();

// The sequence alternates realistic and abstract worlds; each kind is drawn from a shuffled bag, so every world of
// a kind shows up once before any of them repeats
const ABSTRACT_WORLDS = new Set(["spires", "blocks", "grid"]);
const isAbstract = (i) => ABSTRACT_WORLDS.has(ACTIVE_WORLDS[i]);
const worldBags = { abstract: [], real: [], all: [] };
const lastDrawn = { abstract: -1, real: -1, all: -1 };
// Infinite mode draws from one bag of every world instead of alternating kinds, and a change opens the next portal
let infiniteMode = false;
let portalRequested = false;

const worldPool = (abstract) => ACTIVE_WORLDS.map((_, i) => i).filter((i) => isAbstract(i) === abstract);

// Appends a shuffled round of the kind's worlds, not starting with the one drawn last
function refillBag(kind, pool) {
  const fresh = [...pool];
  for (let tries = 0; tries < 8; tries++) {
    for (let i = fresh.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
    }
    if (fresh.length < 2 || fresh[0] !== lastDrawn[kind]) break;
  }
  worldBags[kind].push(...fresh);
}

function drawWorldIdx(abstract, exclude) {
  const kind = infiniteMode ? "all" : abstract ? "abstract" : "real";
  const pool = infiniteMode ? ACTIVE_WORLDS.map((_, i) => i) : worldPool(abstract);
  if (pool.length === 0) return drawWorldIdx(!abstract, exclude);
  const bag = worldBags[kind];
  if (!bag.some((i) => !exclude.includes(i))) refillBag(kind, pool);
  const allowed = bag.filter((i) => !exclude.includes(i));
  // Prefer a world whose shaders have finished compiling, so a crossing never compiles on the spot
  const pick = allowed.find((i) => readyWorlds.has(ACTIVE_WORLDS[i])) ?? allowed[0] ?? pool[0];
  const at = bag.indexOf(pick);
  if (at >= 0) bag.splice(at, 1);
  lastDrawn[kind] = pick;
  return pick;
}

// The world after prevIdx: the other kind, never one of the worlds in exclude
function nextWorldAfter(prevIdx, exclude = []) {
  return drawWorldIdx(!isAbstract(prevIdx), [prevIdx, ...exclude]);
}

// Sequence & continuous flight state (2-deep lookahead: current -> next -> afterNext so crossings do ZERO generation work!)
let currentWorldIdx = Math.max(0, ACTIVE_WORLDS.indexOf("space"));
{
  // The opening world counts as drawn from its bag
  const kind = isAbstract(currentWorldIdx) ? "abstract" : "real";
  refillBag(kind, worldPool(isAbstract(currentWorldIdx)).filter((i) => i !== currentWorldIdx));
  lastDrawn[kind] = currentWorldIdx;
}
let nextWorldIdx = songMode ? songWorldIdx(1) : nextWorldAfter(currentWorldIdx);
let afterNextWorldIdx = songMode ? songWorldIdx(2) : nextWorldAfter(nextWorldIdx, [currentWorldIdx]);

// Track per-world last distribution & active/upcoming/after-next variations so every visit feels brand new
const lastDistByWorld = {};
let currentVariation = pickVariation(ACTIVE_WORLDS[currentWorldIdx], -1, -1);
let nextVariation = pickVariation(ACTIVE_WORLDS[nextWorldIdx], currentVariation.paletteIdx, -1);
let afterNextVariation = pickVariation(ACTIVE_WORLDS[afterNextWorldIdx], nextVariation.paletteIdx, -1);
lastDistByWorld[ACTIVE_WORLDS[currentWorldIdx]] = currentVariation.distIdx;
lastDistByWorld[ACTIVE_WORLDS[nextWorldIdx]] = nextVariation.distIdx;
lastDistByWorld[ACTIVE_WORLDS[afterNextWorldIdx]] = afterNextVariation.distIdx;
effect(() => worlds.byName.blocks?.setGlowLines(params.glowLines()));
// Pixel ratio: the device's on high; medium is 3/4 of it, at most 1; low is half of medium (as a scale of common's ratio,
// capped by ?dpr)
effect(() => {
  const base = Math.min(window.devicePixelRatio, parseFloat(new URLSearchParams(location.search).get("dpr")) || 2);
  const medium = Math.min(base * 0.75, 1);
  const ratio = { high: base, medium, low: medium * 0.5 }[params.quality()] ?? base;
  setPixelRatioScale(ratio / base);
});
worlds.byName[ACTIVE_WORLDS[currentWorldIdx]].applyVariation(currentVariation);
worlds.byName[ACTIVE_WORLDS[nextWorldIdx]].applyVariation(nextVariation);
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

// Picks the world after next and gives it a fresh look (its GPU warmup goes on a later frame)
function prepareAfterNext() {
  pendingPrepareAfterNext = false;
  afterNextWorldIdx = songMode ? songWorldIdx(2) : nextWorldAfter(nextWorldIdx, [currentWorldIdx]);
  const afterName = ACTIVE_WORLDS[afterNextWorldIdx];
  // A world on screen now (or next) keeps its look; it comes back as it is
  if (afterNextWorldIdx === currentWorldIdx) afterNextVariation = currentVariation;
  else if (afterNextWorldIdx === nextWorldIdx) afterNextVariation = nextVariation;
  else {
    afterNextVariation = pickVariation(afterName, nextVariation.paletteIdx, lastDistByWorld[afterName] ?? -1);
    lastDistByWorld[afterName] = afterNextVariation.distIdx;
    const afterWorld = worlds.byName[afterName];
    afterWorld.applyVariation(afterNextVariation);
    pendingWarmupWorld = afterWorld;
  }
}

function advanceWorld() {
  // A leg too short (or too far behind the song) for its quiet frame still gets its world after next before the swap
  if (pendingPrepareAfterNext) prepareAfterNext();
  legStartCycle = 0;
  if (songMode) songSeg = (songSeg + 1) % SONG_SCHEDULE.length;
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
  portalRequested = true;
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
const soundButton = addActionButton("../assets/sound.svg", "Sound", () => toggleMusic());
addActionLink("../assets/gallery.svg", "Gallery: The Worlds Beyond the Portals", "gallery/");
function toggleMusic() {
  music.setEnabled(!music.enabled);
  // Free mode starts silent: turning the sound on starts the track
  if (music.enabled && musicStarted) music.play();
  soundButton.querySelector("img").src = `../assets/${music.enabled ? "sound" : "sound-off"}.svg`;
}
addKey("KeyM", "toggle sound", toggleMusic);
onPause((running) => music.setPaused(!running));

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
gui.addCheckbox("Soundscape (drones)", params.sound, { randomizable: false });
gui.addButton("Open Next Portal", () => triggerNextPortalNow());
showHint(
  "R random world · N new variation · M sound",
  "Tap {randomize} for a new world",
);
showSoundHint(() => !music.running && params.mode() !== "free" && params.mode() !== "infinite");
gui.show();

onResize((w, h, dpr) => {
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  post.setSize(w, h, dpr);
  portalSystem.setSize(w, h, dpr);
});

// New looks for the current, next and after-next worlds
function applySequenceVariations() {
  const curName = resolveCurrentWorldName();
  const nxtName = resolveNextWorldName();
  const afterName = ACTIVE_WORLDS[afterNextWorldIdx];
  currentVariation = pickVariation(curName, currentVariation.paletteIdx, lastDistByWorld[curName] ?? -1);
  lastDistByWorld[curName] = currentVariation.distIdx;
  nextVariation = pickVariation(nxtName, currentVariation.paletteIdx, lastDistByWorld[nxtName] ?? -1);
  lastDistByWorld[nxtName] = nextVariation.distIdx;
  afterNextVariation = pickVariation(afterName, nextVariation.paletteIdx, lastDistByWorld[afterName] ?? -1);
  lastDistByWorld[afterName] = afterNextVariation.distIdx;
  if (nxtName === curName) nextVariation = currentVariation;
  if (afterName === curName) afterNextVariation = currentVariation;
  else if (afterName === nxtName) afterNextVariation = nextVariation;
  worlds.byName[afterName].applyVariation(afterNextVariation);
  worlds.byName[nxtName].applyVariation(nextVariation);
  worlds.byName[curName].applyVariation(currentVariation);
  pendingPrepareAfterNext = false;
}

// Debug player (T or ?timeline): jumping to a time puts the music there and the flight in that section's world
let lastFrameTime = 0;
function seekSong(t) {
  const len = music.duration || SONG_LENGTH;
  t = Math.min(Math.max(t, 0), len - 0.05);
  songMode = true;
  if (params.scene() !== "auto") params.scene.set("auto");
  songSeg = SONG_SCHEDULE.length - 1;
  for (let i = 0; i < SONG_SCHEDULE.length; i++) if (SONG_SCHEDULE[i].at <= t) songSeg = i;
  currentWorldIdx = songWorldIdx(0);
  nextWorldIdx = songWorldIdx(1);
  afterNextWorldIdx = songWorldIdx(2);
  applySequenceVariations();
  cycleT = -1;
  legStartCycle = 0;
  lastCrossTime = -1e9;
  music.seek(t);
  if (music.time === null) compiledAt = lastFrameTime - t;
}
const timeline = createTimeline({
  schedule: SONG_SCHEDULE,
  length: SONG_LENGTH,
  onSeek: seekSong,
  onPlayPause: () => setRunning(!isRunning()),
});
timeline.setVisible(new URLSearchParams(location.search).has("timeline"));
addKey("KeyT", "song timeline (debug)", () => timeline.setVisible(!timeline.visible));

onRandomize(() => {
  // R cuts to a new world as in the other modes; in Infinite it then holds there until the next change's portal
  portalRequested = false;
  songMode = false;
  const curIdxBefore = ACTIVE_WORLDS.indexOf(resolveCurrentWorldName());
  const prevIdx = curIdxBefore >= 0 ? curIdxBefore : currentWorldIdx;
  currentWorldIdx = drawWorldIdx(Math.random() < 0.5, [prevIdx]);
  if (params.scene() !== "auto") {
    params.scene.set(ACTIVE_WORLDS[currentWorldIdx]);
  }
  nextWorldIdx = nextWorldAfter(currentWorldIdx);
  afterNextWorldIdx = nextWorldAfter(nextWorldIdx, [currentWorldIdx]);
  currentShapeIdx = Math.floor(Math.random() * PORTAL_SHAPES.length);

  applySequenceVariations();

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
  return Promise.all([...pending, w.assetsReady]).then(() => {
    const prev = renderer.getRenderTarget();
    post.rtNext.scissor.set(0, 0, 1, 1);
    post.rtNext.scissorTest = true;
    renderer.setRenderTarget(post.rtNext);
    // The late scene samples a target's depth texture, so it isn't drawn into a target here (feedback loop)
    for (const sc of scenes) if (sc !== w.lateScene) renderer.render(sc, camera);
    post.rtNext.scissorTest = false;
    renderer.setRenderTarget(prev);
    return warmWorldPasses(w);
  }).then(() => readyWorlds.add(w.name));
}

// The passes a world draws from inside update() (shadow maps, mirrors, its half-res sky) use its own scenes, which the
// compile above never sees: run its updates (as the current world, and as the one shown through the portal) with
// drawing captured instead, compile what they would draw in parallel, then run them for real once, so their first
// frame on screen neither compiles a shader nor allocates a target
async function warmWorldPasses(w) {
  const ctxs = [false, true].map((isPreview) => ({
    time: 10,
    dt: 0,
    travelZ: 0,
    speed: 1,
    boost: 0,
    portalPos: new Vector3(0, 0, -300),
    portalOpen: 0.5,
    portalColor: currentVariation.palette.accent,
    camPos: camera.position,
    camera,
    renderer,
    portalSystem: isPreview ? null : portalSystem,
    portalScale: PORTAL_SCALE,
    portalShape: "circle",
    nextScene: isPreview ? null : worlds.list.find((o) => o !== w)?.scene ?? null,
    isPreview,
    previewOpen: isPreview ? 0.5 : 0,
    target: isPreview
      ? { width: post.rtNext.width, height: post.rtNext.height, scissor: null }
      : { width: post.rtMain.width, height: post.rtMain.height, scissor: null },
  }));
  const drawn = [];
  const realRender = renderer.render;
  renderer.render = (scene, cam) => drawn.push([scene, cam, renderer.getRenderTarget()]);
  const prevT = renderer.getRenderTarget();
  try {
    for (const ctx of ctxs) w.update(ctx);
  } catch (e) {
    console.warn(`warm-up of ${w.name}:`, e);
  } finally {
    renderer.render = realRender;
  }
  const jobs = [];
  for (const [scene, cam, rt] of drawn) {
    renderer.setRenderTarget(rt);
    jobs.push(renderer.compileAsync(scene, cam));
  }
  renderer.setRenderTarget(prevT);
  await Promise.all(jobs);
  try {
    for (const ctx of ctxs) w.update(ctx);
  } catch (e) {
    console.warn(`warm-up of ${w.name}:`, e);
  }
  renderer.setRenderTarget(prevT);
}

{
  // Every world compiles and warms up behind the loader (in parallel), so no crossing ever compiles or allocates
  portalSystem.attachTo(worlds.byName[resolveCurrentWorldName()].scene);
  let done = 0;
  await Promise.all(ACTIVE_WORLDS.map((n) => compileWorld(worlds.byName[n]).then(() => load.compile.set(++done / ACTIVE_WORLDS.length))));
  worldsCompiled = true;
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
  const legDist = cadenceParam * FLIGHT_SPEED;

  if (dt > 0 && !freezeCycle) {
    // One slow frame doesn't throw the flight forward
    const stepZ = Math.min(dt, 1 / 30) * FLIGHT_SPEED * effectiveSpeed;
    travelZ += stepZ;
    if (portalsEnabled) {
      cycleT += stepZ / legDist;
    } else {
      cycleT = 0.25;
    }
  }

  // Each frame's step is capped, so slow frames leave the flight behind the song: it catches up (before the crossing
  // check, so it never carries the camera past a portal without crossing it)
  const following = songMode && params.scene() === "auto" && portalsEnabled && !freezeCycle;
  if (following && cycleT >= OPEN_START && dt > 0) {
    const len = music.duration || SONG_LENGTH;
    const boundary = SONG_SCHEDULE[(songSeg + 1) % SONG_SCHEDULE.length].at;
    const toBoundary = ((((boundary - songClock(time)) % len) + 1.5 * len) % len) - 0.5 * len;
    const behind = 1 - toBoundary / (legDist / (FLIGHT_SPEED * speedParam)) - cycleT;
    if (behind > 0) cycleT += Math.min(behind, 0.1) * Math.min(1, dt * 4);
  }

  // On the beat: a new variation of the current world every two beats, through crossings too; a jump of the
  // clock (start, loop, seek) only catches up
  if (params.mode() === "beat" && !freezeCycle && dt > 0) {
    const clock = songClock(time);
    const step = clock - beatClock;
    if (step < 0) beatIdx = 0;
    let hit = false;
    while (beatIdx < beatHits.length && beatHits[beatIdx] <= clock) {
      beatIdx++;
      hit = true;
    }
    if (hit && step >= 0 && step < 0.25) randomizeCurrentWorldVariables();
    beatClock = clock;
  }

  // Infinite mode: the flight stays in the world, the portal not yet open, until a change asks for it
  if (infiniteMode && !portalRequested && portalsEnabled) cycleT = Math.min(cycleT, OPEN_START - 0.001);

  // Trigger 100% seamless swap when portal reaches the camera plane (cycleT >= 1.0)
  let crossed = false;
  if (portalsEnabled && cycleT >= 1.0) {
    advanceWorld();
    lastCrossTime = time;
    crossed = true;
  }

  // Following the song, a leg holds until its portal must appear to cross on the next section boundary; from there
  // the flight runs as usual. It applies on the crossing frame too, so the new leg starts where it will stay.
  if (following && (cycleT < OPEN_START || crossed)) cycleT = songCycle(1, legDist, speedParam, time);
  if (crossed) legStartCycle = Maf.clamp(cycleT, 0, 0.9);
  if (crossed && infiniteMode) {
    portalRequested = false;
    autoChange?.restart();
  }

  const openStart = OPEN_START;
  const openProgress = portalsEnabled && cycleT >= openStart ? Maf.clamp((cycleT - openStart) / (1.0 - openStart), 0, 1) : 0;

  // Quiet-frame lookahead pre-generation: while flying in the current world before the portal opens,
  // prepare the "after-next" world (2 steps ahead) and do a 1x1-scissored GPU warmup so crossing has ZERO hitch!
  if (openProgress < 0.18) {
    // Not right at a crossing: a hitch there reads as the flight surging forward
    if (pendingPrepareAfterNext && (cycleT > 0.04 || (infiniteMode && !portalRequested)) && time - lastCrossTime > 0.6) {
      prepareAfterNext();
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
  if (!portalRevealsNext(openProgress) && !pendingPrepareAfterNext && !pendingWarmupWorld) {
    nebula.stepBackground(renderer, worlds.byName.space.getActiveNebulaTexture());
  }

  // Portal is fixed in the world: its distance shrinks exactly as the camera travels
  const portalZ = -0.65 - (1.0 - cycleT) * legDist;

  const curName = resolveCurrentWorldName();
  const nxtName = resolveNextWorldName();
  const curWorld = worlds.byName[curName] || worlds.list[0];
  const nxtWorld = worlds.byName[nxtName] || worlds.list[1];
  const shapeName = resolveShapeName();

  // Smooth C1-continuous S-curve from prevOffset (at cycleT=0) -> portalOffset (at cycleT=1)
  const legT = Maf.clamp((cycleT - legStartCycle) / (1 - legStartCycle), 0, 1);
  const steer = legT * legT * (3.0 - 2.0 * legT);
  const baseX = Maf.lerp(prevOffsetX, portalOffsetX, steer);
  const baseY = Maf.lerp(prevOffsetY, portalOffsetY, steer);

  // Sway & banking envelope is 0 at BOTH cycleT=0 and cycleT=1 so crossing has zero angle/pos jump
  const swayEnv = Maf.smoothStep(0.0, 1.8, time - lastCrossTime) * (1.0 - Maf.smoothStep(0.76, 0.98, cycleT));
  const swayX = (Math.sin(time * 0.55) * 1.1 + pointerSmooth.x * 2.2) * swayEnv;
  const swayY = (Math.cos(time * 0.42) * 0.55 + pointerSmooth.y * 1.4) * swayEnv;

  camera.position.set(baseX + swayX, baseY + swayY, 0);
  portalWorldPos.set(portalOffsetX, portalOffsetY, portalZ);
  // Where the next world's own portal will be once we cross, so it looks the same before and after
  const futureCycle = following ? songCycle(2, legDist, speedParam, time) : cycleT - 1;
  futurePortalPos.set(futureOffsetX, futureOffsetY, -0.65 - (1.0 - futureCycle) * legDist);

  // Look ahead smoothly along the S-curve; dead-straight through portal at cycleT=0 and cycleT=1
  const lookAheadX = baseX + (portalOffsetX - prevOffsetX) * 0.18 * swayEnv + Math.sin(time * 0.4) * 1.4 * swayEnv;
  const lookAheadY = baseY + (portalOffsetY - prevOffsetY) * 0.12 * swayEnv + Math.cos(time * 0.35) * 0.45 * swayEnv;
  camera.lookAt(lookAheadX, lookAheadY, -60);

  // Banking roll also smoothly returns to 0 at portal entry/exit
  const bankAngle = (-(portalOffsetX - prevOffsetX) * 0.012 - pointerSmooth.x * 0.08) * swayEnv;
  camera.rotation.z += bankAngle;

  // Continuous FOV across crossings (only widens smoothly on warp boost)
  const targetFov = 68 + boostSmooth * 18;
  if (Math.abs(camera.fov - targetFov) > 0.05) {
    camera.fov = targetFov;
    camera.updateProjectionMatrix();
  }

  // Radial blur centres on the portal, easing to the screen centre around crossings so it never jumps
  projScratch.copy(portalWorldPos).project(camera);
  const centreW = Math.max(1 - Maf.smoothStep(legStartCycle, legStartCycle + 0.15, cycleT), Maf.smoothStep(0.7, 0.97, cycleT));
  portalScreenPos.set(
    Maf.lerp(Maf.clamp(projScratch.x * 0.5 + 0.5, 0.15, 0.85), 0.5, centreW),
    Maf.lerp(Maf.clamp(projScratch.y * 0.5 + 0.5, 0.15, 0.85), 0.5, centreW),
  );

  // Attach & update portal geometry BEFORE curWorld.update so planar reflection FBOs (Grid & Water) reflect all portal elements!
  const renderNext = portalRevealsNext(openProgress) && nxtWorld !== curWorld;
  portalSystem.attachTo(curWorld.scene);
  portalSystem.update({
    time,
    shapeName,
    openProgress,
    age: openProgress > 0 ? (cycleT - openStart) * legDist : 0,
    fadeIn: Maf.smoothStep(0.0, 0.8, time - lastCrossTime),
    position: portalWorldPos,
    rotationY: 0,
    rotationZ: 0,
    nextTexture: renderNext ? post.rtNext.texture : post.rtMain.texture,
    baseScale: PORTAL_SCALE,
    palette: nextVariation.palette,
    targetWidth: post.rtMain.width,
    targetHeight: post.rtMain.height,
    camPos: camera.position,
  });

  // The portal lights the world only as it comes close: none while far ahead (a short leg's portal appears right at a
  // crossing), half at 300 units, all of it from 150
  // Kept above 0 while the portal shows: materials also read it as "a portal is open" (portalClipVis)
  const portalLight = openProgress > 0.002 ? Math.max(1e-4, portalLightLevel(openProgress) * Maf.clamp((450 + portalWorldPos.z) / 300, 0, 1)) : 0;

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
    portalScale: PORTAL_SCALE,
    portalShape: shapeName,
    nextScene: renderNext ? nxtWorld.scene : null,
    isPreview: false,
    previewOpen: 0,
    target: { width: post.rtMain.width, height: post.rtMain.height, scissor: null },
  };

  // Update next world FIRST (only once the portal membrane starts showing it)
  // so reflective current worlds (Grid / Water) can render nxtWorld from reflCamera for optically exact through-portal reflections!
  let nextScissor = null;
  if (renderNext) {
    // Compute exact per-shape 2D pixel scissor box around the portal in rtNext so pixels outside the portal do ZERO shading!
    const pZ = -portalWorldPos.z;
    if (pZ > 4.0) {
      const halfH = Math.tan((camera.fov * Math.PI) / 360.0) * pZ;
      const halfW = halfH * camera.aspect;
      // Tight per-shape bounding half-extents in local coords + small refraction margin
      const radX = PORTAL_SCALE * (shapeName === "monolith" ? 0.34 : shapeName === "square" ? 0.96 : 1.08);
      const radY = PORTAL_SCALE * (shapeName === "monolith" ? 1.09 : shapeName === "square" ? 0.96 : 1.08);
      const dx = portalWorldPos.x - camera.position.x;
      const dy = portalWorldPos.y - camera.position.y;
      const ndcMinX = (dx - radX) / halfW;
      const ndcMaxX = (dx + radX) / halfW;
      const ndcMinY = (dy - radY) / halfH;
      const ndcMaxY = (dy + radY) / halfH;
      const pad = 0.032;
      const u0 = Maf.clamp((ndcMinX * 0.5 + 0.5) - pad, 0, 1);
      const u1 = Maf.clamp((ndcMaxX * 0.5 + 0.5) + pad, 0, 1);
      let v0 = Maf.clamp((ndcMinY * 0.5 + 0.5) - pad, 0, 1);
      const v1 = Maf.clamp((ndcMaxY * 0.5 + 0.5) + pad, 0, 1);
      // An opaque floor in the current world hides the part of the portal below it
      if (curWorld.portalFloorY !== undefined && camera.position.y > curWorld.portalFloorY) {
        camera.updateMatrixWorld();
        let floorNdc = 1;
        for (let sx = -1; sx <= 1; sx += 2) {
          projScratch.set(portalWorldPos.x + sx * radX, curWorld.portalFloorY, portalWorldPos.z).project(camera);
          floorNdc = Math.min(floorNdc, projScratch.y);
        }
        v0 = Math.max(v0, Maf.clamp((floorNdc * 0.5 + 0.5) - pad, 0, 1));
      }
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
      portalSystem: null,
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
  const radialBlur = params.radialBlur() * (0.4 + boostSmooth * 2.45);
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
  music,
  seekSong,
  // Resolves once every world's shaders are compiled (recordings start after it)
  async preload() {
    while (!worldsCompiled) await new Promise((r) => setTimeout(r, 100));
  },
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

await startPicked;
// Free mode: no music and no portals; R and N change the world
if (params.mode() === "free") {
  songMode = false;
  params.portals.set(false);
  music.setEnabled(false);
  soundButton.querySelector("img").src = "../assets/sound-off.svg";
}
// Infinite mode: the other days' auto change, where every change is a portal into the next world from a shuffled bag
// of every world; no music
let autoChange = null;
if (params.mode() === "infinite") {
  songMode = false;
  infiniteMode = true;
  // Free mode or the panel may have left portals off or a world pinned in the url; neither works here
  params.portals.set(true);
  params.scene.set("auto");
  autoChange = createAutoChange({
    enabled: params.auto,
    every: params.autoTime,
    gui,
    ready: () => !portalRequested,
    onChange: () => (portalRequested = true),
  });
  music.setEnabled(false);
  soundButton.querySelector("img").src = "../assets/sound-off.svg";
  // The opening world counts as drawn from the bag
  refillBag("all", ACTIVE_WORLDS.map((_, i) => i).filter((i) => i !== currentWorldIdx));
  lastDrawn.all = currentWorldIdx;
  nextWorldIdx = nextWorldAfter(currentWorldIdx);
  afterNextWorldIdx = nextWorldAfter(nextWorldIdx, [currentWorldIdx]);
  applySequenceVariations();
}
// Closes the panel after the mode's own controls (Infinite adds the auto change ones), as on the other days
gui.addSeparator();
gui.addText(keysHelp());

render(({ time, dt }) => {
  lastFrameTime = time;
  if (!musicStarted && worldsCompiled) {
    musicStarted = true;
    compiledAt = time;
    if (params.mode() !== "free" && params.mode() !== "infinite") music.play();
  }
  autoChange?.update(dt);
  stepFrame(time, dt);
  timeline.update(songClock(time), resolveCurrentWorldName(), resolveNextWorldName(), music.duration, isRunning());
});
