// Builds each shape (coarse SDF grid, hi-res SDF bake, ash origins), then erodes the coarse grid and packs it as a 3D volume.
import { buildShapeData } from "./shapes.js";

let G = 48;
let bound = 1.42;
let ox = -1.42;
let oy = -1.42;
let oz = -1.42;
let seedOffset = 0;

let origSdf = null;
let liveSdf = null;
let nextSdf = null;
let ashAmt = null;
let nextAsh = null;
let dustBurst = null;
let noiseMed = null;
let noiseFine = null;
let noiseGrit = null;
let noiseChunk = null;
let noiseJit = null;
let restLabel = null;
let restCoreLabel = null;
// Scene-speed time at which each cut-off node is lit (Infinity: not cut off).
let doomAt = null;
let doomDist = null;
// Scene-speed time at which each node catches (Infinity: not reached yet); the front spreads from every lit node.
let igniteAt = null;
// Time the front takes to cross one node, by its noise, so the burn grows in fingers rather than a sphere.
let spreadCost = null;
// Per brick: whether its ignition times need relaxing, and the earliest of them.
let relaxDirty = null;
let relaxNext = null;
let brickMinT = null;
let clock = 0;
// Distance through the original solid from its piece's core, 0 (core) .. 1 (farthest tip).
let reach = null;
let labels = null;
let queue = null;
// Scene-speed time of the next island check.
let nextDoom = 0;
// Bricks of BRICK^3 nodes: the step skips those the front can't reach yet; packing covers only those that changed.
const BRICK = 8;
let NB = 6;
let brickActive = null;
let brickDirty = null;
let brickLo = null;
let brickStat = null;
let touchedCount = -1;
let origSolid = 1;
// Solid-node stats that spread each dissolve mode's threshold over the whole piece.
let solidPts = null;
let solidY = [0, 1];
let solidCenter = [0, 0, 0];
let solidRadius = 1;
let noiseRange = [0, 1];
let solidNoise = null;
const CDF_BINS = 128;
const thresholdCdf = new Float32Array(CDF_BINS + 1);

// Float32 -> half-float bits (three's DataUtils tables), so the atlas can be linearly filtered everywhere.
const halfBase = new Uint32Array(512);
const halfShift = new Uint32Array(512);
for (let i = 0; i < 256; i++) {
  const e = i - 127;
  let base, shift;
  if (e < -27) [base, shift] = [0, 24];
  else if (e < -14) [base, shift] = [0x0400 >> (-e - 14), -e - 1];
  else if (e <= 15) [base, shift] = [(e + 15) << 10, 13];
  else if (e < 128) [base, shift] = [0x7c00, 24];
  else [base, shift] = [0x7c00, 13];
  halfBase[i] = base;
  halfBase[i | 0x100] = base | 0x8000;
  halfShift[i] = halfShift[i | 0x100] = shift;
}
const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
function toHalf(v) {
  f32[0] = v;
  const f = u32[0];
  const e = (f >> 23) & 0x1ff;
  return halfBase[e] + ((f & 0x007fffff) >> halfShift[e]);
}

function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

// Fast deterministic 3D integer hash -> [0, 1].
function hash3(ix, iy, iz) {
  let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(iz, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function valueNoise3(x, y, z) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);

  const n000 = hash3(ix, iy, iz);
  const n100 = hash3(ix + 1, iy, iz);
  const n010 = hash3(ix, iy + 1, iz);
  const n110 = hash3(ix + 1, iy + 1, iz);
  const n001 = hash3(ix, iy, iz + 1);
  const n101 = hash3(ix + 1, iy, iz + 1);
  const n011 = hash3(ix, iy + 1, iz + 1);
  const n111 = hash3(ix + 1, iy + 1, iz + 1);

  const nx00 = n000 + (n100 - n000) * ux;
  const nx10 = n010 + (n110 - n010) * ux;
  const nx01 = n001 + (n101 - n001) * ux;
  const nx11 = n011 + (n111 - n011) * ux;
  const nxy0 = nx00 + (nx10 - nx00) * uy;
  const nxy1 = nx01 + (nx11 - nx01) * uy;
  return nxy0 + (nxy1 - nxy0) * uz;
}

// Value of the nearest jittered cell centre (Voronoi), so neighbouring nodes share it in chunks.
function cellNoise(x, y, z) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  let best = Infinity, v = 0;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = ix + dx, cy = iy + dy, cz = iz + dz;
        const fx = cx + hash3(cx, cy, cz) - x;
        const fy = cy + hash3(cx + 71, cy, cz) - y;
        const fz = cz + hash3(cx, cy + 37, cz) - z;
        const d = fx * fx + fy * fy + fz * fz;
        if (d < best) {
          best = d;
          v = hash3(cx, cy, cz + 113);
        }
      }
    }
  }
  return v;
}

function fbm3(x, y, z) {
  let s = 0;
  let a = 0.52;
  for (let i = 0; i < 4; i++) {
    s += a * valueNoise3(x, y, z);
    x = x * 2.03 + 17.3;
    y = y * 2.03 + 31.7;
    z = z * 2.03 + 11.9;
    a *= 0.5;
  }
  return s;
}

// Trilinear sample of a G^3 scalar field over the box [o, o + 2 * bound]^3 in sculpture-local space.
function sampleField(field, px, py, pz) {
  const inv = (G - 1) / (2 * bound);
  const fx = clamp((px - ox) * inv, 0, G - 1.001);
  const fy = clamp((py - oy) * inv, 0, G - 1.001);
  const fz = clamp((pz - oz) * inv, 0, G - 1.001);
  const x0 = fx | 0;
  const y0 = fy | 0;
  const z0 = fz | 0;
  const tx = fx - x0;
  const ty = fy - y0;
  const tz = fz - z0;
  const sY = G;
  const sZ = G * G;
  const b = x0 + y0 * sY + z0 * sZ;

  const c000 = field[b];
  const c100 = field[b + 1];
  const c010 = field[b + sY];
  const c110 = field[b + sY + 1];
  const c001 = field[b + sZ];
  const c101 = field[b + sZ + 1];
  const c011 = field[b + sZ + sY];
  const c111 = field[b + sZ + sY + 1];

  const cx00 = c000 + (c100 - c000) * tx;
  const cx10 = c010 + (c110 - c010) * tx;
  const cx01 = c001 + (c101 - c001) * tx;
  const cx11 = c011 + (c111 - c011) * tx;
  const cxy0 = cx00 + (cx10 - cx00) * ty;
  const cxy1 = cx01 + (cx11 - cx01) * ty;
  return cxy0 + (cxy1 - cxy0) * tz;
}

