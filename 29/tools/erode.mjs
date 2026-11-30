// Bakes the tileable eroded mountain heightfield the Peaks world samples (29/assets/peaks_terrain.bin.gz):
// ridged, domain-warped uplift, then droplet hydraulic erosion and thermal (talus) relaxation on a torus, so the
// result tiles seamlessly. Output: N*N little-endian Uint16 heights (0..1) followed by N*N Uint8 flow (log water
// accumulation), gzipped. Run: node 29/tools/erode.mjs [N] [droplets]
import { writeFileSync, mkdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const N = +(process.argv[2] || 512);
const DROPS = +(process.argv[3] || N * N * 1.2);
const OUT = process.env.ERODE_OUT || join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "peaks_terrain.bin.gz");

let seed = 0x2f6e2b1;
const rand = () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// Periodic gradient noise on a lattice of `period` cells over the unit torus
function makeNoise(salt) {
  const P = 4096;
  const gx = new Float32Array(P), gy = new Float32Array(P);
  for (let i = 0; i < P; i++) {
    const a = rand() * Math.PI * 2;
    gx[i] = Math.cos(a);
    gy[i] = Math.sin(a);
  }
  const h = (x, y) => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ salt) & (P - 1);
  return (u, v, period) => {
    const x = u * period, y = v * period;
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const fx = x - x0, fy = y - y0;
    const wrap = (k) => ((k % period) + period) % period;
    const g = (ix, iy, dx, dy) => {
      const k = h(wrap(ix), wrap(iy));
      return gx[k] * dx + gy[k] * dy;
    };
    const sx = fx * fx * fx * (fx * (fx * 6 - 15) + 10), sy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const a = g(x0, y0, fx, fy), b = g(x0 + 1, y0, fx - 1, fy);
    const c = g(x0, y0 + 1, fx, fy - 1), d = g(x0 + 1, y0 + 1, fx - 1, fy - 1);
    return (a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy) * 1.4;
  };
}

const nA = makeNoise(0x1234), nB = makeNoise(0x9876), nW1 = makeNoise(0x4242), nW2 = makeNoise(0x7777);

// Uplift: ridged multifractal (sharp crests, rounded valleys) over broad massifs, domain warped
const H = new Float32Array(N * N);
for (let j = 0; j < N; j++) {
  for (let i = 0; i < N; i++) {
    const u = i / N, v = j / N;
    const wu = u + nW1(u, v, 3) * 0.06 + nW1(u, v, 7) * 0.02;
    const wv = v + nW2(u, v, 3) * 0.06 + nW2(u, v, 7) * 0.02;
    const massif = 0.5 + 0.5 * nB(wu, wv, 2) * 0.9 + 0.25 * nB(wu, wv, 5);
    let sum = 0, amp = 0.5, w = 1, per = 4;
    for (let o = 0; o < 7; o++) {
      let r = 1 - Math.abs(nA(wu, wv, per));
      r = r * r * w;
      w = Math.min(1, Math.max(0.12, r * 1.8));
      sum += r * amp;
      amp *= 0.5;
      per *= 2;
    }
    H[j * N + i] = sum * (0.35 + 0.9 * Math.max(massif, 0));
  }
}
const norm = () => {
  let lo = Infinity, hi = -Infinity;
  for (const x of H) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
  for (let k = 0; k < H.length; k++) H[k] = (H[k] - lo) / (hi - lo);
};
norm();
// Sharpen the high ground so summits stand over broad lower slopes
for (let k = 0; k < H.length; k++) H[k] = Math.pow(H[k], 1.35);

const idx = (x, y) => (((y % N) + N) % N) * N + (((x % N) + N) % N);

