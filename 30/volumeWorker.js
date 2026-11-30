// Builds each shape (SDF grid, ash origins), then erodes it, re-meshes it with Surface Nets and packs the slice atlas.
import { buildShapeData } from "./shapes.js";
import { buildSkin } from "./skin.js";

let G = 48;
let tilesX = 8;
let tilesY = 6;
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
let cellVert = null;
let restLabel = null;
let restCoreLabel = null;
// Scene-speed time at which each cut-off node starts to crumble (Infinity: not cut off).
let doomAt = null;
let doomDist = null;
let clock = 0;
// Distance through the original solid from its piece's core, 0 (core) .. 1 (farthest tip).
let reach = null;
let labels = null;
let queue = null;
let stepCount = 0;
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

// Pre-allocated max capacities for Surface Nets output (recycled via Transferables).
const MAX_VERTS = 90000;
const MAX_INDICES = 360000;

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

// Surface Nets vertex of the cell at base, in grid units within the cell, into out; false if the cell has no surface.
function cellVertex(field, base, out) {
  const sY = G, sZ = G * G;
  let mask = 0;
  for (let c = 0; c < 8; c++) {
    const v = field[base + CX[c] + CY[c] * sY + CZ[c] * sZ];
    cVal[c] = v;
    if (v < 0) mask |= 1 << c;
  }
  if (mask === 0 || mask === 255) return false;
  let sx = 0, sy = 0, sz = 0, cnt = 0;
  for (let e = 0; e < 12; e++) {
    const a = EDGES_A[e];
    const b = EDGES_B[e];
    const va = cVal[a];
    const vb = cVal[b];
    if ((va < 0) === (vb < 0)) continue;
    const t = va / (va - vb);
    sx += CX[a] + (CX[b] - CX[a]) * t;
    sy += CY[a] + (CY[b] - CY[a]) * t;
    sz += CZ[a] + (CZ[b] - CZ[a]) * t;
    cnt++;
  }
  out[0] = sx / cnt;
  out[1] = sy / cnt;
  out[2] = sz / cnt;
  return true;
}

function initVolume(msg, data, progress) {
  G = msg.G;
  tilesX = msg.tilesX;
  tilesY = msg.tilesY;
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
  cellVert = new Int32Array(N3);
  labels = new Int32Array(N3);
  queue = new Int32Array(N3);
  doomAt = new Float32Array(N3).fill(Infinity);
  doomDist = new Int32Array(N3);
  clock = 0;
  restLabel = new Int32Array(N3);
  const rest = labelSolid(origSdf);
  restLabel.set(labels);
  reach = measureReach(rest.sizes.length);
  restCoreLabel = new Int32Array(N3);
  labelSolid(origSdf, coreThreshold());
  restCoreLabel.set(labels);
  stepCount = 0;

  // Erosion noise, once per shape.
  const step = (2 * bound) / (G - 1);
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
        idx++;
      }
    }
    if ((z & 7) === 7) progress((z + 1) / G);
  }
  measureSolid(step);
  progress(1);
  return buildSkin(data.surface, { coarse: origSdf, G, o: [ox, oy, oz], bound, dropped: data.dropped, R: msg.skinRes });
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
      fine.push(noiseFine[i]);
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

// Per-step context of thresholdAt: the wind direction, the mode and the ranges that normalize them.
const thr = { mode: 0, weight: 0.28, wx: 1, wy: 0, wz: 0, projLo: 0, invProj: 1, invY: 1, invR: 1, nLo: 0, invN: 1 };

// Share of the front's timing given to reach, so tips go before the parts holding them up; coral keeps its stem and
// forks for last, so its crown wears away instead of dropping off in one piece.
const SUPPORT_BIASES = { coral: 0.8 };
let supportBias = 0.45;