// Sphere-traces the cursor ray against liveSdf in sculpture-local space.
function raycastLive(rox, roy, roz, rdx, rdy, rdz) {
  const len = Math.hypot(rdx, rdy, rdz) || 1;
  rdx /= len;
  rdy /= len;
  rdz /= len;

  const invX = 1 / (rdx || 1e-7);
  const invY = 1 / (rdy || 1e-7);
  const invZ = 1 / (rdz || 1e-7);
  const tx0 = (ox - rox) * invX;
  const tx1 = (ox + 2 * bound - rox) * invX;
  const ty0 = (oy - roy) * invY;
  const ty1 = (oy + 2 * bound - roy) * invY;
  const tz0 = (oz - roz) * invZ;
  const tz1 = (oz + 2 * bound - roz) * invZ;

  const tNear = Math.max(0, Math.min(tx0, tx1), Math.min(ty0, ty1), Math.min(tz0, tz1));
  const tFar = Math.min(Math.max(tx0, tx1), Math.max(ty0, ty1), Math.max(tz0, tz1));
  if (tNear >= tFar) return null;

  let t = tNear + 0.004;
  for (let i = 0; i < 64; i++) {
    const px = rox + rdx * t;
    const py = roy + rdy * t;
    const pz = roz + rdz * t;
    const d = sampleField(liveSdf, px, py, pz);
    if (d < 0.015) return [px, py, pz];
    t += Math.max(0.015, d * 0.72);
    if (t > tFar) break;
  }
  return null;
}

function initVolume(msg, data, progress) {
  G = msg.G;
  bound = data.bound;
  ox = data.center[0] - bound;
  oy = data.center[1] - bound;
  oz = data.center[2] - bound;
  seedOffset = data.seedOffset;
  supportBias = SUPPORT_BIASES[msg.name] ?? 0.45;

  const N3 = G * G * G;
  origSdf = data.vals;
  liveSdf = new Float32Array(origSdf);
  origSolid = 0;
  for (let i = 0; i < N3; i++) if (origSdf[i] < 0) origSolid++;
  origSolid = Math.max(1, origSolid);
  nextSdf = new Float32Array(N3);
  ashAmt = new Float32Array(N3);
  nextAsh = new Float32Array(N3);
  dustBurst = new Float32Array(N3);
  noiseMed = new Float32Array(N3);
  noiseFine = new Float32Array(N3);
  noiseGrit = new Float32Array(N3);
  noiseChunk = new Float32Array(N3);
  noiseJit = new Float32Array(N3);
  labels = new Int32Array(N3);
  queue = new Int32Array(N3);
  doomAt = new Float32Array(N3).fill(Infinity);
  doomDist = new Int32Array(N3);
  igniteAt = new Float32Array(N3).fill(Infinity);
  spreadCost = new Float32Array(N3);
  clock = 0;
  restLabel = new Int32Array(N3);
  const rest = labelSolid(origSdf);
  restLabel.set(labels);
  reach = measureReach(rest.sizes.length);
  restCoreLabel = new Int32Array(N3);
  labelSolid(origSdf, coreThreshold());
  restCoreLabel.set(labels);
  nextDoom = 0;

  // Erosion noise, once per shape.
  const step = (2 * bound) / (G - 1);
  const chunkF = 1 / (CHUNK_VOXELS * step);
  let idx = 0;
  for (let z = 0; z < G; z++) {
    const pz = oz + z * step;
    for (let y = 0; y < G; y++) {
      const py = oy + y * step;
      for (let x = 0; x < G; x++) {
        const px = ox + x * step;
        noiseMed[idx] = fbm3(px * 2.4 + seedOffset, py * 2.4 + seedOffset * 0.7, pz * 2.4 - seedOffset * 0.4);
        noiseFine[idx] = valueNoise3(px * 7.5 + seedOffset * 2.1, py * 7.5 + seedOffset * 2.1, pz * 7.5 + seedOffset * 2.1);
        noiseGrit[idx] = valueNoise3(px * 13 - seedOffset * 1.3, py * 13 + 5.1, pz * 13 + seedOffset * 0.9);
        noiseChunk[idx] = cellNoise(px * chunkF + seedOffset * 3.1, py * chunkF - seedOffset * 1.7, pz * chunkF + 9.3);
        noiseJit[idx] = 0.3 * noiseFine[idx] + 0.7 * noiseChunk[idx];
        idx++;
      }
    }
    if ((z & 7) === 7) progress((z + 1) / G);
  }
  measureSolid(step);
  neighbourTable();
  const nInv = 1 / (noiseRange[1] - noiseRange[0]);
  for (let i = 0; i < N3; i++) {
    const m = clamp((noiseMed[i] - noiseRange[0]) * nInv, 0, 1);
    spreadCost[i] = step / (SPREAD * (0.35 + 1.3 * m * m) * (0.8 + 0.4 * noiseChunk[i]));
  }
  initBricks();
  progress(1);
  return bakeOrig(data.surface, msg.hiRes, data.dropped);
}

// The exact SDF on an R^3 grid over the same box, as half floats: exact in a band around the surface, the coarse grid
// beyond it. Also the bounds of its solid, which the renderer marches within.
function bakeOrig(f, R, dropped) {
  const step = (2 * bound) / (R - 1);
  const cInv = (G - 1) / (2 * bound);
  // Wide enough for the coarse grid's own error, which picks the nodes in it.
  const band = (1.4 * 2 * bound) / (G - 1);
  const out = new Uint16Array(R * R * R);
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  const sY = G, sZ = G * G;
  let idx = 0;
  for (let z = 0; z < R; z++) {
    const pz = oz + z * step;
    const fz = Math.min(z * step * cInv, G - 1.0001);
    const z0 = fz | 0, tz = fz - z0;
    for (let y = 0; y < R; y++) {
      const py = oy + y * step;
      const fy = Math.min(y * step * cInv, G - 1.0001);
      const y0 = fy | 0, ty = fy - y0;
      for (let x = 0; x < R; x++, idx++) {
        const px = ox + x * step;
        const fx = Math.min(x * step * cInv, G - 1.0001);
        const x0 = fx | 0, tx = fx - x0;
        const b = x0 + y0 * sY + z0 * sZ;
        const c00 = origSdf[b] + (origSdf[b + 1] - origSdf[b]) * tx;
        const c10 = origSdf[b + sY] + (origSdf[b + sY + 1] - origSdf[b + sY]) * tx;
        const c01 = origSdf[b + sZ] + (origSdf[b + sZ + 1] - origSdf[b + sZ]) * tx;
        const c11 = origSdf[b + sZ + sY] + (origSdf[b + sZ + sY + 1] - origSdf[b + sZ + sY]) * tx;
        const c0 = c00 + (c10 - c00) * ty;
        const c = c0 + (c01 + (c11 - c01) * ty - c0) * tz;
        let v = c;
        if (c < band && c > -band) {
          if (dropped && (dropped[b] | dropped[b + 1] | dropped[b + sY] | dropped[b + sY + 1] | dropped[b + sZ] | dropped[b + sZ + 1] | dropped[b + sZ + sY] | dropped[b + sZ + sY + 1])) v = band;
          else v = f(px, py, pz);
        }
        out[idx] = toHalf(v);
        if (v < 0) {
          if (px < lo[0]) lo[0] = px;
          if (py < lo[1]) lo[1] = py;
          if (pz < lo[2]) lo[2] = pz;
          if (px > hi[0]) hi[0] = px;
          if (py > hi[1]) hi[1] = py;
          if (pz > hi[2]) hi[2] = pz;
        }
      }
    }
  }
  const pad = step * 1.5;
  return { R, data: out, aabbMin: lo.map((v) => v - pad), aabbMax: hi.map((v) => v + pad) };
}