// Droplet hydraulic erosion (after Hans Theobald Beyer's model), wrapping at the edges
const flow = new Float32Array(N * N);
// Brush radius grows with the map, so gullies keep the same width relative to the relief
const R = Math.max(3, Math.round((3 * N) / 256));
const brush = [];
{
  let wsum = 0;
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    const d = Math.hypot(dx, dy);
    if (d <= R) { const w = 1 - d / R; brush.push([dx, dy, w]); wsum += w; }
  }
  for (const b of brush) b[2] /= wsum;
}
const heightGrad = (px, py) => {
  const x = Math.floor(px), y = Math.floor(py);
  const fx = px - x, fy = py - y;
  const a = H[idx(x, y)], b = H[idx(x + 1, y)], c = H[idx(x, y + 1)], d = H[idx(x + 1, y + 1)];
  return [a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy,
    (b - a) * (1 - fy) + (d - c) * fy, (c - a) * (1 - fx) + (d - b) * fx];
};
const E = { INERTIA: 0.05, CAP: 4, MIN_SLOPE: 0.01, ERODE: 0.3, DEPOSIT: 0.3, EVAP: 0.015, GRAV: 4, STEPS: 30, SCALE: 1, TALUS: 0.7, RELIEF: 0.1, ...JSON.parse(process.env.ERODE_PARAMS || "{}") };
const { INERTIA, CAP, MIN_SLOPE, ERODE, DEPOSIT, EVAP, GRAV, STEPS } = E;
// Erosion constants are tuned for a 256-cell map with heights 0..1: scale slopes to match at any size
const scaleH = (N / 256) * E.SCALE;
const t0 = Date.now();
for (let d = 0; d < DROPS; d++) {
  let px = rand() * N, py = rand() * N, dx = 0, dy = 0, speed = 1, water = 1, sed = 0;
  for (let s = 0; s < STEPS; s++) {
    const x = Math.floor(px), y = Math.floor(py);
    const fx = px - x, fy = py - y;
    const [h, gxv, gyv] = heightGrad(px, py);
    dx = dx * INERTIA - gxv * (1 - INERTIA);
    dy = dy * INERTIA - gyv * (1 - INERTIA);
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) break;
    dx /= len; dy /= len;
    px += dx; py += dy;
    flow[idx(x, y)] += water;
    const nh = heightGrad(px, py)[0];
    const dh = (nh - h) * scaleH;
    const cap = Math.max(-dh, MIN_SLOPE) * speed * water * CAP;
    if (sed > cap || dh > 0) {
      const amt = dh > 0 ? Math.min(dh, sed) : (sed - cap) * DEPOSIT;
      sed -= amt;
      const a = amt / scaleH;
      H[idx(x, y)] += a * (1 - fx) * (1 - fy);
      H[idx(x + 1, y)] += a * fx * (1 - fy);
      H[idx(x, y + 1)] += a * (1 - fx) * fy;
      H[idx(x + 1, y + 1)] += a * fx * fy;
    } else {
      const amt = Math.min((cap - sed) * ERODE, -dh);
      for (const [bx, by, w] of brush) {
        const k = idx(x + bx, y + by);
        const take = Math.min(H[k] * scaleH, amt * w);
        H[k] -= take / scaleH;
        sed += take;
      }
    }
    speed = Math.sqrt(Math.max(speed * speed + dh * GRAV, 0.0001));
    water *= 1 - EVAP;
  }
  if (d % 200000 === 0) process.stdout.write(`\rerosion ${((d / DROPS) * 100).toFixed(0)}%  ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
console.log("");

// Thermal relaxation: material above the talus angle slides down, building scree aprons
// Talus slope (rise over run) with the map shown at RELIEF * N texels of relief
const TALUS = E.TALUS / (E.RELIEF * N);
for (let it = 0; it < 40; it++) {
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const k = y * N + x;
    const h = H[k];
    let maxD = 0, mk = -1;
    for (const [ox, oy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const kk = idx(x + ox, y + oy);
      const d = h - H[kk];
      if (d > maxD) { maxD = d; mk = kk; }
    }
    if (maxD > TALUS) {
      const m = (maxD - TALUS) * 0.25;
      H[k] -= m;
      H[mk] += m;
    }
  }
}

// A light blur takes out the single-texel droplet scratches
for (let it = 0; it < 2; it++) {
  const C = H.slice();
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    H[y * N + x] = C[idx(x, y)] * 0.5 + (C[idx(x + 1, y)] + C[idx(x - 1, y)] + C[idx(x, y + 1)] + C[idx(x, y - 1)]) * 0.125;
  }
}
norm();
let fmax = 0;
for (const f of flow) fmax = Math.max(fmax, Math.log1p(f));
const out = Buffer.alloc(N * N * 3);
for (let k = 0; k < N * N; k++) {
  out.writeUInt16LE(Math.round(H[k] * 65535), k * 2);
  out[N * N * 2 + k] = Math.round((Math.log1p(flow[k]) / fmax) * 255);
}
mkdirSync(dirname(OUT), { recursive: true });
const gz = gzipSync(out, { level: 9 });
writeFileSync(OUT, gz);
console.log(`wrote ${OUT}: ${N}x${N}, ${(gz.length / 1e6).toFixed(2)} MB, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