// When the front reaches a point, 0 (first) .. 1 (last), before the mass correction.
function thresholdAt(px, py, pz, nMed, nFine, tip) {
  let dir = 0.5;
  if (thr.mode === 0) dir = (px * thr.wx + py * thr.wy + pz * thr.wz - thr.projLo) * thr.invProj;
  else if (thr.mode === 1) dir = (py - solidY[0]) * thr.invY;
  else if (thr.mode === 2) dir = (solidY[1] - py) * thr.invY;
  else if (thr.mode === 3) dir = Math.hypot(px - solidCenter[0], py - solidCenter[1], pz - solidCenter[2]) * thr.invR;
  const nNorm = (nMed - thr.nLo) * thr.invN;
  const t = clamp(dir, 0, 1) * (1 - thr.weight) + nNorm * thr.weight;
  const s = thr.mode === 3 ? t : t + (1 - tip - t) * supportBias;
  return clamp(s + (nFine - 0.5) * 0.07, 0, 1);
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
  clock = 0;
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

// Pieces the front cuts loose crumble at once; the largest live part of each original piece is kept.
function doomIslands() {
  const { sizes, seeds } = labelSolid(liveSdf);
  const N3 = G * G * G;
  // The last crumbs go too, so nothing is left hanging once the piece counts as gone (main.js SOLID_GONE).
  if (sizes.reduce((a, b) => a + b, 0) < origSolid * 0.002) {
    const list = [];
    for (let i = 0; i < N3; i++) if (labels[i] >= 0 && doomAt[i] === Infinity) list.push(i);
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

const coreThreshold = () => (-0.3 * (2 * bound)) / (G - 1);

// Cores joined to the main body only by a sliver thinner than a voxel go too, with the skin around them.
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

// Seconds (at speed 1) over which a cut-off piece's surface-to-core layers start crumbling; a large piece takes up to
// DOOM_SPREAD_BIG longer, so a whole crown doesn't drop in one burst.
const DOOM_SPREAD = 0.35;
const DOOM_SPREAD_BIG = 1.6;

// Schedules the nodes of cut-off pieces to crumble in the front's own order and from their open surface inwards, all
// within the spread.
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
      along[k] = thresholdAt(ox + x * step, oy + y * step, oz + z * step, noiseMed[i], noiseFine[i], reach[i]);
      aLo = Math.min(aLo, along[k]);
      aHi = Math.max(aHi, along[k]);
    }
  }
  const alongShare = 0.75 * big;
  const invA = aHi > aLo ? 1 / (aHi - aLo) : 0;
  for (let k = 0; k < n; k++) {
    const d = doomDist[list[k]];
    const depth = hi > 0 && d > 0 ? d / hi : 0;
    doomAt[list[k]] = clock + spread * ((1 - alongShare) * depth + alongShare * (along[k] - aLo) * invA);
  }
  // The open nodes around them go too, so the fine skin over a piece thinner than a voxel is cut with it.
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
          if (liveSdf[j] >= 0 && doomAt[j] === Infinity) doomAt[j] = doomAt[i];
        }
      }
    }
  }
  doomDist.fill(0);
}

const MAX_SUB_DT = 0.04;
// Dissolve units by which drying runs ahead of carving (about 3 s at speed 1).
const DRY_LEAD = 0.3;
// Ash level the dry band reaches before the front arrives.
const DRY_ASH = 0.34;
// Carve speed of the front in local units per second at speed 1.
const CARVE_RATE = 0.3;
const MAX_SUBSTEPS = 12;