function measureSolid(step) {
  const N3 = G * G * G;
  const stride = Math.max(1, Math.floor(origSolid / 6000));
  const pts = [];
  const noise = [];
  const fine = [];
  const tip = [];
  let yLo = Infinity, yHi = -Infinity, cx = 0, cy = 0, cz = 0, n = 0;
  for (let i = 0, k = 0; i < N3; i++) {
    if (origSdf[i] >= 0) continue;
    const x = i % G, y = ((i / G) | 0) % G, z = (i / (G * G)) | 0;
    const px = ox + x * step, py = oy + y * step, pz = oz + z * step;
    yLo = Math.min(yLo, py);
    yHi = Math.max(yHi, py);
    cx += px; cy += py; cz += pz; n++;
    if (k++ % stride === 0) {
      pts.push(px, py, pz);
      noise.push(noiseMed[i]);
      fine.push(noiseJit[i]);
      tip.push(reach[i]);
    }
  }
  n = Math.max(1, n);
  solidCenter = [cx / n, cy / n, cz / n];
  solidY = [yLo, Math.max(yHi, yLo + 0.01)];
  solidPts = new Float32Array(pts);
  let r = 0.01;
  for (let j = 0; j < pts.length; j += 3) {
    r = Math.max(r, Math.hypot(pts[j] - solidCenter[0], pts[j + 1] - solidCenter[1], pts[j + 2] - solidCenter[2]));
  }
  solidRadius = r;
  solidNoise = [new Float32Array(noise), new Float32Array(fine), new Float32Array(tip)];
  noise.sort((a, b) => a - b);
  const lo = noise[Math.floor(noise.length * 0.02)] ?? 0;
  const hi = noise[Math.floor(noise.length * 0.98)] ?? 1;
  noiseRange = [lo, Math.max(hi, lo + 0.01)];
}

// Per brick: its node range and the extremes of the static terms of thresholdAt, so a lower bound of its threshold
// (and an upper bound of how far the front is past it) costs nothing per node.
function initBricks() {
  NB = Math.ceil(G / BRICK);
  const NB3 = NB * NB * NB;
  brickActive = new Uint8Array(NB3);
  brickDirty = new Uint8Array(NB3).fill(1);
  brickLo = new Int32Array(NB3 * 3);
  // nMed min, nJit min, reach max
  brickStat = new Float32Array(NB3 * 3);
  relaxDirty = new Uint8Array(NB3);
  relaxNext = new Uint8Array(NB3);
  brickMinT = new Float32Array(NB3).fill(Infinity);
  touchedCount = -1;
  thrKey.mode = -1;
  packOrig = true;
  for (let b = 0; b < NB3; b++) {
    const bx = b % NB, by = ((b / NB) | 0) % NB, bz = (b / (NB * NB)) | 0;
    brickLo.set([bx * BRICK, by * BRICK, bz * BRICK], b * 3);
    let nm = Infinity, nj = Infinity, rm = 0;
    for (let z = bz * BRICK; z < Math.min(G, bz * BRICK + BRICK); z++)
      for (let y = by * BRICK; y < Math.min(G, by * BRICK + BRICK); y++)
        for (let x = bx * BRICK; x < Math.min(G, bx * BRICK + BRICK); x++) {
          const i = x + G * (y + G * z);
          nm = Math.min(nm, noiseMed[i]);
          nj = Math.min(nj, noiseJit[i]);
          rm = Math.max(rm, reach[i]);
        }
    brickStat.set([nm, nj, rm], b * 3);
  }
}

// Each node's place in the front's order (massThreshold of thresholdAt), and the wind and mode it was filled for.
let thrCache = null;
const thrKey = { mode: -1, wx: 0, wy: 0, wz: 0 };
// Cosine of the wind turn (about 2 degrees) after which the cache is refilled.
const THR_COS = Math.cos(0.035);
function fillThresholdCache(step) {
  const N3 = G * G * G;
  if (!thrCache || thrCache.length !== N3) thrCache = new Float32Array(N3);
  for (let z = 0, i = 0; z < G; z++)
    for (let y = 0; y < G; y++)
      for (let x = 0; x < G; x++, i++) {
        if (liveSdf[i] > 0.45) continue;
        thrCache[i] = massThreshold(thresholdAt(ox + x * step, oy + y * step, oz + z * step, noiseMed[i], noiseJit[i], reach[i]));
      }
}

// Upper bound over a brick of how far the front is past its nodes (b in stepErosion).
function brickFrontMax(b, dissolve, step) {
  const x0 = ox + brickLo[b * 3] * step, y0 = oy + brickLo[b * 3 + 1] * step, z0 = oz + brickLo[b * 3 + 2] * step;
  const e = (BRICK - 1) * step;
  const x1 = x0 + e, y1 = y0 + e, z1 = z0 + e;
  let dir = 0.5;
  if (thr.mode === 0) {
    const m = Math.min(x0 * thr.wx, x1 * thr.wx) + Math.min(y0 * thr.wy, y1 * thr.wy) + Math.min(z0 * thr.wz, z1 * thr.wz);
    dir = (m - thr.projLo) * thr.invProj;
  } else if (thr.mode === 1) dir = (y0 - solidY[0]) * thr.invY;
  else if (thr.mode === 2) dir = (solidY[1] - y1) * thr.invY;
  else if (thr.mode === 3) {
    const dx = Math.max(x0 - solidCenter[0], 0, solidCenter[0] - x1);
    const dy = Math.max(y0 - solidCenter[1], 0, solidCenter[1] - y1);
    const dz = Math.max(z0 - solidCenter[2], 0, solidCenter[2] - z1);
    dir = Math.hypot(dx, dy, dz) * thr.invR;
  }
  const nNorm = (brickStat[b * 3] - thr.nLo) * thr.invN;
  const t = clamp(dir, 0, 1) * (1 - thr.weight) + nNorm * thr.weight;
  const sMin = thr.mode === 3 ? t : t * (1 - supportBias) + (1 - brickStat[b * 3 + 2]) * supportBias;
  const thrMin = massThreshold(clamp(sMin + (brickStat[b * 3 + 1] - 0.5) * CHUNK_JITTER, 0, 1));
  return dissolve - (0.08 + 0.87 * thrMin);
}

// Spread speed of the burn in local units per second at speed 1, before its noise (0.35 .. 1.65).
const SPREAD = 0.12;
// Nodes the burn can reach: the solid and the first layer outside it.
const spreadBand = () => (2 * bound) / (G - 1);

function brickOf(i) {
  const x = i % G, y = ((i / G) | 0) % G, z = (i / (G * G)) | 0;
  return ((x / BRICK) | 0) + NB * (((y / BRICK) | 0) + NB * ((z / BRICK) | 0));
}

