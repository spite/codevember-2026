// 3D Gray-Scott reaction-diffusion grown inside the shape, packed into an RGBA8 volume:
//   R: smoothed V around the iso level (0.5 = comb surface)
//   G: wide blur of V (how much comb surrounds a point: optical thickness)
//   B: honey pooling (where comb is thick and low)
//   A: closeness to the shape's faces
import { EXTENT, evaluateShape } from "./shapes.js";

const RD_PRESETS = {
  ribbons: { label: "Wild sheets", F: 0.0545, k: 0.062, steps: 200, iso: 0.22, seedFreq: 6.0, seedThresh: 0.26, G: 36 },
  coral: { label: "Coral comb", F: 0.0505, k: 0.0616, steps: 200, iso: 0.22, seedFreq: 6.0, seedThresh: 0.26, G: 36 },
  labyrinth: { label: "Labyrinth", F: 0.039, k: 0.0592, steps: 220, iso: 0.15, seedFreq: 7.0, seedThresh: 0.3, G: 40 },
};
const DU = 0.84;
const DV = 0.42;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function blur3D(src, dst, tmpA, tmpB, G, r) {
  const G2 = G * G;
  const inv = 1 / (2 * r + 1);
  const clampI = (i) => (i < 0 ? 0 : i >= G ? G - 1 : i);
  for (let z = 0; z < G; z++)
    for (let y = 0; y < G; y++) {
      const row = z * G2 + y * G;
      for (let x = 0; x < G; x++) {
        let s = 0;
        for (let d = -r; d <= r; d++) s += src[row + clampI(x + d)];
        tmpA[row + x] = s * inv;
      }
    }
  for (let z = 0; z < G; z++)
    for (let y = 0; y < G; y++)
      for (let x = 0; x < G; x++) {
        let s = 0;
        for (let d = -r; d <= r; d++) s += tmpA[z * G2 + clampI(y + d) * G + x];
        tmpB[z * G2 + y * G + x] = s * inv;
      }
  for (let z = 0; z < G; z++)
    for (let y = 0; y < G; y++)
      for (let x = 0; x < G; x++) {
        let s = 0;
        for (let d = -r; d <= r; d++) s += tmpB[clampI(z + d) * G2 + y * G + x];
        dst[z * G2 + y * G + x] = s * inv;
      }
}

// Zeroes every solid piece but the largest, so nothing floats.
function keepLargest(smooth, iso, G) {
  const G2 = G * G;
  const label = new Int32Array(smooth.length);
  const stack = new Int32Array(smooth.length);
  let best = 0;
  let bestSize = 0;
  let next = 1;
  for (let i = 0; i < smooth.length; i++) {
    if (label[i] || smooth[i] <= iso) continue;
    let top = 0;
    let size = 0;
    stack[top++] = i;
    label[i] = next;
    while (top) {
      const c = stack[--top];
      size++;
      const x = c % G;
      const y = ((c / G) | 0) % G;
      const z = (c / G2) | 0;
      const nb = [x > 0 ? c - 1 : -1, x < G - 1 ? c + 1 : -1, y > 0 ? c - G : -1, y < G - 1 ? c + G : -1, z > 0 ? c - G2 : -1, z < G - 1 ? c + G2 : -1];
      for (const n of nb) {
        if (n < 0 || label[n] || smooth[n] <= iso) continue;
        label[n] = next;
        stack[top++] = n;
      }
    }
    if (size > bestSize) {
      bestSize = size;
      best = next;
    }
    next++;
  }
  for (let i = 0; i < smooth.length; i++) if (label[i] && label[i] !== best) smooth[i] = Math.min(smooth[i], iso * 0.5);
}

function maxFilter3D(src, dst, tmpA, tmpB, G, r) {
  const G2 = G * G;
  const lo = (i) => Math.max(0, i - r);
  const hi = (i) => Math.min(G - 1, i + r);
  for (let z = 0; z < G; z++)
    for (let y = 0; y < G; y++)
      for (let x = 0; x < G; x++) {
        let m = 0;
        for (let d = lo(x); d <= hi(x); d++) m = Math.max(m, src[z * G2 + y * G + d]);
        tmpA[z * G2 + y * G + x] = m;
      }
  for (let z = 0; z < G; z++)
    for (let y = 0; y < G; y++)
      for (let x = 0; x < G; x++) {
        let m = 0;
        for (let d = lo(y); d <= hi(y); d++) m = Math.max(m, tmpA[z * G2 + d * G + x]);
        tmpB[z * G2 + y * G + x] = m;
      }
  for (let z = 0; z < G; z++)
    for (let y = 0; y < G; y++)
      for (let x = 0; x < G; x++) {
        let m = 0;
        for (let d = lo(z); d <= hi(z); d++) m = Math.max(m, tmpB[d * G2 + y * G + x]);
        dst[z * G2 + y * G + x] = m;
      }
}