// Sub-steps the dt accumulated since the last step; returns whether anything changed.
function stepAccumulated(p) {
  const total = Math.min(p.dt, MAX_SUB_DT * MAX_SUBSTEPS);
  const n = Math.max(1, Math.ceil(total / MAX_SUB_DT - 1e-6));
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

  const wLen = Math.hypot(p.bwX, p.bwY, p.bwZ) || 1;
  const wx = p.bwX / wLen;
  const wy = p.bwY / wLen;
  const wz = p.bwZ / wLen;
  const [projLo, projSpan] = projectedRange(wx, wy, wz);
  Object.assign(thr, {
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
  updateThresholdCdf();

  // Cursor ray hit on the live surface.
  let hit = null;
  if (p.rayActive && p.brushSpeed > 0.005 && dt > 0) {
    hit = raycastLive(p.roX, p.roY, p.roZ, p.rdX, p.rdY, p.rdZ);
  }
  const brushLim = p.brushRadius * 1.45;
  const brushLim2 = brushLim * brushLim;
  let changed = false;

  for (let z = 0; z < G; z++) {
    const pz = oz + z * step;
    const zOff = z * sZ;
    const zLo = z > 0 ? -sZ : 0;
    const zHi = z < G - 1 ? sZ : 0;
    for (let y = 0; y < G; y++) {
      const py = oy + y * step;
      const yOff = zOff + y * sY;
      const yLo = y > 0 ? -sY : 0;
      const yHi = y < G - 1 ? sY : 0;
      for (let x = 0; x < G; x++) {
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
          if (burst !== burst0) changed = true;
          continue;
        }

        const xLo = x > 0 ? -1 : 0;
        const xHi = x < G - 1 ? 1 : 0;
        const maxNb = Math.max(
          liveSdf[i + xLo],
          liveSdf[i + xHi],
          liveSdf[i + yLo],
          liveSdf[i + yHi],
          liveSdf[i + zLo],
          liveSdf[i + zHi],
        );

        const px = ox + x * step;
        const nMed = noiseMed[i];
        const nFine = noiseFine[i];
        // A little grit about a voxel across, so the carved face isn't too even (more reads as voxel steps).
        const carveNoise = (0.48 + 0.82 * nMed * (0.72 + 0.55 * nFine)) * (0.85 + 0.3 * noiseGrit[i]);

        const threshold = massThreshold(thresholdAt(px, py, pz, nMed, nFine, reach[i]));
        // Dissolve level past this voxel's turn: the front reaches it between dissolve 0.08 and 0.95.
        const b = dissolve - (0.08 + 0.87 * threshold);

        // Damped Eikonal re-distancing, only near the front or a brushed spot so the untouched piece holds its shape.
        const eikTarget = maxNb - step * 1.02;
        if (eikTarget > d && dt > 0 && (b > 0 || a > 0.5 || burst > 0.01)) {
          d += (eikTarget - d) * eikonalBlend;
        }

        const exposed = smoothstep(-0.28, 0.04, Math.max(d, maxNb));

        if (p.autoErode && dt > 0) {
          if (b > -DRY_LEAD) {
            const dry = DRY_ASH * smoothstep(-DRY_LEAD, 0, b) * smoothstep(0, 0.04, dissolve) * exposed;
            if (dry > a) a += (dry - a) * ashBlend;
          }
          if (b > 0 && exposed > 0.005) {
            const crumble = smoothstep(0, 0.03, b) * exposed;
            a += (1 - a) * clamp(dt * 2.2 * crumble, 0, 1);
            if (b > 0.012) {
              const frontDrive = smoothstep(0.012, 0.2, b);
              const rate = CARVE_RATE * (0.55 + 0.9 * frontDrive) * p.speed * carveNoise * exposed;
              d += rate * dt;
              a = Math.min(1.0, a + rate * dt * 2.0);
            }
          }
          if (finishPush > 0) {
            d += finishPush * 0.55 * p.speed * dt;
            a = Math.min(1.0, a + finishPush * 1.8 * dt);
          }
        } else if (!p.autoErode) {
          const targetCut = o + Math.max(0, b - 0.012) * 3.6 + smoothstep(0.94, 1.0, dissolve) * 0.6;
          if (targetCut > d) d = targetCut;
          const surf = smoothstep(-0.28, 0.02, Math.max(d, maxNb));
          const dryManual = (DRY_ASH * smoothstep(-DRY_LEAD, 0, b) * smoothstep(0, 0.04, dissolve) + (1 - DRY_ASH) * smoothstep(0, 0.04, b)) * surf;
          if (dryManual > a) a = dryManual;
        }

        const doom = doomAt[i];
        if (doom !== Infinity && dt > 0) {
          // A cut-off piece dries at once, then crumbles quickly from its surface in.
          if (a < DRY_ASH) a += (DRY_ASH - a) * ashBlend;
          if (doom <= clock && d < 0.3) {
            d += (1.3 + 3.5 * Math.max(0, -d)) * p.speed * dt;
            a = Math.min(1, a + 4 * dt);
          }
        }

        // Cursor dusting around the surface hit.
        if (hit) {
          const dx = px - hit[0];
          const dy = py - hit[1];
          const dz = pz - hit[2];
          const dist2 = dx * dx + dy * dy + dz * dz;
          if (dist2 < brushLim2) {
            const dist = Math.sqrt(dist2);
            const falloff = smoothstep(p.brushRadius * 1.35, 0, dist);
            const brushSurface = smoothstep(-0.34, 0.04, Math.max(d, maxNb));
            const brushPower = falloff * brushSurface * (0.5 + 0.95 * nMed) * Math.min(2.2, p.brushSpeed);
            d += brushPower * 0.9 * dt;
            a = Math.min(1.0, a + falloff * 3.5 * dt);
            const bImp = falloff * Math.min(1.5, p.brushSpeed);
            if (bImp > burst) burst = bImp;
          }
        }

        if (burst !== burst0 || Math.abs(d - liveSdf[i]) > SETTLED || Math.abs(a - ashAmt[i]) > SETTLED) changed = true;
        nextSdf[i] = d;
        nextAsh[i] = a;
        dustBurst[i] = burst;
      }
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

// Surface Nets mesh of liveSdf and the slice atlas, into the recycled buffers.
const EDGES_A = [0, 2, 4, 6, 0, 1, 4, 5, 0, 1, 2, 3];
const EDGES_B = [1, 3, 5, 7, 2, 3, 6, 7, 4, 5, 6, 7];
const CX = [0, 1, 0, 1, 0, 1, 0, 1];
const CY = [0, 0, 1, 1, 0, 0, 1, 1];
const CZ = [0, 0, 0, 0, 1, 1, 1, 1];
const cVal = new Float32Array(8);

function extractMeshAndAtlas(positions, normals, volAttrs, indices, atlas) {
  const step = (2 * bound) / (G - 1);
  const sY = G;
  const sZ = G * G;
  const W = G * tilesX;

  cellVert.fill(-1);
  let solid = 0;
  let dry = false;
  // Some untouched node at the surface, so the fine skin still shows somewhere.
  let skin = false;
  const near = step * 1.5;

  // Pack 2D slice atlas (RGBA half float) for fluid.js and ash.js.
  for (let z = 0; z < G; z++) {
    const tx = (z % tilesX) * G;
    const ty = ((z / tilesX) | 0) * G;
    const zOff = z * sZ;
    for (let y = 0; y < G; y++) {
      const yOff = zOff + y * sY;
      const rowBase = (ty + y) * W + tx;
      for (let x = 0; x < G; x++) {
        const i = yOff + x;
        const a4 = (rowBase + x) * 4;
        atlas[a4] = toHalf(liveSdf[i]);
        atlas[a4 + 1] = toHalf(ashAmt[i]);
        atlas[a4 + 2] = toHalf(dustBurst[i]);
        atlas[a4 + 3] = toHalf(origSdf[i]);
        if (liveSdf[i] < 0) solid++;
        if (ashAmt[i] > 0) dry = true;
        if (!skin && liveSdf[i] === origSdf[i] && origSdf[i] < near && origSdf[i] > -near) skin = true;
      }
    }
  }

  let vCount = 0;
  const gradStep = step * 0.72;
  const v = [0, 0, 0];

  for (let z = 0; z < G - 1; z++) {
    const zOff = z * sZ;
    for (let y = 0; y < G - 1; y++) {
      const yOff = zOff + y * sY;
      for (let x = 0; x < G - 1; x++) {
        const base = yOff + x;
        // Only cells the erosion has touched: the fine skin (skin.js) draws the untouched surface.
        let eroded = false;
        for (let c = 0; c < 8 && !eroded; c++) {
          const j = base + CX[c] + CY[c] * sY + CZ[c] * sZ;
          if (liveSdf[j] !== origSdf[j]) eroded = true;
        }
        if (!eroded || !cellVertex(liveSdf, base, v)) continue;
        if (vCount >= MAX_VERTS) break;

        const px = ox + (x + v[0]) * step;
        const py = oy + (y + v[1]) * step;
        const pz = oz + (z + v[2]) * step;
        // Central differences across most of a voxel, smoothing the eroded grid surface.
        let nx = sampleField(liveSdf, px + gradStep, py, pz) - sampleField(liveSdf, px - gradStep, py, pz);
        let ny = sampleField(liveSdf, px, py + gradStep, pz) - sampleField(liveSdf, px, py - gradStep, pz);
        let nz = sampleField(liveSdf, px, py, pz + gradStep) - sampleField(liveSdf, px, py, pz - gradStep);
        const nLen = Math.hypot(nx, ny, nz) || 1;
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;

        cellVert[base] = vCount;
        const v3 = vCount * 3;
        positions[v3] = px;
        positions[v3 + 1] = py;
        positions[v3 + 2] = pz;
        normals[v3] = nx;
        normals[v3 + 1] = ny;
        normals[v3 + 2] = nz;

        // Ash amount and carved depth (distance inside the original solid).
        const v2 = vCount * 2;
        volAttrs[v2] = clamp(sampleField(ashAmt, px, py, pz), 0, 1);
        volAttrs[v2 + 1] = clamp(-sampleField(origSdf, px, py, pz) * 3.5, 0, 1);
        vCount++;
      }
    }
  }

  let iCount = 0;
  function emitQuad(a, b, c, d, flip) {
    if (a < 0 || b < 0 || c < 0 || d < 0 || iCount + 6 > MAX_INDICES) return;
    if (flip) {
      indices[iCount++] = a;
      indices[iCount++] = c;
      indices[iCount++] = b;
      indices[iCount++] = a;
      indices[iCount++] = d;
      indices[iCount++] = c;
    } else {
      indices[iCount++] = a;
      indices[iCount++] = b;
      indices[iCount++] = c;
      indices[iCount++] = a;
      indices[iCount++] = c;
      indices[iCount++] = d;
    }
  }

  for (let z = 1; z < G - 1; z++) {
    const zOff = z * sZ;
    for (let y = 1; y < G - 1; y++) {
      const yOff = zOff + y * sY;
      for (let x = 1; x < G - 1; x++) {
        const base = yOff + x;
        const s0 = liveSdf[base] < 0;

        if ((liveSdf[base + 1] < 0) !== s0) {
          emitQuad(
            cellVert[base - sY - sZ],
            cellVert[base - sZ],
            cellVert[base],
            cellVert[base - sY],
            !s0,
          );
        }
        if ((liveSdf[base + sY] < 0) !== s0) {
          emitQuad(
            cellVert[base - 1 - sZ],
            cellVert[base - 1],
            cellVert[base],
            cellVert[base - sZ],
            !s0,
          );
        }
        if ((liveSdf[base + sZ] < 0) !== s0) {
          emitQuad(
            cellVert[base - 1 - sY],
            cellVert[base - sY],
            cellVert[base],
            cellVert[base - 1],
            !s0,
          );
        }
      }
    }
  }

  return { vCount, iCount, solid: solid / origSolid, dry, skin };
}

function boxInfo() {
  return { bound, center: [ox + bound, oy + bound, oz + bound] };
}

const bufferKeys = ["positions", "normals", "volAttrs", "indices", "atlas"];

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
  const { vCount, iCount, solid, dry, skin } = extractMeshAndAtlas(msg.positions, msg.normals, msg.volAttrs, msg.indices, msg.atlas);
  self.postMessage(
    {
      type: "mesh",
      gen: msg.gen,
      box: boxInfo(),
      vCount,
      iCount,
      solid,
      dry,
      skin,
      positions: msg.positions,
      normals: msg.normals,
      volAttrs: msg.volAttrs,
      indices: msg.indices,
      atlas: msg.atlas,
      ...extra,
    },
    [msg.positions.buffer, msg.normals.buffer, msg.volAttrs.buffer, msg.indices.buffer, msg.atlas.buffer, ...transfer],
  );
}

// Every message gets exactly one reply that returns its buffers: a mesh, "idle" when there is no volume yet, or "error".
function handle(msg) {
  if (msg.type === "build") {
    const progress = (f) => self.postMessage({ type: "progress", gen: msg.gen, f });
    const data = buildShapeData({ name: msg.name, key: msg.key, G: msg.G, count: msg.count }, progress);
    const skin = initVolume(msg, data, (f) => progress(0.85 + f * 0.05));
    const { seedOffset: so, rotationY, origins, props, boundaryInside } = data;
    reply(msg, { build: { seedOffset: so, rotationY, origins, props, boundaryInside, skin } }, [
      origins.buffer,
      props.buffer,
      skin.positions.buffer,
      skin.normals.buffer,
      skin.indices.buffer,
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
    const changed = stepAccumulated(msg);
    if (changed && ++stepCount % 6 === 0) {
      doomIslands();
      doomSliverIslands();
    }
    reply(msg, { changed });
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