// Lights node i at time t (if that is sooner) and queues its brick for the spread.
function ignite(i, t) {
  if (t >= igniteAt[i]) return;
  igniteAt[i] = t;
  const b = brickOf(i);
  relaxDirty[b] = 1;
  if (t < brickMinT[b]) brickMinT[b] = t;
  brickActive[b] = 1;
}

// The 18 face and edge neighbours, with their distances in nodes.
const NB_OFF = [];
const NB_W = [];
function neighbourTable() {
  NB_OFF.length = NB_W.length = 0;
  for (let dz = -1; dz <= 1; dz++)
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const n = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
        if (n === 0 || n === 3) continue;
        NB_OFF.push(dx + G * (dy + G * dz));
        NB_W.push(n === 1 ? 1 : Math.SQRT2);
      }
}

// Spreads ignition times (a shortest-path relaxation over the queued bricks); each pass reaches at least one brick on.
function relaxSpread(passes) {
  const band = spreadBand();
  const nOff = NB_OFF.length;
  for (let pass = 0; pass < passes; pass++) {
    let any = false;
    for (let b = 0; b < relaxDirty.length; b++) {
      if (!relaxDirty[b]) continue;
      relaxDirty[b] = 0;
      any = true;
      const bx0 = Math.max(1, brickLo[b * 3]), by0 = Math.max(1, brickLo[b * 3 + 1]), bz0 = Math.max(1, brickLo[b * 3 + 2]);
      const bx1 = Math.min(G - 1, brickLo[b * 3] + BRICK), by1 = Math.min(G - 1, brickLo[b * 3 + 1] + BRICK), bz1 = Math.min(G - 1, brickLo[b * 3 + 2] + BRICK);
      let lowered = false;
      let minT = brickMinT[b];
      for (let z = bz0; z < bz1; z++)
        for (let y = by0; y < by1; y++)
          for (let x = bx0, i = bx0 + G * (y + G * z); x < bx1; x++, i++) {
            if (origSdf[i] >= band) continue;
            const t0 = igniteAt[i];
            if (t0 <= clock) continue;
            const c = spreadCost[i];
            let t = t0;
            for (let k = 0; k < nOff; k++) {
              const v = igniteAt[i + NB_OFF[k]] + NB_W[k] * c;
              if (v < t) t = v;
            }
            if (t < t0 - 1e-5) {
              igniteAt[i] = t;
              lowered = true;
              if (t < minT) minT = t;
            }
          }
      brickMinT[b] = minT;
      if (!lowered) continue;
      const cx = (brickLo[b * 3] / BRICK) | 0, cy = (brickLo[b * 3 + 1] / BRICK) | 0, cz = (brickLo[b * 3 + 2] / BRICK) | 0;
      for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = cx + dx, Y = cy + dy, Z = cz + dz;
        if (X >= 0 && X < NB && Y >= 0 && Y < NB && Z >= 0 && Z < NB) relaxNext[X + NB * (Y + NB * Z)] = 1;
      }
    }
    for (let b = 0; b < relaxNext.length; b++) if (relaxNext[b]) { relaxDirty[b] = 1; relaxNext[b] = 0; }
    if (!any) break;
  }
}

function markBrick(i) {
  const b = brickOf(i);
  brickActive[b] = 1;
  brickDirty[b] = 1;
}

// Per-step context of thresholdAt: the wind direction, the mode and the ranges that normalize them.
const thr = { mode: 0, weight: 0.28, wx: 1, wy: 0, wz: 0, projLo: 0, invProj: 1, invY: 1, invR: 1, nLo: 0, invN: 1 };

// Share of the front's timing given to reach, so tips go before what holds them up (coral: most of it).
const SUPPORT_BIASES = { coral: 0.8 };
let supportBias = 0.45;

// Size of the chunks the front breaks off, in voxels, and how far apart in the front's order neighbouring chunks go.
const CHUNK_VOXELS = 2.6;
const CHUNK_JITTER = 0.16;

// When the front reaches a point, 0 (first) .. 1 (last), before the mass correction; nJit: noiseJit.
function thresholdAt(px, py, pz, nMed, nJit, tip) {
  let dir = 0.5;
  if (thr.mode === 0) dir = (px * thr.wx + py * thr.wy + pz * thr.wz - thr.projLo) * thr.invProj;
  else if (thr.mode === 1) dir = (py - solidY[0]) * thr.invY;
  else if (thr.mode === 2) dir = (solidY[1] - py) * thr.invY;
  else if (thr.mode === 3) dir = Math.hypot(px - solidCenter[0], py - solidCenter[1], pz - solidCenter[2]) * thr.invR;
  const nNorm = (nMed - thr.nLo) * thr.invN;
  const t = clamp(dir, 0, 1) * (1 - thr.weight) + nNorm * thr.weight;
  const s = thr.mode === 3 ? t : t + (1 - tip - t) * supportBias;
  return clamp(s + (nJit - 0.5) * CHUNK_JITTER, 0, 1);
}

// Cumulative share of the solid below each threshold, so the front eats the piece at an even rate.
function updateThresholdCdf() {
  const hist = new Float32Array(CDF_BINS);
  const n = solidPts.length / 3;
  for (let j = 0; j < n; j++) {
    const t = thresholdAt(solidPts[j * 3], solidPts[j * 3 + 1], solidPts[j * 3 + 2], solidNoise[0][j], solidNoise[1][j], solidNoise[2][j]);
    hist[Math.min(CDF_BINS - 1, (t * CDF_BINS) | 0)]++;
  }
  let acc = 0;
  thresholdCdf[0] = 0;
  for (let k = 0; k < CDF_BINS; k++) {
    acc += hist[k];
    thresholdCdf[k + 1] = acc / Math.max(1, n);
  }
}

function massThreshold(t) {
  const f = t * CDF_BINS;
  const k = Math.min(CDF_BINS - 1, f | 0);
  return thresholdCdf[k] + (thresholdCdf[k + 1] - thresholdCdf[k]) * (f - k);
}