// Grows the pattern and returns { G, smooth (Float32 V, blurred), data (RGBA8 volume), iso }.
function growComb({ shape, edge = 0.03, preset = "labyrinth", seed = 28, F, k, steps, iso, seedFreq, G, core = 0, keep = 0 }) {
  const base = RD_PRESETS[preset] ?? RD_PRESETS.labyrinth;
  F ??= base.F;
  k ??= base.k;
  steps ??= base.steps;
  iso ??= base.iso;
  seedFreq ??= base.seedFreq;
  G ??= base.G;
  const seedThresh = base.seedThresh;

  const G2 = G * G;
  const G3 = G2 * G;
  const voxel = (2 * EXTENT) / G;
  let u = new Float32Array(G3).fill(1);
  let v = new Float32Array(G3);
  let un = new Float32Array(G3);
  let vn = new Float32Array(G3);
  const sdf = new Float32Array(G3);
  const mask = new Uint8Array(G3);
  const active = new Int32Array(G3);
  let count = 0;

  const rng = mulberry32(seed * 9781 + 1337);
  const ph = Array.from({ length: 6 }, () => rng() * 6.283);
  // Scaffold frequency is per world unit; the grid is coarse, so a lower frequency than the 64³ original.
  for (let z = 0, idx = 0; z < G; z++) {
    const wz = -EXTENT + (z + 0.5) * voxel;
    for (let y = 0; y < G; y++) {
      const wy = -EXTENT + (y + 0.5) * voxel;
      for (let x = 0; x < G; x++, idx++) {
        const wx = -EXTENT + (x + 0.5) * voxel;
        const d = evaluateShape(shape, wx, wy, wz, edge);
        sdf[idx] = d;
        // A voxel of margin past the faces, so the comb runs into them and gets cut flat.
        const inside = d <= voxel * 1.5 && x > 0 && x < G - 1 && y > 0 && y < G - 1 && z > 0 && z < G - 1;
        mask[idx] = inside ? 1 : 0;
        if (!inside) continue;
        active[count++] = idx;
        const ax = wx * seedFreq + ph[0];
        const ay = wy * seedFreq + ph[1];
        const az = wz * seedFreq + ph[2];
        const gyroid = Math.sin(ax) * Math.cos(ay) + Math.sin(ay) * Math.cos(az) + Math.sin(az) * Math.cos(ax);
        const h2 = Math.sin(wx * seedFreq * 1.7 + ph[3]) * Math.sin(wy * seedFreq * 1.5 + ph[4]) + Math.cos(wz * seedFreq * 1.6 + ph[5]) * 0.5;
        if (gyroid * 0.65 + h2 * 0.35 > seedThresh) {
          u[idx] = 0.5 + (rng() - 0.5) * 0.08;
          v[idx] = 0.25 + (rng() - 0.5) * 0.06;
        }
      }
    }
  }

  const Fk = F + k;
  for (let it = 0; it < steps; it++) {
    for (let i = 0; i < count; i++) {
      const idx = active[i];
      const uc = u[idx];
      const vc = v[idx];
      const n0 = idx - 1, n1 = idx + 1, n2 = idx - G, n3 = idx + G, n4 = idx - G2, n5 = idx + G2;
      // Zero flux at the boundary: a neighbour outside counts as the centre.
      const lapU = ((mask[n0] ? u[n0] : uc) + (mask[n1] ? u[n1] : uc) + (mask[n2] ? u[n2] : uc) + (mask[n3] ? u[n3] : uc) + (mask[n4] ? u[n4] : uc) + (mask[n5] ? u[n5] : uc)) / 6 - uc;
      const lapV = ((mask[n0] ? v[n0] : vc) + (mask[n1] ? v[n1] : vc) + (mask[n2] ? v[n2] : vc) + (mask[n3] ? v[n3] : vc) + (mask[n4] ? v[n4] : vc) + (mask[n5] ? v[n5] : vc)) / 6 - vc;
      const uvv = uc * vc * vc;
      const nu = uc + DU * lapU - uvv + F * (1 - uc);
      const nv = vc + DV * lapV + uvv - Fk * vc;
      un[idx] = nu < 0 ? 0 : nu > 1 ? 1 : nu;
      vn[idx] = nv < 0 ? 0 : nv > 1 ? 1 : nv;
    }
    [u, un] = [un, u];
    [v, vn] = [vn, v];
  }

  const tmpA = new Float32Array(G3);
  const tmpB = new Float32Array(G3);
  const raw = new Float32Array(G3);
  for (let i = 0; i < G3; i++) raw[i] = mask[i] ? v[i] : 0;
  const smooth = new Float32Array(G3);
  blur3D(raw, smooth, tmpA, tmpB, G, 1);
  // V relative to its local peak: the comb is the core of each ridge, so thinning it keeps it connected.
  if (core) {
    const peak = new Float32Array(G3);
    maxFilter3D(smooth, raw, tmpA, tmpB, G, 3);
    blur3D(raw, peak, tmpA, tmpB, G, 2);
    for (let i = 0; i < G3; i++) smooth[i] = peak[i] > 0.05 ? (smooth[i] / peak[i]) * 0.5 : 0;
  }
  if (keep) keepLargest(smooth, iso, G);
  const macro = new Float32Array(G3);
  blur3D(smooth, macro, tmpA, tmpB, G, 2);
  const thick = new Float32Array(G3);
  blur3D(macro, thick, tmpA, tmpB, G, 2);

  const data = new Uint8Array(G3 * 4);
  const c01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  for (let z = 0, i = 0; z < G; z++)
    for (let y = 0; y < G; y++) {
      const grav = 1 - (y / (G - 1)) * 0.3;
      for (let x = 0; x < G; x++, i++) {
        const o = i * 4;
        data[o] = c01(0.5 + (smooth[i] - iso) * 2.8) * 255;
        data[o + 1] = c01(thick[i] * 2.8) * 255;
        data[o + 2] = c01((thick[i] * 1.38 + smooth[i] * 0.64) * grav) * 255;
        data[o + 3] = c01(1 - Math.max(-sdf[i], 0) / 0.24) * 255;
      }
    }
  return { G, smooth, data, iso };
}

export { RD_PRESETS, growComb, mulberry32 };