// Range of p . w over the solid, so the windward front starts at one face and ends at the other.
function projectedRange(wx, wy, wz) {
  let lo = Infinity, hi = -Infinity;
  for (let j = 0; j < solidPts.length; j += 3) {
    const d = solidPts[j] * wx + solidPts[j + 1] * wy + solidPts[j + 2] * wz;
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  return lo < hi ? [lo, hi - lo] : [0, 1];
}

function resetVolume() {
  if (!origSdf) return;
  liveSdf.set(origSdf);
  ashAmt.fill(0);
  dustBurst.fill(0);
  doomAt.fill(Infinity);
  igniteAt.fill(Infinity);
  relaxDirty.fill(0);
  brickMinT.fill(Infinity);
  clock = 0;
  nextDoom = 0;
  brickActive.fill(0);
  brickDirty.fill(1);
  touchedCount = -1;
  thrKey.mode = -1;
  packOrig = true;
}

// Breadth-first distance from each rest piece's deepest nodes through its solid, normalized per piece.
function measureReach(pieces) {
  const N3 = G * G * G;
  const sY = G, sZ = G * G;
  const deepest = new Float32Array(pieces);
  for (let i = 0; i < N3; i++) {
    const c = restLabel[i];
    if (c >= 0 && origSdf[i] < deepest[c]) deepest[c] = origSdf[i];
  }
  const dist = new Int32Array(N3).fill(-1);
  let tail = 0;
  for (let i = 0; i < N3; i++) {
    const c = restLabel[i];
    if (c >= 0 && origSdf[i] <= deepest[c] * 0.8) {
      dist[i] = 0;
      queue[tail++] = i;
    }
  }
  let head = 0;
  while (head < tail) {
    const i = queue[head++];
    const x = i % G, y = ((i / G) | 0) % G, z = (i / sZ) | 0;
    const d = dist[i] + 1;
    const visit = (j) => {
      if (dist[j] !== -1 || origSdf[j] >= 0) return;
      dist[j] = d;
      queue[tail++] = j;
    };
    if (x > 0) visit(i - 1);
    if (x < G - 1) visit(i + 1);
    if (y > 0) visit(i - sY);
    if (y < G - 1) visit(i + sY);
    if (z > 0) visit(i - sZ);
    if (z < G - 1) visit(i + sZ);
  }
  const far = new Float32Array(pieces).fill(1);
  for (let i = 0; i < N3; i++) if (restLabel[i] >= 0) far[restLabel[i]] = Math.max(far[restLabel[i]], dist[i]);
  const out = new Float32Array(N3);
  for (let i = 0; i < N3; i++) if (restLabel[i] >= 0) out[i] = Math.max(0, dist[i]) / far[restLabel[i]];
  return out;
}

// 6-connected components of field < thr into labels (-1 outside); returns each component's size and first node.
function labelSolid(field, thr = 0) {
  const N3 = G * G * G;
  const sY = G;
  const sZ = G * G;
  labels.fill(-1);
  const sizes = [];
  const seeds = [];
  for (let s = 0; s < N3; s++) {
    if (field[s] >= thr || labels[s] >= 0) continue;
    const id = sizes.length;
    let head = 0;
    let tail = 0;
    queue[tail++] = s;
    labels[s] = id;
    while (head < tail) {
      const i = queue[head++];
      const x = i % G;
      const y = ((i / G) | 0) % G;
      const z = (i / sZ) | 0;
      if (x > 0 && field[i - 1] < thr && labels[i - 1] < 0) { labels[i - 1] = id; queue[tail++] = i - 1; }
      if (x < G - 1 && field[i + 1] < thr && labels[i + 1] < 0) { labels[i + 1] = id; queue[tail++] = i + 1; }
      if (y > 0 && field[i - sY] < thr && labels[i - sY] < 0) { labels[i - sY] = id; queue[tail++] = i - sY; }
      if (y < G - 1 && field[i + sY] < thr && labels[i + sY] < 0) { labels[i + sY] = id; queue[tail++] = i + sY; }
      if (z > 0 && field[i - sZ] < thr && labels[i - sZ] < 0) { labels[i - sZ] = id; queue[tail++] = i - sZ; }
      if (z < G - 1 && field[i + sZ] < thr && labels[i + sZ] < 0) { labels[i + sZ] = id; queue[tail++] = i + sZ; }
    }
    sizes.push(tail);
    seeds.push(s);
  }
  return { sizes, seeds };
}

// Pieces the front cuts loose burn away from their open faces; the largest live part of each original piece is kept.
function doomIslands() {
  const { sizes, seeds } = labelSolid(liveSdf);
  const N3 = G * G * G;
  // The last scraps go together, so no remnant is left hanging on its own (main.js SOLID_GONE).
  if (sizes.reduce((a, b) => a + b, 0) < origSolid * FINAL_SHARE) {
    const list = [];
    // With the nodes just outside it, which carry the fine bake's features thinner than the grid.
    for (let i = 0; i < N3; i++) if ((labels[i] >= 0 || Math.min(liveSdf[i], origSdf[i]) < OUTSIDE_FEATURE) && doomAt[i] === Infinity) list.push(i);
    staggerDoom(list);
    return;
  }
  const best = new Map();
  for (let c = 0; c < sizes.length; c++) {
    const r = restLabel[seeds[c]];
    const b = best.get(r);
    if (b === undefined || sizes[c] > sizes[b]) best.set(r, c);
  }
  // A small remnant whose core (the part that held it up) is gone crumbles too, instead of floating on.
  const hasCore = new Uint8Array(sizes.length);
  for (let i = 0; i < N3; i++) if (labels[i] >= 0 && reach[i] < CORE_REACH) hasCore[labels[i]] = 1;
  const keep = new Uint8Array(sizes.length);
  for (const c of best.values()) keep[c] = hasCore[c] || sizes[c] > origSolid * REMNANT ? 1 : 0;
  const list = [];
  for (let i = 0; i < N3; i++) if (labels[i] >= 0 && !keep[labels[i]] && doomAt[i] === Infinity) list.push(i);
  staggerDoom(list);
}

// Reach below which a node belongs to its piece's core, and the share of the solid a coreless remnant can keep.
const CORE_REACH = 0.12;
const REMNANT = 0.15;
const FINAL_SHARE = 0.04;
const OUTSIDE_FEATURE = 0.2;

const coreThreshold = () => (-0.3 * (2 * bound)) / (G - 1);

// Cores joined to the main body only by a sliver thinner than a voxel go too, with the shell around them.
function doomSliverIslands() {
  const thr = coreThreshold();
  const { sizes, seeds } = labelSolid(liveSdf, thr);
  if (sizes.length < 2) return;
  const best = new Map();
  for (let c = 0; c < sizes.length; c++) {
    const r = restCoreLabel[seeds[c]];
    const b = best.get(r);
    if (b === undefined || sizes[c] > sizes[b]) best.set(r, c);
  }
  const keep = new Uint8Array(sizes.length);
  for (const c of best.values()) keep[c] = 1;
  const N3 = G * G * G;
  const list = [];
  const take = (j) => {
    if (doomAt[j] !== Infinity || doomDist[j] === -2) return;
    doomDist[j] = -2;
    list.push(j);
  };
  for (let i = 0; i < N3; i++) {
    if (labels[i] < 0 || keep[labels[i]]) continue;
    take(i);
    const x = i % G, y = ((i / G) | 0) % G, z = (i / (G * G)) | 0;
    for (let dz = -2; dz <= 2; dz++) {
      const zz = z + dz;
      if (zz < 0 || zz >= G) continue;
      for (let dy = -2; dy <= 2; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= G) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= G) continue;
          const j = xx + yy * G + zz * G * G;
          if (liveSdf[j] < 0 && liveSdf[j] >= thr) take(j);
        }
      }
    }
  }
  staggerDoom(list);
}

// Seconds (at speed 1) over which a cut-off piece starts crumbling, plus up to DOOM_SPREAD_BIG for a large one.
const DOOM_SPREAD = 0.8;
const DOOM_SPREAD_BIG = 0.8;

// Schedules cut-off nodes to burn from their open surface inwards and in the front's own order.
function staggerDoom(list) {
  const n = list.length;
  if (n === 0) return;
  const sY = G, sZ = G * G;
  const nbs = (i, fn) => {
    const x = i % G, y = ((i / G) | 0) % G, z = (i / sZ) | 0;
    if (x > 0) fn(i - 1);
    if (x < G - 1) fn(i + 1);
    if (y > 0) fn(i - sY);
    if (y < G - 1) fn(i + sY);
    if (z > 0) fn(i - sZ);
    if (z < G - 1) fn(i + sZ);
  };
  doomDist.fill(-1);
  for (let k = 0; k < n; k++) doomDist[list[k]] = -3;
  let tail = 0;
  for (let k = 0; k < n; k++) {
    const i = list[k];
    let open = false;
    nbs(i, (j) => (open ||= liveSdf[j] >= 0 || doomDist[j] === -1));
    if (!open) continue;
    doomDist[i] = 0;
    queue[tail++] = i;
  }
  let head = 0;
  let hi = 0;
  while (head < tail) {
    const i = queue[head++];
    const d = doomDist[i] + 1;
    nbs(i, (j) => {
      if (doomDist[j] !== -3) return;
      doomDist[j] = d;
      hi = Math.max(hi, d);
      queue[tail++] = j;
    });
  }
  const big = Math.min(1, n / (origSolid * 0.2));
  const spread = DOOM_SPREAD + DOOM_SPREAD_BIG * big;
  // A large piece is mostly skin-deep, so most of its spread follows the front's order across it.
  const along = new Float32Array(n);
  let aLo = Infinity, aHi = -Infinity;
  if (big > 0.05) {
    const step = (2 * bound) / (G - 1);
    for (let k = 0; k < n; k++) {
      const i = list[k];
      const x = i % G, y = ((i / G) | 0) % G, z = (i / sZ) | 0;
      along[k] = thresholdAt(ox + x * step, oy + y * step, oz + z * step, noiseMed[i], noiseJit[i], reach[i]);
      aLo = Math.min(aLo, along[k]);
      aHi = Math.max(aHi, along[k]);
    }
  }
  const alongShare = 0.75 * big;
  const invA = aHi > aLo ? 1 / (aHi - aLo) : 0;
  for (let k = 0; k < n; k++) {
    const d = doomDist[list[k]];
    const depth = hi > 0 && d > 0 ? d / hi : 0;
    const alongT = invA > 0 ? (along[k] - aLo) * invA : 0;
    doomAt[list[k]] = clock + spread * ((1 - alongShare) * depth + alongShare * alongT);
    markBrick(list[k]);
    ignite(list[k], doomAt[list[k]]);
  }
  // The open nodes around them go too, so a piece thinner than a voxel goes with them.
  for (let k = 0; k < n; k++) {
    const i = list[k];
    const x = i % G, y = ((i / G) | 0) % G, z = (i / sZ) | 0;
    for (let dz = -1; dz <= 1; dz++) {
      if (z + dz < 0 || z + dz >= G) continue;
      for (let dy = -1; dy <= 1; dy++) {
        if (y + dy < 0 || y + dy >= G) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (x + dx < 0 || x + dx >= G) continue;
          const j = i + dx + dy * sY + dz * sZ;
          if (liveSdf[j] >= 0 && doomAt[j] === Infinity) {
            doomAt[j] = doomAt[i];
            if (origSdf[j] < spreadBand()) ignite(j, doomAt[i]);
          }
        }
      }
    }
  }
  doomDist.fill(0);
}

const MAX_SUB_DT = 0.04;
let lastSubSteps = 1;
const DOOM_EVERY = 0.1;
// Dissolve units by which drying runs ahead of carving (about 3 s at speed 1).
const DRY_LEAD = 0.3;
// Ash level the dry band reaches before the front arrives.
const DRY_ASH = 0.34;
const MAX_SUBSTEPS = 12;
// Seconds (at speed 1) the dry halo runs ahead of the burn, and over which a lit node turns fully to ash.
const ASH_LEAD = 0.35;
const ASH_BURN = 0.35;
// Burn speed into the solid once lit, local units per second at speed 1 (times its carve noise).
const BURN_RATE = 0.45;
// Radius of the brush's spot as a share of the brush size, and its delay per unit from the hit.
const BRUSH_SPOT = 0.4;
const BRUSH_DELAY = 0.6;

// Sub-steps the dt accumulated since the last step; returns whether anything changed.
function stepAccumulated(p) {
  const total = Math.min(p.dt, MAX_SUB_DT * MAX_SUBSTEPS);
  const n = Math.max(1, Math.ceil(total / MAX_SUB_DT - 1e-6));
  lastSubSteps = n;
  const from = p.dissolveFrom ?? p.dissolve;
  let changed = false;
  for (let k = 1; k <= n; k++) {
    if (stepErosion(p, total / n, from + (p.dissolve - from) * (k / n))) changed = true;
  }
  return changed;
}

// Smallest change of the SDF or ash that counts as activity.
const SETTLED = 1e-5;

function stepErosion(p, subDt, dissolve) {
  const dt = clamp(subDt, 0, MAX_SUB_DT);
  const step = (2 * bound) / (G - 1);
  const sY = G;
  const sZ = G * G;
  const decayBurst = Math.exp(-dt * 6.0);
  const eikonalBlend = clamp(dt * 9.0, 0, 0.32);
  const ashBlend = clamp(dt * 6.5, 0, 1.0);
  const finishPush = p.autoErode ? smoothstep(0.94, 1.0, dissolve) : 0;
  const band = spreadBand();

  const wLen = Math.hypot(p.bwX, p.bwY, p.bwZ) || 1;
  const wx = p.bwX / wLen;
  const wy = p.bwY / wLen;
  const wz = p.bwZ / wLen;
  // The front's order only changes with the mode and the wind's direction (which turns with the spin): reuse it.
  const fresh = !thrCache || thrKey.mode !== p.igniteMode || wx * thrKey.wx + wy * thrKey.wy + wz * thrKey.wz < THR_COS;
  if (fresh) Object.assign(thrKey, { mode: p.igniteMode, wx, wy, wz });
  const [projLo, projSpan] = fresh ? projectedRange(wx, wy, wz) : [thr.projLo, 1 / thr.invProj];
  if (fresh) Object.assign(thr, {
    mode: p.igniteMode,
    weight: p.igniteMode === 4 ? 0.85 : 0.28,
    wx, wy, wz,
    projLo,
    invProj: 1 / projSpan,
    invY: 1 / (solidY[1] - solidY[0]),
    invR: 1 / solidRadius,
    nLo: noiseRange[0],
    invN: 1 / (noiseRange[1] - noiseRange[0]),
  });
  if (fresh) {
    updateThresholdCdf();
    fillThresholdCache(step);
  }

  relaxSpread(3);

  // Cursor ray hit on the live surface.
  let hit = null;
  if (p.rayActive && p.brushSpeed > 0.005 && dt > 0) {
    hit = raycastLive(p.roX, p.roY, p.roZ, p.rdX, p.rdY, p.rdZ);
  }
  const brushLim = p.brushRadius * 1.45;
  const brushLim2 = brushLim * brushLim;
  let changed = false;
  // Bricks may be skipped unless something global touches every node (brush, final push, manual end cut).
  const mayskip = dt > 0 && !hit && finishPush === 0 && dissolve < 0.94;
  const NB3 = NB * NB * NB;

  for (let bIdx = 0; bIdx < NB3; bIdx++) {
    const bx0 = brickLo[bIdx * 3], by0 = brickLo[bIdx * 3 + 1], bz0 = brickLo[bIdx * 3 + 2];
    const bx1 = Math.min(G, bx0 + BRICK), by1 = Math.min(G, by0 + BRICK), bz1 = Math.min(G, bz0 + BRICK);
    if (mayskip && brickMinT[bIdx] > clock + ASH_LEAD && brickFrontMax(bIdx, dissolve, step) < -DRY_LEAD - 0.005) {
      // Dormant unless it or a neighbour has been touched (thin walls look across brick faces).
      let near = false;
      const cx = bx0 / BRICK, cy = by0 / BRICK, cz = bz0 / BRICK;
      for (let dz = -1; dz <= 1 && !near; dz++) for (let dy = -1; dy <= 1 && !near; dy++) for (let dx = -1; dx <= 1 && !near; dx++) {
        const X = cx + dx, Y = cy + dy, Z = cz + dz;
        if (X >= 0 && X < NB && Y >= 0 && Y < NB && Z >= 0 && Z < NB) near = brickActive[X + NB * (Y + NB * Z)] === 1;
      }
      if (!near) {
        for (let z = bz0; z < bz1; z++) for (let y = by0; y < by1; y++) {
          const r = G * (y + G * z);
          nextSdf.set(liveSdf.subarray(r + bx0, r + bx1), r + bx0);
          nextAsh.set(ashAmt.subarray(r + bx0, r + bx1), r + bx0);
        }
        continue;
      }
    }
    let dirty = false;
  for (let z = bz0; z < bz1; z++) {
    const pz = oz + z * step;
    const zOff = z * sZ;
    const zLo = z > 0 ? -sZ : 0;
    const zHi = z < G - 1 ? sZ : 0;
    for (let y = by0; y < by1; y++) {
      const py = oy + y * step;
      const yOff = zOff + y * sY;
      const yLo = y > 0 ? -sY : 0;
      const yHi = y < G - 1 ? sY : 0;
      for (let x = bx0; x < bx1; x++) {
        const i = yOff + x;
        let d = liveSdf[i];
        let a = ashAmt[i];
        const burst0 = dustBurst[i];
        let burst = burst0 > 1e-4 ? burst0 * decayBurst : 0;
        const o = origSdf[i];

        if (d > 0.45) {
          nextSdf[i] = d;
          nextAsh[i] = a;
          dustBurst[i] = burst;
          if (burst !== burst0) changed = dirty = true;
          continue;
        }

        const xLo = x > 0 ? -1 : 0;
        const xHi = x < G - 1 ? 1 : 0;
        const n0 = liveSdf[i + xLo], n1 = liveSdf[i + xHi], n2 = liveSdf[i + yLo];
        const n3 = liveSdf[i + yHi], n4 = liveSdf[i + zLo], n5 = liveSdf[i + zHi];
        const maxNb = Math.max(n0, n1, n2, n3, n4, n5);

        const px = ox + x * step;
        const nMed = noiseMed[i];
        const nFine = noiseFine[i];
        // Chunks carve at their own pace, with a little grit, so the carved face breaks rather than melts.
        const chunk = noiseChunk[i];
        const carveNoise = (0.48 + 0.82 * nMed * (0.72 + 0.55 * nFine)) * (0.6 + 0.8 * chunk) * (0.85 + 0.3 * noiseGrit[i]);

        const threshold = thrCache[i];
        // Dissolve level past this voxel's turn: the front reaches it between dissolve 0.08 and 0.95.
        const b = dissolve - (0.08 + 0.87 * threshold);

        if (p.autoErode) {
          // The global front lights whatever the spread hasn't reached by its turn, so every piece finishes in time.
          if (b > 0 && igniteAt[i] > clock && o < band) ignite(i, clock);
        } else {
          // Manual dissolve: the slider's cut, re-distanced near it.
          const eikTarget = maxNb - step * 1.02;
          if (eikTarget > d && dt > 0 && (b > 0 || a > 0.5 || burst > 0.01)) d += (eikTarget - d) * eikonalBlend;
          const targetCut = o + Math.max(0, b - 0.012) * 3.6 + smoothstep(0.94, 1.0, dissolve) * 0.6;
          if (targetCut > d) d = targetCut;
          const surf = smoothstep(-0.28, 0.02, Math.max(d, maxNb));
          const dryManual = (DRY_ASH * smoothstep(-DRY_LEAD, 0, b) * smoothstep(0, 0.04, dissolve) + (1 - DRY_ASH) * smoothstep(0, 0.04, b)) * surf;
          if (dryManual > a) a = dryManual;
        }

        // Lit nodes: a dry halo ahead of the burn, then the surface recedes steadily into ash.
        const lit = igniteAt[i];
        if (lit !== Infinity && dt > 0) {
          const since = clock - lit;
          if (since > -ASH_LEAD) {
            const target = DRY_ASH * smoothstep(-ASH_LEAD, 0, since) + (1 - DRY_ASH) * smoothstep(0, ASH_BURN, since);
            if (target > a) a += (target - a) * ashBlend;
          }
          if (since > 0) {
            const cut = Math.min(0.46, o + since * BURN_RATE * carveNoise);
            if (cut > d) d = cut;
          }
        }
        if (p.autoErode && finishPush > 0 && dt > 0) {
          d += finishPush * 0.55 * p.speed * dt;
          a = Math.min(1.0, a + finishPush * 1.8 * dt);
        }

        // The brush lights a spot round its hit, which then spreads; it also throws the grains there.
        if (hit) {
          const dx = px - hit[0];
          const dy = py - hit[1];
          const dz = pz - hit[2];
          const dist2 = dx * dx + dy * dy + dz * dz;
          if (dist2 < brushLim2) {
            const dist = Math.sqrt(dist2);
            const spot = p.brushRadius * BRUSH_SPOT;
            if (dist < spot && o < band) ignite(i, clock + dist * BRUSH_DELAY);
            const falloff = smoothstep(p.brushRadius * 1.35, 0, dist);
            const bImp = falloff * Math.min(1.5, p.brushSpeed) * smoothstep(-0.12, 0.02, Math.max(d, maxNb));
            if (bImp > burst) burst = bImp;
          }
        }

        if (burst !== burst0 || d !== liveSdf[i] || a !== ashAmt[i]) {
          dirty = true;
          if (burst !== burst0 || Math.abs(d - liveSdf[i]) > SETTLED || Math.abs(a - ashAmt[i]) > SETTLED) changed = true;
        }
        nextSdf[i] = d;
        nextAsh[i] = a;
        dustBurst[i] = burst;
      }
    }
  }
    if (dirty) {
      brickActive[bIdx] = 1;
      brickDirty[bIdx] = 1;
    }
  }

  clock += dt * p.speed;
  let tmp = liveSdf;
  liveSdf = nextSdf;
  nextSdf = tmp;
  tmp = ashAmt;
  ashAmt = nextAsh;
  nextAsh = tmp;
  return changed;
}

// Nodes within NEAR_REACH nodes (per axis) of one the erosion has touched, where the shader breaks chips; it only
// grows, so each newly touched node stamps its neighbourhood once.
const NEAR_REACH = 3;
let touchedMap = null;
let nearMask = null;
let packOrig = true;
function stampNear(i) {
  const x = i % G, y = ((i / G) | 0) % G, z = (i / (G * G)) | 0;
  const x0 = Math.max(0, x - NEAR_REACH), x1 = Math.min(G - 1, x + NEAR_REACH);
  for (let zz = Math.max(0, z - NEAR_REACH); zz <= Math.min(G - 1, z + NEAR_REACH); zz++)
    for (let yy = Math.max(0, y - NEAR_REACH); yy <= Math.min(G - 1, y + NEAR_REACH); yy++) nearMask.fill(255, x0 + G * (yy + G * zz), x1 + 1 + G * (yy + G * zz));
}

// Packs live SDF, ash, dust burst and original SDF per node (x fastest) as RGBA half floats for the 3D texture, in the
// bricks changed since the last pack; returns their z range for the upload.
function packVolume(vol) {
  const N3 = G * G * G;
  let z0 = G, z1 = -1;
  for (let b = 0; b < brickDirty.length; b++) {
    if (!brickDirty[b]) continue;
    brickDirty[b] = 0;
    const bx0 = brickLo[b * 3], by0 = brickLo[b * 3 + 1], bz0 = brickLo[b * 3 + 2];
    const bx1 = Math.min(G, bx0 + BRICK), by1 = Math.min(G, by0 + BRICK), bz1 = Math.min(G, bz0 + BRICK);
    z0 = Math.min(z0, bz0);
    z1 = Math.max(z1, bz1 - 1);
    for (let z = bz0; z < bz1; z++)
      for (let y = by0; y < by1; y++)
        for (let x = bx0, i = bx0 + G * (y + G * z); x < bx1; x++, i++) {
          const a4 = i * 4;
          vol[a4] = toHalf(liveSdf[i]);
          vol[a4 + 1] = toHalf(ashAmt[i]);
          vol[a4 + 2] = toHalf(dustBurst[i]);
        }
  }
  // The original SDF never changes: packed once per build or reset.
  if (packOrig) {
    packOrig = false;
    for (let i = 0; i < N3; i++) vol[i * 4 + 3] = toHalf(origSdf[i]);
    touchedMap = new Uint8Array(N3);
    nearMask = new Uint8Array(N3);
  }
  let solid = 0;
  let nearChanged = touchedCount < 0;
  touchedCount = 0;
  let dry = false;
  // Node bounds of everywhere the carved solid can still be (the shader's liveMargin).
  const reachLive = 0.17;
  let lx = G, ly = G, lz = G, hx = -1, hy = -1, hz = -1;
  for (let z = 0, i = 0; z < G; z++)
    for (let y = 0; y < G; y++)
      for (let x = 0; x < G; x++, i++) {
        const d = liveSdf[i];
        if (d < 0) solid++;
        if (d !== origSdf[i] && !touchedMap[i]) {
          touchedMap[i] = 1;
          stampNear(i);
          nearChanged = true;
        }
        if (!dry && ashAmt[i] > 0) dry = true;
        if (d < reachLive) {
          if (x < lx) lx = x;
          if (x > hx) hx = x;
          if (y < ly) ly = y;
          if (y > hy) hy = y;
          if (z < lz) lz = z;
          if (z > hz) hz = z;
        }
      }
  const step = (2 * bound) / (G - 1);
  const liveBox = hx < 0 ? null : [ox + (lx - 1) * step, oy + (ly - 1) * step, oz + (lz - 1) * step, ox + (hx + 1) * step, oy + (hy + 1) * step, oz + (hz + 1) * step];
  return { solid: solid / origSolid, solidNodes: solid, dry, nearChanged, liveBox, zRange: z1 >= z0 ? [z0, z1] : null };
}

function boxInfo() {
  return { bound, center: [ox + bound, oy + bound, oz + bound] };
}

const bufferKeys = ["vol", "near"];

// Hands the recycled buffers back without a mesh, for messages with nothing to show or that failed.
function giveBack(msg, type, extra = {}) {
  const out = { type, gen: msg.gen, ...extra };
  const transfer = [];
  for (const k of bufferKeys) {
    if (!msg[k]) continue;
    out[k] = msg[k];
    transfer.push(msg[k].buffer);
  }
  self.postMessage(out, transfer);
}

function reply(msg, extra = {}, transfer = []) {
  const t0 = performance.now();
  const { solid, solidNodes, dry, zRange, liveBox, nearChanged } = packVolume(msg.vol);
  if (nearChanged) msg.near.set(nearMask);
  const packMs = performance.now() - t0;
  self.postMessage(
    { type: "volume", gen: msg.gen, box: boxInfo(), solid, solidNodes, dry, packMs, zRange, nearChanged, liveBox, vol: msg.vol, near: msg.near, ...extra },
    [msg.vol.buffer, msg.near.buffer, ...transfer],
  );
}

// Every message gets exactly one reply that returns its buffers: a mesh, "idle" when there is no volume yet, or "error".
function handle(msg) {
  if (msg.type === "build") {
    const progress = (f) => self.postMessage({ type: "progress", gen: msg.gen, f });
    const data = buildShapeData({ name: msg.name, key: msg.key, G: msg.G, count: msg.count }, progress);
    const t0 = performance.now();
    const orig = initVolume(msg, data, (f) => progress(0.85 + f * 0.05));
    const bakeMs = performance.now() - t0;
    const { seedOffset: so, rotationY, origins, props, crumbCount, bigCount, boundaryInside } = data;
    reply(msg, { build: { seedOffset: so, rotationY, origins, props, crumbCount, bigCount, boundaryInside, orig, bakeMs } }, [
      origins.buffer,
      props.buffer,
      orig.data.buffer,
    ]);
    return;
  }
  if (msg.type === "reset") {
    if (!origSdf) return giveBack(msg, "idle");
    resetVolume();
    reply(msg, { changed: true });
    return;
  }
  if (msg.type === "step") {
    if (!liveSdf) return giveBack(msg, "idle");
    const t0 = performance.now();
    const changed = stepAccumulated(msg);
    // About ten times a second of scene time, however long the steps are.
    if (changed && clock >= nextDoom) {
      nextDoom = clock + DOOM_EVERY;
      doomIslands();
      doomSliverIslands();
    }
    reply(msg, { changed, stepMs: performance.now() - t0, subSteps: lastSubSteps });
    return;
  }
  throw new Error(`unknown message type ${msg.type}`);
}

self.onmessage = (e) => {
  const msg = e.data;
  try {
    handle(msg);
  } catch (err) {
    giveBack(msg, "error", { message: String(err?.stack ?? err), build: msg.type === "build" ? null : undefined });
  }
};
